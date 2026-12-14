import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Steering's pure pieces plus end-of-run settling. The DB is mocked: every
 * query chain records what it was given and resolves to the next queued result.
 */

interface Op {
  kind: 'update' | 'select' | 'insert' | 'delete';
  set?: Record<string, unknown>;
  values?: Record<string, unknown>;
  /** The WHERE, rendered with its parameters inlined. */
  where?: string;
}
const ops: Op[] = [];
const results: unknown[][] = [];
const dialect = new PgDialect();
function render(cond: SQL): string {
  const q = dialect.sqlToQuery(cond);
  return q.params.reduce<string>((s, p, i) => s.replace(new RegExp(`\\$${i + 1}(?!\\d)`), JSON.stringify(p)), q.sql);
}

function chain(op: Op) {
  ops.push(op);
  const c: Record<string, unknown> = {
    set: (v: Record<string, unknown>) => ((op.set = v), c),
    values: (v: Record<string, unknown>) => ((op.values = v), c),
    from: () => c,
    where: (cond: SQL) => ((op.where = render(cond)), c),
    for: () => c,
    returning: () => c,
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(results.shift() ?? []).then(resolve, reject),
  };
  return c;
}

const transactions: number[] = [];
vi.mock('@/lib/db', () => {
  const db = {
    update: () => chain({ kind: 'update' }),
    select: () => chain({ kind: 'select' }),
    insert: () => chain({ kind: 'insert' }),
    delete: () => chain({ kind: 'delete' }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      transactions.push(ops.length);
      return fn(db);
    },
  };
  return { db };
});

const notifyQueueChanged = vi.fn();
vi.mock('./run-admission', () => ({ notifyQueueChanged }));

// The limits and the counts are stubbed; the headroom arithmetic is the real one.
type Limits = import('./org-run-limits').OrgRunLimits;
type Usage = import('./org-run-limits').OrgRunUsage;
const NO_LIMITS: Limits = { maxConcurrentRuns: null, maxRunsPerHour: null, dailyLlmTokens: null, monthlyLlmTokens: null };
const IDLE: Usage = { activeRuns: 0, runsLastHour: 0, llmTokensLast24h: 0 };
const resolveOrgRunLimits = vi.fn(async (_orgId: string): Promise<Limits> => NO_LIMITS);
const getOrgRunUsage = vi.fn(async (_orgId: string, _exec?: unknown): Promise<Usage> => IDLE);
type Refusal = import('./org-run-limits').RunRefusal;
const checkWarehouseCaps = vi.fn(async (_orgId: string): Promise<Refusal | null> => null);
vi.mock('./org-run-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./org-run-limits')>()),
  resolveOrgRunLimits,
  getOrgRunUsage,
  checkWarehouseCaps,
}));

const { DELETED_SENDER_STEER, claimPendingSteers, createSteerTracker, discardUnsettledSteers, formatSteerText, historyBefore, setSteerStatus, settlePendingSteers } = await import('./run-steering');

beforeEach(() => {
  ops.length = 0;
  transactions.length = 0;
  results.length = 0;
  notifyQueueChanged.mockReset();
  resolveOrgRunLimits.mockReset().mockResolvedValue(NO_LIMITS);
  getOrgRunUsage.mockReset().mockResolvedValue(IDLE);
  checkWarehouseCaps.mockReset().mockResolvedValue(null);
});

describe('formatSteerText', () => {
  it('carries the message and says it arrived mid-run', () => {
    const text = formatSteerText('only EMEA please', 'alex');
    expect(text).toContain('only EMEA please');
    expect(text).toContain('alex');
    expect(text).toMatch(/while you were working/);
  });
});

describe('historyBefore', () => {
  const row = (id: string, content: string, steer?: { status: 'discarded' | 'injected' | 'requeued'; reason?: string }) => ({
    id,
    role: 'user',
    content,
    metadata: steer ? { steer: { runId: 'r0', ...steer } } : null,
  });

  it('leaves out steers marked not delivered, refused by a limit or left by a cancelled run', () => {
    const rows = [
      row('m1', 'why did signups drop?'),
      { id: 'a1', role: 'assistant', content: 'Because of X.', metadata: null },
      row('s1', 'refused steer', { status: 'discarded', reason: 'limit of 1 an hour' }),
      row('s2', 'cancelled steer', { status: 'discarded' }),
      row('s3', 'taken steer', { status: 'injected' }),
      row('q1', 'admitted steer', { status: 'requeued' }),
    ];
    expect(historyBefore(rows, 'q1')).toEqual([
      { role: 'user', content: 'why did signups drop?' },
      { role: 'assistant', content: 'Because of X.' },
      { role: 'user', content: 'taken steer' },
    ]);
  });

  it('is empty when the message is first or missing', () => {
    expect(historyBefore([row('q1', 'hi')], 'q1')).toEqual([]);
    expect(historyBefore([row('m1', 'hi')], 'gone')).toEqual([]);
  });
});

describe('createSteerTracker', () => {
  it('matches injections back to steers, oldest first for equal text', () => {
    const t = createSteerTracker();
    t.add('a', 'same');
    t.add('b', 'same');
    t.add('c', 'other');
    expect(t.markInjected('same')).toBe('a');
    expect(t.markInjected('other')).toBe('c');
    expect(t.drainOutstanding()).toEqual(['b']);
    expect(t.drainOutstanding()).toEqual([]);
  });

  it("ignores zidane's own nudges", () => {
    const t = createSteerTracker();
    t.add('a', 'mine');
    expect(t.markInjected('You have 5 turns left')).toBeNull();
    expect(t.drainOutstanding()).toEqual(['a']);
  });
});

describe('settlePendingSteers', () => {
  const run = {
    userId: 'run-owner',
    surface: 'dashboard',
    dashboardId: 'dash-1',
    workflowId: null,
    deckId: null,
    slideId: null,
  };

  const steer = (id: string, at: number) => ({ id, createdByUserId: 'u1', createdAt: new Date(at) });
  const ids = (...xs: string[]) => xs.map((id) => ({ id }));
  /** In the transaction, after the claim: the run, then the senders whose account is not deleted. */
  const runAndLive = (...live: string[]) => [[run], ids(...live)];
  /** delete (plan edits), select (pending), update (claim), select (run), select (live senders). */
  const BEFORE_REFUSAL = ['delete', 'select', 'update', 'select', 'select'];

  it('turns unseen steers into queued runs, in the order they were sent, after the reply', async () => {
    results.push(
      [], // no plan edits to withdraw
      ids('m1', 'm2'), // pending
      [
        { id: 'm2', createdByUserId: 'u2', createdAt: new Date(2000) },
        { id: 'm1', createdByUserId: null, createdAt: new Date(1000) },
      ],
      ...runAndLive('run-owner', 'u2'),
    );
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

    // Mark, bump and insert happen in one transaction (after the withdrawal and the pending count).
    expect(transactions).toEqual([2]);
    const inserts = ops.filter((o) => o.kind === 'insert').map((o) => o.values!);
    expect(inserts.map((v) => v.messageId)).toEqual(['m1', 'm2']);
    expect(inserts[0]).toMatchObject({
      orgId: 'org-1', // the run's org
      sessionId: 's1',
      userId: 'run-owner', // no sender recorded: falls back to the run's user
      actingUserId: null, // nobody impersonated its sender
      status: 'queued',
      surface: 'dashboard',
      dashboardId: 'dash-1',
      createdAt: new Date(1000), // queued at its send time, ahead of later messages
    });
    expect(inserts[1].userId).toBe('u2');

    // Message timestamps are bumped past the reply on the DB clock, not ours.
    const bumps = ops.filter((o) => o.kind === 'update' && o.set && 'createdAt' in o.set);
    expect(bumps).toHaveLength(2);
    expect(bumps.every((o) => !(o.set!.createdAt instanceof Date))).toBe(true);
    expect(notifyQueueChanged).toHaveBeenCalledWith('s1');
    // No limits set: nothing counted.
    expect(resolveOrgRunLimits).toHaveBeenCalledExactlyOnceWith('org-1');
    expect(getOrgRunUsage).not.toHaveBeenCalled();
  });

  // Its audit events name the admin who sent it while impersonating, as /api/chat's run would.
  it('gives the queued run the admin who sent the steer while impersonating its sender', async () => {
    results.push(
      [],
      ids('m1', 'm2'),
      [
        { id: 'm1', createdByUserId: 'u1', actingUserId: 'admin-1', createdAt: new Date(1000) },
        { id: 'm2', createdByUserId: 'u1', actingUserId: null, createdAt: new Date(2000) },
      ],
      ...runAndLive('u1'),
    );
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

    expect(ops.filter((o) => o.kind === 'insert').map((o) => [o.values!.messageId, o.values!.userId, o.values!.actingUserId])).toEqual([
      ['m1', 'u1', 'admin-1'],
      ['m2', 'u1', null],
    ]);
  });

  it('does nothing more when there was nothing pending, and reads no limits', async () => {
    results.push([], []);
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    expect(ops.map((o) => o.kind)).toEqual(['delete', 'select']);
    expect(transactions).toEqual([]);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
    expect(resolveOrgRunLimits).not.toHaveBeenCalled();
  });

  /** The refusal update's metadata, rendered. */
  const refusalOf = (op: Op) => render(op.set!.metadata as SQL);
  const AT_LIMIT: Array<[keyof Limits, Usage, RegExp]> = [
    ['maxConcurrentRuns', { ...IDLE, activeRuns: 5 }, /already has 5 analyses running or queued, its limit of 5 at once/],
    ['maxRunsPerHour', { ...IDLE, runsLastHour: 60 }, /has started 60 analyses in the last hour, its limit of 60 an hour/],
    ['dailyLlmTokens', { ...IDLE, llmTokensLast24h: 50_000_000 }, /used its LLM token budget/],
    ['monthlyLlmTokens', { ...IDLE, llmTokensThisMonth: 1_000 }, /used its monthly LLM token budget \(1,000 of 1,000 tokens this month\)/],
  ];
  const AT_LIMIT_VALUES = { maxConcurrentRuns: 5, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000, monthlyLlmTokens: 1_000 };
  for (const [limit, usage, reason] of AT_LIMIT) {
    it(`marks the steers not delivered with the reason when the ${limit} limit refuses them, and queues nothing`, async () => {
      resolveOrgRunLimits.mockResolvedValue({ ...NO_LIMITS, [limit]: AT_LIMIT_VALUES[limit] });
      getOrgRunUsage.mockResolvedValue(usage);
      results.push([], ids('m1', 'm2'), [steer('m1', 1000), steer('m2', 2000)], ...runAndLive('u1'));
      await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

      // Counted before the transaction, on the pool; the month only for the monthly budget.
      expect(getOrgRunUsage).toHaveBeenCalledExactlyOnceWith('org-1', expect.anything(), { month: limit === 'monthlyLlmTokens' });
      expect(ops.some((o) => o.kind === 'insert')).toBe(false);
      expect(ops.map((o) => o.kind)).toEqual([...BEFORE_REFUSAL, 'update']);
      const refuse = ops[5];
      expect(refuse.where).toBe(`("app"."messages"."id" in ("m1", "m2") and "app"."messages"."session_id" = "s1")`);
      // The not-delivered status the UI shows, with the limit's message.
      const meta = refusalOf(refuse);
      expect(meta).toContain(`'{steer}'`);
      expect(meta).toContain('\\"status\\":\\"discarded\\"');
      expect(meta).toMatch(reason);
      expect(notifyQueueChanged).not.toHaveBeenCalled();
    });
  }

  it('requeues only the oldest steers that fit, and marks the rest not delivered', async () => {
    resolveOrgRunLimits.mockResolvedValue({ ...NO_LIMITS, maxRunsPerHour: 3 });
    getOrgRunUsage.mockResolvedValue({ ...IDLE, runsLastHour: 1 });
    results.push([], ids('m1', 'm2', 'm3'), [steer('m3', 3000), steer('m1', 1000), steer('m2', 2000)], ...runAndLive('u1'));
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

    expect(ops.filter((o) => o.kind === 'insert').map((o) => o.values!.messageId)).toEqual(['m1', 'm2']);
    const refuse = ops[5];
    expect(refuse.where).toBe(`("app"."messages"."id" in ("m3") and "app"."messages"."session_id" = "s1")`);
    // The limit it would have passed: two more make three this hour.
    expect(refusalOf(refuse)).toMatch(/has started 3 analyses in the last hour, its limit of 3 an hour/);
    expect(notifyQueueChanged).toHaveBeenCalledWith('s1');
  });

  // A requeued steer is a new run, so a warehouse cap refuses it like any other.
  const WAREHOUSE_CAP: Refusal = {
    refused: 'warehouseQueriesPerHour',
    message: 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.',
  };

  it("marks every steer not delivered with the warehouse cap's message, and queues nothing", async () => {
    checkWarehouseCaps.mockResolvedValue(WAREHOUSE_CAP);
    results.push([], ids('m1', 'm2'), [steer('m1', 1000), steer('m2', 2000)], ...runAndLive('u1'));
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

    expect(checkWarehouseCaps).toHaveBeenCalledExactlyOnceWith('org-1');
    expect(ops.some((o) => o.kind === 'insert')).toBe(false);
    expect(ops[5].where).toBe(`("app"."messages"."id" in ("m1", "m2") and "app"."messages"."session_id" = "s1")`);
    expect(refusalOf(ops[5])).toMatch(/run 1,000 warehouse queries in the last hour/);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
  });

  it('gives a run limit refusing every steer its own message over the warehouse cap', async () => {
    resolveOrgRunLimits.mockResolvedValue({ ...NO_LIMITS, maxRunsPerHour: 1 });
    getOrgRunUsage.mockResolvedValue({ ...IDLE, runsLastHour: 1 });
    checkWarehouseCaps.mockResolvedValue(WAREHOUSE_CAP);
    results.push([], ids('m1'), [steer('m1', 1000)], ...runAndLive('u1'));
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    expect(refusalOf(ops[5])).toMatch(/has started 1 analyses in the last hour/);
  });

  it('does not check the warehouse caps when nothing is pending', async () => {
    results.push([], []);
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    expect(checkWarehouseCaps).not.toHaveBeenCalled();
  });

  it('counts again, on the transaction, when more steers arrived after the first count', async () => {
    resolveOrgRunLimits.mockResolvedValue({ ...NO_LIMITS, maxConcurrentRuns: 5 });
    getOrgRunUsage.mockResolvedValueOnce({ ...IDLE, activeRuns: 3 }).mockResolvedValueOnce({ ...IDLE, activeRuns: 4 });
    results.push([], ids('m1'), [steer('m1', 1000), steer('m2', 2000)], ...runAndLive('u1'));
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

    expect(getOrgRunUsage).toHaveBeenCalledTimes(2);
    expect(getOrgRunUsage.mock.calls[1][1]).toBeDefined(); // the transaction
    expect(ops.filter((o) => o.kind === 'insert').map((o) => o.values!.messageId)).toEqual(['m1']);
    expect(ops[5].where).toBe(`("app"."messages"."id" in ("m2") and "app"."messages"."session_id" = "s1")`);
  });

  // drizzle/0096 refuses a run for a deleted profile, which would roll back every steer.
  it("marks a deleted sender's steers not sent, and gives their place under the limits to the others", async () => {
    resolveOrgRunLimits.mockResolvedValue({ ...NO_LIMITS, maxRunsPerHour: 2 });
    getOrgRunUsage.mockResolvedValue({ ...IDLE, runsLastHour: 1 });
    results.push([], ids('m1', 'm2'), [{ ...steer('m1', 1000), createdByUserId: 'gone' }, steer('m2', 2000)], ...runAndLive('u1'));
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');

    // Only the live senders' steers are checked, locked as the trigger locks them.
    expect(ops[4].where).toContain(`"app"."profiles"."id" in ("gone", "u1")`);
    expect(ops[4].where).toContain(`"app"."profiles"."deleted_at" is null`);
    expect(ops[5].where).toBe(`("app"."messages"."id" in ("m1") and "app"."messages"."session_id" = "s1")`);
    expect(refusalOf(ops[5])).toContain(DELETED_SENDER_STEER);
    expect(ops.filter((o) => o.kind === 'insert').map((o) => o.values)).toEqual([expect.objectContaining({ messageId: 'm2', userId: 'u1' })]);
    expect(notifyQueueChanged).toHaveBeenCalledWith('s1');
  });

  it('never queues a run when the run was cancelled', async () => {
    await settlePendingSteers('run-1', 's1', 'discard', 'org-1');
    expect(ops.map((o) => o.kind)).toEqual(['delete', 'update']);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
  });

  it('throws before inserting anything when the run row is gone, so the transaction rolls back the mark', async () => {
    results.push([], ids('m1'), [steer('m1', 1000)], []);
    await expect(settlePendingSteers('run-1', 's1', 'requeue', 'org-1')).rejects.toThrow(/not found/);
    expect(ops.some((o) => o.kind === 'insert')).toBe(false);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
  });
});

describe('settlePendingSteers: plan-edit steers (src/lib/plans/steer.ts)', () => {
  const PENDING_FOR_RUN = `"app"."messages"."metadata"->'steer'->>"runId" = "run-1" and "app"."messages"."metadata"->'steer'->>"status" = 'pending'`;

  it('withdraws one left pending at the end of the run, and queues no run for it', async () => {
    results.push([{ id: 'plan-edit-1' }], []);
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    const [withdraw, pending] = ops;
    expect(withdraw.kind).toBe('delete');
    expect(withdraw.where).toContain(PENDING_FOR_RUN);
    expect(withdraw.where).toContain(`"app"."messages"."metadata"->'steer'->>"kind" = "plan_revision"`);
    // The requeue can't take one either.
    expect(pending.where).toContain(`coalesce("app"."messages"."metadata"->'steer'->>"kind", '') <> "plan_revision"`);
    expect(ops.some((o) => o.kind === 'insert')).toBe(false);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
  });

  it('withdraws it whatever the org limits say: a refusal only marks ordinary steers', async () => {
    resolveOrgRunLimits.mockResolvedValue({ ...NO_LIMITS, maxRunsPerHour: 1 });
    getOrgRunUsage.mockResolvedValue({ ...IDLE, runsLastHour: 1 });
    results.push([{ id: 'plan-edit-1' }], []);
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    expect(ops.map((o) => o.kind)).toEqual(['delete', 'select']);
    expect(resolveOrgRunLimits).not.toHaveBeenCalled();
  });

  it('starts no runs for three quick edits', async () => {
    results.push([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }], []);
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    expect(ops.filter((o) => o.kind === 'insert')).toEqual([]);
  });

  it('still requeues an ordinary steer sent alongside them', async () => {
    results.push(
      [{ id: 'plan-edit-1' }],
      [{ id: 'typed' }],
      [{ id: 'typed', createdByUserId: 'u1', createdAt: new Date(1000) }],
      [{ userId: 'u1', surface: 'chat', dashboardId: null, workflowId: null, deckId: null, slideId: null }],
      [{ id: 'u1' }],
    );
    await settlePendingSteers('run-1', 's1', 'requeue', 'org-1');
    expect(ops.filter((o) => o.kind === 'insert').map((o) => o.values!.messageId)).toEqual(['typed']);
    expect(notifyQueueChanged).toHaveBeenCalledWith('s1');
  });

  it('leaves one the run already took alone: only pending steers are withdrawn, and the run claims plan edits like any other', async () => {
    results.push([]);
    await claimPendingSteers('run-1', 's1');
    expect(ops[0].where).toContain(PENDING_FOR_RUN);
    expect(ops[0].where).not.toContain('kind');
  });
});

describe('claimPendingSteers', () => {
  it("hands the run each steer's real sender, oldest first", async () => {
    results.push([
      { id: 'b', content: 'second', createdByUserId: 'u1', actingUserId: null, createdAt: new Date(2000) },
      { id: 'a', content: 'first', createdByUserId: 'u1', actingUserId: 'admin-1', createdAt: new Date(1000) },
    ]);
    expect(await claimPendingSteers('run-1', 's1')).toEqual([
      { id: 'a', content: 'first', createdByUserId: 'u1', actingUserId: 'admin-1' },
      { id: 'b', content: 'second', createdByUserId: 'u1', actingUserId: null },
    ]);
  });
});

describe('setSteerStatus', () => {
  it('releases only steers still delivered, so one the sweep discarded stays discarded', async () => {
    await setSteerStatus(['a'], 's1', 'pending');
    expect(ops).toHaveLength(1);
    expect(ops[0].where).toContain(`->>"status" = 'delivered'`);
  });

  it('marks an injected steer whatever it was', async () => {
    await setSteerStatus(['a'], 's1', 'injected');
    expect(ops[0].where).not.toContain("'delivered'");
  });
});

describe('discardUnsettledSteers', () => {
  it('marks the steers of runs cleanup failed, in one statement', async () => {
    await discardUnsettledSteers([
      { id: 'r1', sessionId: 's1' },
      { id: 'r2', sessionId: 's1' },
    ]);
    expect(ops).toHaveLength(1);
    expect(ops[0].kind).toBe('update');
  });

  it('skips the query when no run was failed', async () => {
    await discardUnsettledSteers([]);
    expect(ops).toHaveLength(0);
  });
});
