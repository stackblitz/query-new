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

let currentOrg = 'org-a';
const { GET } = await import('./route');
const { auth } = await import('@/auth');
const lib = await import('@/lib/warehouse/query-log');

function signIn(email: string | null, orgId = 'org-a') {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const get = (query = '') => GET(new NextRequest(`http://localhost/api/admin/query-history${query}`));

beforeEach(() => {
  vi.mocked(lib.listWarehouseQueries).mockReset();
  vi.mocked(lib.listWarehouseQueries).mockResolvedValue({ items: [], nextCursor: null });
});

describe('GET /api/admin/query-history', () => {
  it('returns 401 signed out and 403 for non-admins, without reading anything', async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    signIn('member@acme.com');
    expect((await get()).status).toBe(403);
    expect(lib.listWarehouseQueries).not.toHaveBeenCalled();
  });

  it("lists only the admin's own org", async () => {
    signIn('admin@acme.com', 'org-a');
    await get();
    signIn('admin@other.com', 'org-b');
    await get();
    expect(vi.mocked(lib.listWarehouseQueries).mock.calls.map((c) => c[0])).toEqual(['org-a', 'org-b']);
  });

  it('pages with limit and cursor and refuses bad ones', async () => {
    signIn('admin@acme.com');
    const { encodeCursor } = await import('@/lib/keyset');
    const cursor = encodeCursor({ createdAt: '2026-11-12T10:00:00.123456Z', id: '00000000-0000-4000-8000-000000000001' });
    vi.mocked(lib.listWarehouseQueries).mockResolvedValue({ items: [], nextCursor: 'next' });
    const res = await get(`?limit=10&cursor=${cursor}`);
    expect(await res.json()).toEqual({ items: [], nextCursor: 'next' });
    expect(vi.mocked(lib.listWarehouseQueries).mock.calls[0][2]).toMatchObject({ limit: 10, cursor });
    expect((await get('?cursor=garbage')).status).toBe(400);
    expect((await get('?limit=0')).status).toBe(400);
    expect((await get('?from=yesterday')).status).toBe(400);
  });

  it('filters by purpose and by user email, refusing an unknown purpose', async () => {
    signIn('admin@acme.com');
    profileRows.rows = [{ id: 'user-7' }];
    await get('?purpose=download&user=Ann@acme.com');
    expect(vi.mocked(lib.listWarehouseQueries).mock.calls[0][1]).toMatchObject({ purpose: 'download', userId: 'user-7' });
    expect((await get('?purpose=nope')).status).toBe(400);
  });

  it('filters by connection id, refusing one that is not an id', async () => {
    signIn('admin@acme.com', 'org-b');
    await get('?connection=finance');
    expect(vi.mocked(lib.listWarehouseQueries).mock.calls[0].slice(0, 2)).toEqual(['org-b', expect.objectContaining({ connectionId: 'finance' })]);
    for (const bad of ['Finance', 'fin%27--', '_x', 'a'.repeat(41)]) expect((await get(`?connection=${bad}`)).status).toBe(400);
    expect(lib.listWarehouseQueries).toHaveBeenCalledTimes(1);
  });

  it('returns an empty page for an email with no profile', async () => {
    signIn('admin@acme.com');
    profileRows.rows = [];
    expect(await (await get('?user=ghost@acme.com')).json()).toEqual({ items: [], nextCursor: null });
    expect(lib.listWarehouseQueries).not.toHaveBeenCalled();
  });

});
