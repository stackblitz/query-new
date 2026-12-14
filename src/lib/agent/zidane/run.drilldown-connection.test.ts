import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A drill-down chat's follow-up SQL is in the engine of the source widget's
 * connection: the drill-down route keeps that connection
 * (resolveConnectionId(orgId, source.connectionId)) and records it on the seed
 * artifact, so the prompt names the seed's, then the live widget's when the seed
 * has no re-runnable artifact, and the default's only when neither records one.
 * The database is a stub; the agent answers.
 */

const ORG = '00000000-0000-0000-0000-0000000000b7';
const RUN = 'run-1';
const SESSION = 'sess-1';
const SOURCE = { dashboard_id: 'd-1', dashboard_title: 'Revenue', widget_id: 'w-1', widget_title: 'ARR' };

const widget = vi.hoisted(() => ({ connectionId: null as string | null, deleted: false }));
// The seed message's re-runnable artifact (query not null), if any.
const seedArtifact = vi.hoisted(() => ({ rows: [] as { connectionId: string | null }[] }));
const seen = vi.hoisted(() => ({ system: '' }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string): unknown[] => {
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    if (table === 'messages') return [{ id: 'm-1', metadata: { dashboard_drilldown_source: SOURCE } }];
    if (table === 'artifacts') return seedArtifact.rows;
    if (table === 'dashboard_widgets') return widget.deleted ? [] : [{ query: 'SELECT 1', queryParams: null, dataSource: null, connectionId: widget.connectionId }];
    return [];
  };
  const chain = (rows: () => unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve(rows()) : () => chain(rows)),
    });
  const db = {
    select: () => ({ from: (table: unknown) => chain(() => selectRows(name(table))) }),
    update: (table: unknown) => ({
      set: (values: { status?: string }) =>
        chain(() => (name(table) === 'runs' && values.status === 'running' ? [{ id: RUN, surface: 'drilldown', orgId: ORG }] : name(table) === 'runs' ? [{ id: RUN }] : [])),
    }),
    insert: () => ({ values: () => chain(() => []) }),
  };
  const client = { query: async () => ({ rows: [] }), release: () => {} };
  return { db, getPool: () => ({ connect: async () => client }) };
});
vi.mock('@/lib/db/org-context', () => ({ bindOrg: () => {}, runCrossOrg: (_why: string, fn: () => unknown) => fn() }));
vi.mock('@/lib/orgs/status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/status')>()),
  isOrgActive: async () => true,
}));
vi.mock('../provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../provider-config')>()),
  getLlmProviderConfig: async () => ({ provider: 'anthropic', defaultModel: 'm', models: [] }),
  agentRunModel: () => 'm',
  buildAgentProviders: async () => ({ provider: {}, model: 'm', targets: [{ catalogId: 'm', model: 'm', provider: 'anthropic', name: 'anthropic' }] }),
}));
const orgYaml = vi.hoisted(() => ({ text: '' }));
vi.mock('@/lib/org-config/current', async () => {
  const { parseOrgConfigFiles: parse } = await import('@/lib/org-config/loader');
  return { getPromptConfig: async () => parse({ orgYaml: orgYaml.text }), getOrgLlmSection: async () => undefined };
});
vi.mock('../connectors/setup', () => ({ loadConnectorSetup: async () => ({ enabled: new Set() }), loadRuntimeTools: async () => [] }));
vi.mock('../tools/config-proposal', () => ({ runGetsConfigProposalTool: async () => false }));
vi.mock('../memory-extractor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory-extractor')>()),
  extractSessionMemory: vi.fn(async () => {}),
}));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  createAgent: ({ system }: { system: string }) => {
    seen.system = system;
    return {
      run: async ({ hooks }: { hooks: Record<string, (h: unknown) => unknown> }) => {
        await hooks['stream:text']({ turnId: 't1', delta: 'Done.' });
        await hooks['turn:after']({ turnId: 't1', usage: { finishReason: 'stop' } });
      },
      destroy: async () => {},
      steer: () => true,
    };
  },
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => true) }));
vi.mock('../run-manager', () => ({ executeRun: vi.fn(async () => {}) }));

const { executeRunZidane } = await import('./run');

const snowflake = (isDefault: boolean) => `  finance:
    type: snowflake
    label: Finance
    description: The finance warehouse.
${isDefault ? '    default: true\n' : ''}    account: a
    username: u
    warehouse: w
    database: REPORTING
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SF }
`;
const postgres = (isDefault: boolean) => `  app_db:
    type: postgres
    label: App database
    description: The live app database.
${isDefault ? '    default: true\n' : ''}    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:PG }
`;

const drillDown = async (org: string, connectionId: string | null, deleted = false) => {
  orgYaml.text = `connections:\n${org}`;
  widget.connectionId = connectionId;
  widget.deleted = deleted;
  await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', isDashboardDrilldown: true, message: 'Why did it drop?', history: [], snowflakeConn: null } as never);
  expect(seen.system).toContain('## DASHBOARD DRILL-DOWN MODE');
  return seen.system;
};

beforeEach(() => {
  seen.system = '';
  seedArtifact.rows = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe("a drill-down's engine", () => {
  it("is the source widget's connection's, not the default's", async () => {
    expect(await drillDown(`${postgres(true)}${snowflake(false)}`, 'finance')).toContain('3. You may run new Snowflake queries for follow-up cuts');
    expect(await drillDown(`${snowflake(true)}${postgres(false)}`, 'app_db')).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
  });

  it("is the default's when the widget records no connection, or one the run doesn't have", async () => {
    expect(await drillDown(`${postgres(true)}${snowflake(false)}`, null)).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
    expect(await drillDown(`${postgres(true)}${snowflake(false)}`, 'removed')).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
    expect(await drillDown(`${snowflake(true)}${postgres(false)}`, null)).toContain('3. You may run new Snowflake queries for follow-up cuts');
  });

  it("is the seed artifact's connection's after the widget moves to another connection or is deleted", async () => {
    seedArtifact.rows = [{ connectionId: 'finance' }];
    expect(await drillDown(`${postgres(true)}${snowflake(false)}`, 'app_db')).toContain('3. You may run new Snowflake queries for follow-up cuts');
    expect(await drillDown(`${postgres(true)}${snowflake(false)}`, null, true)).toContain('3. You may run new Snowflake queries for follow-up cuts');
    seedArtifact.rows = [{ connectionId: 'app_db' }];
    expect(await drillDown(`${snowflake(true)}${postgres(false)}`, 'finance')).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
    expect(await drillDown(`${snowflake(true)}${postgres(false)}`, null, true)).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
  });

  it("is the default's when the seed artifact re-runs on the default, whatever the widget is on now", async () => {
    seedArtifact.rows = [{ connectionId: null }];
    expect(await drillDown(`${postgres(true)}${snowflake(false)}`, 'finance')).toContain('3. You may run new PostgreSQL queries for follow-up cuts');
  });
});
