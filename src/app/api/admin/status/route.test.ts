import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** /api/admin/status reports the verified impersonation target, never a raw cookie value. */

const ADMIN = 'admin@example.com';
const TARGET = 'someone@example.com';
// The admin's sign-in, which a started impersonation is bound to.
const SID = 'sid-1';

let sessionEmail: string | null = ADMIN;
let sessionSid: string | null = SID;
const jar = new Map<string, string>();
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: 'p-1', email }) }));

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => (sessionEmail ? { user: { email: sessionEmail }, ...(sessionSid && { authSessionId: sessionSid }) } : null)),
}));

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));

vi.mock('@/lib/admin', () => ({
  IMPERSONATION_MAX_AGE_SECONDS: 3600,
  isAdmin: async (email: string) => email === ADMIN,
  isDisabled: vi.fn(async (_email: string) => false),
  getAccount: vi.fn(async (_email: string, _opts?: unknown): Promise<{ role: string; disabled: boolean; profileId: string } | null> => ({ role: 'member', disabled: false, profileId: 'p-2' })),
  // Roles in the org, which a token's target must not outrank.
  getOrgAccess: async () => ({ role: 'member', disabled: false, profileId: 'p-2' }),
}));

// What getAuthenticatedUser also asks before honouring a token.
vi.mock('@/lib/orgs/stream-access', () => ({ signInAllowed: vi.fn(async (_email: string) => true) }));
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: vi.fn(async (_token: unknown) => false) }));
vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: vi.fn(async () => 'initialised') }));

// Support sessions: the DB's answers.
type Status = { active: boolean; stopped: import('@/lib/platform/support').SupportStop | null };
const supportStatus = vi.hoisted(() => vi.fn(async (_token: unknown): Promise<Status> => ({ active: true, stopped: null })));
vi.mock('@/lib/platform/support', () => ({ supportSessionStatus: supportStatus }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: vi.fn(async () => true) }));
vi.mock('@/lib/platform/orgs', () => ({ getPlatformOrg: async (id: string) => ({ id, name: 'Acme', status: 'active' }) }));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
  }),
}));

const { GET } = await import('./route');
const { signImpersonationToken, signSupportToken } = await import('@/lib/impersonation-token');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
const { isOrgMemberEmail } = await import('@/lib/orgs/membership');
const { isDisabled, getAccount } = await import('@/lib/admin');
const { signInAllowed } = await import('@/lib/orgs/stream-access');
const { impersonationStopped } = await import('@/lib/impersonation-stop');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  sessionEmail = ADMIN;
  sessionSid = SID;
  vi.mocked(sessionSignedOut).mockReset().mockResolvedValue(false);
  jar.clear();
  // An unused mockResolvedValueOnce must not leak into the next case.
  vi.mocked(isOrgMemberEmail).mockReset().mockResolvedValue(true);
  vi.mocked(signInAllowed).mockReset().mockResolvedValue(true);
  vi.mocked(getAccount).mockReset().mockResolvedValue({ role: 'member', disabled: false, profileId: 'p-2' });
  vi.mocked(impersonationStopped).mockReset().mockResolvedValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/admin/status', () => {
  it('reports the target from a valid token', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    const res = await GET();
    expect(await res.json()).toEqual({ isAdmin: true, impersonating: TARGET });
  });

  it('reports the target normalised, as requests act as it, not as the admin typed it', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: ' Someone@Example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await (await GET()).json()).toEqual({ isAdmin: true, impersonating: TARGET });
  });

  it('ignores a forged plain-email cookie', async () => {
    jar.set('admin-impersonate', TARGET);
    const res = await GET();
    expect(await res.json()).toEqual({ isAdmin: true, impersonating: null });
  });

  it('ignores a token issued to a different admin', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: 'other@example.com', orgId: SINGLE_ORG_ID, sid: SID }));
    const res = await GET();
    expect(await res.json()).toEqual({ isAdmin: true, impersonating: null });
  });

  it('ignores a token started under an earlier sign-in', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    sessionSid = 'sid-2';
    expect(await (await GET()).json()).toEqual({ isAdmin: true, impersonating: null });
  });

  it('refuses a session with no sign-in id, which nothing could sign out, rather than report on it', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    sessionSid = null;
    expect((await GET()).status).toBe(401);
    expect(sessionSignedOut).not.toHaveBeenCalled();
  });

  it('ignores a token started in another org than the one the admin acts in', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: '00000000-0000-0000-0000-0000000000b2', sid: SID }));
    const res = await GET();
    expect(await res.json()).toEqual({ isAdmin: true, impersonating: null });
  });

  describe('reports none whenever requests would run as the admin', () => {
    beforeEach(() => {
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    });

    it.each([
      ['the target left the org', () => vi.mocked(isOrgMemberEmail).mockResolvedValueOnce(false)],
      ['the sign-in policy no longer admits the target', () => vi.mocked(signInAllowed).mockResolvedValueOnce(false)],
      ['the target was disabled', () => vi.mocked(getAccount).mockResolvedValueOnce({ role: 'member', disabled: true, profileId: 'p-2' })],
      ['the target has no account', () => vi.mocked(getAccount).mockResolvedValueOnce(null).mockResolvedValueOnce(null)],
      ['the start was stopped (Exit in another browser)', () => vi.mocked(impersonationStopped).mockResolvedValueOnce(true)],
    ])('%s', async (_why, arrange) => {
      arrange();
      expect(await (await GET()).json()).toEqual({ isAdmin: true, impersonating: null });
    });

    it('answers 503, not "none", when a check fails, logging only the error code', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(getAccount).mockRejectedValueOnce(Object.assign(new Error('connection refused for someone@example.com'), { code: 'ECONNREFUSED' }));
      const res = await GET();
      expect(res.status).toBe(503);
      expect(await res.json()).not.toHaveProperty('impersonating');
      expect(error).toHaveBeenCalledWith('[impersonation] status check failed:', 'Error (ECONNREFUSED)');
      expect(JSON.stringify(error.mock.calls)).not.toContain(TARGET);
      error.mockRestore();
      // The next good check reports the target again.
      expect(await (await GET()).json()).toEqual({ isAdmin: true, impersonating: TARGET });
    });
  });

  it('rejects anonymous requests', async () => {
    sessionEmail = null;
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it("rejects a copy of a signed-out admin's cookie", async () => {
    sessionSid = 'sid-1';
    vi.mocked(sessionSignedOut).mockResolvedValueOnce(true);
    expect((await GET()).status).toBe(401);
    expect(sessionSignedOut).toHaveBeenLastCalledWith('sid-1');

    expect(await (await GET()).json()).toEqual({ isAdmin: true, impersonating: null });
  });

  it("answers 503, not 401, when the sign-out can't be checked, so the banner keeps what it showed", async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED secret-host'));
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).not.toHaveProperty('impersonating');
    expect(log).toHaveBeenCalledExactlyOnceWith('[auth] sign-out check failed, answering unavailable:', 'Error');
    log.mockRestore();
    // The next good check reports the target again.
    expect(await (await GET()).json()).toEqual({ isAdmin: true, impersonating: TARGET });
  });

  describe("a platform admin's support session", () => {
    const OPS = 'ops@example.com';
    const ORG = '00000000-0000-4000-8000-0000000000a1';
    const exp = Math.floor(Date.now() / 1000) + 600;

    beforeEach(() => {
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', OPS);
      sessionEmail = OPS;
      supportStatus.mockReset().mockResolvedValue({ active: true, stopped: null });
      jar.set('platform-support', signSupportToken({ sessionId: 's-1', target: 'Member@Acme.com', actor: OPS, orgId: ORG, sid: SID, exp }));
    });

    it('reports the target, the org and the expiry, and no admin rights', async () => {
      expect(await (await GET()).json()).toEqual({
        isAdmin: false,
        impersonating: 'member@acme.com',
        support: { orgId: ORG, orgName: 'Acme', expiresAt: new Date(exp * 1000).toISOString() },
      });
    });

    it('reports none for a session started under an earlier sign-in, stopped or not', async () => {
      sessionSid = 'sid-2';
      expect(await (await GET()).json()).toEqual({ isAdmin: false, impersonating: null });
      supportStatus.mockResolvedValue({ active: false, stopped: { why: 'org-suspended' } });
      expect(await (await GET()).json()).toEqual({ isAdmin: false, impersonating: null });
      // A session with no sid is refused itself.
      sessionSid = null;
      expect((await GET()).status).toBe(401);
      expect(supportStatus).not.toHaveBeenCalled();
    });

    it('reports none once the session has ended server-side', async () => {
      supportStatus.mockResolvedValue({ active: false, stopped: null });
      expect(await (await GET()).json()).toEqual({ isAdmin: false, impersonating: null });
    });

    it.each([
      { why: 'ended-by-org', by: 'owner@acme.com', reason: 'not expected' },
      { why: 'org-suspended' },
      { why: 'org-deleted' },
    ] as const)('says why it stopped server-side: $why', async (stopped) => {
      supportStatus.mockResolvedValue({ active: false, stopped });
      expect(await (await GET()).json()).toEqual({
        isAdmin: false,
        impersonating: 'member@acme.com',
        support: { orgId: ORG, orgName: 'Acme', expiresAt: new Date(exp * 1000).toISOString(), stopped },
      });
    });

    it('says the member was removed', async () => {
      vi.mocked(isOrgMemberEmail).mockResolvedValueOnce(false);
      expect(await (await GET()).json()).toMatchObject({ impersonating: 'member@acme.com', support: { orgId: ORG, stopped: { why: 'member-removed' } } });
    });

    it("says the member's account was disabled", async () => {
      vi.mocked(isDisabled).mockResolvedValueOnce(true);
      expect(await (await GET()).json()).toMatchObject({ impersonating: 'member@acme.com', support: { orgId: ORG, stopped: { why: 'account-disabled' } } });
    });
  });
});
