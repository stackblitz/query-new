import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The stale-run sweep's stream end against a real, migrated Postgres:
 * a swept run gets `error` then `done` at its next seqs, each
 * NOTIFYed on run_events and session_events, and a session stream's relay
 * following the run receives the `done`. The unit suite has no database, so
 * this runs only with RUN_CLEANUP_DB_TESTS=1 and DATABASE_URL. It seeds its own
 * org and removes it; each sweep is limited to that org (`only`), so it leaves
 * the runs of suites sharing the database alone.
 *
 * A stuck run's session starts its next queued run instead of failing it as an
 * orphan. executeRun is mocked so no agent runs, and
 * resolveWarehouse so no warehouse is dialled. A run's process that outlives
 * the sweep is a real executeRunZidane held at its first setup step, then
 * failed there as an org with no LLM, or one with an LLM whose agent is held
 * mid-run, then calls a tool.
 *
 * A cancelled run whose process died after its Stop gets its stream ended by
 * the sweep, and a run's process that outlives the sweep writes
 * nothing after the sweep's `done`.
 *
 * A stuck or dead cancelled run's plan steps lose their links to the reply and
 * charts it never saved, unless another run in the session is live.
 */
const executeRun = vi.hoisted(() => vi.fn(async (_ctx: { runId: string; sessionId: string; message: string }) => {}));
vi.mock('./run-manager', () => ({ executeRun }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: async () => null, isWarehouseConfigured: async () => false }));
const atSetup = vi.hoisted(() => ({ hold: async () => {}, configured: false }));
vi.mock('./provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./provider-config')>()),
  getLlmProviderConfig: async () => {
    await atSetup.hold();
    if (!atSetup.configured) throw new Error('No LLM is set up for this organization.');
    return { provider: 'anthropic', defaultModel: 'm', models: [] };
  },
  agentRunModel: () => 'm',
  resolveModelId: () => 'm',
  buildAgentProviders: async () => ({ provider: {}, model: 'test-model', targets: [{ catalogId: 'test-model', model: 'test-model', provider: 'anthropic', name: 'anthropic' }] }),
}));
// The org config and access caches a run's setup reads subscribe to changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));
// The agent of a run that gets past setup: what it does with the run's hooks.
type AgentHooks = Record<string, (hctx: Record<string, unknown>) => Promise<void> | void>;
const agent = vi.hoisted(() => ({ run: async (_hooks: AgentHooks) => {} }));
vi.mock('zidane', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zidane')>()),
  createAgent: () => ({
    run: ({ hooks }: { hooks: AgentHooks }) => agent.run(hooks),
    destroy: async () => {},
    steer: () => true,
  }),
}));

describe.runIf(process.env.RUN_CLEANUP_DB_TESTS === '1')('cleanupStaleRuns stream end against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { artifacts, messages, orgMemberships, organizations, profiles, runEvents, runs, sessionPlans, sessions } = await import('@/lib/db/schema');
  const { cleanupStaleRuns } = await import('./run-cleanup');
  const { createSessionRunRelay } = await import('./session-run-relay');
  const { executeRunZidane } = await import('./zidane/run');
  const { cancelRun } = await import('./run-cancel');
  const { RUN_HEARTBEAT_MS } = await import('./run-limits');
  const { runInOrgScope } = await import('@/lib/db/org-context');
  const { and, asc, eq, gt } = await import('drizzle-orm');

  const RUN = crypto.randomUUID().slice(0, 8);
  const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const heard: Array<{ channel: string; payload: string }> = [];
  let org = '';
  let user = '';
  let session = '';
  let otherOrg = '';
  // Sessions a test adds; deleted (with their runs) before the org.
  const extraSessions: string[] = [];

  beforeAll(async () => {
    [{ id: org }] = await db.insert(organizations).values({ slug: `rc-${RUN}`, name: 'Run cleanup' }).returning({ id: organizations.id });
    [{ id: user }] = await db.insert(profiles).values({ email: `rc-${RUN}@example.test`, activeOrgId: org }).returning({ id: profiles.id });
    // A member, so a run queued behind a swept one passes its re-authorization and starts.
    await db.insert(orgMemberships).values({ orgId: org, profileId: user, role: 'member' });
    [{ id: session }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Swept' }).returning({ id: sessions.id });
    await listener.connect();
    listener.on('notification', (msg) => heard.push({ channel: msg.channel, payload: msg.payload ?? '' }));
    await listener.query('LISTEN run_events');
    await listener.query('LISTEN session_events');
  });

  afterAll(async () => {
    await listener.end().catch(() => {});
    if (session) await db.delete(sessions).where(eq(sessions.id, session));
    for (const id of extraSessions) await db.delete(sessions).where(eq(sessions.id, id));
    if (user) await db.delete(profiles).where(eq(profiles.id, user));
    if (org) await db.delete(organizations).where(eq(organizations.id, org));
    if (otherOrg) await db.delete(organizations).where(eq(organizations.id, otherOrg));
  });

  const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60_000);
  const statusOf = async (runId: string) => (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)))[0].status;
  const eventsOf = (runId: string) =>
    db.select({ seq: runEvents.seq, type: runEvents.type, data: runEvents.data }).from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.seq));

  it('appends error then done after a stuck run\'s own events, notifies both channels, and a following relay gets the done', async () => {
    const [{ id: stuck }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: session, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(3), startedAt: hoursAgo(3) })
      .returning({ id: runs.id });
    await db.insert(runEvents).values([
      { runId: stuck, seq: 1, type: 'text', data: { type: 'text', content: 'Looking' } },
      { runId: stuck, seq: 2, type: 'tool_use', data: { type: 'tool_use', toolName: 'query' } },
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
    await relay.catchUp(stuck);
    expect(sent.filter((e) => e.type === 'run_event').map((e) => e.seq)).toEqual([1, 2]);

    await cleanupStaleRuns(new Date(), [org]);

    const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, stuck));
    expect(row.status).toBe('failed');
    expect(await eventsOf(stuck)).toEqual([
      { seq: 1, type: 'text', data: { type: 'text', content: 'Looking' } },
      { seq: 2, type: 'tool_use', data: { type: 'tool_use', toolName: 'query' } },
      { seq: 3, type: 'error', data: { type: 'error', error: 'Run exceeded maximum runtime of 1 hour' } },
      { seq: 4, type: 'done', data: { type: 'done', content: session } },
    ]);

    await vi.waitFor(() => {
      expect(heard).toEqual(expect.arrayContaining([
        { channel: 'run_events', payload: `${stuck}:3` },
        { channel: 'run_events', payload: `${stuck}:4` },
        { channel: 'session_events', payload: `${session}:${stuck}:3` },
        { channel: 'session_events', payload: `${session}:${stuck}:4` },
      ]));
    }, { timeout: 5_000, interval: 100 });

    // Relayed as the stream route does on each session notify.
    for (const { payload } of heard.filter((h) => h.channel === 'session_events' && h.payload.startsWith(`${session}:${stuck}:`))) {
      await relay.onRunNotify(payload.split(':')[1]);
    }
    const relayed = sent.filter((e) => e.type === 'run_event');
    expect(relayed.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(relayed.at(-1)?.event).toEqual({ type: 'done', content: session });

    // A later catch-up of the same run (e.g. one that finished after the stream opened) resends nothing.
    await relay.catchUp(stuck);
    expect(sent.filter((e) => e.type === 'run_event')).toHaveLength(4);
  });

  it("fails only the listed orgs' stuck runs, leaving another org's", async () => {
    [{ id: otherOrg }] = await db.insert(organizations).values({ slug: `rc-${RUN}-other`, name: 'Run cleanup other' }).returning({ id: organizations.id });
    const [{ id: otherSession }] = await db.insert(sessions).values({ orgId: otherOrg, userId: user, title: 'Not swept' }).returning({ id: sessions.id });
    extraSessions.push(otherSession);
    const [{ id: theirs }, { id: ours }] = await db
      .insert(runs)
      .values([
        { orgId: otherOrg, sessionId: otherSession, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(3), startedAt: hoursAgo(3) },
        { orgId: org, sessionId: session, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(3), startedAt: hoursAgo(3) },
      ])
      .returning({ id: runs.id });

    await cleanupStaleRuns(new Date(), []);
    expect([await statusOf(theirs), await statusOf(ours)]).toEqual(['running', 'running']);
    await cleanupStaleRuns(new Date(), [org]);
    expect([await statusOf(theirs), await statusOf(ours)]).toEqual(['running', 'failed']);
    expect(await eventsOf(theirs)).toEqual([]);
  });

  it('leaves a run running past the runtime cap alone until twice the cap, so its live process can still fail it', async () => {
    const [{ id: slow }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: session, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(1.5), startedAt: hoursAgo(1.5) })
      .returning({ id: runs.id });

    await cleanupStaleRuns(new Date(), [org]);

    expect(await statusOf(slow)).toBe('running');
    expect(await eventsOf(slow)).toEqual([]);
    await db.delete(runs).where(eq(runs.id, slow));
  });

  it('commits a swept run\'s failure together with its error and done, never the status alone', async () => {
    const [{ id: stuck }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: session, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(3), startedAt: hoursAgo(3) })
      .returning({ id: runs.id });
    // Holds every run_events insert (reads still pass), so the sweep stops at
    // the event write while a reader looks at the run's status.
    const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE app.run_events IN EXCLUSIVE MODE');
      const sweep = cleanupStaleRuns(new Date(), [org]);
      await vi.waitFor(async () => {
        const { rows } = await locker.query("SELECT 1 FROM pg_locks WHERE relation = 'app.run_events'::regclass AND NOT granted");
        expect(rows).not.toHaveLength(0);
      }, { timeout: 10_000, interval: 50 });

      // What /api/runs/[runId]/events polls: a terminal status here would end
      // its stream before the events below exist.
      expect(await statusOf(stuck)).toBe('running');

      await locker.query('COMMIT');
      await sweep;
    } finally {
      await locker.end().catch(() => {});
    }
    expect(await statusOf(stuck)).toBe('failed');
    expect((await eventsOf(stuck)).map((e) => e.type)).toEqual(['error', 'done']);
  });

  it('starts at seq 1 for a stranded pending run that wrote no events', async () => {
    const [{ id: stranded }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: session, userId: user, surface: 'chat', status: 'pending', createdAt: hoursAgo(3) })
      .returning({ id: runs.id });

    await cleanupStaleRuns(new Date(), [org]);

    expect(await eventsOf(stranded)).toEqual([
      { seq: 1, type: 'error', data: { type: 'error', error: 'Run never started — the process handling it went away' } },
      { seq: 2, type: 'done', data: { type: 'done', content: session } },
    ]);
    // A second sweep finds nothing to fail, so writes nothing more.
    await cleanupStaleRuns(new Date(), [org]);
    expect(await eventsOf(stranded)).toHaveLength(2);
  });

  it('sends one queue update for a session whose pending and queued runs it fails', async () => {
    // Its own session, so the earlier tests' sweeps can't add to its notifies.
    const [{ id: own }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Swept queue' }).returning({ id: sessions.id });
    extraSessions.push(own);
    const failedRuns = await db
      .insert(runs)
      .values([
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'pending', createdAt: hoursAgo(3) },
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'queued', createdAt: hoursAgo(3) },
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'queued', createdAt: hoursAgo(3) },
      ])
      .returning({ id: runs.id });
    const queueNotifies = () => heard.filter((h) => h.channel === 'session_events' && h.payload === `${own}:__queue__:0`);

    await cleanupStaleRuns(new Date(), [org]);

    const rows = await db.select({ status: runs.status }).from(runs).where(eq(runs.sessionId, own));
    expect(rows.map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);
    // After every run's done: the sweep commits them first, and NOTIFYs arrive in commit order.
    await vi.waitFor(() => {
      const ownNotifies = heard.filter((h) => h.channel === 'session_events' && h.payload.startsWith(`${own}:`));
      expect(ownNotifies.at(-1)?.payload).toBe(`${own}:__queue__:0`);
      expect(ownNotifies).toHaveLength(failedRuns.length * 2 + 1);
    }, { timeout: 5_000, interval: 100 });
    expect(queueNotifies()).toHaveLength(1);

    // Nothing left to fail, so no further update.
    await cleanupStaleRuns(new Date(), [org]);
    await new Promise((r) => setTimeout(r, 300));
    expect(queueNotifies()).toHaveLength(1);
  });

  it("starts the oldest run queued behind a stuck run, rather than failing it, and leaves the rest queued", async () => {
    const [{ id: own }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Stuck queue' }).returning({ id: sessions.id });
    extraSessions.push(own);
    const [{ id: stuck }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(3), startedAt: hoursAgo(3) })
      .returning({ id: runs.id });
    const queuedAt = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    const [{ id: firstMessage }, { id: secondMessage }] = await db
      .insert(messages)
      .values([
        { sessionId: own, role: 'user', content: 'first queued', createdByUserId: user, createdAt: queuedAt(90) },
        { sessionId: own, role: 'user', content: 'second queued', createdByUserId: user, createdAt: queuedAt(80) },
      ])
      .returning({ id: messages.id });
    // Both old enough for step 5 to fail them as orphans, had their session not been skipped.
    const [{ id: first }, { id: second }] = await db
      .insert(runs)
      .values([
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'queued', messageId: firstMessage, createdAt: queuedAt(90) },
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'queued', messageId: secondMessage, createdAt: queuedAt(80) },
      ])
      .returning({ id: runs.id });
    executeRun.mockClear();

    await cleanupStaleRuns(new Date(), [org]);

    expect(await statusOf(stuck)).toBe('failed');
    // Still queued: the mocked executeRun is what would claim the first.
    expect([await statusOf(first), await statusOf(second)]).toEqual(['queued', 'queued']);
    // Started after the sweep returns: it doesn't wait for the start.
    await vi.waitFor(() => {
      const ownStarts = executeRun.mock.calls.filter(([ctx]) => ctx.sessionId === own).map(([ctx]) => [ctx.runId, ctx.message]);
      expect(ownStarts).toEqual([[first, 'first queued']]);
    }, { timeout: 5_000, interval: 100 });
  });

  it('fails a run whose process stopped beating minutes into it, and starts the run queued behind it', async () => {
    const [{ id: own }, { id: live }] = await db
      .insert(sessions)
      .values([
        { orgId: org, userId: user, title: 'Dead process' },
        { orgId: org, userId: user, title: 'Live process' },
      ])
      .returning({ id: sessions.id });
    extraSessions.push(own, live);
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
    // Well inside the runtime cap: only its silent heartbeat says it's gone.
    const [{ id: dead }, { id: beating }] = await db
      .insert(runs)
      .values([
        { orgId: org, sessionId: own, userId: user, surface: 'paper', status: 'running', createdAt: minutesAgo(10), startedAt: minutesAgo(10), heartbeatAt: minutesAgo(5) },
        // Another session's live run, a beat behind: left running.
        { orgId: org, sessionId: live, userId: user, surface: 'chat', status: 'running', createdAt: minutesAgo(10), startedAt: minutesAgo(10), heartbeatAt: new Date(Date.now() - RUN_HEARTBEAT_MS) },
      ])
      .returning({ id: runs.id });
    const [{ id: message }] = await db
      .insert(messages)
      .values({ sessionId: own, role: 'user', content: 'review this paper', createdByUserId: user, createdAt: minutesAgo(4) })
      .returning({ id: messages.id });
    const [{ id: queued }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: own, userId: user, surface: 'paper', status: 'queued', messageId: message, createdAt: minutesAgo(4) })
      .returning({ id: runs.id });
    executeRun.mockClear();

    await cleanupStaleRuns(new Date(), [org]);

    expect([await statusOf(dead), await statusOf(beating), await statusOf(queued)]).toEqual(['failed', 'running', 'queued']);
    expect((await eventsOf(dead)).map((e) => e.data)).toEqual([
      { type: 'error', error: 'Run interrupted — the process handling it went away' },
      { type: 'done', content: own },
    ]);
    await vi.waitFor(() => {
      const ownStarts = executeRun.mock.calls.filter(([ctx]) => ctx.sessionId === own).map(([ctx]) => [ctx.runId, ctx.message]);
      expect(ownStarts).toEqual([[queued, 'review this paper']]);
    }, { timeout: 5_000, interval: 100 });
  });

  it("leaves the sweep's failure and its start alone when the stuck run's process ends after it", async () => {
    const [{ id: own }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Late process' }).returning({ id: sessions.id });
    extraSessions.push(own);
    const [{ id: stuckMessage }, { id: queuedMessage }] = await db
      .insert(messages)
      .values([
        { sessionId: own, role: 'user', content: 'stuck', createdByUserId: user, createdAt: new Date(Date.now() - 2_000) },
        { sessionId: own, role: 'user', content: 'queued behind it', createdByUserId: user, createdAt: new Date(Date.now() - 1_000) },
      ])
      .returning({ id: messages.id });
    const [{ id: stuck }, { id: queued }] = await db
      .insert(runs)
      .values([
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'pending', messageId: stuckMessage },
        { orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'queued', messageId: queuedMessage },
      ])
      .returning({ id: runs.id });
    executeRun.mockClear();
    const ownStarts = () => executeRun.mock.calls.filter(([ctx]) => ctx.sessionId === own).map(([ctx]) => ctx.runId);

    // The run's process claims it, then sits in a step that outlives the sweep's cutoff.
    let release = () => {};
    let reached = () => {};
    const holding = new Promise<void>((r) => { reached = r; });
    atSetup.hold = () => new Promise<void>((r) => { release = r; reached(); });
    const runner = runInOrgScope(() => executeRunZidane({ runId: stuck, sessionId: own, userId: user, message: 'stuck', history: [], snowflakeConn: null }));
    try {
      await holding;
      await db.update(runs).set({ startedAt: hoursAgo(3) }).where(eq(runs.id, stuck));

      await cleanupStaleRuns(new Date(), [org]);
      await vi.waitFor(() => expect(ownStarts()).toEqual([queued]), { timeout: 5_000, interval: 100 });
    } finally {
      atSetup.hold = async () => {};
      release();
    }
    // Then it fails in its own process.
    await runner;

    const [row] = await db.select({ status: runs.status, error: runs.error }).from(runs).where(eq(runs.id, stuck));
    expect(row).toEqual({ status: 'failed', error: 'Run exceeded maximum runtime of 1 hour' });
    // The mocked executeRun leaves the queued run queued, so a second start would pick it again.
    await new Promise((r) => setTimeout(r, 500));
    expect(ownStarts()).toEqual([queued]);
  });

  it("writes nothing after the sweep's done from a run's process that outlives the sweep", async () => {
    const [{ id: own }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Outlives sweep' }).returning({ id: sessions.id });
    extraSessions.push(own);
    const [{ id: late }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'pending' })
      .returning({ id: runs.id });

    // Its agent sits in a tool call that ignores the abort, then reports the call.
    let release = () => {};
    let reached = () => {};
    const holding = new Promise<void>((r) => { reached = r; });
    agent.run = async (hooks) => {
      await new Promise<void>((r) => { release = r; reached(); });
      await hooks['tool:before']({ name: 'run_query', displayName: 'run_query', input: { sql: 'select 1' }, callId: 'call-1' });
    };
    atSetup.configured = true;
    const runner = runInOrgScope(() => executeRunZidane({ runId: late, sessionId: own, userId: user, message: 'slow', history: [], snowflakeConn: null }));
    try {
      await Promise.race([holding, runner.then(() => { throw new Error('the run ended before its agent ran'); })]);
      await db.update(runs).set({ startedAt: hoursAgo(3) }).where(eq(runs.id, late));
      await cleanupStaleRuns(new Date(), [org]);
      expect((await eventsOf(late)).map((e) => e.type)).toEqual(['error', 'done']);
    } finally {
      release();
      await runner;
      atSetup.configured = false;
      agent.run = async () => {};
    }

    expect(await eventsOf(late)).toEqual([
      { seq: 1, type: 'error', data: { type: 'error', error: 'Run exceeded maximum runtime of 1 hour' } },
      { seq: 2, type: 'done', data: { type: 'done', content: own } },
    ]);
    expect(await statusOf(late)).toBe('failed');
  });

  it('keeps beating for a cancelled run while its process still holds it, so the sweep takes it for alive', async () => {
    const [{ id: own }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Cancelled, unwinding' }).returning({ id: sessions.id });
    extraSessions.push(own);
    const [{ id: unwinding }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'pending' })
      .returning({ id: runs.id });

    let release = () => {};
    let reached = () => {};
    const holding = new Promise<void>((r) => { reached = r; });
    atSetup.hold = () => new Promise<void>((r) => { release = r; reached(); });
    // Only the heartbeat's interval: the run is held before any other starts.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const runner = runInOrgScope(() => executeRunZidane({ runId: unwinding, sessionId: own, userId: user, message: 'unwinding', history: [], snowflakeConn: null }));
    try {
      await holding;
      // Stop lands while the heartbeat is fresh: the stream is left to the runner.
      expect(await cancelRun(unwinding, org)).toBe(true);
      expect(await eventsOf(unwinding)).toEqual([]);
      // A beat a minute old, as though the process had gone quiet since.
      await db.update(runs).set({ heartbeatAt: new Date(Date.now() - 60_000), completedAt: new Date(Date.now() - 60_000) }).where(eq(runs.id, unwinding));
      vi.advanceTimersByTime(RUN_HEARTBEAT_MS);
      await vi.waitFor(async () => {
        const [{ heartbeatAt }] = await db.select({ heartbeatAt: runs.heartbeatAt }).from(runs).where(eq(runs.id, unwinding));
        expect(Date.now() - heartbeatAt!.getTime()).toBeLessThan(10_000);
      }, { timeout: 5_000, interval: 100 });

      await cleanupStaleRuns(new Date(), [org]);
      expect(await eventsOf(unwinding)).toEqual([]);
    } finally {
      vi.useRealTimers();
      atSetup.hold = async () => {};
      release();
    }
    // Its own failRun ends the stream, once.
    await runner;
    expect((await eventsOf(unwinding)).map((e) => e.type)).toEqual(['error', 'done']);
  }, 15_000);

  it("ends the stream of a cancelled run whose process died after the Stop, and starts the run queued behind it", async () => {
    const [{ id: own }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Cancelled, dead' }).returning({ id: sessions.id });
    extraSessions.push(own);
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
    const cancelled = (heartbeatAt: Date | null, completedAt: Date) =>
      ({ orgId: org, sessionId: own, userId: user, surface: 'chat' as const, status: 'cancelled' as const, createdAt: hoursAgo(1), startedAt: hoursAgo(1), heartbeatAt, completedAt });
    const [{ id: dead }, { id: alive }, { id: ended }, { id: beforeHeartbeats }, { id: purged }, { id: justStopped }] = await db
      .insert(runs)
      .values([
        // Stopped a minute ago with a fresh beat, which it then stopped sending.
        cancelled(minutesAgo(1.1), minutesAgo(1)),
        // Still beating: its process is unwinding and will end the stream itself.
        cancelled(new Date(), minutesAgo(1)),
        // Its process ended the stream before it went.
        cancelled(minutesAgo(1.1), minutesAgo(1)),
        // Claimed before heartbeats existed: its process may be alive.
        cancelled(null, minutesAgo(1)),
        // Past event retention: its events are purged, not written again.
        cancelled(hoursAgo(8 * 24), hoursAgo(8 * 24)),
        // Stopped just now: the Stop's own stream end may still be in flight.
        cancelled(minutesAgo(1), new Date()),
      ])
      .returning({ id: runs.id });
    await db.insert(runEvents).values([
      { runId: dead, seq: 1, type: 'tool_use', data: { type: 'tool_use', toolName: 'query' } },
      { runId: ended, seq: 1, type: 'error', data: { type: 'error', error: 'Run was cancelled' } },
      { runId: ended, seq: 2, type: 'done', data: { type: 'done', content: own } },
    ]);
    const [{ id: queuedMessage }] = await db
      .insert(messages)
      .values({ sessionId: own, role: 'user', content: 'queued behind the stopped run', createdByUserId: user, createdAt: minutesAgo(30) })
      .returning({ id: messages.id });
    // Old enough for the sweep to fail it as an orphan, had its session not been skipped.
    const [{ id: queued }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: own, userId: user, surface: 'chat', status: 'queued', messageId: queuedMessage, createdAt: minutesAgo(30) })
      .returning({ id: runs.id });
    executeRun.mockClear();

    await cleanupStaleRuns(new Date(), [org]);

    expect(await eventsOf(dead)).toEqual([
      { seq: 1, type: 'tool_use', data: { type: 'tool_use', toolName: 'query' } },
      { seq: 2, type: 'error', data: { type: 'error', error: 'Run was cancelled' } },
      { seq: 3, type: 'done', data: { type: 'done', content: own } },
    ]);
    await vi.waitFor(() => {
      expect(heard).toEqual(expect.arrayContaining([
        { channel: 'session_events', payload: `${own}:${dead}:2` },
        { channel: 'session_events', payload: `${own}:${dead}:3` },
      ]));
    }, { timeout: 5_000, interval: 100 });
    expect(await eventsOf(alive)).toEqual([]);
    expect(await eventsOf(ended)).toHaveLength(2);
    expect(await eventsOf(beforeHeartbeats)).toEqual([]);
    expect(await eventsOf(purged)).toEqual([]);
    expect(await eventsOf(justStopped)).toEqual([]);
    expect(await statusOf(dead)).toBe('cancelled');

    // As a live runner's end would have: the queued run is started, not failed.
    expect(await statusOf(queued)).toBe('queued');
    await vi.waitFor(() => {
      expect(executeRun.mock.calls.filter(([ctx]) => ctx.sessionId === own).map(([ctx]) => ctx.runId)).toEqual([queued]);
    }, { timeout: 5_000, interval: 100 });

    // A second sweep finds its done and writes nothing more.
    await cleanupStaleRuns(new Date(), [org]);
    expect(await eventsOf(dead)).toHaveLength(3);
  });

  it("drops a dead run's plan links to the reply and charts it never saved, keeping saved ones, unless a run in the session is live", async () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
    const newSession = async (title: string) => {
      const [{ id }] = await db.insert(sessions).values({ orgId: org, userId: user, title }).returning({ id: sessions.id });
      extraSessions.push(id);
      return id;
    };
    const stuckSession = await newSession('Plan, stuck');
    const cancelledSession = await newSession('Plan, dead cancelled');
    const busySession = await newSession('Plan, next run live');
    // An earlier run's saved reply and chart, which the plan keeps.
    const [{ id: savedReply }] = await db
      .insert(messages)
      .values({ sessionId: stuckSession, role: 'assistant', content: 'earlier answer' })
      .returning({ id: messages.id });
    const [{ id: savedChart }] = await db
      .insert(artifacts)
      .values({ sessionId: stuckSession, messageId: savedReply, type: 'chart', data: { type: 'bar' } as never })
      .returning({ id: artifacts.id });
    // The dead runs' reply and chart ids, chosen at their start and never saved.
    const unsaved = () => ({ reply: crypto.randomUUID(), chart: crypto.randomUUID() });
    const [stuckRun, cancelledRun, busyRun] = [unsaved(), unsaved(), unsaved()];
    const plan = (sessionId: string, steps: unknown[]) => ({ orgId: org, sessionId, purpose: 'Find out', steps: steps as never, updatedBy: 'agent' });
    await db.insert(sessionPlans).values([
      plan(stuckSession, [
        { id: 's1', title: 'Earlier', status: 'done', messageId: savedReply, artifactIds: [savedChart, stuckRun.chart] },
        { id: 's2', title: 'Dead', status: 'done', messageId: stuckRun.reply, artifactIds: [stuckRun.chart] },
        { id: 's3', title: 'Later', status: 'pending' },
      ]),
      plan(cancelledSession, [{ id: 's1', title: 'Dead', status: 'in_progress', messageId: cancelledRun.reply, artifactIds: [cancelledRun.chart] }]),
      plan(busySession, [{ id: 's1', title: 'Live', status: 'in_progress', messageId: busyRun.reply, artifactIds: [busyRun.chart] }]),
    ]);
    const deadCancelled = (sessionId: string) =>
      ({ orgId: org, sessionId, userId: user, surface: 'chat' as const, status: 'cancelled' as const, createdAt: hoursAgo(1), startedAt: hoursAgo(1), heartbeatAt: minutesAgo(1.1), completedAt: minutesAgo(1) });
    await db.insert(runs).values([
      { orgId: org, sessionId: stuckSession, userId: user, surface: 'chat', status: 'running', createdAt: hoursAgo(3), startedAt: hoursAgo(3) },
      deadCancelled(cancelledSession),
      deadCancelled(busySession),
      // Started after the Stop: its links are to a reply and chart it hasn't saved yet.
      { orgId: org, sessionId: busySession, userId: user, surface: 'chat', status: 'running', createdAt: new Date(), startedAt: new Date(), heartbeatAt: new Date() },
    ]);
    const stepsOf = async (sessionId: string) =>
      (await db.select({ steps: sessionPlans.steps, version: sessionPlans.version }).from(sessionPlans).where(eq(sessionPlans.sessionId, sessionId)))[0];

    await cleanupStaleRuns(new Date(), [org]);

    expect(await stepsOf(stuckSession)).toEqual({
      version: 2,
      steps: [
        { id: 's1', title: 'Earlier', status: 'done', messageId: savedReply, artifactIds: [savedChart] },
        { id: 's2', title: 'Dead', status: 'done' },
        { id: 's3', title: 'Later', status: 'pending' },
      ],
    });
    expect(await stepsOf(cancelledSession)).toEqual({ version: 2, steps: [{ id: 's1', title: 'Dead', status: 'in_progress' }] });
    expect(await stepsOf(busySession)).toEqual({
      version: 1,
      steps: [{ id: 's1', title: 'Live', status: 'in_progress', messageId: busyRun.reply, artifactIds: [busyRun.chart] }],
    });
    // Open plan panels reload it.
    await vi.waitFor(() => {
      expect(heard).toEqual(expect.arrayContaining([
        { channel: 'session_events', payload: `${stuckSession}:__plan__:0` },
        { channel: 'session_events', payload: `${cancelledSession}:__plan__:0` },
      ]));
    }, { timeout: 5_000, interval: 100 });
    expect(heard).not.toContainEqual({ channel: 'session_events', payload: `${busySession}:__plan__:0` });
  });
});
