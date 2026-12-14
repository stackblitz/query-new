import { and, asc, count, eq, inArray, isNull, lte, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { scheduledQueries, scheduledQueryChecks } from '@/lib/db/schema';
import { MIRROR_FIELDS, mirrorDiff, type CheckRow, type JobRow } from '@/lib/scheduler/check-config';
import type { CheckWrites } from '@/lib/scheduler/checks-input';
import { computeNextRun } from '@/lib/scheduler/cron-utils';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ClaimMode = 'scheduled' | 'manual' | 'refused';

/**
 * Copy onto check #1 what changed on its job row since they last matched: a
 * claim by a pod that predates checks advances only the job. Pass rows read
 * from the DB; values built from a body compare unequal (`'5'` vs `'5.000000'`).
 */
export async function reconcileJob(tx: Tx, job: JobRow, check: CheckRow): Promise<CheckRow> {
  const diff = mirrorDiff(job, check);
  if (!diff) return check;
  const [updated] = await tx
    .update(scheduledQueryChecks)
    .set({ ...diff, updatedAt: new Date() })
    .where(and(eq(scheduledQueryChecks.id, check.id), eq(scheduledQueryChecks.scheduledQueryId, job.id), eq(scheduledQueryChecks.orgId, job.orgId)))
    .returning();
  return updated ?? check;
}

/**
 * A PATCH's check writes, ordered so a job never has two live checks at
 * position 0 (uq_scheduled_query_checks_first): deletes, then moves off 0, then
 * the move onto 0, then inserts.
 */
export async function applyCheckWrites(tx: Tx, job: Pick<JobRow, 'id' | 'orgId'>, writes: CheckWrites, now: Date): Promise<void> {
  const ofJob = (checkId: string) => and(eq(scheduledQueryChecks.id, checkId), eq(scheduledQueryChecks.scheduledQueryId, job.id));
  for (const checkId of writes.softDeletes) {
    await tx
      .update(scheduledQueryChecks)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(ofJob(checkId), eq(scheduledQueryChecks.orgId, job.orgId)));
  }
  const updates = [...writes.updates].sort((a, b) => Number(a.values.position === 0) - Number(b.values.position === 0));
  for (const u of updates) {
    await tx
      .update(scheduledQueryChecks)
      .set({ ...u.values, updatedAt: now })
      .where(and(ofJob(u.id), eq(scheduledQueryChecks.orgId, job.orgId)));
  }
  if (writes.inserts.length) {
    await tx.insert(scheduledQueryChecks).values(writes.inserts.map(({ id: _id, ...check }) => ({ ...check, scheduledQueryId: job.id, orgId: job.orgId })));
  }
}

/**
 * The UPDATEs that claim a check's slot, each RETURNING its row: check #1's
 * (position 0) claims the job row first, on the same `next_run_at` guard a pod
 * that predates checks claims it with, so the two compete for one row. Manual
 * runs only mark the run; refused ones only move the slot on.
 */
export function buildClaimStatements(args: { checkId: string; jobId: string; orgId: string; position: number; nextRunAt: Date; mode: ClaimMode }): SQL[] {
  const { checkId, jobId, orgId, position, nextRunAt, mode } = args;
  const scheduled = mode !== 'manual';
  const checkSet =
    mode === 'scheduled' ? sql`next_run_at = ${nextRunAt}, last_run_at = NOW(), updated_at = NOW()`
    : mode === 'manual' ? sql`last_run_at = NOW(), updated_at = NOW()`
    : sql`next_run_at = ${nextRunAt}, updated_at = NOW()`;
  const stmts: SQL[] = [];
  if (position === 0) {
    stmts.push(sql`UPDATE app.scheduled_queries SET ${checkSet}
      WHERE id = ${jobId} AND org_id = ${orgId}${scheduled ? sql` AND is_active AND next_run_at <= NOW()` : sql` AND (last_run_at IS NULL OR last_run_at <= NOW() - INTERVAL '1 minute')`}
      RETURNING id`);
  }
  stmts.push(sql`UPDATE app.scheduled_query_checks c SET ${checkSet}
    FROM app.scheduled_queries q
    WHERE c.id = ${checkId} AND c.org_id = ${orgId} AND q.id = c.scheduled_query_id AND q.org_id = ${orgId}${scheduled ? sql` AND q.is_active` : sql``}
      AND c.deleted_at IS NULL${scheduled ? sql` AND c.next_run_at <= NOW()` : sql` AND (c.last_run_at IS NULL OR c.last_run_at <= NOW() - INTERVAL '1 minute')`}
    RETURNING c.id`);
  return stmts;
}

/** The check's slot was taken, the check or its job is gone, paused or in another org. */
export class ClaimRejected extends Error {
  constructor(checkId: string, reason: string) {
    super(`check ${checkId} not claimed: ${reason}`);
    this.name = 'ClaimRejected';
  }
}

type ExecTx = { execute(q: SQL): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

/**
 * Claim a check's slot inside `tx`: lock its job, re-read the check's position
 * and schedule under that lock (a reorder may have promoted it), then run its
 * claim statements. Throws ClaimRejected, so the caller's transaction rolls back.
 */
export async function claimCheck(tx: ExecTx, args: { checkId: string; orgId: string; mode: ClaimMode }): Promise<{ jobId: string; position: number }> {
  const { checkId, orgId, mode } = args;
  const [found] = (await tx.execute(sql`SELECT c.scheduled_query_id FROM app.scheduled_query_checks c WHERE c.id = ${checkId} AND c.org_id = ${orgId}`)).rows;
  if (!found) throw new ClaimRejected(checkId, 'no such check in this org');
  const jobId = found.scheduled_query_id as string;

  const [job] = (await tx.execute(sql`SELECT id FROM app.scheduled_queries WHERE id = ${jobId} AND org_id = ${orgId} FOR NO KEY UPDATE`)).rows;
  if (!job) throw new ClaimRejected(checkId, 'its job is not in this org');

  const [check] = (await tx.execute(sql`SELECT position, cron_expression, timezone FROM app.scheduled_query_checks WHERE id = ${checkId} AND org_id = ${orgId}`)).rows;
  if (!check) throw new ClaimRejected(checkId, 'no such check');
  const position = check.position as number;

  const stmts = buildClaimStatements({
    checkId,
    jobId,
    orgId,
    position,
    nextRunAt: computeNextRun(check.cron_expression as string, (check.timezone as string) ?? 'UTC'),
    mode,
  });
  for (const stmt of stmts) {
    if ((await tx.execute(stmt)).rows.length === 0) throw new ClaimRejected(checkId, 'slot already claimed, or not runnable');
  }
  return { jobId, position };
}

/** Due checks interleaved by org, oldest within each org. Cross-org: await in runCrossOrg. */
export function dueChecksQuery() {
  // org-scope: the scheduler finds due checks in every org; each runs in its job's org.
  return db
    .select({ checkId: scheduledQueryChecks.id, orgId: scheduledQueries.orgId, ownerId: scheduledQueries.userId })
    .from(scheduledQueryChecks)
    .innerJoin(scheduledQueries, eq(scheduledQueries.id, scheduledQueryChecks.scheduledQueryId))
    .where(
      and(
        eq(scheduledQueries.isActive, true),
        isNull(scheduledQueryChecks.deletedAt),
        lte(scheduledQueryChecks.nextRunAt, new Date()),
      ),
    )
    .orderBy(
      sql`row_number() over (partition by ${scheduledQueries.orgId} order by ${scheduledQueryChecks.nextRunAt}, ${scheduledQueryChecks.id})`,
      asc(scheduledQueryChecks.nextRunAt),
      asc(scheduledQueryChecks.id),
    );
}

/** Each job's count of checks not deleted; a job with none is absent. Jobs may span orgs. */
export async function countLiveChecks(jobs: Pick<JobRow, 'id' | 'orgId'>[]): Promise<Map<string, number>> {
  if (!jobs.length) return new Map();
  const rows = await db
    .select({ jobId: scheduledQueryChecks.scheduledQueryId, n: count() })
    .from(scheduledQueryChecks)
    .where(
      and(
        inArray(scheduledQueryChecks.scheduledQueryId, [...new Set(jobs.map((j) => j.id))]),
        inArray(scheduledQueryChecks.orgId, [...new Set(jobs.map((j) => j.orgId))]),
        isNull(scheduledQueryChecks.deletedAt),
      ),
    )
    .groupBy(scheduledQueryChecks.scheduledQueryId);
  return new Map(rows.map((r) => [r.jobId, r.n]));
}

/** The check a run ran, deleted or not; null for a run without one (before checks, or by an older build). */
export async function loadCheckForRun(job: Pick<JobRow, 'id' | 'orgId'>, checkId: string | null): Promise<CheckRow | null> {
  if (!checkId) return null;
  const [check] = await db
    .select()
    .from(scheduledQueryChecks)
    .where(and(eq(scheduledQueryChecks.id, checkId), eq(scheduledQueryChecks.scheduledQueryId, job.id), eq(scheduledQueryChecks.orgId, job.orgId)));
  return check ?? null;
}

const ms = (col: AnyColumn) => sql`date_trunc('milliseconds', ${col})`;

/**
 * Bring check #1 back in line with its job row where a pod that predates
 * checks wrote only the job: create the missing check #1, and copy job edits
 * and claims onto it.
 */
// ponytail: exists for old code still writing the job row; delete with the job-level column cleanup
export async function reconcileChecks(): Promise<void> {
  // org-scope: copies every org's job onto its own check #1, in the job's org; drizzle/0114's statement.
  await runCrossOrg('reconcile checks: create check #1 for jobs of every org', () => db.execute(sql`
    INSERT INTO app.scheduled_query_checks
      (scheduled_query_id, org_id, label, position, sql_query, threshold_enabled, threshold_metric, threshold_column,
       threshold_operator, threshold_value, alert_message, cron_expression, schedule_label, timezone,
       last_run_at, next_run_at)
    SELECT q.id, q.org_id, 'Check 1', 0, q.sql_query, q.threshold_enabled, q.threshold_metric, q.threshold_column,
           q.threshold_operator, q.threshold_value, q.alert_message, q.cron_expression, q.schedule_label, q.timezone,
           q.last_run_at, q.next_run_at
    FROM app.scheduled_queries q
    WHERE NOT EXISTS (SELECT 1 FROM app.scheduled_query_checks c WHERE c.scheduled_query_id = q.id)`));

  const differs = MIRROR_FIELDS.map((f) =>
    f === 'nextRunAt' || f === 'lastRunAt'
      ? sql`${ms(scheduledQueries[f])} IS DISTINCT FROM ${ms(scheduledQueryChecks[f])}`
      : sql`${scheduledQueries[f]} IS DISTINCT FROM ${scheduledQueryChecks[f]}`,
  );
  // org-scope: finds jobs of every org that differ from their check #1; each is reconciled in its own org.
  const candidates = await runCrossOrg('reconcile checks: jobs of every org out of line with check #1', () => db
    .select({ jobId: scheduledQueries.id, orgId: scheduledQueries.orgId })
    .from(scheduledQueries)
    .innerJoin(
      scheduledQueryChecks,
      and(eq(scheduledQueryChecks.scheduledQueryId, scheduledQueries.id), eq(scheduledQueryChecks.position, 0), isNull(scheduledQueryChecks.deletedAt)),
    )
    .where(or(...differs)));

  for (const { jobId, orgId } of candidates) {
    try {
      await runWithOrg(orgId, () => db.transaction(async (tx) => {
        const [job] = await tx
          .select()
          .from(scheduledQueries)
          .where(and(eq(scheduledQueries.id, jobId), eq(scheduledQueries.orgId, orgId)))
          .for('no key update');
        if (!job) return;
        const [check] = await tx
          .select()
          .from(scheduledQueryChecks)
          .where(and(eq(scheduledQueryChecks.scheduledQueryId, jobId), eq(scheduledQueryChecks.orgId, orgId), eq(scheduledQueryChecks.position, 0), isNull(scheduledQueryChecks.deletedAt)));
        if (check) await reconcileJob(tx, job, check);
      }));
    } catch (err) {
      console.error(`[scheduler] reconcile of job ${jobId} with its check #1 failed:`, err);
    }
  }
}
