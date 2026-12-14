import { beforeEach, describe, expect, it, vi } from 'vitest';

// The sweep fails runs whose process went away. A Slack reply among them was
// promised an answer in its thread, so each failed run goes to the reply hook,
// in its own org (the hook reads the reply's message by id, under RLS).

// Swept runs also end their event stream: `error` then `done`, NOTIFYed on
// both channels the stream routes listen on.

// So does a cancelled run whose process died after the Stop, and its session's
// next queued run is started.

// A stuck or dead cancelled run's plan links to what it never saved are
// dropped before that start.

// So is a running run whose process stopped beating (a rollout or crash
// mid-run): failed long before the runtime rule would, so the messages
// queued behind it in its session run.

const updates = vi.hoisted(() => [] as unknown[][]);
// Rows the orphaned-queued UPDATE returns.
const orphanedRows = vi.hoisted(() => ({ rows: [] as unknown[] }));
// Rows the dead-cancelled SELECT returns, and its SQL.
const cancelledRows = vi.hoisted(() => ({ rows: [] as unknown[] }));
const cancelledSelects = vi.hoisted(() => [] as Array<{ text: string; params: unknown[] }>);
// Each stream end's SQL and params (one statement writes error and done), in order.
const eventInserts = vi.hoisted(() => [] as Array<{ text: string; params: unknown[] }>);
const failEventInsertFor = vi.hoisted(() => new Set<string>());
// Runs that already have a done: their stream end writes nothing.
const alreadyEnded = vi.hoisted(() => new Set<string>());
const failCancelledSelect = vi.hoisted(() => ({ on: false }));
// Status updates, event inserts, transaction boundaries and Slack posts, in order.
const ops = vi.hoisted(() => [] as string[]);
// The WHERE of each query-builder status update, in order.
const updateWheres = vi.hoisted(() => [] as Array<{ sql: string; params: unknown[] }>);
// The orphaned-queued UPDATE, rendered.
const orphanUpdates = vi.hoisted(() => [] as Array<{ text: string; params: unknown[] }>);
// Step 6's retention DELETE, each time it runs.
const retentionDeletes = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/lib/db', async () => {
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  type Query = Parameters<typeof dialect.sqlToQuery>[0];
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {
      set: () => c,
      where: (w: Query) => (updateWheres.push(dialect.sqlToQuery(w)), c),
      returning: () => (ops.push('update'), Promise.resolve(updates.shift() ?? [])),
    };
    return c;
  };
  const execute = async (query: Query) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    if (text.includes('UPDATE app.runs')) {
      ops.push('update');
      orphanUpdates.push({ text, params });
      return orphanedRows;
    }
    if (text.includes("r.status = 'cancelled'")) {
      if (failCancelledSelect.on) throw new Error('select failed');
      ops.push('select cancelled');
      cancelledSelects.push({ text, params });
      return cancelledRows;
    }
    if (text.includes('INSERT INTO app.run_events')) {
      if (failEventInsertFor.has(params[0] as string)) throw new Error('insert failed');
      if (alreadyEnded.has(params[0] as string)) return { rows: [] };
      ops.push(`insert ${params[0]}`);
      eventInserts.push({ text, params });
      return { rows: [{}, {}] };
    }
    if (text.includes('DELETE FROM app.run_events')) retentionDeletes.count++;
    return { rows: [] };
  };
  // A nested transaction is a savepoint, as in drizzle.
  const handle = (nested: boolean): Record<string, unknown> => ({
    update: chain,
    execute,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      ops.push(nested ? 'savepoint' : 'begin');
      try {
        const result = await fn(handle(true));
        ops.push(nested ? 'release' : 'commit');
        return result;
      } catch (err) {
        ops.push(nested ? 'rollback to savepoint' : 'rollback');
        throw err;
      }
    },
  });
  return { db: handle(false) };
});
const discardUnsettledSteers = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./run-steering', () => ({ discardUnsettledSteers }));
// Each session that lost runs gets one queue update.
const notifyQueueChanged = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));
vi.mock('./run-admission', () => ({ notifyQueueChanged }));
const posted = vi.hoisted(() => [] as Array<{ runId: string; orgId: string; outcome: unknown; scope: unknown }>);
const recoverUnpostedSlackReplies = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/slack/queued-reply', async () => {
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    postQueuedSlackReply: vi.fn(async (runId: string, orgId: string, outcome: unknown) => {
      ops.push(`post ${runId}`);
      posted.push({ runId, orgId, outcome, scope: currentOrg() });
    }),
    recoverUnpostedSlackReplies,
  };
});

// A stuck run's session starts its next queued run, as failRun does.
const started = vi.hoisted(() => [] as Array<{ sessionId: string; orgId: string; scope: unknown; eventInserts: number; queueUpdates: number }>);
// Each plan link clear: its session, org and scope, and how many runs had started by then.
const planClears = vi.hoisted(() => [] as Array<{ sessionId: string; orgId: string; scope: unknown; startedBefore: number }>);
const planChanged = vi.hoisted(() => ({ sessions: new Set<string>(), failFor: new Set<string>() }));
vi.mock('@/lib/plans/store', async () => {
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    clearDeadRunLinks: vi.fn(async (sessionId: string, orgId: string) => {
      planClears.push({ sessionId, orgId, scope: currentOrg(), startedBefore: started.length });
      if (planChanged.failFor.has(sessionId)) throw new Error('plan write failed');
      return planChanged.sessions.has(sessionId) ? { sessionId } : null;
    }),
  };
});
const notifyPlanChanged = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));
vi.mock('@/lib/plans/notify', () => ({ notifyPlanChanged }));
// Sessions whose start hangs.
const startHangs = vi.hoisted(() => new Set<string>());
vi.mock('./zidane/run', async () => {
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    startNextQueuedRun: vi.fn(async (sessionId: string, orgId: string) => {
      started.push({
        sessionId,
        orgId,
        scope: currentOrg(),
        eventInserts: eventInserts.length,
        queueUpdates: notifyQueueChanged.mock.calls.length,
      });
      // A warehouse login that never answers.
      if (startHangs.has(sessionId)) await new Promise(() => {});
    }),
  };
});

const { cleanupStaleRuns } = await import('./run-cleanup');

beforeEach(() => {
  updates.length = 0;
  orphanedRows.rows = [];
  cancelledRows.rows = [];
  cancelledSelects.length = 0;
  eventInserts.length = 0;
  failEventInsertFor.clear();
  alreadyEnded.clear();
  failCancelledSelect.on = false;
  ops.length = 0;
  updateWheres.length = 0;
  orphanUpdates.length = 0;
  retentionDeletes.count = 0;
  started.length = 0;
  startHangs.clear();
  planClears.length = 0;
  planChanged.sessions.clear();
  planChanged.failFor.clear();
  notifyPlanChanged.mockClear();
  posted.length = 0;
  discardUnsettledSteers.mockReset();
  discardUnsettledSteers.mockImplementation(async () => {});
  notifyQueueChanged.mockReset();
  notifyQueueChanged.mockImplementation(async () => {});
  recoverUnpostedSlackReplies.mockClear();
});

describe('cleanupStaleRuns', () => {
  it('sends every run it fails to the Slack reply hook, in the run\'s org, with why it failed', async () => {
    updates.push(
      [{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }],
      [{ id: 'stranded-1', sessionId: 's2', orgId: 'org-b' }],
    );
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's3', org_id: 'org-c' }];

    await cleanupStaleRuns();

    expect(posted).toEqual([
      { runId: 'stuck-1', orgId: 'org-a', outcome: { error: 'Run exceeded maximum runtime of 1 hour' }, scope: { orgId: 'org-a' } },
      { runId: 'stranded-1', orgId: 'org-b', outcome: { error: 'Run never started — the process handling it went away' }, scope: { orgId: 'org-b' } },
      { runId: 'orphan-1', orgId: 'org-c', outcome: { error: 'Queued run orphaned — no active run remained to start it' }, scope: { orgId: 'org-c' } },
    ]);
    expect(discardUnsettledSteers).toHaveBeenCalledWith([
      { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
      { id: 'stranded-1', sessionId: 's2', orgId: 'org-b' },
    ]);
  });

  it('calls the hook for nothing when no run was failed', async () => {
    await cleanupStaleRuns();
    expect(posted).toEqual([]);
    expect(eventInserts).toEqual([]);
    expect(notifyQueueChanged).not.toHaveBeenCalled();
  });

  it('sends one queue update per session that lost runs, after the runs\' transactions commit and before any Slack post', async () => {
    updates.push(
      [{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }],
      [
        { id: 'stranded-1', sessionId: 's2', orgId: 'org-b' },
        { id: 'stranded-2', sessionId: 's1', orgId: 'org-a' },
      ],
    );
    orphanedRows.rows = [
      { id: 'orphan-1', session_id: 's2', org_id: 'org-b' },
      { id: 'orphan-2', session_id: 's2', org_id: 'org-b' },
      { id: 'orphan-3', session_id: 's3', org_id: 'org-c' },
    ];
    // Recorded, not asserted, in the mock: the sweep logs and swallows what a
    // notify throws, so an expect failing in here would not fail the test.
    const seenAtNotify: Array<{ events: number; posts: number; ops: number }> = [];
    notifyQueueChanged.mockImplementation(async () => {
      seenAtNotify.push({ events: eventInserts.length, posts: posted.length, ops: ops.length });
    });

    await cleanupStaleRuns();

    expect(notifyQueueChanged.mock.calls).toEqual([['s1'], ['s2'], ['s3']]);
    // Sent from inside a transaction, a client could refetch the queue before
    // the runs' failures are visible.
    const committed = ops.lastIndexOf('commit') + 1;
    expect(ops.slice(committed)).toEqual(['post stuck-1', 'post stranded-1', 'post stranded-2', 'post orphan-1', 'post orphan-2', 'post orphan-3']);
    expect(seenAtNotify).toEqual(Array(3).fill({ events: 6, posts: 0, ops: committed }));
    expect(posted).toHaveLength(6);
  });

  it('still sends the other sessions\' queue updates when one fails', async () => {
    updates.push([
      { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
      { id: 'stuck-2', sessionId: 's2', orgId: 'org-a' },
    ]);
    notifyQueueChanged.mockRejectedValueOnce(new Error('notify failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupStaleRuns();

    expect(notifyQueueChanged.mock.calls).toEqual([['s1'], ['s2']]);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('s1'), expect.any(Error));
    consoleError.mockRestore();
  });

  it('ends every run it fails with error then done, each at the run\'s next seq and notified on both channels', async () => {
    updates.push(
      [{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }],
      [{ id: 'stranded-1', sessionId: 's2', orgId: 'org-b' }],
    );
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's3', org_id: 'org-c' }];

    await cleanupStaleRuns();

    // The chunks failRun emits, so the stream routes and clients treat them alike.
    const events = eventInserts.map(({ params }) => [params[0], JSON.parse(params[2] as string), JSON.parse(params[3] as string)]);
    expect(events).toEqual([
      ['stuck-1', { type: 'error', error: 'Run exceeded maximum runtime of 1 hour' }, { type: 'done', content: 's1' }],
      ['stranded-1', { type: 'error', error: 'Run never started — the process handling it went away' }, { type: 'done', content: 's2' }],
      ['orphan-1', { type: 'error', error: 'Queued run orphaned — no active run remained to start it' }, { type: 'done', content: 's3' }],
    ]);
    for (const { text, params } of eventInserts) {
      // seq follows whatever the run already wrote, unless it already has a done;
      // the notify is in the same statement.
      expect(text).toMatch(/COALESCE\(MAX\(seq\), 0\) AS seq FROM app\.run_events WHERE run_id = \$2/);
      expect(text).toMatch(/WHERE NOT EXISTS \(SELECT 1 FROM app\.run_events WHERE run_id = \$5 AND type = 'done'\)/);
      // The payloads pg-notify.ts parses: "runId:seq" and "sessionId:runId:seq".
      expect(text).toMatch(/pg_notify\('run_events', concat\(\$6::text, ':', seq\)\)/);
      expect(text).toMatch(/pg_notify\('session_events', concat\(\$7::text, ':', \$8::text, ':', seq\)\)/);
      for (const i of [1, 4, 5, 7]) expect(params[i]).toBe(params[0]);
    }
    expect(eventInserts.map(({ params }) => params[6])).toEqual(['s1', 's2', 's3']);
  });

  it('still fails the other runs and posts their Slack replies when one run\'s events can\'t be written', async () => {
    updates.push([
      { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
      { id: 'stuck-2', sessionId: 's2', orgId: 'org-a' },
    ]);
    failEventInsertFor.add('stuck-1');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupStaleRuns();

    expect(eventInserts.map(({ params }) => params[0])).toEqual(['stuck-2']);
    // Only stuck-1's savepoint is rolled back; both runs' failure commits.
    expect(ops.slice(0, 8)).toEqual([
      'begin', 'update',
      'savepoint', 'rollback to savepoint',
      'savepoint', 'insert stuck-2', 'release',
      'commit',
    ]);
    expect(posted.map((p) => p.runId)).toEqual(['stuck-1', 'stuck-2']);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('stuck-1'), expect.any(Error));
    consoleError.mockRestore();
  });

  it("starts each stuck run's session's next queued run once, in its org, after every stream end and queue update", async () => {
    updates.push(
      [
        { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
        { id: 'stuck-2', sessionId: 's2', orgId: 'org-b' },
        { id: 'stuck-3', sessionId: 's1', orgId: 'org-a' },
      ],
      [{ id: 'stranded-1', sessionId: 's3', orgId: 'org-c' }],
    );
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's4', org_id: 'org-c' }];

    await cleanupStaleRuns();

    // Not s3 or s4: their pending and queued runs never held the slot.
    await vi.waitFor(() => expect(started).toEqual([
      { sessionId: 's1', orgId: 'org-a', scope: { orgId: 'org-a' }, eventInserts: 5, queueUpdates: 4 },
      { sessionId: 's2', orgId: 'org-b', scope: { orgId: 'org-b' }, eventInserts: 5, queueUpdates: 4 },
    ]));
    expect(posted).toHaveLength(5);
  });

  it("drops the plan links of each stuck or dead cancelled run's session once, in its org, before its next run starts", async () => {
    updates.push(
      [
        { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
        { id: 'stuck-2', sessionId: 's1', orgId: 'org-a' },
        { id: 'stuck-3', sessionId: 's2', orgId: 'org-b' },
      ],
      [{ id: 'stranded-1', sessionId: 's3', orgId: 'org-c' }],
    );
    cancelledRows.rows = [{ id: 'cancelled-1', session_id: 's5', org_id: 'org-a' }];
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's4', org_id: 'org-c' }];
    planChanged.sessions.add('s1').add('s5');

    await cleanupStaleRuns();

    // Not s3 or s4: their pending and queued runs never ran, so never linked anything.
    expect(planClears).toEqual([
      { sessionId: 's1', orgId: 'org-a', scope: { orgId: 'org-a' }, startedBefore: 0 },
      { sessionId: 's2', orgId: 'org-b', scope: { orgId: 'org-b' }, startedBefore: 0 },
      { sessionId: 's5', orgId: 'org-a', scope: { orgId: 'org-a' }, startedBefore: 0 },
    ]);
    // Only the plans that changed; s2's had nothing to drop.
    expect(notifyPlanChanged.mock.calls).toEqual([['s1'], ['s5']]);
    await vi.waitFor(() => expect(started.map((s) => s.sessionId)).toEqual(['s1', 's2', 's5']));
  });

  it("still drops the other sessions' plan links and starts every next run when one session's can't be dropped", async () => {
    updates.push([
      { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
      { id: 'stuck-2', sessionId: 's2', orgId: 'org-a' },
    ]);
    planChanged.failFor.add('s1');
    planChanged.sessions.add('s2');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupStaleRuns();

    expect(planClears.map((c) => c.sessionId)).toEqual(['s1', 's2']);
    expect(notifyPlanChanged.mock.calls).toEqual([['s2']]);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('s1'), expect.any(Error));
    await vi.waitFor(() => expect(started.map((s) => s.sessionId)).toEqual(['s1', 's2']));
    expect(posted.map((p) => p.runId)).toEqual(['stuck-1', 'stuck-2']);
    consoleError.mockRestore();
  });

  it("doesn't hold the Slack posts or the rest of the sweep until the next runs have started", async () => {
    startHangs.add('s1');
    updates.push([{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }]);

    await cleanupStaleRuns();

    expect(posted.map((p) => p.runId)).toEqual(['stuck-1']);
    await vi.waitFor(() => expect(started.map((s) => s.sessionId)).toEqual(['s1']));
  });

  it("starts each session's next run without waiting for another session's start", async () => {
    // s1's warehouse login never answers; s2, in another org, still starts.
    startHangs.add('s1');
    updates.push([
      { id: 'stuck-1', sessionId: 's1', orgId: 'org-a' },
      { id: 'stuck-2', sessionId: 's2', orgId: 'org-b' },
    ]);

    await cleanupStaleRuns();

    await vi.waitFor(() => expect(started.map((s) => [s.sessionId, s.scope])).toEqual([
      ['s1', { orgId: 'org-a' }],
      ['s2', { orgId: 'org-b' }],
    ]));
  });

  it('starts nothing when it failed no stuck run', async () => {
    updates.push([], [{ id: 'stranded-1', sessionId: 's1', orgId: 'org-a' }]);
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's2', org_id: 'org-b' }];

    await cleanupStaleRuns();

    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual([]);
  });

  it("leaves a stuck run's session out of the orphaned-queued failure, so its queued runs are started, not failed", async () => {
    updates.push([
      { id: 'stuck-1', sessionId: '11111111-1111-4111-8111-111111111111', orgId: 'org-a' },
      { id: 'stuck-2', sessionId: '22222222-2222-4222-8222-222222222222', orgId: 'org-a' },
    ]);

    await cleanupStaleRuns();

    const [{ text, params }] = orphanUpdates;
    expect(text).toMatch(/AND r\.session_id NOT IN \(\$\d+::uuid, \$\d+::uuid\)\s+RETURNING/);
    expect(params).toEqual(expect.arrayContaining(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']));

    // Without stuck runs, every session's orphans are failed as before.
    orphanUpdates.length = 0;
    await cleanupStaleRuns();
    expect(orphanUpdates[0].text).not.toContain('NOT IN');
  });

  it('writes each run\'s error and done in the transaction that fails it, before any Slack post', async () => {
    updates.push(
      [{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }],
      [{ id: 'stranded-1', sessionId: 's2', orgId: 'org-b' }],
    );
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's3', org_id: 'org-c' }];

    await cleanupStaleRuns();

    // The per-run events route ends on a terminal status after one last read:
    // a status committed ahead of the events would end it without them.
    const failedIn = (id: string) => ['begin', 'update', 'savepoint', `insert ${id}`, 'release', 'commit'];
    expect(ops).toEqual([
      ...failedIn('stuck-1'),
      ...failedIn('stranded-1'),
      'begin', 'update', 'commit',
      'select cancelled',
      ...failedIn('orphan-1'),
      'post stuck-1',
      'post stranded-1',
      'post orphan-1',
    ]);
  });

  it('fails a running run only once it is past twice the runtime cap, so a live process\'s own failure can\'t race it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    try {
      await cleanupStaleRuns();
    } finally {
      vi.useRealTimers();
    }
    expect(updateWheres[0]).toMatchObject({
      sql: '("app"."runs"."status" = $1 and "app"."runs"."started_at" < $2)',
      params: ['running', '2026-11-17T10:00:00.000Z'],
    });
  });

  it('fails a running run whose heartbeat is older than twelve beats, and leaves a run with no beat to the runtime rule', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    try {
      await cleanupStaleRuns();
    } finally {
      vi.useRealTimers();
    }
    // A null heartbeat_at never compares less than the cutoff.
    expect(updateWheres[2]).toMatchObject({
      sql: '("app"."runs"."status" = $1 and "app"."runs"."heartbeat_at" < $2)',
      params: ['running', '2026-11-17T11:58:00.000Z'],
    });
  });

  it("ends a dead run's stream, posts its Slack reply, and starts its session's next queued run instead of failing it as an orphan", async () => {
    updates.push([], [], [{ id: 'dead-1', sessionId: '11111111-1111-4111-8111-111111111111', orgId: 'org-a' }]);

    await cleanupStaleRuns();

    const error = 'Run interrupted — the process handling it went away';
    expect(eventInserts.map(({ params }) => [params[0], JSON.parse(params[2] as string), JSON.parse(params[3] as string)])).toEqual([
      ['dead-1', { type: 'error', error }, { type: 'done', content: '11111111-1111-4111-8111-111111111111' }],
    ]);
    expect(posted).toEqual([{ runId: 'dead-1', orgId: 'org-a', outcome: { error }, scope: { orgId: 'org-a' } }]);
    expect(discardUnsettledSteers).toHaveBeenCalledWith([{ id: 'dead-1', sessionId: '11111111-1111-4111-8111-111111111111', orgId: 'org-a' }]);
    expect(notifyQueueChanged.mock.calls).toEqual([['11111111-1111-4111-8111-111111111111']]);
    expect(planClears.map((c) => c.sessionId)).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(orphanUpdates[0].text).toMatch(/AND r\.session_id NOT IN \(\$\d+::uuid\)\s+RETURNING/);
    await vi.waitFor(() => expect(started.map((s) => [s.sessionId, s.scope])).toEqual([
      ['11111111-1111-4111-8111-111111111111', { orgId: 'org-a' }],
    ]));
  });

  it('looks for cancelled runs whose process stopped beating, stopped longer ago than a stale beat, within event retention, with no done', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    try {
      await cleanupStaleRuns(undefined, ['org-a']);
    } finally {
      vi.useRealTimers();
    }
    const [{ text, params }] = cancelledSelects;
    expect(text).toContain('r.started_at IS NOT NULL');
    expect(text).toMatch(/r\.heartbeat_at < \$1\s+AND r\.completed_at < \$2\s+AND r\.completed_at >= \$3/);
    expect(text).toContain("NOT EXISTS (SELECT 1 FROM app.run_events e WHERE e.run_id = r.id AND e.type = 'done')");
    expect(text).toMatch(/r\.org_id in \(\$4\)/);
    expect(params.map((p) => (p instanceof Date ? p.toISOString() : p))).toEqual([
      '2026-11-17T11:59:30.000Z',
      '2026-11-17T11:59:30.000Z',
      '2026-11-10T12:00:00.000Z',
      'org-a',
    ]);
  });

  it("ends a dead cancelled run's stream as cancelled, discards its steers, and starts its session's next run instead of failing it", async () => {
    cancelledRows.rows = [
      { id: 'cancelled-1', session_id: '11111111-1111-4111-8111-111111111111', org_id: 'org-a' },
      // Its done landed between the SELECT and the write: nothing to hand on.
      { id: 'cancelled-2', session_id: '22222222-2222-4222-8222-222222222222', org_id: 'org-b' },
    ];
    alreadyEnded.add('cancelled-2');

    await cleanupStaleRuns();

    expect(eventInserts.map(({ params }) => [params[0], JSON.parse(params[2] as string), JSON.parse(params[3] as string)])).toEqual([
      ['cancelled-1', { type: 'error', error: 'Run was cancelled' }, { type: 'done', content: '11111111-1111-4111-8111-111111111111' }],
    ]);
    // Its status stays cancelled: no transaction, no update, no Slack post.
    expect(ops).toEqual(['begin', 'update', 'commit', 'begin', 'update', 'commit', 'begin', 'update', 'commit', 'select cancelled', 'insert cancelled-1', 'begin', 'update', 'commit']);
    expect(posted).toEqual([]);
    expect(discardUnsettledSteers).toHaveBeenCalledWith([{ id: 'cancelled-1', sessionId: '11111111-1111-4111-8111-111111111111', orgId: 'org-a' }]);
    const [{ text }] = orphanUpdates;
    expect(text).toMatch(/AND r\.session_id NOT IN \(\$\d+::uuid\)\s+RETURNING/);
    await vi.waitFor(() => expect(started.map((s) => [s.sessionId, s.scope])).toEqual([
      ['11111111-1111-4111-8111-111111111111', { orgId: 'org-a' }],
    ]));
  });

  it("still ends the other dead cancelled runs' streams when one can't be written", async () => {
    cancelledRows.rows = [
      { id: 'cancelled-1', session_id: 's1', org_id: 'org-a' },
      { id: 'cancelled-2', session_id: 's2', org_id: 'org-a' },
    ];
    failEventInsertFor.add('cancelled-1');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupStaleRuns();

    expect(eventInserts.map(({ params }) => params[0])).toEqual(['cancelled-2']);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('cancelled-1'), expect.any(Error));
    await vi.waitFor(() => expect(started.map((s) => s.sessionId)).toEqual(['s2']));
    consoleError.mockRestore();
  });

  it("still hands on, posts and fails orphans for the runs it failed when the dead cancelled lookup fails", async () => {
    updates.push([{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }]);
    orphanedRows.rows = [{ id: 'orphan-1', session_id: 's2', org_id: 'org-b' }];
    failCancelledSelect.on = true;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupStaleRuns();

    expect(posted.map((p) => p.runId)).toEqual(['stuck-1', 'orphan-1']);
    expect(notifyQueueChanged.mock.calls).toEqual([['s1'], ['s2']]);
    await vi.waitFor(() => expect(started.map((s) => s.sessionId)).toEqual(['s1']));
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('cancelled runs'), expect.any(Error));
    consoleError.mockRestore();
  });

  it("still hands on, excludes the hand-off sessions from the orphan failure and prunes events when discarding steers fails", async () => {
    updates.push([{ id: 'stuck-1', sessionId: '11111111-1111-4111-8111-111111111111', orgId: 'org-a' }]);
    cancelledRows.rows = [{ id: 'cancelled-1', session_id: '22222222-2222-4222-8222-222222222222', org_id: 'org-b' }];
    discardUnsettledSteers.mockRejectedValueOnce(new Error('update failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await cleanupStaleRuns();

    // cancelled-1's done has committed, so no later sweep would hand it on.
    await vi.waitFor(() => expect(started.map((s) => s.sessionId)).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ]));
    expect(orphanUpdates[0].text).toMatch(/AND r\.session_id NOT IN \(\$\d+::uuid, \$\d+::uuid\)\s+RETURNING/);
    expect(posted.map((p) => p.runId)).toEqual(['stuck-1']);
    expect(retentionDeletes.count).toBe(1);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('steers'), expect.any(Error));
    consoleError.mockRestore();
  });

  it('retries unposted Slack replies first, so a run it fails gets one post this sweep', async () => {
    updates.push([{ id: 'stuck-1', sessionId: 's1', orgId: 'org-a' }]);
    recoverUnpostedSlackReplies.mockImplementationOnce(async () => {
      expect(posted).toEqual([]);
    });
    await cleanupStaleRuns();
    expect(recoverUnpostedSlackReplies).toHaveBeenCalledOnce();
    expect(posted.map((p) => p.runId)).toEqual(['stuck-1']);
  });
});
