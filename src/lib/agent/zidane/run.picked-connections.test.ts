import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A plain chat run limited to the connections picked in the composer's Sources:
 * its SQL tools and its prompt name only those, and one picked reads
 * like a single-connection org. Dashboard and builder runs too; saved
 * workflows keep every connection. The database is a stub; the agent answers.
 */

const ORG = '00000000-0000-0000-0000-0000000000b6';
const RUN = 'run-1';
const SESSION = 'sess-1';
const WORKFLOW_PROMPT = 'You are the churn agent.';

const workflow = vi.hoisted(() => ({ allowedTools: [] as string[] }));
const seen = vi.hoisted(() => ({ system: '', tools: {} as Record<string, { spec?: { description?: string; inputSchema?: { properties?: Record<string, { enum?: string[] }>; required?: string[] } } }> }));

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
const connectors = vi.hoisted(() => ({ enabled: new Set<string>() }));
vi.mock('../connectors/setup', () => ({ loadConnectorSetup: async () => ({ enabled: connectors.enabled }), loadRuntimeTools: async () => [] }));
const SQL_TOOLS = ['list_tables', 'describe_table', 'run_sql'].map((name) => ({ name, description: name, input_schema: { type: 'object', properties: {}, required: [] } }));
const SCOPE_CHECK = 'Use this as a FALLBACK to confirm data is in prod marts.';
vi.mock('../mcp-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mcp-server')>()),
  getAllTools: async (enabled: ReadonlySet<string>) => [
    ...SQL_TOOLS,
    { name: 'get_metrics_docs', description: 'docs', input_schema: { type: 'object', properties: {} } },
    ...(enabled.has('scoping') ? [{ name: 'check_data_availability', description: SCOPE_CHECK, input_schema: { type: 'object', properties: {}, required: [] } }] : []),
  ],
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
    seen.tools = tools as typeof seen.tools;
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

const BIGQUERY = `  public:
    type: bigquery
    label: Public data
    description: Public datasets.
    projectId: my-billing
    location: US
    datasets: [marts]
    auth: { mode: service-account-json, secretRef: secret:BQ }
`;

const execute = (connectionIds?: string[], extra: Record<string, unknown> = {}) =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'Who churned?', history: [], snowflakeConn: null, connectionIds, ...extra } as never);

const connectionProperty = (tool: string) => seen.tools[tool]?.spec?.inputSchema?.properties?.connection;

beforeEach(() => {
  seen.system = '';
  seen.tools = {};
  connectors.enabled = new Set();
  orgYaml.text = `connections:\n${SNOWFLAKE}${POSTGRES}${BIGQUERY}`;
  workflow.allowedTools = ['run_sql', 'describe_table', 'list_tables'];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('a chat run limited to the connections picked in the composer', () => {
  it('names only the one picked: no Connections section or `connection`, its dialect taught as a single-connection org', async () => {
    await execute(['app_db']);
    expect(seen.system).not.toContain('## Connections');
    expect(seen.system).not.toContain('finance');
    expect(seen.system).toContain('## SQL Dialect\n\nThe database is PostgreSQL');
    expect(seen.tools.run_sql?.spec?.description).toContain('Execute a read-only SQL query against PostgreSQL.');
    for (const tool of ['run_sql', 'describe_table', 'list_tables']) expect(connectionProperty(tool)).toBeUndefined();
  });

  it('lists only the picked ones in the Connections section and the `connection` enums', async () => {
    await execute(['public', 'finance']);
    expect(seen.system).toContain("## Connections\n\nThis conversation is limited to 2 of the org's 3 databases");
    expect(seen.system).toContain('- **`finance`**');
    expect(seen.system).toContain('- **`public`**');
    expect(seen.system).not.toContain('app_db');
    for (const tool of ['run_sql', 'describe_table', 'list_tables']) expect(connectionProperty(tool)?.enum).toEqual(['finance', 'public']);
  });

  it('is unchanged with none picked, or every connection', async () => {
    await execute();
    const all = seen.system;
    expect(all).toContain('This org has 3 databases.');
    expect(connectionProperty('run_sql')?.enum).toEqual(['finance', 'app_db', 'public']);
    await execute(['finance', 'app_db', 'public']);
    expect(seen.system).toBe(all);
  });

  it("keeps the prompt of an org with one connection with it picked, and invites no scope check on a stale pick, whose tools refuse", async () => {
    // The scoping connector on: the prompt invites the check only then.
    connectors.enabled = new Set(['scoping']);
    orgYaml.text = `connections:\n${SNOWFLAKE}`;
    await execute();
    const single = seen.system;
    await execute(['finance']);
    expect(seen.system).toBe(single);
    // A stale pick: the run has no connection (run-connections.test.ts), so neither does its prompt, nor a scope check to invite.
    await execute(['app_db']);
    expect(single).toContain('- **check_data_availability**: Confirm whether');
    expect(seen.system).not.toContain('- **check_data_availability**: Confirm whether');
    // Named once: the refusal.
    expect(seen.system.split('check_data_availability')).toHaveLength(2);
    expect(connectionProperty('run_sql')).toBeUndefined();
  });

  it("says in its prompt and tool text that check_data_availability refuses when the org's default isn't picked, and invites it nowhere else", async () => {
    connectors.enabled = new Set(['scoping']);
    for (const [picked, list] of [[['app_db'], 'app_db'], [['public', 'app_db'], 'app_db, public']] as const) {
      await execute([...picked]);
      expect(seen.system).toContain("`check_data_availability` checks only the org's default connection, which isn't one of the databases this conversation is limited to, so this conversation can't use it: every call is refused.");
      expect(seen.system.split('check_data_availability'), String(picked)).toHaveLength(2);
      expect(seen.tools.check_data_availability?.spec?.description).toBe(
        `Checks whether data is in the prod marts of the org's default connection, and only that one, so this conversation can't use it: every call is refused. This conversation is limited to the databases picked in the composer (${list}): "finance" isn't one of them. The user can add it in the composer's Sources. Look data up with list_tables and describe_table instead.`,
      );
    }
    await execute(['finance', 'app_db']);
    expect(seen.system).toContain('- **check_data_availability**: Confirm whether');
    // It checks the picked default, or another pick it names.
    expect(seen.tools.check_data_availability?.spec?.description).toContain(`${SCOPE_CHECK}\n\nWithout \`connection\` it checks the default connection, \`finance\` (Snowflake).`);
    expect(connectionProperty('check_data_availability')?.enum).toEqual(['finance', 'app_db']);
  });

  it('limits a dashboard run, whose widgets validate on the picked connection, in its prompt and tools', async () => {
    connectors.enabled = new Set(['snowflake', 'dashboard']);
    await execute(['public', 'finance'], { dashboardId: 'd-1' });
    expect(seen.system).toContain("## Connections\n\nThis conversation is limited to 2 of the org's 3 databases");
    expect(seen.system).not.toContain('app_db');
    for (const tool of ['run_sql', 'add_dashboard_widget']) expect(connectionProperty(tool)?.enum, tool).toEqual(['finance', 'public']);
  });

  it('limits a builder run, whose app queries test-run on the picked connection, in its prompt and tools', async () => {
    connectors.enabled = new Set(['snowflake', 'workflow-builder']);
    await execute(['public', 'finance'], { isBuilder: true });
    expect(seen.system).toContain("This conversation is limited to 2 of the org's 3 databases");
    expect(seen.system).not.toContain('app_db');
    for (const tool of ['run_sql', 'save_app_query']) expect(connectionProperty(tool)?.enum, tool).toEqual(['finance', 'public']);
  });

  it("keeps every connection in a saved workflow's run, whose saved SQL runs on the default", async () => {
    await execute(['app_db'], { workflowId: 'w-1' });
    expect(seen.system).toContain('This org has 3 databases.');
    expect(connectionProperty('run_sql')?.enum).toEqual(['finance', 'app_db', 'public']);
  });
});
