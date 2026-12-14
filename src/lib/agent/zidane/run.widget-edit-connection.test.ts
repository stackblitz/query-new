import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The <editing_widget> block of a dashboard run names the engine the edited
 * widget's SQL refreshes on: its connection's, else the default's.
 * It said "Snowflake query" whatever the engine. The database is a stub; the
 * agent answers.
 */

const ORG = '00000000-0000-0000-0000-0000000000b8';
const RUN = 'run-1';
const SESSION = 'sess-1';

const widget = vi.hoisted(() => ({ connectionId: null as string | null, dataSource: null as unknown }));
const seen = vi.hoisted(() => ({ system: '' }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string): unknown[] => {
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    if (table === 'dashboard_widgets') {
      return [{ id: 'w-1', title: 'ARR', type: 'kpi', query: 'SELECT 1', dataSource: widget.dataSource, config: {}, connectionId: widget.connectionId }];
    }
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
        chain(() => (name(table) === 'runs' && values.status === 'running' ? [{ id: RUN, surface: 'dashboard', orgId: ORG }] : name(table) === 'runs' ? [{ id: RUN }] : [])),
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
vi.mock('../connectors/setup', () => ({ loadConnectorSetup: async () => ({ enabled: new Set() }) }));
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

const editWidget = async (org: string, connectionId: string | null) => {
  orgYaml.text = `connections:\n${org}`;
  widget.connectionId = connectionId;
  await executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', dashboardId: 'd-1', widgetId: 'w-1', message: 'Make it a bar chart', history: [], snowflakeConn: null } as never);
  expect(seen.system).toContain('You are editing widget "ARR" (id: w-1).');
  return seen.system;
};

beforeEach(() => {
  seen.system = '';
  widget.dataSource = null;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe("the edited widget's engine", () => {
  it("is the default's with one connection: PostgreSQL, and Snowflake as before", async () => {
    const pg = await editWidget(postgres(true), null);
    expect(pg).toContain('Data source: None (PostgreSQL query or inline data)');
    expect(pg).not.toContain('Snowflake query');
    expect(await editWidget(snowflake(true), null)).toContain('Data source: None (Snowflake query or inline data)');
  });

  it("is the widget's connection's, not the default's", async () => {
    expect(await editWidget(`${postgres(true)}${snowflake(false)}`, 'finance')).toContain('Data source: None (Snowflake query or inline data)');
    expect(await editWidget(`${snowflake(true)}${postgres(false)}`, 'app_db')).toContain('Data source: None (PostgreSQL query or inline data)');
  });

  it("is the default's when the widget records no connection, or one the run doesn't have", async () => {
    expect(await editWidget(`${postgres(true)}${snowflake(false)}`, null)).toContain('Data source: None (PostgreSQL query or inline data)');
    expect(await editWidget(`${postgres(true)}${snowflake(false)}`, 'removed')).toContain('Data source: None (PostgreSQL query or inline data)');
    expect(await editWidget(`${snowflake(true)}${postgres(false)}`, 'removed')).toContain('Data source: None (Snowflake query or inline data)');
  });

  it('shows a data source as it is stored', async () => {
    widget.dataSource = { kind: 'tool', tool: 'list_linear_issues', args: {} };
    expect(await editWidget(postgres(true), null)).toContain('Data source: {"kind":"tool","tool":"list_linear_issues","args":{}}');
  });
});
