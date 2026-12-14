import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import type { EmailTemplate } from '@/lib/email/templates';

const sendEmail = vi.hoisted(() => vi.fn(async (_orgId: string, _to: string, _template: EmailTemplate) => ({ id: 'm1' })));
vi.mock('@/lib/email/send', () => ({ sendEmail }));
let disabled = new Set<string>();
let disabledCheckFails = false;
vi.mock('@/lib/admin', () => ({
  isDisabled: async (email: string) => {
    if (disabledCheckFails) throw new Error('db down');
    return disabled.has(email);
  },
}));

let returning = new Set<string>();
vi.mock('@/lib/roles/members', () => ({ canReturnViaPendingAdd: async (email: string) => returning.has(email) }));
// Members of another org and its invitees (the query is org-members.test.ts's).
let members = new Set<string>();
let invited = new Set<string>();
vi.mock('@/lib/roles/org-members', () => ({ hasOrgOrOpenInvite: async (email: string) => members.has(email) || invited.has(email) }));
let accounts = new Set<string>();
// Accounts that have signed in: a profile an invite created alone isn't one.
vi.mock('@/lib/db/ensure-profile', () => ({ hasSignedIn: async (email: string) => accounts.has(email) }));

const {
  EMAIL_LINK_REQUESTS_PER_EMAIL,
  EMAIL_LINK_REQUESTS_PER_IP,
  deliverSignInLink,
  emailLinkForTests,
  emailLinkProvider,
  fixedAuthOrigin,
  takeEmailLinkRequest,
} = await import('./email-link');

const ORIGIN = 'https://acme.example';
const URL_ = `${ORIGIN}/api/auth/callback/email-link?token=secret-token&email=bob%40acme.com`;

beforeEach(() => {
  sendEmail.mockClear();
  disabled = new Set();
  returning = new Set();
  members = new Set();
  invited = new Set();
  accounts = new Set();
  disabledCheckFails = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  emailLinkForTests.reset();
  vi.restoreAllMocks();
});

describe('fixedAuthOrigin', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // With Next's skipProxyUrlNormalize switch on, NextRequest.url (what Auth.js builds links from) keeps the loopback IP.
  it('keeps a loopback AUTH_URL as is when Next skips URL normalization', () => {
    expect(fixedAuthOrigin({ AUTH_URL: 'http://127.0.0.1:3000', __NEXT_NO_MIDDLEWARE_URL_NORMALIZE: '1' })).toBe(
      'http://127.0.0.1:3000',
    );
  });

  it('reads the URL normalization switch from the env it is given, not process.env', () => {
    vi.stubEnv('__NEXT_NO_MIDDLEWARE_URL_NORMALIZE', '1');
    expect(fixedAuthOrigin({ AUTH_URL: 'http://127.0.0.1:3000' })).toBe('http://localhost:3000');
  });
});

describe('takeEmailLinkRequest', () => {
  const MIN = 60_000;

  it('allows a few links per address per 15 minutes, then refuses until the window passes', () => {
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(takeEmailLinkRequest('bob@acme.com', null, i * MIN)).toBe(true);
    expect(takeEmailLinkRequest('bob@acme.com', null, 5 * MIN)).toBe(false);
    // Another address is counted on its own.
    expect(takeEmailLinkRequest('carol@acme.com', null, 5 * MIN)).toBe(true);
    // The first request leaves the window at 15 minutes.
    expect(takeEmailLinkRequest('bob@acme.com', null, 15 * MIN - 1)).toBe(false);
    expect(takeEmailLinkRequest('bob@acme.com', null, 15 * MIN)).toBe(true);
  });

  it('limits one client IP across addresses', () => {
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_IP; i++) expect(takeEmailLinkRequest(`u${i}@acme.com`, '203.0.113.7', 0)).toBe(true);
    expect(takeEmailLinkRequest('fresh@acme.com', '203.0.113.7', 0)).toBe(false);
    expect(takeEmailLinkRequest('fresh@acme.com', '203.0.113.8', 0)).toBe(true);
  });

  it('does not count refused requests', () => {
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) takeEmailLinkRequest('bob@acme.com', null, 0);
    for (let i = 0; i < 10; i++) expect(takeEmailLinkRequest('bob@acme.com', null, 10 * MIN)).toBe(false);
    // Refusals at 10 minutes didn't extend the window started at 0.
    expect(takeEmailLinkRequest('bob@acme.com', null, 15 * MIN)).toBe(true);
  });

  // Gmail delivers b.o.b@, bob+x@ and bob@googlemail.com to bob@gmail.com: a
  // fresh budget per spelling would let one inbox be flooded.
  it('counts every spelling of one Gmail inbox against one budget', () => {
    const spellings = ['bob@gmail.com', 'b.ob@gmail.com', 'B.O.B@Gmail.com', 'bob+1@gmail.com', 'b.o.b+x@googlemail.com'];
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(takeEmailLinkRequest(spellings[i], null, 0)).toBe(true);
    expect(takeEmailLinkRequest('bo.b@gmail.com', null, 0)).toBe(false);
    expect(takeEmailLinkRequest('alice@gmail.com', null, 0)).toBe(true);
  });

  it('drops a +tag on any domain, but keeps dots where they name another mailbox', () => {
    for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(takeEmailLinkRequest(`bob+${i}@acme.com`, null, 0)).toBe(true);
    expect(takeEmailLinkRequest('bob@acme.com', null, 0)).toBe(false);
    expect(takeEmailLinkRequest('b.ob@acme.com', null, 0)).toBe(true);
  });

  it('counts an address the same whether or not it may sign in', () => {
    // Nothing here looks at the domain: refusal must not tell the two apart.
    for (const email of ['bob@acme.com', 'mallory@evil.com']) {
      for (let i = 0; i < EMAIL_LINK_REQUESTS_PER_EMAIL; i++) expect(takeEmailLinkRequest(email, null, 0)).toBe(true);
      expect(takeEmailLinkRequest(email, null, 0)).toBe(false);
    }
  });
});

describe('deliverSignInLink', () => {
  const sentTo = () => sendEmail.mock.calls.map(([, to]) => to);

  it('sends the branded link to an allowed, enabled address', async () => {
    await deliverSignInLink('bob@acme.com', URL_, ['acme.com'], ORIGIN);
    expect(sentTo()).toEqual(['bob@acme.com']);
    // Sign-in has no org yet: the sign-in org's sender and branding.
    expect(sendEmail.mock.calls[0][0]).toBe(SINGLE_ORG_ID);
    const content = sendEmail.mock.calls[0][2]({ productName: 'Acme Insights', logoUrl: null });
    expect(content.subject).toBe('Sign in to Acme Insights');
    expect(content.text).toContain(URL_);
    expect(content.text).toContain('expires in 15 minutes');
  });

  it('sends nothing to an address off the allowed domains', async () => {
    await deliverSignInLink('mallory@evil.com', URL_, ['acme.com'], ORIGIN);
    await deliverSignInLink('mallory@evil.com@acme.com', URL_, ['acme.com'], ORIGIN);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('multi-tenant, sign-up open: sends to any address', async () => {
    await deliverSignInLink('new@gmail.com', URL_, ['acme.com'], ORIGIN, 'anyone');
    await deliverSignInLink('not-an-address@localhost', URL_, ['acme.com'], ORIGIN, 'anyone');
    expect(sentTo()).toEqual(['new@gmail.com']);
  });

  it('multi-tenant, sign-up closed: sends to the sign-in policy, members of another org and invitees only', async () => {
    members.add('old@gmail.com');
    invited.add('carol@gmail.com');
    // new@gmail.com stands for any address with at most a profile: in no org, with no open invite.
    for (const email of ['bob@acme.com', 'listed@gmail.com', 'old@gmail.com', 'carol@gmail.com', 'new@gmail.com']) {
      await deliverSignInLink(email, URL_, ['acme.com'], ORIGIN, 'accounts', ['listed@gmail.com']);
    }
    expect(sentTo()).toEqual(['bob@acme.com', 'listed@gmail.com', 'old@gmail.com', 'carol@gmail.com']);
  });

  it('multi-tenant, sign-up open: sends nothing to a new disposable address, but to its existing accounts, invitees and the sign-in policy', async () => {
    accounts.add('old@mailinator.com');
    invited.add('carol@mailinator.com');
    members.add('dave@mailinator.com');
    for (const email of ['new@mailinator.com', 'new@x.mailinator.com', 'old@mailinator.com', 'carol@mailinator.com', 'dave@mailinator.com', 'listed@yopmail.com', 'bob@mailinator.net']) {
      await deliverSignInLink(email, URL_, ['mailinator.net'], ORIGIN, 'anyone', ['listed@yopmail.com']);
    }
    expect(sentTo()).toEqual(['old@mailinator.com', 'carol@mailinator.com', 'dave@mailinator.com', 'listed@yopmail.com', 'bob@mailinator.net']);
  });

  it('multi-tenant, sign-up open: sends nothing to a disposable address in mailbox syntax', async () => {
    for (const email of ['<new@mailinator.com>', 'new@mailinator.com>', 'new@(x)mailinator.com']) {
      await deliverSignInLink(email, URL_, ['acme.com'], ORIGIN, 'anyone');
    }
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('multi-tenant, sign-up open: follows SIGN_UP_ALLOWED_DOMAINS / SIGN_UP_BLOCKED_DOMAINS', async () => {
    vi.stubEnv('SIGN_UP_ALLOWED_DOMAINS', 'mailinator.com');
    vi.stubEnv('SIGN_UP_BLOCKED_DOMAINS', 'burner.example');
    await deliverSignInLink('new@mailinator.com', URL_, ['acme.com'], ORIGIN, 'anyone');
    await deliverSignInLink('new@burner.example', URL_, ['acme.com'], ORIGIN, 'anyone');
    vi.unstubAllEnvs();
    expect(sentTo()).toEqual(['new@mailinator.com']);
  });

  it('multi-tenant, sign-up closed: an invitee on a disposable domain still gets a link', async () => {
    invited.add('carol@mailinator.com');
    await deliverSignInLink('carol@mailinator.com', URL_, ['acme.com'], ORIGIN, 'accounts');
    expect(sentTo()).toEqual(['carol@mailinator.com']);
  });

  it('multi-tenant, sign-up closed: still sends nothing to a disabled account', async () => {
    members.add('old@gmail.com');
    disabled.add('old@gmail.com');
    await deliverSignInLink('old@gmail.com', URL_, ['acme.com'], ORIGIN, 'accounts');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends nothing to a disabled profile', async () => {
    disabled.add('bob@acme.com');
    await deliverSignInLink('bob@acme.com', URL_, ['acme.com'], ORIGIN);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends to a disabled profile that was removed and added again', async () => {
    disabled.add('bob@acme.com');
    returning.add('bob@acme.com');
    await deliverSignInLink('bob@acme.com', URL_, ['acme.com'], ORIGIN);
    expect(sentTo()).toEqual(['bob@acme.com']);
  });

  it('sends nothing to a +tag address, which reaches the same inbox as another profile', async () => {
    disabled.add('bob@acme.com');
    await deliverSignInLink('bob+again@acme.com', URL_, ['acme.com'], ORIGIN);
    await deliverSignInLink('carol+x@acme.com', URL_, ['acme.com'], ORIGIN);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['another host', URL_.replace(ORIGIN, 'https://evil.example')],
    ['another scheme', URL_.replace(ORIGIN, 'http://acme.example')],
    ['an unparsable URL', 'not a url'],
  ])('sends nothing, logging why, for a link off the fixed origin: %s', async (_case, url) => {
    await deliverSignInLink('bob@acme.com', url, ['acme.com'], ORIGIN);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[auth] sign-in link not sent: it does not start at the fixed auth origin (AUTH_URL/NEXTAUTH_URL)'],
    ]);
  });

  it('never throws, and logs neither the link nor the address', async () => {
    sendEmail.mockRejectedValueOnce(new Error(`smtp said no to bob@acme.com about ${URL_}`));
    await expect(deliverSignInLink('bob@acme.com', URL_, ['acme.com'], ORIGIN)).resolves.toBeUndefined();
    disabledCheckFails = true;
    await expect(deliverSignInLink('bob@acme.com', URL_, ['acme.com'], ORIGIN)).resolves.toBeUndefined();

    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain('[auth] sign-in link not sent');
    expect(logged).not.toContain('secret-token');
    expect(logged).not.toContain('bob');
  });
});

describe('emailLinkProvider', () => {
  function requestLink(provider: ReturnType<typeof emailLinkProvider>) {
    return provider.sendVerificationRequest({
      identifier: 'bob@acme.com',
      url: URL_,
      token: 'secret-token',
      expires: new Date('2026-11-02T10:15:00Z'),
      provider: provider as never,
      theme: {},
      request: new Request('https://acme.example'),
    });
  }

  it('answers before the email is sent, so the response time says nothing about the address', async () => {
    // The send starts and finishes only once the answer has been checked.
    let sendStarted!: () => void;
    const started = new Promise<void>((resolve) => (sendStarted = resolve));
    let finishSend!: () => void;
    sendEmail.mockImplementationOnce(() => (sendStarted(), new Promise((resolve) => (finishSend = () => resolve({ id: 'm1' })))));
    const request = requestLink(emailLinkProvider(['acme.com'], ORIGIN));
    let answered = false;
    void Promise.resolve(request).then(() => (answered = true));
    await started;
    expect(answered).toBe(true);
    finishSend();
    await emailLinkForTests.deliveriesSettled();
  });

  it('forgets a delivery still in flight on reset, so waiting for deliveries never hangs on it', async () => {
    let sendStarted!: () => void;
    const started = new Promise<void>((resolve) => (sendStarted = resolve));
    sendEmail.mockImplementationOnce(() => (sendStarted(), new Promise(() => {})));
    requestLink(emailLinkProvider(['acme.com'], ORIGIN));
    await started;
    emailLinkForTests.reset();
    // A macrotask boundary: every microtask has run by then, so a promise that
    // can settle has settled. Deterministic, unlike counting promise hops.
    const nextMacrotask = new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending')));
    expect(await Promise.race([emailLinkForTests.deliveriesSettled().then(() => 'settled' as const), nextMacrotask])).toBe('settled');
  });
});
