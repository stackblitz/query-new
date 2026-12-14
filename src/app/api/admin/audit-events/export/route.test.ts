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
// Each admin acts in their own org: resolveOrgId picks it from the profile.
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => currentOrg) }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/audit', () => ({ listAuditEvents: vi.fn(), recordAuditEvent: vi.fn() }));

let currentOrg = 'org-a';
const { GET } = await import('./route');
const { auth } = await import('@/auth');
const lib = await import('@/lib/audit');

function signIn(email: string | null, orgId = 'org-a') {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const get = (query = '') => GET(new NextRequest(`http://localhost/api/admin/audit-events/export${query}`));

const event = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  createdAt: '2026-11-12T10:00:00.000Z',
  actorEmail: 'ann@acme.com',
  action: 'user.add',
  target: 'bob@acme.com',
  metadata: null,
  ...extra,
});

// Keeps the BOM, which Response.text() drops.
const body = async (res: Response) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());

beforeEach(() => {
  vi.mocked(lib.listAuditEvents).mockReset();
  vi.mocked(lib.listAuditEvents).mockResolvedValue({ items: [], nextCursor: null });
  vi.mocked(lib.recordAuditEvent).mockReset();
  vi.mocked(lib.recordAuditEvent).mockResolvedValue(undefined);
});

describe('GET /api/admin/audit-events/export', () => {
  it('returns 401 signed out and 403 for non-admins, reading and recording nothing', async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    signIn('member@acme.com');
    expect((await get()).status).toBe(403);
    expect(lib.listAuditEvents).not.toHaveBeenCalled();
    expect(lib.recordAuditEvent).not.toHaveBeenCalled();
  });

  it("exports only the admin's own org, with the list's filters, as CSV", async () => {
    signIn('admin@acme.com', 'org-b');
    vi.mocked(lib.listAuditEvents).mockResolvedValue({ items: [event('e1', { target: '=1+1', metadata: { role: 'admin' } })], nextCursor: null });
    const res = await get('?actor=Ann@Acme.com&action=user.add&from=2026-11-01T00:00:00Z&to=2026-11-02T00:00:00Z');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(await body(res)).toBe('\uFEFFcreated_at,actor_email,action,target,metadata\r\n2026-11-12T10:00:00.000Z,ann@acme.com,user.add,\'=1+1,"{""role"":""admin""}"');
    const [orgId, filters] = vi.mocked(lib.listAuditEvents).mock.calls[0];
    expect(orgId).toBe('org-b');
    expect(filters).toEqual({ actorEmail: 'ann@acme.com', action: 'user.add', from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-02T00:00:00Z') });
  });

  it("reads every page in the admin's org scope, though the stream is read after the handler returns", async () => {
    const { currentOrg } = await import('@/lib/db/org-context');
    const scopes: unknown[] = [];
    signIn('admin@acme.com', 'org-b');
    vi.mocked(lib.listAuditEvents).mockImplementation(async (_o, _f, { cursor }) => {
      scopes.push(currentOrg());
      return cursor ? { items: [event('e2')], nextCursor: null } : { items: [event('e1')], nextCursor: 'c1' };
    });
    await body(await get());
    expect(scopes).toEqual([{ orgId: 'org-b' }, { orgId: 'org-b' }]);
  });

  it('follows the keyset cursor across batches', async () => {
    signIn('admin@acme.com');
    vi.mocked(lib.listAuditEvents)
      .mockResolvedValueOnce({ items: [event('e1')], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [event('e2')], nextCursor: null });
    const lines = (await body(await get())).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(vi.mocked(lib.listAuditEvents).mock.calls.map((c) => c[2])).toEqual([{ limit: 1000, cursor: null }, { limit: 1000, cursor: 'c1' }]);
  });

  it('records the export, as the admin, before sending rows', async () => {
    signIn('admin@acme.com');
    await get('?action=user.add');
    expect(lib.recordAuditEvent).toHaveBeenCalledExactlyOnceWith({
      orgId: 'org-a',
      actorEmail: 'admin@acme.com',
      action: 'audit.export',
      metadata: { actor: null, action: 'user.add', from: null, to: null, rowCap: 100_000 },
    });
  });

  it('exports nothing when the export cannot be audited', async () => {
    signIn('admin@acme.com');
    vi.mocked(lib.recordAuditEvent).mockRejectedValue(new Error('db down'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(lib.listAuditEvents).not.toHaveBeenCalled();
  });

  it('refuses a bad date', async () => {
    signIn('admin@acme.com');
    expect((await get('?from=yesterday')).status).toBe(400);
    expect(lib.recordAuditEvent).not.toHaveBeenCalled();
  });
});
