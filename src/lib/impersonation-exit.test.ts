import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextAuthConfig } from 'next-auth';

/**
 * Sign-out ends an admin's impersonation as Exit does: src/auth.ts's
 * events.signOut and getAuthenticatedUser run for real, so signing back in
 * acts as the admin. next-auth is mocked to capture the config and serve the
 * session; the cookie jar, the audit writer and the stop lookup (the DB's,
 * answered from the rows written here) are mocked.
 */

const ADMIN = 'admin@example.com';
const TARGET = 'someone@example.com';

const jar = new Map<string, string>();
const auditRows: { orgId: string; action: string; target: string | null; metadata: Record<string, unknown> }[] = [];
const recordAuditEvent = vi.fn(async (event: (typeof auditRows)[number]) => {
  auditRows.push(event);
});
const recordImpersonationStop = vi.fn(async (_startId: string, _exp: number) => {});

// The admin is signed in throughout: after signing out, again. session.sid is
// the sign-in's id; a case that signs in anew changes it.
const { nextAuth, session } = vi.hoisted(() => {
  const session = { sid: 'sid-1' };
  const auth = vi.fn(async () => ({ user: { email: 'admin@example.com' }, authSessionId: session.sid }));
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
  headers: async () => new Headers(),
}));

vi.mock('@/lib/admin', () => ({
  IMPERSONATION_MAX_AGE_SECONDS: 3600,
  isAdmin: async (email: string) => email.toLowerCase() === ADMIN,
  isDisabled: async () => false,
  getAccount: async (email: string) => ({ role: 'member', disabled: false, profileId: `id:${email.toLowerCase()}` }),
  getOrgAccess: async (email: string) => ({ role: 'member', disabled: false, profileId: `id:${email.toLowerCase()}` }),
}));
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: async ({ email }: { email: string }) => ({ id: `id:${email}`, email }),
  recordSignIn: async () => {},
}));
vi.mock('@/lib/orgs/context', async () => ({ resolveOrgId: async () => (await import('@/lib/db/schema')).SINGLE_ORG_ID }));
vi.mock('@/lib/orgs/membership', () => ({ isOrgMemberEmail: async () => true }));
vi.mock('@/lib/orgs/stream-access', () => ({ signInAllowed: async () => true }));
vi.mock('@/lib/platform/support', () => ({ supportSessionStatus: vi.fn(), recordSupportRequest: vi.fn() }));
vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: async () => 'initialised' }));
vi.mock('@/lib/roles/members', () => ({ acceptPendingMember: async () => null }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', providers: [], allowedEmailDomains: ['example.com'], allowedEmails: [] }),
}));
vi.mock('@/lib/audit', () => ({ recordAuditEvent: (event: (typeof auditRows)[number]) => recordAuditEvent(event) }));
vi.mock('@/lib/auth/revoked-tokens', async (actual) => ({
  ...(await actual<typeof import('@/lib/auth/revoked-tokens')>()),
  recordSignOut: async () => {},
  sessionSignedOut: async () => false,
  recordImpersonationStop: (startId: string, exp: number) => recordImpersonationStop(startId, exp),
}));
// The stop row lookup, against the rows this test wrote: what another replica sees.
vi.mock('@/lib/impersonation-stop', () => ({
  impersonationStopped: async (token: { orgId: string; startId: string }) =>
    auditRows.some((row) => row.orgId === token.orgId && row.action === 'impersonation.stop' && row.metadata.startId === token.startId),
}));

await import('@/auth');
const config = await nextAuth.mock.calls[0][0]();
const signOut = (email: string | undefined) => config.events!.signOut!({ token: { sid: 'sid-1', ...(email && { email }) } });
const { getAuthenticatedUser } = await import('@/lib/db/helpers');
const { signImpersonationToken } = await import('@/lib/impersonation-token');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');

let startN = 0;
function impersonate(): string {
  const cookie = signImpersonationToken({ target: TARGET, actor: ADMIN, orgId: SINGLE_ORG_ID, sid: session.sid, startId: `start-${++startN}` });
  jar.set('admin-impersonate', cookie);
  return cookie;
}
// Another replica: none of this one's local stop marks.
const onAnotherReplica = () => globalThis._impersonationStopChecks?.clear();

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  session.sid = 'sid-1';
  jar.clear();
  auditRows.length = 0;
  recordAuditEvent.mockReset().mockImplementation(async (event) => {
    auditRows.push(event);
  });
  recordImpersonationStop.mockReset().mockResolvedValue(undefined);
});

describe('sign-out ends an impersonation', () => {
  it('after sign-out and sign-in, requests run as the admin', async () => {
    impersonate();
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, realEmail: ADMIN });

    await signOut(ADMIN);
    expect(jar.has('admin-impersonate')).toBe(false);
    // Signed back in: the same admin, the same browser.
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: 'sid-1' });
  });

  it('a new sign-in never honours the cookie of a session that ended without a sign-out', async () => {
    impersonate();
    expect(await getAuthenticatedUser()).toMatchObject({ email: TARGET, realEmail: ADMIN });
    // The session cookie expired, or the jwt callback refused it: no
    // events.signOut, so the impersonation cookie stays. Signed in again:
    session.sid = 'sid-2';
    expect(jar.has('admin-impersonate')).toBe(true);
    expect(await getAuthenticatedUser()).toEqual({ id: `id:${ADMIN}`, email: ADMIN, authSessionId: 'sid-2' });
    onAnotherReplica();
    expect(await getAuthenticatedUser()).not.toHaveProperty('isImpersonating');
  });

  it('writes the stop row naming its start, so a copy of the cookie is refused on every replica', async () => {
    const cookie = impersonate();
    await signOut(ADMIN);
    expect(auditRows).toEqual([
      expect.objectContaining({ orgId: SINGLE_ORG_ID, action: 'impersonation.stop', target: TARGET, metadata: { verified: true, startId: `start-${startN}` } }),
    ]);
    // The cookie's clearing didn't reach the browser, or it was copied.
    jar.set('admin-impersonate', cookie);
    expect(await getAuthenticatedUser()).toMatchObject({ email: ADMIN });
    onAnotherReplica();
    expect(await getAuthenticatedUser()).toMatchObject({ email: ADMIN });
    expect(await getAuthenticatedUser()).not.toHaveProperty('isImpersonating');
  });

  it("refuses the cookie on this replica when no stop can be recorded, and still signs out", async () => {
    const cookie = impersonate();
    recordAuditEvent.mockRejectedValue(new Error('db down'));
    recordImpersonationStop.mockRejectedValue(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signOut(ADMIN)).resolves.toBeUndefined();
    expect(jar.has('admin-impersonate')).toBe(false);
    jar.set('admin-impersonate', cookie);
    expect(await getAuthenticatedUser()).toMatchObject({ email: ADMIN });
    error.mockRestore();
  });

  it('clears a cookie that does not verify without auditing it, and leaves a session with none alone', async () => {
    jar.set('admin-impersonate', TARGET);
    await signOut(ADMIN);
    expect(jar.has('admin-impersonate')).toBe(false);
    expect(recordAuditEvent).not.toHaveBeenCalled();

    await signOut(ADMIN);
    expect(recordAuditEvent).not.toHaveBeenCalled();
    expect(recordImpersonationStop).not.toHaveBeenCalled();
  });

  it("leaves another admin's impersonation alone", async () => {
    jar.set('admin-impersonate', signImpersonationToken({ target: TARGET, actor: 'other@example.com', orgId: SINGLE_ORG_ID, sid: 'sid-1', startId: 'start-other' }));
    await signOut(ADMIN);
    expect(jar.has('admin-impersonate')).toBe(false);
    expect(recordAuditEvent).not.toHaveBeenCalled();
    expect(globalThis._impersonationStopChecks?.has('start-other') ?? false).toBe(false);
  });

  it('still signs out, clearing the cookie, when AUTH_SECRET is missing', async () => {
    impersonate();
    vi.stubEnv('AUTH_SECRET', '');
    await expect(signOut(ADMIN)).resolves.toBeUndefined();
    expect(jar.has('admin-impersonate')).toBe(false);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  it('does nothing for a token without an email', async () => {
    impersonate();
    await signOut(undefined);
    expect(jar.has('admin-impersonate')).toBe(true);
  });
});
