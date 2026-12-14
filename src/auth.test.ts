import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { NextAuthConfig } from 'next-auth';
import type { CredentialsConfig } from 'next-auth/providers/credentials';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { EMAIL_LINK_RATE_LIMITED } from '@/lib/auth/email-link-constants';

/**
 * src/auth.ts wiring: the domains from org config reach every callback and
 * provider Auth.js is given, not just the login page. next-auth is mocked to
 * capture the lazy config; the org config store is mocked.
 */

const { nextAuth } = vi.hoisted(() => ({
  nextAuth: vi.fn((_config: (req?: Request) => Promise<NextAuthConfig>) => ({ handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() })),
}));
vi.mock('next-auth', () => ({ default: nextAuth }));
const recordAuditEvent = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEvent }));
// The database half of the callbacks (disabled profiles, role bootstrap) is session-access.test.ts's.
vi.mock('@/lib/admin', () => ({
  isDisabled: async () => false,
  getAccount: async () => ({ profileId: 'profile-1', disabled: false }),
}));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async () => ({ id: 'profile-1' }), recordSignIn: async () => {} }));
vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: async () => 'initialised' }));
vi.mock('@/lib/roles/members', () => ({ acceptPendingMember: async () => null }));
const recordSignOut = vi.hoisted(() => vi.fn(async (_token: unknown) => {}));
// Signed-out sids, as revoked_tokens holds them.
const signedOut = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/auth/revoked-tokens', async (actual) => ({
  ...(await actual<typeof import('@/lib/auth/revoked-tokens')>()),
  recordSignOut,
  sessionSignedOut: async (sid: string) => signedOut.has(sid),
}));
// Controllable so the first-run test can make nothing stored.
const getOrgAuthSections = vi.hoisted(() => vi.fn());
vi.mock('@/lib/org-config/current', () => ({ getOrgAuthSections }));
// A first-run install's owners, and the role-change subscription it reads them
// behind; both reached only through dynamic import, so this stays off
// the org-config path the other tests take.
const getFirstRunOwners = vi.hoisted(() => vi.fn(async () => [] as string[]));
vi.mock('@/lib/auth/setup', () => ({ getFirstRunOwners }));
vi.mock('@/lib/db/pg-notify', () => ({ subscribeToProfileAccessChanges: vi.fn() }));
// Sign-out ends an impersonation the cookie carries.
const stopImpersonation = vi.hoisted(() => vi.fn(async (_email: string, _cookie: unknown) => {}));
vi.mock('@/lib/impersonation-exit', () => ({ stopImpersonation }));
// A configured OAuth method's client secret, for the platform admin test.
vi.mock('@/lib/org-config/secrets', () => ({ resolveSecretRef: async () => 'client-secret' }));

const ORG_YAML = 'org:\n  allowedEmailDomains: [acme.com]\nauth:\n  providers: [{ type: dev }]\n';
getOrgAuthSections.mockImplementation(async () => parseOrgConfigFiles({ orgYaml: ORG_YAML }).org);

await import('./auth');
const { SignOutTimeoutError } = await import('@/lib/auth/revoked-tokens');
const { AUTH_TOKEN_VERSION } = await import('@/lib/auth/providers');
vi.stubEnv('NODE_ENV', 'development');
const config = await nextAuth.mock.calls[0][0]();
vi.unstubAllEnvs();
const callbacks = config.callbacks!;

describe('src/auth.ts', () => {
  it('records success only at the Auth.js success event, with no identity or tokens', async () => {
    const fresh = await nextAuth.mock.calls[0][0]();
    recordAuditEvent.mockClear();
    expect(await fresh.callbacks!.signIn!({ user: { email: 'alice@acme.com' }, account: null })).toBe(true);
    expect(recordAuditEvent).not.toHaveBeenCalled();
    await fresh.events!.signIn!({ user: { email: 'alice@acme.com' }, account: { provider: 'google', access_token: 'secret' }, profile: { name: 'Alice' } } as never);
    expect(recordAuditEvent.mock.calls).toEqual([[{
      orgId: expect.any(String), actorEmail: `sha256:${createHash('sha256').update('alice@acme.com').digest('hex')}`, action: 'sign_in.success', metadata: { provider: 'google' },
    }]]);
  });

  it('records a sign-in the session step refuses as a failure, not a success', async () => {
    const fresh = await nextAuth.mock.calls[0][0]();
    recordAuditEvent.mockClear();
    // Admitted by signIn, then refused by jwt (as for an account disabled in between): Auth.js still fires events.signIn.
    expect(await fresh.callbacks!.jwt!({ token: {}, user: { email: 'alice@example.com' }, account: { provider: 'google' } as never, trigger: 'signIn' })).toBeNull();
    await fresh.events!.signIn!({ user: { email: 'alice@example.com' }, account: { provider: 'google' } } as never);
    expect(recordAuditEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'sign_in.failure', metadata: { provider: 'google' } }));
    // A session refresh that ends is not a sign-in attempt.
    recordAuditEvent.mockClear();
    const refresh = await nextAuth.mock.calls[0][0]();
    expect(await refresh.callbacks!.jwt!({ token: {}, user: undefined as never, account: null })).toBeNull();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  it('records callback denials and pre-callback credential failures, once per attempt', async () => {
    const fresh = await nextAuth.mock.calls[0][0]();
    recordAuditEvent.mockClear();
    expect(await fresh.callbacks!.signIn!({ user: { email: 'alice@outside.com' }, account: null })).toBe(false);
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'sign_in.failure', metadata: { provider: 'unknown' } }));
    // The dev credentials provider is offered only in explicit development.
    vi.stubEnv('NODE_ENV', 'development');
    const credentials = await nextAuth.mock.calls[0][0]().finally(() => vi.unstubAllEnvs());
    recordAuditEvent.mockClear();
    const dev = credentials.providers.find((p) => typeof p === 'object' && p.id === 'credentials') as CredentialsConfig;
    expect(await dev.authorize({ email: 'secret@outside.com' }, new Request('http://localhost'))).toBeNull();
    expect(recordAuditEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'sign_in.failure', metadata: { provider: 'credentials' } }));
  });

  it('records a rejected email-link request without claiming it was a sign-in success', async () => {
    const fresh = await nextAuth.mock.calls[0][0]();
    recordAuditEvent.mockClear();
    const attempt = { user: { email: 'alice@acme.com' }, account: { provider: 'email-link' }, email: { verificationRequest: true } } as never;
    for (let i = 0; i < 5; i++) expect(await fresh.callbacks!.signIn!(attempt)).toBe(true);
    expect(await fresh.callbacks!.signIn!(attempt)).toBe(`/login?error=${EMAIL_LINK_RATE_LIMITED}`);
    expect(recordAuditEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'sign_in.failure', metadata: { provider: 'email-link' } }));
  });

  it('records OAuth and invalid email-link failures without logging error details or session-read failures', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const provider of ['google', 'email-link']) {
        recordAuditEvent.mockClear();
        const fresh = await nextAuth.mock.calls[0][0](new Request(`http://localhost/api/auth/callback/${provider}?token=secret`));
        fresh.logger!.error!({ type: 'Verification', message: 'secret', cause: { token: 'secret' } } as never);
        fresh.logger!.error!({ type: 'Verification' } as never);
        await vi.waitFor(() => expect(recordAuditEvent).toHaveBeenCalledTimes(1));
        expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'sign_in.failure', metadata: { provider } }));
      }
      recordAuditEvent.mockClear();
      const session = await nextAuth.mock.calls[0][0](new Request('http://localhost/api/auth/session'));
      session.logger!.error!({ type: 'JWTSessionError' } as never);
      expect(recordAuditEvent).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    } finally { log.mockRestore(); }
  });

  it("signIn never admits a platform admin through an issuer the org config picks, only through the deployment's", async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@acme.com');
    vi.stubEnv('AUTH_OIDC_ISSUER', 'https://sso.acme.com');
    const oidc = (issuer: string) =>
      `org:\n  allowedEmailDomains: [acme.com]\nauth:\n  providers: [{ type: oidc, issuer: "${issuer}", clientId: c, clientSecretRef: "secret:IDP" }]\n`;
    const signInWith = async (issuer: string, email: string) => {
      getOrgAuthSections.mockImplementation(async () => parseOrgConfigFiles({ orgYaml: oidc(issuer) }).org);
      const fresh = await nextAuth.mock.calls[0][0]();
      return fresh.callbacks!.signIn!({ user: { email }, account: { provider: 'oidc' } as never, profile: { email, email_verified: true } });
    };
    try {
      expect(await signInWith('https://idp.attacker.example', 'ops@acme.com')).toBe(false);
      expect(await signInWith('https://idp.attacker.example', 'alice@acme.com')).toBe(true);
      expect(await signInWith('https://sso.acme.com', 'ops@acme.com')).toBe(true);
    } finally {
      getOrgAuthSections.mockImplementation(async () => parseOrgConfigFiles({ orgYaml: ORG_YAML }).org);
      vi.unstubAllEnvs();
    }
  });

  it('signIn admits only the configured domains', async () => {
    const signIn = (email: string) => callbacks.signIn!({ user: { email }, account: null });
    expect(await signIn('alice@acme.com')).toBe(true);
    expect(await signIn('alice@example.com')).toBe(false);
  });

  it('jwt keeps only tokens on the configured domains', async () => {
    const jwt = (email: string) => callbacks.jwt!({ token: {}, user: { email }, account: null, trigger: 'signIn' });
    expect(await jwt('Alice@Acme.com')).toMatchObject({ email: 'alice@acme.com' });
    expect(await jwt('alice@example.com')).toBeNull();
  });

  it('jwt gives each sign-in an sid that refreshes keep, and the session carries it', async () => {
    const error = vi.spyOn(console, 'error');
    const signedIn = await callbacks.jwt!({ token: {}, user: { email: 'alice@acme.com' }, account: null, trigger: 'signIn' });
    expect(signedIn).toMatchObject({ sid: expect.any(String) });
    const refreshed = await callbacks.jwt!({ token: signedIn!, user: undefined as never, account: null });
    expect(refreshed?.sid).toBe(signedIn!.sid);
    const again = await callbacks.jwt!({ token: {}, user: { email: 'alice@acme.com' }, account: null, trigger: 'signIn' });
    expect(again?.sid).not.toBe(signedIn!.sid);
    const session = await callbacks.session!({ session: { user: {}, expires: '' }, token: refreshed! } as never);
    expect(session).toMatchObject({ authSessionId: signedIn!.sid });
    // The profile checks ran against the mocks, not a database.
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("signOut records the session's sid, and still signs out when that fails", async () => {
    const signOut = config.events!.signOut!;
    await signOut({ token: { sid: 'sid-1' } });
    expect(recordSignOut).toHaveBeenCalledWith({ sid: 'sid-1' });
    recordSignOut.mockRejectedValueOnce(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signOut({ token: { sid: 'sid-2' } })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[auth] Sign-out lost, both writes failed: copies of its cookie stay signed in on other replicas until it expires:', 'Error');
    error.mockRestore();
  });

  it('signOut says a timed-out sign-out may be lost, and still ends the impersonation', async () => {
    const signOut = config.events!.signOut!;
    recordSignOut.mockRejectedValueOnce(new SignOutTimeoutError());
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(signOut({ token: { sid: 'sid-3', email: 'alice@acme.com' } })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[auth] Sign-out may be lost: its write may still commit; if not, copies of its cookie stay signed in on other replicas until it expires:', 'timed out after 3000ms');
    expect(stopImpersonation).toHaveBeenCalledWith('alice@acme.com', null);
    error.mockRestore();
  });

  it("jwt ends a copy of a signed-out session's cookie, and only that session", async () => {
    const signIn = () => callbacks.jwt!({ token: {}, user: { email: 'alice@acme.com' }, account: null, trigger: 'signIn' });
    const [copied, otherDevice] = [await signIn(), await signIn()];
    signedOut.add(copied!.sid as string);
    expect(await callbacks.jwt!({ token: copied!, user: undefined as never, account: null })).toBeNull();
    expect(await callbacks.jwt!({ token: otherDevice!, user: undefined as never, account: null })).toMatchObject({ sid: otherDevice!.sid });
  });

  it('jwt keeps no session that signing out could not end', async () => {
    const jwt = (token: Record<string, unknown>) => callbacks.jwt!({ token, user: undefined as never, account: null });
    const email = 'alice@acme.com';
    // An older cookie: no sid, so its sign-out recorded nothing.
    expect(await jwt({ email, authVersion: 2 })).toBeNull();
    // A copy of one that took a sid of its own on a refresh: signing out the original names another.
    expect(await jwt({ email, authVersion: 2, sid: 'sid-copy' })).toBeNull();
    // Current version, yet no sid: none is made up.
    expect(await jwt({ email, authVersion: AUTH_TOKEN_VERSION })).toBeNull();
    expect(await jwt({ email, authVersion: AUTH_TOKEN_VERSION, sid: '' })).toBeNull();
    // What is kept signs out by the sid its copies share.
    const signedIn = await callbacks.jwt!({ token: {}, user: { email }, account: null, trigger: 'signIn' });
    const refreshed = await jwt(signedIn!);
    expect(refreshed).toMatchObject({ authVersion: AUTH_TOKEN_VERSION, sid: signedIn!.sid });
    recordSignOut.mockClear();
    await config.events!.signOut!({ token: refreshed });
    expect(recordSignOut).toHaveBeenCalledWith(expect.objectContaining({ sid: signedIn!.sid }));
  });

  it("ends a signed-out owner's copied cookie on a first-run install, even when the owner re-read fails", async () => {
    vi.stubEnv('ORG_CONFIG_PACK', ''); // nothing stored, no pack = first-run
    getOrgAuthSections.mockResolvedValueOnce(undefined);
    getFirstRunOwners.mockResolvedValueOnce(['alice@acme.com']); // envFallback reads the owners
    const firstRun = await nextAuth.mock.calls[0][0]();
    const jwt = firstRun.callbacks!.jwt!;
    const signedIn = await jwt({ token: {}, user: { email: 'alice@acme.com' }, account: null, trigger: 'signIn' });
    expect(signedIn).toMatchObject({ sid: expect.any(String) });
    signedOut.add(signedIn!.sid as string);
    // The owner re-read can't reach the DB; the signed-out session must still end,
    // not be kept as a would-be owner.
    getFirstRunOwners.mockRejectedValueOnce(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await jwt({ token: signedIn!, user: undefined as never, account: null })).toBeNull();
    } finally {
      error.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('providers are built with the configured domains', async () => {
    const dev = config.providers.find((p) => typeof p === 'object' && p.id === 'credentials') as CredentialsConfig;
    const req = new Request('http://localhost/api/auth/callback/credentials', { method: 'POST' });
    expect(await dev.authorize({ email: 'alice@acme.com' }, req)).toEqual({ id: 'alice@acme.com', email: 'alice@acme.com' });
    expect(await dev.authorize({ email: 'alice@example.com' }, req)).toBeNull();
  });
});
