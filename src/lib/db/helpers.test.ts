import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * getAuthenticatedUser only honours the impersonation cookie when it carries a
 * valid token issued to the signed-in admin. auth, the admin list, the cookie
 * store and ensureProfile are mocked, and so is the org the admin acts in
 * (activeOrg): they administer every org and the target is in every org, so
 * only the token's start org decides.
 */

const ADMIN = 'admin@example.com';
const TARGET = 'someone@example.com';
const ORG_A = '00000000-0000-0000-0000-0000000000a1';
const ORG_B = '00000000-0000-0000-0000-0000000000b2';

let sessionEmail: string | null = ADMIN;
// The session's sid, which src/auth.ts's session callback copies.
// An impersonation token is bound to the one it was started under.
const SID = 'sid-1';
let sessionSid: string | undefined;
const jar = new Map<string, string>();
let activeOrg: string;
// Disabled accounts, by normalised email (single-tenant removal disables them).
const disabled = new Set<string>();
// Emails with no profile (never signed in, or deleted); every other one has one.
const noAccount = new Set<string>();
// Roles in the org the admin acts in, by normalised email; anyone else is a member.
const roles = new Map<string, string>();

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => (sessionEmail ? { user: { email: sessionEmail }, ...(sessionSid && { authSessionId: sessionSid }) } : null)),
}));

vi.mock('@/lib/admin', () => ({
  IMPERSONATION_MAX_AGE_SECONDS: 3600,
  isAdmin: async (email: string) => email.toLowerCase() === ADMIN,
  isDisabled: vi.fn(async (email: string) => disabled.has(email.toLowerCase())),
  getAccount: vi.fn(async (email: string) =>
    noAccount.has(email.toLowerCase()) ? null : { role: 'member', disabled: disabled.has(email.toLowerCase()), profileId: `id:${email.toLowerCase()}` },
  ),
  getOrgAccess: vi.fn(async (email: string, _orgId: string, _opts?: { fresh?: boolean }) =>
    noAccount.has(email.toLowerCase())
      ? null
      : { role: roles.get(email.toLowerCase()) ?? 'member', disabled: disabled.has(email.toLowerCase()), profileId: `id:${email.toLowerCase()}` },
  ),
}));

vi.mock('@/lib/orgs/context', () => ({
  resolveOrgId: vi.fn(async (user: { actingOrgId?: string }) => user.actingOrgId ?? activeOrg),
}));

vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: vi.fn(async (_email: string, _orgId: string) => true) }));

// The single-tenant sign-in policy: every email passes unless a case says otherwise.
vi.mock('@/lib/orgs/stream-access', () => ({ signInAllowed: vi.fn(async (_email: string) => true) }));

// Support sessions: whether one is on, and its request audit, are the DB's.
const supportDb = vi.hoisted(() => ({
  supportSessionStatus: vi.fn(async (_token: unknown) => ({ active: true, stopped: null as import('@/lib/platform/support').SupportStop | null })),
  recordSupportRequest: vi.fn(async (_token: unknown, _method: string, _path: string) => {}),
}));
vi.mock('@/lib/platform/support', () => supportDb);
let requestStamp: string | null = 'GET /';

vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: vi.fn(async () => 'initialised') }));

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));

// Whether a start has a stop row is the DB's.
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: vi.fn(async (_token: unknown) => false) }));

vi.mock('./ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: `id:${email}`, email })),
}));

// Outside a request (cron jobs) cookies() throws.
let outsideRequest = false;
vi.mock('next/headers', () => ({
  cookies: async () => {
    if (outsideRequest) throw new Error('`cookies` was called outside a request scope');
    return {
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    };
  },
  headers: async () => new Headers(requestStamp === null ? {} : { 'x-query-support-request': requestStamp }),
}));

const { getAuthenticatedUser, markImpersonationStopped } = await import('./helpers');
const { SINGLE_ORG_ID } = await import('./schema');
const { signImpersonationToken, signSupportToken } = await import('@/lib/impersonation-token');
const { isOrgMemberEmail } = await import('@/lib/orgs/membership');
const { isDisabled } = await import('@/lib/admin');
const { bootstrapRoles } = await import('@/lib/roles/bootstrap');
const { ensureProfile } = await import('./ensure-profile');
const { getAccount, getOrgAccess } = await import('@/lib/admin');
const { impersonationStopped } = await import('@/lib/impersonation-stop');
const { signInAllowed } = await import('@/lib/orgs/stream-access');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  sessionEmail = ADMIN;
  sessionSid = SID;
  activeOrg = SINGLE_ORG_ID;
  jar.clear();
  disabled.clear();
  noAccount.clear();
  roles.clear();
  vi.mocked(getOrgAccess).mockClear();
  vi.mocked(ensureProfile).mockClear();
  vi.mocked(impersonationStopped).mockReset().mockResolvedValue(false);
  vi.mocked(bootstrapRoles).mockClear();
  requestStamp = 'GET /';
  outsideRequest = false;
  supportDb.supportSessionStatus.mockReset().mockResolvedValue({ active: true, stopped: null });
  supportDb.recordSupportRequest.mockReset().mockResolvedValue(undefined);
  vi.mocked(isOrgMemberEmail).mockClear();
  vi.mocked(getAccount).mockClear();
  vi.mocked(signInAllowed).mockReset().mockResolvedValue(true);
  vi.mocked(sessionSignedOut).mockReset().mockResolvedValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  // A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
  vi.restoreAllMocks();
});

describe('getAuthenticatedUser', () => {
  it("hands streams the session's sid, as the admin and while impersonating", async () => {
    sessionSid = 'sid-1';
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: 'sid-1' });
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, realEmail: ADMIN, authSessionId: 'sid-1' });
  });

  it("refuses a copy of a signed-out session's cookie, as the admin and while impersonating", async () => {
    sessionSid = 'sid-out';
    vi.mocked(sessionSignedOut).mockImplementation(async (sid) => sid === 'sid-out');
    expect(await getAuthenticatedUser()).toBeNull();
    expect(sessionSignedOut).toHaveBeenLastCalledWith('sid-out');
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toBeNull();
    expect(ensureProfile).not.toHaveBeenCalled();
    // The same user's other sign-in is not signed out.
    sessionSid = 'sid-other-device';
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: 'sid-other-device' }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, authSessionId: 'sid-other-device' });
  });

  it("refuses the request when the sign-out can't be checked, logging only the error's class", async () => {
    sessionSid = 'sid-1';
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED secret-host'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await getAuthenticatedUser()).toBeNull();
    expect(log).toHaveBeenCalledExactlyOnceWith('[auth] sign-out check failed, refusing the request:', 'Error');
    log.mockRestore();
    expect(await getAuthenticatedUser()).toMatchObject({ email: ADMIN, authSessionId: 'sid-1' });
  });

  it('refuses a session without a sid, which nothing could sign out, without asking the DB', async () => {
    sessionSid = undefined;
    expect(await getAuthenticatedUser()).toBeNull();
    expect(sessionSignedOut).not.toHaveBeenCalled();
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it('never honours an impersonation cookie from an earlier sign-in', async () => {
    // Started under sid-1, whose cookie then expired or was refused by the jwt
    // callback: no sign-out event ran, so this cookie stayed behind.
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    sessionSid = 'sid-2';
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: 'sid-2' });
    // A session with no sid matches none, and is refused itself.
    sessionSid = undefined;
    expect(await getAuthenticatedUser()).toBeNull();
    // The sign-in that started it still does.
    sessionSid = SID;
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
  });

  it('impersonates with a valid token issued to the admin', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({
      id: `id:${TARGET}`,
      email: TARGET,
      isImpersonating: true,
      realEmail: ADMIN,
      realUserId: `id:${ADMIN}`,
      actingOrgId: SINGLE_ORG_ID,
      // Kept for streams to re-check.
      impersonationToken: { target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID, startId: expect.any(String), exp: expect.any(Number) },
      authSessionId: SID,
    });
  });

  it('returns the normalised email for a mixed-case impersonation target', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: 'Someone@Example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({
      id: `id:${TARGET}`,
      email: TARGET,
      isImpersonating: true,
      realEmail: ADMIN,
      realUserId: `id:${ADMIN}`,
      actingOrgId: SINGLE_ORG_ID,
      impersonationToken: expect.objectContaining({ target: 'Someone@Example.com' }),
      authSessionId: SID,
    });
  });

  it('impersonates in a non-deployment org it was started in', async () => {
    activeOrg = ORG_A;
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG_A, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true, actingOrgId: ORG_A });
  });

  it('stops impersonating once the admin acts in another org, and it does not come back in a third', async () => {
    activeOrg = ORG_A;
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG_A, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ isImpersonating: true, actingOrgId: ORG_A });

    // Switched away (or fell back to the deployment's org on losing ORG_A).
    for (const org of [ORG_B, SINGLE_ORG_ID]) {
      activeOrg = org;
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    }
  });

  it('ignores a deployment-org token while the admin acts in another org', async () => {
    activeOrg = ORG_B;
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it('ignores the token once its target is disabled, as for a non-member (single-tenant removal)', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: 'Someone@Example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });

    disabled.add(TARGET);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    // Single-tenant the target is always a member: only the disabled check refuses it.
    expect(isOrgMemberEmail).toHaveBeenLastCalledWith('Someone@Example.com', SINGLE_ORG_ID);
    vi.mocked(isOrgMemberEmail).mockResolvedValueOnce(false);
    disabled.clear();
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  describe("never a role above the admin's own, asked on every request", () => {
    it('runs the request as the admin once the target is promoted above them', async () => {
      roles.set(ADMIN, 'admin');
      roles.set(TARGET, 'admin');
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
      expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });

      roles.set(TARGET, 'owner');
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    });

    it('runs the request as the admin once an owner impersonating an owner is demoted to admin', async () => {
      roles.set(ADMIN, 'owner');
      roles.set(TARGET, 'owner');
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
      expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });

      roles.set(ADMIN, 'admin');
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    });

    it("reads both roles in the token's org, not the deployment's", async () => {
      activeOrg = ORG_A;
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG_A, sid: SID }));
      expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
      expect(getOrgAccess).toHaveBeenCalledWith(ADMIN, ORG_A);
      expect(getOrgAccess).toHaveBeenCalledWith(TARGET, ORG_A);
    });

    it("asks the target's role again, uncached, when the cache still holds a miss", async () => {
      // The admin's role, then a cached miss for the target's.
      vi.mocked(getOrgAccess)
        .mockImplementationOnce(async (email: string) => ({ role: 'admin', disabled: false, profileId: `id:${email}` }))
        .mockImplementationOnce(async () => null);
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
      expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
      expect(getOrgAccess).toHaveBeenLastCalledWith(TARGET, SINGLE_ORG_ID, { fresh: true });
    });
  });

  it('ignores the token once its target is disabled in a non-deployment org too', async () => {
    activeOrg = ORG_A;
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG_A, sid: SID }));
    disabled.add(TARGET);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it('ignores a token whose target has no account, and creates none for it', async () => {
    // A token from before POST checked for one, or a target deleted since (deletion clears the email).
    noAccount.add(TARGET);
    jar.set('admin-impersonate', signImpersonationToken({ target: 'Someone@Example.com', actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(ensureProfile).not.toHaveBeenCalledWith({ email: expect.stringMatching(/someone/i) });
  });

  it("runs the request as the admin once the sign-in policy no longer admits the target, single-tenant", async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });

    // Its domain dropped from the policy after the start.
    vi.mocked(signInAllowed).mockImplementation(async (email: string) => email.toLowerCase() !== TARGET);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(signInAllowed).toHaveBeenLastCalledWith(TARGET);
  });

  it("runs the request as the admin, never the target, when the sign-in policy can't be read", async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    vi.mocked(signInAllowed).mockRejectedValueOnce(new Error('Sign-in settings unavailable'));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it('does not ask the sign-in policy about the target multi-tenant, where any account keeps its session', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    activeOrg = ORG_A;
    vi.mocked(signInAllowed).mockResolvedValue(false);
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: ORG_A, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    expect(signInAllowed).not.toHaveBeenCalled();
  });

  it("asks again, uncached, when this replica's cache still holds a miss for the target", async () => {
    // Cached before the target's first sign-in; POST's fresh read refreshed another replica.
    vi.mocked(getAccount).mockResolvedValueOnce(null);
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ id: `id:${TARGET}`, email: TARGET, isImpersonating: true });
    expect(getAccount).toHaveBeenLastCalledWith(TARGET, { fresh: true });
  });

  it('runs a request whose token was stopped as the admin: Exit in another browser, or a switch', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-copied', sid: SID }));
    vi.mocked(impersonationStopped).mockResolvedValue(true);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(impersonationStopped).toHaveBeenCalledWith(expect.objectContaining({ startId: 'start-copied', orgId: SINGLE_ORG_ID }));
  });

  it('asks about each start at most once per 30 s, so a stop lands within that', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    vi.mocked(impersonationStopped).mockResolvedValue(true);
    vi.advanceTimersByTime(29_000);
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    expect(impersonationStopped).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(impersonationStopped).toHaveBeenCalledTimes(2);

    // Another start is its own entry, asked on its first request.
    vi.mocked(impersonationStopped).mockResolvedValue(false);
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    expect(impersonationStopped).toHaveBeenCalledTimes(3);
  });

  it('refuses a start marked stopped on this replica at once, though its last check said not stopped', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-exited-here', sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    // Exit, or a switch, on this replica wrote its stop row.
    markImpersonationStopped('start-exited-here');
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(impersonationStopped).toHaveBeenCalledTimes(1);
  });

  it("keeps a local stop past the 30 s TTL until the token's exp, when no stop was recorded anywhere", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const cookie = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-unrecorded', sid: SID });
    jar.set('admin-impersonate', cookie);
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    // Exit's every write failed: the DB never learns of the stop.
    markImpersonationStopped('start-unrecorded', Math.floor(Date.now() / 1000) + 3600);
    vi.advanceTimersByTime(31_000);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    vi.advanceTimersByTime(30 * 60_000);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(impersonationStopped).toHaveBeenCalledTimes(1);
  });

  it("drops a local stop once the token's exp passes", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    markImpersonationStopped('start-short', Math.floor(Date.now() / 1000) + 60);
    vi.advanceTimersByTime(61_000);
    // Only to reach the cache: a live token can't carry an expired start's id.
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-short', sid: SID }));
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    expect(impersonationStopped).toHaveBeenCalledTimes(1);
  });

  it('keeps a mark made while a check was in flight, rather than its older answer', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, startId: 'start-racing', sid: SID }));
    let answer!: (stopped: boolean) => void;
    vi.mocked(impersonationStopped).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const pending = getAuthenticatedUser();
    await vi.waitFor(() => expect(impersonationStopped).toHaveBeenCalledTimes(1));
    markImpersonationStopped('start-racing');
    answer(false);
    expect(await pending).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it("runs the request as the admin, never the target, when the stop can't be checked, and asks again next time", async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    vi.mocked(impersonationStopped).mockRejectedValueOnce(new Error('db down'));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, isImpersonating: true });
    expect(impersonationStopped).toHaveBeenCalledTimes(2);
  });

  it("logs a check that fails once, by its class and code only, never the query's params", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
      // As drizzle throws it: the message quotes the params, the pg cause carries the SQLSTATE.
      const failed = new Error(`Failed query: select ...\nparams: ${SINGLE_ORG_ID},impersonation.stop,start-1`, {
        cause: Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }),
      });
      vi.mocked(impersonationStopped).mockRejectedValueOnce(failed);
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith('[impersonation] check failed, acting as the admin:', 'Error (57P01)');
    } finally {
      error.mockRestore();
    }
  });

  it('logs nothing outside a request (cron), or for a request with no impersonation cookie', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      outsideRequest = true;
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
      outsideRequest = false;
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('ignores a forged plain-email cookie', async () => {
    jar.set('admin-impersonate', TARGET);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it('ignores an expired token', async () => {
    jar.set(
      'admin-impersonate',
      signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }, Date.now() - 2 * 3600 * 1000),
    );
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it('ignores a token issued to a different admin', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: 'other@example.com', orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });

  it('ignores a valid token once the user is no longer an admin', async () => {
    sessionEmail = 'user@example.com';
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: sessionEmail, orgId: SINGLE_ORG_ID, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({ id: 'id:user@example.com', email: 'user@example.com', authSessionId: SID });
  });

  it('offers the first-owner claim to the signed-in user, never to an impersonation target', async () => {
    await getAuthenticatedUser();
    expect(bootstrapRoles).toHaveBeenCalledWith({ signedInEmail: ADMIN });

    vi.mocked(bootstrapRoles).mockClear();
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: SID }));
    await getAuthenticatedUser();
    expect(bootstrapRoles).not.toHaveBeenCalled();
  });

  it('still authenticates when role bootstrap fails', async () => {
    vi.mocked(bootstrapRoles).mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: SID });
  });
});

describe('getAuthenticatedUser: platform support sessions', () => {
  const OPS = 'ops@example.com';
  const MEMBER = 'member@acme.com';
  const support = (over: Partial<{ sessionId: string; target: string; actor: string; orgId: string; sid: string; exp: number }> = {}) =>
    signSupportToken({ sessionId: 's-1', target: MEMBER, actor: OPS, orgId: ORG_A, sid: SID, exp: Math.floor(Date.now() / 1000) + 600, ...over });
  const asSupport = {
    id: `id:${MEMBER}`,
    email: MEMBER,
    isImpersonating: true,
    realEmail: OPS,
    realUserId: `id:${OPS}`,
    actingOrgId: ORG_A,
    supportSessionId: 's-1',
    supportToken: expect.objectContaining({ sessionId: 's-1', orgId: ORG_A, target: MEMBER, actor: OPS }),
    authSessionId: SID,
  };

  beforeEach(() => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', OPS);
    sessionEmail = OPS;
    // The admin's own org is another one: the token's org is the one they act in.
    activeOrg = ORG_B;
  });

  it("acts as the member in the token's org while the session is on, auditing no read", async () => {
    jar.set('platform-support', support());
    expect(await getAuthenticatedUser()).toEqual(asSupport);
    expect(supportDb.supportSessionStatus).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-1', orgId: ORG_A }), expect.any(Date));
    expect(isOrgMemberEmail).toHaveBeenCalledWith(MEMBER, ORG_A);
    expect(supportDb.recordSupportRequest).not.toHaveBeenCalled();
    expect(bootstrapRoles).not.toHaveBeenCalled();
  });

  it('takes precedence over an org-admin impersonation cookie', async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: OPS, orgId: ORG_B, sid: SID }));
    jar.set('platform-support', support());
    expect(await getAuthenticatedUser()).toEqual(asSupport);
  });

  it('audits every mutation, with its method and path, before acting', async () => {
    jar.set('platform-support', support());
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      requestStamp = `${method} /api/dashboards/d-1`;
      expect(await getAuthenticatedUser()).toEqual(asSupport);
      expect(supportDb.recordSupportRequest).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 's-1', orgId: ORG_A }), method, '/api/dashboards/d-1');
    }
  });

  it('audits a request the proxy did not stamp as unknown, rather than skip it', async () => {
    jar.set('platform-support', support());
    requestStamp = null;
    expect(await getAuthenticatedUser()).toEqual(asSupport);
    expect(supportDb.recordSupportRequest).toHaveBeenCalledWith(expect.anything(), 'unknown', 'unknown');
  });

  it('refuses a mutation whose audit row cannot be written (no user at all, not the admin)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    jar.set('platform-support', support());
    requestStamp = 'POST /api/sessions';
    supportDb.recordSupportRequest.mockRejectedValueOnce(new Error('db down'));
    expect(await getAuthenticatedUser()).toBeNull();
    error.mockRestore();
  });

  it("refuses the request when a support cookie can't be checked, rather than run it as the admin", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    jar.set('platform-support', support());
    supportDb.supportSessionStatus.mockRejectedValueOnce(new Error('db down'));
    expect(await getAuthenticatedUser()).toBeNull();
    // With no support cookie, the DB is never asked.
    jar.clear();
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
    expect(supportDb.supportSessionStatus).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('ends server-side: one its admin ended, or expired (no start, or their own end row), is ignored', async () => {
    jar.set('platform-support', support());
    supportDb.supportSessionStatus.mockResolvedValue({ active: false, stopped: null });
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
  });

  it.each([
    ['one of the org\'s owners ended it', { why: 'ended-by-org', by: 'owner@acme.com', reason: 'not expected' }],
    ['the org was suspended', { why: 'org-suspended' }],
    ['the org was deleted', { why: 'org-deleted' }],
  ] as const)('refuses every request once %s, rather than run it as the admin, auditing none', async (_why, stopped) => {
    jar.set('platform-support', support());
    supportDb.supportSessionStatus.mockResolvedValue({ active: false, stopped });
    for (const stamp of ['GET /', 'POST /api/sessions']) {
      requestStamp = stamp;
      expect(await getAuthenticatedUser()).toBeNull();
    }
    expect(supportDb.recordSupportRequest).not.toHaveBeenCalled();
    expect(bootstrapRoles).not.toHaveBeenCalled();
    // Leaving clears the cookie: the admin is themselves again.
    jar.clear();
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
  });

  it('ignores a token past its expiry without asking the DB', async () => {
    jar.set('platform-support', support({ exp: Math.floor(Date.now() / 1000) - 1 }));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
    expect(supportDb.supportSessionStatus).not.toHaveBeenCalled();
  });

  it('is honoured only for a platform admin, and only the one it was issued to', async () => {
    jar.set('platform-support', support());
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });

    vi.stubEnv('PLATFORM_ADMIN_EMAILS', `${OPS},other-ops@example.com`);
    sessionEmail = 'other-ops@example.com';
    expect(await getAuthenticatedUser()).toEqual({ id: 'id:other-ops@example.com', email: 'other-ops@example.com', authSessionId: SID });
    expect(supportDb.supportSessionStatus).not.toHaveBeenCalled();
  });

  it('never honours a support cookie from an earlier sign-in', async () => {
    // Started under sid-1, whose cookie then expired or was refused by the jwt
    // callback: no sign-out event ran, so this cookie stayed behind.
    jar.set('platform-support', support());
    expect(await getAuthenticatedUser()).toEqual(asSupport);
    sessionSid = 'sid-2';
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: 'sid-2' });
    // Nor refused for it once it stopped server-side: the DB isn't asked.
    supportDb.supportSessionStatus.mockResolvedValue({ active: false, stopped: { why: 'org-suspended' } });
    requestStamp = 'POST /api/sessions';
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: 'sid-2' });
    expect(supportDb.supportSessionStatus).toHaveBeenCalledTimes(1);
    expect(supportDb.recordSupportRequest).not.toHaveBeenCalled();
    // A session with no sid matches none, and is refused itself.
    sessionSid = undefined;
    expect(await getAuthenticatedUser()).toBeNull();
    // The sign-in that started it still does.
    supportDb.supportSessionStatus.mockResolvedValue({ active: true, stopped: null });
    requestStamp = 'GET /';
    sessionSid = SID;
    expect(await getAuthenticatedUser()).toEqual(asSupport);
  });

  it("can't be carried into another org: a re-pointed token is refused, a valid one acts only in its own", async () => {
    const token = support();
    const [payload, sig] = token.split('.');
    const moved = { ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')), orgId: ORG_B };
    jar.set('platform-support', `${Buffer.from(JSON.stringify(moved)).toString('base64url')}.${sig}`);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });

    // Switching the org the admin acts in changes nothing about the token's.
    jar.set('platform-support', token);
    for (const org of [ORG_B, SINGLE_ORG_ID]) {
      activeOrg = org;
      expect(await getAuthenticatedUser()).toMatchObject({ actingOrgId: ORG_A });
    }
  });

  it("is never honoured in the deployment's own org", async () => {
    jar.set('platform-support', support({ orgId: SINGLE_ORG_ID }));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
    expect(supportDb.supportSessionStatus).not.toHaveBeenCalled();
  });

  it('refuses every request once the member has left the org, rather than run it as the admin', async () => {
    jar.set('platform-support', support());
    vi.mocked(isOrgMemberEmail).mockResolvedValue(false);
    try {
      for (const stamp of ['GET /', 'POST /api/sessions']) {
        requestStamp = stamp;
        expect(await getAuthenticatedUser()).toBeNull();
      }
      expect(supportDb.recordSupportRequest).not.toHaveBeenCalled();
      jar.clear();
      expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
    } finally {
      vi.mocked(isOrgMemberEmail).mockResolvedValue(true);
    }
  });

  it('refuses every request once the member is disabled, though still a member, rather than run it as the admin', async () => {
    jar.set('platform-support', support());
    expect(await getAuthenticatedUser()).toEqual(asSupport);

    disabled.add(MEMBER);
    for (const stamp of ['GET /', 'POST /api/sessions']) {
      requestStamp = stamp;
      expect(await getAuthenticatedUser()).toBeNull();
    }
    expect(isOrgMemberEmail).toHaveBeenLastCalledWith(MEMBER, ORG_A);
    expect(supportDb.recordSupportRequest).not.toHaveBeenCalled();
    jar.clear();
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
  });

  it("refuses the request when the member's disabled check fails, rather than run it as the member or the admin", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    jar.set('platform-support', support());
    for (const stamp of ['GET /', 'POST /api/sessions']) {
      requestStamp = stamp;
      vi.mocked(isDisabled).mockRejectedValueOnce(new Error('db down'));
      expect(await getAuthenticatedUser()).toBeNull();
    }
    expect(isDisabled).toHaveBeenCalledWith(MEMBER);
    expect(supportDb.recordSupportRequest).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("is not an org-admin impersonation token's way in either", async () => {
    jar.set('platform-support', signImpersonationToken({ target: MEMBER, actor: OPS, orgId: ORG_A, sid: SID }));
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${OPS}`, email: OPS, authSessionId: SID });
  });
});
