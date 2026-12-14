import { getTableName, type Table } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A monitor run: a scheduled update the owner gets on a timer. It
 * has its own prompt and a default-deny tool list, never touches the chat's
 * frozen prompt, starts with no history and no session memory, and cannot be
 * steered. A plain chat run in the same harness shows each assertion can fail:
 * it gets the runtime connector tools, reads its snapshot, recalls memory and
 * polls for steers. The database is a stub; every connector is on and a
 * warehouse is set up, so nothing is missing for another reason.
 */

const ORG = '00000000-0000-0000-0000-0000000000b5';
const RUN = 'run-1';
const SESSION = 'sess-1';
const RUNTIME_TOOL = 'runtime_sentinel';

const claim = vi.hoisted(() => ({ surface: 'monitor', monitorId: null as string | null }));
const seen = vi.hoisted(() => ({ tools: [] as string[], system: '', systemFreeze: undefined as unknown, prompt: undefined as unknown, runUpdates: [] as Record<string, unknown>[] }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string, fields: string[]): unknown[] => {
    if (table === 'runs' && fields.includes('orgActive')) return [{ status: 'running', orgActive: true }];
    if (table === 'runs' && fields.length === 1 && fields[0] === 'status') return [{ status: 'running' }];
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    return [];
  };
  const chain = (rows: () => unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve(rows()) : () => chain(rows)),
    });
  const db = {
    transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    select: (fields: Record<string, unknown> = {}) => ({
      from: (table: unknown) => chain(() => selectRows(name(table), Object.keys(fields))),
    }),
    update: (table: unknown) => ({
      set: (values: { status?: string }) => {
        if (name(table) === 'runs') seen.runUpdates.push(values);
        return chain(() => (name(table) === 'runs' && values.status === 'running' ? [{ id: RUN, surface: claim.surface, orgId: ORG, monitorId: claim.monitorId }] : [{ id: RUN }]));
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
  getLlmProviderConfig: async () => ({ provider: 'anthropic', defaultModel: 'm', models: [] }),
  agentRunModel: () => 'm',
  resolveModelId: () => 'm',
  buildAgentProviders: async () => ({ provider: {}, model: 'test-model', targets: [{ catalogId: 'test-model', model: 'test-model', provider: 'anthropic', name: 'anthropic' }] }),
}));
vi.mock('@/lib/org-config/current', () => ({ getPromptConfig: async () => ({}), getOrgLlmSection: async () => undefined }));
// Every connector on, and a runtime tool that only plain chat may get.
vi.mock('../connectors/setup', async () => ({
  loadConnectorSetup: async () => ({ enabled: (await import('../connectors/registry')).ALL_CONNECTOR_TYPES, deploymentEnv: false, secrets: async () => '' }),
  loadRuntimeTools: async () => [{ name: 'runtime_sentinel', description: 'A runtime connector tool.', input_schema: { type: 'object', properties: {} } }],
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => true) }));
vi.mock('../prompts/chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prompts/chat')>()),
  analyticsSystemPrompt: () => 'CHAT-PROMPT',
}));
vi.mock('../prompts/monitor', () => ({ monitorSystemPrompt: () => 'MONITOR-PROMPT' }));
vi.mock('../tools/config-proposal', () => ({ runGetsConfigProposalTool: async () => false }));
vi.mock('../tools/github', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/github')>()),
  withMetricsDocsDescription: (tools: unknown) => tools,
}));
const snapshots = vi.hoisted(() => ({ load: vi.fn(async () => undefined), save: vi.fn(async () => {}) }));
vi.mock('./prompt-snapshot-store', () => ({ loadPromptSnapshot: snapshots.load, savePromptSnapshot: snapshots.save }));
const retrieveSessionMemory = vi.hoisted(() => vi.fn(async () => ''));
vi.mock('../memory-retriever', () => ({ retrieveSessionMemory }));
const extractSessionMemory = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../memory-extractor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../memory-extractor')>()),
  extractSessionMemory,
}));
const buildHistoryTurns = vi.hoisted(() => vi.fn((..._args: unknown[]) => []));
vi.mock('./prompt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./prompt')>()),
  buildHistoryTurns,
}));
const claimPendingSteers = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../run-steering', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../run-steering')>()),
  claimPendingSteers,
}));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  // Records what it was given, outlasts one steer poll, then answers.
  createAgent: ({ tools, system }: { tools: Record<string, unknown>; system: string }) => ({
    run: async ({ hooks, systemFreeze, prompt }: { hooks: Record<string, (h: unknown) => unknown>; systemFreeze?: unknown; prompt: unknown }) => {
      seen.prompt = prompt;
      seen.tools = Object.keys(tools);
      seen.system = system;
      seen.systemFreeze = systemFreeze;
      await vi.advanceTimersByTimeAsync(2_100);
      await hooks['stream:text']({ turnId: 't1', delta: 'Signups are flat since the last update.' });
      await hooks['turn:after']({ turnId: 't1', usage: { finishReason: 'stop' } });
    },
    destroy: async () => {},
    steer: () => true,
  }),
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('../run-manager', () => ({ executeRun: vi.fn(async () => {}) }));

const { executeRunZidane } = await import('./run');
const { monitorTools, ALL_CONNECTOR_TYPES } = await import('../connectors/registry');

// More than the window that triggers session-memory recall (run.ts: history.length > 8).
const HISTORY = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}` }));

const execute = (extra: Record<string, unknown> = {}) =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'Scheduled update 2 of 5', history: HISTORY, snowflakeConn: null, ...extra } as never);
const monitorRun = (extra: Record<string, unknown> = {}) => {
  claim.surface = 'monitor';
  claim.monitorId = 'mon-1';
  return execute({ monitor: { monitorId: 'mon-1', slotNumber: 2 }, ...extra });
};

// Two people in the chat: a run with them gets a participants section and the sender's name on its message.
const PARTICIPANTS = { sessionParticipants: [{ email: 'alice@example.com', role: 'owner' }, { email: 'bob@example.com', role: 'editor' }], senderEmail: 'alice@example.com' };

// The monitor surface with every connector on: warehouse SQL and schema, Python, charts, dbt, lineage and the analysis review.
const MONITOR_TOOL_NAMES = [
  'list_tables', 'describe_table', 'run_sql',
  'execute_python',
  'generate_chart',
  'get_dbt_file', 'search_dbt_code', 'get_metrics_docs',
  'get_model_lineage',
  'review_analysis',
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  claim.monitorId = null;
  seen.tools = [];
  seen.system = '';
  seen.systemFreeze = undefined;
  seen.prompt = undefined;
  seen.runUpdates = [];
  for (const fn of [snapshots.load, snapshots.save, retrieveSessionMemory, extractSessionMemory, buildHistoryTurns, claimPendingSteers]) fn.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a monitor run', () => {
  it('gets exactly the monitor tools, and nothing interactive, scheduling, writing or from a runtime connector', async () => {
    await monitorRun({ storyBlocks: false });
    expect(monitorTools(ALL_CONNECTOR_TYPES).map((t) => t.name).sort()).toEqual([...MONITOR_TOOL_NAMES].sort());
    expect([...seen.tools].sort()).toEqual([...MONITOR_TOOL_NAMES].sort());
    for (const absent of ['ask_user', 'memory', 'spawn', 'create_plan', 'update_plan_step', 'revise_plan', 'create_scheduled_query', 'create_monitor', 'propose_config_edit', 'deep_research', RUNTIME_TOOL]) {
      expect(seen.tools, absent).not.toContain(absent);
    }
  });

  it('gets render_block only when its story setting is on', async () => {
    await monitorRun();
    expect([...seen.tools].sort()).toEqual([...MONITOR_TOOL_NAMES, 'render_block'].sort());
  });

  it('uses the monitor prompt and neither reads nor writes a frozen prompt', async () => {
    await monitorRun();
    expect(seen.system.startsWith('MONITOR-PROMPT')).toBe(true);
    expect(seen.system).not.toContain('CHAT-PROMPT');
    expect(seen.systemFreeze).toBeUndefined();
    expect(snapshots.load).not.toHaveBeenCalled();
    expect(snapshots.save).not.toHaveBeenCalled();
  });

  it('starts with no history and no session memory, and extracts none after', async () => {
    await monitorRun();
    expect(buildHistoryTurns).toHaveBeenCalledWith([], expect.anything());
    expect(retrieveSessionMemory).not.toHaveBeenCalled();
    expect(extractSessionMemory).not.toHaveBeenCalled();
  });

  it.each([
    ['a chat row started with a monitor', 'chat', null, { monitorId: 'mon-1', slotNumber: 2 }],
    ["another monitor's row", 'monitor', 'mon-2', { monitorId: 'mon-1', slotNumber: 2 }],
    ['a chat row carrying a monitor_id, started without one', 'chat', 'mon-1', undefined],
  ])('fails, running nothing, for %s', async (_n, surface, monitorId, monitor) => {
    claim.surface = surface;
    claim.monitorId = monitorId;
    await execute(monitor ? { monitor } : {});
    expect(seen.system).toBe('');
    expect(extractSessionMemory).not.toHaveBeenCalled();
    expect(seen.runUpdates).toContainEqual(expect.objectContaining({ status: 'failed', error: 'A scheduled update must be started by its monitor.' }));
  });

  it('carries no participants section and no sender name, whatever the caller passes', async () => {
    await monitorRun(PARTICIPANTS);
    expect(seen.system).not.toContain('collaborative analysis session');
    expect(seen.prompt).toBe('Scheduled update 2 of 5');
  });

  it('is not steerable', async () => {
    await monitorRun();
    expect(claimPendingSteers).not.toHaveBeenCalled();
  });

  it('fails, rather than running as plain chat, when its row is a monitor run but no monitor started it', async () => {
    claim.surface = 'monitor';
    await execute();
    expect(seen.system).toBe('');
    expect(seen.runUpdates).toContainEqual(expect.objectContaining({ status: 'failed', error: 'A scheduled update must be started by its monitor.' }));
  });
});

describe('a plain chat run in the same harness', () => {
  it('gets the runtime connector tools, freezes its prompt, recalls and extracts memory, and polls for steers', async () => {
    claim.surface = 'chat';
    await execute();
    expect(seen.tools).toEqual(expect.arrayContaining([RUNTIME_TOOL, 'ask_user', 'memory', 'spawn']));
    expect(seen.system.startsWith('CHAT-PROMPT')).toBe(true);
    expect(seen.systemFreeze).toBeDefined();
    expect(snapshots.load).toHaveBeenCalled();
    expect(buildHistoryTurns).toHaveBeenCalledWith(HISTORY, expect.anything());
    expect(retrieveSessionMemory).toHaveBeenCalled();
    expect(extractSessionMemory).toHaveBeenCalled();
    expect(claimPendingSteers).toHaveBeenCalled();
  });

  it('carries the participants section and the sender name', async () => {
    claim.surface = 'chat';
    await execute(PARTICIPANTS);
    expect(seen.system).toContain('collaborative analysis session');
    expect(String(seen.prompt)).toContain('[alice]: Scheduled update 2 of 5');
  });
});
