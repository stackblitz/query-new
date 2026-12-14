import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parse } from 'yaml';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** LLM settings routes over a mocked store. The YAML edit and strict validation run for real. */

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
const acting = vi.hoisted(() => ({ orgId: '' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/secrets', () => ({ listOrgSecretNames: vi.fn() }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));

const { GET, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const secrets = await import('@/lib/org-config/secrets');
const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');

const PACK = join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example');
const PACK_FILES = {
  orgYaml: readFileSync(join(PACK, 'org.yaml'), 'utf8'),
  semanticYaml: readFileSync(join(PACK, 'semantic.yaml'), 'utf8'),
  knowledgeMd: readFileSync(join(PACK, 'knowledge.md'), 'utf8'),
};
const ACME_ORG_YAML = '# Acme\norg:\n  id: acme\n  allowedEmailDomains: [acme.com] # who signs in\nllm:\n  defaultModel: claude-opus-5-5 # for everyone\n';
const LLM = { provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC', models: [], defaultModel: 'claude-opus-5-5' };
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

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
  return new Request('http://localhost/api/admin/llm', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });
}

const savedOrgYaml = () => vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].orgYaml ?? '';

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  recordAuditEventBestEffort.mockClear();
  vi.unstubAllEnvs();
  // The deployment keys an env: apiKeyRef names must be set for a save.
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
  vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'bedrock-test');
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(ACME_ORG_YAML));
  vi.mocked(secrets.listOrgSecretNames)
    .mockReset()
    .mockResolvedValue(['ANTHROPIC', 'BEDROCK', 'SNOWFLAKE'].map((name) => ({ name, updatedAt: new Date('2026-11-01T00:00:00Z') })));
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, _input, expected) => ({
    id: 'new',
    version: expected + 1,
    createdAt: new Date(),
    createdBy: 'admin@acme.com',
    note: null,
  }));
  signIn('admin@acme.com');
});

describe('LLM settings routes', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => PUT(put({ expectedVersion: 4, llm: LLM }))],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('member@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET returns the stored section with its defaults and the version', async () => {
    expect(await (await GET()).json()).toEqual({
      version: 4,
      packOwned: false,
      llm: { provider: 'anthropic', models: [], defaultModel: 'claude-opus-5-5' },
      error: null,
      deploymentDefaults: true,
    });
  });

  // Only the deployment's own org has the deployment's defaults.
  it('GET tells another org it has no deployment defaults', async () => {
    acting.orgId = OTHER_ORG;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toMatchObject({ llm: null, deploymentDefaults: false });
  });

  it("refuses another org's section without an API key, though the deployment has one, and saves its own secret", async () => {
    acting.orgId = OTHER_ORG;
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: undefined } }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([{ path: 'apiKeyRef', message: expect.stringContaining('this organization has no default key') }]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await PUT(put({ expectedVersion: 4, llm: LLM }))).status).toBe(200);
  });

  // The page saves this section alone: even an unchanged stored keyless section is refused here.
  it("refuses another org's unchanged stored keyless section on this page", async () => {
    acting.orgId = OTHER_ORG;
    const keyless = { provider: 'anthropic', models: [], defaultModel: 'claude-opus-5-5' };
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML.replace(/llm:[\s\S]*$/, '')}llm:\n  provider: anthropic\n  defaultModel: claude-opus-5-5\n`));
    const res = await PUT(put({ expectedVersion: 4, llm: keyless }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0].path).toBe('apiKeyRef');
  });

  it("GET returns a pack's section as pack-owned", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_FILES.orgYaml, { createdBy: PACK_ACTOR }));
    const body = await (await GET()).json();
    expect(body.packOwned).toBe(true);
    expect(body.llm).toMatchObject({ provider: 'bedrock', inferenceProfile: 'us', defaultModel: 'claude-opus-5-5' });
    expect(body.llm.models.map((m: { id: string }) => m.id)).toEqual(['claude-opus-5-5', 'claude-fable-5']);
  });

  it('GET returns no section when nothing is stored, or the stored config has none', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toEqual({ version: null, packOwned: false, llm: null, error: null, deploymentDefaults: true });
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('org:\n  id: acme\n'));
    expect(await (await GET()).json()).toMatchObject({ version: 4, llm: null, error: null });
  });

  it('GET reads the section even when another one is invalid, and explains an invalid one', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}branding:\n  bogus: true\n`));
    expect((await (await GET()).json()).llm).toMatchObject({ defaultModel: 'claude-opus-5-5' });
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('llm:\n  provider: vertex\n  defaultModel: x\n'));
    const body = await (await GET()).json();
    expect(body.llm).toBeNull();
    expect(body.error).toContain('llm.provider');
  });

  it('PUT saves only the llm section, against the loaded version', async () => {
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, fastModel: 'claude-haiku-5-5' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5 });
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, 
      {
        orgYaml:
          '# Acme\norg:\n  id: acme\n  allowedEmailDomains: [acme.com] # who signs in\nllm:\n  provider: anthropic\n  apiKeyRef: secret:ANTHROPIC\n' +
          '  defaultModel: claude-opus-5-5 # for everyone\n  fastModel: claude-haiku-5-5\n',
        semanticYaml: '',
        knowledgeMd: 'notes',
        actor: 'admin@acme.com',
        note: 'LLM settings',
      },
      4,
    );
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'llm_settings.update' }));
  });

  it("PUT saves an edit of a pack's section, keeping everything else", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_FILES.orgYaml, { ...PACK_FILES, createdBy: PACK_ACTOR }));
    const { llm } = await (await GET()).json();
    const res = await PUT(put({ expectedVersion: 4, llm: { ...llm, fastModel: 'claude-haiku-5-5' } }));
    expect(res.status).toBe(200);
    expect(savedOrgYaml()).toBe(PACK_FILES.orgYaml.replace('fastModel: claude-haiku-4-5\n', 'fastModel: claude-haiku-5-5\n'));
    expect(parse(savedOrgYaml()).llm.fastModel).toBe('claude-haiku-5-5');
  });

  it('PUT refuses a key that is not a reference, without echoing it', async () => {
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: 'sk-ant-raw-key-123' } }));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('apiKeyRef');
    expect(text).not.toContain('sk-ant-raw-key-123');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("PUT refuses an off-Anthropic/AWS base URL without a secret: key, by the schema's rule", async () => {
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: 'env:ANTHROPIC_API_KEY', baseUrl: 'https://gateway.acme.com' } }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([expect.objectContaining({ path: 'apiKeyRef', message: expect.stringContaining('secret:NAME') })]);
  });

  it('PUT keeps a stored base URL off Anthropic and AWS with its key, and refuses any other pairing there', async () => {
    const gateway = { ...LLM, baseUrl: 'https://gateway.acme.com' };
    // Nothing stored sends a key there yet.
    let res = await PUT(put({ expectedVersion: 4, llm: gateway }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([{ path: 'baseUrl', message: expect.stringContaining('org config import') }]);

    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(
      row(`${ACME_ORG_YAML}  baseUrl: https://gateway.acme.com\n  apiKeyRef: secret:ANTHROPIC\n`),
    );
    for (const llm of [{ ...gateway, apiKeyRef: 'secret:SNOWFLAKE' }, { ...gateway, baseUrl: 'https://127.0.0.1:8443' }]) {
      expect((await PUT(put({ expectedVersion: 4, llm }))).status).toBe(400);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    res = await PUT(put({ expectedVersion: 4, llm: { ...gateway, fastModel: 'claude-haiku-5-5' } }));
    expect(res.status).toBe(200);
    // Back to first-party with any key is fine.
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: 'secret:SNOWFLAKE' } }))).status).toBe(200);
  });

  it('PUT refuses an env: key, or the deployment default, whose variable is not set here', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    for (const llm of [{ ...LLM, apiKeyRef: undefined }, { ...LLM, apiKeyRef: 'env:ANTHROPIC_API_KEY' }, { ...LLM, apiKeyRef: 'env:NOT_SET_ANYWHERE' }]) {
      const res = await PUT(put({ expectedVersion: 4, llm }));
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'apiKeyRef', message: expect.stringContaining('is not set on this deployment') }]);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: undefined } }))).status).toBe(200);
  });

  it('PUT refuses a base URL with credentials in it', async () => {
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, baseUrl: 'https://user:hunter2@api.anthropic.com' } }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.issues[0].message).toContain('username or password');
    expect(JSON.stringify(json)).not.toContain('hunter2');
  });

  it('PUT refuses a secret: key that is not an org secret', async () => {
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: 'secret:NOPE' } }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([{ path: 'apiKeyRef', message: expect.stringContaining('No org secret named "NOPE"') }]);
    // A name that only starts like a stored one is still missing.
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: 'secret:ANTHROPIC_OLD' } }))).status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await PUT(put({ expectedVersion: 4, llm: LLM }))).status).toBe(200);
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, apiKeyRef: 'env:ANTHROPIC_API_KEY' } }))).status).toBe(200);
  });

  it('PUT refuses bad bodies and a default model missing from the list', async () => {
    expect((await PUT(put('nope'))).status).toBe(400);
    expect((await PUT(put({ llm: LLM }))).status).toBe(400);
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, unknown: 1 } }))).status).toBe(400);
    const res = await PUT(put({ expectedVersion: 4, llm: { ...LLM, models: [{ id: 'claude-fable-5' }] } }));
    expect((await res.json()).issues).toEqual([{ path: 'defaultModel', message: 'Must be one of llm.models[].id' }]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("PUT refuses one provider's deployment key for the other provider", async () => {
    for (const llm of [
      { provider: 'anthropic', apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK', defaultModel: 'claude-opus-5-5' },
      { provider: 'bedrock', apiKeyRef: 'env:ANTHROPIC_API_KEY', defaultModel: 'claude-opus-5-5' },
    ]) {
      const res = await PUT(put({ expectedVersion: 4, llm }));
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'apiKeyRef', message: expect.stringContaining("deployment's") }]);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await PUT(put({ expectedVersion: 4, llm: { provider: 'bedrock', apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK', defaultModel: 'claude-opus-5-5' } }))).status).toBe(200);
  });

  it('PUT refuses a default model the provider cannot serve', async () => {
    const BEDROCK = { provider: 'bedrock', apiKeyRef: 'secret:BEDROCK', defaultModel: 'claude-fable-5' };
    for (const llm of [{ ...BEDROCK, models: [] }, { ...BEDROCK, models: [{ id: 'claude-fable-5' }] }]) {
      const res = await PUT(put({ expectedVersion: 4, llm }));
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'defaultModel', message: expect.stringContaining('without a Bedrock project') }]);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    // With its project it runs, switched off or not (the default runs regardless); off Bedrock it needs none.
    const pinned = { ...BEDROCK, models: [{ id: 'claude-fable-5', enabled: false, workspaceId: 'proj_1' }] };
    expect((await PUT(put({ expectedVersion: 4, llm: pinned }))).status).toBe(200);
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, defaultModel: 'claude-fable-5' } }))).status).toBe(200);
  });

  it('PUT refuses a fast or judge model the provider cannot serve, listed or not', async () => {
    const BEDROCK = { provider: 'bedrock', apiKeyRef: 'secret:BEDROCK', defaultModel: 'claude-opus-5-5' };
    for (const setting of ['fastModel', 'judgeModel']) {
      for (const models of [[], [{ id: 'claude-opus-5-5' }, { id: 'claude-fable-5', enabled: false }]]) {
        const res = await PUT(put({ expectedVersion: 4, llm: { ...BEDROCK, models, [setting]: 'claude-fable-5' } }));
        expect(res.status).toBe(400);
        expect((await res.json()).issues).toEqual([{ path: setting, message: expect.stringContaining('without a Bedrock project') }]);
      }
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    // With its project it runs, switched off or not; off Bedrock it needs none.
    const pinned = [{ id: 'claude-opus-5-5' }, { id: 'claude-fable-5', enabled: false, workspaceId: 'proj_1' }];
    expect((await PUT(put({ expectedVersion: 4, llm: { ...BEDROCK, models: pinned, fastModel: 'claude-fable-5', judgeModel: 'claude-fable-5' } }))).status).toBe(200);
    expect((await PUT(put({ expectedVersion: 4, llm: { ...LLM, judgeModel: 'claude-fable-5' } }))).status).toBe(200);
  });

  it("PUT finds a dated fast or judge model's project under its bare id, as the runtime does", async () => {
    const models = [{ id: 'claude-opus-5-5' }, { id: 'claude-fable-5', workspaceId: 'proj_1' }];
    const llm = { provider: 'bedrock', apiKeyRef: 'secret:BEDROCK', models, defaultModel: 'claude-opus-5-5', fastModel: 'claude-fable-5-20260101', judgeModel: 'anthropic.claude-fable-5' };
    expect((await PUT(put({ expectedVersion: 4, llm }))).status).toBe(200);
    // A model listed under its bare id without a project can't run; one naming
    // a catalog id exactly takes that entry's project, as the runtime does.
    const unpinned = { ...llm, models: [{ id: 'claude-opus-5-5' }, { id: 'claude-fable-5' }, { id: 'claude-fable-5-20260101', workspaceId: 'proj_1' }] };
    const res = await PUT(put({ expectedVersion: 4, llm: unpinned }));
    expect((await res.json()).issues).toEqual([{ path: 'judgeModel', message: expect.stringContaining('without a Bedrock project') }]);
  });

  it("PUT refuses pack edits every client build would reject, and keeps a valid one", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_FILES.orgYaml, { ...PACK_FILES, createdBy: PACK_ACTOR }));
    const { llm } = await (await GET()).json();
    const { inferenceProfile: _cleared, ...noProfile } = llm;
    for (const [edit, path, message] of [
      // Profile cleared, base URL still on bedrock-runtime.
      [noProfile, 'baseUrl', 'llm.baseUrl points at bedrock-runtime'],
      [{ ...llm, baseUrl: 'https://bedrock-mantle.us-east-1.api.aws/anthropic' }, 'inferenceProfile', 'llm.inferenceProfile=us needs the bedrock-runtime endpoint'],
      [{ ...llm, baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1' }, 'baseUrl', 'llm.baseUrl must NOT include the /v1/messages suffix'],
      // Host case and a fragment don't hide them.
      [{ ...noProfile, baseUrl: 'https://Bedrock-Runtime.us-east-1.amazonaws.com/anthropic' }, 'baseUrl', 'llm.baseUrl points at bedrock-runtime'],
      [{ ...llm, baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1#x' }, 'baseUrl', 'llm.baseUrl must NOT include the /v1/messages suffix'],
      [{ ...llm, baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic#x' }, 'baseUrl', 'must not include a query or fragment'],
    ]) {
      const res = await PUT(put({ expectedVersion: 4, llm: edit }));
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path, message: expect.stringContaining(message) }]);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await PUT(put({ expectedVersion: 4, llm }))).status).toBe(200);
  });

  it("PUT refuses switching a Bedrock pack to Anthropic while its base URL is still Bedrock's", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(PACK_FILES.orgYaml, { ...PACK_FILES, createdBy: PACK_ACTOR }));
    const { llm } = await (await GET()).json();
    for (const baseUrl of [llm.baseUrl, 'https://bedrock-mantle.us-east-1.api.aws/anthropic', 'https://Bedrock-Runtime.US-EAST-1.amazonaws.com/anthropic']) {
      const res = await PUT(put({ expectedVersion: 4, llm: { ...llm, provider: 'anthropic', baseUrl } }));
      expect(res.status, baseUrl).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'baseUrl', message: expect.stringContaining('a Bedrock endpoint, but llm.provider is anthropic') }]);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    const { baseUrl: _cleared, ...noBaseUrl } = llm;
    expect((await PUT(put({ expectedVersion: 4, llm: { ...noBaseUrl, provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC' } }))).status).toBe(200);
  });

  it("PUT refuses Bedrock with the Anthropic API's base URL, which would get the AWS token", async () => {
    for (const baseUrl of ['https://api.anthropic.com', 'https://API.Anthropic.com/']) {
      const res = await PUT(put({ expectedVersion: 4, llm: { provider: 'bedrock', baseUrl, models: [], defaultModel: 'claude-opus-5-5' } }));
      expect(res.status, baseUrl).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'baseUrl', message: expect.stringContaining('the Anthropic API endpoint, but llm.provider is bedrock') }]);
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await PUT(put({ expectedVersion: 4, llm: { provider: 'bedrock', models: [], defaultModel: 'claude-opus-5-5' } }))).status).toBe(200);
  });

  it('PUT refuses when nothing is stored, the version moved on, a save raced it, or the schema differs', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValueOnce(null);
    const empty = await PUT(put({ expectedVersion: 4, llm: LLM }));
    expect(empty.status).toBe(409);
    expect((await empty.json()).error).toBe(
      'No org config is saved yet. Save Settings → Admin → Company & sign-in first, then edit the LLM settings here.',
    );
    expect((await PUT(put({ expectedVersion: 3, llm: LLM }))).status).toBe(409);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValueOnce(row(ACME_ORG_YAML, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    expect((await PUT(put({ expectedVersion: 4, llm: LLM }))).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValueOnce(null);
    const raced = await PUT(put({ expectedVersion: 4, llm: LLM }));
    expect(raced.status).toBe(409);
    expect((await raced.json()).error).toContain('saved by someone else');
  });

  it('PUT validates the whole config strictly, not just the section', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}branding:\n  bogus: true\n`));
    const res = await PUT(put({ expectedVersion: 4, llm: LLM }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid org config');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT refuses a stored org.yaml it cannot edit', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('- not a mapping\n'));
    const res = await PUT(put({ expectedVersion: 4, llm: LLM }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("isn't a mapping");
  });
});
