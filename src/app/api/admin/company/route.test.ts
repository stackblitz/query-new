import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * Company & sign-in routes over a mocked store. The YAML edit, strict
 * validation and lockout guard run for real.
 */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
// The admin's role in the org: owner unless a test says otherwise. Sign-in changes are an owner's.
const access = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email.startsWith('admin@'),
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
let orgId = SINGLE_ORG_ID;
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
  seedOrgConfigIfEmpty: vi.fn(),
}));
const secrets: Record<string, string> = { 'secret:GOOGLE': 'google-client-secret' };
vi.mock('@/lib/org-config/secrets', () => ({
  resolveSecretRef: async (ref: string) => {
    if (ref in secrets) return secrets[ref];
    throw Object.assign(new Error(`Org secret "${ref}" is not set`), { name: 'OrgSecretMissingError' });
  },
}));

const { GET, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');
const { SIGN_IN_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

const PACK_ORG_YAML = readFileSync(join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
const ACME_ORG_YAML = '# Acme\norg:\n  id: acme\n  displayName: Acme\n  allowedEmailDomains: [acme.com] # who signs in\nbranding:\n  productName: Acme Q\n';
const GOOGLE = { type: 'google', clientId: 'google-id', clientSecretRef: 'secret:GOOGLE' };

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function row(orgYaml: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'id',
    version: 4,
    orgYaml,
    semanticYaml: '',
    knowledgeMd: 'notes',
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@acme.com',
    note: null,
    ...overrides,
  };
}

function put(body: unknown): Request {
  return new Request('http://localhost/api/admin/company', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });
}

const form = (overrides: Record<string, unknown> = {}) => ({ displayName: 'Acme', allowedEmailDomains: ['acme.com'], providers: [GOOGLE], ...overrides });

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(ACME_ORG_YAML));
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, _input, expected) => ({
    id: 'new',
    version: expected + 1,
    createdAt: new Date(),
    createdBy: 'admin@acme.com',
    note: null,
  }));
  vi.mocked(store.seedOrgConfigIfEmpty).mockReset().mockResolvedValue({ id: 'v1', version: 1, createdAt: new Date(), createdBy: 'admin@acme.com', note: null });
  signIn('admin@acme.com');
  orgId = SINGLE_ORG_ID;
  access.role = 'owner';
  vi.stubEnv('ORG_CONFIG_PACK', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('company & sign-in routes', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => PUT(put({ expectedVersion: 4, signIn: form() }))],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('member@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET returns the stored sign-in fields and the version', async () => {
    const res = await GET();
    expect(await res.json()).toEqual({
      version: 4,
      packOwned: false,
      signIn: { displayName: 'Acme', allowedEmailDomains: ['acme.com'], providers: [] },
      error: null,
      leftOut: [],
      deploymentSignIn: true,
      email: 'admin@acme.com',
    });
  });

  it("GET says the deployment's sign-in methods don't apply to another org", async () => {
    orgId = 'org-b';
    expect((await (await GET()).json()).deploymentSignIn).toBe(false);
  });

  it("GET flags a pack-seeded version as pack-owned", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_ORG_YAML, { createdBy: PACK_ACTOR }));
    signIn('admin@example.com');
    const body = await (await GET()).json();
    expect(body.packOwned).toBe(true);
    expect(body.signIn).toEqual({
      displayName: 'Example Co',
      allowedEmailDomains: ['example.com'],
      providers: [{ type: 'trusted-header', emailHeader: 'X-Auth-Request-Email' }],
    });
  });

  it("GET with nothing stored starts the form from the admin's own domain", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toEqual({
      version: null,
      packOwned: false,
      signIn: { allowedEmailDomains: ['acme.com'], providers: [] },
      error: null,
      leftOut: [],
      deploymentSignIn: true,
      email: 'admin@acme.com',
    });
  });

  it('GET with nothing stored leaves the domains empty for an admin on a consumer email domain', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    signIn('admin@gmail.com');
    expect((await (await GET()).json()).signIn).toEqual({ allowedEmailDomains: [], providers: [] });
  });

  it('GET lists a stored sign-in method the read leaves out, by path and issuer and never by ref', async () => {
    const okta = { type: 'oidc', issuer: 'https://acme.okta.com', clientId: 'okta-id', clientSecretRef: 'env:OKTA_CLIENT_SECRET' };
    const orgYaml = `${ACME_ORG_YAML}auth:
  providers:
    - ${JSON.stringify(GOOGLE)}
    - ${JSON.stringify(okta)}
`;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(orgYaml));
    const body = await (await GET()).json();
    expect(body.signIn.providers).toEqual([GOOGLE]);
    expect(body.leftOut).toEqual([expect.stringMatching(/^auth\.providers\[1\] left out \(oidc, issuer https:\/\/acme\.okta\.com\): /)]);
    expect(JSON.stringify(body.leftOut)).not.toContain('OKTA_CLIENT_SECRET');
  });

  it('PUT refuses a consumer email domain unless the request confirms it', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    signIn('admin@gmail.com');
    const res = await PUT(put({ expectedVersion: null, signIn: form({ allowedEmailDomains: ['Gmail.com'] }) }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ consumerDomains: ['gmail.com'] });
    expect(body.error).toMatch(/anyone with an address on gmail\.com could sign in/);
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('PUT saves a consumer email domain the request confirms', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    signIn('admin@gmail.com');
    const res = await PUT(put({ expectedVersion: null, allowConsumerDomain: true, signIn: form({ allowedEmailDomains: ['gmail.com'] }) }));
    expect(res.status).toBe(200);
    expect(vi.mocked(store.seedOrgConfigIfEmpty).mock.calls[0][1].orgYaml).toContain('- gmail.com');
  });

  it("PUT still refuses a confirmed consumer domain that drops the admin's own", async () => {
    const res = await PUT(put({ expectedVersion: 4, allowConsumerDomain: true, signIn: form({ allowedEmailDomains: ['gmail.com'] }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/admin@acme.com\) is not on the allowed domains/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET reports an invalid sign-in section, and still answers when another section is invalid', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('org:\n  allowedEmailDomains: ["@acme.com"]\n'));
    const bad = await (await GET()).json();
    expect(bad.signIn).toBeNull();
    expect(bad.error).toContain('allowedEmailDomains');

    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}llm:\n  provider: nope\n`));
    expect((await (await GET()).json()).signIn).toMatchObject({ displayName: 'Acme' });
  });

  it('PUT saves only the sign-in fields, keeping comments and the other files', async () => {
    const res = await PUT(put({ expectedVersion: 4, signIn: form({ displayName: 'Acme Corp' }) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5 });
    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(expected).toBe(4);
    expect(input).toMatchObject({ semanticYaml: '', knowledgeMd: 'notes', actor: 'admin@acme.com', note: 'company & sign-in settings' });
    expect(input.orgYaml).toContain('# Acme\n');
    expect(input.orgYaml).toContain('allowedEmailDomains: [acme.com] # who signs in');
    const saved = parseOrgConfigFiles({ orgYaml: input.orgYaml! }).org;
    expect(saved.org.displayName).toBe('Acme Corp');
    expect(saved.auth.providers).toEqual([GOOGLE]);
    expect(saved.branding.productName).toBe('Acme Q');
  });

  it("PUT refuses an admin who is not an owner a change to the domains or sign-in methods with a 403, saving nothing", async () => {
    access.role = 'admin';
    for (const settings of [
      // Another tenant's domain would make its people this org's, for this org's admins to disable.
      form({ allowedEmailDomains: ['acme.com', 'other-tenant.com'], providers: [] }),
      form({ providers: [{ type: 'oidc', issuer: 'https://idp.attacker.example', clientId: 'c', clientSecretRef: 'secret:IDP' }] }),
    ]) {
      const res = await PUT(put({ expectedVersion: 4, signIn: settings }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SIGN_IN_OWNER_ONLY });
    }
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await PUT(put({ expectedVersion: null, signIn: form() }))).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('PUT lets an admin who is not an owner rename the company, the domains and methods as stored', async () => {
    access.role = 'admin';
    const res = await PUT(put({ expectedVersion: 4, signIn: form({ displayName: 'Acme Corp', providers: [] }) }));
    expect(res.status).toBe(200);
    expect(parseOrgConfigFiles({ orgYaml: vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].orgYaml! }).org.org.displayName).toBe('Acme Corp');
  });

  it('PUT returns 409 when the form is stale, before or under the save lock', async () => {
    expect((await PUT(put({ expectedVersion: 3, signIn: form() }))).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    const res = await PUT(put({ expectedVersion: 4, signIn: form() }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/saved by someone else/);
  });

  it('PUT with nothing stored saves the first version, holding only the sign-in fields', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const res = await PUT(put({ expectedVersion: null, signIn: form() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 1 });
    const [orgId, input] = vi.mocked(store.seedOrgConfigIfEmpty).mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(input).toEqual({
      orgYaml: 'org:\n  displayName: Acme\n  allowedEmailDomains:\n    - acme.com\nauth:\n  providers:\n    - type: google\n      clientId: google-id\n      clientSecretRef: secret:GOOGLE\n',
      semanticYaml: '',
      knowledgeMd: '',
      actor: 'admin@acme.com',
      note: 'company & sign-in settings',
    });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT with nothing stored refuses while ORG_CONFIG_PACK declares the config, so the pack can still seed', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', 'acme');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const res = await PUT(put({ expectedVersion: null, signIn: form() }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/ORG_CONFIG_PACK=acme .* not been seeded/);
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('PUT with nothing stored is stale once anyone saved first, before or under the save lock', async () => {
    expect((await PUT(put({ expectedVersion: null, signIn: form() }))).status).toBe(409);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await PUT(put({ expectedVersion: 4, signIn: form() }))).status).toBe(409);
    vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue(null);
    expect((await PUT(put({ expectedVersion: null, signIn: form() }))).status).toBe(409);
  });

  it("PUT with nothing stored still refuses a first version that would lock the admin out", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const res = await PUT(put({ expectedVersion: null, signIn: form({ allowedEmailDomains: ['acme.io'] }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('not on the allowed domains');
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('PUT refuses a version saved under another schema', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(ACME_ORG_YAML, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    expect((await PUT(put({ expectedVersion: 4, signIn: form() }))).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("PUT refuses a save that drops the admin's own domain", async () => {
    const res = await PUT(put({ expectedVersion: 4, signIn: form({ allowedEmailDomains: ['acme.io'] }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/admin@acme.com\) is not on the allowed domains/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT refuses a save that leaves no usable sign-in method in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const res = await PUT(put({ expectedVersion: 4, signIn: form({ providers: [{ ...GOOGLE, clientSecretRef: 'secret:MISSING' }] }) }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/No sign-in method would be available/);
    expect(JSON.stringify(body)).not.toContain('google-client-secret');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    expect((await PUT(put({ expectedVersion: 4, signIn: form() }))).status).toBe(200);
  });

  it('PUT refuses a save with no allowed domains', async () => {
    const res = await PUT(put({ expectedVersion: 4, signIn: form({ allowedEmailDomains: [], providers: [] }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No email domain would be allowed to sign in/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    // With a domain listed, the same empty method list gets past the domain guard and saves.
    expect((await PUT(put({ expectedVersion: 4, signIn: form({ providers: [] }) }))).status).toBe(200);
  });

  it("PUT saves an email-link-only sign-in when the config's email section configures a sender, refusing it without one", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    const emailLinkOnly = form({ providers: [{ type: 'email-link' }] });
    const res = await PUT(put({ expectedVersion: 4, signIn: emailLinkOnly }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/email-link sign-in disabled/);

    const withEmail = ACME_ORG_YAML + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(withEmail));
    expect((await PUT(put({ expectedVersion: 4, signIn: emailLinkOnly }))).status).toBe(200);
  });

  it('PUT refuses an email-link-only sign-in, naming AUTH_URL, while the deployment sets none', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', '');
    vi.stubEnv('NEXTAUTH_URL', '');
    const withEmail = ACME_ORG_YAML + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(withEmail));
    const res = await PUT(put({ expectedVersion: 4, signIn: form({ providers: [{ type: 'email-link' }] }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("email-link sign-in disabled: the deployment must set AUTH_URL to the app's public URL");
  });

  it('PUT validates the form strictly and the whole config on save', async () => {
    const unknownKey = await PUT(put({ expectedVersion: 4, signIn: { ...form(), appUrl: 'https://x.dev' } }));
    expect(unknownKey.status).toBe(400);
    const inlineSecret = await PUT(put({ expectedVersion: 4, signIn: form({ providers: [{ ...GOOGLE, clientSecretRef: 'plain-text' }] }) }));
    expect(inlineSecret.status).toBe(400);
    expect(JSON.stringify(await inlineSecret.json())).not.toContain('plain-text');
    // Another section that doesn't validate strictly blocks the save too, as on import.
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}llm:\n  provider: nope\n`));
    const otherSection = await PUT(put({ expectedVersion: 4, signIn: form() }));
    expect(otherSection.status).toBe(400);
    expect((await otherSection.json()).error).toBe('Invalid org config');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT rejects a body that is not JSON or misses expectedVersion', async () => {
    expect((await PUT(put('nope'))).status).toBe(400);
    expect((await PUT(put({ signIn: form() }))).status).toBe(400);
  });
});
