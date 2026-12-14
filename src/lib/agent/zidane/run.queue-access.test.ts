import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  queued: [] as Array<{ id: string; userId: string; messageId: string; dashboardId: string | null; workflowId: string | null; paperId: string | null; surface: string }>,
  reads: [] as string[],
  updates: [] as Array<{ values: unknown; where: { sql: string; params: unknown[] } }>,
  busy: false,
  lostUpdate: false,
  poolDown: false,
}));
vi.mock('@/lib/db', () => {
  const chain = (rows: () => unknown): object => new Proxy(() => {}, {
    get: (_t, prop) => prop === 'then' ? (resolve: (v: unknown) => void) => resolve(rows()) : () => chain(rows),
  });
  return {
    db: {
      select: (fields: Record<string, unknown>) => ({ from: (table: Table) => {
        const name = getTableName(table);
        state.reads.push(name);
        return chain(() => {
          if (name === 'runs') return 'messageId' in fields ? state.queued.slice(0, 1) : state.busy ? [{ id: 'active' }] : [];
          if (name === 'profiles') return [{ email: 'member@example.test' }];
          if (name === 'sessions') return [{ userId: 'owner', isBuilder: false }];
          if (name === 'messages') return [{ id: 'message', role: 'user', content: 'hello', metadata: null }];
          return [];
        });
      } }),
      update: () => ({ set: (values: unknown) => ({ where: (where: SQL) => {
        state.updates.push({ values, where: new PgDialect().sqlToQuery(where) });
        return chain(() => state.lostUpdate ? [] : state.queued.splice(0, 1));
      } }) }),
    },
    getPool: () => ({ connect: async () => {
      if (state.poolDown) throw new Error('pool down');
      return { query: async () => {}, release: () => {} };
    } }),
  };
});
const getSessionAccess = vi.hoisted(() => vi.fn());
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));
const checkRunTargetAccess = vi.hoisted(() => vi.fn());
vi.mock('../run-target-access', () => ({ checkRunTargetAccess }));
const getOrgAccess = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin', () => ({ getOrgAccess }));
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));
const resolveRunClient = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@/lib/warehouse/adapters/snowflake', () => ({ resolveRunClient }));
vi.mock('@/lib/orgs/status', () => ({ isOrgActive: async () => true, orgActiveCondition: vi.fn() }));
const endRunStream = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../run-stream-end', () => ({ endRunStream }));
const settlePendingSteers = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-steering', async (original) => ({
  ...(await original<typeof import('../run-steering')>()), settlePendingSteers,
}));
const { startNextQueuedRun } = await import('./run');
const queued = (id = 'revoked') => ({ id, userId: 'member', messageId: 'message', dashboardId: 'dashboard', workflowId: 'workflow', paperId: 'paper', surface: 'chat' });

beforeEach(() => {
  vi.clearAllMocks();
  state.queued = [queued()];
  state.reads = [];
  state.updates = [];
  state.busy = false;
  state.lostUpdate = false;
  state.poolDown = false;
  getSessionAccess.mockReset().mockResolvedValue({ role: 'editor' });
  checkRunTargetAccess.mockReset().mockResolvedValue(null);
  getOrgAccess.mockReset().mockResolvedValue({ role: 'member', disabled: false });
});

describe('queued run reauthorization', () => {
  it.each([null, { role: null }, { role: 'viewer' }])('fails a run after session access is revoked: %j', async (access) => {
    getSessionAccess.mockResolvedValue(access);
    await startNextQueuedRun('session', 'org');
    expect(executeRun).not.toHaveBeenCalled();
    expect(resolveRunClient).not.toHaveBeenCalled();
    expect(state.reads).not.toContain('messages');
    expect(state.updates[0]?.values).toEqual({ status: 'failed', error: 'Run access was revoked while queued', completedAt: expect.any(Date) });
    expect(state.updates[0]?.where.params).toEqual(['revoked', 'org', 'queued']);
    expect(endRunStream).toHaveBeenCalledWith('revoked', 'session', 'Run access was revoked while queued');
    expect(settlePendingSteers).toHaveBeenCalledWith('revoked', 'session', 'discard', 'org');
  });

  it.each([null, { role: 'member', disabled: true }])('fails a run whose sender was removed from the org or disabled: %j', async (orgAccess) => {
    getOrgAccess.mockResolvedValue(orgAccess);
    await startNextQueuedRun('session', 'org');
    expect(executeRun).not.toHaveBeenCalled();
    expect(resolveRunClient).not.toHaveBeenCalled();
    expect(state.updates[0]?.values).toEqual({ status: 'failed', error: 'Run access was revoked while queued', completedAt: expect.any(Date) });
    expect(getOrgAccess).toHaveBeenCalledWith('member@example.test', 'org', { fresh: true });
  });

  it.each(['Dashboard', 'Workflow', 'Paper'])('fails a run whose %s target is denied despite retained session access', async (target) => {
    checkRunTargetAccess.mockResolvedValue({ error: target + ' not found', status: 404 });
    await startNextQueuedRun('session', 'org');
    expect(executeRun).not.toHaveBeenCalled();
    expect(resolveRunClient).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(1);
    expect(checkRunTargetAccess).toHaveBeenCalledWith({ sessionId: 'session', dashboardId: 'dashboard', workflowId: 'workflow', paperId: 'paper' }, 'member', 'org');
  });

  it('starts an authorized run with the stored user and targets', async () => {
    await startNextQueuedRun('session', 'org');
    expect(getSessionAccess).toHaveBeenCalledWith('session', 'member', 'org');
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ runId: 'revoked', userId: 'member', dashboardId: 'dashboard', workflowId: 'workflow', paperId: 'paper' }));
    expect(state.updates).toEqual([]);
  });

  it('runs a queued Slack reply without a session role, as on an idle thread', async () => {
    state.queued = [{ ...queued('slack'), dashboardId: null, workflowId: null, paperId: null, surface: 'slack' }];
    getSessionAccess.mockResolvedValue({ role: null });
    await startNextQueuedRun('session', 'org');
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(executeRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: 'slack', userId: 'member' }));
  });

  it('still fails a queued Slack reply whose sender was disabled', async () => {
    state.queued = [{ ...queued('slack'), surface: 'slack' }];
    getOrgAccess.mockResolvedValue({ role: 'member', disabled: true });
    await startNextQueuedRun('session', 'org');
    expect(executeRun).not.toHaveBeenCalled();
    expect(state.updates[0]?.where.params).toEqual(['slack', 'org', 'queued']);
  });

  it('skips a denied run and starts the next authorized run', async () => {
    state.queued.push(queued('next'));
    getSessionAccess.mockResolvedValueOnce({ role: 'viewer' });
    await startNextQueuedRun('session', 'org');
    expect(executeRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: 'next' }));
    expect(endRunStream).toHaveBeenCalledOnce();
  });

  it('does not overwrite or settle a run claimed by another consumer', async () => {
    state.lostUpdate = true;
    getSessionAccess.mockResolvedValue(null);
    await startNextQueuedRun('session', 'org');
    expect(endRunStream).not.toHaveBeenCalled();
    expect(settlePendingSteers).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('fails closed if authorization cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getSessionAccess.mockRejectedValueOnce(new Error('unavailable'));
    await startNextQueuedRun('session', 'org');
    expect(executeRun).not.toHaveBeenCalled();
    expect(resolveRunClient).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
  });

  // A "%s" in the session id, as the format string, would print the error in its place.
  it('logs a failed queue update with the session id as data, not as the format string', async () => {
    state.poolDown = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await startNextQueuedRun('%s%o', 'org');
    expect(error).toHaveBeenCalledWith('[zidane-run] Failed to emit queue update for session %s:', '%s%o', expect.objectContaining({ message: 'pool down' }));
    expect(executeRun).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it('leaves a busy session alone', async () => {
    state.busy = true;
    await startNextQueuedRun('session', 'org');
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(executeRun).not.toHaveBeenCalled();
  });
});
