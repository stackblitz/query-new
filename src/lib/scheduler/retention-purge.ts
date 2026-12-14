import { inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { auditEvents, evalCaseResults, evalRuns, orgConfigVersions, organizations, runs, runStarts, sessions, slackEventClaims, warehouseQueryDailyUsage, warehouseQueryLog } from '@/lib/db/schema';
import { recordAuditEvent } from '@/lib/audit';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { OrgConfigError } from '@/lib/org-config/loader';
import { RETENTION_DAYS, type RetentionSection } from '@/lib/org-config/schema';
import { EVALS_PIN_ACTION } from '@/lib/org-config/store';
import { RAN } from '@/lib/warehouse/warehouse-limits';

// Retention: the hourly scheduler pass (maybeRunRetentionPurge, under
// an advisory lock so one replica purges) deletes each org's query history and
// audit events older than its org.yaml `retention` setting.
//
// Deletes go in batches of PURGE_BATCH_SIZE, oldest first, each picked by the
// (org_id, created_at, id) index and deleted by ctid (a Tid Scan: by id, the
// planner hash-joins against a scan of the whole table until it is large), so
// no statement holds many row locks or runs long; a short batch means the org
// is done. The ctids are read and used in one statement, so they can't go
// stale in between. At
// most PURGE_MAX_BATCHES per table and org per pass: a large backlog (the
// first purge after deploy) drains over a few hours instead of one long pass.
//
// The monthly warehouse budget counts every query of the month, purged or not:
// each query history batch adds what it deletes to the org's daily
// totals (warehouse_query_daily_usage, per day and connection)
// in the same statement, so a row is in
// exactly one of the two whatever fails, and a re-run or a concurrent run adds
// only the rows its own DELETE removed. The totals are kept for this month and
// the last, then deleted too. Rows purged before the totals existed (or by a
// replica still on an older build) aren't in them and can't be recovered.
//
// It also deletes each org's run_starts older than a day, whatever its
// retention setting: they exist only for the hourly run count. So
// are its slack_event_claims, which only need to outlast Slack's retries and
// the webhook's five-minute replay window.
//
// In-app eval runs (eval_runs) are kept as long as query history:
// their results hold the SQL and answers of their runs. A run's case results
// go with it (ON DELETE CASCADE), and, just before, its cases' sessions,
// whose messages, runs and run events cascade; their claude_calls
// stay, unlinked, as when a session is deleted. See
// deleteExpiredEvalSessions for which sessions count as eval sessions.
//
// One audit event outlives the cutoff: the eval KPI pin recorded for the org's
// latest config version (EVALS_PIN_ACTION), which the pack sync reads
// to keep the pin. Purged as usual once a later version replaces it.

const DAY_MS = 24 * 60 * 60 * 1000;
export const PURGE_BATCH_SIZE = 5_000;
export const PURGE_MAX_BATCHES = 200;

/** Who the purge's audit events name as the actor. */
export const RETENTION_PURGE_ACTOR = 'system:retention-purge';

/** The defaults, for an org with no retention section saved (the deployment org included). */
const DEFAULT_RETENTION: RetentionSection = {
  queryHistoryDays: RETENTION_DAYS.queryHistory.default,
  auditLogDays: RETENTION_DAYS.auditLog.default,
};

/**
 * `orgId`'s retention setting: the defaults when none is saved, null when the
 * stored section is invalid. Not the defaults then: an org that saved a longer
 * retention would lose the rows between the two.
 */
export async function getRetention(orgId: string, onInvalid?: (err: OrgConfigError) => void): Promise<RetentionSection | null> {
  const { getOrgSection } = await import('@/lib/org-config/current');
  try {
    return (await getOrgSection(orgId, 'retention')) ?? DEFAULT_RETENTION;
  } catch (err) {
    if (err instanceof OrgConfigError) {
      onInvalid?.(err);
      return null;
    }
    throw err;
  }
}

/**
 * Rows created before this are past `days` of retention. Never later than
 * `minDays` ago, whatever the setting says: a bad read can't purge fresh rows.
 */
export function retentionCutoff(days: number, minDays: number, now: Date): Date {
  return new Date(now.getTime() - Math.max(days, minDays) * DAY_MS);
}

/** Eval sessions per DELETE: each also deletes its messages, runs and run events. */
export const EVAL_SESSION_PURGE_BATCH_SIZE = 100;

type PurgedTable = typeof warehouseQueryLog | typeof auditEvents | typeof evalRuns;

/**
 * Deletes up to `limit` of `orgId`'s oldest rows created before `cutoff`;
 * returns how many. Query history rows go to the daily totals as they go.
 */
export async function deleteExpiredBatch(table: PurgedTable, orgId: string, cutoff: Date, limit: number): Promise<number> {
  const del = expiredBatchDelete(table, orgId, cutoff, limit);
  if (table !== warehouseQueryLog) return (await db.execute(del)).rowCount ?? 0;
  // RETURNING has only the rows this DELETE removed: one a concurrent purge got first isn't returned twice.
  const result = await db.execute(sql`
    WITH deleted AS (${del} RETURNING created_at, duration_ms, error_code, connection_id, bytes_processed),
    rolled_up AS (
      INSERT INTO ${warehouseQueryDailyUsage} AS u (org_id, day, connection_id, query_count, duration_ms, bytes_processed)
      -- '' for no connection: the totals' connection_id is in their primary key, so not null.
      -- sum() of bytes is null when no row reported any: not reported, not zero.
      SELECT ${orgId}::uuid, (created_at AT TIME ZONE 'UTC')::date, coalesce(connection_id, ''), count(*), sum(duration_ms), sum(bytes_processed)
      FROM deleted WHERE ${RAN}
      GROUP BY 2, 3
      -- Key order: concurrent purges lock the same totals in the same order, so they can't deadlock.
      ORDER BY 2, 3
      ON CONFLICT (org_id, day, connection_id) DO UPDATE
        SET query_count = u.query_count + excluded.query_count, duration_ms = u.duration_ms + excluded.duration_ms,
          -- Null only while neither side has bytes.
          bytes_processed = coalesce(u.bytes_processed + excluded.bytes_processed, u.bytes_processed, excluded.bytes_processed)
    )
    SELECT count(*)::int AS deleted FROM deleted`);
  return Number((result.rows[0] as { deleted?: unknown } | undefined)?.deleted ?? 0);
}

/** deleteExpiredBatch's DELETE, for its EXPLAIN test. */
export function expiredBatchDelete(table: PurgedTable, orgId: string, cutoff: Date, limit: number) {
  // Not a NOT IN: never null, so a row is kept only when it is that pin.
  const kept =
    table === auditEvents
      ? sql` AND (${auditEvents.action} <> ${EVALS_PIN_ACTION} OR ${auditEvents.metadata}->>'version' IS DISTINCT FROM (
          SELECT max(${orgConfigVersions.version})::text FROM ${orgConfigVersions} WHERE ${orgConfigVersions.orgId} = ${orgId}))`
      : sql``;
  return sql`
    DELETE FROM ${table} WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM ${table}
      WHERE ${table.orgId} = ${orgId} AND ${table.createdAt} < ${cutoff.toISOString()}::timestamptz${kept}
      ORDER BY ${table.createdAt}
      LIMIT ${limit}
    ))`;
}

/**
 * Deletes up to `limit` of `orgId`'s eval sessions due with their eval run;
 * returns how many. Due: a case session of an eval run created before
 * `cutoff`, or a session with an eval run created before it (a case cancelled
 * before its result was linked, runCase), and none linked to a newer eval run
 * (a harness run records its results after its sessions). An eval session is
 * one whose runs are all surface 'eval': one the admin went on chatting in is
 * theirs now, and stays.
 */
export async function deleteExpiredEvalSessions(orgId: string, cutoff: Date, limit: number): Promise<number> {
  return (await db.execute(expiredEvalSessionsDelete(orgId, cutoff, limit))).rowCount ?? 0;
}

/** deleteExpiredEvalSessions' statement, for its EXPLAIN test. */
export function expiredEvalSessionsDelete(orgId: string, cutoff: Date, limit: number) {
  const before = sql`${cutoff.toISOString()}::timestamptz`;
  return sql`
    DELETE FROM ${sessions} WHERE ctid = ANY(ARRAY(
      SELECT s.ctid FROM ${sessions} s
      WHERE s.org_id = ${orgId} AND s.id IN (
        SELECT c.session_id FROM ${evalCaseResults} c JOIN ${evalRuns} e ON e.id = c.eval_run_id
        WHERE e.org_id = ${orgId} AND e.created_at < ${before} AND c.session_id IS NOT NULL
        UNION
        SELECT session_id FROM ${runs} WHERE org_id = ${orgId} AND surface = 'eval' AND created_at < ${before}
      )
      AND NOT EXISTS (SELECT 1 FROM ${runs} r WHERE r.session_id = s.id AND r.surface <> 'eval')
      AND NOT EXISTS (
        SELECT 1 FROM ${evalCaseResults} c JOIN ${evalRuns} e ON e.id = c.eval_run_id
        WHERE c.session_id = s.id AND e.created_at >= ${before}
      )
      LIMIT ${limit}
    ))`;
}

/**
 * Every eval session of `orgId` due before `cutoff`, batch by batch, at most
 * PURGE_MAX_BATCHES; `done` is false when it stopped with some left: the eval
 * runs then wait for the next pass, as their results are what finds them.
 */
export async function purgeEvalSessions(orgId: string, cutoff: Date, onDeleted: (n: number) => void): Promise<{ done: boolean }> {
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
    const n = await deleteExpiredEvalSessions(orgId, cutoff, EVAL_SESSION_PURGE_BATCH_SIZE);
    onDeleted(n);
    if (n < EVAL_SESSION_PURGE_BATCH_SIZE) return { done: true };
  }
  return { done: false };
}

/** Deletes `orgId`'s daily totals from before the month before `now`'s (UTC): the budget reads only the current month. */
export async function deleteOldDailyUsage(orgId: string, now: Date): Promise<number> {
  const keepFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const result = await db.execute(sql`
    DELETE FROM ${warehouseQueryDailyUsage}
    WHERE ${warehouseQueryDailyUsage.orgId} = ${orgId} AND ${warehouseQueryDailyUsage.day} < ${keepFrom}::date`);
  return result.rowCount ?? 0;
}

/** Deletes `orgId`'s run starts from before a day before `now`: the hourly run count reads only the last hour. */
export async function deleteOldRunStarts(orgId: string, now: Date): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM ${runStarts}
    WHERE ${runStarts.orgId} = ${orgId} AND ${runStarts.startedAt} < ${new Date(now.getTime() - DAY_MS).toISOString()}::timestamptz`);
  return result.rowCount ?? 0;
}

/** Deletes `orgId`'s Slack event claims from before a day before `now`: a repeat of an event comes within minutes. */
export async function deleteOldSlackEventClaims(orgId: string, now: Date): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM ${slackEventClaims}
    WHERE ${slackEventClaims.orgId} = ${orgId} AND ${slackEventClaims.claimedAt} < ${new Date(now.getTime() - DAY_MS).toISOString()}::timestamptz`);
  return result.rowCount ?? 0;
}

/**
 * Deletes `orgId`'s rows created before `cutoff`, batch by batch, until a batch
 * comes back short. `onDeleted` hears each committed batch's count as it lands,
 * so a later batch failing doesn't lose the earlier ones'.
 */
export async function purgeTable(table: PurgedTable, orgId: string, cutoff: Date, onDeleted: (n: number) => void = () => {}): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
    const n = await deleteExpiredBatch(table, orgId, cutoff, PURGE_BATCH_SIZE);
    deleted += n;
    onDeleted(n);
    if (n < PURGE_BATCH_SIZE) break;
  }
  return deleted;
}

export interface OrgPurgeResult {
  orgId: string;
  queryHistoryDeleted: number;
  auditLogDeleted: number;
  evalRunsDeleted: number;
  evalSessionsDeleted: number;
  /** Set when the org was left alone: its stored retention section is invalid. */
  skipped?: true;
}

/**
 * One org's purge. An org whose stored retention section doesn't parse is
 * skipped with a warning, not purged at the defaults.
 *
 * Records a `retention.purge` audit event with the counts when it deleted
 * anything: an hourly event per org saying "0 deleted" would bury the admin
 * actions the log is for. Recorded in a `finally`, so when a batch fails the
 * batches already committed are still on record, with `failedTable`. The
 * event is newer than any audit cutoff (at least 90 days back), so the purge
 * never deletes its own record.
 *
 * Best effort, unlike the exports' audit event: the rows are gone by the time
 * it is written, so failing on it undoes nothing; it would only stop the
 * remaining deletes and keep data past the org's retention. A failed write is
 * logged as an error with the counts instead.
 */
export async function purgeOrg(orgId: string, now: Date): Promise<OrgPurgeResult> {
  // Before the retention read: an org with an invalid retention section still has its starts and Slack event claims pruned.
  // Best effort: housekeeping must not stop the retention deletes below; the next pass retries it.
  await deleteOldRunStarts(orgId, now).catch((err) => console.error(`[retention] org ${orgId}: could not prune run_starts:`, err));
  await deleteOldSlackEventClaims(orgId, now).catch((err) => console.error(`[retention] org ${orgId}: could not prune slack_event_claims:`, err));
  const retention = await getRetention(orgId, (err) =>
    console.warn(`[retention] org ${orgId}: skipped, its stored retention section is invalid (${err.message})`),
  );
  if (!retention) return { orgId, queryHistoryDeleted: 0, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0, skipped: true };

  const queryHistoryCutoff = retentionCutoff(retention.queryHistoryDays, RETENTION_DAYS.queryHistory.min, now);
  const auditLogCutoff = retentionCutoff(retention.auditLogDays, RETENTION_DAYS.auditLog.min, now);
  const counts = { queryHistoryDeleted: 0, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0 };
  let failedTable: string | null = 'warehouse_query_log';
  try {
    await purgeTable(warehouseQueryLog, orgId, queryHistoryCutoff, (n) => (counts.queryHistoryDeleted += n));
    failedTable = 'warehouse_query_daily_usage';
    await deleteOldDailyUsage(orgId, now);
    failedTable = 'audit_events';
    await purgeTable(auditEvents, orgId, auditLogCutoff, (n) => (counts.auditLogDeleted += n));
    // Before their eval runs: deleting a run unlinks its results' sessions.
    failedTable = 'sessions';
    const sessionsDone = await purgeEvalSessions(orgId, queryHistoryCutoff, (n) => (counts.evalSessionsDeleted += n));
    failedTable = 'eval_runs';
    if (sessionsDone.done) await purgeTable(evalRuns, orgId, queryHistoryCutoff, (n) => (counts.evalRunsDeleted += n));
    failedTable = null;
  } finally {
    if (counts.queryHistoryDeleted + counts.auditLogDeleted + counts.evalRunsDeleted + counts.evalSessionsDeleted > 0) {
      await recordPurge(orgId, counts, failedTable, {
        queryHistoryDays: retention.queryHistoryDays,
        auditLogDays: retention.auditLogDays,
        queryHistoryCutoff: queryHistoryCutoff.toISOString(),
        auditLogCutoff: auditLogCutoff.toISOString(),
      });
    }
  }
  return { orgId, ...counts };
}

async function recordPurge(
  orgId: string,
  counts: { queryHistoryDeleted: number; auditLogDeleted: number; evalRunsDeleted: number; evalSessionsDeleted: number },
  failedTable: string | null,
  settings: Record<string, unknown>,
): Promise<void> {
  const summary = `deleted ${counts.queryHistoryDeleted} query history row(s), ${counts.auditLogDeleted} audit event(s), ${counts.evalRunsDeleted} eval run(s), ${counts.evalSessionsDeleted} eval session(s)`;
  console.log(`[retention] org ${orgId}: ${summary}${failedTable ? ` before failing on ${failedTable}` : ''}`);
  try {
    await recordAuditEvent({
      orgId,
      actorEmail: RETENTION_PURGE_ACTOR,
      action: 'retention.purge',
      metadata: { ...counts, ...settings, ...(failedTable ? { error: true, failedTable } : {}) },
    });
  } catch (err) {
    // Only the Postgres code: drizzle's message quotes the INSERT's params.
    const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
    const code = typeof cause?.code === 'string' ? cause.code : err instanceof Error ? err.name : 'unknown';
    console.error(`[retention] org ${orgId}: ${summary} but could not record the retention.purge audit event (${code}); this log line is the only record`);
  }
}

/**
 * Every org's purge. One org failing doesn't hold up the others; the pass
 * still rejects afterwards, so the scheduler retries it. Run it under the
 * scheduler's advisory lock (maybeRunRetentionPurge).
 *
 * Under DB_RLS=enforce the org list is read across orgs and each org's purge
 * runs in that org alone (runWithOrg), its deletes and audit event included:
 * a slip in the purge's own org filter can't reach another org's rows.
 * `only`, for tests sharing the database: just these orgs.
 */
export async function runRetentionPurge(now: Date = new Date(), only?: string[]): Promise<OrgPurgeResult[]> {
  // org-scope: the hourly pass visits every org; each purge is scoped to its own org_id.
  // Suspended and deleted orgs included: retention is a promise to
  // keep their data no longer, suspension doesn't pause it, and a purge spends
  // no LLM tokens or warehouse time.
  const orgs = await runCrossOrg('retention purge: lists every org', () => {
    const all = db.select({ id: organizations.id }).from(organizations);
    return only === undefined ? all : all.where(inArray(organizations.id, only));
  });
  const results: OrgPurgeResult[] = [];
  let failure: unknown;
  for (const { id } of orgs) {
    try {
      results.push(await runWithOrg(id, () => purgeOrg(id, now)));
    } catch (err) {
      console.error(`[retention] purge failed for org ${id}:`, err);
      failure ??= err;
    }
  }
  if (failure !== undefined) throw failure;
  return results;
}
