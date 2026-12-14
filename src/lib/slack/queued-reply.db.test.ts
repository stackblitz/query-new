import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';

/**
 * Against a real, migrated Postgres: a Slack reply's answer is posted
 * once however many terminal calls race for it, and a failed post is retried a
 * bounded number of times; a requeued steer batch refused by the org's limits
 * writes no runs, and one that partly fits queues only what fits. The unit
 * suites mock the database, so this runs only with SLACK_QUEUE_DB_TESTS=1 and
 * DATABASE_URL.
 */

const postMessage = vi.hoisted(() => vi.fn());
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient: async () => ({ postMessage }) }));
const limitsByOrg = vi.hoisted(() => new Map<string, Record<string, number>>());
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (orgId: string, section: string) => (section === 'limits' ? limitsByOrg.get(orgId) : undefined),
}));

describe.runIf(process.env.SLACK_QUEUE_DB_TESTS === '1')('Slack replies and requeued steers against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { messages, organizations, profiles, runEvents, runs, sessions } = await import('@/lib/db/schema');
  const { postQueuedSlackReply, recoverUnpostedSlackReplies, MAX_POST_ATTEMPTS, FAILED_REPLY, RECOVERY_WINDOW_MS } = await import('./queued-reply');
  const { settlePendingSteers } = await import('@/lib/agent/run-steering');
  const { SlackApiError } = await import('./client');

  const created = { users: [] as string[], sessions: [] as string[], orgs: [] as string[] };

  async function org(limits?: Record<string, number>) {
    const [o] = await db
      .insert(organizations)
      .values({ slug: `sq-${crypto.randomUUID().slice(0, 8)}`, name: 'slack queue test' })
      .returning({ id: organizations.id });
    created.orgs.push(o.id);
    if (limits) limitsByOrg.set(o.id, limits);
    return o.id;
  }
  async function seed(orgId: string) {
    const [p] = await db.insert(profiles).values({ email: `sq-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    created.users.push(p.id);
    const [s] = await db.insert(sessions).values({ userId: p.id, orgId }).returning({ id: sessions.id });
    created.sessions.push(s.id);
    return { userId: p.id, sessionId: s.id };
  }
  /** A finished Slack reply run: its message with the thread, and its answer. */
  async function finishedReply(orgId: string) {
    const { userId, sessionId } = await seed(orgId);
    const [m] = await db
      .insert(messages)
      .values({ sessionId, role: 'user', content: 'why?', metadata: { slack_reply: { channel: 'C1', thread_ts: '1.0' } }, createdByUserId: userId })
      .returning({ id: messages.id });
    const [reply] = await db.insert(messages).values({ sessionId, role: 'assistant', content: 'Because.' }).returning({ id: messages.id });
    const [r] = await db
      .insert(runs)
      .values({ orgId, sessionId, userId, messageId: m.id, status: 'completed', surface: 'slack', completedAt: new Date() })
      .returning({ id: runs.id });
    return { runId: r.id, messageId: m.id, replyId: reply.id };
  }
  const slackReply = async (messageId: string) =>
    (await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, messageId)))[0].metadata?.slack_reply;

  beforeEach(() => {
    postMessage.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(async () => {
    if (created.sessions.length) await db.delete(sessions).where(inArray(sessions.id, created.sessions));
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  });

  it('posts once when two terminal calls race for the same reply', async () => {
    const orgId = await org();
    const { runId, messageId, replyId } = await finishedReply(orgId);
    postMessage.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ ts: '2.0' }), 50)));

    await Promise.all([
      postQueuedSlackReply(runId, orgId, { replyId }),
      postQueuedSlackReply(runId, orgId, { replyId }),
    ]);

    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C1', text: 'Because.', thread_ts: '1.0' });
    expect(await slackReply(messageId)).toMatchObject({ state: 'posted', attempts: 1 });
    // Posted is final.
    await postQueuedSlackReply(runId, orgId, { replyId });
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it(`retries a failed post on a later call, at most ${MAX_POST_ATTEMPTS} times`, async () => {
    const orgId = await org();
    const { runId, messageId, replyId } = await finishedReply(orgId);
    postMessage.mockRejectedValue(new SlackApiError('ratelimited'));

    for (let i = 0; i < MAX_POST_ATTEMPTS + 2; i++) await postQueuedSlackReply(runId, orgId, { replyId });

    expect(postMessage).toHaveBeenCalledTimes(MAX_POST_ATTEMPTS);
    const target = await slackReply(messageId);
    expect(target?.attempts).toBe(MAX_POST_ATTEMPTS);
    expect(target?.state).toBeUndefined();
  });

  /**
   * An ended Slack reply run, as the recovery sweep finds it: its thread (a
   * unique thread_ts, to pick its post out of the sweep's), the post's state,
   * and for a completed run its answer and the `done` event naming it.
   */
  async function endedReply(
    orgId: string,
    opts: { status: 'completed' | 'failed' | 'cancelled'; slackReply?: Record<string, unknown>; endedAgoMs?: number },
  ) {
    const { userId, sessionId } = await seed(orgId);
    const threadTs = `${Date.now()}.${crypto.randomUUID().slice(0, 6)}`;
    const [m] = await db
      .insert(messages)
      .values({
        sessionId,
        role: 'user',
        content: 'why?',
        metadata: { slack_reply: { channel: 'C1', thread_ts: threadTs, ...opts.slackReply } },
        createdByUserId: userId,
      })
      .returning({ id: messages.id });
    const [reply] = await db.insert(messages).values({ sessionId, role: 'assistant', content: `Because ${threadTs}.` }).returning({ id: messages.id });
    const [r] = await db
      .insert(runs)
      .values({
        orgId, sessionId, userId, messageId: m.id, status: opts.status, surface: 'slack',
        error: opts.status === 'failed' ? 'Run exceeded maximum runtime of 1 hour' : null,
        completedAt: new Date(Date.now() - (opts.endedAgoMs ?? 0)),
      })
      .returning({ id: runs.id });
    if (opts.status === 'completed') {
      await db.insert(runEvents).values({ runId: r.id, seq: 0, type: 'done', data: { type: 'done', content: sessionId, replyId: reply.id } });
    }
    return { messageId: m.id, threadTs, text: `Because ${threadTs}.` };
  }
  const postsTo = (threadTs: string) => postMessage.mock.calls.map(([p]) => p).filter((p) => p.thread_ts === threadTs);

  it('recovers a released claim: posts the run\'s answer from its done event, and marks it posted', async () => {
    const orgId = await org();
    const released = await endedReply(orgId, { status: 'completed', slackReply: { attempts: 1 } });
    const neverTried = await endedReply(orgId, { status: 'failed' });
    postMessage.mockResolvedValue({ ts: '2.0' });

    await recoverUnpostedSlackReplies(new Date(), [orgId]);

    expect(postsTo(released.threadTs)).toEqual([{ channel: 'C1', text: released.text, thread_ts: released.threadTs }]);
    expect(await slackReply(released.messageId)).toMatchObject({ state: 'posted', attempts: 2 });
    expect(postsTo(neverTried.threadTs)).toEqual([{ channel: 'C1', text: FAILED_REPLY, thread_ts: neverTried.threadTs }]);
    // Posted is final: the next sweep leaves it.
    await recoverUnpostedSlackReplies(new Date(), [orgId]);
    expect(postsTo(released.threadTs)).toHaveLength(1);
  });

  it(`stops retrying after ${MAX_POST_ATTEMPTS} attempts across sweeps`, async () => {
    const orgId = await org();
    const r = await endedReply(orgId, { status: 'completed' });
    postMessage.mockRejectedValue(new SlackApiError('ratelimited'));

    for (let i = 0; i < MAX_POST_ATTEMPTS + 2; i++) await recoverUnpostedSlackReplies(new Date(), [orgId]);

    expect(postsTo(r.threadTs)).toHaveLength(MAX_POST_ATTEMPTS);
    expect(await slackReply(r.messageId)).toMatchObject({ attempts: MAX_POST_ATTEMPTS });
  });

  it('leaves posting claims, cancelled runs, and runs that ended outside the window alone', async () => {
    const orgId = await org();
    const claimed = await endedReply(orgId, { status: 'completed', slackReply: { state: 'posting', attempts: 1 } });
    const cancelled = await endedReply(orgId, { status: 'cancelled' });
    const old = await endedReply(orgId, { status: 'failed', endedAgoMs: RECOVERY_WINDOW_MS + 60_000 });
    postMessage.mockResolvedValue({ ts: '2.0' });

    await recoverUnpostedSlackReplies(new Date(), [orgId]);

    for (const r of [claimed, cancelled, old]) expect(postsTo(r.threadTs)).toEqual([]);
    expect(await slackReply(claimed.messageId)).toMatchObject({ state: 'posting', attempts: 1 });
  });

  it("retries only the listed orgs' replies, leaving another org's unposted and its attempts unchanged", async () => {
    const [orgId, other] = [await org(), await org()];
    const ours = await endedReply(orgId, { status: 'failed' });
    const theirs = await endedReply(other, { status: 'completed', slackReply: { attempts: 1 } });
    postMessage.mockResolvedValue({ ts: '2.0' });

    await recoverUnpostedSlackReplies(new Date(), [orgId]);

    expect(postsTo(ours.threadTs)).toHaveLength(1);
    expect(postsTo(theirs.threadTs)).toEqual([]);
    expect(await slackReply(theirs.messageId)).toEqual({ channel: 'C1', thread_ts: theirs.threadTs, attempts: 1 });
  });

  it('never retries a post that failed without Slack refusing it: Slack may have posted it', async () => {
    const orgId = await org();
    const r = await endedReply(orgId, { status: 'completed' });
    postMessage.mockRejectedValue(new TypeError('fetch failed'));

    for (let i = 0; i < 3; i++) await recoverUnpostedSlackReplies(new Date(), [orgId]);

    expect(postsTo(r.threadTs)).toHaveLength(1);
    expect(await slackReply(r.messageId)).toMatchObject({ state: 'posting', attempts: 1 });
  });

  /** A run that just ended, created now (so it counts this hour), with `n` steers it never took. */
  async function endedRunWithSteers(orgId: string, n: number) {
    const { userId, sessionId } = await seed(orgId);
    const [r] = await db
      .insert(runs)
      .values({ orgId, sessionId, userId, status: 'completed', surface: 'chat', completedAt: new Date() })
      .returning({ id: runs.id });
    const steers: string[] = [];
    for (let i = 0; i < n; i++) {
      const [m] = await db
        .insert(messages)
        .values({
          sessionId,
          role: 'user',
          content: `steer ${i}`,
          metadata: { steer: { runId: r.id, status: 'pending' } },
          createdByUserId: userId,
          createdAt: new Date(Date.now() - (n - i) * 1000),
        })
        .returning({ id: messages.id });
      steers.push(m.id);
    }
    return { runId: r.id, sessionId, steers };
  }
  const steerOf = async (id: string) =>
    (await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, id)))[0].metadata?.steer;

  it('writes no runs for a steer batch the org limits refuse, and marks each not delivered with the reason', async () => {
    const orgId = await org({ maxRunsPerHour: 1 }); // the ended run is the one this hour
    const { runId, sessionId, steers } = await endedRunWithSteers(orgId, 2);

    await settlePendingSteers(runId, sessionId, 'requeue', orgId);

    expect(await db.select({ id: runs.id }).from(runs).where(eq(runs.sessionId, sessionId))).toEqual([{ id: runId }]);
    for (const id of steers) {
      expect(await steerOf(id)).toMatchObject({ status: 'discarded', reason: expect.stringMatching(/its limit of 1 an hour/) });
    }
  });

  it('queues only the oldest steers that fit under the limits', async () => {
    const orgId = await org({ maxRunsPerHour: 2 });
    const { runId, sessionId, steers } = await endedRunWithSteers(orgId, 3);

    await settlePendingSteers(runId, sessionId, 'requeue', orgId);

    const queued = await db.select({ messageId: runs.messageId }).from(runs).where(eq(runs.status, 'queued'));
    expect(queued.filter((r) => steers.includes(r.messageId!)).map((r) => r.messageId)).toEqual([steers[0]]);
    expect((await steerOf(steers[0]))?.status).toBe('requeued');
    for (const id of steers.slice(1)) expect((await steerOf(id))?.status).toBe('discarded');
  });
});
