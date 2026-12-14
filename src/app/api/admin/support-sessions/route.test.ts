import { beforeEach, describe, expect, it, vi } from 'vitest';

// Owners see and end the platform support sessions live in their org.
// auth, the org each user acts in and their role are mocked, and
// so are the sessions: one live in org A. Each email's prefix is its role and
// its domain its org.

const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b2';
const SESSION = '11111111-1111-4111-8111-111111111111';

let sessionEmail: string | null = null;
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn(async () => (sessionEmail ? { user: { email: sessionEmail }, authSessionId: 'sid-1' } : null)) }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: `id:${email}`, email }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async (profile: { email: string }) => (profile.email.endsWith('@a.com') ? ORG_A : ORG_B) }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => !email.startsWith('member@'),
  getOrgAccess: async (email: string) => ({ role: email.split('@')[0], disabled: false }),
}));

const live = {
  sessionId: SESSION,
  adminEmail: 'ops@example.com',
  target: 'member@a.com',
  reason: 'ticket 42',
  startedAt: '2026-11-17T12:00:00.000Z',
  expiresAt: '2026-11-17T13:00:00.000Z',
};
vi.mock('@/lib/platform/support', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/support')>()),
  listLiveSupportSessions: vi.fn(async (orgId: string) => (orgId === ORG_A ? [live] : [])),
  // As the real one: only a session live in that org is ended.
  endSupportSessionAsOrg: vi.fn(async ({ orgId, sessionId }: { orgId: string; sessionId: string }) =>
    orgId === ORG_A && sessionId === SESSION ? 'ended' : 'not-found',
  ),
}));

const { GET } = await import('./route');
const { DELETE } = await import('./[sessionId]/route');
const support = await import('@/lib/platform/support');

const end = (sessionId = SESSION, body: unknown = { reason: 'not expected' }) =>
  DELETE(new Request(`http://localhost/api/admin/support-sessions/${sessionId}`, { method: 'DELETE', body: JSON.stringify(body) }), {
    params: Promise.resolve({ sessionId }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  sessionEmail = 'owner@a.com';
});

describe('GET /api/admin/support-sessions', () => {
  it("lists the owner's own org's live sessions", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessions: [live] });
    expect(support.listLiveSupportSessions).toHaveBeenCalledWith(ORG_A);
  });

  it('refuses signed-out users, members and admins', async () => {
    sessionEmail = null;
    expect((await GET()).status).toBe(401);
    sessionEmail = 'member@a.com';
    expect((await GET()).status).toBe(403);
    sessionEmail = 'admin@a.com';
    const res = await GET();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: support.SUPPORT_OWNER_ONLY });
    expect(support.listLiveSupportSessions).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/admin/support-sessions/[sessionId]', () => {
  it('ends the session as the owner, with their reason', async () => {
    const res = await end();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ended: true });
    expect(support.endSupportSessionAsOrg).toHaveBeenCalledWith({ orgId: ORG_A, sessionId: SESSION, ownerEmail: 'owner@a.com', reason: 'not expected' });
  });

  it('takes no reason, or a blank one, as none', async () => {
    for (const body of [{}, { reason: '  ' }]) {
      expect((await end(SESSION, body)).status).toBe(200);
      expect(support.endSupportSessionAsOrg).toHaveBeenLastCalledWith(expect.objectContaining({ reason: null }));
    }
  });

  it("can't be done by a signed-out user, a member or an admin", async () => {
    sessionEmail = null;
    expect((await end()).status).toBe(401);
    sessionEmail = 'member@a.com';
    expect((await end()).status).toBe(403);
    sessionEmail = 'admin@a.com';
    expect((await end()).status).toBe(403);
    expect(support.endSupportSessionAsOrg).not.toHaveBeenCalled();
  });

  it("can't end another org's session: its owner gets 404, looked up in their own org only", async () => {
    sessionEmail = 'owner@b.com';
    const res = await end();
    expect(res.status).toBe(404);
    expect(support.endSupportSessionAsOrg).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_B, sessionId: SESSION }));
  });

  it('validates the id and the body', async () => {
    expect((await end('not-a-uuid')).status).toBe(400);
    expect((await end(SESSION, { reason: 'x'.repeat(501) })).status).toBe(400);
    expect((await end(SESSION, { reason: 'ok', extra: 1 })).status).toBe(400);
    const noBody = await DELETE(new Request(`http://localhost/api/admin/support-sessions/${SESSION}`, { method: 'DELETE' }), {
      params: Promise.resolve({ sessionId: SESSION }),
    });
    expect(noBody.status).toBe(400);
    expect(support.endSupportSessionAsOrg).not.toHaveBeenCalled();
  });
});
