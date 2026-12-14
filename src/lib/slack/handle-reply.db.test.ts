import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';

/**
 * Against a real, migrated Postgres: a reply in a tenant org's Slack
 * thread is answered for its members, whatever their email's domain, and for
 * nobody else; a refused sender leaves no profile row behind, and a disabled
 * member is refused. The deployment's own org still answers its schedule's
 * owner, on a new thread and a mapped one, under its sign-in policy. The unit suites mock the database, so this runs only with
 * SLACK_REPLY_DB_TESTS=1 and DATABASE_URL.
 */

const sender = vi.hoisted(() => ({ email: '' }));
const postMessage = vi.hoisted(() => vi.fn());
const executeRun = vi.hoisted(() => vi.fn(async (_args: { userId: string }) => undefined));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient: async () => ({ getTeamId: async () => 'T_ORG', getSlackUserEmail: async () => ({ email: sender.email, teamId: 'T_ORG', isStranger: false }), postMessage }) }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun }));
vi.mock('@/lib/agent/org-run-limits', () => ({ checkOrgRunLimits: async () => null }));
vi.mock('@/lib/agent/provider-config', () => ({ llmSetupRefusal: async () => null }));
vi.mock('@/lib/agent/run-admission', () => ({ admitRun: async () => 'pending', notifyQueueChanged: async () => {} }));
vi.mock('@/lib/warehouse/adapters/snowflake', () => ({ resolveRunClient: async () => null }));
// The deployment's sign-in policy: a tenant org's thread must not need it.
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => ({ allowedEmailDomains: ['acme.test'], allowedEmails: [] }) }));
// isDisabled's cache listens for access changes; this suite changes none.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToProfileAccessChanges: () => () => {},
}));

describe.runIf(process.env.SLACK_REPLY_DB_TESTS === '1')("Slack replies in a schedule's thread against Postgres", async () => {
  const { db } = await import('@/lib/db');
  const { organizations, orgMemberships, profiles, runs, scheduledQueries, scheduledQueryRuns, sessions, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { handleReply } = await import('./handle-reply');

  const run = crypto.randomUUID().slice(0, 8);
  const created = { users: [] as string[], orgs: [] as string[], queries: [] as string[] };

  async function profile(email: string, opts: { disabled?: boolean; role?: 'owner' } = {}) {
    const [p] = await db
      .insert(profiles)
      .values({ email, disabledAt: opts.disabled ? new Date() : null, ...(opts.role ? { role: opts.role } : {}) })
      .returning({ id: profiles.id });
    created.users.push(p.id);
    return p.id;
  }
  async function org() {
    const [o] = await db
      .insert(organizations)
      .values({ slug: `sr-${crypto.randomUUID().slice(0, 8)}`, name: 'slack reply test' })
      .returning({ id: organizations.id });
    created.orgs.push(o.id);
    return o.id;
  }
  /** A tenant org with an owner on its own domain, a schedule, and a run posted to thread (C1, `ts`). */
  async function tenantThread() {
    const orgId = await org();
    const ownerId = await profile(`owner-${run}-${crypto.randomUUID().slice(0, 6)}@tenant.test`);
    await db.insert(orgMemberships).values({ orgId, profileId: ownerId, role: 'owner' });
    return scheduleThread(orgId, ownerId);
  }
  /** A schedule of `ownerId`'s in `orgId`, and a run of it posted to thread (C1, `ts`). */
  async function scheduleThread(orgId: string, ownerId: string) {
    const [sq] = await db
      .insert(scheduledQueries)
      .values({
        orgId,
        userId: ownerId,
        name: 'Daily',
        sqlQuery: 'select 1',
        cronExpression: '0 9 * * *',
        scheduleLabel: 'Daily',
        thresholdMetric: 'row_count',
        thresholdOperator: 'gt',
        thresholdValue: '0',
      })
      .returning({ id: scheduledQueries.id });
    created.queries.push(sq.id);
    const ts = `${Date.now()}.${crypto.randomUUID().slice(0, 6)}`;
    await db.insert(scheduledQueryRuns).values({ scheduledQueryId: sq.id, status: 'completed', slackThreadTs: ts, resultSnapshot: [] });
    return { orgId, reply: { type: 'message', user: 'U1', text: 'why?', channel: 'C1', thread_ts: ts, ts: `${ts}1` } };
  }
  const sessionsOf = (orgId: string) => db.select({ id: sessions.id, userId: sessions.userId }).from(sessions).where(eq(sessions.orgId, orgId));
  const runsOf = (orgId: string) => db.select({ userId: runs.userId }).from(runs).where(eq(runs.orgId, orgId));
  // The deployment's org is shared with other suites: only this suite's users' rows.
  const deploymentSessionsOf = (userId: string) => db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.orgId, SINGLE_ORG_ID), eq(sessions.userId, userId)));
  const deploymentRunsOf = (userId: string) => db.select({ sessionId: runs.sessionId }).from(runs).where(and(eq(runs.orgId, SINGLE_ORG_ID), eq(runs.userId, userId)));
  const profilesWith = (email: string) => db.select({ id: profiles.id }).from(profiles).where(eq(profiles.email, email));

  beforeEach(() => {
    executeRun.mockClear();
    postMessage.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(async () => {
    if (created.orgs.length) await db.delete(sessions).where(inArray(sessions.orgId, created.orgs));
    if (created.users.length) await db.delete(sessions).where(inArray(sessions.userId, created.users));
    if (created.queries.length) await db.delete(scheduledQueries).where(inArray(scheduledQueries.id, created.queries));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
  });

  it("answers a member whose email is on another domain than the deployment's", async () => {
    const { orgId, reply } = await tenantThread();
    sender.email = `carol-${run}@partner.test`;
    const carol = await profile(sender.email);
    await db.insert(orgMemberships).values({ orgId, profileId: carol, role: 'member' });

    await handleReply(reply, orgId, 'T_ORG');

    expect(await sessionsOf(orgId)).toEqual([expect.objectContaining({ userId: carol })]);
    expect(await runsOf(orgId)).toEqual([{ userId: carol }]);
    expect(executeRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: carol }));
  });

  it('refuses a sender with no account, creating no profile', async () => {
    const { orgId, reply } = await tenantThread();
    sender.email = `stranger-${run}@acme.test`;

    await handleReply(reply, orgId, 'T_ORG');

    expect(await profilesWith(sender.email)).toEqual([]);
    expect(await sessionsOf(orgId)).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("refuses an account that is a member of another org only, on the deployment's allowed domain", async () => {
    const { orgId, reply } = await tenantThread();
    const other = await org();
    sender.email = `dave-${run}@acme.test`;
    const dave = await profile(sender.email);
    await db.insert(orgMemberships).values({ orgId: other, profileId: dave, role: 'member' });

    await handleReply(reply, orgId, 'T_ORG');

    expect(await profilesWith(sender.email)).toEqual([{ id: dave }]);
    expect(await sessionsOf(orgId)).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it("answers a member whose Slack email differs in case from their account's", async () => {
    const { orgId, reply } = await tenantThread();
    const email = `frank-${run}@partner.test`;
    const frank = await profile(email);
    await db.insert(orgMemberships).values({ orgId, profileId: frank, role: 'member' });
    sender.email = ` ${email.toUpperCase()}`;

    await handleReply(reply, orgId, 'T_ORG');

    expect(await runsOf(orgId)).toEqual([{ userId: frank }]);
    expect(await profilesWith(sender.email.trim().toLowerCase())).toEqual([{ id: frank }]);
  });

  it('refuses a disabled member', async () => {
    const { orgId, reply } = await tenantThread();
    sender.email = `erin-${run}@partner.test`;
    const erin = await profile(sender.email, { disabled: true });
    await db.insert(orgMemberships).values({ orgId, profileId: erin, role: 'member' });

    await handleReply(reply, orgId, 'T_ORG');

    expect(await sessionsOf(orgId)).toEqual([]);
    expect(await runsOf(orgId)).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it("answers the deployment org's schedule owner, on a new thread and then the mapped one", async () => {
    sender.email = `owner-${run}@acme.test`;
    const owner = await profile(sender.email, { role: 'owner' });
    const { reply } = await scheduleThread(SINGLE_ORG_ID, owner);

    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    await handleReply({ ...reply, ts: `${reply.ts}2`, text: 'and yesterday?' }, SINGLE_ORG_ID, 'T_ORG');

    const [session, ...more] = await deploymentSessionsOf(owner);
    expect(more).toEqual([]);
    expect(await deploymentRunsOf(owner)).toEqual([{ sessionId: session.id }, { sessionId: session.id }]);
    expect(executeRun).toHaveBeenCalledTimes(2);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("refuses, in the deployment org's thread, an account its sign-in policy doesn't admit and an allowed email with no account, creating no profile", async () => {
    const owner = await profile(`owner2-${run}@acme.test`, { role: 'owner' });
    const { reply } = await scheduleThread(SINGLE_ORG_ID, owner);
    const outsiderEmail = `gina-${run}@partner.test`;
    const gina = await profile(outsiderEmail);

    sender.email = outsiderEmail;
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');
    sender.email = `newcomer-${run}@acme.test`;
    await handleReply(reply, SINGLE_ORG_ID, 'T_ORG');

    expect(await profilesWith(sender.email)).toEqual([]);
    expect(await deploymentSessionsOf(gina)).toEqual([]);
    expect(await deploymentSessionsOf(owner)).toEqual([]);
    expect(executeRun).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });
});
