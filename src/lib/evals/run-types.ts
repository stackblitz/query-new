import type { GradeResult } from './types';

// The stored shape of in-app eval runs (eval_runs, eval_case_results).
// Kept free of runtime imports: the schema imports it.

/**
 * `scheduled`: evals.yaml's settings.schedule. `harness`: a pack's
 * TypeScript eval suite (`npm run eval`, run by hand or on a schedule) recorded its
 * finished run in the deployment's org; such a run has a pack and no config version.
 */
export const EVAL_RUN_TRIGGERS = ['manual', 'scheduled', 'harness'] as const;
export type EvalRunTrigger = (typeof EVAL_RUN_TRIGGERS)[number];

export const EVAL_RUN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type EvalRunStatus = (typeof EVAL_RUN_STATUSES)[number];
/** A run that may still change: the one an org may have at a time. */
export const ACTIVE_EVAL_RUN_STATUSES = ['queued', 'running'] as const satisfies readonly EvalRunStatus[];

/**
 * A case's outcome. `not_graded`: the run finished but no check could score it
 * (a rubric-only case without a judge, a KPI check without a warehouse), or
 * a KPI was left ungraded and every graded check passed.
 * `errored`: it couldn't be run or graded (refused by a limit, the agent run
 * failed, the grader threw). `cancelled`: the eval run was cancelled first.
 */
export const EVAL_CASE_STATUSES = ['pending', 'running', 'passed', 'failed', 'errored', 'not_graded', 'cancelled'] as const;
export type EvalCaseStatus = (typeof EVAL_CASE_STATUSES)[number];

/** eval_case_results.grades: what gradeTrace said, kept whole for the results page. */
export interface EvalCaseGrades {
  dimensions: GradeResult[];
  /** Why a check was skipped rather than scored. */
  warnings: string[];
  weight: number;
  passThreshold: number;
  judgeTokens: { input: number; output: number };
}

/** A case of evals.yaml as the Evals page lists it (GET /api/admin/evals/cases): what it asks and which kinds of check it has. */
export interface EvalCaseSummary {
  id: string;
  question: string;
  checks: { facts: number; kpis: number; tools: boolean; rubric: boolean };
}

/** One run_sql call of the case's run, as eval_case_results.sql keeps it. */
export interface EvalCaseQuery {
  sql: string;
  /** Rows it returned; absent when it failed or its result wasn't recorded. */
  rowCount?: number;
  error?: string;
}
