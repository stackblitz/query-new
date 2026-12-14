import { combineGrades } from '../../src/lib/evals/grade';
import type { HarnessCaseInput } from '@/lib/evals/harness-results';
import { ungradedKpiWarning } from '../../src/lib/evals/kpi';
import type { EvalPack } from './pack';
import { packName } from './slack-report';
import type { CaseResult, RepeatRunSummary, SuiteResult } from './types';

/**
 * The run's results in the app's eval_runs / eval_case_results, as a 'harness'
 * run of the deployment's org labelled with
 * the pack, for the Evals page. Off unless EVAL_RESULTS_TO_DB=1; the JSONL
 * results file and the Slack summary are unchanged either way.
 */
export function resultsToDbEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.EVAL_RESULTS_TO_DB === '1';
}

const TRANSPORT_FAILURE = 'The run died on a transport error before it could be graded.';
const EVERY_KPI_ERRORED = "This case couldn't be graded: every KPI's reference query failed (bad SQL, a timeout, or the warehouse was unavailable); the reasons are below.";

/**
 * A case as the app stores it: a transport failure, a failed agent run or a case whose every KPI's reference query failed
 * is errored, not failed, and has no score.
 * Otherwise its status follows the in-app runner (src/lib/evals/runner.ts): not_graded when no check scored it, or when
 * a KPI was skipped and every graded check passed; the skip reasons are its warnings. A repeat aggregate is judged by
 * its mean, then by every run's skips (repeatStatus).
 */
export function toHarnessCase(c: CaseResult): HarnessCaseInput {
  const errored = c.infraFailure === true || c.status === 'failed' || c.allKpisErrored === true;
  const skipped = c.kpisSkipped ?? [];
  // A repeat aggregate (repeat.ts) carries one run's grades, so reading them would make its status depend on run order.
  const runs = c.consistency ? (c.consistency.perRun ?? []) : null;
  const graded = runs ? runs.some((r) => Object.keys(r.dimensions).length > 0) : c.grades.length > 0;
  const partial = skipped.length > 0 && combineGrades(c.grades, c.passThreshold).passed;
  return {
    caseId: c.caseId,
    status: errored ? 'errored' : runs ? repeatStatus(c, runs) : !graded || partial ? 'not_graded' : c.passed ? 'passed' : 'failed',
    score: errored || !graded ? null : c.overall,
    grades: {
      dimensions: c.grades,
      warnings: skipped.map(ungradedKpiWarning),
      weight: c.weight,
      passThreshold: c.passThreshold,
      judgeTokens: c.judgeTokens,
    },
    durationMs: c.durationMs,
    error: c.error ?? (c.infraFailure ? TRANSPORT_FAILURE : c.allKpisErrored ? EVERY_KPI_ERRORED : null),
  };
}

/**
 * The aggregate's own verdict (repeat.ts): failed when the mean is below the threshold or any run missed a KPI, so one
 * noisy run can't fail a repeat whose mean passes. Otherwise a skipped KPI, or a completed run no check scored, leaves it
 * not_graded. Every input is the same in any run order.
 */
function repeatStatus(c: CaseResult, runs: RepeatRunSummary[]): HarnessCaseInput['status'] {
  const scored = (r: RepeatRunSummary) => Object.keys(r.dimensions).length > 0;
  // Nothing scored: no verdict to give, as for a single run.
  if (!runs.some(scored)) return 'not_graded';
  // repeat.ts's `passed` without its skipped-KPI term, which is the not_graded step below. c.overall is the mean of the
  // scored and failed runs, rounded (repeat.ts).
  if (c.overall < c.passThreshold || runs.some((r) => (r.dimensions.kpi ?? 1) < 1)) return 'failed';
  if ((c.kpisSkipped ?? []).length > 0 || runs.some((r) => r.status === 'completed' && !scored(r))) return 'not_graded';
  return 'passed';
}

/**
 * Records the suite when EVAL_RESULTS_TO_DB=1; returns the eval run's id, or
 * null when off or the write failed. Never throws: a database problem must not
 * cost the run its report. Opens its own pool (global-setup's preflight ended
 * the one `@/lib/db`'s db is bound to) and ends it after.
 */
export async function writeSuiteToDb(
  suite: SuiteResult,
  pack: Pick<EvalPack, 'dir' | 'label'>,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  if (!resultsToDbEnabled(env)) return null;
  try {
    // Dynamic: @/lib/db opens its pool at import.
    const { getPool } = await import('@/lib/db');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const schema = await import('@/lib/db/schema');
    const { runWithOrg } = await import('@/lib/db/org-context');
    const { insertHarnessRun } = await import('@/lib/evals/harness-results');
    const { JUDGE_MODEL } = await import('../config');
    globalThis._pgPool = undefined;
    const pool = getPool();
    try {
      const completedAt = new Date(suite.timestamp);
      const run = await runWithOrg(schema.SINGLE_ORG_ID, () =>
        insertHarnessRun(drizzle(pool, { schema }), {
          orgId: schema.SINGLE_ORG_ID,
          pack: packName(pack),
          judgeModel: JUDGE_MODEL,
          startedAt: new Date(completedAt.getTime() - suite.durationMs),
          completedAt,
          cases: suite.cases.map(toHarnessCase),
        }),
      );
      console.log(`[eval] Results recorded as eval run ${run.id} (pack ${run.pack}) in the deployment's org`);
      return run.id;
    } finally {
      await pool.end();
      globalThis._pgPool = undefined;
    }
  } catch (err) {
    console.warn('[eval] could not record the results in the database (continuing):', err);
    return null;
  }
}
