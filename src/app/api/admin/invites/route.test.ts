import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Auth and request-shape tests for adding members ahead of sign-in. The rules
 * (src/lib/roles/members.ts) have their own tests; here they are mocked and
 * only their errors' mapping to responses is checked.
 */

const ADMIN = 'admin@acme.com';
const INVITE_ID = '6f1c1c4e-8f43-4b8e-9d55-3f7a3c0b2a11';

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: 'p-1', email }) }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === ADMIN }));
vi.mock('@/lib/roles/members', () => ({ preAddMember: vi.fn(), revokePendingMember: vi.fn(), resendPendingMember: vi.fn() }));
// The real check, wrapped so a test can see the routes answer with whatever it returns.
vi.mock('@/lib/auth/require-admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-admin')>();
  return { requireAdmin: vi.fn(actual.requireAdmin) };
});

const { POST } = await import('./route');
const { DELETE } = await import('./[id]/route');
const { POST: RESEND } = await import('./[id]/resend/route');
const { auth } = await import('@/auth');
const { AccessChangeError } = await import('@/lib/roles/manage');
const members = await import('@/lib/roles/members');
const { NextResponse } = await import('next/server');
const { requireAdmin } = await import('@/lib/auth/require-admin');
const realRequireAdmin = (await vi.importActual<typeof import('@/lib/auth/require-admin')>('@/lib/auth/require-admin')).requireAdmin;

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const post = (body: unknown) =>
  POST(new Request('http://localhost/api/admin/invites', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const del = (id = INVITE_ID) =>
  DELETE(new Request('http://localhost/api/admin/invites/' + id, { method: 'DELETE' }), { params: Promise.resolve({ id }) });

const resend = (id = INVITE_ID) =>
  RESEND(new Request(`http://localhost/api/admin/invites/${id}/resend`, { method: 'POST' }), { params: Promise.resolve({ id }) });

const pending = {
  id: INVITE_ID,
  email: 'new@acme.com',
  role: 'member' as const,
  createdAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2026-11-15T00:00:00.000Z',
  status: 'pending' as const,
  invitedBy: ADMIN,
};

beforeEach(() => {
  vi.mocked(members.preAddMember).mockReset();
  vi.mocked(members.revokePendingMember).mockReset();
  vi.mocked(members.resendPendingMember).mockReset();
  vi.mocked(requireAdmin).mockReset().mockImplementation(realRequireAdmin);
  signIn(ADMIN);
});

describe('admin invite routes', () => {
  it.each([
    ['POST', () => post({ email: 'new@acme.com', role: 'member' })],
    ['DELETE', () => del()],
    ['POST resend', () => resend()],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@acme.com');
    expect((await call()).status).toBe(403);
    expect(members.preAddMember).not.toHaveBeenCalled();
    expect(members.revokePendingMember).not.toHaveBeenCalled();
    expect(members.resendPendingMember).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', () => post({ email: 'new@acme.com', role: 'member' })],
    ['DELETE', () => del()],
    ['POST resend', () => resend()],
  ])('%s answers with the shared requireAdmin check', async (_name, call) => {
    vi.mocked(requireAdmin).mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    expect((await call()).status).toBe(403);
    expect(members.preAddMember).not.toHaveBeenCalled();
    expect(members.revokePendingMember).not.toHaveBeenCalled();
  });

  it('POST adds the member and returns 201', async () => {
    vi.mocked(members.preAddMember).mockResolvedValue(pending);
    const res = await post({ email: ' new@acme.com ', role: 'member' });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ pending });
    expect(members.preAddMember).toHaveBeenCalledWith(ADMIN, { email: 'new@acme.com', role: 'member' }, '00000000-0000-0000-0000-000000000001');
  });

  it.each([
    ['a non-JSON body', 'nope'],
    ['a bad email', { email: 'nope', role: 'member' }],
    ['an unknown role', { email: 'new@acme.com', role: 'superuser' }],
    ['an extra key', { email: 'new@acme.com', role: 'member', token: 'x' }],
  ])('POST rejects %s with 400', async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect(members.preAddMember).not.toHaveBeenCalled();
  });

  it('POST maps a refused add to its status and message', async () => {
    vi.mocked(members.preAddMember).mockRejectedValue(new AccessChangeError('new@acme.com is already a user.', 409));
    const res = await post({ email: 'new@acme.com', role: 'member' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'new@acme.com is already a user.' });
  });

  it('DELETE cancels the add', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(members.revokePendingMember).toHaveBeenCalledWith(ADMIN, INVITE_ID, '00000000-0000-0000-0000-000000000001');
  });

  it('DELETE rejects a non-uuid id and maps refusals', async () => {
    expect((await del('nope')).status).toBe(400);
    expect(members.revokePendingMember).not.toHaveBeenCalled();
    vi.mocked(members.revokePendingMember).mockRejectedValue(new AccessChangeError('Not found', 404));
    expect((await del()).status).toBe(404);
  });

  it("POST resend restarts the add's expiry in the admin's org", async () => {
    vi.mocked(members.resendPendingMember).mockResolvedValue(pending);
    const res = await resend();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pending });
    expect(members.resendPendingMember).toHaveBeenCalledWith(ADMIN, INVITE_ID, '00000000-0000-0000-0000-000000000001');
  });

  it('POST resend rejects a non-uuid id and maps refusals', async () => {
    expect((await resend('nope')).status).toBe(400);
    expect(members.resendPendingMember).not.toHaveBeenCalled();
    vi.mocked(members.resendPendingMember).mockRejectedValue(new AccessChangeError('Not found', 404));
    expect((await resend()).status).toBe(404);
  });
});
