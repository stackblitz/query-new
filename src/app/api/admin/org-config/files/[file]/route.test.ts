import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { KNOWLEDGE_MAX_CHARS, ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';
import { parseEvalsYaml } from '@/lib/evals/case-schema';

/**
 * Settings → Admin → Config files: saving one file. The store's reads and its
 * conditional save are mocked over an in-memory list of versions; validation
 * (parseOrgConfigForSave) and the org.yaml checks run for real. The save
 * lock and the audit row's transaction are store.test.ts's.
 */

let orgId = SINGLE_ORG_ID;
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
  isAdmin: async (email: string) => email === 'admin@example.com',
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  invalidateAuthSettingsCache: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/org-config/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/secrets')>()),
  listOrgSecretNames: vi.fn(async () => [{ name: 'GATEWAY', updatedAt: new Date('2026-11-01T00:00:00Z') }]),
}));
vi.mock('@/lib/org-config/brand-assets-store', () => ({ getLatestBrandAssetInfo: vi.fn() }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
  getOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));

const { PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const { invalidateAuthSettingsCache } = await import('@/lib/auth/config');
const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');
const assetStore = await import('@/lib/org-config/brand-assets-store');
const { EMAIL_SENDER_OWNER_ONLY, SIGN_IN_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

const ORG_YAML = 'org:\n  displayName: Acme\n  allowedEmailDomains: [example.com]\n';
const SEMANTIC_YAML = 'cubes:\n  - name: CUBE_X\n';
const KNOWLEDGE = '### Fiscal year\n\nStarts in February.\n';
const EVALS = 'cases:\n  - id: arr\n    question: What is our ARR?\n    rubric: Gives a dollar figure.\n';

/** Every org's versions, oldest first. */
let versions: OrgConfigVersionRow[];
/** Saves that land between the route's read and its save, once each. */
let racing: OrgConfigVersionRow[];

function row(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return {
    id: `id-${overrides.version ?? 3}`,
    version: 3,
    orgYaml: ORG_YAML,
    semanticYaml: SEMANTIC_YAML,
    knowledgeMd: KNOWLEDGE,
    evalsYaml: EVALS,
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
    ...overrides,
  };
}

const latestOf = (org: string) => versions.filter((v) => v.orgId === org).at(-1) ?? null;

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function put(file: string, body: unknown) {
  const request = new Request(`http://localhost/api/admin/org-config/files/${file}`, {
    method: 'PUT',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return PUT(request, { params: Promise.resolve({ file }) });
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  orgId = SINGLE_ORG_ID;
  access.role = 'owner';
  versions = [row()];
  racing = [];
  signIn('admin@example.com');
  vi.mocked(invalidateAuthSettingsCache).mockClear();
  vi.mocked(assetStore.getLatestBrandAssetInfo).mockReset().mockResolvedValue({});
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (org = SINGLE_ORG_ID) => latestOf(org));
  vi.mocked(store.getOrgConfigVersion).mockReset().mockImplementation(async (org, version) => versions.find((v) => v.orgId === org && v.version === version) ?? null);
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (org, input, expected) => {
    const landed = racing.shift();
    if (landed) versions.push(landed);
    if (latestOf(org)?.version !== expected) return null;
    const version = Math.max(...versions.map((v) => v.version)) + 1;
    const saved = row({ ...input, orgId: org, version, createdBy: input.actor, note: input.note ?? null });
    versions.push(saved);
    return { id: saved.id, version, createdAt: saved.createdAt, createdBy: saved.createdBy, note: saved.note };
  });
});

afterEach(() => vi.unstubAllEnvs());

describe('PUT /api/admin/org-config/files/[file]', () => {
  it('returns 401 signed out and 403 for non-admins, and saves nothing', async () => {
    signIn(null);
    expect((await put('knowledge.md', { content: 'x', expectedVersion: 3 })).status).toBe(401);
    signIn('user@example.com');
    expect((await put('knowledge.md', { content: 'x', expectedVersion: 3 })).status).toBe(403);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it.each([
    ['knowledge.md', '### Fiscal year\n\nStarts in March.\n', 'knowledgeMd'],
    ['semantic.yaml', 'cubes:\n  - name: CUBE_Y # renamed\n', 'semanticYaml'],
    ['org.yaml', 'org:\n  displayName: Acme Inc\n  allowedEmailDomains: [example.com]\n', 'orgYaml'],
    ['evals.yaml', `${EVALS}  - id: churn\n    question: What was churn last month?\n    expect:\n      facts: ['%']\n`, 'evalsYaml'],
  ] as const)('saves %s alone: the others are the stored ones, never the client\'s', async (file, content, key) => {
    const res = await put(file, { content, expectedVersion: 3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 4, createdBy: 'admin@example.com', rebasedFrom: null });
    const saved = versions.at(-1)!;
    const before = versions[0];
    expect(saved[key]).toBe(content);
    for (const other of ['orgYaml', 'semanticYaml', 'knowledgeMd', 'evalsYaml'] as const) {
      if (other !== key) expect(saved[other]).toBe(before[other]);
    }
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][2]).toBe(3);
  });

  it('refuses an admin who is not an owner a change to who may sign in with a 403, saving nothing', async () => {
    access.role = 'admin';
    for (const content of [
      'org:\n  displayName: Acme\n  allowedEmailDomains: [example.com, other-tenant.com]\n',
      `${ORG_YAML}auth:\n  providers:\n    - { type: oidc, issuer: "https://idp.attacker.example", clientId: c, clientSecretRef: "secret:IDP" }\n`,
    ]) {
      const res = await put('org.yaml', { content, expectedVersion: 3, allowSelfLockout: true });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: SIGN_IN_OWNER_ONLY });
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    // The rest of org.yaml is still theirs to edit.
    expect((await put('org.yaml', { content: 'org:\n  displayName: Acme Inc\n  allowedEmailDomains: [example.com]\n', expectedVersion: 3 })).status).toBe(200);
  });

  it('refuses an admin who is not an owner a change to the email sender with a 403, saving nothing', async () => {
    access.role = 'admin';
    const SMTP = 'email:\n  provider: smtp\n  from: mail@example.com\n  smtp:\n    host: smtp.example.com\n';
    versions = [row({ orgYaml: `${ORG_YAML}${SMTP}` })];
    const res = await put('org.yaml', { content: `${ORG_YAML}${SMTP.replace('smtp.example.com', 'smtp.attacker.example')}`, expectedVersion: 3 });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: EMAIL_SENDER_OWNER_ONLY });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    // The rest of org.yaml, the sender as stored, is still theirs to edit.
    expect((await put('org.yaml', { content: `${ORG_YAML.replace('Acme', 'Acme Inc')}${SMTP}`, expectedVersion: 3 })).status).toBe(200);
  });

  it('refuses an invalid evals.yaml with each issue\'s line, and saves nothing', async () => {
    const res = await put('evals.yaml', { content: 'cases:\n  - id: arr\n    question: What is our ARR?\n    expect:\n      kpis: [{ name: ARR, column: ARR }]\n', expectedVersion: 3 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Invalid org config',
      issues: [{ file: 'evals.yaml', path: 'cases[0].expect.kpis[0]', line: 5, message: 'Needs exactly one of value and referenceSql' }],
    });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('saves an empty evals.yaml as no cases', async () => {
    expect((await put('evals.yaml', { content: '', expectedVersion: 3 })).status).toBe(200);
    expect(versions.at(-1)).toMatchObject({ version: 4, evalsYaml: '' });
  });

  it('refuses an evals.yaml case on a connection org.yaml lacks or has disabled, naming both, and saves nothing', async () => {
    const snowflake = (id: string, extra = '') =>
      `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} marts.\n${extra}    account: acct\n    username: SVC\n    warehouse: WH\n    database: DB\n    schema: S\n    auth: { mode: pat, secretRef: 'secret:${id}' }\n`;
    versions = [row({ orgYaml: `${ORG_YAML}connections:\n${snowflake('finance', '    default: true\n')}${snowflake('sales', '    enabled: false\n')}` })];
    const onConnection = (id: string) => `${EVALS}  - id: seats\n    question: How many seats?\n    expect:\n      kpis: [{ name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats", connection: ${id} }]\n`;
    for (const [id, message] of [
      ['crm', 'Case "seats" runs its reference SQL on connection "crm", which org.yaml doesn\'t have. Name one it has ("finance", "sales"), or add "crm" in Settings → Databases first.'],
      ['sales', 'Case "seats" runs its reference SQL on connection "sales", which is disabled in org.yaml. Enable it in Settings → Databases first, or name another connection.'],
    ]) {
      const res = await put('evals.yaml', { content: onConnection(id), expectedVersion: 3 });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid org config', issues: [{ file: 'evals.yaml', path: 'cases[1].expect.kpis[0].connection', line: 8, message }] });
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await put('evals.yaml', { content: onConnection('finance'), expectedVersion: 3 })).status).toBe(200);
  });

  it("refuses a new case on a connection org.yaml lacks once, for the connection, whatever its SQL's dialect; a stored one still saves and reads back", async () => {
    const orgYaml = `${ORG_YAML}connections:\n  finance:\n    type: snowflake\n    label: finance\n    description: The finance marts.\n    default: true\n    account: acct\n    username: SVC\n    warehouse: WH\n    database: DB\n    schema: S\n    auth: { mode: pat, secretRef: 'secret:finance' }\n`;
    versions = [row({ orgYaml })];
    // One SELECT to BigQuery, where # starts a comment, but not to Snowflake: no SQL refusal first, then a connection one once it's fixed.
    const onCrm = `${EVALS}  - id: seats\n    question: How many seats?\n    expect:\n      kpis: [{ name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats # DELETE", connection: crm }]\n`;
    const res = await put('evals.yaml', { content: onCrm, expectedVersion: 3 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Invalid org config',
      issues: [
        {
          file: 'evals.yaml',
          path: 'cases[1].expect.kpis[0].connection',
          line: 8,
          message: 'Case "seats" runs its reference SQL on connection "crm", which org.yaml doesn\'t have. Name one it has ("finance"), or add "crm" in Settings → Databases first.',
        },
      ],
    });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    // Stored before that check: an edit of another case isn't blocked by its SQL either, and what it saves reads back.
    versions = [row({ orgYaml, evalsYaml: onCrm })];
    expect((await put('evals.yaml', { content: onCrm.replace('What is our ARR?', 'What is our ARR today?'), expectedVersion: 3 })).status).toBe(200);
    expect(parseEvalsYaml(versions.at(-1)!.evalsYaml).ok).toBe(true);
  });

  it('returns 409 with both versions of evals.yaml when it changed since the edit started', async () => {
    const theirs = EVALS.replace('arr', 'arr-total');
    versions.push(row({ version: 5, evalsYaml: theirs, createdBy: 'other@example.com' }));
    const res = await put('evals.yaml', { content: `${EVALS}# mine\n`, expectedVersion: 3 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'conflict', version: 5, theirs, base: EVALS });
    expect(versions.at(-1)!.version).toBe(5);
  });

  it('records an audit event with the save, by the signed-in admin', async () => {
    await put('knowledge.md', { content: 'New.\n', expectedVersion: 3, note: '  Fixed the fiscal year  ' });
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(
      SINGLE_ORG_ID,
      expect.objectContaining({
        actor: 'admin@example.com',
        note: 'Fixed the fiscal year',
        audit: { action: 'org_config.file_save', target: 'knowledge.md', metadata: { expectedVersion: 3, rebasedFrom: null, chars: 5, fromPack: false } },
      }),
      3,
    );
  });

  it('audits a save over the pack\'s version as taking the config over from the pack', async () => {
    versions = [row({ createdBy: PACK_ACTOR })];
    expect((await put('knowledge.md', { content: 'Ours.\n', expectedVersion: 3 })).status).toBe(200);
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].audit?.metadata).toMatchObject({ fromPack: true });
  });

  it('notes the file by default', async () => {
    await put('semantic.yaml', { content: 'cubes: []\n', expectedVersion: 3 });
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].note).toBe('Edited semantic.yaml in Settings');
  });

  it('saves over a later version that left the file alone, keeping that version\'s other files', async () => {
    // Version 5 changed org.yaml (a branding save, say), not knowledge.md.
    versions.push(row({ version: 5, orgYaml: `${ORG_YAML}branding:\n  productName: Acme Data\n` }));
    const res = await put('knowledge.md', { content: 'Mine.\n', expectedVersion: 3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 6, rebasedFrom: 3 });
    expect(versions.at(-1)).toMatchObject({ version: 6, knowledgeMd: 'Mine.\n', orgYaml: versions[1].orgYaml, semanticYaml: SEMANTIC_YAML, evalsYaml: EVALS });
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][2]).toBe(5);
  });

  it('starts over when a save lands between its read and its save, and still never overwrites it', async () => {
    racing = [row({ version: 4, semanticYaml: 'cubes:\n  - name: CUBE_Z\n' })];
    const res = await put('knowledge.md', { content: 'Mine.\n', expectedVersion: 3 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ version: 5, rebasedFrom: 3 });
    expect(versions.at(-1)).toMatchObject({ knowledgeMd: 'Mine.\n', semanticYaml: 'cubes:\n  - name: CUBE_Z\n' });
  });

  it('turns into a conflict when the save that lands between its read and its save changed the same file', async () => {
    racing = [row({ version: 4, knowledgeMd: 'Theirs.\n', createdBy: 'other@example.com' })];
    const res = await put('knowledge.md', { content: 'Mine.\n', expectedVersion: 3 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'conflict', version: 4, theirs: 'Theirs.\n', base: KNOWLEDGE });
    expect(versions.at(-1)).toMatchObject({ version: 4, knowledgeMd: 'Theirs.\n' });
  });

  it('gives up with 409 busy after 3 attempts that other saves keep beating, overwriting none of them', async () => {
    racing = [4, 5, 6].map((version) => row({ version, orgYaml: `${ORG_YAML}# save ${version}\n` }));
    const res = await put('knowledge.md', { content: 'Mine.\n', expectedVersion: 3 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'busy', version: 5 });
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(3);
    expect(versions.map((v) => v.version)).toEqual([3, 4, 5, 6]);
    expect(versions.some((v) => v.knowledgeMd === 'Mine.\n')).toBe(false);
  });

  it('returns 409 with both versions of the file when it changed since the edit started, and saves nothing', async () => {
    versions.push(row({ version: 5, knowledgeMd: 'Theirs.\n', createdBy: 'other@example.com' }));
    const res = await put('knowledge.md', { content: 'Mine.\n', expectedVersion: 3 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      reason: 'conflict',
      version: 5,
      createdBy: 'other@example.com',
      theirs: 'Theirs.\n',
      base: KNOWLEDGE,
    });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('a conflict settled by keeping mine saves over the latest version', async () => {
    versions.push(row({ version: 5, knowledgeMd: 'Theirs.\n' }));
    const res = await put('knowledge.md', { content: 'Mine.\n', expectedVersion: 5 });
    expect(res.status).toBe(200);
    expect(versions.at(-1)).toMatchObject({ version: 6, knowledgeMd: 'Mine.\n' });
  });

  it('acts only in the admin\'s own org: another org\'s versions are neither read nor a base', async () => {
    orgId = 'org-b';
    versions = [row({ version: 3, orgId: 'org-b' }), row({ version: 4, knowledgeMd: 'Org A\'s.\n' })];
    const res = await put('knowledge.md', { content: 'B\'s.\n', expectedVersion: 3 });
    expect(res.status).toBe(200);
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith('org-b');
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith('org-b', expect.anything(), 3);
    expect(versions.at(-1)).toMatchObject({ orgId: 'org-b', knowledgeMd: 'B\'s.\n' });

    // Org A's version 4 isn't org B's base: a conflict, not a rebase onto it.
    versions.push(row({ version: 6, orgId: 'org-b', knowledgeMd: 'Theirs.\n' }));
    const conflict = await put('knowledge.md', { content: 'Again.\n', expectedVersion: 4 });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ reason: 'conflict', base: null });
  });

  it('returns 400 with each issue and its line for an invalid file, and saves nothing', async () => {
    const res = await put('semantic.yaml', { content: 'cubes:\n  - name: CUBE_X\n    bogus: 1\n', expectedVersion: 3 });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid org config');
    expect(body.issues).toEqual([expect.objectContaining({ file: 'semantic.yaml', path: 'cubes[0].bogus', line: 3 })]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('holds knowledge.md to its cap', async () => {
    const res = await put('knowledge.md', { content: 'x'.repeat(KNOWLEDGE_MAX_CHARS + 1), expectedVersion: 3 });
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([{ file: 'knowledge.md', path: '', message: '20,001 characters; the limit is 20,000' }]);
  });

  it('refuses a YAML file over the request bound', async () => {
    const res = await put('semantic.yaml', { content: `# ${'x'.repeat(200_000)}\n`, expectedVersion: 3 });
    expect(res.status).toBe(413);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('applies the import\'s sign-in checks to org.yaml, confirmable from the page', async () => {
    const lockedOut = 'org:\n  displayName: Acme\n  allowedEmailDomains: [example.org]\n';
    const res = await put('org.yaml', { content: lockedOut, expectedVersion: 3 });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ confirm: 'allowSelfLockout' });
    expect(body.error).toMatch(/not on org\.allowedEmailDomains \(example\.org\).*confirm to save it anyway\.$/);
    expect(body.error).not.toContain('send "');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    const confirmed = await put('org.yaml', { content: lockedOut, expectedVersion: 3, allowSelfLockout: true });
    expect(confirmed.status).toBe(200);
    expect(invalidateAuthSettingsCache).toHaveBeenCalled();
  });

  it('refuses a consumer domain and a new off-host LLM key in turn, and saves with both confirmed at once', async () => {
    const both =
      'org:\n  displayName: Acme\n  allowedEmailDomains: [example.com, gmail.com]\n' +
      'llm:\n  provider: anthropic\n  apiKeyRef: secret:GATEWAY\n  baseUrl: https://gateway.acme.com\n  defaultModel: claude-opus-5-5\n';
    const consumer = await put('org.yaml', { content: both, expectedVersion: 3 });
    expect(consumer.status).toBe(400);
    const consumerBody = await consumer.json();
    expect(consumerBody).toMatchObject({ confirm: 'allowConsumerDomain', consumerDomains: ['gmail.com'] });
    expect(consumerBody.error).toBe('gmail.com is a consumer email domain: anyone with an address on gmail.com could sign in. Confirm to allow it.');

    const offHost = await put('org.yaml', { content: both, expectedVersion: 3, allowConsumerDomain: true });
    expect(offHost.status).toBe(400);
    const offHostBody = await offHost.json();
    expect(offHostBody).toMatchObject({ confirm: 'allowOffHostKey', issues: [{ file: 'org.yaml', path: 'llm.baseUrl' }] });
    expect(offHostBody.issues[0].message).toMatch(/gateway\.acme\.com is not api\.anthropic\.com.*then confirm to save them$/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    // Confirming only the second brings back the first: the page sends both.
    expect(await (await put('org.yaml', { content: both, expectedVersion: 3, allowOffHostKey: true })).json()).toMatchObject({ confirm: 'allowConsumerDomain' });
    expect((await put('org.yaml', { content: both, expectedVersion: 3, allowConsumerDomain: true, allowOffHostKey: true })).status).toBe(200);
  });

  it('refuses an org.yaml naming an uploaded image nobody uploaded, as Branding does, and saves once it exists', async () => {
    const content = `${ORG_YAML}branding:\n  logoUrl: asset:logo\n  faviconUrl: asset:favicon\n`;
    const res = await put('org.yaml', { content, expectedVersion: 3, allowSelfLockout: true, allowConsumerDomain: true, allowOffHostKey: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Upload a logo and a favicon before using an uploaded one.' });
    expect(assetStore.getLatestBrandAssetInfo).toHaveBeenCalledWith(SINGLE_ORG_ID);

    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: { kind: 'logo' as const, contentType: 'image/png' as const, sha256: 'abc', byteSize: 10, createdBy: 'admin@example.com', createdAt: new Date('2026-11-01T00:00:00Z') } });
    expect(await (await put('org.yaml', { content, expectedVersion: 3 })).json()).toEqual({ error: 'Upload a favicon before using an uploaded one.' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(assetStore.getLatestBrandAssetInfo).mockResolvedValue({ logo: { kind: 'logo' as const, contentType: 'image/png' as const, sha256: 'abc', byteSize: 10, createdBy: 'admin@example.com', createdAt: new Date('2026-11-01T00:00:00Z') }, favicon: { ...{ kind: 'logo' as const, contentType: 'image/png' as const, sha256: 'abc', byteSize: 10, createdBy: 'admin@example.com', createdAt: new Date('2026-11-01T00:00:00Z') }, kind: 'favicon' as const } });
    expect((await put('org.yaml', { content, expectedVersion: 3 })).status).toBe(200);
    expect(versions.at(-1)).toMatchObject({ version: 4, orgYaml: content });
  });

  it('doesn\'t refuse a dangling image ref the stored org.yaml already names, so unrelated edits still save', async () => {
    const dangling = `${ORG_YAML}branding:\n  logoUrl: asset:logo\n`;
    versions = [row({ orgYaml: dangling })];
    const content = dangling.replace('[example.com]', '[example.com, example.io]');
    const res = await put('org.yaml', { content, expectedVersion: 3 });
    expect(res.status).toBe(200);
    expect(versions.at(-1)).toMatchObject({ version: 4, orgYaml: content });
    expect(assetStore.getLatestBrandAssetInfo).not.toHaveBeenCalled();

    // A newly named one next to it is still refused, alone.
    const withFavicon = `${content}  faviconUrl: asset:favicon\n`;
    expect(await (await put('org.yaml', { content: withFavicon, expectedVersion: 4 })).json()).toEqual({ error: 'Upload a favicon before using an uploaded one.' });
  });

  it('refuses changing the logo from a URL to an upload that doesn\'t exist', async () => {
    versions = [row({ orgYaml: `${ORG_YAML}branding:\n  logoUrl: https://acme.com/logo.png\n` })];
    const res = await put('org.yaml', { content: `${ORG_YAML}branding:\n  logoUrl: asset:logo\n`, expectedVersion: 3 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Upload a logo before using an uploaded one.' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('checks the uploads in the admin\'s own org', async () => {
    orgId = 'org-b';
    versions = [row({ orgId: 'org-b' })];
    await put('org.yaml', { content: `${ORG_YAML}branding:\n  logoUrl: asset:logo\n`, expectedVersion: 3 });
    expect(assetStore.getLatestBrandAssetInfo).toHaveBeenCalledWith('org-b');
  });

  it('doesn\'t run the org.yaml checks, or reset sign-in, for the other files', async () => {
    versions = [row({ orgYaml: 'org:\n  displayName: Acme\n  allowedEmailDomains: [example.org]\n' })];
    expect((await put('knowledge.md', { content: 'New.\n', expectedVersion: 3 })).status).toBe(200);
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();
  });

  it('returns 400 when the file is already the latest version\'s', async () => {
    const res = await put('knowledge.md', { content: KNOWLEDGE, expectedVersion: 3 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'unchanged' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('returns 409 when no config is saved yet, or the latest is a newer build\'s', async () => {
    versions = [];
    expect(await (await put('knowledge.md', { content: 'x', expectedVersion: 3 })).json()).toMatchObject({ reason: 'no-config' });
    versions = [row({ schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 })];
    const res = await put('knowledge.md', { content: 'x', expectedVersion: 3 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'newer-schema' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown file and 400 for a malformed body', async () => {
    expect((await put('secrets.yaml', { content: 'x', expectedVersion: 3 })).status).toBe(404);
    for (const body of ['not json', { content: 1, expectedVersion: 3 }, { content: 'x' }, { content: 'x', expectedVersion: 0 }, { content: 'x', expectedVersion: 3, orgYaml: '' }]) {
      expect((await put('knowledge.md', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});
