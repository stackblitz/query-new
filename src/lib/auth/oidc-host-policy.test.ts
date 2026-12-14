import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Auth, customFetch } from '@auth/core';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import type { AuthProvider } from '@/lib/org-config/schema';
import { buildProviders, configLoginProviders, envLoginProviders } from './providers';

// Requests go to the global fetch stubbed below, after the guard's lookup.
vi.mock('@/lib/net/pinned-fetch', () => import('@/lib/net/__fixtures__/pinned-fetch'));

/**
 * An oidc method from org config sends discovery, the token request
 * and userinfo through the org's host policy. Run by Auth.js itself: a refused
 * issuer never gets a request, the deployment's org may use a private one.
 */

const TENANT = '00000000-0000-0000-0000-0000000000b2';
const ORIGIN = 'http://localhost:3000';
const ISSUER = 'https://idp.acme.dev';
const SPEC: AuthProvider = { type: 'oidc', name: 'Okta', issuer: ISSUER, clientId: 'o-id', clientSecretRef: 'secret:OIDC' };
const DISCOVERY = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  userinfo_endpoint: `${ISSUER}/userinfo`,
  jwks_uri: `${ISSUER}/jwks`,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv('MULTI_TENANT', 'true');
  fetchMock = vi.fn(async () => new Response(JSON.stringify(DISCOVERY), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function providersFor(orgId: string) {
  const { providers } = await configLoginProviders([SPEC], { NODE_ENV: 'production' }, async () => 'o-secret', undefined, hostPolicyForOrg(orgId));
  return buildProviders(providers, ['acme.dev']);
}

/** Starts OIDC sign-in through Auth.js; returns the redirect it answers with. */
async function signIn(orgId: string): Promise<string> {
  const config = { providers: await providersFor(orgId), secret: 'test-secret-test-secret-test-secret', trustHost: true, basePath: '/api/auth', logger: { error: () => {} } };
  const csrf = await Auth(new Request(`${ORIGIN}/api/auth/csrf`), config);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const cookie = csrf.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const res = await Auth(
    new Request(`${ORIGIN}/api/auth/signin/oidc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Auth-Return-Redirect': '1', cookie },
      body: new URLSearchParams({ csrfToken, callbackUrl: '/' }),
    }),
    config,
  );
  return ((await res.json()) as { url: string }).url;
}

describe('oidc issuer host policy', () => {
  it("refuses a tenant's issuer that resolves to a private address: discovery is never requested", async () => {
    const asked = answerDns({ 'idp.acme.dev': '10.0.0.5' });
    expect(await signIn(TENANT)).toContain('error=Configuration');
    expect(asked).toContain('idp.acme.dev');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata address for the deployment org too', async () => {
    answerDns({ 'idp.acme.dev': '169.254.169.254' });
    expect(await signIn(SINGLE_ORG_ID)).toContain('error=Configuration');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets the deployment org's issuer be private, with redirects refused", async () => {
    answerDns({ 'idp.acme.dev': '10.0.0.5' });
    expect(await signIn(SINGLE_ORG_ID)).toMatch(/^https:\/\/idp\.acme\.dev\/authorize\?/);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${ISSUER}/.well-known/openid-configuration`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });

  it('checks every endpoint discovery names, not only the issuer', async () => {
    answerDns({ 'idp.acme.dev': '203.0.113.10', 'token.acme.dev': '127.0.0.1' });
    const [provider] = (await providersFor(SINGLE_ORG_ID)) as unknown as Record<symbol, (url: string, init?: RequestInit) => Promise<Response>>[];
    await expect(provider[customFetch]('https://token.acme.dev/token', { method: 'POST' })).rejects.toThrow(/"token\.acme\.dev" resolves to a loopback/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves the deployment env's issuer (AUTH_OIDC_ISSUER) to plain fetch", () => {
    const providers = buildProviders(envLoginProviders({ AUTH_OIDC_ISSUER: 'http://localhost:8080/realms/dev', AUTH_OIDC_ID: 'id', AUTH_OIDC_SECRET: 's' }), ['acme.dev']);
    const oidc = providers.find((p) => (p as { id?: string }).id === 'oidc') as unknown as Record<symbol, unknown> | undefined;
    expect(oidc).toBeDefined();
    expect(oidc![customFetch]).toBeUndefined();
  });
});
