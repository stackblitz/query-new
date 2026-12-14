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
vi.mock('@/lib/audit', () => ({ listAuditEvents: vi.fn() }));

let currentOrg = 'org-a';
const { GET } = await import('./route');
const { auth } = await import('@/auth');
const lib = await import('@/lib/audit');

function signIn(email: string | null, orgId = 'org-a') {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const get = (query = '') => GET(new NextRequest(`http://localhost/api/admin/audit-events${query}`));

beforeEach(() => {
  vi.mocked(lib.listAuditEvents).mockReset();
  vi.mocked(lib.listAuditEvents).mockResolvedValue({ items: [], nextCursor: null });
});

describe('GET /api/admin/audit-events', () => {
  it('returns 401 signed out and 403 for non-admins, without reading anything', async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    signIn('member@acme.com');
    expect((await get()).status).toBe(403);
    expect(lib.listAuditEvents).not.toHaveBeenCalled();
  });

  it("lists only the admin's own org", async () => {
    signIn('admin@acme.com', 'org-a');
    await get();
    signIn('admin@other.com', 'org-b');
    await get();
    expect(vi.mocked(lib.listAuditEvents).mock.calls.map((c) => c[0])).toEqual(['org-a', 'org-b']);
  });

  it('pages with limit and cursor and refuses bad ones', async () => {
    signIn('admin@acme.com');
    const { encodeCursor } = await import('@/lib/keyset');
    const cursor = encodeCursor({ createdAt: '2026-11-12T10:00:00.123456Z', id: '00000000-0000-4000-8000-000000000001' });
    vi.mocked(lib.listAuditEvents).mockResolvedValue({ items: [], nextCursor: 'next' });
    const res = await get(`?limit=10&cursor=${cursor}`);
    expect(await res.json()).toEqual({ items: [], nextCursor: 'next' });
    expect(vi.mocked(lib.listAuditEvents).mock.calls[0][2]).toMatchObject({ limit: 10, cursor });
    expect((await get('?cursor=garbage')).status).toBe(400);
    expect((await get('?limit=0')).status).toBe(400);
    expect((await get('?from=yesterday')).status).toBe(400);
  });

  it('passes the actor, action and date filters', async () => {
    signIn('admin@acme.com');
    await get('?actor=Ann@Acme.com&action=user.add&from=2026-11-01T00:00:00Z&to=2026-11-02T00:00:00Z');
    expect(vi.mocked(lib.listAuditEvents).mock.calls[0][1]).toEqual({
      actorEmail: 'ann@acme.com',
      action: 'user.add',
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-11-02T00:00:00Z'),
    });
  });

});
