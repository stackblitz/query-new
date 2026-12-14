import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A run's process that outlives the stale-run sweep: the sweep has
 * already failed the run and started the session's next queued run, so the
 * late process must neither overwrite the sweep's failure nor start a second
 * run. A cancelled run still hands its queue on. The database is a recording
 * stub; the run fails through the no-LLM path (failRun) or completes with an
 * agent that answers at once.
 */

const ORG = '00000000-0000-0000-0000-0000000000b3';
const RUN = 'run-1';
const QUEUED = 'run-2';
const SESSION = 'sess-1';

const dialect = new PgDialect();
const runUpdates = vi.hoisted(() => [] as { status?: string; where: string; params: unknown[] }[]);
// The run's status when its own process writes its terminal one: what that write's guard sees.
const current = vi.hoisted(() => ({ status: 'running' }));
const llm = vi.hoisted(() => ({ configured: false }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string, fields: string[]): unknown[] => {
    if (table === 'runs' && fields.includes('messageId')) return [{ id: QUEUED, userId: 'u-2', messageId: 'm-2', dashboardId: null, workflowId: null }];
    if (table === 'runs' && fields.length === 1 && fields[0] === 'status') return [{ status: current.status }];
    if (table === 'messages' && fields.includes('createdByUserId')) return [{ content: 'And last month?', metadata: null, createdByUserId: 'u-2' }];
    if (table === 'messages') return [{ id: 'm-2', role: 'user', content: 'And last month?', metadata: null }];
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    if (table === 'profiles') return [{ email: 'u-2@example.test' }];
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
        if (values.status === 'running') return chain(() => [{ id: RUN, surface: 'chat', orgId: ORG }]);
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
  getLlmProviderConfig: async () => {
    if (!llm.configured) throw new Error('No LLM is set up for this organization.');
    return { provider: 'anthropic', defaultModel: 'm', models: [] };
  },
  agentRunModel: () => 'm',
  resolveModelId: () => 'm',
  buildAgentProviders: async () => ({ provider: {}, model: 'test-model', targets: [{ catalogId: 'test-model', model: 'test-model', provider: 'anthropic', name: 'anthropic' }] }),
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
vi.mock('../memory-extractor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory-extractor')>()),
  extractSessionMemory: async () => {},
}));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  // An agent that answers at once.
  createAgent: () => ({ run: async () => {}, destroy: async () => {}, steer: () => true }),
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess: async () => ({ role: 'editor' }) }));
vi.mock('@/lib/admin', () => ({ getOrgAccess: async () => ({ role: 'member', disabled: false }) }));
vi.mock('../run-target-access', () => ({ checkRunTargetAccess: async () => null }));

const { executeRunZidane } = await import('./run');

const execute = () =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null } as never);
// Long enough for the un-awaited start (warehouse, history, executeRun) to land.
const settle = () => new Promise((r) => setTimeout(r, 50));

beforeEach(() => {
  runUpdates.length = 0;
  current.status = 'running';
  llm.configured = false;
  executeRun.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe("a run's process ending after the stale-run sweep failed its run", () => {
  it('fails only a run that is still running, pending or queued, never one already failed', async () => {
    await execute();
    const [write] = runUpdates;
    expect(write.status).toBe('failed');
    expect(write.where).toMatch(/"status" in \(\$\d+, \$\d+, \$\d+\)/);
    expect(write.params).toEqual(expect.arrayContaining(['running', 'pending', 'queued']));
    expect(write.params).not.toContain('failed');
  });

  it("doesn't start the next queued run when failing: the sweep already started it", async () => {
    current.status = 'failed';
    await execute();
    await settle();
    expect(executeRun).not.toHaveBeenCalled();
  });

  it("doesn't start the next queued run when completing, nor mark the run completed", async () => {
    llm.configured = true;
    current.status = 'failed';
    await execute();
    await settle();
    const [write] = runUpdates;
    expect(write.status).toBe('completed');
    expect(write.where).toMatch(/"status" not in/);
    expect(write.params).toEqual(expect.arrayContaining(['cancelled', 'failed']));
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('still hands the queue on from a run it fails or completes itself', async () => {
    await execute();
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: QUEUED, sessionId: SESSION })));

    executeRun.mockClear();
    llm.configured = true;
    await execute();
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: QUEUED, sessionId: SESSION })));
  });

  it('still hands the queue on from a cancelled run, whose process the cancel route leaves it to', async () => {
    current.status = 'cancelled';
    await execute();
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: QUEUED })));

    executeRun.mockClear();
    llm.configured = true;
    await execute();
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: QUEUED })));
  });
});
