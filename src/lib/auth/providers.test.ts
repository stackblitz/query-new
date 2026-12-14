import { describe, expect, it, vi } from 'vitest';
import type { CredentialsConfig } from 'next-auth/providers/credentials';
import type { EmailConfig } from 'next-auth/providers/email';
import type { AuthProvider } from '@/lib/org-config/schema';
import { isAllowedEmailDomain, isAscii } from './validation';
import {
  buildProviders,
  configLoginProviders,
  envLoginProviders,
  getEnabledProviders,
  DEV_CREDENTIALS_ID,
  AUTH_TOKEN_VERSION,
  isSignInAllowed,
  nextToken,
  refusesPlatformAdmin,
  SETUP_ID,
  tokenEmail,
  TRUSTED_HEADER_ID,
  type LoginProvider,
} from './providers';

/**
 * Provider gating: which sign-in methods exist for a given environment, and
 * that the trusted-header provider only believes the proxy-set header.
 */

const ids = (env: Record<string, string | undefined>) =>
  getEnabledProviders(envLoginProviders(env)).map((p) => p.id);

const HEADER = 'X-Auth-Request-Email';
const SB = ['example.com'];

function trustedHeaderProvider(): CredentialsConfig {
  const p = buildProviders(envLoginProviders({ NODE_ENV: 'production', AUTH_TRUSTED_HEADER: HEADER }), SB).find(
    (p) => typeof p === 'object' && p.id === TRUSTED_HEADER_ID,
  );
  if (!p) throw new Error('trusted-header provider not registered');
  return p as CredentialsConfig;
}

function req(headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/auth/callback/trusted-header', {
    method: 'POST',
    headers,
  });
}

describe('dev credentials provider', () => {
  it('is absent in a production build without AUTH_DEV_LOGIN', () => {
    expect(ids({ NODE_ENV: 'production' })).not.toContain('credentials');
    expect(ids({ NODE_ENV: 'production', AUTH_DEV_LOGIN: 'false' })).not.toContain('credentials');
  });

  it('is present in development', () => {
    expect(ids({ NODE_ENV: 'development' })).toEqual(['credentials']);
    expect(ids({})).toEqual([]);
  });

  it.each([undefined, '', 'test', 'staging'])('fails closed with NODE_ENV=%s on both provider paths', async (NODE_ENV) => {
    expect(ids({ NODE_ENV })).not.toContain('credentials');
    expect((await configLoginProviders([], { NODE_ENV }, async () => '')).providers).toEqual([]);
    expect((await configLoginProviders([{ type: 'dev' }], { NODE_ENV }, async () => '')).providers).toEqual([]);
    expect(ids({ NODE_ENV, AUTH_DEV_LOGIN: 'true' })).toContain('credentials');
    expect((await configLoginProviders([{ type: 'dev' }], { NODE_ENV, AUTH_DEV_LOGIN: 'true' }, async () => '')).providers).toEqual([{ type: 'dev' }]);
  });

  it('can be re-enabled in production with AUTH_DEV_LOGIN=true', () => {
    expect(ids({ NODE_ENV: 'production', AUTH_DEV_LOGIN: 'true' })).toContain('credentials');
  });

  it('normalises the typed email so id and email match the invite form', async () => {
    const p = buildProviders(envLoginProviders({ NODE_ENV: 'development' }), SB).find(
      (p) => typeof p === 'object' && p.id === DEV_CREDENTIALS_ID,
    ) as CredentialsConfig;
    expect(await p.authorize({ email: ' Test@Example.com ' }, req())).toEqual({
      id: 'test@example.com',
      email: 'test@example.com',
    });
    expect(await p.authorize({ email: 'Test@Example.org' }, req())).toBeNull();
  });

  it('takes any address multi-tenant, sign-up open or closed, leaving the signIn callback to decide', async () => {
    for (const admission of ['anyone', 'accounts'] as const) {
      const p = buildProviders([{ type: 'dev' }], SB, [], admission)[0] as CredentialsConfig;
      expect(await p.authorize({ email: ' New@Gmail.com ' }, req())).toEqual({ id: 'new@gmail.com', email: 'new@gmail.com' });
      expect(await p.authorize({ email: 'not-an-address' }, req())).toBeNull();
      expect(await p.authorize({ email: 'a@b@gmail.com' }, req())).toBeNull();
    }
  });
});

describe('first-run allowed addresses', () => {
  const OWNER = ['boss@gmail.com'];
  const dev = () => buildProviders([{ type: 'dev' }], [], OWNER)[0] as CredentialsConfig;
  const header = () => buildProviders([{ type: 'trusted-header', emailHeader: HEADER }], [], OWNER)[0] as CredentialsConfig;

  it('admits the exact address through dev login and trusted-header, and nobody else', async () => {
    expect(await dev().authorize({ email: 'Boss@Gmail.com' }, req())).toEqual({ id: 'boss@gmail.com', email: 'boss@gmail.com' });
    expect(await dev().authorize({ email: 'other@gmail.com' }, req())).toBeNull();
    expect(await header().authorize({}, req({ [HEADER]: 'boss@gmail.com' }))).toEqual({ id: 'boss@gmail.com', email: 'boss@gmail.com' });
    expect(await header().authorize({}, req({ [HEADER]: 'other@gmail.com' }))).toBeNull();
  });

  it('keeps the session of an allowed address, and ends it once the address is no longer allowed', () => {
    const token = { sub: 'x', email: 'boss@gmail.com', authVersion: AUTH_TOKEN_VERSION };
    expect(nextToken(token, undefined, [], OWNER)).toEqual(token);
    expect(nextToken(token, undefined, [])).toBeNull();
  });

  it('passes the signIn gate for the address only', () => {
    expect(isSignInAllowed({ user: { email: 'boss@gmail.com' } }, [], OWNER)).toBe(true);
    expect(isSignInAllowed({ user: { email: 'boss@gmail.com' }, profile: { email_verified: false } }, [], OWNER)).toBe(false);
    expect(isSignInAllowed({ user: { email: 'other@gmail.com' } }, [], OWNER)).toBe(false);
  });
});

describe('setup provider', () => {
  it('is built for Auth.js but never offered on the login page', () => {
    const built = buildProviders([{ type: 'setup' }], []) as { id: string }[];
    expect(built.map((p) => p.id)).toEqual([SETUP_ID]);
    expect(getEnabledProviders([{ type: 'setup' }, { type: 'dev' }])).toEqual([{ id: DEV_CREDENTIALS_ID, name: 'Email' }]);
  });
});

describe('OAuth providers', () => {
  it('are registered only when their env is complete', () => {
    expect(ids({ NODE_ENV: 'production' })).toEqual([]);
    expect(ids({ NODE_ENV: 'production', AUTH_GOOGLE_ID: 'id' })).toEqual([]);

    expect(
      ids({
        NODE_ENV: 'production',
        AUTH_GOOGLE_ID: 'id',
        AUTH_GOOGLE_SECRET: 'secret',
        AUTH_MICROSOFT_ENTRA_ID_ID: 'id',
        AUTH_MICROSOFT_ENTRA_ID_SECRET: 'secret',
        AUTH_MICROSOFT_ENTRA_ID_ISSUER: 'https://login.microsoftonline.com/tenant-guid/v2.0',
        AUTH_OIDC_ISSUER: 'https://idp.example.com',
        AUTH_OIDC_ID: 'id',
        AUTH_OIDC_SECRET: 'secret',
      }),
    ).toEqual(['google', 'microsoft-entra-id', 'oidc']);
  });

  it('refuses a multi-tenant Entra issuer', () => {
    for (const tenant of ['common', 'organizations', 'consumers', 'Common', 'ORGANIZATIONS', '9188040d-6c67-4c5b-b112-36a304b66dad', '9188040D-6C67-4C5B-B112-36A304B66DAD']) {
      expect(
        ids({
          NODE_ENV: 'production',
          AUTH_MICROSOFT_ENTRA_ID_ID: 'id',
          AUTH_MICROSOFT_ENTRA_ID_SECRET: 'secret',
          AUTH_MICROSOFT_ENTRA_ID_ISSUER: `https://login.microsoftonline.com/${tenant}/v2.0`,
        }),
      ).toEqual([]);
    }
  });

  it('uses AUTH_OIDC_NAME as the button label and never exposes secrets', () => {
    const enabled = getEnabledProviders(envLoginProviders({
      NODE_ENV: 'production',
      AUTH_OIDC_ISSUER: 'https://idp.example.com',
      AUTH_OIDC_ID: 'id',
      AUTH_OIDC_SECRET: 'super-secret',
      AUTH_OIDC_NAME: 'Okta',
    }));
    expect(enabled).toEqual([{ id: 'oidc', name: 'Okta' }]);
    expect(JSON.stringify(enabled)).not.toContain('super-secret');
  });
});

describe('trusted-header provider', () => {
  it('is registered only when AUTH_TRUSTED_HEADER is set', () => {
    expect(ids({ NODE_ENV: 'production' })).not.toContain(TRUSTED_HEADER_ID);
    expect(ids({ NODE_ENV: 'production', AUTH_TRUSTED_HEADER: HEADER })).toEqual([TRUSTED_HEADER_ID]);
  });

  it('returns the email from the header', async () => {
    const user = await trustedHeaderProvider().authorize({}, req({ [HEADER]: 'alice@example.com' }));
    expect(user).toEqual({ id: 'alice@example.com', email: 'alice@example.com' });
  });

  it('normalises the header email (trim + lowercase)', async () => {
    const user = await trustedHeaderProvider().authorize({}, req({ [HEADER]: ' Alice@Example.com ' }));
    expect(user).toEqual({ id: 'alice@example.com', email: 'alice@example.com' });
  });

  it('rejects a missing header', async () => {
    expect(await trustedHeaderProvider().authorize({}, req())).toBeNull();
  });

  it('rejects a foreign-domain header', async () => {
    expect(await trustedHeaderProvider().authorize({}, req({ [HEADER]: 'mallory@example.org' }))).toBeNull();
  });

  it('rejects a header that arrived more than once', async () => {
    const r = req();
    r.headers.append(HEADER, 'mallory@example.org');
    r.headers.append(HEADER, 'alice@example.com');
    expect(await trustedHeaderProvider().authorize({}, r)).toBeNull();
  });

  it('rejects a comma-joined header value', async () => {
    const p = trustedHeaderProvider();
    expect(await p.authorize({}, req({ [HEADER]: 'a@example.com, b@example.com' }))).toBeNull();
    // Only the comma check catches this one: a single "@" and no whitespace.
    expect(await p.authorize({}, req({ [HEADER]: 'mallory,alice@example.com' }))).toBeNull();
  });

  it('ignores an email supplied in the request body', async () => {
    const p = trustedHeaderProvider();
    expect(await p.authorize({ email: 'alice@example.com' }, req())).toBeNull();
    expect(
      await p.authorize({ email: 'alice@example.com' }, req({ [HEADER]: 'bob@example.com' })),
    ).toEqual({ id: 'bob@example.com', email: 'bob@example.com' });
  });
});

describe('tokenEmail', () => {
  it('normalises an OAuth user email at sign-in', () => {
    expect(tokenEmail({}, { email: 'Alice@Example.COM' })).toBe('alice@example.com');
  });

  it('normalises an existing token email on refresh', () => {
    expect(tokenEmail({ email: 'Alice@Example.com' })).toBe('alice@example.com');
  });

  it('returns undefined when there is no email', () => {
    expect(tokenEmail({}, null)).toBeUndefined();
  });

  it('does not fold an IdP address in a compatibility form into the ASCII profile it resembles', () => {
    expect(tokenEmail({}, { email: '\uFF41lice@acme.com' })).toBe('\uFF41lice@acme.com');
  });
});

describe('nextToken', () => {
  it('rejects a legacy token without the version claim', () => {
    expect(nextToken({ email: 'alice@example.com', sub: 'alice@example.com' }, undefined, SB)).toBeNull();
  });

  it('rejects a token from an older version', () => {
    expect(nextToken({ email: 'alice@example.com', authVersion: 1 }, undefined, SB)).toBeNull();
  });

  it('rejects a version 2 token, sid or not: it may be a copy no sign-out names', () => {
    expect(nextToken({ email: 'alice@example.com', authVersion: 2 }, undefined, SB)).toBeNull();
    expect(nextToken({ email: 'alice@example.com', authVersion: 2, sid: 'sid-1' }, undefined, SB)).toBeNull();
  });

  it('stamps the version and lowercases the email at sign-in', () => {
    expect(nextToken({ sub: 'x' }, { email: 'Alice@Example.com' }, SB)).toEqual({
      sub: 'x',
      email: 'alice@example.com',
      authVersion: AUTH_TOKEN_VERSION,
    });
  });

  it('keeps a current token on refresh', () => {
    const token = { sub: 'x', email: 'alice@example.com', authVersion: AUTH_TOKEN_VERSION };
    expect(nextToken(token, undefined, SB)).toEqual(token);
    expect(nextToken(token, null, SB)).toEqual(token);
  });

  it('rejects a current token whose email is off the allowed domain', () => {
    expect(nextToken({ email: 'mallory@example.org', authVersion: AUTH_TOKEN_VERSION }, undefined, SB)).toBeNull();
    expect(nextToken({ authVersion: AUTH_TOKEN_VERSION }, undefined, SB)).toBeNull();
  });

  it('keeps a session whose allowed-domain email is not ASCII on refresh', () => {
    const token = { sub: 'x', email: 'jos\u00E9@example.com', authVersion: AUTH_TOKEN_VERSION };
    expect(nextToken(token, undefined, SB)).toEqual(token);
  });

  it('checks the domains it is given, so a config change ends off-domain sessions', () => {
    const token = { sub: 'x', email: 'alice@example.com', authVersion: AUTH_TOKEN_VERSION };
    expect(nextToken(token, undefined, ['acme.com'])).toBeNull();
    expect(nextToken({ ...token, email: 'bob@acme.com' }, undefined, ['acme.com'])).toEqual({ ...token, email: 'bob@acme.com' });
  });

  it('keeps any account multi-tenant, still checking the version and an email', () => {
    const token = { sub: 'x', email: 'new@gmail.com', authVersion: AUTH_TOKEN_VERSION };
    expect(nextToken(token, undefined, SB, [], true)).toEqual(token);
    expect(nextToken({ ...token, authVersion: 1 }, undefined, SB, [], true)).toBeNull();
    expect(nextToken({ sub: 'x', authVersion: AUTH_TOKEN_VERSION }, undefined, SB, [], true)).toBeNull();
  });
});

describe('isSignInAllowed', () => {
  it('requires an allowed-domain email', () => {
    expect(isSignInAllowed({ user: { email: 'alice@example.com' } }, SB)).toBe(true);
    expect(isSignInAllowed({ user: { email: 'mallory@example.org' } }, SB)).toBe(false);
    expect(isSignInAllowed({ user: { email: null } }, SB)).toBe(false);
    expect(isSignInAllowed({ user: { email: 'bob@acme.com' } }, ['acme.com'])).toBe(true);
    expect(isSignInAllowed({ user: { email: 'alice@example.com' } }, ['acme.com'])).toBe(false);
  });

  it('requires a verified email when the profile reports it', () => {
    const user = { email: 'alice@example.com' };
    expect(isSignInAllowed({ user, profile: { email_verified: true } }, SB)).toBe(true);
    expect(isSignInAllowed({ user, profile: { email_verified: 'true' } }, SB)).toBe(true);
    expect(isSignInAllowed({ user, profile: { email_verified: false } }, SB)).toBe(false);
    expect(isSignInAllowed({ user, profile: { email_verified: null } }, SB)).toBe(false);
    expect(isSignInAllowed({ user, profile: {} }, SB)).toBe(true);
  });

  it('refuses a "+tag" address with every method, as the email link does', () => {
    for (const provider of ['google', 'microsoft-entra-id', 'oidc', 'credentials', TRUSTED_HEADER_ID, 'email-link', SETUP_ID]) {
      const profile = { email_verified: true, xms_edov: true };
      expect(isSignInAllowed({ user: { email: 'bob+again@example.com' }, profile, provider }, SB)).toBe(false);
      expect(isSignInAllowed({ user: { email: 'Bob+Again@Gmail.com' }, profile, provider }, [], ['bob+again@gmail.com'])).toBe(false);
      expect(isSignInAllowed({ user: { email: 'bob@example.com' }, profile, provider }, SB)).toBe(true);
    }
  });

  it('needs Microsoft to prove the email as sign-up does, since a tenant admin sets any email', () => {
    const user = { email: 'alice@example.com' };
    const provider = 'microsoft-entra-id';
    expect(isSignInAllowed({ user, profile: {}, provider }, SB)).toBe(false);
    expect(isSignInAllowed({ user, profile: null, provider }, SB)).toBe(false);
    expect(isSignInAllowed({ user, profile: { xms_edov: false }, provider }, SB)).toBe(false);
    expect(isSignInAllowed({ user, profile: { email_verified: false, xms_edov: false }, provider }, SB)).toBe(false);
    expect(isSignInAllowed({ user, profile: { xms_edov: true }, provider }, SB)).toBe(true);
    expect(isSignInAllowed({ user, profile: { xms_edov: 'true' }, provider }, SB)).toBe(true);
    expect(isSignInAllowed({ user, profile: { email_verified: true }, provider }, SB)).toBe(true);
    // The other OAuth methods still only refuse a claim that is there and false.
    expect(isSignInAllowed({ user, profile: {}, provider: 'oidc' }, SB)).toBe(true);
  });
});

describe('refusesPlatformAdmin', () => {
  const ADMINS = new Set(['ops@deploy.com']);
  const envOidc: LoginProvider = { type: 'oidc', name: 'SSO', issuer: 'https://sso.deploy.com', clientId: 'c', clientSecret: 's' };
  const orgOidc: LoginProvider = { ...envOidc, issuer: 'https://idp.attacker.example', orgVouched: true };

  it('refuses a platform admin through a method org config vouches for, in any case', () => {
    expect(refusesPlatformAdmin([orgOidc], 'oidc', 'ops@deploy.com', ADMINS)).toBe(true);
    expect(refusesPlatformAdmin([orgOidc], 'oidc', ' Ops@Deploy.com', ADMINS)).toBe(true);
    expect(refusesPlatformAdmin([{ type: 'email-link', origin: 'https://app.deploy.com', orgVouched: true }], 'email-link', 'ops@deploy.com', ADMINS)).toBe(true);
    expect(
      refusesPlatformAdmin(
        [{ type: 'microsoft-entra-id', clientId: 'c', clientSecret: 's', issuer: 'https://login.microsoftonline.com/t/v2.0', orgVouched: true }],
        'microsoft-entra-id',
        'ops@deploy.com',
        ADMINS,
      ),
    ).toBe(true);
  });

  it('refuses a platform admin through a method that is not in the list', () => {
    expect(refusesPlatformAdmin([envOidc], 'google', 'ops@deploy.com', ADMINS)).toBe(true);
    expect(refusesPlatformAdmin([envOidc], undefined, 'ops@deploy.com', ADMINS)).toBe(true);
  });

  it('lets a platform admin in through a method the deployment vouches for', () => {
    expect(refusesPlatformAdmin([envOidc, orgOidc], 'oidc', 'ops@deploy.com', ADMINS)).toBe(false);
    expect(refusesPlatformAdmin([{ type: 'google', clientId: 'c', clientSecret: 's' }], 'google', 'ops@deploy.com', ADMINS)).toBe(false);
    expect(refusesPlatformAdmin([{ type: 'dev' }], DEV_CREDENTIALS_ID, 'ops@deploy.com', ADMINS)).toBe(false);
    expect(refusesPlatformAdmin([{ type: 'trusted-header', emailHeader: HEADER }], TRUSTED_HEADER_ID, 'ops@deploy.com', ADMINS)).toBe(false);
  });

  it('leaves everyone else to the other checks', () => {
    expect(refusesPlatformAdmin([orgOidc], 'oidc', 'bob@deploy.com', ADMINS)).toBe(false);
    expect(refusesPlatformAdmin([orgOidc], 'oidc', null, ADMINS)).toBe(false);
    expect(refusesPlatformAdmin([orgOidc], 'oidc', 'ops@deploy.com', new Set())).toBe(false);
  });
});

describe('configLoginProviders', () => {
  const PROD = { NODE_ENV: 'production', AUTH_OIDC_ISSUER: 'https://acme.okta.com' };
  const secrets: Record<string, string> = {
    'secret:GOOGLE_SECRET': 'g-secret-value',
    'secret:ENTRA_SECRET': 'e-secret-value',
    'env:AUTH_OIDC_SECRET': 'o-secret-value',
  };
  const resolve = async (ref: string) => {
    if (ref in secrets) return secrets[ref];
    const err = new Error(`Secret reference "${ref}": no org secret named "x"`);
    err.name = 'OrgSecretError';
    throw err;
  };
  const google: AuthProvider = { type: 'google', clientId: 'g-id', clientSecretRef: 'secret:GOOGLE_SECRET' };
  const entra: AuthProvider = { type: 'microsoft-entra-id', clientId: 'e-id', clientSecretRef: 'secret:ENTRA_SECRET', tenantId: 'tenant-guid' };
  const oidc: AuthProvider = { type: 'oidc', name: 'Okta', issuer: 'https://acme.okta.com', clientId: 'o-id', clientSecretRef: 'env:AUTH_OIDC_SECRET' };

  it('builds OAuth providers with their secret refs resolved', async () => {
    const { providers, warnings } = await configLoginProviders([google, entra, oidc], PROD, resolve);
    expect(warnings).toEqual([]);
    expect(providers).toEqual([
      { type: 'google', clientId: 'g-id', clientSecret: 'g-secret-value' },
      {
        type: 'microsoft-entra-id',
        clientId: 'e-id',
        clientSecret: 'e-secret-value',
        issuer: 'https://login.microsoftonline.com/tenant-guid/v2.0',
        // Not the deployment's AUTH_MICROSOFT_ENTRA_ID_ISSUER (unset here).
        orgVouched: true,
      },
      // No policy passed: the tenant one (fail closed).
      { type: 'oidc', name: 'Okta', issuer: 'https://acme.okta.com', clientId: 'o-id', clientSecret: 'o-secret-value', hostPolicy: { allowPrivate: false } },
    ]);
    expect(getEnabledProviders(providers)).toEqual([
      { id: 'google', name: 'Google' },
      { id: 'microsoft-entra-id', name: 'Microsoft' },
      { id: 'oidc', name: 'Okta' },
    ]);
    const built = buildProviders(providers, ['acme.com']) as unknown as { id: string; options?: { clientSecret?: string }; clientSecret?: string }[];
    expect(built.map((p) => p.options?.clientSecret ?? p.clientSecret)).toEqual(['g-secret-value', 'e-secret-value', 'o-secret-value']);
  });

  it("marks an oidc or Entra method orgVouched unless its issuer is the deployment's, and never Google", async () => {
    const env = { ...PROD, AUTH_MICROSOFT_ENTRA_ID_ISSUER: 'https://login.microsoftonline.com/tenant-guid/v2.0/' };
    const other: AuthProvider = { ...oidc, issuer: 'https://idp.attacker.example', clientSecretRef: 'secret:IDP' };
    const { providers } = await configLoginProviders([google, entra, oidc, other], env, async () => 'secret-value');
    expect(providers.map((p) => [p.type, 'orgVouched' in p && p.orgVouched === true])).toEqual([
      ['google', false],
      ['microsoft-entra-id', false],
      ['oidc', false],
      ['oidc', true],
    ]);
    const { providers: otherTenant } = await configLoginProviders([{ ...entra, tenantId: 'attacker-tenant' }], env, async () => 'secret-value');
    expect(otherTenant).toEqual([expect.objectContaining({ type: 'microsoft-entra-id', orgVouched: true })]);
  });

  it('labels an unnamed OIDC provider "SSO"', async () => {
    const { providers } = await configLoginProviders([{ ...oidc, name: undefined }], PROD, resolve);
    expect(getEnabledProviders(providers)).toEqual([{ id: 'oidc', name: 'SSO' }]);
  });

  it('leaves out a provider whose secret does not resolve, naming the ref only', async () => {
    const { providers, warnings } = await configLoginProviders(
      [{ ...google, clientSecretRef: 'secret:MISSING' }, oidc],
      PROD,
      resolve,
    );
    expect(providers.map((p) => p.type)).toEqual(['oidc']);
    expect(warnings).toEqual(['google sign-in disabled: Secret reference "secret:MISSING": no org secret named "x"']);
  });

  it('does not echo unexpected resolver errors', async () => {
    const { warnings } = await configLoginProviders([google], PROD, async () => {
      throw new Error('connect ECONNREFUSED postgres://user:pw@db');
    });
    expect(warnings).toEqual(['google sign-in disabled: could not resolve "secret:GOOGLE_SECRET"']);
  });

  it('never puts a secret value in what the login page sees', async () => {
    const { providers, warnings } = await configLoginProviders([google, entra, oidc], PROD, resolve);
    const visible = JSON.stringify([getEnabledProviders(providers), warnings]);
    for (const value of Object.values(secrets)) expect(visible).not.toContain(value);
  });

  it("sends the deployment's OIDC secret to the deployment's issuer, trailing slash aside", async () => {
    const { providers } = await configLoginProviders([{ ...oidc, issuer: 'https://acme.okta.com/' }], PROD, resolve);
    expect(providers.map((p) => p.type)).toEqual(['oidc']);
  });

  it("leaves out an OIDC method sending the deployment's secret to another issuer, saying why", async () => {
    const { providers, warnings } = await configLoginProviders([{ ...oidc, issuer: 'https://idp.attacker.example' }], PROD, resolve);
    expect(providers).toEqual([]);
    expect(warnings).toEqual([
      "oidc sign-in disabled: env:AUTH_OIDC_SECRET is sent only to the deployment's AUTH_OIDC_ISSUER; store a secret:NAME for this issuer",
    ]);
  });

  it("does not read the deployment's OIDC secret for another issuer", async () => {
    const resolveSpy = vi.fn(resolve);
    await configLoginProviders([{ ...oidc, issuer: 'https://idp.attacker.example' }], PROD, resolveSpy);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it("refuses the deployment's OIDC secret when the deployment sets no AUTH_OIDC_ISSUER", async () => {
    const { providers } = await configLoginProviders([oidc], { NODE_ENV: 'production' }, resolve);
    expect(providers).toEqual([]);
  });

  it('refuses a multi-tenant Entra tenant', async () => {
    for (const tenantId of ['common', 'organizations', 'consumers', 'Consumers', '9188040D-6c67-4c5b-b112-36a304b66dad']) {
      const { providers, warnings } = await configLoginProviders([{ ...entra, tenantId }], PROD, resolve);
      expect(providers).toEqual([]);
      expect(warnings[0]).toMatch(/multi-tenant/);
    }
  });

  describe('trusted-header', () => {
    const spec: AuthProvider = { type: 'trusted-header', emailHeader: HEADER };

    it('is registered when the deployment names the same header', async () => {
      const { providers } = await configLoginProviders([spec], { ...PROD, AUTH_TRUSTED_HEADER: 'x-auth-request-email' }, resolve);
      expect(providers).toEqual([{ type: 'trusted-header', emailHeader: HEADER }]);
    });

    it('is refused without AUTH_TRUSTED_HEADER, or with a different header', async () => {
      for (const env of [PROD, { ...PROD, AUTH_TRUSTED_HEADER: 'X-Forwarded-Email' }]) {
        const { providers, warnings } = await configLoginProviders([spec], env, resolve);
        expect(providers).toEqual([]);
        expect(warnings[0]).toMatch(/AUTH_TRUSTED_HEADER=X-Auth-Request-Email/);
      }
    });

    it('admits only the configured domains', async () => {
      const { providers } = await configLoginProviders([spec], { ...PROD, AUTH_TRUSTED_HEADER: HEADER }, resolve);
      const p = buildProviders(providers, ['acme.com'])[0] as CredentialsConfig;
      expect(await p.authorize({}, req({ [HEADER]: 'Bob@Acme.com' }))).toEqual({ id: 'bob@acme.com', email: 'bob@acme.com' });
      expect(await p.authorize({}, req({ [HEADER]: 'alice@example.com' }))).toBeNull();
    });
  });

  describe('dev', () => {
    it('is refused in production without AUTH_DEV_LOGIN=true', async () => {
      expect((await configLoginProviders([{ type: 'dev' }], PROD, resolve)).providers).toEqual([]);
      expect((await configLoginProviders([{ type: 'dev' }], { ...PROD, AUTH_DEV_LOGIN: 'true' }, resolve)).providers).toEqual([{ type: 'dev' }]);
    });

    it('is not added in production when the config does not list it', async () => {
      expect((await configLoginProviders([google], { ...PROD, AUTH_DEV_LOGIN: 'true' }, resolve)).providers.map((p) => p.type)).toEqual(['google']);
    });

    it('is always offered in explicit development, once', async () => {
      expect((await configLoginProviders([google], { NODE_ENV: 'development' }, resolve)).providers.map((p) => p.type)).toEqual(['google', 'dev']);
      expect((await configLoginProviders([{ type: 'dev' }, google], { NODE_ENV: 'development' }, resolve)).providers.map((p) => p.type)).toEqual(['dev', 'google']);
    });

    it('admits only the configured domains', async () => {
      const { providers } = await configLoginProviders([{ type: 'dev' }], { NODE_ENV: 'development' }, resolve);
      const p = buildProviders(providers, ['acme.com'])[0] as CredentialsConfig;
      expect(await p.authorize({ email: 'bob@acme.com' }, req())).toEqual({ id: 'bob@acme.com', email: 'bob@acme.com' });
      expect(await p.authorize({ email: 'alice@example.com' }, req())).toBeNull();
    });
  });

  describe('email-link', () => {
    const emailConfigured = async () => true;
    const FIXED = { ...PROD, AUTH_URL: 'https://insights.acme.com' };

    const emailLink = () => buildProviders([{ type: 'email-link', origin: 'https://insights.acme.com' }], ['acme.com'])[0] as EmailConfig;

    it('is offered while an email sender is configured and AUTH_URL fixes its origin', async () => {
      const { providers, warnings } = await configLoginProviders([{ type: 'email-link' }], FIXED, resolve, emailConfigured);
      expect(providers).toEqual([{ type: 'email-link', origin: 'https://insights.acme.com', orgVouched: true }]);
      expect(warnings).toEqual([]);
      expect(getEnabledProviders(providers)).toEqual([{ id: 'email-link', name: 'Email' }]);
    });

    it('is left out, with a warning, without one (and by default)', async () => {
      const expected = {
        providers: [],
        warnings: ['email-link sign-in disabled: email is not configured (an email section in the org config, or EMAIL_PROVIDER and EMAIL_FROM)'],
      };
      expect(await configLoginProviders([{ type: 'email-link' }], FIXED, resolve, async () => false)).toEqual(expected);
      expect(await configLoginProviders([{ type: 'email-link' }], FIXED, resolve)).toEqual(expected);
    });

    // AUTH_URL '' with NEXTAUTH_URL set stays unpinned: next-auth reads `AUTH_URL ?? NEXTAUTH_URL`.
    it.each([{}, { AUTH_URL: '' }, { AUTH_URL: '', NEXTAUTH_URL: 'https://old.acme.com' }, { AUTH_URL: 'not a url' }, { AUTH_URL: 'ftp://acme.com' }])(
      'is left out, with a warning naming AUTH_URL, with a sender but no usable AUTH_URL (%j)',
      async (env) => {
        expect(await configLoginProviders([{ type: 'email-link' }], { ...PROD, ...env }, resolve, emailConfigured)).toEqual({
          providers: [],
          warnings: [
            "email-link sign-in disabled: the deployment must set AUTH_URL to the app's public URL, so sign-in links never take their host from the request",
          ],
        });
      },
    );

    it('takes its origin from NEXTAUTH_URL when AUTH_URL is unset, as next-auth does', async () => {
      const { providers } = await configLoginProviders([{ type: 'email-link' }], { ...PROD, NEXTAUTH_URL: 'https://old.acme.com/app' }, resolve, emailConfigured);
      expect(providers).toEqual([{ type: 'email-link', origin: 'https://old.acme.com', orgVouched: true }]);
    });

    // Auth.js builds links from a NextRequest, and NextURL serves a loopback IP as localhost.
    it.each([
      ['http://127.0.0.1:3000', 'http://localhost:3000'],
      ['http://[::1]:3000', 'http://localhost:3000'],
      ['https://127.0.0.2', 'https://localhost'],
    ])('takes a loopback AUTH_URL (%s) as the localhost origin links start at', async (authUrl, origin) => {
      const { providers } = await configLoginProviders([{ type: 'email-link' }], { ...PROD, AUTH_URL: authUrl }, resolve, emailConfigured);
      expect(providers).toEqual([{ type: 'email-link', origin, orgVouched: true }]);
    });

    it('asks about email only when the config lists email-link', async () => {
      let asked = 0;
      await configLoginProviders([google], PROD, resolve, async () => (asked++, true));
      expect(asked).toBe(0);
    });

    it('is never offered by the env fallback', () => {
      expect(ids({ NODE_ENV: 'production', EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'a@acme.com', AUTH_RESEND_KEY: 'k' })).toEqual([]);
    });

    it('builds an Auth.js email provider with short-lived links and whole-address normalisation', () => {
      const p = emailLink();
      expect(p).toMatchObject({ id: 'email-link', type: 'email', maxAge: 15 * 60 });
      expect(p.normalizeIdentifier!(' Bob@Acme.COM ')).toBe('bob@acme.com');
      // Auth.js's default would cut this to "mallory@evil.com".
      expect(p.normalizeIdentifier!('mallory@evil.com@acme.com')).toBe('mallory@evil.com@acme.com');
      expect(() => p.normalizeIdentifier!('')).toThrow('Missing email');
    });

    // GHSA-7rqj-j65f-68wh: a mailer that applies NFKC reads these forms as ASCII.
    it.each([
      ['a U+FF20 fullwidth "@"', 'attacker\uFF20evil.com@acme.com', 'attacker@evil.com@acme.com'],
      ['a U+FE6B small "@"', 'attacker\uFE6Bevil.com@acme.com', 'attacker@evil.com@acme.com'],
      ['a U+FF0E fullwidth "." in the domain', 'bob@acme\uFF0Ecom', 'bob@acme.com'],
    ])('maps %s to its ASCII form', (_label, email, ascii) => {
      expect(emailLink().normalizeIdentifier!(email)).toBe(ascii);
    });

    it('replaces an address that is not ASCII after NFKC with an ASCII one that no domain allows', () => {
      const normalized = emailLink().normalizeIdentifier!('b\u043Eb@acme.com');
      expect(isAscii(normalized)).toBe(true);
      expect(isAllowedEmailDomain(normalized, ['acme.com', normalized.split('@')[1]])).toBe(false);
    });

    it.each([
      ['NUL', 'b\u0000ob@acme.com'],
      ['DEL', 'b\u007Fob@acme.com'],
    ])('replaces an address with a %s control character with one that no domain allows', (_label, email) => {
      const normalized = emailLink().normalizeIdentifier!(email);
      expect(isAllowedEmailDomain(normalized, ['acme.com', normalized.split('@')[1]])).toBe(false);
    });
  });
});
