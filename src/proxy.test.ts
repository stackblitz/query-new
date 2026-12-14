import * as staticInfo from 'next/dist/build/analysis/get-page-static-info';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, proxy } from './proxy';

/** Which paths the proxy runs on, compiled from its matcher as Next compiles it. */

// Next's own compiler for `config.matcher`; exported, but left out of its types.
const { getMiddlewareMatchers } = staticInfo as unknown as { getMiddlewareMatchers: (matcher: string[], nextConfig: object) => { regexp: string }[] };
const matchers = getMiddlewareMatchers(config.matcher, {});
const runsOn = (path: string) => matchers.some((m) => new RegExp(m.regexp).test(path));

describe('proxy matcher', () => {
  it('skips the dbt manifest upload', () => {
    expect(runsOn('/api/admin/onboarding/manifest')).toBe(false);
  });

  it.each(['/logo.png', '/brand/mark.svg'])('skips the static image %s', (path) => {
    expect(runsOn(path)).toBe(false);
  });

  it.each(['/api/admin/onboarding/manifests', '/api/admin/onboarding/manifest/x', '/api/admin/onboarding/drafts', '/api/admin/onboarding', '/settings', '/api/admin/org-secrets/x.png'])(
    'still runs on %s',
    (path) => {
      expect(runsOn(path)).toBe(true);
    },
  );
});

describe('proxy', () => {
  it.each(['/api/authentic', '/api/shareholder', '/api/dashboard-shares', '/api/dashboards/id/refresh', '/api/dashboards/id/widgets/x', '/api/dashboards/id/extra'])('does not exempt the private boundary %s', (path) => {
    expect(proxy(new NextRequest(`https://q.example${path}`)).headers.get('location')).toBe('https://q.example/login');
  });

  it.each(['/api/auth/session', '/api/share/id', '/api/dashboard-share/id', '/api/dashboards/id', '/api/dashboards/id/widgets'])('preserves the public boundary %s', (path) => {
    expect(proxy(new NextRequest(`https://q.example${path}`)).headers.get('location')).toBeNull();
  });
  it('lets a signed-out visitor open the setup link', () => {
    expect(proxy(new NextRequest('https://q.example/setup?token=abc')).headers.get('location')).toBeNull();
  });

  it.each(['/api/slack/webhook', '/api/slack/webhook/00000000-0000-0000-0000-000000000001'])(
    "lets Slack's sessionless POST reach %s (the handler checks its signature)",
    (path) => {
      const res = proxy(new NextRequest(`https://q.example${path}`, { method: 'POST', body: '{"type":"url_verification"}' }));
      expect(res.headers.get('location')).toBeNull();
      expect(res.status).toBe(200);
    },
  );

  it.each(['/api/slack/status', '/api/slack/channels', '/api/slack/webhook/x/y', '/api/slack/webhooks'])(
    'still sends a signed-out request for %s to the login page',
    (path) => {
      expect(proxy(new NextRequest(`https://q.example${path}`)).headers.get('location')).toBe('https://q.example/login');
    },
  );

  it.each([
    // A trailing slash names no org.
    '/api/slack/webhook/',
    // Dot segments resolve before the proxy sees the path: this is /api/slack/status.
    '/api/slack/webhook/../status',
    '/api/slack/webhook/%2E%2E/status',
  ])('sends a signed-out request for %s to the login page', (path) => {
    // NextURL keeps a trailing slash on the redirect: /login/.
    expect(proxy(new NextRequest(`https://q.example${path}`, { method: 'POST' })).headers.get('location')).toMatch(/^https:\/\/q\.example\/login\/?$/);
  });

  it('lets an encoded slash through only as one segment, the per-org route that 404s a non-UUID', () => {
    const request = new NextRequest('https://q.example/api/slack/webhook/a%2Fb', { method: 'POST' });
    expect(request.nextUrl.pathname).toBe('/api/slack/webhook/a%2Fb');
    expect(proxy(request).headers.get('location')).toBeNull();
  });

  it("lets a signed-out reader reach a public paper's API only by a real UUID", () => {
    const paper = '/api/papers/11111111-1111-4111-8111-111111111111';
    expect(proxy(new NextRequest(`https://q.example${paper}`)).headers.get('location')).toBeNull();
    expect(proxy(new NextRequest(`https://q.example${paper}/stream`)).headers.get('location')).toBeNull();
    // 36 characters the old [0-9a-f-]{36} let through to the uuid cast.
    for (const id of ['a'.repeat(36), '-'.repeat(36), '1111111111111111111111111111111111-1']) {
      expect(proxy(new NextRequest(`https://q.example/api/papers/${id}`)).headers.get('location')).toBe('https://q.example/login');
    }
  });

  it('still sends a signed-out visitor elsewhere to the login page', () => {
    expect(proxy(new NextRequest('https://q.example/setup/other')).headers.get('location')).toBe('https://q.example/login');
  });

  it('lets signed-out and signed-in visitors open the marketing page, and only that path', () => {
    expect(proxy(new NextRequest('https://q.example/marketing')).headers.get('location')).toBeNull();
    const signedIn = new NextRequest('https://q.example/marketing', { headers: { cookie: 'authjs.session-token=t' } });
    expect(proxy(signedIn).headers.get('location')).toBeNull();
    expect(proxy(new NextRequest('https://q.example/marketing/x')).headers.get('location')).toBe('https://q.example/login');
  });

  it('routes /signup as before single-tenant, and as a sign-in page multi-tenant', () => {
    const signedIn = () => new NextRequest('https://q.example/signup', { headers: { cookie: 'authjs.session-token=t' } });
    expect(proxy(new NextRequest('https://q.example/signup')).headers.get('location')).toBe('https://q.example/login');
    expect(proxy(signedIn()).headers.get('location')).toBeNull();
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      expect(proxy(new NextRequest('https://q.example/signup')).headers.get('location')).toBeNull();
      expect(proxy(signedIn()).headers.get('location')).toBe('https://q.example/');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('proxy cross-site check', () => {
  const appUrl = process.env.APP_URL;
  afterEach(() => {
    if (appUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = appUrl;
  });

  const SESSION = { cookie: '__Secure-authjs.session-token=s' };

  function send(path: string, headers: Record<string, string>, method = 'POST') {
    return proxy(new NextRequest(`https://app.example.com${path}`, { method, headers }));
  }

  async function refused(response: Response) {
    return response.status === 403 && (await response.json()).error === 'Cross-site request refused';
  }

  it('refuses a cross-site POST carrying the session', async () => {
    expect(await refused(send('/api/org/switch', { ...SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))).toBe(true);
  });

  it('refuses cross-site starts and cancels of eval runs, and lets same-origin ones through', async () => {
    const id = '00000000-0000-4000-8000-0000000000e1';
    for (const path of ['/api/admin/evals/runs', `/api/admin/evals/runs/${id}/cancel`]) {
      expect(await refused(send(path, { ...SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))).toBe(true);
      expect(send(path, { ...SESSION, 'sec-fetch-site': 'same-origin' }).status).toBe(200);
    }
  });

  it('refuses a sibling subdomain, which SameSite=Lax lets through', async () => {
    const response = send('/api/tokens', { ...SESSION, origin: 'https://evil.example.com', 'sec-fetch-site': 'same-site' });
    expect(await refused(response)).toBe(true);
  });

  it('refuses Origin: null', async () => {
    expect(await refused(send('/api/tokens', { ...SESSION, origin: 'null' }))).toBe(true);
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('refuses a cross-site %s', async (method) => {
    expect(await refused(send('/api/tokens/t-1', { ...SESSION, origin: 'https://evil.example' }, method))).toBe(true);
  });

  it("refuses cross-site writes to the platform console's API", async () => {
    const id = '00000000-0000-4000-8000-0000000000a1';
    expect(await refused(send(`/api/platform/orgs/${id}/status`, { ...SESSION, origin: 'https://evil.example.com', 'sec-fetch-site': 'same-site' }))).toBe(true);
    expect(await refused(send(`/api/platform/orgs/${id}/limits`, { ...SESSION, origin: 'https://evil.example' }, 'PUT'))).toBe(true);
    expect(send(`/api/platform/orgs/${id}/limits`, { ...SESSION, 'sec-fetch-site': 'same-origin' }, 'PUT').status).toBe(200);
  });

  it('refuses on allowlisted APIs too', async () => {
    expect(await refused(send('/api/dashboards/d-1', { ...SESSION, origin: 'https://evil.example' }, 'PATCH'))).toBe(true);
  });

  it.each<[string, Record<string, string>]>([
    ['same origin by Origin', { origin: 'https://app.example.com', host: 'app.example.com' }],
    ['same origin by Sec-Fetch-Site', { 'sec-fetch-site': 'same-origin' }],
    ['the x-forwarded-host origin', { origin: 'https://pr-183.preview.example.com', host: 'query-new.svc.cluster.local', 'x-forwarded-host': 'pr-183.preview.example.com', 'x-forwarded-proto': 'https' }],
    ['neither Origin nor Sec-Fetch-Site', {}],
  ])('lets through %s', (_name, headers) => {
    expect(send('/api/tokens', { ...SESSION, ...headers }).status).toBe(200);
  });

  it('lets through the APP_URL origin', () => {
    process.env.APP_URL = 'https://data.acme.com';
    expect(send('/api/tokens', { ...SESSION, origin: 'https://data.acme.com', host: 'query-new.svc.cluster.local' }).status).toBe(200);
  });

  it('leaves a cross-site GET alone', () => {
    expect(send('/api/tokens', { ...SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, 'GET').status).toBe(200);
  });

  it('refuses a cross-site request whose session the proxy cannot see', async () => {
    // Next reads the last of a repeated cookie (here empty), Auth.js the first (a valid session).
    const cookie = '__Secure-authjs.session-token=REALJWT; __Secure-authjs.session-token=';
    expect(await refused(send('/api/share', { cookie, origin: 'https://evil.example', 'sec-fetch-site': 'same-site' }))).toBe(true);
    expect(await refused(send('/api/dashboards/d-1/duplicate', { origin: 'https://evil.example' }))).toBe(true);
  });

  it('lets a cookieless non-browser client through', () => {
    expect(send('/api/share', {}).status).toBe(200);
  });

  it.each(['/api/auth/callback/x', '/api/slack/webhook', '/api/slack/webhook/00000000-0000-0000-0000-000000000001'])('leaves %s alone', (path) => {
    expect(send(path, { ...SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }).status).toBe(200);
  });

  // Only Slack's webhook is signed; the rest of /api/slack acts on the session.
  it.each(['/api/slack/channels', '/api/slack/status', '/api/slack/users', '/api/slack/webhook/x/y', '/api/slack/webhooks'])(
    'still checks %s, which is not the Slack webhook',
    async (path) => {
      expect(await refused(send(path, { ...SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))).toBe(true);
    },
  );

  it.each(['/api/slackx', '/api/authx'])('still checks %s, which only shares a prefix with an exempt path', async (path) => {
    expect(await refused(send(path, { ...SESSION, origin: 'https://evil.example' }))).toBe(true);
  });

  it('refuses a same-site request without Origin', async () => {
    expect(await refused(send('/api/tokens', { ...SESSION, 'sec-fetch-site': 'same-site' }))).toBe(true);
  });

  it('refuses a cookieless cross-site browser request too', async () => {
    expect(await refused(send('/api/tokens', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }))).toBe(true);
  });
});

describe('proxy support-request stamp', () => {
  // NextResponse.next({ request: { headers } }) hands the handler its headers through these.
  const stamped = (response: Response) => response.headers.get('x-middleware-request-x-query-support-request');
  const send = (path: string, method: string, headers: Record<string, string> = {}) =>
    proxy(new NextRequest(`https://app.example.com${path}`, { method, headers: { cookie: '__Secure-authjs.session-token=s', ...headers } }));

  it.each([
    ['POST', '/api/dashboards/d-1/duplicate'],
    ['DELETE', '/api/tokens/t-1'],
    ['GET', '/settings'],
    ['POST', '/chat/abc'],
    ['GET', '/marketing'],
  ])('passes %s %s on with its method and path', (method, path) => {
    const origin = { origin: 'https://app.example.com' };
    expect(stamped(send(path, method, origin))).toBe(`${method} ${path}`);
  });

  it("replaces the client's own value, so a mutation can't pass as a read", () => {
    const res = send('/api/sessions', 'POST', { origin: 'https://app.example.com', 'x-query-support-request': 'GET /' });
    expect(stamped(res)).toBe('POST /api/sessions');
  });

  it('leaves the query string out', () => {
    expect(stamped(send('/api/share?token=secret', 'GET'))).toBe('GET /api/share');
  });
});

describe('proxy: MCP OAuth', () => {
  it.each(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server'])(
    'serves %s signed out',
    (path) => {
      expect(proxy(new NextRequest(`https://q.example${path}`)).headers.get('location')).toBeNull();
    },
  );

  it.each(['/api/oauth/token', '/api/oauth/register', '/api/oauth/revoke'])('lets a client on another origin POST to %s', (path) => {
    const res = proxy(new NextRequest(`https://q.example${path}`, { method: 'POST', headers: { origin: 'https://inspector.example', 'sec-fetch-site': 'cross-site' } }));
    expect(res.status).not.toBe(403);
    expect(res.headers.get('location')).toBeNull();
  });

  it('keeps the consent submit behind the session and same-origin checks', () => {
    const crossSite = proxy(new NextRequest('https://q.example/api/oauth/authorize', { method: 'POST', headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } }));
    expect(crossSite.status).toBe(403);
    expect(proxy(new NextRequest('https://q.example/api/oauth/authorize', { method: 'POST' })).headers.get('location')).toBe('https://q.example/login');
    expect(proxy(new NextRequest('https://q.example/.well-known/other')).headers.get('location')).toBe('https://q.example/login');
  });

  it('sends a signed-out visitor of the consent page to /login and back', () => {
    const location = proxy(new NextRequest('https://q.example/oauth/authorize?client_id=a&state=b')).headers.get('location');
    const url = new URL(location!);
    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('returnTo')).toBe('/oauth/authorize?client_id=a&state=b');
  });
});
