import { db } from '@/lib/db';
import { resolveDbConnectionConfig } from '@/lib/db/connection-config';
import {
  scheduledQueries,
  scheduledQueryChecks,
  scheduledQueryRuns,
  notifications,
  organizations,
  profiles,
  SINGLE_ORG_ID,
} from '@/lib/db/schema';
import { and, eq, gte, isNull, sql } from 'drizzle-orm';
import { orgMemberCondition, orgMembershipRowCondition } from '@/lib/orgs/membership';
import { connectWarehouse, type ChosenConnection } from '@/lib/warehouse/adapters/snowflake/resolve';
import { pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { queryDeadline } from '@/lib/warehouse/deadlines';
import { LARGE_RESULT_MAX_BYTES } from '@/lib/warehouse/result-size';
import { connectOtherEngine, runOnOtherEngine, SAVED_SQL_MAX_ROWS, SavedSqlRowLimitError, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import { queryFailure } from '@/lib/warehouse/query-failure';
import type { WarehouseClient } from '@/lib/warehouse/types';
import type { QueryLogContext } from '@/lib/warehouse/query-log';
import { checkWarehouseLimits } from '@/lib/warehouse/warehouse-limits';
import { queryErrorCode, type WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { resolveCheckConfig, type ResolvedCheckConfig } from './check-config';
import { claimCheck, ClaimRejected, countLiveChecks } from './claim-check';
import { hasSlack } from '@/lib/slack/credentials';
import { emailNotifications } from '@/lib/notifications/email';
import { REPORT_SKIPPED_PREFIX, thresholdNumber, wouldPost } from './report-mode';
import { actualValueText, thresholdNeedsWholeResult, truncationNotes } from './truncated-run';
import pg from 'pg';

// No row for an owner whose account was deleted since the schedule was read: drizzle/0096 skips it.
/**
 * Pushes a new notification to the bell's stream and emails it to an owner who
 * asked for email. Neither waits on the other: a failed push doesn't drop the
 * email, and the email (which never throws) doesn't hold up the run, its Slack
 * post or its lock.
 */
async function announceNotification(orgId: string, userId: string, notif: { id: string } | undefined): Promise<void> {
  if (!notif) return;
  void emailNotifications(orgId, [notif.id]);
  await pgNotifyUser(userId, notif.id);
}

async function pgNotifyUser(userId: string, notifId: string): Promise<void> {
  const client = new pg.Client(resolveDbConnectionConfig());
  try {
    await client.connect();
    await client.query(`SELECT pg_notify('user_notifications', $1)`, [
      `${userId}:${notifId}`,
    ]);
  } finally {
    await client.end().catch(() => {});
  }
}

export interface SlackPayload {
  sq: ResolvedCheckConfig;
  run: {
    id: string; resultSnapshot: Record<string, unknown>[]; resultColumns: string[]; resultRowCount: number | null;
    reportSql: string | null;
    /** The check tripped but its report query was skipped over a warehouse limit: post the check rows. */
    reportSkipped: boolean;
    /** The result (the report's, in report mode) was cut at SAVED_SQL_MAX_ROWS: RESULT_TRUNCATED_NOTE. */
    resultTruncated: boolean;
    /** In report mode, the check's result was cut there: CHECK_RESULT_TRUNCATED_NOTE. */
    checkResultTruncated: boolean;
    checkResultSnapshot: Record<string, unknown>[] | null;
    checkResultColumns: string[] | null;
    checkResultRowCount: number | null;
    checkSql: string | null;
    thresholdMetric: string | null;
    thresholdColumn: string | null;
    thresholdOperator: string | null;
    thresholdValue: string | null;
  };
  allRows: Record<string, unknown>[];
  thresholdTriggered: boolean;
  thresholdActualValue: number | null;
}

/**
 * Whether a schedule's owner can still run it in its org: an enabled, not
 * removed account that is a member of an active org. A lookup error rejects,
 * so callers fail closed.
 */
export async function canRunScheduledQuery(ownerId: string, orgId: string): Promise<boolean> {
  // Only the deployment's org reads its sign-in policy: while that
  // can't be read, its schedules wait and other orgs' still run.
  const member = orgId === SINGLE_ORG_ID
    ? await orgMemberCondition(profiles.id, organizations.id)
    : orgMembershipRowCondition(profiles.id, organizations.id);
  const [owner] = await db
    .select({ id: profiles.id })
    .from(profiles)
    .innerJoin(organizations, eq(organizations.id, orgId))
    .where(
      and(
        eq(profiles.id, ownerId),
        isNull(profiles.disabledAt),
        isNull(profiles.removedAt),
        eq(organizations.status, 'active'),
        member,
      ),
    );
  return !!owner;
}

/**
 * Records a run skipped by the org's warehouse limits, as failed with the
 * limit's message, and tells the owner at most once a day per schedule: a
 * schedule every few minutes would otherwise notify on every tick until the
 * usage falls back.
 */
async function recordLimitSkip(
  sq: { id: string; orgId: string; userId: string; name: string },
  run: { id: string; checkId: string },
  refusal: WarehouseLimitError,
  startedAt: number,
): Promise<void> {
  await db
    .update(scheduledQueryRuns)
    .set({ status: 'failed', error: `Skipped: ${refusal.message}`, durationMs: Date.now() - startedAt, completedAt: new Date() })
    .where(and(eq(scheduledQueryRuns.id, run.id), eq(scheduledQueryRuns.checkId, run.checkId)));

  const [recent] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(
      eq(notifications.orgId, sq.orgId),
      eq(notifications.userId, sq.userId),
      eq(notifications.scheduledQueryId, sq.id),
      eq(notifications.type, 'scheduled_run_skipped'),
      gte(notifications.createdAt, sql`NOW() - INTERVAL '24 hours'`),
    ))
    .limit(1);
  if (recent) return;

  const [notif] = await db
    .insert(notifications)
    .values({
      orgId: sq.orgId,
      userId: sq.userId,
      type: 'scheduled_run_skipped',
      title: `Run Skipped: ${sq.name}`,
      body: `Scheduled query "${sq.name}" was skipped: ${refusal.message} Its runs are skipped until then; this is the only notice for the next 24 hours.`,
      scheduledQueryId: sq.id,
      scheduledQueryRunId: run.id,
      isRead: false,
    })
    .returning({ id: notifications.id });
  await announceNotification(sq.orgId, sq.userId, notif);
}

/**
 * Run one check of a scheduled query. `orgId` is the job's own org (the
 * scheduler reads it from the due row, the run-now route from the request);
 * every write below acts in it.
 */
export async function executeCheck(checkId: string, orgId: string, manual = false, clickedBy: string | null = null): Promise<SlackPayload | null> {
  // 1. The check, its job, and how many checks the job has (a run of one of several is named after it).
  const [check] = await db.select().from(scheduledQueryChecks).where(and(eq(scheduledQueryChecks.id, checkId), eq(scheduledQueryChecks.orgId, orgId)));
  const [job] = check
    ? await db
        .select()
        .from(scheduledQueries)
        .where(and(eq(scheduledQueries.id, check.scheduledQueryId), eq(scheduledQueries.orgId, orgId)))
    : [];
  if (!check || !job) {
    console.error(`[scheduler] check not found: ${checkId}`);
    return null;
  }
  const counts = await countLiveChecks([job]);

  // 1b. It runs as its owner: only while they can still act in the org. Checked
  //     before the claim, so no run is recorded, queried or notified otherwise.
  //     A lookup error leaves the check due, so it's retried next tick.
  let allowed: boolean;
  try {
    allowed = await canRunScheduledQuery(job.userId, job.orgId);
  } catch (err) {
    console.error(`[scheduler] check ${checkId} skipped: owner check failed:`, err);
    return null;
  }

  if (!allowed) {
    console.warn(`[scheduler] check ${checkId} skipped: its owner can't run it in org ${job.orgId} (disabled, removed, not a member, or the org is suspended)`);
    // Move a scheduled tick on to the next one, so it isn't re-fired every minute;
    // the schedule stays active and runs again once its owner can.
    if (!manual) {
      try {
        await db.transaction((tx) => claimCheck(tx, { checkId, orgId, mode: 'refused' }));
      } catch (err) {
        if (!(err instanceof ClaimRejected)) throw err;
      }
    }
    return null;
  }

  // 2. Claim the slot: only one process runs it, and a pod that predates checks
  //    competes for check #1's on the job row. The transaction commits here,
  //    before any warehouse work. Manual runs only mark the check as run.
  let claimed: { jobId: string; position: number };
  try {
    claimed = await db.transaction((tx) => claimCheck(tx, { checkId, orgId, mode: manual ? 'manual' : 'scheduled' }));
  } catch (err) {
    if (err instanceof ClaimRejected) {
      console.log(`[scheduler] check ${checkId} not run: ${err.message}`);
      return null;
    }
    throw err;
  }

  const sq = resolveCheckConfig(job, check, counts.get(job.id) ?? 0);

  // 3. Insert a run record and immediately mark it as running
  const [run] = await db
    .insert(scheduledQueryRuns)
    .values({
      scheduledQueryId: claimed.jobId,
      checkId,
      status: 'running',
      ...(job.connectionId && { connectionId: job.connectionId }),
    })
    .returning({ id: scheduledQueryRuns.id });

  await db.execute(
    sql`UPDATE app.scheduled_query_runs SET started_at = NOW() WHERE id = ${run.id} AND check_id = ${checkId}`,
  );

  const startedAt = Date.now();
  let actualValue: number | null = null;
  let thresholdTriggered = false;
  // A connection of another engine: its adapter's client, for the check and the report.
  let other: OtherEngineClient | null = null;

  try {
    // 4. The org's warehouse limits, checked once for the whole run. A threshold
    //    alert still runs its check query when over one, since a lost alert is
    //    worse than one more query, but skips its report query. Any other
    //    schedule is skipped. The queries below don't check again (skipLimitCheck).
    const refusal = await checkWarehouseLimits(sq.orgId);
    if (refusal && !sq.thresholdEnabled) {
      console.warn(`[scheduler] check ${checkId} skipped: ${refusal.refused} reached in org ${sq.orgId}`);
      await recordLimitSkip(sq, { id: run.id, checkId }, refusal, startedAt);
      return null;
    }

    // 5. Resolve the connection the check and report SQL run on (W.8): the one the
    //    scheduled query names, else the org's default. One that was removed or
    //    disabled fails the run with a message naming it.
    const warehouseCtx = { purpose: 'scheduled-query', orgId: sq.orgId, requesterId: null, ownerId: sq.userId } as const;
    let connectionId = sq.connectionId || undefined;
    let chosen: ChosenConnection = {};
    const connect = () => connectWarehouse(warehouseCtx, connectionId, chosen);
    const open = async (): Promise<{ client: ReturnType<typeof pooledSnowflakeClient>; failed: false } | { client: null; failed: true; error: unknown }> => {
      try {
        return { client: pooledSnowflakeClient(await connect()), failed: false };
      } catch (error) {
        return { client: null, failed: true, error };
      }
    };
    let opened = await open();
    if (!connectionId) {
      // A save that moved the default after the schedule was read pinned it to the outgoing one in the same
      // transaction (pinUnsetSavedSql), so the default just resolved may be the new one: read it again.
      const [now] = await db
        .select({ connectionId: scheduledQueries.connectionId })
        .from(scheduledQueries)
        .where(and(eq(scheduledQueries.id, job.id), eq(scheduledQueries.orgId, orgId)));
      if (now?.connectionId) {
        connectionId = now.connectionId;
        chosen = {};
        opened = await open();
      } else if (chosen.id) {
        // No pin: the report's lookup stays on the default the check resolved, not one a save made since.
        connectionId = chosen.id;
      }
    }
    const sfConnection = opened.client;
    if (opened.failed) {
      // Another engine has no Snowflake login (chosen.type says so): its adapter runs the SQL.
      if (!chosen.type || chosen.type === 'snowflake' || !chosen.id) throw opened.error;
      // The run's error and its notification say what the artifact, download and workflow routes answer:
      // an adapter's connect and query errors can name the host, the database and the role.
      try {
        other = await connectOtherEngine(sq.orgId, chosen.id);
      } catch (connectError) {
        console.error(`[scheduler] Could not connect to "${chosen.id}" for check ${checkId}: ${queryErrorCode(connectError)}`);
        throw new Error(`The connection "${chosen.id}" is not available`);
      }
    }
    if (!sfConnection && !other) {
      throw new Error('No Snowflake connection configured for this scheduled query');
    }

    // 6. Run the query
    // In history as the owner's; a Run now click also names who clicked.
    const queryLog = { orgId: sq.orgId, userId: sq.userId, actingUserId: clickedBy, purpose: 'scheduled-query', scheduledQueryId: sq.id, skipLimitCheck: true } as const;
    const checkConnectionId = chosen.id ?? null;
    // A schedule read with no connection records the one it ran on; coalesce: a pin written since stays.
    const ranOn = !job.connectionId && checkConnectionId ? { connectionId: sql`coalesce(${scheduledQueryRuns.connectionId}, ${checkConnectionId})` } : {};
    // At most SAVED_SQL_MAX_ROWS rows, on the connection's adapter (Snowflake's too), and whether there
    // were more. A run keeps only a 50-row snapshot and posts a CSV of at most 10,000, so past the cap it goes on
    // with the first rows and says so, unless a threshold reads every row (below): that fails with
    // SavedSqlRowLimitError rather than alert on part of a result read as all of it. Past LARGE_RESULT_MAX_BYTES
    // the run fails whatever the rows (ResultTooLargeError): the adapter stops mid-result, with no whole rows to go
    // on with. Not fewer rows for a run without a threshold: its row count and truncation notes (truncated-run.ts,
    // matched by their text on stored runs) say SAVED_SQL_MAX_ROWS.
    const runCapped = async (client: WarehouseClient, sqlText: string, log: QueryLogContext) => {
      const { columns, rows, truncated, usage } = await runOnOtherEngine({ client }, sqlText, { maxRows: SAVED_SQL_MAX_ROWS, maxBytes: LARGE_RESULT_MAX_BYTES, log, deadline: queryDeadline('scheduled-query') });
      return { columns, rows, truncated, rowCount: rows.length, executionTimeMs: usage.durationMs };
    };
    // Another engine's failure is stored as queryFailure answers it, with the adapter's rule; the code is logged, not
    // the text. Snowflake's is stored as its client words it (its errors leave out the login's secrets).
    const runOther = async (client: OtherEngineClient, sqlText: string, log: QueryLogContext) => {
      try {
        return await runCapped(client.client, sqlText, log);
      } catch (error) {
        console.error(`[scheduler] Query failed for check ${checkId} on "${client.connectionId}": ${queryErrorCode(error)}`);
        throw new Error(queryFailure(error, { isInputError: client.isInputError }).error);
      }
    };
    // Each query is cancelled on the warehouse at its deadline: the schedule's lock is held until it settles.
    const result = other
      ? await runOther(other, sq.sqlQuery, { ...queryLog, connectionId: checkConnectionId })
      : await runCapped(sfConnection!, sq.sqlQuery, { ...queryLog, connectionId: checkConnectionId });

    const durationMs = Date.now() - startedAt;
    const snapshot = result.rows.slice(0, 50);

    // 7. Evaluate threshold
    if (sq.thresholdEnabled) {
      actualValue = computeThresholdValue(sq.thresholdMetric, sq.thresholdColumn, result.rows);
      const threshold = parseFloat(sq.thresholdValue as string);
      if (result.truncated && thresholdNeedsWholeResult(sq.thresholdMetric, actualValue, threshold)) throw new SavedSqlRowLimitError();
      if (actualValue !== null) {
        thresholdTriggered = evaluateThreshold(actualValue, sq.thresholdOperator, threshold);
      }
    }

    // The rule the run was evaluated with: a late Slack post (recovery) reports
    // it, not the item's current rule, which may have been edited since.
    const rule = sq.thresholdEnabled
      ? {
          thresholdMetric: sq.thresholdMetric,
          thresholdColumn: sq.thresholdColumn,
          thresholdOperator: sq.thresholdOperator,
          thresholdValue: sq.thresholdValue,
        }
      : { thresholdMetric: null, thresholdColumn: null, thresholdOperator: null, thresholdValue: null };

    // 7b. Report mode: the tripped check runs the report query, whose rows are posted.
    //     The run stays 'running' until the final write so sendPendingSlackNotifications
    //     can't claim it before the report rows land.
    const reportSql = sq.reportSqlQuery;
    // A Slack setup that can't be read (a DB or decrypt error) never fails the
    // run, and reads as Slack being there: the report query runs, so the
    // delivery (sendRunToSlack, retried by sendPendingSlackNotifications) can
    // still post the report once Slack answers. Reading it as no Slack would
    // complete a report item's run with only its check rows, and lose the alert.
    const orgHasSlack = () =>
      hasSlack(sq.orgId).catch((err: unknown) => {
        console.error('[scheduler] could not read the Slack setup of org', sq.orgId, err);
        return true;
      });
    const wantsReport = !!reportSql && thresholdTriggered && wouldPost(sq, true, await orgHasSlack());
    // Over a warehouse limit, the alert goes out with its check rows instead.
    const reportMode = wantsReport && !refusal;
    const reportSkipped = wantsReport && !!refusal;
    // The check's value as the alert says it: a row_count over a cut result is more than the cap.
    const actualText = actualValueText(sq.thresholdMetric, actualValue, result.truncated);
    if (reportMode) {
      // Checkpoint: keep the check result, and the check and rule it ran with;
      // status stays 'running', no completedAt.
      const check = { checkSql: sq.sqlQuery, ...rule };
      await db
        .update(scheduledQueryRuns)
        .set({
          reportSql,
          ...check,
          ...ranOn,
          checkResultSnapshot: snapshot,
          checkResultColumns: result.columns,
          checkResultRowCount: result.rowCount,
          thresholdEvaluated: true,
          thresholdTriggered: true,
          thresholdActualValue: actualValue !== null ? String(actualValue) : null,
        })
        .where(and(eq(scheduledQueryRuns.id, run.id), eq(scheduledQueryRuns.checkId, checkId)));

      let report: Awaited<ReturnType<typeof runCapped>>;
      try {
        if (other) {
          // No pool to keep warm: the check's client, on the check's connection.
          report = await runOther(other, reportSql, { ...queryLog, connectionId: checkConnectionId });
        } else {
          // Looked up again rather than reused: the lookup refreshes the pooled
          // connection's lastUsed, so a long check can't leave it to the idle sweep.
          const reportClient = pooledSnowflakeClient(await connect());
          // The fallback is the check's client: its connection, not the one this lookup selected.
          const reportConnectionId = reportClient ? chosen.id ?? null : checkConnectionId;
          report = await runCapped(reportClient ?? sfConnection!, reportSql, { ...queryLog, connectionId: reportConnectionId });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[scheduler] Report query failed for check ${checkId}:`, msg);

        // Only the run UPDATE can propagate to the outer catch; a notification failure is logged and swallowed.
        await db
          .update(scheduledQueryRuns)
          .set({
            status: 'failed',
            error: `Report query failed: ${msg}`,
            durationMs: Date.now() - startedAt,
            completedAt: new Date(),
          })
          .where(and(eq(scheduledQueryRuns.id, run.id), eq(scheduledQueryRuns.checkId, checkId)));

        try {
          const [notif] = await db
            .insert(notifications)
            .values({
              orgId: sq.orgId,
              userId: sq.userId,
              type: 'scheduled_run_failed',
              title: `Report Failed: ${sq.name}`,
              body: `Scheduled query "${sq.name}": threshold triggered (actual ${actualText}) but the report query failed: ${msg}`,
              scheduledQueryId: sq.id,
              scheduledQueryRunId: run.id,
              isRead: false,
            })
            .returning({ id: notifications.id });

          await announceNotification(sq.orgId, sq.userId, notif);
        } catch (err) {
          console.error(`[scheduler] Report failure notification failed for check ${checkId}:`, err);
        }
        return null;
      }

      const reportSnapshot = report.rows.slice(0, 50);
      const cut = { resultTruncated: report.truncated, checkResultTruncated: result.truncated };
      const notes = truncationNotes(cut);
      await db
        .update(scheduledQueryRuns)
        .set({
          status: 'completed',
          resultRowCount: report.rowCount,
          resultSnapshot: reportSnapshot,
          resultColumns: report.columns,
          // Persisted so a late delivery (sendPendingSlackNotifications) says so too.
          ...(notes.length > 0 ? { error: notes.join(' ') } : {}),
          durationMs: Date.now() - startedAt,
          completedAt: new Date(),
        })
        .where(and(eq(scheduledQueryRuns.id, run.id), eq(scheduledQueryRuns.checkId, checkId)));

      const alertMsg = [
        sq.alertMessage ??
        `Alert: "${sq.name}" threshold triggered. Actual value: ${actualText}`,
        ...notes,
      ].join(' ');

      try {
        const [notif] = await db
          .insert(notifications)
          .values({
            orgId: sq.orgId,
            userId: sq.userId,
            type: 'threshold_alert',
            title: `Threshold Alert: ${sq.name}`,
            body: alertMsg,
            scheduledQueryId: sq.id,
            scheduledQueryRunId: run.id,
            isRead: false,
          })
          .returning({ id: notifications.id });

        await announceNotification(sq.orgId, sq.userId, notif);
      } catch (err) {
        console.error(`[scheduler] Threshold alert notification failed for check ${checkId}:`, err);
      }

      return {
        sq,
        run: {
          id: run.id,
          resultSnapshot: reportSnapshot as Record<string, unknown>[],
          resultColumns: report.columns,
          resultRowCount: report.rowCount,
          reportSql,
          reportSkipped: false,
          ...cut,
          ...check,
          checkResultSnapshot: snapshot as Record<string, unknown>[],
          checkResultColumns: result.columns,
          checkResultRowCount: result.rowCount,
        },
        allRows: report.rows,
        thresholdTriggered: true,
        thresholdActualValue: actualValue,
      };
    }

    // 8. Update run to completed
    const cut = { resultTruncated: result.truncated, checkResultTruncated: false };
    const notes = truncationNotes(cut);
    // A skipped report's note first (isReportSkipped), then the truncation's.
    const runNotes = [...(reportSkipped ? [`${REPORT_SKIPPED_PREFIX}${refusal!.message}`] : []), ...notes];
    await db
      .update(scheduledQueryRuns)
      .set({
        status: 'completed',
        resultRowCount: result.rowCount,
        resultSnapshot: snapshot,
        resultColumns: result.columns,
        ...rule,
        ...ranOn,
        thresholdEvaluated: true,
        thresholdTriggered,
        thresholdActualValue: actualValue !== null ? String(actualValue) : null,
        // Persisted so a late delivery (sendPendingSlackNotifications) posts the check rows, and says so, too.
        ...(runNotes.length > 0 ? { error: runNotes.join(' ') } : {}),
        durationMs,
        completedAt: new Date(),
      })
      .where(and(eq(scheduledQueryRuns.id, run.id), eq(scheduledQueryRuns.checkId, checkId)));

    // 9. Fire threshold alert notification if triggered
    if (thresholdTriggered) {
      const alertMsg =
        (sq.alertMessage ??
        `Alert: "${sq.name}" threshold triggered. Actual value: ${actualText}`) +
        (reportSkipped ? ` The report query was skipped: ${refusal!.message}` : '') +
        notes.map((note) => ` ${note}`).join('');

      const [notif] = await db
        .insert(notifications)
        .values({
          orgId: sq.orgId,
          userId: sq.userId,
          type: 'threshold_alert',
          title: `Threshold Alert: ${sq.name}`,
          body: alertMsg,
          scheduledQueryId: sq.id,
          scheduledQueryRunId: run.id,
          isRead: false,
        })
        .returning({ id: notifications.id });

      await announceNotification(sq.orgId, sq.userId, notif);
    }

    return {
      sq,
      run: {
        id: run.id,
        resultSnapshot: snapshot as Record<string, unknown>[],
        resultColumns: result.columns,
        resultRowCount: result.rowCount,
        reportSql: null,
        reportSkipped,
        ...cut,
        checkResultSnapshot: null,
        checkResultColumns: null,
        checkResultRowCount: null,
        checkSql: null,
        ...rule,
      },
      allRows: result.rows,
      thresholdTriggered,
      thresholdActualValue: actualValue,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const errorMsg = err instanceof Error ? err.message : String(err);

    console.error(`[scheduler] Run failed for check ${checkId}:`, errorMsg);

    await db
      .update(scheduledQueryRuns)
      .set({
        status: 'failed',
        error: errorMsg,
        durationMs,
        completedAt: new Date(),
      })
      .where(and(eq(scheduledQueryRuns.id, run.id), eq(scheduledQueryRuns.checkId, checkId)));

    // Failure notification
    const [notif] = await db
      .insert(notifications)
      .values({
        orgId: sq.orgId,
        userId: sq.userId,
        type: 'scheduled_run_failed',
        title: `Run Failed: ${sq.name}`,
        body: `Scheduled query "${sq.name}" failed: ${errorMsg}`,
        scheduledQueryId: sq.id,
        scheduledQueryRunId: run.id,
        isRead: false,
      })
      .returning({ id: notifications.id });

    await announceNotification(sq.orgId, sq.userId, notif);
    return null;
  } finally {
    await other?.client.close().catch(() => {});
  }
}

export function computeThresholdValue(
  metric: string,
  column: string | null,
  rows: Record<string, unknown>[],
): number | null {
  if (metric === 'row_count') {
    return rows.length;
  }

  if (!column) return null;

  const values = rows
    .map((r) => thresholdNumber(r[column]))
    .filter((v) => !isNaN(v));

  if (values.length === 0) return null;

  switch (metric) {
    case 'first_value':
      return values[0];
    case 'sum':
      return values.reduce((a, b) => a + b, 0);
    case 'avg':
      return values.reduce((a, b) => a + b, 0) / values.length;
    default:
      return null;
  }
}

export function evaluateThreshold(actual: number, operator: string, threshold: number): boolean {
  switch (operator) {
    case 'gt':  return actual > threshold;
    case 'lt':  return actual < threshold;
    case 'gte': return actual >= threshold;
    case 'lte': return actual <= threshold;
    case 'eq':  return actual === threshold;
    case 'neq': return actual !== threshold;
    default:    return false;
  }
}
