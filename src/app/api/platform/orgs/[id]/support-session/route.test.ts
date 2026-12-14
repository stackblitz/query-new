import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// Support access from the platform console: GET/POST/DELETE
// /api/platform/orgs/[id]/support-session. The real platform-admin gate and
// token signing run on a mocked session and cookie store; the data layer
// (src/lib/platform/support.ts) is mocked, and runs on Postgres in
// support.db.test.ts.

const ORG = '00000000-0000-4000-8000-0000000000a1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000b2';
const ADMIN = 'ops@example.com';
const OWNER = 'owner@acme.com';
const MEMBER = 'member@acme.com';
// The admin's sign-in, which a started support session is bound to.
const SID = 'sid-1';

const auth = vi.hoisted(() => vi.fn(async (): Promise<{ user?: { email?: string }; authSessionId?: string } | null> => null));
vi.mock('@/auth', () => ({ auth }));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
const support = vi.hoisted(() => ({
  startSupportSession: vi.fn(async (_session: Record<string, unknown>): Promise<string> => 'started'),
  endSupportSession: vi.fn(async (_token: unknown, _actor: string) => {}),
  listSupportMembers: vi.fn(async (_orgId: string): Promise<unknown[] | null> => [{ email: MEMBER, role: 'member' }]),
  supportSessionActive: vi.fn(async (_token: unknown) => true),
}));
vi.mock('@/lib/platform/support', () => support);

const jar = new Map<string, string>();
const setCalls: { name: string; value: string; options: Record<string, unknown> }[] = [];
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      setCalls.push({ name, value, options });
      jar.set(name, value);
    },
  }),
}));

const { GET, POST, DELETE } = await import('./route');
const { signSupportToken, verifySupportToken } = await import('@/lib/impersonation-token');

const params = (id = ORG) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: unknown) =>
  new Request(`http://localhost/api/platform/orgs/${ORG}/support-session`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
const start = (body: unknown = { email: MEMBER, reason: 'ticket 42' }, id = ORG) => POST(request('POST', body), params(id));
const tokenFor = (orgId: string, sessionId = 's-old', sid = SID) =>
  signSupportToken({ sessionId, target: MEMBER, actor: ADMIN, orgId, sid, exp: Math.floor(Date.now() / 1000) + 600 });

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret');
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  auth.mockReset().mockResolvedValue({ user: { email: ADMIN }, authSessionId: SID });
  for (const fn of Object.values(support)) fn.mockClear();
  support.startSupportSession.mockResolvedValue('started');
  support.supportSessionActive.mockResolvedValue(true);
  jar.clear();
  setCalls.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('authorization', () => {
  const calls = () => [GET(request('GET'), params()), start(), DELETE(request('DELETE'), params())];

  for (const [name, setup] of [
    ['signed out', () => auth.mockResolvedValue(null)],
    ["an org owner who isn't a platform admin", () => auth.mockResolvedValue({ user: { email: OWNER }, authSessionId: 'sid-1' })],
    ['everyone, with no PLATFORM_ADMIN_EMAILS', () => vi.stubEnv('PLATFORM_ADMIN_EMAILS', '')],
  ] as const) {
    it(`answers 404 to ${name}, touching nothing`, async () => {
      setup();
      jar.set('platform-support', tokenFor(ORG));
      for (const res of await Promise.all(calls())) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found' });
      }
      for (const fn of Object.values(support)) expect(fn).not.toHaveBeenCalled();
      expect(setCalls).toEqual([]);
    });
  }
});

describe('GET', () => {
  it("lists the org's members to pick from, with the longest session", async () => {
    const res = await GET(request('GET'), params());
    expect(await res.json()).toEqual({ members: [{ email: MEMBER, role: 'member' }], maxMinutes: 60 });
    expect(support.listSupportMembers).toHaveBeenCalledWith(ORG);
  });

  it("answers 404 for an unknown org, 400 for a bad id and for the deployment's own org", async () => {
    support.listSupportMembers.mockResolvedValueOnce(null);
    expect((await GET(request('GET'), params())).status).toBe(404);
    expect((await GET(request('GET'), params('nope'))).status).toBe(400);
    expect((await GET(request('GET'), params(SINGLE_ORG_ID))).status).toBe(400);
  });
});

describe('POST', () => {
  it.each([
    ['development', 'https://q.example', undefined, {}, true],
    ['production', 'http://localhost', undefined, {}, false],
    ['test', 'http://pod.internal', 'https://q.example', {}, true],
    ['test', 'http://pod.internal', undefined, { 'x-forwarded-proto': 'https' }, true],
  ] as const)('uses the public scheme for Secure, not NODE_ENV=%s', async (mode, url, authUrl, headers, secure) => {
    vi.stubEnv('NODE_ENV', mode);
    vi.stubEnv('AUTH_URL', authUrl);
    vi.stubEnv('NEXTAUTH_URL', undefined);
    const req = new Request(url, { method: 'POST', headers, body: JSON.stringify({ email: MEMBER, reason: 'ticket 42' }) });
    expect((await POST(req, params())).status).toBe(200);
    expect(setCalls[0].options.secure).toBe(secure);
  });

  it('starts a session bound to the org and the member, records it, and sets a cookie that expires with it', async () => {
    const before = Date.now();
    const res = await start({ email: ' Member@Acme.com ', reason: '  ticket 42 ', minutes: 15 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ orgId: ORG, impersonating: MEMBER });

    const [call] = support.startSupportSession.mock.calls[0];
    expect(call).toMatchObject({ orgId: ORG, adminEmail: ADMIN, targetEmail: 'Member@Acme.com', reason: 'ticket 42', replacing: null });
    const expiresAt = (call.expiresAt as Date).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    expect(body.expiresAt).toBe(new Date(expiresAt).toISOString());

    expect(setCalls).toHaveLength(1);
    const { name, value, options } = setCalls[0];
    expect(name).toBe('platform-support');
    expect(options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/', maxAge: 15 * 60 });
    const token = verifySupportToken(value, ADMIN);
    expect(token).toMatchObject({ sessionId: call.sessionId, orgId: ORG, target: 'Member@Acme.com', actor: ADMIN, sid: SID, exp: Math.floor(expiresAt / 1000) });
    expect(body.sessionId).toBe(call.sessionId);
    // Only to the admin who started it.
    expect(verifySupportToken(value, OWNER)).toBeNull();
  });

  it("binds the token to the admin's sign-in, so no later one resumes it", async () => {
    auth.mockResolvedValue({ user: { email: ADMIN }, authSessionId: 'sid-started-here' });
    expect((await start()).status).toBe(200);
    expect(verifySupportToken(jar.get('platform-support')!, ADMIN)?.sid).toBe('sid-started-here');
  });

  it('refuses to start without a sign-in id, as signed out, recording and setting nothing', async () => {
    auth.mockResolvedValue({ user: { email: ADMIN } });
    const res = await start();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(support.startSupportSession).not.toHaveBeenCalled();
    expect(setCalls).toEqual([]);
  });

  it('lasts the longest by default, never longer', async () => {
    expect((await start()).status).toBe(200);
    expect(setCalls[0].options.maxAge).toBe(3600);
    for (const minutes of [61, 0, -5, 1.5, '30']) {
      expect((await start({ email: MEMBER, reason: 'x', minutes })).status).toBe(400);
    }
  });

  it('requires a reason and a member email, and nothing else', async () => {
    for (const body of [
      { email: MEMBER },
      { email: MEMBER, reason: '   ' },
      { email: MEMBER, reason: 'x'.repeat(501) },
      { reason: 'x' },
      { email: 'not an email', reason: 'x' },
      { email: MEMBER, reason: 'x', orgId: OTHER_ORG },
      'not json',
      null,
    ]) {
      expect((await start(body)).status).toBe(400);
    }
    expect((await start(undefined, 'nope')).status).toBe(400);
    expect(support.startSupportSession).not.toHaveBeenCalled();
    expect(setCalls).toEqual([]);
  });

  it("refuses the deployment's own org, which its admins' impersonation covers", async () => {
    const res = await start(undefined, SINGLE_ORG_ID);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/deployment's own organization/);
    expect(support.startSupportSession).not.toHaveBeenCalled();
  });

  it('sets no cookie unless it started: unknown org, inactive org, not a member', async () => {
    for (const [result, status] of [['not-found', 404], ['inactive', 409], ['not-member', 404], ['deployment', 400]] as const) {
      support.startSupportSession.mockResolvedValueOnce(result);
      expect((await start()).status).toBe(status);
    }
    expect(setCalls).toEqual([]);
  });

  it('refuses, with no cookie, when the start (its audit row) cannot be recorded', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    support.startSupportSession.mockRejectedValueOnce(new Error('db down'));
    const res = await start();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to record support access' });
    expect(setCalls).toEqual([]);
    error.mockRestore();
  });

  it('refuses, recording nothing, without AUTH_SECRET', async () => {
    vi.stubEnv('AUTH_SECRET', '');
    await expect(start()).rejects.toThrow(/AUTH_SECRET/);
    expect(support.startSupportSession).not.toHaveBeenCalled();
  });

  it('ends the session still on in the cookie with this start, in its own org', async () => {
    jar.set('platform-support', tokenFor(OTHER_ORG));
    expect((await start()).status).toBe(200);
    expect(support.startSupportSession.mock.calls[0][0].replacing).toMatchObject({ sessionId: 's-old', orgId: OTHER_ORG });

    // One already ended (or another admin's cookie) is not ended again.
    support.startSupportSession.mockClear();
    support.supportSessionActive.mockResolvedValueOnce(false);
    jar.set('platform-support', tokenFor(OTHER_ORG));
    await start();
    expect(support.startSupportSession.mock.calls[0][0].replacing).toBeNull();
  });

  it('ends a session left over from an earlier sign-in with this start', async () => {
    // Never honoured under this sign-in, but its start still needs an end.
    jar.set('platform-support', tokenFor(OTHER_ORG, 's-old', 'sid-earlier'));
    expect((await start()).status).toBe(200);
    expect(support.startSupportSession.mock.calls[0][0].replacing).toMatchObject({ sessionId: 's-old', sid: 'sid-earlier' });
  });
});

describe('DELETE', () => {
  it('ends the session server-side and clears the cookie', async () => {
    jar.set('platform-support', tokenFor(ORG));
    const res = await DELETE(request('DELETE'), params());
    expect(await res.json()).toEqual({ ended: true });
    expect(support.endSupportSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-old', orgId: ORG }), ADMIN);
    expect(setCalls).toEqual([{ name: 'platform-support', value: '', options: expect.objectContaining({ maxAge: 0 }) }]);
  });

  it('ends a session left over from an earlier sign-in', async () => {
    jar.set('platform-support', tokenFor(ORG, 's-old', 'sid-earlier'));
    expect(await (await DELETE(request('DELETE'), params())).json()).toEqual({ ended: true });
    expect(support.endSupportSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's-old', sid: 'sid-earlier' }), ADMIN);
  });

  it("writes no end row into another org than the token's, but still clears the cookie", async () => {
    jar.set('platform-support', tokenFor(ORG));
    expect(await (await DELETE(request('DELETE'), params(OTHER_ORG))).json()).toEqual({ ended: false });
    expect(support.endSupportSession).not.toHaveBeenCalled();
    expect(setCalls[0]).toMatchObject({ name: 'platform-support', value: '' });
  });

  it('writes no second end row for a session the org already ended, but still clears the cookie', async () => {
    jar.set('platform-support', tokenFor(ORG));
    support.supportSessionActive.mockResolvedValueOnce(false);
    expect(await (await DELETE(request('DELETE'), params())).json()).toEqual({ ended: false });
    expect(support.endSupportSession).not.toHaveBeenCalled();
    expect(setCalls[0]).toMatchObject({ name: 'platform-support', value: '' });
  });

  it('clears the cookie even when the end cannot be recorded, or the cookie is not valid', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    jar.set('platform-support', tokenFor(ORG));
    support.endSupportSession.mockRejectedValueOnce(new Error('db down'));
    expect(await (await DELETE(request('DELETE'), params())).json()).toEqual({ ended: false });
    jar.set('platform-support', 'forged');
    expect(await (await DELETE(request('DELETE'), params())).json()).toEqual({ ended: false });
    expect(setCalls.map((c) => c.value)).toEqual(['', '']);
    error.mockRestore();
  });
});
