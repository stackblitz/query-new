import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextAuthConfig } from 'next-auth';

/**
 * Sign-out ends a platform admin's support session as leaving it does,
 * as it ends an impersonation: src/auth.ts's
 * events.signOut and getAuthenticatedUser run for real, so signing back in
 * acts as the admin in their own org. next-auth is mocked to capture the
 * config and serve the session; the cookie jar and the support session's
 * audit rows (the DB's, answered from the rows written here) are mocked.
 */

const OPS = 'ops@example.com';
const MEMBER = 'member@acme.com';
const ORG = '00000000-0000-0000-0000-0000000000a1';
const OWN_ORG = '00000000-0000-0000-0000-0000000000b2';

const jar = new Map<string, string>();
type Row = { action: 'support.end'; sessionId: string; actorEmail: string };
const rows: Row[] = [];
// A session stopped server-side other than by its admin.
const stoppedByOrg = new Set<string>();

const supportDb = vi.hoisted(() => ({
  supportSessionStatus: vi.fn(),
  endSupportSession: vi.fn(),
  recordSupportRequest: vi.fn(async () => {}),
}));
vi.mock('@/lib/platform/support', () => supportDb);

// The admin is signed in throughout: after signing out, again. sid is the
// sign-in a support session is started under and bound to.
const { nextAuth, session } = vi.hoisted(() => {
  const session = { sid: 'sid-1' };
  const auth = vi.fn(async () => ({ user: { email: 'ops@example.com' }, authSessionId: session.sid }));
  return { session, nextAuth: vi.fn((_config: () => Promise<NextAuthConfig>) => ({ handlers: {}, auth, signIn: vi.fn(), signOut: vi.fn() })) };
});
vi.mock('next-auth', () => ({ default: nextAuth }));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, options: { maxAge?: number }) => {
      if (options.maxAge === 0) jar.delete(name);
      else jar.set(name, value);
    },
  }),
  headers: async () => new Headers({ 'x-query-support-request': 'GET /api/sessions' }),
}));

vi.mock('@/lib/admin', () => ({
  IMPERSONATION_MAX_AGE_SECONDS: 3600,
  isAdmin: async () => false,
  isDisabled: async () => false,
  getAccount: async (email: string) => ({ role: 'member', disabled: false, profileId: `id:${email.toLowerCase()}` }),
}));
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: async ({ email }: { email: string }) => ({ id: `id:${email}`, email }),
  recordSignIn: async () => {},
}));
// The org a user without a support session acts in: the admin's own.
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async (user: { actingOrgId?: string }) => user.actingOrgId ?? OWN_ORG }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: async () => true }));
vi.mock('@/lib/orgs/stream-access', () => ({ signInAllowed: async () => true }));
vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: async () => 'initialised' }));
vi.mock('@/lib/roles/members', () => ({ acceptPendingMember: async () => null }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', providers: [], allowedEmailDomains: ['example.com'], allowedEmails: [] }),
}));
const { recordAuditEvent } = vi.hoisted(() => ({ recordAuditEvent: vi.fn(async (_event: unknown) => {}) }));
vi.mock('@/lib/audit', () => ({ recordAuditEvent }));
vi.mock('@/lib/auth/revoked-tokens', async (actual) => ({
  ...(await actual<typeof import('@/lib/auth/revoked-tokens')>()),
  recordSignOut: async () => {},
  // Whether a session has signed out is the DB's.
  sessionSignedOut: async () => false,
}));
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: async () => false }));
// The real Exit, unless a test makes it throw.
const exitFault = vi.hoisted(() => ({ throws: false }));
vi.mock('@/lib/impersonation-exit', async (actual) => {
  const real = await actual<typeof import('@/lib/impersonation-exit')>();
  return {
    ...real,
    stopImpersonation: async (...args: Parameters<typeof real.stopImpersonation>) => {
      if (exitFault.throws) throw new Error('exit failed');
      return real.stopImpersonation(...args);
    },
  };
});

await import('@/auth');
const config = await nextAuth.mock.calls[0][0]();
const signOut = (email: string) => config.events!.signOut!({ token: { sid: 'sid-1', email } });
const { getAuthenticatedUser } = await import('@/lib/db/helpers');
const { resolveOrgId } = await import('@/lib/orgs/context');
const { signImpersonationToken, signSupportToken } = await import('@/lib/impersonation-token');

let sessionN = 0;
function startSupport(actor = OPS, expInSeconds = 1800): { cookie: string; sessionId: string } {
  const sessionId = `s-${++sessionN}`;
  const cookie = signSupportToken({ sessionId, target: MEMBER, actor, orgId: ORG, sid: session.sid, exp: Math.floor(Date.now() / 1000) + expInSeconds });
  jar.set('platform-support', cookie);
  return { cookie, sessionId };
}
const asAdmin = { id: `id:${OPS}`, email: OPS, authSessionId: 'sid-1' };

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', OPS);
  session.sid = 'sid-1';
  jar.clear();
  rows.length = 0;
  stoppedByOrg.clear();
  exitFault.throws = false;
  recordAuditEvent.mockClear();
  supportDb.supportSessionStatus.mockReset().mockImplementation(async (token: { sessionId: string }) => {
    if (stoppedByOrg.has(token.sessionId)) return { active: false, stopped: { why: 'ended-by-org', by: 'owner@acme.com', reason: null } };
    return { active: !rows.some((row) => row.sessionId === token.sessionId), stopped: null };
  });
  supportDb.endSupportSession.mockReset().mockImplementation(async (token: { sessionId: string }, actorEmail: string) => {
    rows.push({ action: 'support.end', sessionId: token.sessionId, actorEmail });
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sign-out ends a platform support session', () => {
  it('after sign-out and sign-in, requests run as the platform admin in their own org', async () => {
    startSupport();
    const during = await getAuthenticatedUser();
    expect(during).toMatchObject({ email: MEMBER, realEmail: OPS, actingOrgId: ORG });
    expect(await resolveOrgId(during!)).toBe(ORG);

    await signOut(OPS);
    expect(jar.has('platform-support')).toBe(false);
    // Signed back in: the same admin, the same browser.
    const after = await getAuthenticatedUser();
    expect(after).toEqual(asAdmin);
    expect(await resolveOrgId(after!)).toBe(OWN_ORG);
  });

  it('ends it server-side, so a copy of the cookie is refused too', async () => {
    const { cookie, sessionId } = startSupport();
    await signOut(OPS);
    expect(rows).toEqual([{ action: 'support.end', sessionId, actorEmail: OPS }]);
    // The cookie's clearing didn't reach the browser, or it was copied.
    jar.set('platform-support', cookie);
    expect(await getAuthenticatedUser()).toEqual(asAdmin);
  });

  it("clears a session its org's owner already stopped, writing no second end row, so the next sign-in isn't refused", async () => {
    const { sessionId } = startSupport();
    stoppedByOrg.add(sessionId);
    expect(await getAuthenticatedUser()).toBeNull();
    await signOut(OPS);
    expect(jar.has('platform-support')).toBe(false);
    expect(supportDb.endSupportSession).not.toHaveBeenCalled();
    expect(await getAuthenticatedUser()).toEqual(asAdmin);
  });

  it('still signs out, clearing the cookie, when the end cannot be recorded', async () => {
    startSupport();
    supportDb.endSupportSession.mockRejectedValue(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signOut(OPS)).resolves.toBeUndefined();
    expect(jar.has('platform-support')).toBe(false);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('clears the cookie once the end writes run out of time, rather than hold sign-out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startSupport();
    supportDb.supportSessionStatus.mockReturnValue(new Promise(() => {}));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = signOut(OPS);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(out).resolves.toBeUndefined();
    expect(jar.has('platform-support')).toBe(false);
    error.mockRestore();
  });

  it('records the end as the lowercase admin when the sign-out email is mixed-case', async () => {
    const { sessionId } = startSupport();
    await signOut('Ops@Example.com');
    expect(jar.has('platform-support')).toBe(false);
    expect(rows).toEqual([{ action: 'support.end', sessionId, actorEmail: OPS }]);
  });

  it('clears an impersonation and a support session on the same sign-out', async () => {
    const { sessionId } = startSupport();
    jar.set('admin-impersonate', signImpersonationToken({ target: MEMBER, actor: OPS, orgId: OWN_ORG, sid: 'sid-1' }));
    await signOut(OPS);
    expect(jar.has('admin-impersonate')).toBe(false);
    expect(jar.has('platform-support')).toBe(false);
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'impersonation.stop', orgId: OWN_ORG }));
    expect(rows).toEqual([{ action: 'support.end', sessionId, actorEmail: OPS }]);
  });

  it('still ends the support session when ending the impersonation throws', async () => {
    const { sessionId } = startSupport();
    jar.set('admin-impersonate', signImpersonationToken({ target: MEMBER, actor: OPS, orgId: OWN_ORG, sid: 'sid-1' }));
    exitFault.throws = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signOut(OPS)).resolves.toBeUndefined();
    expect(jar.has('platform-support')).toBe(false);
    expect(rows).toEqual([{ action: 'support.end', sessionId, actorEmail: OPS }]);
    expect(error).toHaveBeenCalledWith('[auth] Ending the impersonation on sign-out failed:', 'Error');
    error.mockRestore();
  });

  it.each([
    ['forged', () => {
      const { cookie } = startSupport();
      const [payload, signature] = cookie.split('.');
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      return `${Buffer.from(JSON.stringify({ ...claims, orgId: OWN_ORG })).toString('base64url')}.${signature}`;
    }],
    ['expired', () => startSupport(OPS, -60).cookie],
  ])('clears the cookie when %s, without reading or writing the DB', async (_kind, cookieFor) => {
    jar.set('platform-support', cookieFor());
    await signOut(OPS);
    expect(jar.has('platform-support')).toBe(false);
    expect(supportDb.supportSessionStatus).not.toHaveBeenCalled();
    expect(supportDb.endSupportSession).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  it("clears another admin's cookie without ending their session", async () => {
    startSupport('other@example.com');
    await signOut(OPS);
    expect(jar.has('platform-support')).toBe(false);
    expect(supportDb.supportSessionStatus).not.toHaveBeenCalled();
    expect(supportDb.endSupportSession).not.toHaveBeenCalled();
  });

  it('still signs out, clearing the cookie, when AUTH_SECRET is missing', async () => {
    startSupport();
    vi.stubEnv('AUTH_SECRET', '');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signOut(OPS)).resolves.toBeUndefined();
    expect(jar.has('platform-support')).toBe(false);
    expect(supportDb.endSupportSession).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('a session that ended without a sign-out', () => {
  it('a new sign-in never honours its support cookie: requests run as the platform admin in their own org', async () => {
    startSupport();
    expect(await getAuthenticatedUser()).toMatchObject({ email: MEMBER, realEmail: OPS, actingOrgId: ORG });
    // The session cookie expired, or the jwt callback refused it: no
    // events.signOut, so the support cookie stays. Signed in again:
    session.sid = 'sid-2';
    expect(jar.has('platform-support')).toBe(true);
    const after = await getAuthenticatedUser();
    expect(after).toEqual({ ...asAdmin, authSessionId: 'sid-2' });
    expect(await resolveOrgId(after!)).toBe(OWN_ORG);
  });

  it("signing out of the new sign-in still ends the leftover's session server-side and clears its cookie", async () => {
    const { sessionId } = startSupport();
    session.sid = 'sid-2';
    await signOut(OPS);
    expect(jar.has('platform-support')).toBe(false);
    expect(rows).toEqual([{ action: 'support.end', sessionId, actorEmail: OPS }]);
  });
});
