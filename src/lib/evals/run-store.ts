import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { evalCaseResults, evalRuns, profiles } from '@/lib/db/schema';
import { cursorTimestamp, decodeCursor, encodeCursor, type Page } from '@/lib/keyset';
import { orgActiveCondition } from '@/lib/orgs/status';
import type { EvalCaseGrades, EvalCaseQuery, EvalCaseStatus, EvalRunTrigger } from './run-types';

// eval_runs / eval_case_results: every read and write here is
// org-scoped, the stale-run sweep excepted. The runner (runner.ts) drives a
// run through these; the admin routes read and cancel through them.

export type EvalRunRow = typeof evalRuns.$inferSelect;
export type EvalCaseResultRow = typeof evalCaseResults.$inferSelect;
export type EvalRunTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** A run as the admin pages show it: with its starter's email (null once their account is gone). */
export type EvalRunListItem = EvalRunRow & { startedByEmail: string | null };

/** How often the process running an eval run says it is still alive. */
export const EVAL_HEARTBEAT_MS = 30_000;
/** A queued or running eval run with no heartbeat for this long lost its process (a restart, a crash). */
export const EVAL_RUN_STALE_MS = 10 * 60_000;
export const STALE_EVAL_RUN_ERROR = 'The server running this eval run went away (a restart or crash). Run it again.';
export const CANCELLED_CASE_ERROR = 'The eval run was cancelled.';

/** An org already has a queued or running eval run (eval_runs_one_active_per_org). */
export class EvalRunInProgressError extends Error {
  constructor() {
    super('An eval run is already in progress. Wait for it to finish or cancel it.');
    this.name = 'EvalRunInProgressError';
  }
}

function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: string } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

/** A new queued run with a pending result per case; throws EvalRunInProgressError when the org has one going. */
export async function insertEvalRun(input: {
  orgId: string;
  startedBy: string;
  trigger: EvalRunTrigger;
  configVersion: number;
  caseIds: string[];
  judgeModel: string | null;
}): Promise<EvalRunRow> {
  try {
    return await db.transaction(async (tx) => {
      const [run] = await tx
        .insert(evalRuns)
        .values({
          orgId: input.orgId,
          startedBy: input.startedBy,
          trigger: input.trigger,
          configVersion: input.configVersion,
          caseIds: input.caseIds,
          judgeModel: input.judgeModel,
          caseCount: input.caseIds.length,
        })
        .returning();
      await tx
        .insert(evalCaseResults)
        .values(input.caseIds.map((caseId, position) => ({ orgId: input.orgId, evalRunId: run.id, caseId, position })));
      return run;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new EvalRunInProgressError();
    throw err;
  }
}

/** `orgId`'s eval runs, newest first, `limit` per page from `cursor` (a previous page's nextCursor). */
export async function listEvalRuns(orgId: string, { limit, cursor }: { limit: number; cursor?: string | null }): Promise<Page<EvalRunListItem>> {
  const after = cursor ? decodeCursor(cursor) : null;
  const rows = await db
    .select({ run: evalRuns, cursorAt: cursorTimestamp(evalRuns.createdAt), startedByEmail: profiles.email })
    .from(evalRuns)
    .leftJoin(profiles, eq(profiles.id, evalRuns.startedBy))
    .where(
      and(
        eq(evalRuns.orgId, orgId),
        after ? sql`(${evalRuns.createdAt}, ${evalRuns.id}) < (${after.createdAt}::timestamptz, ${after.id}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(evalRuns.createdAt), desc(evalRuns.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({ ...r.run, startedByEmail: r.startedByEmail })),
    nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.cursorAt, id: last.run.id }) : null,
  };
}

/** One of `orgId`'s eval runs with its case results in run order; null when it isn't the org's. */
export async function getEvalRun(orgId: string, id: string): Promise<{ run: EvalRunListItem; results: EvalCaseResultRow[] } | null> {
  const [found] = await db
    .select({ run: evalRuns, startedByEmail: profiles.email })
    .from(evalRuns)
    .leftJoin(profiles, eq(profiles.id, evalRuns.startedBy))
    .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId)));
  if (!found) return null;
  const run = { ...found.run, startedByEmail: found.startedByEmail };
  const results = await db
    .select()
    .from(evalCaseResults)
    .where(and(eq(evalCaseResults.evalRunId, id), eq(evalCaseResults.orgId, orgId)))
    .orderBy(asc(evalCaseResults.position));
  return { run, results };
}

/** A case's result in the run the results page compares it with. */
export interface EvalCaseBaseline {
  caseId: string;
  status: 'passed' | 'failed';
  score: number | null;
  evalRunId: string;
  runCreatedAt: Date;
  configVersion: number;
}

/**
 * Per case of `runId`: its result in the latest completed run of `orgId`
 * created before `runId` where it passed or failed. Per case, not one
 * previous run: after a one-case run the next full run still compares every
 * case. The scheduled runs' regression notices (newlyFailingCases)
 * use it too, so the page and the notices agree.
 */
export async function evalCaseBaselines(orgId: string, runId: string): Promise<EvalCaseBaseline[]> {
  return caseBaselines(db, orgId, runId);
}

/**
 * evalCaseBaselines on `executor` (a notice's transaction). Only runs of the
 * same kind count: an evals.yaml run is never compared with a harness pack's
 * results, nor a harness pack with another.
 */
async function caseBaselines(executor: typeof db | EvalRunTx, orgId: string, runId: string): Promise<EvalCaseBaseline[]> {
  const rows = await executor
    .selectDistinctOn([evalCaseResults.caseId], {
      caseId: evalCaseResults.caseId,
      status: evalCaseResults.status,
      score: evalCaseResults.score,
      evalRunId: evalRuns.id,
      runCreatedAt: evalRuns.createdAt,
      configVersion: evalRuns.configVersion,
    })
    .from(evalCaseResults)
    .innerJoin(evalRuns, eq(evalRuns.id, evalCaseResults.evalRunId))
    .where(
      and(
        eq(evalCaseResults.orgId, orgId),
        eq(evalRuns.orgId, orgId),
        inArray(evalCaseResults.status, ['passed', 'failed']),
        eq(evalRuns.status, 'completed'),
        sql`${evalCaseResults.caseId} IN (SELECT c.case_id FROM app.eval_case_results c WHERE c.eval_run_id = ${runId}::uuid AND c.org_id = ${orgId}::uuid)`,
        // The run's own created_at, read in SQL: a JS Date would drop its microseconds.
        sql`(${evalRuns.createdAt}, ${evalRuns.id}) < (SELECT r.created_at, r.id FROM app.eval_runs r WHERE r.id = ${runId}::uuid AND r.org_id = ${orgId}::uuid)`,
        sql`EXISTS (SELECT 1 FROM app.eval_runs r WHERE r.id = ${runId}::uuid AND r.org_id = ${orgId}::uuid AND (r.trigger = 'harness') = (${evalRuns.trigger} = 'harness') AND r.pack IS NOT DISTINCT FROM ${evalRuns.pack})`,
      ),
    )
    .orderBy(evalCaseResults.caseId, desc(evalRuns.createdAt), desc(evalRuns.id));
  return rows as EvalCaseBaseline[];
}

/** queued → running; false when it was cancelled (or claimed) first. */
export async function claimEvalRun(orgId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(evalRuns)
    .set({ status: 'running', startedAt: new Date(), heartbeatAt: sql`now()` })
    .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId), eq(evalRuns.status, 'queued')))
    .returning({ id: evalRuns.id });
  return rows.length > 0;
}

export async function heartbeatEvalRun(orgId: string, id: string): Promise<void> {
  await db
    .update(evalRuns)
    .set({ heartbeatAt: sql`now()` })
    .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId), eq(evalRuns.status, 'running')));
}

export async function evalRunStatus(orgId: string, id: string): Promise<EvalRunRow['status'] | null> {
  const [row] = await db.select({ status: evalRuns.status }).from(evalRuns).where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId)));
  return row?.status ?? null;
}

const caseWhere = (orgId: string, evalRunId: string, caseId: string, status: EvalCaseStatus) =>
  and(
    eq(evalCaseResults.evalRunId, evalRunId),
    eq(evalCaseResults.orgId, orgId),
    eq(evalCaseResults.caseId, caseId),
    eq(evalCaseResults.status, status),
  );

/** pending → running; false when the run was cancelled first. */
export async function markCaseRunning(orgId: string, evalRunId: string, caseId: string): Promise<boolean> {
  const rows = await db
    .update(evalCaseResults)
    .set({ status: 'running' })
    .where(caseWhere(orgId, evalRunId, caseId, 'pending'))
    .returning({ id: evalCaseResults.id });
  return rows.length > 0;
}

/** Links a running case to its agent run and session; false when the eval run was cancelled meanwhile. */
export async function attachCaseRun(orgId: string, evalRunId: string, caseId: string, ids: { agentRunId: string; sessionId: string }): Promise<boolean> {
  const rows = await db
    .update(evalCaseResults)
    .set(ids)
    .where(caseWhere(orgId, evalRunId, caseId, 'running'))
    .returning({ id: evalCaseResults.id });
  return rows.length > 0;
}

export interface CaseOutcome {
  status: Extract<EvalCaseStatus, 'passed' | 'failed' | 'errored' | 'not_graded'>;
  score?: number | null;
  grades?: EvalCaseGrades | null;
  answer?: string | null;
  sql?: EvalCaseQuery[] | null;
  durationMs?: number | null;
  error?: string | null;
  referenceConnectionIds?: string[] | null;
}

/** Records a running case's outcome; a case the cancel already closed keeps its cancelled status. */
export async function finishCase(orgId: string, evalRunId: string, caseId: string, outcome: CaseOutcome): Promise<boolean> {
  const rows = await db
    .update(evalCaseResults)
    .set({
      status: outcome.status,
      score: outcome.score ?? null,
      grades: outcome.grades ?? null,
      answer: outcome.answer ?? null,
      sql: outcome.sql ?? null,
      durationMs: outcome.durationMs ?? null,
      error: outcome.error ?? null,
      referenceConnectionIds: outcome.referenceConnectionIds ?? null,
    })
    .where(caseWhere(orgId, evalRunId, caseId, 'running'))
    .returning({ id: evalCaseResults.id });
  return rows.length > 0;
}

/**
 * Recounts a run's totals from its results. The score is the weighted mean of
 * its passed and failed cases' scores: errored and not-graded cases have none.
 * The run's row is locked first: concurrent refreshes (two workers, a cancel)
 * then run one after another, each counting every case finished before it, so
 * an older count never lands last.
 */
export async function refreshEvalRunTotals(orgId: string, id: string): Promise<void> {
  const r = evalCaseResults;
  const graded = sql`${r.status} IN ('passed', 'failed')`;
  const weight = sql`coalesce((${r.grades}->>'weight')::float8, 1)`;
  await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: evalRuns.id })
      .from(evalRuns)
      .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId)))
      .for('update');
    if (locked.length === 0) return;
    const [totals] = await tx
      .select({
        passed: sql<number>`count(*) FILTER (WHERE ${r.status} = 'passed')::int`,
        failed: sql<number>`count(*) FILTER (WHERE ${r.status} = 'failed')::int`,
        errored: sql<number>`count(*) FILTER (WHERE ${r.status} = 'errored')::int`,
        notGraded: sql<number>`count(*) FILTER (WHERE ${r.status} = 'not_graded')::int`,
        score: sql<number | null>`(sum(${weight} * ${r.score}) FILTER (WHERE ${graded}) / NULLIF(sum(${weight}) FILTER (WHERE ${graded}), 0))::float8`,
      })
      .from(r)
      .where(and(eq(r.evalRunId, id), eq(r.orgId, orgId)));
    await tx
      .update(evalRuns)
      .set({
        passedCount: totals.passed,
        failedCount: totals.failed,
        erroredCount: totals.errored,
        notGradedCount: totals.notGraded,
        score: totals.score,
      })
      .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId)));
  });
}

/**
 * Ends a running run as completed or failed; a cancelled one stays cancelled.
 * A failed run's unfinished cases are errored with its error.
 */
export async function finishEvalRun(orgId: string, id: string, end: { status: 'completed' } | { status: 'failed'; error: string }): Promise<void> {
  await db.transaction(async (tx) => {
    const ended = await tx
      .update(evalRuns)
      .set({ status: end.status, completedAt: new Date(), heartbeatAt: null, error: end.status === 'failed' ? end.error : null })
      .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId), inArray(evalRuns.status, ['queued', 'running'])))
      .returning({ id: evalRuns.id });
    if (ended.length > 0 && end.status === 'failed') {
      await tx
        .update(evalCaseResults)
        .set({ status: 'errored', error: end.error })
        .where(and(eq(evalCaseResults.evalRunId, id), eq(evalCaseResults.orgId, orgId), inArray(evalCaseResults.status, ['pending', 'running'])));
    }
  });
  await refreshEvalRunTotals(orgId, id);
}

/**
 * Cancels a queued or running run: its unfinished cases are closed as
 * cancelled at once (the runner never overwrites them), and the agent runs of
 * those already started are returned for the caller to cancel. null when the
 * run isn't the org's; `cancelled: false` when it had already ended.
 */
export async function cancelEvalRun(orgId: string, id: string): Promise<{ cancelled: boolean; agentRunIds: string[] } | null> {
  const result = await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: evalRuns.status })
      .from(evalRuns)
      .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId)))
      .for('update');
    if (!run) return null;
    if (run.status !== 'queued' && run.status !== 'running') return { cancelled: false, agentRunIds: [] };
    await tx
      .update(evalRuns)
      .set({ status: 'cancelled', completedAt: new Date(), heartbeatAt: null })
      .where(and(eq(evalRuns.id, id), eq(evalRuns.orgId, orgId)));
    const closed = await tx
      .update(evalCaseResults)
      .set({ status: 'cancelled', error: CANCELLED_CASE_ERROR })
      .where(and(eq(evalCaseResults.evalRunId, id), eq(evalCaseResults.orgId, orgId), inArray(evalCaseResults.status, ['pending', 'running'])))
      .returning({ agentRunId: evalCaseResults.agentRunId });
    return { cancelled: true, agentRunIds: closed.flatMap((c) => (c.agentRunId ? [c.agentRunId] : [])) };
  });
  if (result?.cancelled) await refreshEvalRunTotals(orgId, id);
  return result;
}

/** Whether `orgId` has a queued or running eval run. */
export async function hasActiveEvalRun(orgId: string): Promise<boolean> {
  const rows = await db
    .select({ id: evalRuns.id })
    .from(evalRuns)
    .where(and(eq(evalRuns.orgId, orgId), inArray(evalRuns.status, ['queued', 'running'])))
    .limit(1);
  return rows.length > 0;
}

/** When `orgId`'s latest eval run with `trigger` was created; null when it has none. */
export async function latestEvalRunCreatedAt(orgId: string, trigger: EvalRunTrigger): Promise<Date | null> {
  const [row] = await db
    .select({ createdAt: evalRuns.createdAt })
    .from(evalRuns)
    .where(and(eq(evalRuns.orgId, orgId), eq(evalRuns.trigger, trigger)))
    .orderBy(desc(evalRuns.createdAt))
    .limit(1);
  return row?.createdAt ?? null;
}

/**
 * A run that was refused before it started, recorded as failed with the
 * refusal: a scheduled run a limit refused shows why, and isn't tried again
 * that day.
 */
export async function insertRefusedEvalRun(input: {
  orgId: string;
  startedBy: string | null;
  trigger: EvalRunTrigger;
  configVersion: number | null;
  error: string;
}): Promise<EvalRunRow> {
  const now = new Date();
  const [run] = await db
    .insert(evalRuns)
    .values({
      orgId: input.orgId,
      startedBy: input.startedBy,
      trigger: input.trigger,
      status: 'failed',
      configVersion: input.configVersion,
      caseIds: [],
      completedAt: now,
      error: input.error,
    })
    .returning();
  return run;
}

/**
 * Claims a completed scheduled run's regression notice: true once, for the
 * first caller (the runner as the run ends, or the scheduler's sweep after a
 * restart cut that short). `tx` is the transaction the notices are written in,
 * so a failed write hands the claim back.
 */
export async function claimRegressionNotice(tx: EvalRunTx, orgId: string, id: string): Promise<boolean> {
  const rows = await tx
    .update(evalRuns)
    .set({ regressionsNotifiedAt: sql`now()` })
    .where(
      and(
        eq(evalRuns.id, id),
        eq(evalRuns.orgId, orgId),
        eq(evalRuns.trigger, 'scheduled'),
        eq(evalRuns.status, 'completed'),
        sql`${evalRuns.regressionsNotifiedAt} IS NULL`,
      ),
    )
    .returning({ id: evalRuns.id });
  return rows.length > 0;
}

/**
 * The cases that failed or errored in run `id` but passed in their baseline
 * (the Evals page's, evalCaseBaselines: an errored or not-graded result there
 * says nothing either way, so it is looked past), in run order. Errored counts
 * as failing, as on the page (compare.ts). Per case rather than
 * against one previous run, so a manual run of a few cases doesn't hide the
 * others. Harness runs (TypeScript eval packs) are never compared.
 */
export async function newlyFailingCases(tx: EvalRunTx, orgId: string, id: string): Promise<string[]> {
  const passedBefore = new Set((await caseBaselines(tx, orgId, id)).filter((b) => b.status === 'passed').map((b) => b.caseId));
  if (passedBefore.size === 0) return [];
  const rows = await tx
    .select({ caseId: evalCaseResults.caseId })
    .from(evalCaseResults)
    .where(and(eq(evalCaseResults.evalRunId, id), eq(evalCaseResults.orgId, orgId), inArray(evalCaseResults.status, ['failed', 'errored'])))
    .orderBy(asc(evalCaseResults.position));
  return rows.map((r) => r.caseId).filter((caseId) => passedBefore.has(caseId));
}

/**
 * Completed scheduled runs whose regression notice is still unclaimed, finished
 * after `since`, in active orgs (a suspended or deleted org is told nothing).
 * Every org's, under runCrossOrg.
 */
export async function unnotifiedScheduledRuns(since: Date): Promise<{ id: string; orgId: string }[]> {
  // org-scope: the scheduler's sweep finds them in every org; each is notified in its own org.
  return db
    .select({ id: evalRuns.id, orgId: evalRuns.orgId })
    .from(evalRuns)
    .where(
      and(
        eq(evalRuns.trigger, 'scheduled'),
        eq(evalRuns.status, 'completed'),
        sql`${evalRuns.regressionsNotifiedAt} IS NULL`,
        sql`${evalRuns.completedAt} > ${since.toISOString()}::timestamptz`,
        orgActiveCondition(evalRuns.orgId),
      ),
    );
}

/**
 * Fails every queued or running eval run whose process stopped beating (or,
 * never claimed, was created) more than EVAL_RUN_STALE_MS ago, with its
 * unfinished cases. Their agent runs are the stale-run sweep's (run-cleanup.ts).
 * Returns how many it failed. Every org's, under runCrossOrg.
 */
export async function failStaleEvalRuns(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - EVAL_RUN_STALE_MS).toISOString();
  const stale = await db.transaction(async (tx) => {
    // org-scope: a restart strands eval runs in every org; the sweep fails them all.
    const runs = await tx
      .update(evalRuns)
      .set({ status: 'failed', completedAt: now, heartbeatAt: null, error: STALE_EVAL_RUN_ERROR })
      .where(
        and(
          inArray(evalRuns.status, ['queued', 'running']),
          sql`coalesce(${evalRuns.heartbeatAt}, ${evalRuns.createdAt}) < ${cutoff}::timestamptz`,
        ),
      )
      .returning({ id: evalRuns.id, orgId: evalRuns.orgId });
    if (runs.length > 0) {
      // org-scope: the results of the runs just failed, each in its run's org.
      await tx
        .update(evalCaseResults)
        .set({ status: 'errored', error: STALE_EVAL_RUN_ERROR })
        .where(and(inArray(evalCaseResults.evalRunId, runs.map((r) => r.id)), inArray(evalCaseResults.status, ['pending', 'running'])));
    }
    return runs;
  });
  for (const r of stale) await refreshEvalRunTotals(r.orgId, r.id);
  return stale.length;
}
