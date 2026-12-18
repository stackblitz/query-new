import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type snowflake from 'snowflake-sdk';
import { sdkConnection, type WireAnswer } from '@/lib/warehouse/__fixtures__/snowflake-sdk';

/**
 * A scheduled query whose check or report returns more than SAVED_SQL_MAX_ROWS
 * rows on Snowflake, end to end against a real, migrated Postgres:
 * one whose threshold reads every row fails, and the scheduler stores the failed
 * run and the owner's notification, emails it and pushes it to the bell's
 * stream; one with no such threshold completes on the first rows and says so.
 * The run history and the bell read both back through their routes. Only the
 * Snowflake connection is a stand-in (__fixtures__/snowflake-sdk.ts); the claim,
 * the query history and the notification are real. Runs only with
 * SCHEDULED_QUERY_CHECKS_DB_TESTS=1 and DATABASE_URL.
 */

const warehouse = vi.hoisted(() => ({ connection: null as snowflake.Connection | null }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  connectWarehouse: async (_ctx: unknown, id: string | undefined, chosen: { id?: string; type?: string }) => {
    Object.assign(chosen, { id: id ?? 'warehouse', type: 'snowflake' });
    return warehouse.connection;
  },
}));
// Every query checks the org's tableAccess rules, which reads org config and subscribes to its changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));
// The org's limits aren't what this tests; the query history write is.
vi.mock('@/lib/warehouse/warehouse-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/warehouse-limits')>()),
  checkWarehouseLimits: async () => null,
}));
// A report runs only when the tripped check would post to Slack (wouldPost).
vi.mock('@/lib/slack/credentials', () => ({ hasSlack: async () => true }));
const emailNotifications = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/notifications/email', () => ({ emailNotifications }));
// The email itself (the real emailNotifications, called by the test): rendered, not sent.
const sendEmail = vi.hoisted(() => vi.fn(async () => ({ id: 'm1' })));
vi.mock('@/lib/email/send', () => ({ sendEmail, sendErrorCode: () => 'ECONN' }));
vi.mock('@/lib/email/settings', () => ({ getEmailStatus: async () => ({ configured: true }) }));
const signedIn = vi.hoisted(() => ({ user: null as { id: string; email: string } | null, orgId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => signedIn.user }));
vi.mock('@/lib/orgs/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/context')>()),
  resolveOrgId: async () => signedIn.orgId,
}));

describe.runIf(process.env.SCHEDULED_QUERY_CHECKS_DB_TESTS === '1')('a scheduled query over the row cap, end to end against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { default: pg } = await import('pg');
  const { and, eq } = await import('drizzle-orm');
  const { notifications, orgMemberships, organizations, profiles, scheduledQueries, scheduledQueryChecks, scheduledQueryRuns, warehouseQueryLog } = await import(
    '@/lib/db/schema'
  );
  const { runWithOrg } = await import('@/lib/db/org-context');
  const { executeCheck } = await import('./execute-scheduled-query');
  const { SAVED_SQL_MAX_ROWS } = await import('@/lib/warehouse/saved-sql');
  const { RESULT_TRUNCATED_NOTE } = await import('./truncated-run');
  const { GET: listRuns } = await import('@/app/api/scheduled-queries/[id]/runs/route');
  const { GET: listNotifications } = await import('@/app/api/notifications/route');

  const MESSAGE = 'The query returned more than 100,000 rows. Aggregate or filter it.';
  const CHECK_SQL = 'SELECT n FROM big';
  const REPORT_SQL = 'SELECT n FROM bigger';
  const many: WireAnswer = { columns: [{ name: 'N', type: 'fixed' }], rows: Array.from({ length: SAVED_SQL_MAX_ROWS + 1 }, (_, i) => [String(i)]) };
  const one: WireAnswer = { columns: [{ name: 'N', type: 'fixed' }], rows: [['1']] };

  let orgId: string;
  let ownerId: string;
  // The bell's stream: what pgNotifyUser sends on user_notifications (read off the call: PGlite's one shared
  // session doesn't deliver NOTIFY to a LISTEN on another socket).
  const pushed = () =>
    vi
      .mocked(pg.Client.prototype.query)
      .mock.calls.filter(([text]) => typeof text === 'string' && text.includes('pg_notify'))
      .map(([text, values]) => [text, values]);

  beforeAll(async () => {
    const tag = crypto.randomUUID();
    const [org] = await db.insert(organizations).values({ slug: `rowcap-${tag}`, name: 'Row cap test org' }).returning({ id: organizations.id });
    const [owner] = await db.insert(profiles).values({ email: `rowcap-${tag}@example.test` }).returning({ id: profiles.id });
    orgId = org.id;
    ownerId = owner.id;
    await db.insert(orgMemberships).values({ orgId, profileId: ownerId, role: 'member' });
    signedIn.user = { id: ownerId, email: `rowcap-${tag}@example.test` };
    signedIn.orgId = orgId;
  });

  afterAll(async () => {
    if (!orgId) return;
    await db.delete(notifications).where(eq(notifications.orgId, orgId));
    await db.delete(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
    await db.delete(scheduledQueries).where(eq(scheduledQueries.orgId, orgId));
    await db.delete(profiles).where(eq(profiles.id, ownerId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  beforeEach(() => {
    emailNotifications.mockClear();
    vi.spyOn(pg.Client.prototype, 'query');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A due schedule with one check (row_count gt `thresholdValue`), on the "warehouse" connection. */
  async function due(name: string, cols: { reportSqlQuery?: string } = {}, thresholdEnabled = true, thresholdValue = '0') {
    const nextRunAt = new Date(Date.now() - 60_000);
    const rule = {
      sqlQuery: CHECK_SQL,
      cronExpression: '0 9 * * *',
      scheduleLabel: 'Daily',
      timezone: 'UTC',
      thresholdEnabled,
      thresholdMetric: 'row_count',
      thresholdOperator: 'gt',
      thresholdValue,
    };
    const [job] = await db
      .insert(scheduledQueries)
      .values({ ...rule, ...cols, orgId, userId: ownerId, name, connectionId: 'warehouse', slackChannels: ['C1'], slackNotifyOnThreshold: true, nextRunAt })
      .returning({ id: scheduledQueries.id });
    const [check] = await db
      .insert(scheduledQueryChecks)
      .values({ ...rule, scheduledQueryId: job.id, orgId, label: 'Check 1', position: 0, nextRunAt })
      .returning({ id: scheduledQueryChecks.id });
    return { jobId: job.id, checkId: check.id };
  }

  /** As the scheduler's tick runs a due check: in its org, not a manual run. */
  const tick = (checkId: string) => runWithOrg(orgId, () => executeCheck(checkId, orgId));

  /** What the owner sees: the schedule's run history and the bell, through their routes. */
  async function seen(jobId: string) {
    const runs = await (await listRuns(new NextRequest(`http://localhost/api/scheduled-queries/${jobId}/runs`), { params: Promise.resolve({ id: jobId }) })).json();
    const bell = await (await listNotifications(new NextRequest('http://localhost/api/notifications'))).json();
    return { runs: runs.runs as Record<string, unknown>[], bell: (bell.notifications as Record<string, unknown>[]).filter((n) => n.scheduledQueryId === jobId) };
  }

  it("fails a run whose threshold reads every row with the cap's message, notifies the owner, and both read back through the routes", async () => {
    const fake = sdkConnection(() => many);
    warehouse.connection = fake.connection;
    // At the cap: more rows than the kept ones can't settle it (a lower threshold would alert, truncated-run.ts).
    const { jobId, checkId } = await due('Over the cap', {}, true, String(SAVED_SQL_MAX_ROWS));

    expect(await tick(checkId)).toBeNull();

    // Capped on the warehouse: LIMIT cap + 1, and the fetch stopped there.
    expect(fake.execute.mock.calls.map((c) => c[0].sqlText)).toEqual([`${CHECK_SQL}\nLIMIT ${SAVED_SQL_MAX_ROWS + 1}`]);
    expect(fake.streamed).toEqual([{ start: 0, end: SAVED_SQL_MAX_ROWS }]);

    const [run] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, jobId));
    expect(run).toMatchObject({ checkId, status: 'failed', error: MESSAGE, thresholdTriggered: false, resultSnapshot: null });
    expect(run.completedAt).toBeInstanceOf(Date);

    const [notif] = await db.select().from(notifications).where(and(eq(notifications.orgId, orgId), eq(notifications.scheduledQueryRunId, run.id)));
    expect(notif).toMatchObject({
      userId: ownerId,
      type: 'scheduled_run_failed',
      title: 'Run Failed: Over the cap',
      body: `Scheduled query "Over the cap" failed: ${MESSAGE}`,
      scheduledQueryId: jobId,
      isRead: false,
    });
    expect(emailNotifications).toHaveBeenCalledWith(orgId, [notif.id]);
    expect(pushed()).toEqual([[`SELECT pg_notify('user_notifications', $1)`, [`${ownerId}:${notif.id}`]]]);

    // In the org's query history as written, counting the rows fetched (one past the cap).
    const logged = await db.select().from(warehouseQueryLog).where(and(eq(warehouseQueryLog.orgId, orgId), eq(warehouseQueryLog.scheduledQueryId, jobId)));
    expect(logged).toEqual([expect.objectContaining({ purpose: 'scheduled-query', sqlText: CHECK_SQL, rowCount: SAVED_SQL_MAX_ROWS + 1, connectionId: 'warehouse', errorCode: null })]);

    const { runs, bell } = await seen(jobId);
    expect(runs).toEqual([expect.objectContaining({ id: run.id, status: 'failed', error: MESSAGE, checkLabel: 'Check 1' })]);
    expect(bell).toEqual([expect.objectContaining({ id: notif.id, title: 'Run Failed: Over the cap', body: `Scheduled query "Over the cap" failed: ${MESSAGE}` })]);
  });

  it('completes a run with no threshold on the first rows, saying so on the run, read back through the route', async () => {
    const fake = sdkConnection(() => many);
    warehouse.connection = fake.connection;
    const { jobId, checkId } = await due('No threshold over the cap', {}, false);

    const payload = await tick(checkId);

    expect(fake.streamed).toEqual([{ start: 0, end: SAVED_SQL_MAX_ROWS }]);
    expect(payload!.run).toMatchObject({ resultRowCount: SAVED_SQL_MAX_ROWS, resultTruncated: true });
    const [run] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, jobId));
    expect(run).toMatchObject({ status: 'completed', error: RESULT_TRUNCATED_NOTE, resultRowCount: SAVED_SQL_MAX_ROWS, thresholdTriggered: false });
    expect(run.resultSnapshot).toHaveLength(50);
    // Nothing failed: no notification, no email, nothing on the bell's stream.
    expect(await db.select().from(notifications).where(and(eq(notifications.orgId, orgId), eq(notifications.scheduledQueryRunId, run.id)))).toEqual([]);
    expect(emailNotifications).not.toHaveBeenCalled();
    expect(pushed()).toEqual([]);

    const { runs, bell } = await seen(jobId);
    expect(runs).toEqual([expect.objectContaining({ id: run.id, status: 'completed', error: RESULT_TRUNCATED_NOTE })]);
    expect(bell).toEqual([]);
  });

  it('posts a report over the cap on its first rows, and says so in the alert, its email and the bell', async () => {
    const fake = sdkConnection((sql) => (sql.startsWith(REPORT_SQL) ? many : one));
    warehouse.connection = fake.connection;
    const { jobId, checkId } = await due('Report over the cap', { reportSqlQuery: REPORT_SQL });

    const payload = await tick(checkId);

    expect(payload!.run).toMatchObject({ reportSql: REPORT_SQL, resultRowCount: SAVED_SQL_MAX_ROWS, resultTruncated: true, checkResultTruncated: false });
    const [run] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, jobId));
    expect(run).toMatchObject({
      status: 'completed',
      error: RESULT_TRUNCATED_NOTE,
      reportSql: REPORT_SQL,
      resultRowCount: SAVED_SQL_MAX_ROWS,
      checkResultRowCount: 1,
      checkResultSnapshot: [{ N: 1 }],
      thresholdTriggered: true,
      thresholdActualValue: '1.000000',
    });

    const body = `Alert: "Report over the cap" threshold triggered. Actual value: 1 ${RESULT_TRUNCATED_NOTE}`;
    const [notif] = await db.select().from(notifications).where(and(eq(notifications.orgId, orgId), eq(notifications.scheduledQueryRunId, run.id)));
    expect(notif).toMatchObject({ type: 'threshold_alert', title: 'Threshold Alert: Report over the cap', body });
    expect(emailNotifications).toHaveBeenCalledWith(orgId, [notif.id]);
    expect(pushed()).toEqual([[`SELECT pg_notify('user_notifications', $1)`, [`${ownerId}:${notif.id}`]]]);

    const { runs, bell } = await seen(jobId);
    expect(runs).toEqual([expect.objectContaining({ id: run.id, status: 'completed', error: RESULT_TRUNCATED_NOTE })]);
    expect(bell).toEqual([expect.objectContaining({ id: notif.id, body })]);
  });

  // `row_count gt 0` over the cap alerts on the rows it kept (100000), and the whole result had more: the
  // alert, its email and the run history say more than 100,000, not the kept count as exact.
  it('says a row_count over a result cut at the cap is more than 100,000 in the alert, its email and the run history', async () => {
    const fake = sdkConnection(() => many);
    warehouse.connection = fake.connection;
    const { jobId, checkId } = await due('Row count over the cap');

    await tick(checkId);

    const [run] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, jobId));
    expect(run).toMatchObject({ status: 'completed', error: RESULT_TRUNCATED_NOTE, resultRowCount: SAVED_SQL_MAX_ROWS, thresholdTriggered: true });

    const body = `Alert: "Row count over the cap" threshold triggered. Actual value: more than 100,000 ${RESULT_TRUNCATED_NOTE}`;
    const [notif] = await db.select().from(notifications).where(and(eq(notifications.orgId, orgId), eq(notifications.scheduledQueryRunId, run.id)));
    expect(notif).toMatchObject({ type: 'threshold_alert', body });
    expect(emailNotifications).toHaveBeenCalledWith(orgId, [notif.id]);

    // The email the owner gets, made from the stored notification.
    await db.update(profiles).set({ emailNotifications: true }).where(eq(profiles.id, ownerId));
    const actual = await vi.importActual<typeof import('@/lib/notifications/email')>('@/lib/notifications/email');
    sendEmail.mockClear();
    await actual.emailNotifications(orgId, [notif.id]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const template = (sendEmail.mock.calls[0] as unknown[])[2] as (b: { productName: string; logoUrl: null }) => { text: string; html: string };
    const email = template({ productName: 'query.new', logoUrl: null });
    expect(email.text).toContain('Actual value: more than 100,000');
    expect(email.text).not.toContain('Actual value: 100000');

    const { runs } = await seen(jobId);
    expect(runs).toEqual([expect.objectContaining({ id: run.id, resultRowCount: SAVED_SQL_MAX_ROWS, resultTruncated: true, checkResultTruncated: false })]);
  });
});
