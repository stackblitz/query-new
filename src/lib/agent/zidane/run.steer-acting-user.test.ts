import { getTableName, type Table } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaimedSteer } from '../run-steering';

/**
 * A running run takes a steer only from its own user with its own
 * acting user (runs.acting_user_id), since the run's audit events
 * name that acting user. An impersonating admin's steer is not injected into
 * a run the member started, nor the member's into a run the admin started as
 * them: each is handed back as pending, and end-of-run settling queues it as
 * a run of its own (run-steering.test.ts). The database, the connectors and
 * the agent are stubbed as in run.acting-user.test.ts; the agent lets the
 * steer poll fire once and confirms every steer it is handed, as zidane does.
 */

const ORG = '00000000-0000-0000-0000-0000000000b9';
const RUN = 'run-1';
const SESSION = 'sess-1';
const MEMBER = 'u-member';
const ADMIN = 'u-admin';

const claim = vi.hoisted(() => ({ actingUserId: null as string | null }));
const steering = vi.hoisted(() => ({ pending: [] as ClaimedSteer[], handed: [] as string[] }));

vi.mock('@/lib/db', () => {
  const name = (table: unknown) => getTableName(table as Table);
  const selectRows = (table: string): unknown[] => {
    if (table === 'sessions') return [{ userId: MEMBER, isBuilder: false }];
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
        chain(() =>
          name(table) === 'runs' && values.status === 'running'
            ? [{ id: RUN, surface: 'chat', orgId: ORG, actingUserId: claim.actingUserId }]
            : name(table) === 'runs'
              ? [{ id: RUN }]
              : [],
        ),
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
  buildAgentProviders: async () => ({ provider: {}, model: 'm', targets: [{ catalogId: 'm', model: 'm', provider: 'anthropic', name: 'anthropic' }] }),
}));
vi.mock('@/lib/org-config/current', () => ({ getPromptConfig: async () => ({}), getOrgLlmSection: async () => undefined }));
vi.mock('../connectors/setup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/setup')>()),
  loadConnectorSetup: async () => ({ enabled: new Set(), secrets: async () => undefined, config: { integrations: {} } }),
}));
// Every connector tool call's context, and create_scheduled_query's.
vi.mock('../mcp-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mcp-server')>()),
  getAllTools: async () => [{ name: 'probe', description: 'A connector tool.', input_schema: { type: 'object' as const, properties: {} } }],
  executeTool: vi.fn(async () => ({ type: 'data', data: { ok: true } })),
}));
vi.mock('../tools/scheduled-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/scheduled-query')>()),
  executeCreateScheduledQuery: vi.fn(async () => ({ type: 'data', data: { created: false } })),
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
  extractSessionMemory: vi.fn(async () => {}),
}));
vi.mock('../run-steering', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../run-steering')>()),
  claimPendingSteers: vi.fn(async () => steering.pending.splice(0)),
  setSteerStatus: vi.fn(async () => {}),
  settlePendingSteers: vi.fn(async () => {}),
}));
vi.mock('zidane', async (importOriginal) => {
  let injected: (text: string) => Promise<void> = async () => {};
  return {
    ...(await importOriginal<typeof import('zidane')>()),
    createAgent: () => ({
      run: async ({ hooks }: { hooks: Record<string, (h: unknown) => unknown> }) => {
        injected = async (message) => void (await hooks['steer:inject']({ message }));
        // One steer poll, and its claim settled.
        await vi.advanceTimersByTimeAsync(2000);
        for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
        for (const text of steering.handed) await injected(text);
        await hooks['stream:text']({ turnId: 't1', delta: 'Done.' });
        await hooks['turn:after']({ turnId: 't1', usage: { finishReason: 'stop' } });
      },
      destroy: async () => {},
      steer: (text: string) => (steering.handed.push(text), true),
    }),
  };
});
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
vi.mock('../run-manager', () => ({ executeRun: vi.fn(async () => {}) }));


const { executeRunZidane } = await import('./run');
const { setSteerStatus } = await import('../run-steering');

const run = () => executeRunZidane({ runId: RUN, sessionId: SESSION, userId: MEMBER, message: 'Revenue by region', history: [], snowflakeConn: null } as never);
const steer = (id: string, actingUserId: string | null): ClaimedSteer => ({ id, content: `steer ${id}`, createdByUserId: MEMBER, actingUserId });
/** The steers the agent was handed, by content. */
const handed = () => steering.handed.map((t) => t.split('\n').pop());
/** The steers marked as the given status. */
const marked = (status: string) => vi.mocked(setSteerStatus).mock.calls.filter(([, , s]) => s === status).flatMap(([ids]) => ids);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.mocked(setSteerStatus).mockClear();
  steering.pending = [];
  steering.handed = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a running run's steers and its acting user", () => {
  it("does not inject the member's steer into a run an admin started as them, and hands it back for its own run", async () => {
    claim.actingUserId = ADMIN;
    steering.pending = [steer('by-admin', ADMIN), steer('by-member', null)];
    await run();
    expect(handed()).toEqual(['steer by-admin']);
    expect(marked('injected')).toEqual(['by-admin']);
    expect(marked('pending')).toEqual(['by-member']);
  });

  it("does not inject an impersonating admin's steer into a run the member started, and hands it back for its own run", async () => {
    claim.actingUserId = null;
    steering.pending = [steer('by-admin', ADMIN), steer('by-member', null)];
    await run();
    expect(handed()).toEqual(['steer by-member']);
    expect(marked('injected')).toEqual(['by-member']);
    expect(marked('pending')).toEqual(['by-admin']);
  });

  it("does not inject another admin's steer into a run an admin started as the member", async () => {
    claim.actingUserId = ADMIN;
    steering.pending = [steer('by-other-admin', 'u-other-admin')];
    await run();
    expect(handed()).toEqual([]);
    expect(marked('pending')).toEqual(['by-other-admin']);
  });
});
