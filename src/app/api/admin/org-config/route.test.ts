import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { OrgConfigError } from '@/lib/org-config/loader';

/**
 * Auth, request-shape and save-check tests for the org config export/import
 * routes. The store and the org secret list are mocked; the lockout and LLM
 * checks run for real.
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
// The org the admin acts in: the deployment's own unless a test says otherwise.
const acting = vi.hoisted(() => ({ orgId: '00000000-0000-0000-0000-000000000001' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
// The admin's role in the org: owner unless a test says otherwise. Sign-in changes are an owner's.
const access = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email === 'admin@example.com',
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  invalidateAuthSettingsCache: vi.fn(),
}));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  listOrgConfigVersions: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
  seedOrgConfigIfEmpty: vi.fn(),
}));
vi.mock('@/lib/org-config/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/secrets')>()),
  listOrgSecretNames: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort: vi.fn(async () => {}) }));
vi.mock('@/lib/org-config/brand-assets-store', () => ({ getLatestBrandAssetInfo: vi.fn() }));

const { GET, PUT } = await import('./route');
const versionsRoute = await import('./versions/route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const { invalidateAuthSettingsCache } = await import('@/lib/auth/config');
const secrets = await import('@/lib/org-config/secrets');
const { recordAuditEventBestEffort } = await import('@/lib/audit');
const assetStore = await import('@/lib/org-config/brand-assets-store');
const { EMAIL_SENDER_OWNER_ONLY, SIGN_IN_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

const PACK = join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example');
const PACK_FILES = {
  orgYaml: readFileSync(join(PACK, 'org.yaml'), 'utf8'),
  semanticYaml: readFileSync(join(PACK, 'semantic.yaml'), 'utf8'),
  knowledgeMd: readFileSync(join(PACK, 'knowledge.md'), 'utf8'),
};

// Admits the signed-in admin, so the lockout check passes.
const ORG_YAML = 'org:\n  allowedEmailDomains: [example.com]\n';
const EVALS_YAML = 'cases:\n  - id: arr\n    question: What is our ARR?\n    rubric: Gives a dollar figure.\n';

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function put(body: unknown): Request {
  return new Request('http://localhost/api/admin/org-config', {
    method: 'PUT',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function storedRow(files: { orgYaml: string; semanticYaml?: string; knowledgeMd?: string }) {
  return {
    id: 'id',
    version: 3,
    semanticYaml: '',
    knowledgeMd: '',
    evalsYaml: '',
    ...files,
    orgId: SINGLE_ORG_ID,
    schemaVersion: 1,
    createdAt: new Date('2026-10-23T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
  };
}

function expectNothingSaved() {
  expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  acting.orgId = SINGLE_ORG_ID;
  access.role = 'owner';
  const saved = { id: 'id', version: 4, createdAt: new Date('2026-11-01T00:00:00Z'), createdBy: 'admin@example.com', note: null };
  vi.mocked(store.seedOrgConfigIfEmpty).mockReset().mockResolvedValue(saved);
  vi.mocked(recordAuditEventBestEffort).mockClear();
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockResolvedValue(saved);
  vi.mocked(invalidateAuthSettingsCache).mockClear();
  vi.mocked(store.getLatestOrgConfigVersion).mockReset();
  vi.mocked(assetStore.getLatestBrandAssetInfo).mockReset().mockResolvedValue({});
  vi.mocked(secrets.listOrgSecretNames).mockReset().mockResolvedValue([{ name: 'GATEWAY', updatedAt: new Date('2026-11-01T00:00:00Z') }]);
  // The deployment's env as these tests assume it, whatever the shell running them sets.
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
  vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'bedrock-test');
  vi.stubEnv('LLM_PROVIDER', undefined);
  vi.stubEnv('AUTH_TRUSTED_HEADER', undefined);
  vi.stubEnv('EMAIL_PROVIDER', undefined);
  signIn('admin@example.com');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('admin org-config routes', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => PUT(put({}))],
    ['GET versions', () => versionsRoute.GET()],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@example.com');
    expect((await call()).status).toBe(403);
    expectNothingSaved();
  });

  it('GET exports the current version texts', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue({
      id: 'id',
      version: 3,
      orgYaml: '# comment\n',
      semanticYaml: '',
      knowledgeMd: 'k',
      evalsYaml: 'cases: []\n',
      orgId: SINGLE_ORG_ID,
      schemaVersion: 1,
      createdAt: new Date('2026-10-23T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: null,
    });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 3, orgYaml: '# comment\n', knowledgeMd: 'k', evalsYaml: 'cases: []\n' });
  });

  it('GET exports org.yaml without the credentials a URL in it holds', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue({
      id: 'id',
      version: 3,
      orgYaml: 'integrations:\n  sentry: { apiUrl: "https://u:hunter2@sentry.acme.com/api/0", tokenRef: secret:S, orgSlug: acme }\n',
      semanticYaml: '',
      knowledgeMd: 'k',
      evalsYaml: '',
      orgId: SINGLE_ORG_ID,
      schemaVersion: 1,
      createdAt: new Date('2026-10-23T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: null,
    });
    const body = await (await GET()).json();
    expect(body.orgYaml).toBe('integrations:\n  sentry: { apiUrl: "https://sentry.acme.com/api/0", tokenRef: secret:S, orgSlug: acme }\n');
  });

  it('GET returns empty texts and a null version when nothing is saved', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toMatchObject({ version: null, orgYaml: '', semanticYaml: '', knowledgeMd: '', evalsYaml: '' });
  });

  it('PUT saves as the real session user', async () => {
    vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue({
      id: 'id',
      version: 4,
      createdAt: new Date('2026-11-01T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: 'n',
    });
    const res = await PUT(put({ orgYaml: ORG_YAML, note: 'n' }));
    expect(res.status).toBe(200);
    expect((await res.json()).version).toBe(4);
    expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, { orgYaml: ORG_YAML, note: 'n', actor: 'admin@example.com' });
    expect(invalidateAuthSettingsCache).toHaveBeenCalledTimes(1);
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith({
      orgId: SINGLE_ORG_ID,
      actorEmail: 'admin@example.com',
      action: 'org_config.import',
      target: 'v4',
      metadata: { previousVersion: null },
    });
  });

  it('PUT refuses an admin who is not an owner any change to who may sign in, whatever is confirmed', async () => {
    access.role = 'admin';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: ORG_YAML }));
    for (const orgYaml of [
      'org:\n  allowedEmailDomains: [example.com, other-tenant.com]\n',
      `${ORG_YAML}auth:\n  providers:\n    - { type: oidc, issuer: "https://idp.attacker.example", clientId: c, clientSecretRef: "secret:IDP" }\n`,
    ]) {
      const res = await PUT(put({ orgYaml, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SIGN_IN_OWNER_ONLY });
    }
    // Nor may one set them in a first version.
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await PUT(put({ orgYaml: ORG_YAML }))).status).toBe(403);
    expectNothingSaved();
  });

  it('PUT refuses an admin who is not an owner a change to the email sender, and lets them import it as stored', async () => {
    access.role = 'admin';
    const SMTP = 'email:\n  provider: smtp\n  from: mail@example.com\n  smtp:\n    host: smtp.example.com\n';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: `${ORG_YAML}${SMTP}` }));
    for (const email of [SMTP.replace('smtp.example.com', 'smtp.attacker.example'), SMTP.replace('mail@example.com', 'mail@attacker.example'), '']) {
      const res = await PUT(put({ orgYaml: `${ORG_YAML}${email}`, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: EMAIL_SENDER_OWNER_ONLY });
    }
    expectNothingSaved();
    expect((await PUT(put({ orgYaml: `# Example\n${ORG_YAML}${SMTP}` }))).status).toBe(200);
  });

  it('PUT lets an admin who is not an owner save the rest of org.yaml, sign-in settings as stored', async () => {
    access.role = 'admin';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: 'org:\n  allowedEmailDomains: [example.io, example.com]\n' }));
    // Domains reordered and a company name added: who may sign in is unchanged.
    const orgYaml = '# Example\norg:\n  displayName: Example\n  allowedEmailDomains: [example.com, example.io]\n';
    expect((await PUT(put({ orgYaml }))).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.objectContaining({ orgYaml }), 3);
  });

  it('PUT returns 400 with the issue list for an invalid config', async () => {
    const res = await PUT(put({ orgYaml: 'branding: 1' }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid org config');
    expect(body.issues).toEqual([expect.objectContaining({ file: 'org.yaml', path: 'branding' })]);
    expectNothingSaved();
  });

  it('PUT refuses an invalid evals.yaml with its line', async () => {
    const res = await PUT(put({ orgYaml: ORG_YAML, evalsYaml: 'cases:\n  - id: arr\n    question: What is our ARR?\n' }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([
      { file: 'evals.yaml', path: 'cases[0]', line: 2, message: 'Needs at least one check: expect.facts, expect.kpis, expect.tools or rubric' },
    ]);
    expectNothingSaved();
  });

  it('PUT returns 400 with the issue list when the store rejects the config', async () => {
    const issues = [{ file: 'org.yaml' as const, path: 'branding', line: 1, message: 'bad' }];
    vi.mocked(store.seedOrgConfigIfEmpty).mockRejectedValue(new OrgConfigError(issues));
    const res = await PUT(put({ orgYaml: ORG_YAML }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid org config', issues });
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();
  });

  it.each([
    ['sets no domains', '', /sets no org\.allowedEmailDomains, so nobody could sign in, including you \(admin@example\.com\)/],
    ['sets only a warehouse', 'warehouse: { type: snowflake, account: a, username: u, warehouse: w, database: d, schema: s, auth: { mode: pat, secretRef: "env:T" } }\n', /sets no org\.allowedEmailDomains/],
    ['leaves out the admin\'s domain', 'org:\n  allowedEmailDomains: [acme.com]\n', /Your email \(admin@example\.com\) is not on org\.allowedEmailDomains \(acme\.com\)/],
  ])('PUT refuses a config that %s, which would lock the admin out', async (_name, orgYaml, message) => {
    const res = await PUT(put({ orgYaml }));
    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toMatch(message);
    expect(error).toContain('"allowSelfLockout": true');
    expectNothingSaved();
  });

  it('PUT saves a self-lockout config with allowSelfLockout, which is not stored', async () => {
    vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue({ id: 'id', version: 5, createdAt: new Date('2026-11-01T00:00:00Z'), createdBy: 'admin@example.com', note: null });
    const orgYaml = 'org:\n  allowedEmailDomains: [acme.com]\n';
    expect((await PUT(put({ orgYaml, allowSelfLockout: true }))).status).toBe(200);
    expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, { orgYaml, actor: 'admin@example.com' });
    expect((await PUT(put({ orgYaml, allowSelfLockout: 'yes' }))).status).toBe(400);
  });

  it('PUT refuses naming an uploaded image nobody uploaded, as Branding does, and saves once it exists', async () => {
    const orgYaml = `${ORG_YAML}branding:\n  logoUrl: asset:logo\n`;
    const res = await PUT(put({ orgYaml }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Upload a logo before using an uploaded one.' });
    expect(assetStore.getLatestBrandAssetInfo).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expectNothingSaved();

    // Not confirmable: the other confirmations don't get it past.
    expect((await PUT(put({ orgYaml, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true }))).status).toBe(400);
    expectNothingSaved();

    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: { kind: 'logo' as const, contentType: 'image/png' as const, sha256: 'abc', byteSize: 10, createdBy: 'admin@example.com', createdAt: new Date('2026-11-01T00:00:00Z') } });
    expect((await PUT(put({ orgYaml }))).status).toBe(200);
    expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.objectContaining({ orgYaml }));
  });

  it('PUT doesn\'t refuse a dangling image ref the stored org.yaml already names, so unrelated edits still save', async () => {
    const dangling = `${ORG_YAML}branding:\n  logoUrl: asset:logo\n`;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: dangling }));
    const orgYaml = dangling.replace('[example.com]', '[example.com, example.io]');
    expect((await PUT(put({ orgYaml }))).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.objectContaining({ orgYaml }), 3);
    expect(assetStore.getLatestBrandAssetInfo).not.toHaveBeenCalled();
  });

  it('PUT refuses changing the logo from a URL to an upload that doesn\'t exist', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: `${ORG_YAML}branding:\n  logoUrl: https://acme.com/logo.png\n` }));
    const res = await PUT(put({ orgYaml: `${ORG_YAML}branding:\n  logoUrl: asset:logo\n` }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Upload a logo before using an uploaded one.' });
    expectNothingSaved();
  });

  it('PUT doesn\'t look up uploads when no uploaded image is named', async () => {
    expect((await PUT(put({ orgYaml: `${ORG_YAML}branding:\n  logoUrl: https://acme.com/logo.png\n` }))).status).toBe(200);
    expect(assetStore.getLatestBrandAssetInfo).not.toHaveBeenCalled();
  });

  it('PUT returns 400 for a malformed body', async () => {
    expect((await PUT(put('not json'))).status).toBe(400);
    expect((await PUT(put({ orgYaml: 1 }))).status).toBe(400);
    expect((await PUT(put({ extra: 'x' }))).status).toBe(400);
    expectNothingSaved();
  });

  it('PUT accepts the exact body GET returns and saves the same files', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue({
      id: 'id',
      version: 3,
      orgYaml: ORG_YAML,
      semanticYaml: 'metrics: []\n',
      knowledgeMd: '# Knowledge\n',
      evalsYaml: EVALS_YAML,
      orgId: SINGLE_ORG_ID,
      schemaVersion: 1,
      createdAt: new Date('2026-10-23T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: null,
    });
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue({
      id: 'id2',
      version: 4,
      createdAt: new Date('2026-11-01T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: null,
    });
    const exported = await (await GET()).json();
    const res = await PUT(put(exported));
    expect(res.status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, {
      orgYaml: ORG_YAML,
      semanticYaml: 'metrics: []\n',
      knowledgeMd: '# Knowledge\n',
      evalsYaml: EVALS_YAML,
      note: null,
      actor: 'admin@example.com',
    }, 3);
  });

  it('PUT re-importing an export saves its note as given', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue({
      id: 'id',
      version: 3,
      orgYaml: ORG_YAML,
      semanticYaml: '',
      knowledgeMd: '',
      evalsYaml: '',
      orgId: SINGLE_ORG_ID,
      schemaVersion: 1,
      createdAt: new Date('2026-10-23T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: 'Add Acme',
    });
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue({
      id: 'id2',
      version: 4,
      createdAt: new Date('2026-11-01T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: 'Add Acme',
    });
    const exported = await (await GET()).json();
    expect((await PUT(put(exported))).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.objectContaining({ note: 'Add Acme' }), 3);
  });

  it('PUT accepts a null note', async () => {
    vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue({
      id: 'id',
      version: 1,
      createdAt: new Date('2026-11-01T00:00:00Z'),
      createdBy: 'admin@example.com',
      note: null,
    });
    expect((await PUT(put({ orgYaml: ORG_YAML, note: null }))).status).toBe(200);
    expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.objectContaining({ orgYaml: ORG_YAML, note: null }));
  });

  it('PUT still rejects a typo\'d file key instead of saving that file empty', async () => {
    const res = await PUT(put({ orgYml: ORG_YAML, semanticYaml: '', knowledgeMd: '' }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('orgYml');
    expectNothingSaved();
  });

  it('PUT saves only over the version its checks read', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: ORG_YAML }));
    expect((await PUT(put({ orgYaml: ORG_YAML }))).status).toBe(200);
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, { orgYaml: ORG_YAML, actor: 'admin@example.com' }, 3);
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('PUT returns 409 without clearing the sign-in cache when another save lands during its checks', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: ORG_YAML }));
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    const res = await PUT(put({ orgYaml: ORG_YAML }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/saved by someone else/);
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();
  });

  it('PUT returns 409 when another admin saved the first version during its checks', async () => {
    vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue(null);
    expect((await PUT(put({ orgYaml: ORG_YAML }))).status).toBe(409);
  });
});

describe('PUT /api/admin/org-config save checks', () => {
  const DOMAINS = 'org:\n  allowedEmailDomains: [example.com]\n';
  const llm = (lines: string) => `${DOMAINS}llm:\n${lines}`;
  const WITH_GMAIL = 'org:\n  allowedEmailDomains: [example.com, gmail.com]\n';

  async function refused(body: Record<string, unknown>) {
    const res = await PUT(put(body));
    expect(res.status).toBe(400);
    expectNothingSaved();
    return res.json();
  }

  it('refuses sign-in whose only method has a secret that does not resolve', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const orgYaml = `${DOMAINS}auth:\n  providers:\n    - type: google\n      clientId: id\n      clientSecretRef: env:GOOGLE_SECRET_NOT_SET\n`;
    const { error } = await refused({ orgYaml });
    expect(error).toMatch(/No sign-in method would be available after saving \(.*GOOGLE_SECRET_NOT_SET/);
    expect(error).toContain('"allowSelfLockout": true');

    vi.stubEnv('GOOGLE_SECRET_NOT_SET', 'set-now');
    expect((await PUT(put({ orgYaml }))).status).toBe(200);
  });

  it("refuses email-link as the only method with no sender, in the config's email section or the env", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    const emailLinkOnly = `${DOMAINS}auth:\n  providers:\n    - type: email-link\n`;
    expect((await refused({ orgYaml: emailLinkOnly })).error).toMatch(/email-link sign-in disabled/);

    const withSender = `${emailLinkOnly}email:\n  provider: resend\n  from: noreply@example.com\n  resend:\n    apiKeyRef: secret:RESEND\n`;
    expect((await PUT(put({ orgYaml: withSender }))).status).toBe(200);
  });

  it('refuses llm settings every client build would reject, at their setting', async () => {
    const body = await refused({ orgYaml: llm('  provider: anthropic\n  baseUrl: https://api.anthropic.com/v1\n  defaultModel: claude-opus-5-5\n') });
    expect(body).toEqual({
      error: 'Invalid org config',
      issues: [{ file: 'org.yaml', path: 'llm.baseUrl', message: expect.stringContaining('must NOT include the /v1/messages suffix') }],
    });
  });

  it('refuses a model the provider cannot serve', async () => {
    const body = await refused({ orgYaml: llm('  provider: bedrock\n  defaultModel: claude-fable-5\n') });
    expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.defaultModel', message: expect.stringContaining('without a Bedrock project') }]);

    const pinned = llm('  provider: bedrock\n  models:\n    - id: claude-fable-5\n      workspaceId: proj_1\n  defaultModel: claude-fable-5\n');
    expect((await PUT(put({ orgYaml: pinned }))).status).toBe(200);
  });

  it("refuses one provider's deployment key for the other provider", async () => {
    const body = await refused({ orgYaml: llm('  provider: anthropic\n  apiKeyRef: env:AWS_BEARER_TOKEN_BEDROCK\n  defaultModel: claude-opus-5-5\n') });
    expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.apiKeyRef', message: expect.stringContaining("deployment's Bedrock key") }]);
  });

  it('refuses a key that is not set here, or an org secret that does not exist', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect((await refused({ orgYaml: llm('  provider: anthropic\n  defaultModel: claude-opus-5-5\n') })).issues).toEqual([
      { file: 'org.yaml', path: 'llm.apiKeyRef', message: expect.stringContaining('is not set on this deployment') },
    ]);
    expect((await refused({ orgYaml: llm('  provider: anthropic\n  apiKeyRef: secret:NOPE\n  defaultModel: claude-opus-5-5\n') })).issues).toEqual([
      { file: 'org.yaml', path: 'llm.apiKeyRef', message: expect.stringContaining('No org secret named "NOPE"') },
    ]);
  });

  it('refuses a new base URL off Anthropic and Bedrock with its key unless the import confirms it', async () => {
    const gateway = llm('  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  baseUrl: https://gateway.acme.com\n  defaultModel: claude-opus-5-5\n');
    const body = await refused({ orgYaml: gateway });
    expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.baseUrl', message: expect.stringContaining('gateway.acme.com is not api.anthropic.com') }]);
    expect(body.issues[0].message).toContain('"allowOffHostKey": true');

    expect((await PUT(put({ orgYaml: gateway, allowOffHostKey: true }))).status).toBe(200);
    expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, { orgYaml: gateway, actor: 'admin@example.com' });

    // The stored pairing re-imports without confirming.
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: gateway }));
    expect((await PUT(put({ orgYaml: gateway }))).status).toBe(200);
  });

  // Review of #646: one allowOffHostKey confirms every entry, so the refusal it answers names them all.
  it('names every new off-host base URL in the one refusal the confirmation answers', async () => {
    const two = llm(
      [
        '  provider: anthropic',
        '  apiKeyRef: secret:GATEWAY',
        '  providers:',
        '    - id: gw1',
        '      provider: openai',
        '      baseUrl: https://one.acme.com/v1',
        '      apiKeyRef: secret:GATEWAY',
        '    - id: gw2',
        '      provider: openai',
        '      baseUrl: https://two.acme.com/v1',
        '      apiKeyRef: secret:GATEWAY',
        '  defaultModel: claude-opus-5-5',
        '',
      ].join('\n'),
    );
    const body = await refused({ orgYaml: two });
    expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.providers.0.baseUrl', message: expect.stringContaining('"allowOffHostKey": true') }]);
    expect(body.issues[0].message).toContain('one.acme.com is not');
    expect(body.issues[0].message).toContain('two.acme.com is not');
    expect((await PUT(put({ orgYaml: two, allowOffHostKey: true }))).status).toBe(200);
  });

  it.each([
    ['anthropic', 'ANTHROPIC_API_KEY'],
    ['bedrock', 'AWS_BEARER_TOKEN_BEDROCK'],
  ])("refuses dropping a stored llm section when the deployment's %s key is not set", async (provider, envKey) => {
    vi.stubEnv('LLM_PROVIDER', provider);
    vi.stubEnv(envKey, '');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: llm('  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  defaultModel: claude-opus-5-5\n') }));
    const body = await refused({ orgYaml: DOMAINS });
    expect(body.issues).toEqual([{
      file: 'org.yaml',
      path: 'llm',
      message: `This config drops the stored llm section, so runs would use the deployment's key. The deployment default key, ${envKey}, is not set on this deployment, so every run would fail. Keep the llm section, or set ${envKey}`,
    }]);
  });

  it("drops a stored llm section when the deployment's key is set", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: llm('  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  defaultModel: claude-opus-5-5\n') }));
    expect((await PUT(put({ orgYaml: DOMAINS }))).status).toBe(200);
  });

  // Only the deployment's own org has a default key.
  describe("another org than the deployment's", () => {
    const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
    beforeEach(() => {
      acting.orgId = OTHER_ORG;
    });

    it('refuses an llm section without apiKeyRef, though the deployment key is set', async () => {
      const body = await refused({ orgYaml: llm('  provider: anthropic\n  defaultModel: claude-opus-5-5\n') });
      expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.apiKeyRef', message: expect.stringContaining('this organization has no default key') }]);
      expect((await PUT(put({ orgYaml: llm('  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  defaultModel: claude-opus-5-5\n') }))).status).toBe(200);
    });

    // Review #501: a keyless section stored before then mustn't block every other org.yaml save.
    it('saves other edits while keeping a stored keyless llm section as it is, and refuses changing it', async () => {
      const keyless = '  provider: anthropic\n  defaultModel: claude-opus-5-5\n';
      vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: llm(keyless) }));
      const otherDomains = `org:\n  allowedEmailDomains: [example.com, acme.com]\nllm:\n${keyless}`;
      expect((await PUT(put({ orgYaml: otherDomains }))).status).toBe(200);
      vi.mocked(store.saveOrgConfigIfLatest).mockClear();
      const body = await refused({ orgYaml: llm('  provider: anthropic\n  defaultModel: claude-sonnet-5-5\n') });
      expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.apiKeyRef', message: expect.stringContaining('this organization has no default key') }]);
    });

    it("drops a stored llm section without a word about the deployment's key: it has none to fall back to", async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(
        storedRow({ orgYaml: llm('  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  defaultModel: claude-opus-5-5\n') }),
      );
      expect((await PUT(put({ orgYaml: DOMAINS }))).status).toBe(200);
    });
  });

  it('refuses a consumer email domain unless the import confirms it, naming the flag', async () => {
    const body = await refused({ orgYaml: WITH_GMAIL });
    expect(body).toEqual({
      error: 'gmail.com is a consumer email domain: anyone with an address on gmail.com could sign in. To confirm, send "allowConsumerDomain": true.',
      consumerDomains: ['gmail.com'],
    });
  });

  it('saves a confirmed consumer email domain without storing the confirmation', async () => {
    expect((await PUT(put({ orgYaml: WITH_GMAIL, allowConsumerDomain: true }))).status).toBe(200);
    expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, { orgYaml: WITH_GMAIL, actor: 'admin@example.com' });
  });

  it('refuses a consumer email domain even with allowSelfLockout', async () => {
    const body = await refused({ orgYaml: 'org:\n  allowedEmailDomains: [gmail.com]\n', allowSelfLockout: true });
    expect(body.consumerDomains).toEqual(['gmail.com']);
  });

  it('re-imports a consumer domain the stored config already allows without confirming', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: WITH_GMAIL }));
    expect((await PUT(put({ orgYaml: WITH_GMAIL, knowledgeMd: '# New\n' }))).status).toBe(200);
  });

  it('returns 409 for an unconfirmed consumer domain whose stored allowance was replaced during the checks', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: WITH_GMAIL }));
    // Another admin saved v4 (without gmail.com) after this import read v3.
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    expect((await PUT(put({ orgYaml: WITH_GMAIL }))).status).toBe(409);
  });

  it('asks only for the consumer domain an import adds to the stored ones', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow({ orgYaml: WITH_GMAIL }));
    const body = await refused({ orgYaml: 'org:\n  allowedEmailDomains: [example.com, gmail.com, outlook.com]\n' });
    expect(body.consumerDomains).toEqual(['outlook.com']);
  });

  it('allowSelfLockout skips the lockout check only, not the LLM checks', async () => {
    const orgYaml = 'org:\n  allowedEmailDomains: [acme.com]\nllm:\n  provider: bedrock\n  defaultModel: claude-fable-5\n';
    const body = await refused({ orgYaml, allowSelfLockout: true });
    expect(body.issues).toEqual([{ file: 'org.yaml', path: 'llm.defaultModel', message: expect.stringContaining('without a Bedrock project') }]);
  });

  describe('a full pack, under the production env', () => {
    beforeEach(() => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AUTH_TRUSTED_HEADER', 'X-Auth-Request-Email');
    });

    it('imports as the first version and re-imports over itself', async () => {
      expect((await PUT(put(PACK_FILES))).status).toBe(200);
      vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(storedRow(PACK_FILES));
      expect((await PUT(put(PACK_FILES))).status).toBe(200);
      expect(store.seedOrgConfigIfEmpty).toHaveBeenCalledWith(SINGLE_ORG_ID, { ...PACK_FILES, actor: 'admin@example.com' });
      expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, { ...PACK_FILES, actor: 'admin@example.com' }, 3);
    });

    it('is refused where its trusted header is not configured', async () => {
      vi.stubEnv('AUTH_TRUSTED_HEADER', undefined);
      expect((await refused(PACK_FILES)).error).toMatch(/No sign-in method would be available after saving/);
    });
  });
});
