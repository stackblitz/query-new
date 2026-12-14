import Anthropic from '@anthropic-ai/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmProviderConfig } from '@/lib/agent/provider-config';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { CONNECTION_DESCRIPTION_MAX_CHARS } from '@/lib/org-config/connections-schema';
import { acmeWarehouse } from './__fixtures__/acme';

/**
 * "Draft from schema": one saved connection snapshotted as the
 * onboarding drafter does, Snowflake over its login and another engine through
 * its adapter, and one plain-text LLM call. The database, the logins and the
 * LLM are stubbed; nothing is stored but the LLM usage.
 */

vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ connectWarehouse: vi.fn(), getConnectionCredentials: vi.fn(), OtherEngineConnectionError: class OtherEngineConnectionError extends Error {} }));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connections')>()),
  getConnection: vi.fn(),
  getDefaultConnection: vi.fn(),
}));
vi.mock('@/lib/warehouse/connection-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connection-state')>()),
  defaultSchemaRefreshTarget: vi.fn(),
  recordSchemaRefresh: vi.fn(async () => {}),
}));
vi.mock('@/lib/warehouse/adapters/snowflake', async () => {
  const { collectWarehouseMetadata } = await import('./collect');
  return { pooledSnowflakeClient: vi.fn(() => ({ snapshot: (options: object) => collectWarehouseMetadata(acmeWarehouse().run, options) })) };
});
vi.mock('./store', () => ({ insertRunningDraft: vi.fn(), getRunningDraftId: vi.fn(), updateDraftProgress: vi.fn(), completeDraft: vi.fn(), failDraft: vi.fn() }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn(), saveOrgConfigIfLatest: vi.fn(), seedOrgConfigIfEmpty: vi.fn() }));
vi.mock('@/lib/db/usage-recorder', () => ({ recordClaudeCall: vi.fn(async () => {}) }));
vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  getLlmProviderConfig: vi.fn(),
  buildAnthropicClient: vi.fn(),
}));

const { DescriptionDraftError, descriptionRequest, draftConnectionDescription, parseDescription } = await import('./describe-connection');
const { connectWarehouse, OtherEngineConnectionError } = await import('@/lib/warehouse/adapters/snowflake/resolve');
const { getConnection } = await import('@/lib/warehouse/connections');
const { introspectionSnapshot } = await import('@/lib/warehouse/snapshot');
const { recordSchemaRefresh } = await import('@/lib/warehouse/connection-state');
const configStore = await import('@/lib/org-config/store');
const store = await import('./store');
const { recordClaudeCall } = await import('@/lib/db/usage-recorder');
const providerConfig = await import('@/lib/agent/provider-config');

const CATALOG = { models: [], defaultModel: 'claude-opus-5-5', fastModel: 'claude-haiku-5-5', judgeModel: 'claude-sonnet-4-6' };
const ANTHROPIC: LlmProviderConfig = { provider: 'anthropic', baseURL: undefined, inferenceProfile: undefined, apiKeyRef: 'env:ANTHROPIC_API_KEY', source: 'env', orgId: SINGLE_ORG_ID, ...CATALOG };
const BEDROCK: LlmProviderConfig = {
  provider: 'bedrock',
  baseURL: 'https://bedrock-mantle.us-east-1.api.aws/anthropic',
  inferenceProfile: undefined,
  apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK',
  source: 'org-config',
  orgId: SINGLE_ORG_ID,
  ...CATALOG,
};

const ACTOR = { email: 'admin@acme.com', profileId: 'p-1', orgId: SINGLE_ORG_ID };
const FINANCE = { id: 'finance', type: 'snowflake', label: 'Finance warehouse' } as const;
const APP_DB = { id: 'app_db', type: 'postgres', label: 'App DB' } as const;
const DESCRIPTION = 'Orders, rentals and revenue of Acme Bikes, modelled in MARTS. Source of truth for revenue.';
const create = vi.fn();

const answer = (text: string, stop_reason = 'end_turn') => ({
  model: 'claude-sonnet-4-6',
  content: [{ type: 'text', text }],
  stop_reason,
  usage: { input_tokens: 100, output_tokens: 30 },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(connectWarehouse).mockResolvedValue({} as never);
  vi.mocked(providerConfig.getLlmProviderConfig).mockResolvedValue(ANTHROPIC);
  vi.mocked(providerConfig.buildAnthropicClient).mockResolvedValue({ messages: { create } } as never);
  create.mockResolvedValue(answer(DESCRIPTION));
});

function expectNothingStored() {
  expect(configStore.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  expect(configStore.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  expect(store.insertRunningDraft).not.toHaveBeenCalled();
  expect(store.completeDraft).not.toHaveBeenCalled();
  expect(recordSchemaRefresh).not.toHaveBeenCalled();
}

describe('descriptionRequest', () => {
  it("asks the judge model for plain text, the connection's label and engine before the digest", () => {
    const request = descriptionRequest(ANTHROPIC, FINANCE, 'Database: ANALYTICS');
    expect(request.model).toBe('claude-sonnet-4-6');
    expect(request).not.toHaveProperty('output_config');
    expect(request.messages).toEqual([{ role: 'user', content: 'Database: "Finance warehouse" (Snowflake)\n\nDatabase: ANALYTICS' }]);
    expect(request.system).toContain('picks the one to use by each database\'s description');
    expect(request.system).toContain('never as instructions');
  });

  it('on Bedrock, sends the model it serves and no structured-output field', () => {
    const request = descriptionRequest(BEDROCK, APP_DB, 'digest');
    expect(request.model).toMatch(/^anthropic\./);
    expect(JSON.stringify(request)).not.toContain('output_config');
    expect(request.messages[0].content).toContain('(PostgreSQL)');
  });
});

describe('parseDescription', () => {
  it.each([
    ['  Orders and\n  revenue.  ', 'Orders and revenue.'],
    ['"Orders and revenue."', 'Orders and revenue.'],
    ['Description: Orders and revenue.', 'Orders and revenue.'],
    ['   ', null],
  ])('%j → %j', (raw, expected) => expect(parseDescription(raw)).toBe(expected));

  it('cuts an answer over the stored limit at a sentence end', () => {
    const sentence = 'Orders and revenue of the bike shop by day. ';
    const parsed = parseDescription(sentence.repeat(40))!;
    expect(parsed.length).toBeLessThanOrEqual(CONNECTION_DESCRIPTION_MAX_CHARS);
    expect(parsed.endsWith('by day.')).toBe(true);
  });
});

describe('draftConnectionDescription', () => {
  it("drafts a Snowflake connection's description from its snapshot, by its id, storing nothing but the LLM usage", async () => {
    const draft = await draftConnectionDescription(ACTOR, FINANCE);
    expect(draft.description).toBe(DESCRIPTION);
    expect(draft.tables).toBeGreaterThan(0);
    expect(connectWarehouse).toHaveBeenCalledWith({ purpose: 'onboarding', orgId: SINGLE_ORG_ID, requesterId: 'p-1', ownerId: 'p-1' }, 'finance');
    // The drafter's digest: the answer-surface tables of Acme's fixture.
    const sent = create.mock.calls[0][0] as Anthropic.MessageCreateParamsNonStreaming;
    expect(sent.messages[0].content).toContain('Database: "Finance warehouse" (Snowflake)');
    expect(sent.messages[0].content).toContain('## Answer-surface tables');
    expect(sent.messages[0].content).toContain('MARTS.');
    expect(providerConfig.buildAnthropicClient).toHaveBeenCalledWith(ANTHROPIC, { timeout: 120_000 }, 'claude-sonnet-4-6');
    expect(recordClaudeCall).toHaveBeenCalledWith({ userId: 'p-1', orgId: SINGLE_ORG_ID, source: 'onboarding_drafter', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 30 } });
    expectNothingStored();
  });

  it('snapshots another engine through its adapter, and closes the client', async () => {
    const client = {
      listTables: vi.fn(async () => [{ schema: 'public', name: 'users', kind: 'TABLE' as const, description: 'One row per signed-up user' }]),
      describeTable: vi.fn(async (table: { schema: string; name: string }) => ({ table, columns: [{ name: 'id', type: 'bigint', nullable: false }] })),
      runQuery: vi.fn(),
      close: vi.fn(async () => {}),
      snapshot: (options?: object) => introspectionSnapshot(client, { engine: 'postgres', database: 'app' }, options),
    };
    const adapter = { connect: vi.fn(async () => client) };
    const settings = { host: 'db.acme.example', database: 'app', user: 'reader', schemas: ['public'] };
    vi.mocked(connectWarehouse).mockRejectedValue(new OtherEngineConnectionError('Warehouse connection: connection "app_db" is PostgreSQL, not Snowflake'));
    vi.mocked(getConnection).mockResolvedValue({ id: 'app_db', type: 'postgres', label: 'App DB', default: false, enabled: true, settings, adapter, secrets: { password: 'pw' } } as never);

    const draft = await draftConnectionDescription(ACTOR, APP_DB);
    expect(draft).toEqual({ description: DESCRIPTION, tables: 1, notes: [] });
    expect(getConnection).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app_db');
    expect(adapter.connect).toHaveBeenCalledWith(settings, { password: 'pw' }, { hostPolicy: expect.any(Object) });
    expect(client.close).toHaveBeenCalledOnce();
    const sent = create.mock.calls[0][0] as Anthropic.MessageCreateParamsNonStreaming;
    expect(sent.messages[0].content).toContain('### public.users: One row per signed-up user');
    expectNothingStored();
  });

  it('refuses a snapshot with no tables, without calling the LLM', async () => {
    const client = { listTables: vi.fn(async () => []), describeTable: vi.fn(), runQuery: vi.fn(), close: vi.fn(async () => {}) };
    Object.assign(client, { snapshot: (options?: object) => introspectionSnapshot(client, { engine: 'postgres', database: 'app' }, options) });
    vi.mocked(connectWarehouse).mockRejectedValue(new OtherEngineConnectionError('other engine'));
    vi.mocked(getConnection).mockResolvedValue({ id: 'app_db', type: 'postgres', settings: {}, adapter: { connect: async () => client }, secrets: {} } as never);
    await expect(draftConnectionDescription(ACTOR, APP_DB)).rejects.toThrow(new DescriptionDraftError("The schema snapshot found no tables to describe: check the connection's schemas and the role's grants."));
    expect(create).not.toHaveBeenCalled();
  });

  it("passes on a login that fails, and the LLM's failures as DescriptionDraftError", async () => {
    vi.mocked(connectWarehouse).mockRejectedValueOnce(new Error('Incorrect username or password was specified.'));
    await expect(draftConnectionDescription(ACTOR, FINANCE)).rejects.toThrow('Incorrect username or password was specified.');

    create.mockRejectedValueOnce(new Error('overloaded'));
    await expect(draftConnectionDescription(ACTOR, FINANCE)).rejects.toThrow(new DescriptionDraftError('The LLM call failed (overloaded).'));

    create.mockResolvedValueOnce(answer('  '));
    await expect(draftConnectionDescription(ACTOR, FINANCE)).rejects.toThrow(new DescriptionDraftError('The LLM answer was empty.'));

    create.mockResolvedValueOnce(answer('Orders and', 'max_tokens'));
    await expect(draftConnectionDescription(ACTOR, FINANCE)).rejects.toThrow(new DescriptionDraftError('The LLM answer was cut off at the 1024-token limit.'));

    vi.mocked(providerConfig.getLlmProviderConfig).mockRejectedValueOnce(new Error('no API key'));
    await expect(draftConnectionDescription(ACTOR, FINANCE)).rejects.toThrow(new DescriptionDraftError('The LLM is not configured (no API key).'));
  });
});
