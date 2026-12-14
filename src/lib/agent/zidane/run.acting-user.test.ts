import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The admin who started a run while impersonating its user is read
 * from the run row when the run is claimed (runs.acting_user_id), so a queued
 * run started later keeps them, and reaches every tool call's context beside
 * the run's user, for the audit events the tools record. The run still acts
 * as its user. The database, the connectors and the agent are stubbed (as
 * run.mcp-sessions.test.ts); the agent calls a connector tool (dispatched
 * through executeTool) and create_scheduled_query once each.
 */

const ORG = '00000000-0000-0000-0000-0000000000b9';
const RUN = 'run-1';
const SESSION = 'sess-1';
const MEMBER = 'u-member';
const ADMIN = 'u-admin';

const claim = vi.hoisted(() => ({ actingUserId: null as string | null }));
const agent = vi.hoisted(() => ({ tools: [] as string[] }));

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
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  createAgent: ({ tools }: { tools: Record<string, { execute: (input: unknown, ctx: unknown) => Promise<unknown> }> }) => ({
    run: async ({ hooks }: { hooks: Record<string, (h: unknown) => unknown> }) => {
      agent.tools = Object.keys(tools);
      await tools.probe.execute({}, { callId: 'c1', reportStructured: () => {} });
      await tools.create_scheduled_query.execute({ name: 'x' }, { callId: 'c2', reportStructured: () => {} });
      await hooks['stream:text']({ turnId: 't1', delta: 'Done.' });
      await hooks['turn:after']({ turnId: 't1', usage: { finishReason: 'stop' } });
    },
    destroy: async () => {},
    steer: () => true,
  }),
}));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
vi.mock('../run-manager', () => ({ executeRun: vi.fn(async () => {}) }));

const { executeRunZidane } = await import('./run');
const { executeTool } = await import('../mcp-server');
const { executeCreateScheduledQuery } = await import('../tools/scheduled-query');

const run = () => executeRunZidane({ runId: RUN, sessionId: SESSION, userId: MEMBER, message: 'Alert me', history: [], snowflakeConn: null } as never);

beforeEach(() => {
  vi.mocked(executeTool).mockClear();
  vi.mocked(executeCreateScheduledQuery).mockClear();
  agent.tools = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe("a run's acting user", () => {
  it("reaches every tool call from the claimed run row, beside the run's user", async () => {
    claim.actingUserId = ADMIN;
    await run();
    expect(agent.tools).toEqual(expect.arrayContaining(['probe', 'create_scheduled_query']));
    expect(vi.mocked(executeTool).mock.calls.map(([name, , ctx]) => [name, ctx.userId, ctx.actingUserId])).toEqual([['probe', MEMBER, ADMIN]]);
    expect(vi.mocked(executeCreateScheduledQuery).mock.calls.map(([, ctx]) => [ctx.userId, ctx.actingUserId])).toEqual([[MEMBER, ADMIN]]);
  });

  it('is unset when no admin started the run', async () => {
    claim.actingUserId = null;
    await run();
    expect(vi.mocked(executeTool).mock.calls.map(([name, , ctx]) => [name, ctx.userId, ctx.actingUserId])).toEqual([['probe', MEMBER, undefined]]);
    expect(vi.mocked(executeCreateScheduledQuery).mock.calls.map(([, ctx]) => [ctx.userId, ctx.actingUserId])).toEqual([[MEMBER, undefined]]);
  });
});
