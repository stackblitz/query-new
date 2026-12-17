import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres: work admitted before an org was
 * suspended or deleted stops. Its pending and queued runs are refused at their
 * claim, a running run's checkpoint reports it, nothing more is posted to its
 * Slack, and the org-wide jobs skip it, except the retention purge. The unit
 * suites mock the database, so this runs only with
 * SUSPENDED_ORG_WORK_DB_TESTS=1 and DATABASE_URL.
 */

// Reading org config, or a queued run's sender's org access, subscribes to their changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));
const postMessage = vi.hoisted(() => vi.fn(async () => ({ ts: '2.0' })));
const hasSlack = vi.hoisted(() => vi.fn(async (_orgId: string) => false));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient: async () => ({ postMessage }), hasSlack }));
// Re-certification is on (90 days) in every org; every other section is read as stored.
vi.mock('@/lib/org-config/current', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/org-config/current')>();
  return {
    ...actual,
    getOrgSection: (async (orgId: string, section: string) =>
      section === 'org' ? { settings: { dashboardRecertifyAfterDays: 90 } } : actual.getOrgSection(orgId, section as never)) as typeof actual.getOrgSection,
  };
});
// The orgs in llmOrgs have an LLM set up, as the time-saved job asks.
const llmOrgs = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/agent/provider-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agent/provider-config')>();
  return { ...actual, llmSetupRefusal: async (orgId: string) => (llmOrgs.has(orgId) ? null : actual.llmSetupRefusal(orgId)) };
});

describe.runIf(process.env.SUSPENDED_ORG_WORK_DB_TESTS === '1')('a suspended or deleted org\'s work against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const schema = await import('@/lib/db/schema');
  const { dashboards, messages, notifications, orgMemberships, organizations, profiles, runEvents, runs, scheduledQueries, scheduledQueryRuns, sessions } = schema;
  const { executeRunZidane, runStopReason, ORG_INACTIVE_RUN_ERROR } = await import('@/lib/agent/zidane/run');
  const { runInOrgScope } = await import('@/lib/db/org-context');
  const { postQueuedSlackReply } = await import('@/lib/slack/queued-reply');
  const { notifyRunComplete } = await import('@/lib/slack/notify-run');
  const { sendPendingSlackNotifications, sendRunToSlack } = await import('@/lib/slack/send-run-result');
  const { sendRecertificationReminders } = await import('@/lib/scheduler/recertification-reminders');
  const { selectSettledSessions } = await import('@/lib/scheduler/time-saved-job');
  const { runRetentionPurge } = await import('@/lib/scheduler/retention-purge');

  const created = { users: [] as string[], sessions: [] as string[], orgs: [] as string[] };

  type Status = (typeof schema.ORG_STATUSES)[number];
  async function org(status: Status = 'active') {
    const [o] = await db
      .insert(organizations)
      .values({ slug: `sow-${crypto.randomUUID().slice(0, 8)}`, name: 'suspended org work test', status, deletedAt: status === 'deleted' ? new Date() : null })
      .returning({ id: organizations.id });
    created.orgs.push(o.id);
    return o.id;
  }
  async function setStatus(orgId: string, status: Status) {
    await db.update(organizations).set({ status, deletedAt: status === 'deleted' ? new Date() : null }).where(eq(organizations.id, orgId));
  }
  async function seed(orgId: string) {
    const [p] = await db.insert(profiles).values({ email: `sow-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    created.users.push(p.id);
    // A queued run starts only for a member of its org; a deleted org keeps its memberships until it is purged.
    await db.insert(orgMemberships).values({ orgId, profileId: p.id, role: 'member' });
    const [s] = await db.insert(sessions).values({ userId: p.id, orgId }).returning({ id: sessions.id });
    created.sessions.push(s.id);
    return { userId: p.id, sessionId: s.id };
  }
  async function run(orgId: string, sessionId: string, userId: string, status: 'pending' | 'queued' | 'running' | 'completed', extra: Partial<typeof runs.$inferInsert> = {}) {
    const [m] = await db.insert(messages).values({ sessionId, role: 'user', content: 'What was MRR?', createdByUserId: userId }).returning({ id: messages.id });
    const [r] = await db
      .insert(runs)
      .values({ orgId, sessionId, userId, messageId: m.id, status, surface: 'chat', ...extra })
      .returning({ id: runs.id });
    return { runId: r.id, messageId: m.id };
  }
  const runRow = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0];
  const eventTypes = async (id: string) => (await db.select({ type: runEvents.type }).from(runEvents).where(eq(runEvents.runId, id))).map((e) => e.type);
  const execute = (runId: string, sessionId: string, userId: string) =>
    runInOrgScope(() => executeRunZidane({ runId, sessionId, userId, message: 'What was MRR?', history: [], snowflakeConn: null }));

  beforeEach(() => {
    postMessage.mockClear();
    hasSlack.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterAll(async () => {
    if (created.sessions.length) {
      await db.delete(runs).where(inArray(runs.sessionId, created.sessions));
      await db.delete(sessions).where(inArray(sessions.id, created.sessions));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  });

  describe('chat runs', () => {
    it('refuses a pending run of a suspended org at its claim, failing it with the reason', async () => {
      const orgId = await org('suspended');
      const { userId, sessionId } = await seed(orgId);
      const { runId } = await run(orgId, sessionId, userId, 'pending');
      // A message sent into the run before it started: discarded, not requeued as a run that would be refused too.
      const [steer] = await db
        .insert(messages)
        .values({ sessionId, role: 'user', content: 'And last month?', metadata: { steer: { runId, status: 'pending' } }, createdByUserId: userId })
        .returning({ id: messages.id });

      await execute(runId, sessionId, userId);

      const row = await runRow(runId);
      expect(row).toMatchObject({ status: 'failed', error: ORG_INACTIVE_RUN_ERROR, startedAt: null });
      expect(row.completedAt).not.toBeNull();
      expect(await eventTypes(runId)).toEqual(expect.arrayContaining(['error', 'done']));
      const [settled] = await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, steer.id));
      expect(settled.metadata).toMatchObject({ steer: { status: 'discarded' } });
      expect(await db.select({ id: runs.id }).from(runs).where(eq(runs.sessionId, sessionId))).toHaveLength(1);
    });

    it("fails a deleted org's queued runs one after another as the queue moves on", async () => {
      const orgId = await org('deleted');
      const { userId, sessionId } = await seed(orgId);
      const first = await run(orgId, sessionId, userId, 'pending');
      const second = await run(orgId, sessionId, userId, 'queued');

      await execute(first.runId, sessionId, userId);

      expect(await runRow(first.runId)).toMatchObject({ status: 'failed', error: ORG_INACTIVE_RUN_ERROR });
      await vi.waitFor(async () => expect(await runRow(second.runId)).toMatchObject({ status: 'failed', error: ORG_INACTIVE_RUN_ERROR, startedAt: null }));
    });

    it("still claims an active org's run", async () => {
      const orgId = await org();
      const { userId, sessionId } = await seed(orgId);
      const { runId } = await run(orgId, sessionId, userId, 'pending');

      await execute(runId, sessionId, userId);

      // Claimed, then failed on the org having no LLM set up: past the claim either way.
      const row = await runRow(runId);
      expect(row.startedAt).not.toBeNull();
      expect(row.error).not.toBe(ORG_INACTIVE_RUN_ERROR);
    });

    it("reports a running run's org suspended or deleted at its checkpoint, and a cancel as before", async () => {
      const orgId = await org();
      const { userId, sessionId } = await seed(orgId);
      const { runId } = await run(orgId, sessionId, userId, 'running', { startedAt: new Date() });

      expect(await runStopReason(runId, orgId)).toBeNull();
      await setStatus(orgId, 'suspended');
      expect(await runStopReason(runId, orgId)).toBe('org_inactive');
      await setStatus(orgId, 'deleted');
      expect(await runStopReason(runId, orgId)).toBe('org_inactive');
      await setStatus(orgId, 'active');
      await db.update(runs).set({ status: 'cancelled' }).where(eq(runs.id, runId));
      expect(await runStopReason(runId, orgId)).toBe('cancelled');
    });
  });

  describe("the org's Slack", () => {
    async function slackReplyRun(orgId: string) {
      const { userId, sessionId } = await seed(orgId);
      const [m] = await db
        .insert(messages)
        .values({ sessionId, role: 'user', content: 'why?', metadata: { slack_reply: { channel: 'C1', thread_ts: '1.0' } }, createdByUserId: userId })
        .returning({ id: messages.id });
      const [r] = await db
        .insert(runs)
        .values({ orgId, sessionId, userId, messageId: m.id, status: 'failed', error: 'boom', surface: 'slack', completedAt: new Date(), notifyOnComplete: true })
        .returning({ id: runs.id });
      return r.id;
    }

    it("posts no queued reply's answer for a suspended org, and still does for an active one", async () => {
      const suspended = await org('suspended');
      await postQueuedSlackReply(await slackReplyRun(suspended), suspended, { error: 'boom' });
      expect(postMessage).not.toHaveBeenCalled();

      const active = await org();
      await postQueuedSlackReply(await slackReplyRun(active), active, { error: 'boom' });
      expect(postMessage).toHaveBeenCalledTimes(1);
    });

    it("sends no done DM for a suspended org's run, leaving it unclaimed", async () => {
      const suspended = await org('suspended');
      const suspendedRun = await slackReplyRun(suspended);
      await notifyRunComplete(suspendedRun);
      expect((await runRow(suspendedRun)).notifyOnComplete).toBe(true);

      const active = await org();
      const activeRun = await slackReplyRun(active);
      await notifyRunComplete(activeRun);
      expect((await runRow(activeRun)).notifyOnComplete).toBe(false);
    });

    async function finishedScheduledRun(orgId: string) {
      const { userId } = await seed(orgId);
      const [sq] = await db
        .insert(scheduledQueries)
        .values({ orgId, userId, name: 'sow', sqlQuery: 'select 1', cronExpression: '0 * * * *', scheduleLabel: 'hourly', thresholdMetric: 'row_count', thresholdOperator: 'gt', thresholdValue: '0', slackChannels: ['C1'] })
        .returning();
      const [r] = await db.insert(scheduledQueryRuns).values({ scheduledQueryId: sq.id, status: 'completed', completedAt: new Date() }).returning();
      return { sq, run: r };
    }

    it("neither claims nor posts a scheduled run whose org was suspended while its query ran", async () => {
      const orgId = await org();
      const { sq, run: r } = await finishedScheduledRun(orgId);
      await setStatus(orgId, 'suspended');

      // As the scheduler's direct path calls it right after executeScheduledQuery.
      await sendRunToSlack(
        // Posts every run, so only the org's status can stop it.
        { ...sq, slackNotifyAlways: true },
        { ...r, resultSnapshot: [], resultColumns: [], reportSkipped: false, checkResultSnapshot: null },
        { thresholdTriggered: true, thresholdActualValue: 1 },
      );

      const [after] = await db.select({ slackThreadTs: scheduledQueryRuns.slackThreadTs }).from(scheduledQueryRuns).where(eq(scheduledQueryRuns.id, r.id));
      expect(after.slackThreadTs).toBeNull();
      expect(postMessage).not.toHaveBeenCalled();
    });

    it("leaves a suspended org's finished scheduled run unposted by the recovery sweep", async () => {
      const suspended = await org('suspended');
      const active = await org();
      const unlisted = await org();
      await finishedScheduledRun(suspended);
      await finishedScheduledRun(active);
      await finishedScheduledRun(unlisted);

      // Just these orgs: a pass over every org would claim other suites' runs.
      await sendPendingSlackNotifications([suspended, active]);

      const orgsLookedUp = hasSlack.mock.calls.map(([orgId]) => orgId);
      expect(orgsLookedUp).toContain(active);
      expect(orgsLookedUp).not.toContain(suspended);
      expect(orgsLookedUp).not.toContain(unlisted);
    });
  });

  describe('org-wide jobs', () => {
    it('reminds no owner of a suspended or deleted org to re-certify', async () => {
      const certifiedAt = new Date(Date.now() - 200 * 24 * 60 * 60_000);
      async function dueDashboard(orgId: string) {
        const { userId, sessionId } = await seed(orgId);
        await db.insert(dashboards).values({ orgId, userId, sessionId, title: 'Revenue', certifiedBy: userId, certifiedAt });
        return userId;
      }
      const orgs = { active: await org(), suspended: await org('suspended'), deleted: await org('deleted'), unlisted: await org() };
      const owners = {
        active: await dueDashboard(orgs.active),
        suspended: await dueDashboard(orgs.suspended),
        deleted: await dueDashboard(orgs.deleted),
        unlisted: await dueDashboard(orgs.unlisted),
      };

      // Just these orgs: a pass over every org would remind other suites' owners.
      await sendRecertificationReminders(new Date(), [orgs.active, orgs.suspended, orgs.deleted]);

      const remindedOwners = async (userId: string) => (await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.userId, userId))).length;
      expect(await remindedOwners(owners.active)).toBe(1);
      expect(await remindedOwners(owners.suspended)).toBe(0);
      expect(await remindedOwners(owners.deleted)).toBe(0);
      expect(await remindedOwners(owners.unlisted)).toBe(0);
    });

    it("scores no session of a suspended org for time saved", async () => {
      // Its own org with an LLM, not the deployment org: suspending that one, however briefly,
      // would refuse or skip every other suite's work in it.
      const orgId = await org();
      llmOrgs.add(orgId);
      const { userId, sessionId } = await seed(orgId);
      const at = new Date(Date.now() - 2 * 24 * 60 * 60_000);
      await db.insert(messages).values({ sessionId, role: 'user', content: 'q', createdAt: at });
      await db.insert(runs).values({ sessionId, userId, orgId, surface: 'chat', status: 'completed', createdAt: at, completedAt: at });
      const selected = async () => (await selectSettledSessions({ sinceDays: 30 })).map((s) => s.sessionId);

      expect(await selected()).toContain(sessionId);
      await setStatus(orgId, 'suspended');
      expect(await selected()).not.toContain(sessionId);
    });

    it('still runs the retention purge for suspended and deleted orgs', async () => {
      const suspended = await org('suspended');
      const deleted = await org('deleted');

      // Just these orgs: a pass over every org would purge other suites' backdated rows.
      const purged = (await runRetentionPurge(new Date(), [suspended, deleted])).map((r) => r.orgId);

      expect(purged.sort()).toEqual([suspended, deleted].sort());
    });
  });
});
