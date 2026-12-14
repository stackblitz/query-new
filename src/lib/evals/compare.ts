import type { EvalCaseStatus } from './run-types';

// Settings → Admin → Evals: a run's cases against each case's
// latest earlier pass or fail (evalCaseBaselines), by case id. Failing means
// failed or errored; a case not graded, cancelled or unfinished on either side
// isn't compared. Case ids are stable within a file version only: across
// versions a case may have been edited, which the page says.

export type CaseChange = 'newly_failing' | 'newly_passing' | 'still_failing' | 'still_passing' | 'new' | 'not_compared';

export interface ComparableResult {
  caseId: string;
  status: EvalCaseStatus;
  score: number | null;
}

export interface CaseComparison {
  change: CaseChange;
  previousStatus: EvalCaseStatus | null;
  /** This run's score minus the earlier result's (0..1 scale); null unless both have one. */
  scoreDelta: number | null;
}

const outcome = (status: EvalCaseStatus): 'pass' | 'fail' | null =>
  status === 'passed' ? 'pass' : status === 'failed' || status === 'errored' ? 'fail' : null;

export function compareCase(current: ComparableResult, previous: ComparableResult | undefined): CaseComparison {
  if (!previous) return { change: 'new', previousStatus: null, scoreDelta: null };
  const scoreDelta = current.score !== null && previous.score !== null ? current.score - previous.score : null;
  const now = outcome(current.status);
  const before = outcome(previous.status);
  const change: CaseChange =
    now === null || before === null
      ? 'not_compared'
      : now === 'fail'
        ? before === 'pass'
          ? 'newly_failing'
          : 'still_failing'
        : before === 'fail'
          ? 'newly_passing'
          : 'still_passing';
  return { change, previousStatus: previous.status, scoreDelta };
}

/** Each of `current`'s cases compared with `previous`'s case of the same id. */
export function compareRuns(current: readonly ComparableResult[], previous: readonly ComparableResult[]): Map<string, CaseComparison> {
  const before = new Map(previous.map((r) => [r.caseId, r]));
  return new Map(current.map((r) => [r.caseId, compareCase(r, before.get(r.caseId))]));
}

/** How many cases changed each way. */
export function countChanges(comparisons: Iterable<CaseComparison>): Record<CaseChange, number> {
  const counts: Record<CaseChange, number> = { newly_failing: 0, newly_passing: 0, still_failing: 0, still_passing: 0, new: 0, not_compared: 0 };
  for (const c of comparisons) counts[c.change]++;
  return counts;
}
