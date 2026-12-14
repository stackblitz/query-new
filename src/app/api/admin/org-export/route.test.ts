import { gunzipSync } from 'node:zlib';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-a') }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => !email.startsWith('member@'),
  getOrgAccess: async (email: string) => ({ role: email.split('@')[0], disabled: false }),
}));
vi.mock('@/lib/audit', () => ({ recordAuditEvent: vi.fn(), recordAuditEventBestEffort: vi.fn() }));
const org = vi.hoisted(() => ({ rows: [{ slug: 'acme' }] as { slug: string }[] }));
vi.mock('@/lib/db', () => {
  const chain = { from: () => chain, where: () => chain, limit: async () => org.rows };
  return { db: { select: () => chain } };
});
const lock = vi.hoisted(() => ({ held: false as false | 'org' | 'server', release: vi.fn() }));
vi.mock('@/lib/orgs/export', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/orgs/export')>();
  return {
    ...real,
    tryLockOrgExport: vi.fn(async () => lock.held || { release: lock.release }),
    orgExportRecords: vi.fn(async function* () {
      yield { type: 'manifest', data: { format: real.ORG_EXPORT_FORMAT } };
      yield { type: 'secret', data: { name: 'SNOWFLAKE_PASSWORD' } };
    }),
  };
});

const { GET, HEAD } = await import('./route');
const { auth } = await import('@/auth');
const audit = await import('@/lib/audit');
const exporter = await import('@/lib/orgs/export');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const get = (headers: Record<string, string> = {}, query = '') => GET(new NextRequest(`http://localhost/api/admin/org-export${query}`, { headers }));

beforeEach(() => {
  vi.clearAllMocks();
  lock.held = false;
  org.rows = [{ slug: 'acme' }];
  vi.mocked(audit.recordAuditEvent).mockResolvedValue(undefined);
});

describe('HEAD /api/admin/org-export', () => {
  it('is refused without taking the lock, reading or auditing, even for an owner', async () => {
    signIn('owner@acme.com');
    const res = HEAD();
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET');
    expect(exporter.tryLockOrgExport).not.toHaveBeenCalled();
    expect(exporter.orgExportRecords).not.toHaveBeenCalled();
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/org-export', () => {
  it('refuses signed-out users, members and admins, taking no lock and reading nothing', async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    signIn('member@acme.com');
    expect((await get()).status).toBe(403);
    signIn('admin@acme.com');
    const res = await get();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Only an owner of the organization can export it' });
    expect(exporter.tryLockOrgExport).not.toHaveBeenCalled();
    expect(exporter.orgExportRecords).not.toHaveBeenCalled();
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });

  it('refuses a second export of the org while one runs', async () => {
    signIn('owner@acme.com');
    lock.held = 'org';
    const res = await get();
    expect(res.status).toBe(409);
    expect(exporter.orgExportRecords).not.toHaveBeenCalled();
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });

  it('refuses with 503 while this process streams as many exports as it allows', async () => {
    signIn('owner@acme.com');
    lock.held = 'server';
    expect((await get()).status).toBe(503);
    expect((await get({ 'sec-fetch-mode': 'navigate' })).headers.get('Location')).toBe('/settings/admin/export?error=server');
    expect(exporter.orgExportRecords).not.toHaveBeenCalled();
  });

  it('sends a browser that clicked the link back to the page with the reason', async () => {
    signIn('owner@acme.com');
    lock.held = 'org';
    const res = await get({ 'sec-fetch-mode': 'navigate' });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/settings/admin/export?error=busy');
  });

  it('sends nothing, and releases the lock, when the export cannot be audited', async () => {
    signIn('owner@acme.com');
    vi.mocked(audit.recordAuditEvent).mockRejectedValue(new Error('down'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(exporter.orgExportRecords).not.toHaveBeenCalled();
  });

  it("streams the owner's own org as gzipped JSON lines, audited before and after, then releases the lock", async () => {
    signIn('owner@acme.com');
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/gzip');
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="acme-export-\d{4}-\d{2}-\d{2}\.jsonl\.gz"$/);
    expect(vi.mocked(exporter.orgExportRecords).mock.calls[0][0]).toBe('org-a');
    expect(audit.recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-a', actorEmail: 'owner@acme.com', action: 'org.export' }));
    expect(lock.release).not.toHaveBeenCalled();

    const lines = gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(['manifest', 'secret', 'end']);
    expect(lines[1].data).toEqual({ name: 'SNOWFLAKE_PASSWORD' });
    // Without ?files=1, no files: not read, not counted, not in the audit.
    expect(vi.mocked(exporter.orgExportRecords).mock.calls[0][2]).toEqual({ files: undefined });
    expect(lines[2].data).toEqual({ counts: { manifest: 1, secret: 1 }, truncated: false });
    expect(vi.mocked(audit.recordAuditEvent).mock.calls[0][0].metadata).toEqual({ format: exporter.ORG_EXPORT_FORMAT, recordCap: exporter.ORG_EXPORT_RECORD_CAP });
    expect(lock.release).toHaveBeenCalledTimes(1);
    expect(audit.recordAuditEventBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'org-a', action: 'org.export_end', metadata: expect.objectContaining({ counts: { manifest: 1, secret: 1 }, truncated: false }) }),
    );
  });

  it("with ?files=1, exports the uploaded files' bytes within the limits, counted in end and audited", async () => {
    signIn('owner@acme.com');
    const res = await get({}, '?files=1');
    expect(res.status).toBe(200);
    expect(vi.mocked(exporter.orgExportRecords).mock.calls[0][2]).toEqual({ files: exporter.ORG_EXPORT_FILE_LIMITS });
    expect(audit.recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'org.export', metadata: expect.objectContaining({ files: exporter.ORG_EXPORT_FILE_LIMITS }) }));
    const lines = gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    const files = { included: 0, bytes: 0, skipped: {} };
    expect(lines.at(-1)).toEqual({ type: 'end', data: { counts: { manifest: 1, secret: 1 }, truncated: false, files } });
    expect(audit.recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'org.export_end', metadata: expect.objectContaining({ files }) }));
  });

  it('refuses ?files=1 to an admin who is not an owner, reading nothing', async () => {
    signIn('admin@acme.com');
    expect((await get({}, '?files=1')).status).toBe(403);
    expect(exporter.orgExportRecords).not.toHaveBeenCalled();
  });
});
