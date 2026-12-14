import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A saved workflow's run gets the Connections section (W.9): its
 * prompt is the workflow's own text, so with two or more connections and SQL
 * tools, the run adds what the mode prompts carry, or `run_sql`'s "see
 * Connections" points at nothing. The database is a stub; the agent answers.
 */

const ORG = '00000000-0000-0000-0000-0000000000b6';
const RUN = 'run-1';
const SESSION = 'sess-1';
const WORKFLOW_PROMPT = 'You are the churn agent.';

const workflow = vi.hoisted(() => ({ allowedTools: [] as string[] }));
const seen = vi.hoisted(() => ({ system: '', tools: [] as string[] }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string): unknown[] => {
    if (table === 'workflows') return [{ systemPrompt: WORKFLOW_PROMPT, allowedTools: workflow.allowedTools }];
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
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
        chain(() => (name(table) === 'runs' && values.status === 'running' ? [{ id: RUN, surface: 'chat', orgId: ORG }] : name(table) === 'runs' ? [{ id: RUN }] : [])),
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
const SQL_TOOLS = ['list_tables', 'describe_table', 'run_sql'].map((name) => ({ name, description: name, input_schema: { type: 'object', properties: {}, required: [] } }));
vi.mock('../mcp-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mcp-server')>()),
  getAllTools: async () => [...SQL_TOOLS, { name: 'get_metrics_docs', description: 'docs', input_schema: { type: 'object', properties: {} } }],
}));
vi.mock('../tools/config-proposal', () => ({ runGetsConfigProposalTool: async () => false }));
vi.mock('../tools/github', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/github')>()),
  withMetricsDocsDescription: (tools: unknown) => tools,
}));
vi.mock('../memory-extractor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory-extractor')>()),
  extractSessionMemory: vi.fn(async () => {}),
}));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  createAgent: ({ system, tools }: { system: string; tools: Record<string, unknown> }) => {
    seen.system = system;
    seen.tools = Object.keys(tools);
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

const SNOWFLAKE = `  finance:
    type: snowflake
    label: Finance
    description: The finance warehouse.
    default: true
    account: a
    username: u
    warehouse: w
    database: REPORTING
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SF }
`;
const POSTGRES = `  app_db:
    type: postgres
    label: App database
    description: The live app database.
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:PG }
`;

const execute = () =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', workflowId: 'w-1', message: 'Who churned?', history: [], snowflakeConn: null } as never);

beforeEach(() => {
  seen.system = '';
  seen.tools = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe("a saved workflow's run and the org's connections", () => {
  it('adds the Connections section after the workflow prompt with two connections and SQL tools', async () => {
    orgYaml.text = `connections:\n${SNOWFLAKE}${POSTGRES}`;
    workflow.allowedTools = ['run_sql', 'describe_table'];
    await execute();
    expect(seen.tools).toContain('run_sql');
    expect(seen.system.startsWith(WORKFLOW_PROMPT)).toBe(true);
    expect(seen.system).toContain('## Connections\n\nThis org has 2 databases.');
    expect(seen.system).toContain('### `app_db`\n\n**PostgreSQL dialect**');
  });

  it('adds nothing without SQL tools, or with one Snowflake connection', async () => {
    orgYaml.text = `connections:\n${SNOWFLAKE}${POSTGRES}`;
    workflow.allowedTools = ['get_metrics_docs'];
    await execute();
    expect(seen.system).toContain(WORKFLOW_PROMPT);
    expect(seen.system).not.toContain('## Connections');

    orgYaml.text = `connections:\n${SNOWFLAKE}`;
    workflow.allowedTools = ['run_sql'];
    await execute();
    expect(seen.system).toContain(WORKFLOW_PROMPT);
    expect(seen.system).not.toContain('## Connections');
  });
});
