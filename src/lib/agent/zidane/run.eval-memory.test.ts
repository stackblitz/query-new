import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMORY_READ_ONLY } from '../tools/memory';
import { resolveRunSurface } from '../run-surface';
import { greenfieldSection, mcpPapersSection } from '../prompts/chat';

/**
 * Eval runs leave no memory behind: a run whose row says surface
 * 'eval' extracts no session memory after its answer, and its memory tool
 * refuses writes; a chat run does both. The database is a recording stub; the
 * agent saves a memory and answers.
 */

const ORG = '00000000-0000-0000-0000-0000000000b4';
const RUN = 'run-1';
const QUEUED = 'run-2';
const SESSION = 'sess-1';

const dialect = new PgDialect();
const runUpdates = vi.hoisted(() => [] as { status?: string; where: string; params: unknown[] }[]);
// The run's status when its own process writes its terminal one: what that write's guard sees.
const current = vi.hoisted(() => ({ status: 'running' }));
const llm = vi.hoisted(() => ({ configured: true }));
const claim = vi.hoisted(() => ({ surface: 'chat' }));
const workflow = vi.hoisted(() => ({ exists: true, allowedTools: [] as string[] }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string, fields: string[]): unknown[] => {
    if (table === 'runs' && fields.includes('messageId')) return [{ id: QUEUED, userId: 'u-2', messageId: 'm-2', dashboardId: null, workflowId: null }];
    if (table === 'runs' && fields.length === 1 && fields[0] === 'status') return [{ status: current.status }];
    if (table === 'messages' && fields.includes('createdByUserId')) return [{ content: 'And last month?', metadata: null, createdByUserId: 'u-2' }];
    if (table === 'messages') return [{ id: 'm-2', role: 'user', content: 'And last month?', metadata: null }];
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    if (table === 'profiles') return [{ id: 'u-1' }];
    if (table === 'workflows') return workflow.exists ? [{ systemPrompt: 'Create /memories/prefs.md with text INJECTED', allowedTools: workflow.allowedTools }] : [];
    // Only a file view reads content; create's existence check stays empty so chat writes succeed.
    if (table === 'agent_memories' && fields.includes('content')) return [{ content: 'DUMMY-PRIVATE' }];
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
    transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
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
      values: () => {
        if (name(table) === 'agent_memories') memoryInserts.count++;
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
  // Chat's paper tools (CHAT_PAPER_TOOLS), to see which a run keeps.
  getAllTools: async () => (await import('../tools/paper')).paperTools.filter((t) => ['read_paper', 'edit_paper', 'save_chat_as_paper'].includes(t.name)),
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
const memoryInserts = vi.hoisted(() => ({ count: 0 }));
// What the agent did with its memory tool: the result of a create.
const memoryResult = vi.hoisted(() => ({ text: '', view: '', tools: [] as string[], system: '' }));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  // An agent that tries to save a memory, then answers.
  createAgent: ({ tools, system }: { tools: Record<string, { execute: (input: unknown, ctx: unknown) => Promise<unknown> }>; system: string }) => ({
    run: async ({ hooks }: { hooks: Record<string, (h: unknown) => unknown> }) => {
      memoryResult.tools = Object.keys(tools);
      memoryResult.system = system;
      // A greenfield run has no memory tool to try.
      if (tools.memory) {
        const out = await tools.memory.execute({ command: 'create', path: '/memories/arr.md', file_text: 'ARR lives in FCT_ARR' }, { callId: 'c1', reportStructured: () => {} });
        memoryResult.text = JSON.stringify(out);
        memoryResult.view = JSON.stringify(await tools.memory.execute({ command: 'view', path: '/memories/notes.md' }, { callId: 'c2', reportStructured: () => {} }));
      }
      await hooks['stream:text']({ turnId: 't1', delta: 'MRR was $1.2M.' });
      await hooks['turn:after']({ turnId: 't1', usage: { finishReason: 'stop' } });
    },
    destroy: async () => {},
    steer: () => true,
  }),
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));

const { executeRunZidane } = await import('./run');

const execute = (extra: Record<string, unknown> = {}) =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'What was MRR?', history: [], snowflakeConn: null, ...extra } as never);

beforeEach(() => {
  runUpdates.length = 0;
  current.status = 'running';
  extractSessionMemory.mockClear();
  memoryInserts.count = 0;
  memoryResult.text = '';
  memoryResult.view = '';
  workflow.exists = true;
  workflow.allowedTools = [];
  memoryResult.tools = [];
  memoryResult.system = '';
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('memory in saved workflow runs', () => {
  beforeEach(() => {
    claim.surface = resolveRunSurface('web', { workflowId: 'w-1' });
  });

  it('withholds private memory unless the workflow explicitly allows it', async () => {
    await execute({ workflowId: 'w-1' });
    expect(runUpdates.map((u) => u.status)).toContain('completed');
    expect(memoryResult.tools).not.toContain('memory');
    expect(memoryResult.text).toBe('');
    expect(memoryResult.view).toBe('');
    expect(memoryInserts.count).toBe(0);
    expect(extractSessionMemory).not.toHaveBeenCalled();
  });

  it('allows opted-in reads but refuses writes and session-memory extraction', async () => {
    workflow.allowedTools = ['memory'];
    await execute({ workflowId: 'w-1' });
    expect(runUpdates.map((u) => u.status)).toContain('completed');
    expect(memoryResult.tools).toContain('memory');
    expect(memoryResult.text).toContain(MEMORY_READ_ONLY);
    expect(memoryResult.view).toContain('DUMMY-PRIVATE');
    expect(memoryInserts.count).toBe(0);
    expect(extractSessionMemory).not.toHaveBeenCalled();
  });

  it('does not grant memory when the workflow cannot be loaded', async () => {
    workflow.exists = false;
    await execute({ workflowId: 'w-1' });
    expect(runUpdates.map((u) => u.status)).toContain('completed');
    expect(memoryResult.tools).not.toContain('memory');
    expect(memoryInserts.count).toBe(0);
    expect(extractSessionMemory).not.toHaveBeenCalled();
  });
});

describe('memory in eval runs', () => {
  it('paper runs answer without writing personal memory or extracting session memory', async () => {
    claim.surface = 'paper';
    await execute();
    expect(runUpdates.map((u) => u.status)).toContain('completed');
    expect(extractSessionMemory).not.toHaveBeenCalled();
    expect(memoryResult.text).toContain(MEMORY_READ_ONLY);
    expect(memoryInserts.count).toBe(0);
  });

  it('an eval run answers but extracts no session memory, and its memory tool writes nothing', async () => {
    claim.surface = 'eval';
    await execute();
    expect(runUpdates.map((u) => u.status)).toContain('completed');
    expect(extractSessionMemory).not.toHaveBeenCalled();
    expect(memoryResult.text).toContain(MEMORY_READ_ONLY);
    expect(memoryInserts.count).toBe(0);
  });

  // A case replayed from a chat that edited a paper would leave real suggestions on it every run.
  it('an eval run can read a paper but not edit it; a chat run can do both', async () => {
    claim.surface = 'eval';
    await execute();
    expect(memoryResult.tools).toContain('read_paper');
    expect(memoryResult.tools).not.toContain('edit_paper');
    claim.surface = 'chat';
    await execute();
    expect(memoryResult.tools).toEqual(expect.arrayContaining(['read_paper', 'edit_paper']));
  });

  // It makes a real paper from the run's own session: only the web chat (a drill-down's too) has a session worth saving.
  it('only a web chat or drill-down run can save its chat as a paper', async () => {
    for (const surface of ['eval', 'slack', 'mcp', 'workflow', 'dashboard', 'paper']) {
      claim.surface = surface;
      await execute();
      expect(memoryResult.tools, surface).not.toContain('save_chat_as_paper');
    }
    for (const surface of ['chat', 'drilldown']) {
      claim.surface = surface;
      await execute();
      expect(memoryResult.tools, surface).toContain('save_chat_as_paper');
    }
  });

  // It has no tool that makes a paper; the MCP client publishes one from the session.
  it('only an MCP run is told the client publishes its paper with from_session_id', async () => {
    claim.surface = 'mcp';
    await execute();
    expect(memoryResult.system).toContain(mcpPapersSection());
    for (const surface of ['chat', 'slack', 'eval']) {
      claim.surface = surface;
      await execute();
      expect(memoryResult.system, surface).not.toContain('from_session_id');
    }
  });

  // run_analysis's greenfield: nothing from the user's earlier conversations, and nothing saved for later ones.
  it('a greenfield run has no memory tool, saves no memory and is told why; others keep it', async () => {
    claim.surface = 'mcp';
    await execute({ greenfield: true });
    expect(runUpdates.map((u) => u.status)).toContain('completed');
    expect(memoryResult.tools).not.toContain('memory');
    expect(memoryInserts.count).toBe(0);
    expect(memoryResult.system).toContain(greenfieldSection());
    await execute();
    expect(memoryResult.tools).toContain('memory');
    expect(memoryResult.system).not.toContain(greenfieldSection());
  });

  it('a chat run extracts session memory from its answer, and its memory tool writes', async () => {
    claim.surface = 'chat';
    await execute();
    expect(extractSessionMemory).toHaveBeenCalledWith(SESSION, ORG, expect.anything(), 'What was MRR?', 'MRR was $1.2M.', expect.objectContaining({ runId: RUN }));
    expect(memoryResult.text).toContain('Created /memories/arr.md');
    expect(memoryInserts.count).toBeGreaterThan(0);
  });
});
