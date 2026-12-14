import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Auth and request-shape tests for the admin user routes. The role rules
 * (src/lib/roles/manage.ts) have their own tests; here changeUserAccess is
 * mocked and only its errors' mapping to responses is checked.
 */

const ADMIN = 'admin@example.com';
const USER_ID = '6f1c1c4e-8f43-4b8e-9d55-3f7a3c0b2a11';

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: 'p-1', email }) }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email === ADMIN,
  getOrgAccess: async (email: string) => (email === ADMIN ? { role: 'owner', disabled: false } : null),
  invalidateProfileAccessCache: () => {},
  isAdminRole: () => true,
}));
vi.mock('@/lib/roles/manage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/roles/manage')>()),
  listUsers: vi.fn(),
  changeUserAccess: vi.fn(),
}));
vi.mock('@/lib/roles/members', () => ({ listPendingMembers: vi.fn(async () => []) }));

const { GET } = await import('./route');
const { PATCH } = await import('./[id]/route');
const { auth } = await import('@/auth');
const manage = await import('@/lib/roles/manage');
const members = await import('@/lib/roles/members');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function patch(body: unknown, id = USER_ID) {
  const request = new Request(`http://localhost/api/admin/users/${id}`, {
    method: 'PATCH',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return PATCH(request, { params: Promise.resolve({ id }) });
}

const user = {
  id: USER_ID,
  email: 'bob@example.com',
  role: 'admin' as const,
  disabledAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastActiveAt: null,
};

beforeEach(() => {
  vi.mocked(manage.listUsers).mockReset();
  vi.mocked(manage.changeUserAccess).mockReset();
  signIn(ADMIN);
});

describe('admin user routes', () => {
  it.each([
    ['GET', () => GET()],
    ['PATCH', () => patch({ role: 'admin' })],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@example.com');
    expect((await call()).status).toBe(403);
    expect(manage.listUsers).not.toHaveBeenCalled();
    expect(manage.changeUserAccess).not.toHaveBeenCalled();
  });

  it('GET lists users and pending adds with the viewer role', async () => {
    const pending = { id: 'i1', email: 'new@example.com', role: 'member' as const, createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-15T00:00:00.000Z', status: 'expired' as const, invitedBy: ADMIN };
    vi.mocked(manage.listUsers).mockResolvedValue([user]);
    vi.mocked(members.listPendingMembers).mockResolvedValueOnce([pending]);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ users: [user], pending: [pending], viewer: { email: ADMIN, role: 'owner', canDisable: true } });
  });

  it.each([
    ['a non-JSON body', 'nope'],
    ['an empty change', {}],
    ['an unknown role', { role: 'superuser' }],
    ['a non-boolean disabled', { disabled: 'yes' }],
    ['an unknown key', { role: 'admin', email: 'x@y.z' }],
  ])('PATCH returns 400 for %s', async (_name, body) => {
    expect((await patch(body)).status).toBe(400);
    expect(manage.changeUserAccess).not.toHaveBeenCalled();
  });

  it('PATCH returns 400 for a malformed id', async () => {
    expect((await patch({ role: 'admin' }, 'not-a-uuid')).status).toBe(400);
  });

  it('PATCH applies the change as the real session user', async () => {
    vi.mocked(manage.changeUserAccess).mockResolvedValue(user);
    const res = await patch({ role: 'admin', disabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user });
    expect(manage.changeUserAccess).toHaveBeenCalledWith(ADMIN, USER_ID, { role: 'admin', disabled: false }, '00000000-0000-0000-0000-000000000001');
  });

  it.each([
    [403, 'Only an owner can grant owner'],
    [404, 'User not found'],
    [409, 'There must be at least one active owner. Make someone else owner first.'],
  ] as const)('PATCH passes on a %d rule refusal', async (status, message) => {
    vi.mocked(manage.changeUserAccess).mockRejectedValue(new manage.AccessChangeError(message, status));
    const res = await patch({ role: 'owner' });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: message });
  });
});
