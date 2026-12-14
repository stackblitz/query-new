import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth } from '@auth/core';
import { NextRequest } from 'next/server';
import type { NextAuthConfig } from 'next-auth';
import type { EmailTemplate } from '@/lib/email/templates';
import type { AuthSettings } from './config';

/**
 * Email-link sign-in end to end: src/auth.ts's real config (providers,
 * callbacks, adapter) run by Auth.js itself, over a fake
 * app.auth_verification_tokens that answers the adapter's real SQL. Mocked:
 * the sign-in settings, the email sender and the profile lookups.
 */

const { nextAuth } = vi.hoisted(() => ({
  nextAuth: vi.fn((_config: (req?: Request) => Promise<NextAuthConfig>) => ({ handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() })),
}));
vi.mock('next-auth', () => ({ default: nextAuth }));

let settings: AuthSettings;
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => settings }));

const sendEmail = vi.hoisted(() => vi.fn(async (_orgId: string, _to: string, _template: EmailTemplate) => ({ id: 'm1' })));
vi.mock('@/lib/email/send', () => ({ sendEmail }));
let disabled = new Set<string>();
vi.mock('@/lib/admin', () => ({
  isDisabled: async (email: string) => disabled.has(email),
  // The jwt callback's check: profile ids match ensureProfile's below.
  getAccount: async (email: string) =>
    accounts.has(email) ? { role: 'member', disabled: disabled.has(email), profileId: `p-${email}` } : null,
}));
vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: async () => 'initialised' }));
// Removed and added again (pending adds, #381): acceptance itself is members.test.ts's.
let readded = new Set<string>();
vi.mock('@/lib/roles/members', () => ({
  canReturnViaPendingAdd: async (email: string) => readded.has(email),
  acceptPendingMember: async (email: string) => {
    if (!readded.delete(email)) return null;
    disabled.delete(email);
    return 'member';
  },
}));

// Accounts open sign-up creates, by normalised email, and those that
// have signed in (the jwt callback's recordSignIn).
let accounts = new Set<string>();
let signedIn = new Set<string>();
vi.mock('@/lib/db/ensure-profile', () => ({
  hasSignedIn: async (email: string) => signedIn.has(email),
  recordSignIn: async (profileId: string) => {
    signedIn.add(profileId.replace(/^p-/, ''));
  },
  ensureProfile: async ({ email }: { email: string }) => {
    accounts.add(email);
    return { id: `p-${email}`, email };
  },
}));

// Members of another org and open adds to one (who gets in while sign-up is closed).
let members = new Set<string>();
let invited = new Set<string>();
vi.mock('@/lib/roles/org-members', () => ({ hasOrgOrOpenInvite: async (email: string) => members.has(email) || invited.has(email) }));

type Row = { identifier: string; token_hash: string; expires: Date };
let table: Row[] = [];
vi.mock('@/lib/db', async () => {
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const T = '"app"."auth_verification_tokens"';
  const client = {
    async query(q: { text: string }, values: string[]) {
      const text = q.text;
      // The jwt callback's sign-out check: no session here has signed
      // out. Matched by table, not exact SQL, so a drizzle upgrade can't drop it
      // into the throw below and silently fail the check open.
      if (/^select\b/.test(text) && /\brevoked_tokens\b/.test(text)) return { rows: [], rowCount: 0 };
      if (text === `delete from ${T} where ${T}."expires" < $1`) {
        table = table.filter((r) => !(r.expires < new Date(values[0])));
        return { rows: [], rowCount: 0 };
      }
      if (text.startsWith(`insert into ${T} ("identifier", "token_hash", "expires") values`)) {
        table.push({ identifier: values[0], token_hash: values[1], expires: new Date(values[2]) });
        return { rows: [], rowCount: 1 };
      }
      if (text === `delete from ${T} where (${T}."identifier" = $1 and ${T}."token_hash" = $2) returning "identifier", "token_hash", "expires"`) {
        const hit = table.filter((r) => r.identifier === values[0] && r.token_hash === values[1]);
        table = table.filter((r) => !hit.includes(r));
        return { rows: hit.map((r) => [r.identifier, r.token_hash, r.expires.toISOString()]), rowCount: hit.length };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return { db: drizzle({ client: client as never }) };
});

const { emailLinkForTests, EMAIL_LINK_REQUESTS_PER_EMAIL, fixedAuthOrigin } = await import('./email-link');
const { AUTH_TOKEN_VERSION } = await import('./providers');
await import('@/auth');
const configFor = nextAuth.mock.calls[0][0];

const ORIGIN = 'http://localhost:3000';
const SECRET = 'test-secret-test-secret-test-secret';

function emailLinkSettings(providers: AuthSettings['providers'] = [{ type: 'email-link', origin: ORIGIN }]): AuthSettings {
  return { source: 'org-config', allowedEmailDomains: ['acme.com'], allowedEmails: [], displayName: 'Acme', providers, warnings: [] };
}

async function handle(req: Request): Promise<Response> {
  const config = await configFor(req);
  return Auth(req, { ...config, secret: SECRET, trustHost: true, basePath: '/api/auth' });
}

function cookiesOf(res: Response): string {
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

/** POSTs the login form's request for a link; returns where Auth.js sends the browser. */
async function requestLink(email: string, ip = '203.0.113.7', origin = ORIGIN, send = handle): Promise<string> {
  const csrf = await send(new Request(`${origin}/api/auth/csrf`));
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const res = await send(
    new Request(`${origin}/api/auth/signin/email-link`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Auth-Return-Redirect': '1',
        'X-Real-IP': ip,
        cookie: cookiesOf(csrf),
      },
      body: new URLSearchParams({ email, csrfToken, callbackUrl: '/' }),
    }),
  );
  return ((await res.json()) as { url: string }).url;
}

/** The link in the last email sent, once its send (not awaited by Auth.js) has happened. */
async function lastLink(): Promise<string> {
  await emailLinkForTests.deliveriesSettled();
  const content = sendEmail.mock.lastCall![2]({ productName: 'Acme', logoUrl: null });
  return content.text.match(/Sign in: (\S+)/)![1];
}

async function openLink(link: string): Promise<{ location: string; sessionCookie: boolean }> {
  const res = await handle(new Request(link));
  return {
    location: res.headers.get('location') ?? '',
    sessionCookie: res.headers.getSetCookie().some((c) => c.startsWith('authjs.session-token=') && !c.startsWith('authjs.session-token=;')),
  };
}

const VERIFY_REQUEST = `${ORIGIN}/api/auth/verify-request?provider=email-link&type=email`;

function openSignUp() {
  vi.stubEnv('MULTI_TENANT', 'true');
  vi.stubEnv('SIGN_UP', 'open');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T10:00:00Z') });
  settings = emailLinkSettings();
  table = [];
  disabled = new Set();
  readded = new Set();
  accounts = new Set();
  signedIn = new Set();
  members = new Set();
  invited = new Set();
  sendEmail.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  // These mean a callback failed open, so the test passed without the real check.
  const authErrors = vi
    .mocked(console.error)
    .mock.calls.filter(([msg]) => /^\[auth\] (Disabled check|Owner re-read) failed/.test(String(msg)));
  emailLinkForTests.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(authErrors).toEqual([]);
});

describe('email-link sign-in', () => {
  it('signs in once with the emailed link; the same link then fails', async () => {
    expect(await requestLink('Bob@Acme.com')).toBe(VERIFY_REQUEST);
    const link = await lastLink();
    expect(sendEmail.mock.lastCall![1]).toBe('bob@acme.com');
    // Only Auth.js's hash of the token is stored.
    const token = new URL(link).searchParams.get('token')!;
    expect(table).toHaveLength(1);
    expect(table[0].identifier).toBe('bob@acme.com');
    expect(table[0].token_hash).not.toContain(token);

    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(table).toEqual([]);
    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/login?error=Verification`, sessionCookie: false });
  });

  it('refuses an expired link', async () => {
    await requestLink('bob@acme.com');
    const link = await lastLink();
    vi.setSystemTime(new Date('2026-11-02T10:15:01Z'));
    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/login?error=Verification`, sessionCookie: false });
  });

  it('refuses a link whose token or address was altered', async () => {
    await requestLink('bob@acme.com');
    const link = new URL(await lastLink());
    const otherAddress = new URL(link);
    otherAddress.searchParams.set('email', 'carol@acme.com');
    const otherToken = new URL(link);
    otherToken.searchParams.set('token', 'guessed');
    expect((await openLink(String(otherAddress))).location).toBe(`${ORIGIN}/login?error=Verification`);
    expect((await openLink(String(otherToken))).location).toBe(`${ORIGIN}/login?error=Verification`);
    // The genuine link still works.
    expect((await openLink(String(link))).sessionCookie).toBe(true);
  });

  it('answers the same for an address that may not sign in, and sends it nothing', async () => {
    disabled.add('dave@acme.com');
    for (const email of ['mallory@evil.com', 'mallory@evil.com@acme.com', 'dave@acme.com']) {
      expect(await requestLink(email)).toBe(VERIFY_REQUEST);
    }
    expect(await requestLink('bob@acme.com')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail.mock.calls.map(([, to]) => to)).toEqual(['bob@acme.com']);
  });

  // GHSA-7rqj-j65f-68wh: NFKC turns "＠" into a second "@".
  it('answers the same for an address with a compatibility "@", and sends it nothing', async () => {
    expect(await requestLink('mallory\uFF20evil.com@acme.com')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('answers the same for an address that is not ASCII after NFKC, sending and storing nothing of it', async () => {
    const nonAscii = 'b\u043Eb@acme.com';
    expect(await requestLink(nonAscii)).toBe(VERIFY_REQUEST);
    expect(table.map((r) => r.identifier)).not.toContain(nonAscii);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends the link to the ASCII address a compatibility form stands for', async () => {
    expect(await requestLink('bob@acme\uFF0Ecom')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail.mock.calls.map(([, to]) => to)).toEqual(['bob@acme.com']);
  });

  it('answers the same for an address longer than 254 characters, sending and storing nothing of it', async () => {
    const atMost = 'b'.repeat(254 - '@acme.com'.length) + '@acme.com';
    const tooLong = 'b' + atMost;
    expect(await requestLink(tooLong)).toBe(VERIFY_REQUEST);
    expect(table.map((r) => r.identifier)).not.toContain(tooLong);
    expect(table.every((r) => r.identifier.length <= 254)).toBe(true);
    expect(await requestLink(atMost)).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail.mock.calls.map(([, to]) => to)).toEqual([atMost]);
  });

  it('sends no link built from another host, answering the same', async () => {
    // What Auth.js does with a client-sent Host when nothing pins its URL.
    expect(await requestLink('bob@acme.com', undefined, 'https://evil.example')).toBe(
      'https://evil.example/api/auth/verify-request?provider=email-link&type=email',
    );
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends the link when AUTH_URL is a loopback IP, which Next serves as localhost', async () => {
    const authUrl = 'http://127.0.0.1:3000';
    // The real NextRequest below reads Next's normalization switch from process.env.
    vi.stubEnv('__NEXT_NO_MIDDLEWARE_URL_NORMALIZE', undefined);
    settings = emailLinkSettings([{ type: 'email-link', origin: fixedAuthOrigin({ AUTH_URL: authUrl })! }]);
    // next-auth's route handlers hand Auth.js a NextRequest at AUTH_URL's origin
    // (reqWithEnvURL, node_modules/next-auth/lib/env.js), and NextURL maps 127.x
    // and [::1] to localhost. next-auth itself is mocked here.
    const viaNextAuth = (req: Request) => handle(new NextRequest(req));

    expect(await requestLink('bob@acme.com', undefined, authUrl, viaNextAuth)).toBe(
      'http://localhost:3000/api/auth/verify-request?provider=email-link&type=email',
    );
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail.mock.calls.map(([, to]) => to)).toEqual(['bob@acme.com']);
    expect(new URL(await lastLink()).origin).toBe('http://localhost:3000');
  });

  it('lets a removed user who was added again back in', async () => {
    disabled.add('bob@acme.com');
    readded.add('bob@acme.com');
    await requestLink('bob@acme.com');
    const link = await lastLink();
    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(disabled.has('bob@acme.com')).toBe(false);
  });

  it('refuses a link opened after its profile was disabled', async () => {
    await requestLink('bob@acme.com');
    const link = await lastLink();
    disabled.add('bob@acme.com');
    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/login?error=AccessDenied`, sessionCookie: false });
  });

  it('rate-limits requests per address, allowed or not, and per client IP', async () => {
    vi.stubEnv('TRUST_CLIENT_IP_HEADERS', 'true');
    const limited = `${ORIGIN}/login?error=EmailLinkRateLimited`;
    for (const email of ['bob@acme.com', 'mallory@evil.com']) {
      for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(await requestLink(email, `198.51.100.${i}`)).toBe(VERIFY_REQUEST);
      expect(await requestLink(email, '198.51.100.99')).toBe(limited);
    }

    let ipRefused = false;
    for (let i = 0; i < 40 && !ipRefused; i++) ipRefused = (await requestLink(`user${i}@acme.com`, '192.0.2.1')) === limited;
    expect(ipRefused).toBe(true);
    expect(await requestLink('fresh@acme.com', '192.0.2.2')).toBe(VERIFY_REQUEST);
  });

  // Undeclared, X-Real-IP is the caller's to pick, so it keys nothing: no
  // per-IP limit, rather than one bucket any caller could use up for everyone.
  it('ignores X-Real-IP without TRUST_CLIENT_IP_HEADERS, keeping the per-address limit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 40; i++) expect(await requestLink(`user${i}@acme.com`, '192.0.2.1')).toBe(VERIFY_REQUEST);
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(await requestLink('bob@acme.com', `198.51.100.${i}`)).toBe(VERIFY_REQUEST);
    expect(await requestLink('bob@acme.com', '198.51.100.99')).toBe(`${ORIGIN}/login?error=EmailLinkRateLimited`);
  });
});

describe('email-link sign-up (multi-tenant, SIGN_UP=open)', () => {
  it('single-tenant, sends nothing to an address off the allowed domains and creates no account', async () => {
    expect(await requestLink('new@gmail.com')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(accounts.size).toBe(0);
  });

  it('multi-tenant, sends a link to any address; using it creates one account and a session', async () => {
    openSignUp();
    expect(await requestLink('New@Gmail.com')).toBe(VERIFY_REQUEST);
    const link = await lastLink();
    expect(sendEmail.mock.lastCall![1]).toBe('new@gmail.com');
    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(accounts).toEqual(new Set(['new@gmail.com']));

    // Again later: the same account.
    await requestLink('new@gmail.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(accounts).toEqual(new Set(['new@gmail.com']));
  });

  it('multi-tenant, sends to a Gmail address as typed, but limits its dotted spellings as one inbox', async () => {
    openSignUp();
    const spellings = ['b.ob@gmail.com', 'bo.b@gmail.com', 'b.o.b@gmail.com', 'bob@googlemail.com', 'bob@gmail.com'];
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(await requestLink(spellings[i], `198.51.100.${i}`)).toBe(VERIFY_REQUEST);
    expect(await requestLink('b.o.b+again@gmail.com', '198.51.100.99')).toBe(`${ORIGIN}/login?error=EmailLinkRateLimited`);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail.mock.calls.map(([, to]) => to).sort()).toEqual([...spellings].sort());
  });

  it('multi-tenant, still sends nothing to a "+tag" address or a disabled account', async () => {
    openSignUp();
    disabled.add('dave@gmail.com');
    for (const email of ['new+x@gmail.com', 'dave@gmail.com', 'not-an-address@localhost']) expect(await requestLink(email)).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('multi-tenant, an allowed-domain address signs in as before, through the domain-gated path', async () => {
    openSignUp();
    await requestLink('bob@acme.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    // allowSignIn, not allowSignUp: the account comes from the jwt callback stamping the
    // profile id at sign-in, not from sign-up, so no sign-up quota is taken.
    expect(accounts).toEqual(new Set(['bob@acme.com']));
  });
});

describe('email-link, multi-tenant with sign-up closed', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
  });

  it('sends nothing to a new address, whatever SIGN_UP holds but "open", and creates no account', async () => {
    for (const value of ['', 'closed', 'true', 'OPEN']) {
      vi.stubEnv('SIGN_UP', value);
      expect(await requestLink('new@gmail.com')).toBe(VERIFY_REQUEST);
    }
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(accounts.size).toBe(0);
  });

  it('signs in a member of another org off the allowed domains', async () => {
    accounts.add('old@gmail.com');
    members.add('old@gmail.com');
    await requestLink('Old@Gmail.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(accounts).toEqual(new Set(['old@gmail.com']));
  });

  it('sends nothing to an account in no org and with no open invite, e.g. one a chat invite created', async () => {
    accounts.add('outsider@gmail.com');
    expect(await requestLink('outsider@gmail.com')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends to an address the sign-in policy lists by email, though it's off the domains", async () => {
    settings = { ...emailLinkSettings(), allowedEmails: ['listed@gmail.com'] };
    await requestLink('listed@gmail.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
  });

  it("creates the account of an address another org invited, so it can accept", async () => {
    invited.add('carol@gmail.com');
    await requestLink('carol@gmail.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(accounts).toEqual(new Set(['carol@gmail.com']));
  });

  it('signs in an allowed-domain address as before', async () => {
    await requestLink('bob@acme.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
  });

  it("keeps an off-domain account's session on refresh, and ends it once disabled", async () => {
    const config = await configFor(new Request(`${ORIGIN}/api/auth/session`));
    const token = { sub: 'old@gmail.com', email: 'old@gmail.com', authVersion: AUTH_TOKEN_VERSION, sid: 'sid-1' };
    const refresh = () => config.callbacks!.jwt!({ token } as never);
    // It signed up, so it has a profile; disabling is a property of that profile.
    accounts.add('old@gmail.com');
    expect(await refresh()).toMatchObject({ email: 'old@gmail.com' });
    disabled.add('old@gmail.com');
    expect(await refresh()).toBeNull();
  });
});

describe('src/auth.ts signIn callback, OAuth', () => {
  const signInWith = async (provider: string, email: string, profile: Record<string, unknown>) => {
    const config = await configFor(new Request(`${ORIGIN}/api/auth/callback/${provider}`, { headers: { 'X-Real-IP': '203.0.113.9' } }));
    return config.callbacks!.signIn!({ user: { email }, account: { provider, type: 'oidc', providerAccountId: 'x' }, profile } as never);
  };

  it('single-tenant, refuses a verified Google address off the allowed domains, as before', async () => {
    expect(await signInWith('google', 'new@gmail.com', { email_verified: true })).toBe(false);
    expect(accounts.size).toBe(0);
  });

  it('multi-tenant, creates the account for a verified Google address and refuses an unverified one', async () => {
    openSignUp();
    expect(await signInWith('google', 'new@gmail.com', { email_verified: false })).toBe('/signup?error=SignUpUnverified');
    expect(accounts.size).toBe(0);
    expect(await signInWith('google', 'New@Gmail.com', { email_verified: true })).toBe(true);
    expect(await signInWith('oidc', 'new@gmail.com', { email_verified: 'true' })).toBe(true);
    expect(accounts).toEqual(new Set(['new@gmail.com']));
  });

  it('multi-tenant with sign-up closed, refuses a new address with every OAuth method, creating nothing', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    for (const [provider, profile] of [
      ['google', { email_verified: true }],
      ['oidc', { email_verified: 'true' }],
      ['microsoft-entra-id', { email_verified: true }],
    ] as const) {
      expect(await signInWith(provider, 'new@gmail.com', profile)).toBe('/login?error=SignUpClosed');
    }
    expect(accounts.size).toBe(0);
  });

  it('multi-tenant with sign-up closed, signs in a member of another org and an invitee, and the dev login refuses a new address', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    accounts.add('old@gmail.com');
    members.add('old@gmail.com');
    invited.add('carol@gmail.com');
    expect(await signInWith('google', 'old@gmail.com', { email_verified: true })).toBe(true);
    expect(await signInWith('microsoft-entra-id', 'carol@gmail.com', { xms_edov: true })).toBe(true);
    expect(accounts).toEqual(new Set(['old@gmail.com', 'carol@gmail.com']));
    const config = await configFor(new Request(`${ORIGIN}/api/auth/callback/credentials`));
    const dev = (email: string) =>
      config.callbacks!.signIn!({ user: { email }, account: { provider: 'credentials', type: 'credentials', providerAccountId: email } } as never);
    expect(await dev('new@gmail.com')).toBe('/login?error=SignUpClosed');
    expect(await dev('old@gmail.com')).toBe(true);
  });

  it('multi-tenant with sign-up closed, refuses an account in no org and with no open invite with every OAuth method', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    accounts.add('outsider@gmail.com');
    for (const [provider, profile] of [
      ['google', { email_verified: true }],
      ['oidc', { email_verified: 'true' }],
      ['microsoft-entra-id', { email_verified: true }],
    ] as const) {
      expect(await signInWith(provider, 'outsider@gmail.com', profile)).toBe('/login?error=SignUpClosed');
    }
  });

  it('multi-tenant, keeps an allowed-domain address on the domain-gated path', async () => {
    openSignUp();
    expect(await signInWith('google', 'bob@acme.com', { email_verified: true })).toBe(true);
    expect(accounts.size).toBe(0);
  });
});

describe('src/auth.ts, open sign-up from a disposable domain', () => {
  const signInWith = async (provider: string, email: string, profile?: Record<string, unknown>) => {
    const type = provider === 'credentials' ? 'credentials' : 'oidc';
    const config = await configFor(new Request(`${ORIGIN}/api/auth/callback/${provider}`, { headers: { 'X-Real-IP': '203.0.113.9' } }));
    const account = { provider, type, providerAccountId: 'x' };
    const allowed = await config.callbacks!.signIn!({ user: { email }, account, profile } as never);
    // Auth.js then runs the jwt callback, which records the sign-in.
    if (allowed === true) await config.callbacks!.jwt!({ token: {}, user: { email }, account } as never);
    return allowed;
  };
  const OAUTH = [
    ['google', { email_verified: true }],
    ['oidc', { email_verified: 'true' }],
    ['microsoft-entra-id', { email_verified: true }],
  ] as const;

  beforeEach(openSignUp);

  it('refuses a Google, Microsoft, OIDC or dev sign-up with the reason, creating no profile', async () => {
    for (const [provider, profile] of OAUTH) expect(await signInWith(provider, 'new@mailinator.com', profile)).toBe('/signup?error=DisposableEmail');
    expect(await signInWith('credentials', 'new@mailinator.com')).toBe('/signup?error=DisposableEmail');
    expect(accounts.size).toBe(0);
  });

  it('sends an email-link sign-up no link, answering the same as for any address', async () => {
    expect(await requestLink('new@mailinator.com')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(accounts.size).toBe(0);
  });

  it('refuses a link to a new disposable address that was sent anyway (e.g. before the domain was blocked)', async () => {
    await requestLink('new@burner.example');
    const link = await lastLink();
    vi.stubEnv('SIGN_UP_BLOCKED_DOMAINS', 'burner.example');
    expect(await openLink(link)).toEqual({ location: `${ORIGIN}/signup?error=DisposableEmail`, sessionCookie: false });
    expect(accounts.size).toBe(0);
  });

  it('lets an invited address on the domain in, with every method', async () => {
    invited.add('carol@mailinator.com');
    for (const [provider, profile] of OAUTH) expect(await signInWith(provider, 'carol@mailinator.com', profile)).toBe(true);
    expect(await signInWith('credentials', 'carol@mailinator.com')).toBe(true);
    await requestLink('carol@mailinator.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    expect(accounts).toEqual(new Set(['carol@mailinator.com']));
  });

  it('signs in an existing account on the domain, with every method', async () => {
    accounts.add('old@mailinator.com');
    signedIn.add('old@mailinator.com');
    for (const [provider, profile] of OAUTH) expect(await signInWith(provider, 'old@mailinator.com', profile)).toBe(true);
    await requestLink('old@mailinator.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
  });

  it('refuses a profile on the domain that never signed in, e.g. one a chat invite created, and sends it no link', async () => {
    accounts.add('typed@mailinator.com');
    for (const [provider, profile] of OAUTH) expect(await signInWith(provider, 'typed@mailinator.com', profile)).toBe('/signup?error=DisposableEmail');
    expect(await requestLink('typed@mailinator.com')).toBe(VERIFY_REQUEST);
    await emailLinkForTests.deliveriesSettled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(signedIn.size).toBe(0);
  });

  it('admits what the sign-in policy admits, by domain or by email', async () => {
    settings = { ...emailLinkSettings(), allowedEmailDomains: ['mailinator.com'], allowedEmails: ['listed@yopmail.com'] };
    expect(await signInWith('google', 'bob@mailinator.com', { email_verified: true })).toBe(true);
    // allowSignIn, not allowSignUp: only the jwt callback's profile stamping.
    expect(accounts).toEqual(new Set(['bob@mailinator.com']));
    await requestLink('listed@yopmail.com');
    expect(await openLink(await lastLink())).toEqual({ location: `${ORIGIN}/`, sessionCookie: true });
    // Only the jwt callback's profile stamping, as for any sign-in.
    expect(accounts).toEqual(new Set(['bob@mailinator.com', 'listed@yopmail.com']));
  });

  it('lets SIGN_UP_ALLOWED_DOMAINS take a domain off the list', async () => {
    vi.stubEnv('SIGN_UP_ALLOWED_DOMAINS', 'mailinator.com');
    expect(await signInWith('google', 'new@mailinator.com', { email_verified: true })).toBe(true);
    expect(accounts).toEqual(new Set(['new@mailinator.com']));
  });
});

describe('src/auth.ts adapter', () => {
  it('is set only while email-link is offered', async () => {
    expect((await configFor()).adapter).toBeDefined();
    settings = emailLinkSettings([{ type: 'dev' }]);
    expect((await configFor()).adapter).toBeUndefined();
    expect((await configFor()).session?.strategy).toBe('jwt');
  });
});
