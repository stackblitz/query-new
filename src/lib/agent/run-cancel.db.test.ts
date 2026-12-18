import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Cancelling against a real, migrated Postgres: a claimed run whose
 * heartbeat is stale (its process is gone) gets `error` then `done` at its next
 * seqs from the cancel itself, NOTIFYed on both channels, and only once. A run
 * with a fresh heartbeat, one claimed before heartbeats existed, and a queued
 * run get nothing from the cancel: a live runner ends its own stream, unless
 * the cancel already did (runStreamEnded). The unit
 * suites mock the database, so this runs only with RUN_CANCEL_DB_TESTS=1 and
 * DATABASE_URL. It seeds its own org and removes it.
 *
 * The dead run's cancel also discards its pending and delivered steers and
 * starts the run queued behind it, and a runner taken for dead that
 * comes back can't start a second run beside it. executeRun is mocked so no
 * agent runs, and resolveWarehouse so no warehouse is dialled. A test can run
 * a step right after a refused claim reads its run's row (the cross-org read
 * that returns a status), before the claim's re-check of the session.
 *
 * Its plan steps also lose their links to the reply and charts it never saved,
 * while a live run's are left to its own process.
 */
const executeRun = vi.hoisted(() => vi.fn(async (_ctx: { runId: string; sessionId: string; message: string }) => {}));
vi.mock('./run-manager', () => ({ executeRun }));
// Starting a queued run reads org config and the sender's org access, which subscribe to their changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: async () => null }));
const afterRowRead = vi.hoisted(() => ({ step: null as null | (() => Promise<void>) }));
vi.mock('@/lib/db/org-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/org-context')>();
  return {
    ...actual,
    runCrossOrg: async <T,>(reason: string, fn: () => T | PromiseLike<T>): Promise<T> => {
      const out = await actual.runCrossOrg(reason, fn);
      const step = afterRowRead.step;
      if (step && Array.isArray(out) && out[0] && typeof out[0] === 'object' && 'status' in out[0]) {
        afterRowRead.step = null;
        await step();
      }
      return out;
    },
  };
});

describe.runIf(process.env.RUN_CANCEL_DB_TESTS === '1')('cancelling a run against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { messages, orgMemberships, organizations, profiles, runEvents, runs, sessionPlans, sessions } = await import('@/lib/db/schema');
  const { cancelRun } = await import('./run-cancel');
  const { executeRunZidane, startNextQueuedRun } = await import('./zidane/run');
  const { runInOrgScope } = await import('@/lib/db/org-context');
  const { endRunStream, runStreamEnded } = await import('./run-stream-end');
  const { createSessionRunRelay } = await import('./session-run-relay');
  const { and, asc, eq, gt, inArray } = await import('drizzle-orm');

  const RUN = crypto.randomUUID().slice(0, 8);
  const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const heard: Array<{ channel: string; payload: string }> = [];
  let org = '';
  let user = '';
  let session = '';

  beforeAll(async () => {
    [{ id: org }] = await db.insert(organizations).values({ slug: `rcn-${RUN}`, name: 'Run cancel' }).returning({ id: organizations.id });
    [{ id: user }] = await db.insert(profiles).values({ email: `rcn-${RUN}@example.test`, activeOrgId: org }).returning({ id: profiles.id });
    // A queued run starts only for an enabled member of its org.
    await db.insert(orgMemberships).values({ orgId: org, profileId: user, role: 'member' });
    [{ id: session }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Cancelled' }).returning({ id: sessions.id });
    await listener.connect();
    listener.on('notification', (msg) => heard.push({ channel: msg.channel, payload: msg.payload ?? '' }));
    await listener.query('LISTEN run_events');
    await listener.query('LISTEN session_events');
  });

  afterAll(async () => {
    await listener.end().catch(() => {});
    if (session) await db.delete(sessions).where(eq(sessions.id, session));
    if (user) await db.delete(profiles).where(eq(profiles.id, user));
    if (org) await db.delete(organizations).where(eq(organizations.id, org));
  });

  const ago = (ms: number) => new Date(Date.now() - ms);
  async function run(status: 'running' | 'queued', heartbeatAt: Date | null) {
    const [{ id }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: session, userId: user, surface: 'chat', status, startedAt: status === 'running' ? ago(5 * 60_000) : null, heartbeatAt })
      .returning({ id: runs.id });
    return id;
  }
  const eventsOf = (runId: string) =>
    db.select({ seq: runEvents.seq, type: runEvents.type, data: runEvents.data }).from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.seq));

  it("ends a dead-process run's stream once: error then done after its events, notified, and relayed", async () => {
    const dead = await run('running', ago(2 * 60_000));
    await db.insert(runEvents).values([
      { runId: dead, seq: 1, type: 'text', data: { type: 'text', content: 'Looking' } },
      { runId: dead, seq: 2, type: 'tool_use', data: { type: 'tool_use', toolName: 'query' } },
    ]);
    // A session stream already following the run (its catch-up sent seq 1-2).
    const sent: Array<Record<string, unknown>> = [];
    const relay = createSessionRunRelay({
      fetchEventsAfter: (runId, afterSeq) =>
        db.select({ seq: runEvents.seq, type: runEvents.type, data: runEvents.data }).from(runEvents).where(and(eq(runEvents.runId, runId), gt(runEvents.seq, afterSeq))).orderBy(runEvents.seq),
      getRunMessage: async () => null,
      send: (e) => sent.push(e),
      canView: async () => true,
      onAccessLost: () => {},
    });
    await relay.catchUp(dead);

    expect(await cancelRun(dead, org)).toBe(true);

    const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, dead));
    expect(row.status).toBe('cancelled');
    expect((await eventsOf(dead)).slice(2)).toEqual([
      { seq: 3, type: 'error', data: { type: 'error', error: 'Run was cancelled' } },
      { seq: 4, type: 'done', data: { type: 'done', content: session } },
    ]);
    await vi.waitFor(() => {
      expect(heard).toEqual(expect.arrayContaining([
        { channel: 'run_events', payload: `${dead}:3` },
        { channel: 'run_events', payload: `${dead}:4` },
        { channel: 'session_events', payload: `${session}:${dead}:3` },
        { channel: 'session_events', payload: `${session}:${dead}:4` },
      ]));
    }, { timeout: 5_000, interval: 100 });

    // Relayed as the stream route does on a session notify: the stream ends the run.
    await relay.onRunNotify(dead);
    expect(sent.filter((e) => e.type === 'run_event').map((e) => (e.event as { type: string }).type)).toEqual(['text', 'tool_use', 'error', 'done']);

    // Once only: a repeat Stop finds nothing active, and the helper sees the done.
    expect(await cancelRun(dead, org)).toBe(false);
    expect(await endRunStream(dead, session, 'Run was cancelled')).toBe(false);
    expect(await eventsOf(dead)).toHaveLength(4);
  });

  it("writes nothing for a run whose runner is alive, one claimed before heartbeats, or a queued run", async () => {
    const live = await run('running', ago(1_000));
    const beforeHeartbeats = await run('running', null);
    const queued = await run('queued', null);

    for (const id of [live, beforeHeartbeats, queued]) expect(await cancelRun(id, org)).toBe(true);

    for (const id of [live, beforeHeartbeats, queued]) expect(await eventsOf(id)).toEqual([]);
  });

  it("discards a dead-process run's pending and delivered steers and starts the run queued behind it", async () => {
    const [{ id: followSession }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Follow-through' }).returning({ id: sessions.id });
    try {
      const [{ id: deadRun }] = await db
        .insert(runs)
        .values({ orgId: org, sessionId: followSession, userId: user, surface: 'chat', status: 'running', startedAt: ago(5 * 60_000), heartbeatAt: ago(2 * 60_000) })
        .returning({ id: runs.id });
      const [{ id: steer }] = await db
        .insert(messages)
        .values({ sessionId: followSession, role: 'user', content: 'also by region', createdByUserId: user, metadata: { steer: { runId: deadRun, status: 'pending' } } })
        .returning({ id: messages.id });
      // Claimed by the dead process, never injected.
      const [{ id: claimedSteer }] = await db
        .insert(messages)
        .values({ sessionId: followSession, role: 'user', content: 'and by month', createdByUserId: user, metadata: { steer: { runId: deadRun, status: 'delivered' } } })
        .returning({ id: messages.id });
      const [{ id: nextMessage }] = await db
        .insert(messages)
        .values({ sessionId: followSession, role: 'user', content: 'next question', createdByUserId: user })
        .returning({ id: messages.id });
      const [{ id: nextRun }] = await db
        .insert(runs)
        .values({ orgId: org, sessionId: followSession, userId: user, surface: 'chat', status: 'queued', messageId: nextMessage })
        .returning({ id: runs.id });
      executeRun.mockClear();

      expect(await cancelRun(deadRun, org)).toBe(true);

      for (const id of [steer, claimedSteer]) {
        const [steerRow] = await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, id));
        expect((steerRow.metadata as { steer: { status: string } }).steer.status).toBe('discarded');
      }
      // Started after the Stop returns (the mocked executeRun is what claims it), not requeued steers.
      await vi.waitFor(() => {
        expect(executeRun.mock.calls.map(([ctx]) => [ctx.runId, ctx.sessionId, ctx.message])).toEqual([[nextRun, followSession, 'next question']]);
      }, { timeout: 5_000, interval: 100 });
      expect((await db.select({ id: runs.id }).from(runs).where(and(eq(runs.sessionId, followSession), eq(runs.status, 'queued')))).map((r) => r.id)).toEqual([nextRun]);
    } finally {
      await db.delete(sessions).where(eq(sessions.id, followSession));
    }
  });

  it("drops a dead-process run's plan links to the reply and charts it never saved, not a live run's", async () => {
    const [{ id: deadSession }, { id: liveSession }] = await db
      .insert(sessions)
      .values([{ orgId: org, userId: user, title: 'Plan, dead' }, { orgId: org, userId: user, title: 'Plan, live' }])
      .returning({ id: sessions.id });
    try {
      const [{ id: savedReply }] = await db
        .insert(messages)
        .values({ sessionId: deadSession, role: 'assistant', content: 'earlier answer' })
        .returning({ id: messages.id });
      const [unsavedReply, unsavedChart, liveReply] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      await db.insert(sessionPlans).values([
        {
          orgId: org,
          sessionId: deadSession,
          purpose: 'Find out',
          steps: [
            { id: 's1', title: 'Earlier', status: 'done', messageId: savedReply },
            { id: 's2', title: 'Dead', status: 'in_progress', messageId: unsavedReply, artifactIds: [unsavedChart] },
          ],
          updatedBy: 'agent',
        },
        { orgId: org, sessionId: liveSession, purpose: 'Find out', steps: [{ id: 's1', title: 'Live', status: 'in_progress', messageId: liveReply }], updatedBy: 'agent' },
      ]);
      const [{ id: deadRun }, { id: liveRun }] = await db
        .insert(runs)
        .values([
          { orgId: org, sessionId: deadSession, userId: user, surface: 'chat', status: 'running', startedAt: ago(5 * 60_000), heartbeatAt: ago(2 * 60_000) },
          { orgId: org, sessionId: liveSession, userId: user, surface: 'chat', status: 'running', startedAt: ago(5 * 60_000), heartbeatAt: new Date() },
        ])
        .returning({ id: runs.id });
      const planOf = async (sessionId: string) =>
        (await db.select({ steps: sessionPlans.steps, version: sessionPlans.version }).from(sessionPlans).where(eq(sessionPlans.sessionId, sessionId)))[0];

      expect(await cancelRun(deadRun, org)).toBe(true);
      expect(await cancelRun(liveRun, org)).toBe(true);

      expect(await planOf(deadSession)).toEqual({
        version: 2,
        steps: [
          { id: 's1', title: 'Earlier', status: 'done', messageId: savedReply },
          { id: 's2', title: 'Dead', status: 'in_progress' },
        ],
      });
      // Its process drops what it didn't save when its checkpoint sees the cancel.
      expect(await planOf(liveSession)).toEqual({ version: 1, steps: [{ id: 's1', title: 'Live', status: 'in_progress', messageId: liveReply }] });
      await vi.waitFor(() => {
        expect(heard).toContainEqual({ channel: 'session_events', payload: `${deadSession}:__plan__:0` });
      }, { timeout: 5_000, interval: 100 });
      expect(heard).not.toContainEqual({ channel: 'session_events', payload: `${liveSession}:__plan__:0` });
    } finally {
      await db.delete(sessions).where(inArray(sessions.id, [deadSession, liveSession]));
    }
  });

  it('a runner taken for dead that comes back after the Stop started the next run starts no other beside it', async () => {
    const [{ id: s }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Second consumer' }).returning({ id: sessions.id });
    try {
      const [{ id: a }] = await db
        .insert(runs)
        .values({ orgId: org, sessionId: s, userId: user, surface: 'chat', status: 'running', startedAt: ago(5 * 60_000), heartbeatAt: ago(2 * 60_000) })
        .returning({ id: runs.id });
      const queued = async (content: string, createdAt: Date) => {
        const [{ id: messageId }] = await db.insert(messages).values({ sessionId: s, role: 'user', content, createdByUserId: user, createdAt }).returning({ id: messages.id });
        const [{ id }] = await db.insert(runs).values({ orgId: org, sessionId: s, userId: user, surface: 'chat', status: 'queued', messageId, createdAt }).returning({ id: runs.id });
        return id;
      };
      const b = await queued('second', ago(2_000));
      const c = await queued('third', ago(1_000));
      const statusOf = async (id: string) => (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0].status;
      // Claims as executeRun would, without running an agent.
      executeRun.mockReset();
      executeRun.mockImplementation(async (ctx) => {
        await db.update(runs).set({ status: 'running', startedAt: new Date(), heartbeatAt: new Date() }).where(and(eq(runs.id, ctx.runId), eq(runs.status, 'queued')));
      });

      // A's heartbeat is stale, so the Stop starts B.
      expect(await cancelRun(a, org)).toBe(true);
      await vi.waitFor(async () => expect(await statusOf(b)).toBe('running'), { timeout: 5_000, interval: 100 });

      // A comes back, sees the cancel, and its failRun moves the queue on: B holds the slot.
      await startNextQueuedRun(s, org);
      expect(executeRun.mock.calls.map(([ctx]) => ctx.runId)).toEqual([b]);
      expect(await statusOf(c)).toBe('queued');

      // A consumer that picked C before B's claim landed: the claim itself refuses it, and C stays queued.
      await runInOrgScope(() => executeRunZidane({ runId: c, sessionId: s, userId: user, message: 'third', history: [], snowflakeConn: null }));
      expect(await statusOf(c)).toBe('queued');
      expect(await eventsOf(c)).toEqual([]);

      // Once B ends, the queue moves on to C as before.
      await db.update(runs).set({ status: 'completed', completedAt: new Date() }).where(eq(runs.id, b));
      await startNextQueuedRun(s, org);
      expect(executeRun.mock.calls.map(([ctx]) => ctx.runId)).toEqual([b, c]);
      // startNextQueuedRun doesn't wait for the run it starts: wait for C's claim.
      await executeRun.mock.results[1].value;
      expect(await statusOf(c)).toBe('running');
    } finally {
      executeRun.mockReset();
      await db.delete(runs).where(eq(runs.sessionId, s));
      await db.delete(sessions).where(eq(sessions.id, s));
    }
  });

  it("doesn't fail an active org's queued run when the run that refused its claim ends before the re-check", async () => {
    const [{ id: s }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Refused claim' }).returning({ id: sessions.id });
    try {
      const [{ id: b }] = await db
        .insert(runs)
        .values({ orgId: org, sessionId: s, userId: user, surface: 'chat', status: 'running', startedAt: new Date(), heartbeatAt: new Date() })
        .returning({ id: runs.id });
      const [{ id: messageId }] = await db.insert(messages).values({ sessionId: s, role: 'user', content: 'third', createdByUserId: user }).returning({ id: messages.id });
      const [{ id: c }] = await db.insert(runs).values({ orgId: org, sessionId: s, userId: user, surface: 'chat', status: 'queued', messageId }).returning({ id: runs.id });
      const rowOf = async (id: string) => (await db.select({ status: runs.status, error: runs.error }).from(runs).where(eq(runs.id, id)))[0];
      // Claims as executeRun would, without running an agent.
      executeRun.mockReset();
      executeRun.mockImplementation(async (ctx) => {
        await db.update(runs).set({ status: 'running', startedAt: new Date(), heartbeatAt: new Date() }).where(and(eq(runs.id, ctx.runId), eq(runs.status, 'queued')));
      });

      // C's claim is refused while B runs; B then ends (a fast failure, say) before the re-check.
      afterRowRead.step = async () => {
        await db.update(runs).set({ status: 'failed', error: 'fast failure', completedAt: new Date() }).where(eq(runs.id, b));
      };
      await runInOrgScope(() => executeRunZidane({ runId: c, sessionId: s, userId: user, message: 'third', history: [], snowflakeConn: null }));

      expect(afterRowRead.step).toBeNull();
      // Not failed as an inactive org's run: the queue is tried once more, and C starts.
      await vi.waitFor(async () => expect(await rowOf(c)).toEqual({ status: 'running', error: null }), { timeout: 5_000, interval: 100 });
      expect(executeRun.mock.calls.map(([ctx]) => ctx.runId)).toEqual([c]);
    } finally {
      afterRowRead.step = null;
      executeRun.mockReset();
      await db.delete(runs).where(eq(runs.sessionId, s));
      await db.delete(sessions).where(eq(sessions.id, s));
    }
  });

  it("doesn't add a second done to a run whose runner already ended it", async () => {
    const ended = await run('running', ago(2 * 60_000));
    await db.insert(runEvents).values([
      { runId: ended, seq: 1, type: 'error', data: { type: 'error', error: 'Run was cancelled' } },
      { runId: ended, seq: 2, type: 'done', data: { type: 'done', content: session } },
    ]);

    expect(await cancelRun(ended, org)).toBe(true);
    expect(await eventsOf(ended)).toHaveLength(2);
  });

  // What the runner checks before its own error/done (zidane/run.ts), so a
  // live run a Stop took for dead doesn't end its stream twice.
  it('tells the runner whether a cancel already ended the stream', async () => {
    const taken = await run('running', ago(2 * 60_000));
    await db.insert(runEvents).values({ runId: taken, seq: 1, type: 'text', data: { type: 'text', content: 'Looking' } });
    expect(await runStreamEnded(taken)).toBe(false);

    expect(await cancelRun(taken, org)).toBe(true);

    expect(await runStreamEnded(taken)).toBe(true);
  });
});
