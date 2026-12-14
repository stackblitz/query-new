import { canonicalToolName, RUN_SQL_TOOL } from '../agent/tool-names';
import { gradeFacts } from './facts';
import type { JudgeVerdict } from './judge';
import { gradeKpis, kpiCheckFailed, NoReferenceWarehouseError, resolveKpiTruths, ungradedKpiWarning, type UngradedKpi } from './kpi';
import { gradeToolUsage } from './tool-usage';
import {
  DEFAULT_PASS_THRESHOLD,
  type EvalTrace,
  type GradableCase,
  type GradeResult,
  type ReferenceSql,
  type RunReferenceSql,
} from './types';
import { extractWidgetWrites, gradeWidgets } from './widgets';

/** The SQL of every run_sql call the run made (query_snowflake before the rename), in order, failed ones included. */
export function querySqls(trace: EvalTrace): string[] {
  return trace.toolCalls.flatMap((t) => {
    const sql = canonicalToolName(t.name) === RUN_SQL_TOOL ? (t.input as { sql?: unknown } | null)?.sql : undefined;
    return typeof sql === 'string' ? [sql] : [];
  });
}

/** How far below its pass threshold a case with a failed KPI check is capped. */
const KPI_FAIL_MARGIN = 0.01;

export type JudgeTokens = { input: number; output: number };

export interface GradeDeps {
  /** Runs the case's reference SQL on its warehouse; null when there is none, so checks that need it are skipped. */
  runReferenceSql: RunReferenceSql | null;
  /** The LLM judge (judge.ts, bound to a model); null leaves only the deterministic checks. */
  judge: ((evalCase: GradableCase, trace: EvalTrace, groundTruth: number | null) => Promise<JudgeVerdict>) | null;
  /**
   * Dimensions the caller grades itself, graded after widgets and before KPIs
   * (the harness's workflow, routing and answer checks). Judge calls they make
   * add their usage to `judgeTokens`.
   */
  extraDimensions?: (judgeTokens: JudgeTokens) => Promise<GradeResult[]>;
  /** Why a check was skipped rather than scored (no warehouse, a broken reference query). */
  warn?: (message: string) => void;
}

export interface TraceGrade {
  weight: number;
  passThreshold: number;
  grades: GradeResult[];
  /** Grading overhead — separate from trace.tokens (the agent-under-test's cost). */
  judgeTokens: JudgeTokens;
  /** Mean of the graded dimensions, 0..1, capped below passThreshold when a KPI missed. */
  overall: number;
  /** False while any KPI is ungraded: a figure nobody checked can't pass the case. */
  passed: boolean;
  /** KPIs left ungraded (no warehouse for their reference SQL, or it failed: `errored`); the rest still grade. */
  kpisUngraded: UngradedKpi[];
}

/**
 * Compute the ground-truth value for a case at grade time by executing its
 * trusted reference SQL. Null when there is no warehouse to run it on (the
 * case's data-quality grade then falls back to facts/judge only).
 */
export async function computeGroundTruth(runReferenceSql: RunReferenceSql | null, ref: ReferenceSql): Promise<number | null> {
  if (!runReferenceSql) return null;
  return ref.extract(await (ref.connection === undefined ? runReferenceSql(ref.sql) : runReferenceSql(ref.sql, ref.connection)));
}

/**
 * Roll dimension scores into an overall score and pass/fail. A wrong figure
 * fails the case: the other dimensions can't average it away. overall is capped
 * below the threshold so reports show it as a fail; passed is gated explicitly
 * because the cap clamps at 0 (a threshold under the margin).
 */
export function combineGrades(grades: GradeResult[], passThreshold: number): { overall: number; passed: boolean } {
  const mean = grades.length > 0 ? grades.reduce((a, g) => a + g.score, 0) / grades.length : 0;
  const kpiFailed = kpiCheckFailed(grades);
  const overall = kpiFailed ? Math.min(mean, Math.max(0, passThreshold - KPI_FAIL_MARGIN)) : mean;
  return { overall, passed: !kpiFailed && overall >= passThreshold };
}

/**
 * Grade a finished trace across the dimensions the case declares:
 *   - tool_usage    → "tool calls happen"
 *   - widgets       → dashboard mode: the saved widget SQL uses the right source
 *   - (the caller's extraDimensions)
 *   - kpi           → the figures the run's own queries returned match the reference
 *   - data_quality  → "data quality is there" (facts + reference-SQL + judge)
 * A failed run scores zero: there's no point grading partial output.
 */
export async function gradeTrace(evalCase: GradableCase, trace: EvalTrace, deps: GradeDeps): Promise<TraceGrade> {
  const weight = evalCase.weight ?? 1;
  const passThreshold = evalCase.passThreshold ?? DEFAULT_PASS_THRESHOLD;
  const judgeTokens: JudgeTokens = { input: 0, output: 0 };
  if (trace.status === 'failed') return { weight, passThreshold, grades: [], judgeTokens, overall: 0, passed: false, kpisUngraded: [] };

  const grades: GradeResult[] = [];
  const warn = deps.warn ?? (() => {});

  if (evalCase.expectTools) {
    grades.push(gradeToolUsage(trace.toolCalls.map((t) => t.name), evalCase.expectTools, querySqls(trace)));
  }

  if (evalCase.expectWidgets) {
    grades.push(gradeWidgets(evalCase.expectWidgets, extractWidgetWrites(trace)));
  }

  if (deps.extraDimensions) grades.push(...(await deps.extraDimensions(judgeTokens)));

  // Deterministic, from the run's query results. The judge below is told not to grade these figures.
  let kpisUngraded: UngradedKpi[] = [];
  if (evalCase.expectKpis && evalCase.expectKpis.length > 0) {
    const { truths, ungraded } = await resolveKpiTruths(deps.runReferenceSql, evalCase.expectKpis);
    // A broken reference query is the fixture's fault, not the agent's: surface it, don't score it.
    for (const k of ungraded) warn(ungradedKpiWarning(k));
    kpisUngraded = ungraded;
    const kpi = gradeKpis(evalCase.expectKpis, trace, truths);
    if (kpi) grades.push(kpi);
  }

  const wantsDataQuality = !!evalCase.referenceSql || !!evalCase.expectedFacts || !!evalCase.judgeRubric;
  if (wantsDataQuality) {
    const checks: GradeResult['checks'] = [];
    const subScores: number[] = [];

    if (evalCase.expectedFacts && evalCase.expectedFacts.length > 0) {
      const factChecks = gradeFacts(trace.finalText, evalCase.expectedFacts);
      checks.push(...factChecks);
      subScores.push(factChecks.filter((c) => c.passed).length / factChecks.length);
    }

    let groundTruth: number | null = null;
    if (evalCase.referenceSql) {
      // A failed query names its error, as a KPI's does (resolveKpiTruths: the runner has already redacted it);
      // only nowhere to run it reads skipped, so a broken fixture doesn't pass for a missing connection.
      let detail: string;
      try {
        groundTruth = await computeGroundTruth(deps.runReferenceSql, evalCase.referenceSql);
        detail = groundTruth !== null ? `truth=${groundTruth}` : 'no Snowflake connection — skipped';
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        detail = err instanceof NoReferenceWarehouseError ? `${reason} — skipped` : `errored — ${reason}`;
      }
      checks.push({ name: 'reference SQL ground truth', passed: groundTruth !== null, detail });
    }

    // The judge is the arbiter of whether the answer reports the ground-truth
    // value and satisfies the rubric. Without one only the facts are scored.
    if (deps.judge) {
      const verdict = await deps.judge(evalCase, trace, groundTruth);
      checks.push({
        name: 'judge',
        passed: verdict.score >= 0.7,
        detail: `${verdict.score.toFixed(2)} — ${verdict.rationale}`,
      });
      subScores.push(verdict.score);
      judgeTokens.input += verdict.usage.input;
      judgeTokens.output += verdict.usage.output;
    }

    if (subScores.length > 0) {
      grades.push({ dimension: 'data_quality', score: subScores.reduce((a, b) => a + b, 0) / subScores.length, checks });
    } else {
      warn('data quality not scored — no judge, and no expected facts');
    }
  }

  const { overall, passed } = combineGrades(grades, passThreshold);
  return { weight, passThreshold, grades, judgeTokens, overall, passed: passed && kpisUngraded.length === 0, kpisUngraded };
}
