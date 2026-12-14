import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Auth and request-shape tests for removing a user. The rules
 * (src/lib/roles/members.ts) have their own tests; here removeMember is
 * mocked and only its errors' mapping to responses is checked.
 */

const ADMIN = 'admin@acme.com';
const USER_ID = '6f1c1c4e-8f43-4b8e-9d55-3f7a3c0b2a11';
const SUCCESSOR_ID = '0b0b5a43-2f6d-4a57-a0f4-6a2f3c8b9d10';

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: 'p-1', email }) }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === ADMIN }));
vi.mock('@/lib/roles/members', () => ({ removeMember: vi.fn() }));
// The real check, wrapped so a test can see the route answers with whatever it returns.
vi.mock('@/lib/auth/require-admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-admin')>();
  return { requireAdmin: vi.fn(actual.requireAdmin) };
});

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const { AccessChangeError } = await import('@/lib/roles/manage');
const { removeMember } = await import('@/lib/roles/members');
const { NextResponse } = await import('next/server');
const { requireAdmin } = await import('@/lib/auth/require-admin');
const realRequireAdmin = (await vi.importActual<typeof import('@/lib/auth/require-admin')>('@/lib/auth/require-admin')).requireAdmin;

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const post = (body: unknown, id = USER_ID) =>
  POST(
    new Request('http://localhost/api/admin/users/' + id + '/remove', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

const removal = {
  reassigned: { sessions: 1, dashboards: 2, workflows: 0, decks: 0, papers: 0, scheduledQueries: 0, labels: 0 },
  revokedTokens: 1,
};

beforeEach(() => {
  vi.mocked(removeMember).mockReset();
  vi.mocked(requireAdmin).mockReset().mockImplementation(realRequireAdmin);
  signIn(ADMIN);
});

describe('POST /api/admin/users/[id]/remove', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await post({ reassignTo: SUCCESSOR_ID })).status).toBe(401);
    signIn('user@acme.com');
    expect((await post({ reassignTo: SUCCESSOR_ID })).status).toBe(403);
    expect(removeMember).not.toHaveBeenCalled();
  });

  it('answers with the shared requireAdmin check', async () => {
    vi.mocked(requireAdmin).mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    expect((await post({ reassignTo: SUCCESSOR_ID })).status).toBe(403);
    expect(removeMember).not.toHaveBeenCalled();
  });

  it('removes the user and returns what moved', async () => {
    vi.mocked(removeMember).mockResolvedValue(removal);
    const res = await post({ reassignTo: SUCCESSOR_ID });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(removal);
    expect(removeMember).toHaveBeenCalledWith(ADMIN, USER_ID, SUCCESSOR_ID, '00000000-0000-0000-0000-000000000001');
  });

  it.each([
    ['a non-uuid user id', { reassignTo: SUCCESSOR_ID }, 'nope'],
    ['a non-JSON body', 'nope', USER_ID],
    ['no successor', {}, USER_ID],
    ['a non-uuid successor', { reassignTo: 'bob@acme.com' }, USER_ID],
  ])('rejects %s with 400', async (_name, body, id) => {
    expect((await post(body, id)).status).toBe(400);
    expect(removeMember).not.toHaveBeenCalled();
  });

  it('maps a refused removal to its status and message', async () => {
    vi.mocked(removeMember).mockRejectedValue(new AccessChangeError('Only an owner can remove an owner', 403));
    const res = await post({ reassignTo: SUCCESSOR_ID });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Only an owner can remove an owner' });
  });
});
