import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import { ACME_MANIFEST, acmeWarehouse } from './__fixtures__/acme';

/**
 * The drafter end to end over Acme's fixture warehouse, with the database,
 * warehouse login, GitHub and the LLM stubbed: what it stores, what it reads,
 * and that it never writes the org config.
 */

vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ connectWarehouse: vi.fn(), getConnectionCredentials: vi.fn(), OtherEngineConnectionError: class OtherEngineConnectionError extends Error {} }));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connections')>()),
  getConnection: vi.fn(),
  getDefaultConnection: vi.fn(),
}));
vi.mock('@/lib/warehouse/connection-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connection-state')>()),
  defaultSchemaRefreshTarget: vi.fn(async () => ({ connectionId: 'warehouse', fingerprint: 'fp-default' })),
  recordSchemaRefresh: vi.fn(async () => {}),
}));
vi.mock('@/lib/warehouse/adapters/snowflake', async () => {
  const { collectWarehouseMetadata } = await import('./collect');
  return { pooledSnowflakeClient: vi.fn(() => ({ snapshot: (options: object) => collectWarehouseMetadata(acmeWarehouse().run, options) })) };
});
vi.mock('./store', () => ({
  insertRunningDraft: vi.fn(),
  getRunningDraftId: vi.fn(),
  updateDraftProgress: vi.fn(async () => {}),
  completeDraft: vi.fn(async () => {}),
  failDraft: vi.fn(async () => {}),
}));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
  seedOrgConfigIfEmpty: vi.fn(),
}));
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: vi.fn() }));
vi.mock('@/lib/agent/tools/github', () => ({ executeGetDbtFile: vi.fn() }));
vi.mock('@/lib/db/usage-recorder', () => ({ recordClaudeCall: vi.fn(async () => {}) }));
vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  getLlmProviderConfig: vi.fn(),
  buildAnthropicClient: vi.fn(),
}));

const { runOrgConfigDraft, startOrgConfigDraft } = await import('./run');
const store = await import('./store');
const configStore = await import('@/lib/org-config/store');
const { connectWarehouse, getConnectionCredentials, OtherEngineConnectionError } = await import('@/lib/warehouse/adapters/snowflake/resolve');
const { ConnectionUnavailableError, getConnection, getDefaultConnection } = await import('@/lib/warehouse/connections');
const { pooledSnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake');
const { introspectionSnapshot } = await import('@/lib/warehouse/snapshot');
const { defaultSchemaRefreshTarget, recordSchemaRefresh } = await import('@/lib/warehouse/connection-state');
const { getOrgSection } = await import('@/lib/org-config/current');
const { executeGetDbtFile } = await import('@/lib/agent/tools/github');
const { recordClaudeCall } = await import('@/lib/db/usage-recorder');
const providerConfig = await import('@/lib/agent/provider-config');

const DBT_REPO_ENV = process.env.GITHUB_DBT_REPO;
const ACTOR = { email: 'admin@acme.com', profileId: 'p-1', orgId: SINGLE_ORG_ID };
const ANSWER = {
  cubes: [{ name: 'ANALYTICS.MARTS.SV_REVENUE', requiredFilters: [{ column: 'CURRENCY', values: ['USD'] }] }],
  metrics: [{ name: 'ACTIVE_CUSTOMERS', kind: 'level' }],
  routingRules: [{ when: 'orders', prefer: 'MARTS.FCT_ORDERS' }],
  knowledge: '# Acme Bikes\n\nSells and rents bikes (unconfirmed).',
};
const create = vi.fn();
const DBT = { enabled: true, repo: 'acme/dbt', root: 'transform/', tokenRef: 'secret:github-token', metricsDocCoreSections: [], metricsDocCovers: [] };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(connectWarehouse).mockResolvedValue({} as never);
  vi.mocked(configStore.getLatestOrgConfigVersion).mockResolvedValue(null);
  vi.mocked(getOrgSection).mockResolvedValue(undefined);
  vi.mocked(providerConfig.getLlmProviderConfig).mockResolvedValue({ provider: 'anthropic', baseURL: undefined, inferenceProfile: undefined, apiKeyRef: 'env:ANTHROPIC_API_KEY', source: 'env', orgId: SINGLE_ORG_ID, models: [], defaultModel: 'claude-opus-5-5', fastModel: 'claude-haiku-5-5', judgeModel: 'claude-sonnet-4-6' });
  vi.mocked(providerConfig.buildAnthropicClient).mockResolvedValue({ messages: { create } } as never);
  create.mockResolvedValue({
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: JSON.stringify(ANSWER) }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 50 },
  });
  vi.stubEnv('GITHUB_DBT_REPO', '');
  vi.stubEnv('ORG_CONFIG_PACK', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// The stubbed env must not outlive this file's tests.
afterAll(() => {
  expect(process.env.GITHUB_DBT_REPO).toBe(DBT_REPO_ENV);
});

function stored() {
  expect(store.failDraft).not.toHaveBeenCalled();
  expect(store.completeDraft).toHaveBeenCalledTimes(1);
  return vi.mocked(store.completeDraft).mock.calls[0][2];
}

describe('runOrgConfigDraft', () => {
  it('stores a validated draft of Acme, with annotations and the metadata, and never saves the org config', async () => {
    await runOrgConfigDraft('d-1', ACTOR);
    const result = stored();
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    expect(result.files.orgYaml).toContain('answerSurface:');
    expect(result.files.semanticYaml).toContain('requiredFilters:');
    expect(result.files.knowledgeMd).toBe('# Acme Bikes\n\nSells and rents bikes (unconfirmed).\n');
    expect(result.baseVersion).toBeNull();
    expect(result.metadata.database).toBe('ANALYTICS');
    expect(result.annotations.items.some((a) => a.source === 'llm')).toBe(true);
    expect(result.annotations.notes).toContain('No dbt integration is configured, so no dbt manifest was read.');
    expect(result.source).toEqual({ warehouse: 'ANALYTICS', manifest: null });

    expect(connectWarehouse).toHaveBeenCalledWith({ purpose: 'onboarding', orgId: SINGLE_ORG_ID, requesterId: 'p-1', ownerId: 'p-1' }, 'warehouse');
    expect(recordClaudeCall).toHaveBeenCalledWith({ userId: 'p-1', orgId: SINGLE_ORG_ID, source: 'onboarding_drafter', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 50 } });
    expect(vi.mocked(store.updateDraftProgress).mock.calls.map((c) => c[2])).toEqual(
      expect.arrayContaining(['Connecting to the warehouse', 'Listing tables', 'Describing semantic view 1 of 1', 'Validating the draft']),
    );
    expect(configStore.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(configStore.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('writes the catalog into the latest stored org.yaml and records its version (Example Co pack)', async () => {
    const pack = readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
    vi.mocked(configStore.getLatestOrgConfigVersion).mockResolvedValue({ version: 12, orgYaml: pack } as never);
    await runOrgConfigDraft('d-1', ACTOR);
    const result = stored();
    expect(result.baseVersion).toBe(12);
    expect(result.files.orgYaml).toContain('allowedEmailDomains');
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
  });

  it('reads the dbt manifest from the configured project root', async () => {
    vi.mocked(getOrgSection).mockResolvedValue({ dbt: DBT } as never);
    vi.mocked(executeGetDbtFile).mockResolvedValue(JSON.stringify(ACME_MANIFEST));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(getOrgSection).toHaveBeenCalledWith(SINGLE_ORG_ID, 'integrations');
    expect(executeGetDbtFile).toHaveBeenCalledWith(SINGLE_ORG_ID, { path: 'transform/target/manifest.json' });
    const result = stored();
    expect(result.files.orgYaml).toContain('dbtOnlyLayers:');
    expect(result.annotations.items.some((a) => a.source === 'dbt_manifest')).toBe(true);
    expect(result.source).toEqual({ warehouse: 'ANALYTICS', manifest: { from: 'repo', path: 'transform/target/manifest.json' } });
  });

  it("with no saved config, reads the manifest under the declared pack's dbt root", async () => {
    vi.stubEnv('GITHUB_DBT_REPO', 'example-co/analytics-dbt');
    vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
    vi.stubEnv('ORG_CONFIG_PACK', 'example');
    vi.mocked(executeGetDbtFile).mockResolvedValue(JSON.stringify(ACME_MANIFEST));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(executeGetDbtFile).toHaveBeenCalledWith(SINGLE_ORG_ID, { path: 'dbt_project/target/manifest.json' });
  });

  it('drafts without the manifest when the declared pack cannot be loaded, saying why', async () => {
    vi.stubEnv('GITHUB_DBT_REPO', 'example-co/analytics-dbt');
    vi.stubEnv('ORG_CONFIG_PACK', 'no-such-pack');
    await runOrgConfigDraft('d-1', ACTOR);
    expect(executeGetDbtFile).not.toHaveBeenCalled();
    expect(stored().annotations.notes).toContainEqual(expect.stringMatching(/^The dbt integration settings could not be read \(ENOENT/));
  });

  it('reads the manifest from integrations.dbt.manifestPath when set', async () => {
    vi.mocked(getOrgSection).mockResolvedValue({ dbt: { ...DBT, manifestPath: '/ci/manifest.json' } } as never);
    vi.mocked(executeGetDbtFile).mockResolvedValue(JSON.stringify(ACME_MANIFEST));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(executeGetDbtFile).toHaveBeenCalledWith(SINGLE_ORG_ID, { path: 'ci/manifest.json' });
    expect(stored().source).toEqual({ warehouse: 'ANALYTICS', manifest: { from: 'repo', path: 'ci/manifest.json' } });
  });

  it('refuses a manifestPath that climbs out of the repo, without calling GitHub', async () => {
    vi.mocked(getOrgSection).mockResolvedValue({ dbt: { ...DBT, manifestPath: 'ci/../../../../installation/repositories' } } as never);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(executeGetDbtFile).not.toHaveBeenCalled();
    expect(stored().annotations.notes).toContain('The dbt manifest path ci/../../../../installation/repositories leaves the repository (".." segment), so no dbt manifest was read.');
  });

  it('drafts from an uploaded manifest instead of the repo, recording only its name and size', async () => {
    vi.mocked(getOrgSection).mockResolvedValue({ dbt: DBT } as never);
    const { parseDbtManifest } = await import('./dbt-manifest');
    const from = { from: 'upload' as const, name: 'manifest.json.gz', bytes: 1234 };
    await runOrgConfigDraft('d-1', ACTOR, 'onboarding', { manifest: parseDbtManifest(JSON.stringify(ACME_MANIFEST)), from });
    expect(executeGetDbtFile).not.toHaveBeenCalled();
    const result = stored();
    expect(result.source).toEqual({ warehouse: 'ANALYTICS', manifest: from });
    expect(result.files.orgYaml).toContain('dbtOnlyLayers:');
    expect(JSON.stringify(result)).not.toContain('"nodes"');
  });

  it('drafts without the manifest when it cannot be read, saying why', async () => {
    vi.mocked(getOrgSection).mockResolvedValue({ dbt: DBT } as never);
    vi.mocked(executeGetDbtFile).mockRejectedValue(new Error('GitHub API error 404 for transform/target/manifest.json: Not Found'));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(stored().annotations.notes).toContain(
      'The dbt manifest at transform/target/manifest.json could not be read (GitHub API error 404 for transform/target/manifest.json: Not Found).',
    );
  });

  it('notes an LLM answer whose knowledge tag was never closed', async () => {
    const { knowledge, ...rest } = ANSWER;
    create.mockResolvedValue({
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: `${JSON.stringify(rest)}\n<knowledge>\n${knowledge}` }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    await runOrgConfigDraft('d-1', ACTOR);
    expect(stored().annotations.notes).toContainEqual(expect.stringMatching(/never closed its <\/knowledge> tag/));
  });

  it('adds no failure note when the LLM answer parses', async () => {
    const { knowledge, ...rest } = ANSWER;
    create.mockResolvedValue({
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: `${JSON.stringify(rest)}\n<knowledge>\n${knowledge}\n</knowledge>` }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    await runOrgConfigDraft('d-1', ACTOR);
    expect(stored().annotations.notes).not.toContainEqual(expect.stringMatching(/No LLM suggestions|never closed/));
  });

  it('still stores the deterministic draft when the LLM call fails', async () => {
    create.mockRejectedValue(new Error('529 Overloaded'));
    await runOrgConfigDraft('d-1', ACTOR);
    const result = stored();
    expect(result.files.knowledgeMd).toBe('');
    expect(result.files.semanticYaml).toContain('ANALYTICS.MARTS.SV_REVENUE');
    expect(result.annotations.items.every((a) => a.source !== 'llm')).toBe(true);
    expect(result.annotations.notes).toContain(
      'No LLM suggestions (the LLM call failed (529 Overloaded)): descriptions, required filters, routing rules, knowledge.md and starter questions were not drafted.',
    );
    expect(recordClaudeCall).not.toHaveBeenCalled();
  });

  it('fails the draft without a warehouse, and on a connection error, with the reason', async () => {
    vi.mocked(connectWarehouse).mockResolvedValue(null);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-1', 'No warehouse is configured: set one up in Settings → Databases first.', undefined);

    vi.mocked(connectWarehouse).mockRejectedValue(new Error('Warehouse connection: secret reference "secret:sf" is not set'));
    await runOrgConfigDraft('d-2', ACTOR);
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-2', 'Warehouse connection: secret reference "secret:sf" is not set', undefined);
    expect(store.completeDraft).not.toHaveBeenCalled();
  });

  it("records the default connection's schema refresh: ok after the snapshot, failed with the reason, not at all without a warehouse", async () => {
    await runOrgConfigDraft('d-1', ACTOR);
    expect(recordSchemaRefresh).toHaveBeenCalledTimes(1);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'warehouse', 'fp-default', { ok: true }, expect.any(Function), expect.any(Date));

    vi.mocked(recordSchemaRefresh).mockClear();
    vi.mocked(connectWarehouse).mockResolvedValue(null);
    await runOrgConfigDraft('d-2', ACTOR);
    expect(recordSchemaRefresh).not.toHaveBeenCalled();

    vi.mocked(connectWarehouse).mockRejectedValue(new Error('Could not sign in: token tok-123 for acme-xy12345'));
    await runOrgConfigDraft('d-3', ACTOR);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'warehouse', 'fp-default', { ok: false, error: 'Could not sign in: token tok-123 for acme-xy12345' }, expect.any(Function), expect.any(Date));
    // What the stored error is redacted of: the default connection's secrets and account, read only then.
    vi.mocked(getConnectionCredentials).mockResolvedValue({ account: 'acme-xy12345', username: 'SVC', token: 'tok-123' });
    const redact = vi.mocked(recordSchemaRefresh).mock.calls[0][4];
    expect((await redact()).filter(Boolean)).toEqual(['tok-123', 'acme-xy12345', 'acme-xy12345']);
    expect(getConnectionCredentials).toHaveBeenCalledWith(SINGLE_ORG_ID, 'warehouse');
  });

  it('snapshots the connection it records the refresh under, though the default moves to another after it is picked', async () => {
    // finance is the default when the target is read, sales from then on.
    let defaultId = 'finance';
    vi.mocked(defaultSchemaRefreshTarget).mockImplementationOnce(async () => {
      const target = { connectionId: defaultId, fingerprint: `fp-${defaultId}` };
      defaultId = 'sales';
      return target;
    });
    vi.mocked(connectWarehouse).mockImplementation(async (_ctx, id) => ({ login: id ?? defaultId }) as never);
    vi.mocked(getConnectionCredentials).mockImplementation(async (_orgId, id) => ({ account: `acct-${id ?? defaultId}`, username: 'SVC', token: `tok-${id ?? defaultId}` }));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(stored().metadata.database).toBe('ANALYTICS');
    expect(vi.mocked(pooledSnowflakeClient).mock.calls).toEqual([[{ login: 'finance' }]]);
    expect(recordSchemaRefresh).toHaveBeenCalledTimes(1);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'finance', 'fp-finance', { ok: true }, expect.any(Function), expect.any(Date));
    // What its errors are redacted of: that connection's secrets and account, then its configured account.
    const redact = vi.mocked(recordSchemaRefresh).mock.calls[0][4];
    expect((await redact()).filter(Boolean)).toEqual(['tok-finance', 'acct-finance', 'acct-finance']);
    vi.mocked(getConnectionCredentials).mockRejectedValue(new Error('no secret'));
    const snowflake = (account: string, isDefault: boolean) => ({ type: 'snowflake', label: account, default: isDefault, enabled: true, account, username: 'SVC', runAs: 'service', auth: { mode: 'pat', secretRef: 'secret:sf' } });
    vi.mocked(getOrgSection).mockImplementation((async (_orgId: string, name: string) =>
      name === 'connections' ? { finance: snowflake('acct-finance', false), sales: snowflake('acct-sales', true) } : undefined) as never);
    expect((await redact()).filter(Boolean)).toEqual(['acct-finance']);
  });

  it('records the refresh as the default connection was before it started, and nothing without one', async () => {
    await runOrgConfigDraft('d-1', ACTOR);
    expect(defaultSchemaRefreshTarget).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(vi.mocked(defaultSchemaRefreshTarget).mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(connectWarehouse).mock.invocationCallOrder.at(-1)!);

    vi.mocked(recordSchemaRefresh).mockClear();
    vi.mocked(defaultSchemaRefreshTarget).mockResolvedValueOnce(null);
    await runOrgConfigDraft('d-2', ACTOR);
    expect(store.completeDraft).toHaveBeenCalled();
    expect(recordSchemaRefresh).not.toHaveBeenCalled();
    // Without one, the default is snapshotted, as connectWarehouse picks it.
    expect(connectWarehouse).toHaveBeenLastCalledWith({ purpose: 'onboarding', orgId: SINGLE_ORG_ID, requesterId: 'p-1', ownerId: 'p-1' }, undefined);
  });

  it("redacts the configured account when the default connection's secret can't be read, and refuses (a generic message is stored) when neither can be", async () => {
    vi.mocked(connectWarehouse).mockRejectedValue(new Error('Could not sign in to acme-xy12345'));
    await runOrgConfigDraft('d-1', ACTOR);
    const redact = vi.mocked(recordSchemaRefresh).mock.calls[0][4];
    vi.mocked(getConnectionCredentials).mockRejectedValue(new Error('no secret'));
    vi.mocked(getOrgSection).mockImplementation((async (_orgId: string, name: string) =>
      name === 'warehouse' ? { type: 'snowflake', account: 'acme-xy12345', username: 'SVC', warehouse: 'WH', database: 'D', schema: 'S', runAs: 'service', auth: { mode: 'pat', secretRef: 'secret:sf' } } : undefined) as never);
    expect((await redact()).filter(Boolean)).toEqual(['acme-xy12345']);

    // Nothing configured says an account (the deployment org's env has none either).
    vi.mocked(getOrgSection).mockResolvedValue(undefined);
    vi.stubEnv('SNOWFLAKE_ACCOUNT', '');
    await expect(redact()).rejects.toThrow("the default connection's account could not be read");
  });

  it('records the schema refresh at its start, not when it finishes', async () => {
    let connectedAt = 0;
    vi.mocked(connectWarehouse).mockImplementation(async () => {
      connectedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {} as never;
    });
    const before = Date.now();
    await runOrgConfigDraft('d-1', ACTOR);
    const at = vi.mocked(recordSchemaRefresh).mock.calls[0][5]!;
    expect(at.getTime()).toBeGreaterThanOrEqual(before);
    expect(at.getTime()).toBeLessThanOrEqual(connectedAt);
  });

  it('records a Snowflake snapshot as ok, as it always did, though it has no tables or only tables of schemas it skips (PUBLIC)', async () => {
    const snapshot = (tables: object[]) => ({ database: 'ANALYTICS', defaultSchema: null, schemas: [], tables, semanticViews: [], profiles: [], notes: [], queries: 1 });
    vi.mocked(pooledSnowflakeClient)
      .mockReturnValueOnce({ snapshot: async () => snapshot([{ schema: 'PUBLIC', name: 'ORDERS', type: 'BASE TABLE', rowCount: 10, comment: null, columns: [] }]) } as never)
      .mockReturnValueOnce({ snapshot: async () => snapshot([]) } as never);
    await runOrgConfigDraft('d-1', ACTOR);
    await runOrgConfigDraft('d-2', ACTOR);
    expect(vi.mocked(recordSchemaRefresh).mock.calls.map((c) => c[3])).toEqual([{ ok: true }, { ok: true }]);
  });

  it('records the schema refresh as ok when a later step fails the draft', async () => {
    vi.mocked(configStore.getLatestOrgConfigVersion).mockResolvedValue({ version: 3, orgYaml: '- not a mapping' } as never);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.failDraft).toHaveBeenCalled();
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'warehouse', 'fp-default', { ok: true }, expect.any(Function), expect.any(Date));
  });

  it('fails the draft, keeping the metadata, when the stored org.yaml cannot take the catalog', async () => {
    vi.mocked(configStore.getLatestOrgConfigVersion).mockResolvedValue({ version: 3, orgYaml: '- not a mapping' } as never);
    await runOrgConfigDraft('d-1', ACTOR);
    const [orgId, id, error, metadata] = vi.mocked(store.failDraft).mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(id).toBe('d-1');
    expect(error).toBe("The stored org.yaml isn't a mapping");
    expect(metadata?.database).toBe('ANALYTICS');
  });
});

describe('runOrgConfigDraft, a default of another engine', () => {
  const SETTINGS = {
    host: 'db.acme.example',
    port: 5432,
    database: 'appdb',
    user: 'reader',
    schemas: ['marts', 'raw'],
    ssl: { mode: 'require' },
    auth: { mode: 'password', secretRef: 'secret:PG_PASSWORD' },
  };

  // A Postgres default, as connectWarehouse refuses it and getConnection (by the target's id) and getDefaultConnection resolve it; its client snapshots as the adapters' do.
  function postgresDefault(
    tables: { schema: string; name: string; kind: 'TABLE'; rowEstimate?: number; description?: string }[] = [
      { schema: 'marts', name: 'fct_orders', kind: 'TABLE', rowEstimate: 1200, description: 'One row per order' },
      { schema: 'raw', name: 'orders', kind: 'TABLE', rowEstimate: 1300 },
    ],
  ) {
    const client = {
      listTables: vi.fn(async () => tables),
      describeTable: vi.fn(async (table: { schema: string; name: string }) => ({ table, columns: [{ name: 'order_id', type: 'bigint', nullable: false }] })),
      runQuery: vi.fn(),
      close: vi.fn(async () => {}),
      snapshot: (options?: object) => introspectionSnapshot(client, { engine: 'postgres', database: 'appdb' }, options),
    };
    const adapter = { connect: vi.fn(async () => client) };
    vi.mocked(connectWarehouse).mockRejectedValue(new OtherEngineConnectionError('Warehouse connection: connection "app" is PostgreSQL; only the agent\'s SQL tools run on it for now'));
    const resolved = { id: 'app', type: 'postgres', label: 'App DB', default: true, enabled: true, settings: SETTINGS, adapter, secrets: { password: 'pw-123' } } as never;
    vi.mocked(getConnection).mockImplementation(async (_orgId, id) => (id === 'app' ? resolved : null));
    vi.mocked(getDefaultConnection).mockResolvedValue(resolved);
    vi.mocked(defaultSchemaRefreshTarget).mockResolvedValueOnce({ connectionId: 'app', fingerprint: 'fp-app' });
    return { client, adapter };
  }

  it('snapshots the connection it records the refresh under, though the default moves to another after it is picked', async () => {
    const { client, adapter } = postgresDefault();
    // The target is app (postgresDefault); by the time the snapshot resolves a connection, the default is replica.
    const moved = { connect: vi.fn() };
    vi.mocked(getDefaultConnection).mockResolvedValue({ id: 'replica', type: 'postgres', label: 'Replica', default: true, enabled: true, settings: { ...SETTINGS, host: 'replica.acme.example' }, adapter: moved, secrets: { password: 'pw-replica' } } as never);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(stored().metadata.database).toBe('appdb');
    expect(getConnection).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app');
    expect(adapter.connect).toHaveBeenCalledWith(SETTINGS, { password: 'pw-123' }, { hostPolicy: expect.any(Object) });
    expect(moved.connect).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
    expect(recordSchemaRefresh).toHaveBeenCalledTimes(1);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: true }, expect.any(Function), expect.any(Date));
    expect(await vi.mocked(recordSchemaRefresh).mock.calls[0][4]()).toEqual(['pw-123', 'db.acme.example']);
  });

  it('records a failure of the target when it was removed after connectWarehouse found it', async () => {
    postgresDefault();
    vi.mocked(getConnection).mockResolvedValueOnce(null);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-1', 'Connection "app" is no longer configured', undefined);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: false, error: 'Connection "app" is no longer configured' }, expect.any(Function), expect.any(Date));
    expect(await vi.mocked(recordSchemaRefresh).mock.calls[0][4]()).toEqual([]);
  });

  it("drafts from the connection's snapshot through its adapter, records the refresh and closes the client", async () => {
    const { client, adapter } = postgresDefault();
    await runOrgConfigDraft('d-1', ACTOR);
    const result = stored();
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
    expect(result.files.orgYaml).toContain('database: appdb');
    expect(result.metadata.tables.map((t) => `${t.schema}.${t.name}`)).toEqual(['marts.fct_orders', 'raw.orders']);
    expect(result.metadata.tables[0].columns).toEqual([{ name: 'order_id', dataType: 'bigint', comment: null }]);
    expect(result.source).toEqual({ warehouse: 'appdb', manifest: null });

    expect(adapter.connect).toHaveBeenCalledWith(SETTINGS, { password: 'pw-123' }, { hostPolicy: expect.any(Object) });
    expect(client.close).toHaveBeenCalledOnce();
    expect(recordSchemaRefresh).toHaveBeenCalledTimes(1);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: true }, expect.any(Function), expect.any(Date));
    expect(vi.mocked(store.updateDraftProgress).mock.calls.map((c) => c[2])).toEqual(expect.arrayContaining(['Connecting to the warehouse', 'Listing tables']));
  });

  it("reads the columns of Postgres's default schema public and drafts it as the answer surface", async () => {
    const { client } = postgresDefault([
      { schema: 'public', name: 'dim_date', kind: 'TABLE' },
      { schema: 'public', name: 'orders', kind: 'TABLE' },
    ]);
    await runOrgConfigDraft('d-1', ACTOR);
    const result = stored();
    expect(client.describeTable).toHaveBeenCalledTimes(2);
    expect(result.metadata.tables.map((t) => t.columns.length)).toEqual([1, 1]);
    expect(parseOrgConfigFiles(result.files).org.catalog).toMatchObject({ answerSurface: { database: 'appdb', schemas: ['public'] }, calendarTable: 'appdb.public.dim_date' });
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: true }, expect.any(Function), expect.any(Date));
    // The digest lists its tables, and the prompt names the engine.
    const request = create.mock.calls[0][0];
    expect(request.messages[0].content).toContain('### public.orders');
    expect(request.system).toContain('from their PostgreSQL warehouse');
    expect(request.system).not.toContain('Snowflake');
  });

  it('records a snapshot that read no columns as a failed refresh, and still drafts', async () => {
    const { client } = postgresDefault();
    client.describeTable.mockRejectedValue(new Error('permission denied'));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.completeDraft).toHaveBeenCalledOnce();
    expect(recordSchemaRefresh).toHaveBeenCalledWith(
      SINGLE_ORG_ID,
      'app',
      'fp-app',
      { ok: false, error: "The schema refresh read no columns of the 1 table(s) it was to describe: see the draft's notes." },
      expect.any(Function),
      expect.any(Date),
    );
  });

  it('records a snapshot of only schemas it skips by name (raw, staging) as ok: none was to be described', async () => {
    const { client } = postgresDefault([
      { schema: 'raw', name: 'orders', kind: 'TABLE' },
      { schema: 'staging', name: 'stg_orders', kind: 'TABLE' },
    ]);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.completeDraft).toHaveBeenCalledOnce();
    expect(client.describeTable).not.toHaveBeenCalled();
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: true }, expect.any(Function), expect.any(Date));
  });

  it('records a snapshot that found no tables as a failed refresh', async () => {
    postgresDefault([]);
    await runOrgConfigDraft('d-1', ACTOR);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(
      SINGLE_ORG_ID,
      'app',
      'fp-app',
      { ok: false, error: "The schema refresh found no tables: check the connection's schemas and the role's grants." },
      expect.any(Function),
      expect.any(Date),
    );
  });

  it("fails the draft when the snapshot fails, recording the error redacted of the connection's secrets and host", async () => {
    const { client } = postgresDefault();
    client.listTables.mockRejectedValueOnce(new Error('db.acme.example: password pw-123 was rejected'));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-1', 'db.acme.example: password pw-123 was rejected', undefined);
    expect(client.close).toHaveBeenCalledOnce();
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: false, error: 'db.acme.example: password pw-123 was rejected' }, expect.any(Function), expect.any(Date));
    const redact = vi.mocked(recordSchemaRefresh).mock.calls[0][4];
    expect(await redact()).toEqual(['pw-123', 'db.acme.example']);
  });

  it("records a connection that can't be resolved with its message, which names no value", async () => {
    postgresDefault();
    vi.mocked(getConnection).mockRejectedValueOnce(new ConnectionUnavailableError('Connection "app": secret reference "secret:PG_PASSWORD" is not set'));
    await runOrgConfigDraft('d-1', ACTOR);
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-1', 'Connection "app": secret reference "secret:PG_PASSWORD" is not set', undefined);
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app', 'fp-app', { ok: false, error: 'Connection "app": secret reference "secret:PG_PASSWORD" is not set' }, expect.any(Function), expect.any(Date));
    expect(await vi.mocked(recordSchemaRefresh).mock.calls[0][4]()).toEqual([]);
  });
});

describe('runOrgConfigDraft, refresh', () => {
  /** The stored config: the onboarding draft's org.yaml, and `semanticYaml`. */
  async function storeFirstDraft(semanticYaml?: string) {
    await runOrgConfigDraft('d-1', ACTOR);
    const { files } = stored();
    vi.mocked(store.completeDraft).mockClear();
    vi.mocked(configStore.getLatestOrgConfigVersion).mockResolvedValue({ version: 7, ...files, ...(semanticYaml !== undefined && { semanticYaml }) } as never);
    return files;
  }

  it('proposes only what the stored config lacks, leaving its files as they are until applied', async () => {
    const files = await storeFirstDraft('');
    await runOrgConfigDraft('d-2', ACTOR, 'refresh');
    const result = stored();
    expect(result.baseVersion).toBe(7);
    expect(new Set(result.annotations.changes!.map((c) => c.group))).toEqual(new Set(['cubes', 'metrics', 'routingRules']));
    expect(result.annotations.changes!.every((c) => c.file === 'semantic.yaml')).toBe(true);
    expect(result.files.orgYaml).toBe(files.orgYaml);
    expect(result.files.knowledgeMd).toBe(files.knowledgeMd);
    expect(() => parseOrgConfigFiles(result.files)).not.toThrow();
  });

  it('proposes nothing when the warehouse is as the config describes it', async () => {
    await storeFirstDraft();
    await runOrgConfigDraft('d-2', ACTOR, 'refresh');
    const result = stored();
    expect(result.annotations.changes).toEqual([]);
    expect(result.annotations.notes).toContainEqual(expect.stringMatching(/^Nothing new/));
  });

  it("syncs the config's product table descriptions from the manifest it read", async () => {
    await storeFirstDraft();
    const current = await configStore.getLatestOrgConfigVersion(SINGLE_ORG_ID);
    vi.mocked(configStore.getLatestOrgConfigVersion).mockResolvedValue({ ...current!, semanticYaml: `${current!.semanticYaml}productTables:\n  - name: fct_orders\n    description: orders\n` });
    const { parseDbtManifest } = await import('./dbt-manifest');
    const upload = { manifest: parseDbtManifest(JSON.stringify(ACME_MANIFEST)), from: { from: 'upload' as const, name: 'manifest.json', bytes: 1 } };
    await runOrgConfigDraft('d-2', ACTOR, 'refresh', upload);
    expect(stored().annotations.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ['productTables', { name: 'fct_orders' }, 'description'], before: 'orders', value: 'Order lines' })]),
    );
  });

  it('fails when nothing is stored to refresh, before reading the warehouse or asking the LLM', async () => {
    await runOrgConfigDraft('d-2', ACTOR, 'refresh');
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-2', 'Nothing is saved yet to refresh: draft the first org config instead.', undefined);
    expect(connectWarehouse).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(store.completeDraft).not.toHaveBeenCalled();
  });
});

describe('startOrgConfigDraft', () => {
  it('starts one draft and runs it detached', async () => {
    vi.mocked(store.insertRunningDraft).mockResolvedValue({ id: 'd-9' });
    expect(await startOrgConfigDraft(ACTOR)).toEqual({ started: true, id: 'd-9' });
    expect(store.insertRunningDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'admin@acme.com', 'onboarding');
    await vi.waitFor(() => expect(store.completeDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-9', expect.anything()));
  });

  it('starts a refresh draft as a refresh', async () => {
    vi.mocked(store.insertRunningDraft).mockResolvedValue({ id: 'd-9' });
    await startOrgConfigDraft(ACTOR, 'refresh');
    expect(store.insertRunningDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'admin@acme.com', 'refresh');
    // Nothing stored, so the refresh fails: it ran as one.
    await vi.waitFor(() => expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-9', expect.stringMatching(/^Nothing is saved yet to refresh/), undefined));
  });

  it('runs prepare once the draft is claimed and hands its upload to the run', async () => {
    vi.mocked(store.insertRunningDraft).mockResolvedValue({ id: 'd-9' });
    const upload = { manifest: { generatedAt: null, models: [], sources: [], relationships: [], acceptedValues: [], tests: [], metrics: [] }, from: { from: 'upload' as const, name: 'manifest.json', bytes: 2 } };
    expect(await startOrgConfigDraft(ACTOR, 'onboarding', async () => upload)).toEqual({ started: true, id: 'd-9' });
    await vi.waitFor(() => expect(store.completeDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-9', expect.objectContaining({ source: { warehouse: 'ANALYTICS', manifest: upload.from } })));
  });

  it('does not run prepare while another draft runs', async () => {
    vi.mocked(store.insertRunningDraft).mockResolvedValue(null);
    const prepare = vi.fn();
    await startOrgConfigDraft(ACTOR, 'onboarding', prepare);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('fails the claimed draft with the reason when prepare throws, and rethrows', async () => {
    vi.mocked(store.insertRunningDraft).mockResolvedValue({ id: 'd-9' });
    const refused = new Error('Not a dbt manifest: not valid JSON');
    await expect(startOrgConfigDraft(ACTOR, 'onboarding', async () => Promise.reject(refused))).rejects.toBe(refused);
    expect(store.failDraft).toHaveBeenCalledWith(SINGLE_ORG_ID, 'd-9', 'Not a dbt manifest: not valid JSON');
    expect(connectWarehouse).not.toHaveBeenCalled();
  });

  it('refuses while one is running, naming it', async () => {
    vi.mocked(store.insertRunningDraft).mockResolvedValue(null);
    vi.mocked(store.getRunningDraftId).mockResolvedValue('d-1');
    expect(await startOrgConfigDraft(ACTOR)).toEqual({ started: false, runningId: 'd-1' });
    expect(connectWarehouse).not.toHaveBeenCalled();
  });
});
