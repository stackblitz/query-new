import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { OrgConfigError } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** Restore route over a mocked store. The restore check, strict validation and the org.yaml save checks run for real. */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
// The admin's role in the org: owner unless a test says otherwise. Sign-in changes are an owner's.
const access = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email.startsWith('admin@'),
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  getOrgConfigVersion: vi.fn(),
  listOrgConfigVersions: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));
const secrets: Record<string, string> = { 'secret:GOOGLE': 'google-client-secret' };
vi.mock('@/lib/org-config/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/secrets')>()),
  resolveSecretRef: async (ref: string) => {
    if (ref in secrets) return secrets[ref];
    throw Object.assign(new Error(`Org secret "${ref}" is not set`), { name: 'OrgSecretMissingError' });
  },
  listOrgSecretNames: vi.fn(async () => [{ name: 'GATEWAY', updatedAt: new Date('2026-11-01T00:00:00Z') }]),
}));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  invalidateAuthSettingsCache: vi.fn(),
}));
vi.mock('@/lib/org-config/brand-assets-store', () => ({ getLatestBrandAssetInfo: vi.fn() }));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const assetStore = await import('@/lib/org-config/brand-assets-store');
const { invalidateAuthSettingsCache } = await import('@/lib/auth/config');
const { SIGN_IN_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

const ACME = 'org:\n  id: acme\n  allowedEmailDomains: [acme.com]\n';
const ACME_GMAIL = 'org:\n  id: acme\n  allowedEmailDomains: [acme.com, gmail.com]\n';
const OFF_HOST_LLM = 'llm:\n  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  baseUrl: https://gateway.acme.com\n  defaultModel: claude-opus-5-5\n';
const LOGO = { kind: 'logo' as const, contentType: 'image/png' as const, sha256: 'abc', byteSize: 10, createdBy: 'admin@acme.com', createdAt: new Date('2026-11-01T00:00:00Z') };
const pack = (file: string) => readFileSync(join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example', file), 'utf8');

function row(version: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `id-${version}`,
    version,
    orgYaml: ACME,
    semanticYaml: '',
    knowledgeMd: `notes ${version}`,
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@acme.com',
    note: null,
    ...overrides,
  };
}

let rows: ReturnType<typeof row>[];

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function restore(version: number | string, body: unknown = { expectedVersion: 5 }) {
  const request = new Request(`http://localhost/api/admin/org-config/versions/${version}/restore`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({ version: String(version) }) });
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  access.role = 'owner';
  recordAuditEventBestEffort.mockClear();
  vi.mocked(invalidateAuthSettingsCache).mockClear();
  vi.mocked(assetStore.getLatestBrandAssetInfo).mockReset().mockResolvedValue({});
  rows = [row(1), row(2), row(3), row(4), row(5)];
  vi.mocked(store.getOrgConfigVersion).mockReset().mockImplementation(async (_orgId, v) => rows.find((r) => r.version === v) ?? null);
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async () => rows[rows.length - 1] ?? null);
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, input, expected) => ({
    id: 'new',
    version: expected + 1,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: input.actor,
    note: input.note ?? null,
  }));
  signIn('admin@acme.com');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/admin/org-config/versions/[version]/restore', () => {
  it('returns 401 signed out and 403 for non-admins, writing nothing', async () => {
    signIn(null);
    expect((await restore(2)).status).toBe(401);
    signIn('member@acme.com');
    expect((await restore(2)).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it("saves the old version's files as a new version against the latest", async () => {
    const res = await restore(2);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 6 });
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, 
      { orgYaml: ACME, semanticYaml: '', knowledgeMd: 'notes 2', evalsYaml: '', actor: 'admin@acme.com', note: 'rollback to v2' },
      5,
    );
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'org_config.rollback', metadata: expect.objectContaining({ restoredVersion: expect.any(Number) }) }));
  });

  it("answers 400 with the issues when the save's own checks refuse the restored files", async () => {
    // A version saved before the host policy: checkRestore's strict validation passes, the save refuses.
    const issue = { file: 'org.yaml' as const, path: 'llm.baseUrl', line: 3, message: 'llm.baseUrl resolves to a private address (10.0.0.5), which this org may not use' };
    vi.mocked(store.saveOrgConfigIfLatest).mockRejectedValue(new OrgConfigError([issue]));
    const res = await restore(2);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid org config', issues: [issue] });
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('refuses an admin who is not an owner a restore that changes who may sign in with a 403, whatever is confirmed', async () => {
    access.role = 'admin';
    rows[1] = row(2, { orgYaml: ACME_GMAIL });
    const res = await restore(2, { expectedVersion: 5, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SIGN_IN_OWNER_ONLY });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    // A restore that leaves the sign-in settings as they are is still an admin's.
    rows[1] = row(2, { orgYaml: `${ACME}  displayName: Acme\n` });
    expect((await restore(2)).status).toBe(200);
  });

  it("restores the old version's evals.yaml with the rest", async () => {
    const evals = 'cases:\n  - { id: arr, question: ARR?, rubric: A figure. }\n';
    rows[1] = row(2, { evalsYaml: evals });
    expect((await restore(2)).status).toBe(200);
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1]).toMatchObject({ knowledgeMd: 'notes 2', evalsYaml: evals });
  });

  it('drops the cached sign-in settings after a restore, and only once it saved', async () => {
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValueOnce(null);
    expect((await restore(2)).status).toBe(409);
    rows[1] = row(2, { orgYaml: 'org:\n  id: acme\n  allowedEmailDomains: [acme.io]\n' });
    expect((await restore(2)).status).toBe(400);
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();

    expect((await restore(2, { expectedVersion: 5, allowSelfLockout: true })).status).toBe(200);
    expect(invalidateAuthSettingsCache).toHaveBeenCalledTimes(1);
  });

  it('returns 409 when another version was saved since the page loaded, or lands during the restore', async () => {
    const stale = await restore(2, { expectedVersion: 4 });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatch(/saved by someone else/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    expect((await restore(2)).status).toBe(409);
  });

  it('rejects a bad version or body, and 404s an unknown version', async () => {
    expect((await restore('abc')).status).toBe(400);
    expect((await restore(0)).status).toBe(400);
    expect((await restore(2, 'not json')).status).toBe(400);
    expect((await restore(2, { expectedVersion: 5, extra: true })).status).toBe(400);
    expect((await restore(9)).status).toBe(404);
    rows = [];
    expect((await restore(2)).status).toBe(404);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses the current version', async () => {
    const res = await restore(5);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'current' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("refuses a version saved under a newer schema than this build's", async () => {
    rows[1] = row(2, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 });
    const res = await restore(2);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'newer-schema', error: expect.stringContaining('newer than this build') });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("refuses a version that doesn't validate any more, listing the issues", async () => {
    rows[1] = row(2, { orgYaml: ACME + 'retiredSection: {}\n' });
    const res = await restore(2);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.reason).toBe('invalid');
    expect(body.issues).toEqual([expect.objectContaining({ file: 'org.yaml', path: 'retiredSection' })]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses a sign-in change that would lock out the restoring admin, as a file save does, until confirmed', async () => {
    rows[1] = row(2, { orgYaml: 'org:\n  id: acme\n  allowedEmailDomains: [acme.io]\n' });
    const res = await restore(2);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ confirm: 'allowSelfLockout' });
    expect(body.error).toMatch(/^Your email \(admin@acme\.com\) is not on org\.allowedEmailDomains \(acme\.io\).*confirm to save it anyway\.$/);

    // No sign-in method would resolve: the only one needs a secret that isn't set (and dev login is off in production).
    vi.stubEnv('NODE_ENV', 'production');
    rows[1] = row(2, { orgYaml: ACME + 'auth:\n  providers:\n    - type: google\n      clientId: id\n      clientSecretRef: secret:GONE\n' });
    expect(await (await restore(2)).json()).toMatchObject({ confirm: 'allowSelfLockout', error: expect.stringMatching(/Fix it, or confirm to save it anyway\.$/) });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    expect((await restore(2, { expectedVersion: 5, allowSelfLockout: true })).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(1);
  });

  it('restores a sign-in change the admin can still use', async () => {
    rows[1] = row(2, { orgYaml: ACME + 'auth:\n  providers:\n    - type: google\n      clientId: id\n      clientSecretRef: secret:GOOGLE\n' });
    expect((await restore(2)).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(1);
  });

  it('restores an email-link-only version when its email section configures a sender, refusing it without one', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    const emailLinkOnly = ACME + 'auth:\n  providers:\n    - type: email-link\n';
    rows[1] = row(2, { orgYaml: emailLinkOnly });
    expect(await (await restore(2)).json()).toMatchObject({ confirm: 'allowSelfLockout', error: expect.stringContaining('email-link sign-in disabled') });

    rows[1] = row(2, { orgYaml: emailLinkOnly + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n' });
    expect((await restore(2)).status).toBe(200);
  });

  it('refuses restoring an email-link-only version without a sender over the same sign-in with one', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    const emailLinkOnly = ACME + 'auth:\n  providers:\n    - type: email-link\n';
    rows = rows.map((r) => ({ ...r, orgYaml: emailLinkOnly + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n' }));
    rows[1] = row(2, { orgYaml: emailLinkOnly });
    expect(await (await restore(2)).json()).toMatchObject({ confirm: 'allowSelfLockout', error: expect.stringContaining('email-link sign-in disabled') });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('restores an email-link-only version without a sender over one with a sender when the deployment has one', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    vi.stubEnv('EMAIL_PROVIDER', 'resend');
    vi.stubEnv('EMAIL_FROM', 'noreply@acme.com');
    const emailLinkOnly = ACME + 'auth:\n  providers:\n    - type: email-link\n';
    rows = rows.map((r) => ({ ...r, orgYaml: emailLinkOnly + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n' }));
    rows[1] = row(2, { orgYaml: emailLinkOnly });
    expect((await restore(2)).status).toBe(200);
  });

  it('refuses restoring a sign-in change that allows a consumer email domain unless the request confirms it', async () => {
    rows[1] = row(2, { orgYaml: ACME_GMAIL });
    const res = await restore(2);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ confirm: 'allowConsumerDomain', consumerDomains: ['gmail.com'] });
    expect(body.error).toBe('gmail.com is a consumer email domain: anyone with an address on gmail.com could sign in. Confirm to allow it.');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('restores a sign-in change that allows a consumer email domain once the request confirms it', async () => {
    rows[1] = row(2, { orgYaml: ACME_GMAIL });
    expect((await restore(2, { expectedVersion: 5, allowConsumerDomain: true })).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(1);
  });

  it('restores a sign-in change without confirming a consumer domain the current version already allows', async () => {
    rows = rows.map((r) => ({ ...r, orgYaml: ACME_GMAIL }));
    rows[1] = row(2, { orgYaml: ACME_GMAIL + 'auth:\n  providers:\n    - type: google\n      clientId: id\n      clientSecretRef: secret:GOOGLE\n' });
    expect((await restore(2)).status).toBe(200);
  });

  it('refuses restoring a new off-host LLM key until confirmed, and accumulates confirmations across checks', async () => {
    rows[1] = row(2, { orgYaml: ACME_GMAIL + OFF_HOST_LLM });
    expect(await (await restore(2)).json()).toMatchObject({ confirm: 'allowConsumerDomain' });
    const offHost = await restore(2, { expectedVersion: 5, allowConsumerDomain: true });
    expect(offHost.status).toBe(400);
    const body = await offHost.json();
    expect(body).toMatchObject({ error: 'Invalid org config', confirm: 'allowOffHostKey', issues: [{ file: 'org.yaml', path: 'llm.baseUrl' }] });
    expect(body.issues[0].message).toMatch(/gateway\.acme\.com is not api\.anthropic\.com.*then confirm to save them$/);
    // Confirming only the second brings back the first.
    expect(await (await restore(2, { expectedVersion: 5, allowOffHostKey: true })).json()).toMatchObject({ confirm: 'allowConsumerDomain' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    expect((await restore(2, { expectedVersion: 5, allowConsumerDomain: true, allowOffHostKey: true })).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(1);
  });

  it('restores an off-host LLM key the current version already sends there without confirming', async () => {
    rows = rows.map((r) => ({ ...r, orgYaml: ACME + OFF_HOST_LLM }));
    rows[1] = row(2, { orgYaml: ACME + 'branding:\n  productName: Acme Data\n' + OFF_HOST_LLM });
    expect((await restore(2)).status).toBe(200);
  });

  it("refuses restoring a version without the current llm section when the deployment's key is missing", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    rows = rows.map((r) => ({ ...r, orgYaml: ACME + OFF_HOST_LLM }));
    rows[1] = row(2);
    const res = await restore(2, { expectedVersion: 5, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'Invalid org config', issues: [{ file: 'org.yaml', path: 'llm', message: expect.stringContaining('drops the stored llm section') }] });
    expect(body.confirm).toBeUndefined();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses restoring an uploaded-image ref nobody uploaded with the file save message, whatever is confirmed', async () => {
    rows[1] = row(2, { orgYaml: ACME + 'branding:\n  logoUrl: asset:logo\n  faviconUrl: asset:favicon\n' });
    const all = { expectedVersion: 5, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true };
    const res = await restore(2, all);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Upload a logo and a favicon before using an uploaded one.' });
    expect(assetStore.getLatestBrandAssetInfo).toHaveBeenCalledWith(SINGLE_ORG_ID);

    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: LOGO });
    expect(await (await restore(2, all)).json()).toEqual({ error: 'Upload a favicon before using an uploaded one.' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: LOGO, favicon: { ...LOGO, kind: 'favicon' as const } });
    expect((await restore(2)).status).toBe(200);
  });

  it('judges image refs against the current version: one it already names is not refused', async () => {
    rows = rows.map((r) => ({ ...r, orgYaml: ACME + 'branding:\n  logoUrl: asset:logo\n' }));
    rows[1] = row(2, { orgYaml: ACME + 'branding:\n  logoUrl: asset:logo\n  productName: Acme Data\n' });
    expect((await restore(2)).status).toBe(200);
    expect(assetStore.getLatestBrandAssetInfo).not.toHaveBeenCalled();
  });

  it("doesn't run the org.yaml checks when org.yaml is unchanged", async () => {
    // The current sign-in needs a secret that can't be read right now; a knowledge-only restore still goes through.
    vi.stubEnv('NODE_ENV', 'production');
    const broken = ACME + 'auth:\n  providers:\n    - type: google\n      clientId: id\n      clientSecretRef: secret:GONE\n';
    rows = rows.map((r) => ({ ...r, orgYaml: broken }));
    expect((await restore(2)).status).toBe(200);
  });

  it("restores a pack version for an admin on the pack's domain, refusing it for others", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_TRUSTED_HEADER', 'X-Auth-Request-Email');
    // The pack's llm section reads its key from here; without it the LLM check refuses, as on file save.
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'token');
    rows[0] = row(1, { orgYaml: pack('org.yaml'), semanticYaml: pack('semantic.yaml'), knowledgeMd: pack('knowledge.md'), createdBy: 'bootstrap:pack' });
    expect(await (await restore(1)).json()).toMatchObject({ confirm: 'allowSelfLockout' });

    signIn('admin@example.com');
    expect((await restore(1)).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, 
      expect.objectContaining({ orgYaml: pack('org.yaml'), actor: 'admin@example.com', note: 'rollback to v1' }),
      5,
    );
  });
});
