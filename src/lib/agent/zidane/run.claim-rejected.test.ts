import { getTableName, type Table } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A queued run whose claim is refused: the claim holds one running
 * run per session and only takes an active org's run, so the refusal is read
 * from the row, not inferred. An active org's run is never failed as an
 * inactive one's: it stays queued behind the session's running run or, when
 * that run ended between the claim and the re-check, the queue is tried once
 * more. The database is a recording stub.
 */

const ORG = '00000000-0000-0000-0000-0000000000b4';
const RUN = 'run-c';
const SESSION = 'sess-1';

const calls = vi.hoisted(() => [] as { op: string; table: string; values?: unknown }[]);
// The refused run's row, and whether the session has a running run when it is re-checked.
const state = vi.hoisted(() => ({ orgActive: true, sessionBusy: false }));

vi.mock('@/lib/db', () => {
  const chain = (rows: () => unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve(rows()) : () => chain(rows)),
    });
  const name = (table: unknown) => getTableName(table as Table);
  const answer = (table: string, fields: string[]): unknown[] => {
    if (table === 'runs' && fields.includes('orgActive')) return [{ status: 'queued', orgId: ORG, orgActive: state.orgActive, senderLive: true }];
    // sessionHasRunningRun
    if (table === 'runs' && fields.length === 1 && fields[0] === 'id') return state.sessionBusy ? [{ id: 'run-b' }] : [];
    if (table === 'runs' && fields.includes('messageId')) return [{ id: RUN, userId: 'u-1', messageId: 'm-c', dashboardId: null, workflowId: null }];
    if (table === 'messages' && fields.includes('createdByUserId')) return [{ content: 'third', metadata: null, createdByUserId: 'u-1' }];
    if (table === 'messages') return [{ id: 'm-c', role: 'user', content: 'third', metadata: null }];
    if (table === 'profiles') return [{ email: 'u-1@example.test' }];
    if (table === 'sessions') return [{ userId: 'u-1', isBuilder: false }];
    return [];
  };
  const db = {
    select: (fields: Record<string, unknown> = {}) => ({
      from: (table: unknown) => chain(() => answer(name(table), Object.keys(fields))),
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => {
        calls.push({ op: 'update', table: name(table), values });
        // The claim is refused.
        return chain(() => []);
      },
    }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        calls.push({ op: 'insert', table: name(table), values });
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
  isOrgActive: async () => state.orgActive,
}));
vi.mock('@/lib/admin', () => ({ getOrgAccess: async () => ({ role: 'member', disabled: false }) }));
vi.mock('@/lib/slack/notify-run', () => ({ notifyRunComplete: vi.fn() }));
vi.mock('@/lib/slack/queued-reply', () => ({ postQueuedSlackReply: vi.fn(async () => {}) }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null), isWarehouseConfigured: vi.fn(async () => false) }));
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));

const { executeRunZidane, ORG_INACTIVE_RUN_ERROR } = await import('./run');

const execute = () =>
  executeRunZidane({ runId: RUN, sessionId: SESSION, userId: 'u-1', message: 'third', history: [], snowflakeConn: null } as never);
const failedWrites = () =>
  calls.filter((c) => c.op === 'update' && c.table === 'runs' && (c.values as { status?: string }).status === 'failed');

beforeEach(() => {
  calls.length = 0;
  state.orgActive = true;
  state.sessionBusy = false;
  executeRun.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe("a queued run whose claim is refused", () => {
  it("stays queued, unfailed, while its session's running run holds the slot", async () => {
    state.sessionBusy = true;
    await execute();
    await new Promise((r) => setTimeout(r, 20));
    expect(failedWrites()).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it("isn't failed as an inactive org's run when the running run ended between the claim and the re-check", async () => {
    // Refused while the other run was running; it has ended by the re-check.
    state.sessionBusy = false;
    await execute();
    expect(failedWrites()).toEqual([]);
    // The queue is tried once more: that run's own hand-off may have come and gone.
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: RUN, sessionId: SESSION, message: 'third' })));
    expect(executeRun).toHaveBeenCalledOnce();
  });

  it("is failed as an inactive org's run when its org is suspended or deleted", async () => {
    state.orgActive = false;
    await execute();
    expect(failedWrites().map((c) => (c.values as { error: string }).error)).toEqual([ORG_INACTIVE_RUN_ERROR]);
  });
});
