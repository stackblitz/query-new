import type { db as appDb } from '@/lib/db';
import { evalCaseResults, evalRuns } from '@/lib/db/schema';
import type { EvalRunRow } from './run-store';
import type { EvalCaseGrades } from './run-types';

// A pack's TypeScript eval suite (`npm run eval`, run by hand or on a schedule) in
// the in-app tables: with EVAL_RESULTS_TO_DB=1 its
// teardown records the finished run in the deployment's org as a completed
// eval run with trigger 'harness' and its pack, so the Evals page shows it
// next to the org's own runs. The harness maps its CaseResults to these inputs
// (evals/harness/db-results.ts).

export interface HarnessCaseInput {
  caseId: string;
  /**
   * errored: the run died (a transport failure, a failed agent run) rather than being graded.
   * not_graded: as the in-app runner records it, no check scored the case, or a KPI went ungraded with every graded check passing.
   */
  status: 'passed' | 'failed' | 'errored' | 'not_graded';
  score: number | null;
  grades: EvalCaseGrades | null;
  durationMs: number;
  error: string | null;
}

export interface HarnessRunInput {
  orgId: string;
  /** The pack's name, e.g. "acme". */
  pack: string;
  /** The harness's LLM judge (evals/config.ts JUDGE_MODEL). */
  judgeModel: string;
  startedAt: Date;
  completedAt: Date;
  cases: HarnessCaseInput[];
}

/**
 * The run's totals as refreshEvalRunTotals (run-store.ts) counts an app run's:
 * the score is the weighted mean of the passed and failed cases' scores, so an
 * errored case (scored 0 by the harness's own aggregate) doesn't drag it down.
 */
export function harnessRunTotals(cases: HarnessCaseInput[]) {
  const graded = cases.filter((c) => (c.status === 'passed' || c.status === 'failed') && c.score !== null);
  const weight = (c: HarnessCaseInput) => c.grades?.weight ?? 1;
  const totalWeight = graded.reduce((a, c) => a + weight(c), 0);
  return {
    passedCount: cases.filter((c) => c.status === 'passed').length,
    failedCount: cases.filter((c) => c.status === 'failed').length,
    erroredCount: cases.filter((c) => c.status === 'errored').length,
    notGradedCount: cases.filter((c) => c.status === 'not_graded').length,
    score: totalWeight > 0 ? graded.reduce((a, c) => a + weight(c) * (c.score ?? 0), 0) / totalWeight : null,
  };
}

/**
 * Records a finished harness run and its cases in one transaction. A case id
 * repeated in the input keeps its first result (eval_case_results is unique
 * per run and case). `database` is the caller's: the harness's teardown has
 * ended the shared pool that `db` was built on. Call inside runWithOrg(orgId).
 */
export async function insertHarnessRun(database: typeof appDb, input: HarnessRunInput): Promise<EvalRunRow> {
  const seen = new Set<string>();
  const cases = input.cases.filter((c) => !seen.has(c.caseId) && seen.add(c.caseId));
  return database.transaction(async (tx) => {
    const [run] = await tx
      .insert(evalRuns)
      .values({
        orgId: input.orgId,
        startedBy: null,
        trigger: 'harness',
        status: 'completed',
        pack: input.pack,
        configVersion: null,
        caseIds: cases.map((c) => c.caseId),
        judgeModel: input.judgeModel,
        caseCount: cases.length,
        ...harnessRunTotals(cases),
        createdAt: input.startedAt,
        startedAt: input.startedAt,
        completedAt: input.completedAt,
      })
      .returning();
    if (cases.length > 0) {
      await tx.insert(evalCaseResults).values(
        cases.map((c, position) => ({
          orgId: input.orgId,
          evalRunId: run.id,
          caseId: c.caseId,
          position,
          status: c.status,
          score: c.score,
          grades: c.grades,
          durationMs: Math.round(c.durationMs),
          error: c.error,
        })),
      );
    }
    return run;
  });
}
