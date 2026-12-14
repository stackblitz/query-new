import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A chat reply names the connection its run's SQL ran on (W.8): the
 * saved reply's metadata.connection_id and the run's `done` event carry it, so
 * the answer's Download CSV posts it. With W.9 that is the connection run_sql's
 * results named (the run's query log, seeded here). A run without a warehouse
 * client names none. The database is a recording stub (as run.eval-memory.test.ts); the
 * agent only answers.
 */

const ORG = '00000000-0000-0000-0000-0000000000b4';
const RUN = 'run-1';
const QUEUED = 'run-2';
const SESSION = 'sess-1';

const dialect = new PgDialect();
const runUpdates = vi.hoisted(() => [] as { status?: string; where: string; params: unknown[] }[]);
// The run's status when its own process writes its terminal one: what that write's guard sees.
const current = vi.hoisted(() => ({ status: 'running' }));
const claim = vi.hoisted(() => ({ surface: 'chat' }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string, fields: string[]): unknown[] => {
    if (table === 'runs' && fields.includes('messageId')) return [{ id: QUEUED, userId: 'u-2', messageId: 'm-2', dashboardId: null, workflowId: null }];
    if (table === 'runs' && fields.length === 1 && fields[0] === 'status') return [{ status: current.status }];
    if (table === 'messages' && fields.includes('createdByUserId')) return [{ content: 'And last month?', metadata: null, createdByUserId: 'u-2' }];
    if (table === 'messages') return [{ id: 'm-2', role: 'user', content: 'And last month?', metadata: null }];
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    return [];
  };
  const chain = (rows: () => unknown, onWhere?: (cond: never) => void): object =>
    new Proxy(() => {}, {
      get: (_t, prop) =>
        prop === 'then'
          ? (resolve: (v: unknown) => void) => resolve(rows())
          : (...args: unknown[]) => {
              if (prop === 'where') onWhere?.(args[0] as never);
              return chain(rows, onWhere);
            },
    });
  const db = {
    select: (fields: Record<string, unknown> = {}) => ({
      from: (table: unknown) => chain(() => selectRows(name(table), Object.keys(fields))),
    }),
    update: (table: unknown) => ({
      set: (values: { status?: string }) => {
        if (name(table) !== 'runs') return chain(() => []);
        if (values.status === 'running') return chain(() => [{ id: RUN, surface: claim.surface, orgId: ORG }]);
        const write = { status: values.status, where: '', params: [] as unknown[] };
        runUpdates.push(write);
        // The terminal write matches only if its guard admits the run's current status.
        const admits = () => {
          const listed = write.params.includes(current.status);
          // `in (…)` admits the statuses listed; `not in (…)` and `<>` the others.
          return / in \(/.test(write.where) && !/ not in \(/.test(write.where) ? listed : !listed;
        };
        return chain(
          () => (admits() ? [{ id: RUN }] : []),
          (cond) => Object.assign(write, (({ sql: where, params }) => ({ where, params }))(dialect.sqlToQuery(cond))),
        );
      },
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, unknown>) => {
        inserts.push({ table: name(table), row });
        return chain(() => []);
      },
    }),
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
vi.mock('@/lib/org-config/current', () => ({ getPromptConfig: async () => ({}), getOrgLlmSection: async () => undefined }));
vi.mock('../connectors/setup', () => ({ loadConnectorSetup: async () => ({ enabled: [] }), loadRuntimeTools: async () => [] }));
vi.mock('../mcp-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mcp-server')>()),
  getAllTools: async () => [],
}));
vi.mock('../prompts/chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prompts/chat')>()),
  analyticsSystemPrompt: () => 'system',
}));
vi.mock('../tools/config-proposal', () => ({ runGetsConfigProposalTool: async () => false }));
vi.mock('../tools/github', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/github')>()),
  withMetricsDocsDescription: (tools: unknown) => tools,
}));
const extractSessionMemory = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../memory-extractor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory-extractor')>()),
  extractSessionMemory,
}));
const inserts = vi.hoisted(() => [] as { table: string; row: Record<string, unknown> }[]);
// The agent's answer.
const answer = vi.hoisted(() => ({ text: 'MRR was $1.2M.' }));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  // An agent that answers.
  createAgent: () => ({
    run: async ({ hooks }: { hooks: Record<string, (h: unknown) => unknown> }) => {
      await hooks['stream:text']({ turnId: 't1', delta: answer.text });
      await hooks['turn:after']({ turnId: 't1', usage: { finishReason: 'stop' } });
    },
    destroy: async () => {},
    steer: () => true,
  }),
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
// The connections the run's run_sql calls ran on, as their results named them.
const ranOn = vi.hoisted(() => [] as (string | undefined)[]);
// Statements of their own, with the connection each ran on.
const ranSql = vi.hoisted(() => [] as [string, string][]);
vi.mock('@/lib/artifacts/sql', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/artifacts/sql')>();
  return {
    ...actual,
    createRunQueryLog: () => {
      const log = actual.createRunQueryLog();
      for (const c of ranOn) log.record('SELECT 1', { limit: 500 }, { columns: ['A'], row_count: 1 }, c);
      for (const [sql, c] of ranSql) log.record(sql, { limit: 500 }, { columns: ['A'], row_count: 1 }, c);
      return log;
    },
  };
});
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));

const { executeRunZidane } = await import('./run');

const execute = (snowflakeConn: unknown) =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn } as never);

// A "View SQL Query" block of the answer, as the chat prompt has the agent write it.
const sqlBlock = (sql: string) => `<details>\n<summary>View SQL Query</summary>\n\n\`\`\`sql\n${sql}\n\`\`\`\n</details>`;

const reply = () => inserts.find((i) => i.table === 'messages' && i.row.role === 'assistant')?.row;
const done = () => inserts.find((i) => i.table === 'run_events' && i.row.type === 'done')?.row.data as Record<string, unknown> | undefined;

beforeEach(() => {
  inserts.length = 0;
  runUpdates.length = 0;
  current.status = 'running';
  ranOn.length = 0;
  ranSql.length = 0;
  answer.text = 'MRR was $1.2M.';
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe("a reply's connection", () => {
  it("is the run's connection, on the saved reply and its done event", async () => {
    await execute({ connectionId: 'finance' });
    expect(reply()?.metadata).toMatchObject({ connection_id: 'finance' });
    expect(done()).toMatchObject({ replyId: reply()?.id, connectionId: 'finance' });
  });

  it('is the connection run_sql ran on when that is not the run\'s (W.9)', async () => {
    ranOn.push('sales');
    await execute({ connectionId: 'finance' });
    expect(reply()?.metadata).toMatchObject({ connection_id: 'sales' });
    expect(done()).toMatchObject({ replyId: reply()?.id, connectionId: 'sales' });
  });

  // Not absent: a reply with none is taken for one from before #657, whose download follows the one-time pin.
  it('is null when run_sql ran on two connections: one reply-level id would be wrong for one of them', async () => {
    ranOn.push('sales', 'finance');
    await execute({ connectionId: 'finance' });
    expect(reply()?.metadata).toMatchObject({ connection_id: null });
    expect(done()).toMatchObject({ replyId: reply()?.id, connectionId: null });
  });

  it('records no statements when the SQL ran on one connection: the reply-level one names it', async () => {
    ranSql.push(['SELECT mrr FROM sales', 'sales']);
    answer.text = `MRR was $1.2M.\n\n${sqlBlock('SELECT mrr FROM sales')}`;
    await execute({ connectionId: 'finance' });
    expect(reply()?.metadata).toMatchObject({ connection_id: 'sales' });
    expect(reply()?.metadata).not.toHaveProperty('statement_connections');
    expect(done()).not.toHaveProperty('statementConnections');
  });

  it('is absent when the run has no warehouse client', async () => {
    await execute(null);
    expect(reply()).toBeDefined();
    expect(reply()?.metadata ?? {}).not.toHaveProperty('connection_id');
    expect(done()).not.toHaveProperty('connectionId');
  });
});

describe("a reply's statements' connections", () => {
  it('names the connection each statement the reply shows ran on, on the saved reply and its done event', async () => {
    ranSql.push(['SELECT region, mrr FROM sales', 'sales'], ['SELECT arr\nFROM finance;', 'finance'], ['SELECT 1 FROM probe', 'finance']);
    answer.text = `MRR by region:\n\n${sqlBlock('SELECT region, mrr FROM sales')}\n\nARR:\n\n${sqlBlock('SELECT arr FROM finance')}`;
    await execute({ connectionId: 'finance' });
    const statements = [
      { sql: 'SELECT region, mrr FROM sales', connection: 'sales' },
      { sql: 'SELECT arr FROM finance', connection: 'finance' },
    ];
    expect(reply()?.metadata).toMatchObject({ connection_id: null, statement_connections: statements });
    expect(done()).toMatchObject({ replyId: reply()?.id, connectionId: null, statementConnections: statements });
  });

  it('records none when the reply shows no SQL that ran', async () => {
    ranSql.push(['SELECT mrr FROM sales', 'sales'], ['SELECT arr FROM finance', 'finance']);
    await execute({ connectionId: 'finance' });
    expect(reply()?.metadata).toMatchObject({ connection_id: null });
    expect(reply()?.metadata).not.toHaveProperty('statement_connections');
    expect(done()).not.toHaveProperty('statementConnections');
  });
});

describe("a reply's Sources", () => {
  it('records each connection its SQL ran on and how many statements, shown in the reply or not, on the saved reply and its done event', async () => {
    ranSql.push(['SELECT mrr FROM sales', 'sales'], ['SELECT arr FROM finance', 'finance'], ['SELECT churn FROM finance', 'finance'], ['SELECT arr FROM finance;', 'finance']);
    answer.text = `MRR by region:\n\n${sqlBlock('SELECT mrr FROM sales')}`;
    await execute({ connectionId: 'finance' });
    const sources = [{ connection: 'sales', queries: 1 }, { connection: 'finance', queries: 2 }];
    expect(reply()?.metadata).toMatchObject({ connection_id: null, query_sources: sources });
    expect(done()).toMatchObject({ replyId: reply()?.id, connectionId: null, querySources: sources });
  });

  it('records none when the SQL ran on one connection, so a single-connection org sees no change', async () => {
    ranSql.push(['SELECT mrr FROM sales', 'finance'], ['SELECT arr FROM finance', 'finance']);
    await execute({ connectionId: 'finance' });
    expect(reply()?.metadata).toMatchObject({ connection_id: 'finance' });
    expect(reply()?.metadata).not.toHaveProperty('query_sources');
    expect(done()).not.toHaveProperty('querySources');
  });

  it("leaves the answer's text as the model wrote it", async () => {
    ranSql.push(['SELECT mrr FROM sales', 'sales'], ['SELECT arr FROM finance', 'finance']);
    await execute({ connectionId: 'finance' });
    expect(reply()?.content).toBe('MRR was $1.2M.');
  });
});
