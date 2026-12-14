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
vi.mock('@/lib/warehouse/connections', () => ({ listPortableConnections: vi.fn() }));
vi.mock('@/lib/warehouse/query-log', () => ({ listQueryLogConnectionIds: vi.fn() }));

let currentOrg = 'org-a';
const { GET } = await import('./route');
const { auth } = await import('@/auth');
const { listPortableConnections } = await import('@/lib/warehouse/connections');
const { listQueryLogConnectionIds } = await import('@/lib/warehouse/query-log');

function signIn(email: string | null, orgId = 'org-a') {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

beforeEach(() => {
  vi.mocked(listPortableConnections).mockReset();
  vi.mocked(listQueryLogConnectionIds).mockReset();
  vi.mocked(listPortableConnections).mockResolvedValue([]);
  vi.mocked(listQueryLogConnectionIds).mockResolvedValue([]);
});

describe('GET /api/admin/query-history/connections', () => {
  it('returns 401 signed out and 403 for non-admins, without reading anything', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    signIn('member@acme.com');
    expect((await GET()).status).toBe(403);
    expect(listPortableConnections).not.toHaveBeenCalled();
    expect(listQueryLogConnectionIds).not.toHaveBeenCalled();
  });

  it("reads only the admin's own org", async () => {
    signIn('admin@acme.com', 'org-a');
    await GET();
    signIn('admin@other.com', 'org-b');
    await GET();
    expect(vi.mocked(listPortableConnections).mock.calls.map((c) => c[0])).toEqual(['org-a', 'org-b']);
    expect(vi.mocked(listQueryLogConnectionIds).mock.calls.map((c) => c[0])).toEqual(['org-a', 'org-b']);
  });

  it('lists enabled and disabled connections, then the removed ones history names, by id', async () => {
    signIn('admin@acme.com');
    vi.mocked(listPortableConnections).mockResolvedValue([
      { id: 'finance', type: 'snowflake', label: 'Finance', default: true, enabled: true },
      { id: 'legacy', type: 'postgres', label: 'Legacy', default: false, enabled: false },
    ]);
    // finance and legacy are configured; old_ledger was removed; the last isn't an id the filter takes.
    vi.mocked(listQueryLogConnectionIds).mockResolvedValue(['finance', 'legacy', 'old_ledger', 'Bad-Id']);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connections: [
        { id: 'finance', label: 'Finance', engine: 'Snowflake', type: 'snowflake', status: 'enabled' },
        { id: 'legacy', label: 'Legacy', engine: 'PostgreSQL', type: 'postgres', status: 'disabled' },
        { id: 'old_ledger', label: 'old_ledger', status: 'removed' },
      ],
    });
  });

  it("returns 503 when the org's connections can't be read", async () => {
    signIn('admin@acme.com');
    vi.mocked(listQueryLogConnectionIds).mockRejectedValue(new Error('db down'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await GET()).status).toBe(503);
  });
});
