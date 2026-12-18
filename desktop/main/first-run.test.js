import { describe, expect, it } from 'vitest';
import { emailDomain, prepareFirstRun, saveCompanyIfUnset, signInAsShell } from './first-run.js';

const appUrl = 'http://127.0.0.1:4317';
const header = `X-Query-Desktop-${'cd'.repeat(32)}`;

/**
 * A server that behaves as the real one does for these routes: Auth.js's CSRF
 * double-submit, the trusted-header callback (only the right header, only the
 * owner's address), a session cookie, and the company route's first save.
 * @param {{ owner?: string; version?: number | null; putStatus?: number }} [options]
 */
function fakeServer({ owner = 'ada@example.com', version = null, putStatus = 200 } = {}) {
  /** @type {{ method: string; path: string; headers: Headers; body: string | null }[]} */
  const calls = [];
  const state = { version, saved: /** @type {any} */ (null) };
  /** @type {import('./first-run.js').FetchFn} */
  const fetch = async (url, init = {}) => {
    const path = url.slice(appUrl.length);
    const headers = new Headers(init.headers);
    const cookies = Object.fromEntries((headers.get('cookie') ?? '').split('; ').filter(Boolean).map((c) => c.split('=')));
    const body = typeof init.body === 'string' ? init.body : null;
    calls.push({ method: init.method ?? 'GET', path, headers, body });
    const json = (/** @type {unknown} */ data, status = 200, /** @type {string[]} */ setCookie = []) => {
      const res = new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
      for (const cookie of setCookie) res.headers.append('set-cookie', cookie);
      return res;
    };
    const signedIn = cookies['authjs.session-token'] === 'session-1';
    if (path === '/api/auth/csrf') return json({ csrfToken: 'csrf-1' }, 200, ['authjs.csrf-token=csrf-1%7Chash; Path=/; HttpOnly; SameSite=Lax']);
    if (path === '/api/auth/callback/trusted-header') {
      const form = new URLSearchParams(body ?? '');
      const ok = form.get('csrfToken') === 'csrf-1' && cookies['authjs.csrf-token'] === 'csrf-1%7Chash' && headers.get(header) === owner;
      return ok
        ? json({ url: `${appUrl}/` }, 200, ['authjs.session-token=session-1; Path=/; HttpOnly; Max-Age=2592000'])
        : json({ url: `${appUrl}/login?error=CredentialsSignin` });
    }
    if (path === '/api/auth/session') return json(signedIn ? { user: { email: owner } } : null, 200, signedIn ? ['authjs.callback-url=; Path=/; Max-Age=0'] : []);
    if (path === '/api/admin/company') {
      if (!signedIn) return json({ error: 'Unauthorized' }, 401);
      if (init.method === 'PUT') {
        if (putStatus !== 200) return json({ error: 'No sign-in method would be available after saving' }, putStatus);
        state.saved = JSON.parse(body ?? 'null');
        state.version = 1;
        return json({ version: 1 });
      }
      return json({ version: state.version, signIn: { allowedEmailDomains: [], providers: [] } });
    }
    return json({ error: 'not found' }, 404);
  };
  return { fetch, calls, state };
}

describe('emailDomain', () => {
  it('is what follows the last @, lower case', () => {
    expect(emailDomain('Ada@Example.COM')).toBe('example.com');
    expect(emailDomain('"a@b"@example.org')).toBe('example.org');
  });
});

describe('signInAsShell', () => {
  it('signs in with the header, the CSRF token and its cookie, and keeps the session', async () => {
    const server = fakeServer();
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: server.fetch });
    const post = server.calls.find((call) => call.path === '/api/auth/callback/trusted-header');
    expect(post?.method).toBe('POST');
    expect(post?.headers.get(header)).toBe('ada@example.com');
    expect(post?.headers.get('x-auth-return-redirect')).toBe('1');
    expect((await session.request('/api/admin/company')).status).toBe(200);
    // What the server set, and still holds: a cookie it expired is gone.
    expect(session.cookies()).toEqual([
      ['authjs.csrf-token', 'csrf-1%7Chash'],
      ['authjs.session-token', 'session-1'],
    ]);
  });

  it('throws when the server signs nobody in, without naming the header', async () => {
    const server = fakeServer({ owner: 'someone-else@example.com' });
    const failed = signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: server.fetch });
    await expect(failed).rejects.toThrow("didn't sign ada@example.com in");
    await expect(failed).rejects.not.toThrow(header);
  });
});

describe('saveCompanyIfUnset', () => {
  it("saves the profile's domain and company, with no sign-in methods, on a new install", async () => {
    const server = fakeServer({ owner: 'ada@gmail.com' });
    const session = await signInAsShell({ appUrl, header, email: 'ada@gmail.com', fetch: server.fetch });
    expect(await saveCompanyIfUnset({ session, email: 'ada@gmail.com', company: ' Analytical Engines ' })).toBe('saved');
    expect(server.state.saved).toEqual({
      expectedVersion: null,
      signIn: { displayName: 'Analytical Engines', allowedEmailDomains: ['gmail.com'], providers: [] },
      allowConsumerDomain: true,
    });
  });

  it('leaves the name out when none was given', async () => {
    const server = fakeServer();
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: server.fetch });
    await saveCompanyIfUnset({ session, email: 'ada@example.com', company: '  ' });
    expect(server.state.saved).toMatchObject({ signIn: { allowedEmailDomains: ['example.com'], providers: [] } });
    expect(server.state.saved.signIn).not.toHaveProperty('displayName');
  });

  it("never saves over a stored config: it is the admin's", async () => {
    const server = fakeServer({ version: 4 });
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: server.fetch });
    expect(await saveCompanyIfUnset({ session, email: 'ada@example.com' })).toBe('kept');
    expect(server.calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('reads a save someone made meanwhile as kept, and any other refusal as an error with its reason', async () => {
    const raced = fakeServer({ putStatus: 409 });
    expect(await saveCompanyIfUnset({ session: await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: raced.fetch }), email: 'ada@example.com' })).toBe('kept');
    const refused = fakeServer({ putStatus: 400 });
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: refused.fetch });
    await expect(saveCompanyIfUnset({ session, email: 'ada@example.com' })).rejects.toThrow('HTTP 400: No sign-in method would be available');
  });
});

describe('prepareFirstRun', () => {
  const session = ['authjs.session-token', 'session-1'];

  it('signs in, saves, and hands its sign-in on for the window to open with', async () => {
    const server = fakeServer();
    /** @type {string[]} */
    const lines = [];
    const { outcome, cookies } = await prepareFirstRun({ appUrl, header, email: 'ada@example.com', fetch: server.fetch, log: (line) => lines.push(line) });
    expect(outcome).toBe('saved');
    expect(cookies).toContainEqual(session);
    expect(lines.join('\n')).toContain('Saved Company & sign-in for example.com');
    // Later starts sign in the same way, and leave the stored config alone.
    expect(await prepareFirstRun({ appUrl, header, email: 'ada@example.com', fetch: server.fetch })).toMatchObject({ outcome: 'kept', cookies: expect.arrayContaining([session]) });
  });

  it('never throws: a failure is logged and left to the guided setup', async () => {
    /** @type {string[]} */
    const lines = [];
    const down = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:4317');
    };
    // Not signed in: the window then signs itself in.
    expect(await prepareFirstRun({ appUrl, header, email: 'ada@example.com', fetch: down, log: (line) => lines.push(line) })).toEqual({ outcome: 'failed', cookies: [] });
    expect(lines.join('\n')).toContain('ECONNREFUSED');
    expect(lines.join('\n')).not.toContain(header);
    // Signed in, but the save was refused: the window still opens signed in.
    const refused = fakeServer({ putStatus: 400 });
    const result = await prepareFirstRun({ appUrl, header, email: 'ada@example.com', fetch: refused.fetch, log: (line) => lines.push(line) });
    expect(result.outcome).toBe('failed');
    expect(result.cookies).toContainEqual(session);
    expect(lines.at(-1)).toContain("wasn't done for you: Company & sign-in wasn't saved (HTTP 400");
  });
});

describe('a server that answers oddly', () => {
  /** The real fake, with some answers replaced. @param {(path: string, init: RequestInit) => Response | undefined} override */
  const withAnswers = (override) => {
    const server = fakeServer();
    /** @type {import('./first-run.js').FetchFn} */
    const fetch = async (url, init = {}) => override(url.slice(appUrl.length), init) ?? server.fetch(url, init);
    return { ...server, fetch };
  };

  it("doesn't sign in without Auth.js's token", async () => {
    const { fetch } = withAnswers((path) => (path === '/api/auth/csrf' ? new Response('{}', { status: 200 }) : undefined));
    await expect(signInAsShell({ appUrl, header, email: 'ada@example.com', fetch })).rejects.toThrow('The server gave no sign-in token.');
  });

  it('keeps only real cookies: one with no name or no value is none', async () => {
    const { fetch } = withAnswers((path) => {
      if (path !== '/api/auth/csrf') return undefined;
      const res = new Response(JSON.stringify({ csrfToken: 'csrf-1' }), { status: 200 });
      for (const cookie of ['authjs.csrf-token=csrf-1%7Chash; Path=/', 'flag; Path=/', '=nameless; Path=/', 'empty=; Path=/']) res.headers.append('set-cookie', cookie);
      return res;
    });
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch });
    expect(session.cookies().map(([name]) => name)).toEqual(['authjs.csrf-token', 'authjs.session-token']);
  });

  it("says so when Company & sign-in can't be read", async () => {
    const { fetch } = withAnswers((path, init) => (path === '/api/admin/company' && init.method !== 'PUT' ? new Response('{}', { status: 503 }) : undefined));
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch });
    await expect(saveCompanyIfUnset({ session, email: 'ada@example.com' })).rejects.toThrow("Company & sign-in couldn't be read (HTTP 503).");
  });

  it('reports a refused save even when the refusal gives no reason', async () => {
    const { fetch } = withAnswers((path, init) => (path === '/api/admin/company' && init.method === 'PUT' ? new Response('<html>Bad gateway</html>', { status: 502 }) : undefined));
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch });
    await expect(saveCompanyIfUnset({ session, email: 'ada@example.com' })).rejects.toThrow("Company & sign-in wasn't saved (HTTP 502).");
  });

  it('gives every request a deadline, the header and the cookies so far', async () => {
    const server = fakeServer();
    const session = await signInAsShell({ appUrl, header, email: 'ada@example.com', fetch: server.fetch });
    /** @type {RequestInit | undefined} */
    let seen;
    const recording = signInAsShell({
      appUrl,
      header,
      email: 'ada@example.com',
      fetch: async (url, init) => {
        if (url.endsWith('/api/admin/company')) seen = init;
        return server.fetch(url, init);
      },
    });
    await (await recording).request('/api/admin/company');
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
    expect(seen?.redirect).toBe('manual');
    const headers = new Headers(seen?.headers);
    expect(headers.get(header)).toBe('ada@example.com');
    expect(headers.get('cookie')).toContain('authjs.session-token=session-1');
    expect(session.cookies().length).toBeGreaterThan(0);
  });
});
