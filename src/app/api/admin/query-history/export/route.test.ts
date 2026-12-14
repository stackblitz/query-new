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
const profileRows = vi.hoisted(() => ({ rows: [] as { id: string }[] }));
vi.mock('@/lib/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => profileRows.rows }) }) },
}));
vi.mock('@/lib/warehouse/query-log', () => ({ listWarehouseQueries: vi.fn(), QUERY_LOG_PURPOSES: ['agent-run', 'download'] }));
vi.mock('@/lib/audit', () => ({ recordAuditEvent: vi.fn() }));

let currentOrg = 'org-a';
const { GET } = await import('./route');
const { auth } = await import('@/auth');
const lib = await import('@/lib/warehouse/query-log');
const audit = await import('@/lib/audit');

function signIn(email: string | null, orgId = 'org-a') {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const get = (query = '') => GET(new NextRequest(`http://localhost/api/admin/query-history/export${query}`));

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  createdAt: '2026-11-12T10:00:00.000Z',
  userId: 'u-1',
  userEmail: 'ann@acme.com',
  actingUserId: null,
  actingUserEmail: null,
  purpose: 'download',
  sessionId: 's-1',
  runId: null,
  dashboardId: null,
  scheduledQueryId: null,
  workflowId: null,
  connectionId: null,
  sqlText: 'SELECT 1',
  sqlTruncated: false,
  sqlDigest: 'abc123',
  rowCount: 3,
  durationMs: 42,
  errorCode: null,
  ...extra,
});

// Keeps the BOM, which Response.text() drops.
const body = async (res: Response) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());

beforeEach(() => {
  profileRows.rows = [];
  vi.mocked(lib.listWarehouseQueries).mockReset();
  vi.mocked(lib.listWarehouseQueries).mockResolvedValue({ items: [], nextCursor: null });
  vi.mocked(audit.recordAuditEvent).mockReset();
  vi.mocked(audit.recordAuditEvent).mockResolvedValue(undefined);
});

describe('GET /api/admin/query-history/export', () => {
  it('returns 401 signed out and 403 for non-admins, reading and recording nothing', async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    signIn('member@acme.com');
    expect((await get()).status).toBe(403);
    expect(lib.listWarehouseQueries).not.toHaveBeenCalled();
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });

  it("exports the admin's own org with the user and purpose filters, SQL escaped", async () => {
    signIn('admin@acme.com', 'org-b');
    profileRows.rows = [{ id: 'user-7' }];
    vi.mocked(lib.listWarehouseQueries).mockResolvedValue({
      items: [row('q1', { sqlText: "SELECT a, \"b\"\nFROM t WHERE x = '1'", connectionId: 'marketing' }), row('q2', { sqlText: '-- comment\nSELECT 2' })],
      nextCursor: null,
    });
    const res = await get('?purpose=download&user=Ann@acme.com');
    const lines = (await body(res)).split('\r\n');
    expect(lines[0]).toBe('\uFEFFcreated_at,user_email,acting_user_email,purpose,sql_text,sql_truncated,sql_digest,row_count,duration_ms,error_code,session_id,run_id,dashboard_id,scheduled_query_id,workflow_id,connection_id');
    expect(lines[1]).toBe('2026-11-12T10:00:00.000Z,ann@acme.com,,download,"SELECT a, ""b""\nFROM t WHERE x = \'1\'",false,abc123,3,42,,s-1,,,,,marketing');
    // A leading "-" would start a formula.
    expect(lines[2]).toContain(",\"'-- comment\nSELECT 2\",");
    const [orgId, filters] = vi.mocked(lib.listWarehouseQueries).mock.calls[0];
    expect(orgId).toBe('org-b');
    expect(filters).toMatchObject({ purpose: 'download', userId: 'user-7' });
  });

  it('keeps a refused statement as its placeholder', async () => {
    signIn('admin@acme.com');
    vi.mocked(lib.listWarehouseQueries).mockResolvedValue({
      items: [row('q3', { sqlText: '[refused statement not stored]', errorCode: 'refused', rowCount: null, sqlDigest: 'd1g3st' })],
      nextCursor: null,
    });
    expect((await body(await get())).split('\r\n')[1]).toContain(',[refused statement not stored],false,d1g3st,,42,refused,');
  });

  it("reads every page in the admin's org scope, though the stream is read after the handler returns", async () => {
    const { currentOrg } = await import('@/lib/db/org-context');
    const scopes: unknown[] = [];
    signIn('admin@acme.com', 'org-b');
    vi.mocked(lib.listWarehouseQueries).mockImplementation(async (_o, _f, { cursor }) => {
      scopes.push(currentOrg());
      return cursor ? { items: [row('q2')], nextCursor: null } : { items: [row('q1')], nextCursor: 'c1' };
    });
    await body(await get());
    expect(scopes).toEqual([{ orgId: 'org-b' }, { orgId: 'org-b' }]);
  });

  it('follows the keyset cursor across batches', async () => {
    signIn('admin@acme.com');
    vi.mocked(lib.listWarehouseQueries)
      .mockResolvedValueOnce({ items: [row('q1')], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [row('q2')], nextCursor: null });
    expect((await body(await get())).split('\r\n')).toHaveLength(3);
    expect(vi.mocked(lib.listWarehouseQueries).mock.calls.map((c) => c[2])).toEqual([{ limit: 1000, cursor: null }, { limit: 1000, cursor: 'c1' }]);
  });

  it('records the export as the admin, before sending rows; nothing when that fails', async () => {
    signIn('admin@acme.com');
    await get('?purpose=agent-run&user=Ghost@acme.com&from=2026-11-01T00:00:00Z');
    expect(audit.recordAuditEvent).toHaveBeenCalledExactlyOnceWith({
      orgId: 'org-a',
      actorEmail: 'admin@acme.com',
      action: 'query_history.export',
      metadata: { user: 'ghost@acme.com', purpose: 'agent-run', connection: null, from: '2026-11-01T00:00:00.000Z', to: null, rowCap: 100_000 },
    });
    // No profile for that email: just the header.
    expect(lib.listWarehouseQueries).not.toHaveBeenCalled();

    vi.mocked(audit.recordAuditEvent).mockRejectedValue(new Error('db down'));
    expect((await get()).status).toBe(500);
    expect(lib.listWarehouseQueries).not.toHaveBeenCalled();
  });

  it('exports and records the connection filter', async () => {
    signIn('admin@acme.com', 'org-b');
    await body(await get('?connection=marketing'));
    expect(vi.mocked(audit.recordAuditEvent).mock.calls[0][0].metadata).toMatchObject({ connection: 'marketing' });
    expect(vi.mocked(lib.listWarehouseQueries).mock.calls[0].slice(0, 2)).toEqual(['org-b', expect.objectContaining({ connectionId: 'marketing' })]);
  });

  it('refuses an unknown purpose or a connection that is not an id', async () => {
    signIn('admin@acme.com');
    expect((await get('?purpose=nope')).status).toBe(400);
    expect((await get('?connection=Not%20an%20id')).status).toBe(400);
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });
});
