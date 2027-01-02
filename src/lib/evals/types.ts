/**
 * The data the eval graders work on: a run's trace and a case's expectations.
 * Shared by the eval harness (evals/harness, which runs an org's TypeScript eval
 * pack) and the app (org-authored cases), so both grade the same way.
 *
 * The matcher fields take a RegExp (TypeScript packs) or a string (cases written
 * as plain data); see matchers.ts for how a string is read.
 */

export type EvalMode = 'analytics' | 'dashboard' | 'builder';

/** Default relative tolerance for numeric ground-truth comparison. */
export const DEFAULT_TOLERANCE = 0.01;

/** Default overall-score threshold below which a case fails. */
export const DEFAULT_PASS_THRESHOLD = 0.7;

/**
 * A single tool invocation reconstructed from the run's event stream.
 * `name` comes from the `tool_use` event's toolName; `result` is paired from a
 * later `tool_result` event when one was emitted (not all tools emit results).
 */
export interface ToolCall {
  /** The stream's callId, used to pair a result with its call. */
  id?: string;
  name: string;
  input: unknown;
  result?: unknown;
  /** True when the tool returned an error (`tool_result` had `toolIsError: true`). */
  isError?: boolean;
}

/** One Anthropic API call the run made, from `claude_calls` (raw usage counts, not summed). */
export interface ModelCallUsage {
  model: string;
  /** `claude_calls.source`: main, subagent, review_analysis, memory_extractor, ... */
  source: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/**
 * The observable output of one agent run, rebuilt by reading `run_events`
 * (ordered by seq) after the run finishes (trace.ts). This is what graders inspect.
 */
export interface EvalTrace {
  runId: string;
  sessionId: string;
  status: 'completed' | 'failed';
  toolCalls: ToolCall[];
  finalText: string;
  artifacts: { type: string; data: unknown }[];
  tokens: { input: number; output: number };
  /** Every model call the run made (main loop, sub-agents, tools, memory extraction). */
  modelCalls?: ModelCallUsage[];
  error?: string;
  /** Wall-clock duration of the run in milliseconds. */
  durationMs: number;
  /** Runs driven for this case, including retried transport failures (default 1). */
  attempts?: number;
  /** Errors from attempts that were retried, oldest first. */
  retriedErrors?: string[];
  /** The (final) run died on a transport error — not a statement about the agent. */
  infraFailure?: boolean;
}

/** Assertions about which tools the agent should / should not call. */
export interface ToolExpectations {
  /** Tool names that must each appear at least once. */
  mustCall?: string[];
  /** Tool names that must never appear. */
  mustNotCall?: string[];
  /** Ordering constraints: [a, b] means a's first call precedes b's first call. */
  before?: [string, string][];
  /** Each pattern must match the SQL of at least one run_sql call (a string is read by matchers.ts). */
  sqlMustMatch?: (RegExp | string)[];
}

/** One dashboard-widget write the agent made (add or update), as it called the tool. */
export interface WidgetWrite {
  /** The call that created this entry; later updates to the same widget are merged into it. */
  tool: 'add_dashboard_widget' | 'update_dashboard_widget';
  widgetId?: string;
  /** How many update_dashboard_widget calls were merged into this widget. */
  updates?: number;
  type?: string;
  title?: string;
  /** The SQL stored on the widget — what re-runs on every refresh. */
  query?: string;
  config?: Record<string, unknown>;
  dataSource?: Record<string, unknown>;
}

/**
 * Dashboard mode: what the saved widgets must look like. SQL patterns are the
 * deterministic half of "did it use the same source and filters chat would" —
 * e.g. the right cube, its required filter, the right snapshot flag, no
 * literal dates that freeze on refresh. A string pattern is a regex (matchers.ts).
 */
export interface WidgetExpectations {
  /** Each pattern must match the stored query of at least one widget. */
  sqlMustMatch?: (RegExp | string)[];
  /** No widget's stored query may match any of these. */
  sqlMustNotMatch?: (RegExp | string)[];
  /** Checks over the full set of widget writes (tool-backed sources, KPI metrics, …). TypeScript packs only. */
  custom?: { name: string; test: (widgets: WidgetWrite[]) => boolean }[];
}

/** Compute ground truth at run time so it never rots as warehouse data drifts. */
export interface ReferenceSql {
  sql: string;
  /** Pull the scalar truth value out of the query result rows. */
  extract: (rows: Record<string, unknown>[]) => number;
  /** Relative tolerance for the judge's numeric comparison (default 0.01 = 1%). */
  tolerance?: number;
  /** The id of the org connection the query runs on; none: the default (W.8). */
  connection?: string;
}

/**
 * A figure the run must compute, graded deterministically against the run's own
 * query results (kpi.ts), not its prose. The judge then grades only how the
 * answer presents it.
 */
export type KpiExpectation = {
  name: string;
  /**
   * The column of the run's run_sql result that holds the figure (the
   * last result with a match wins): a RegExp, a "/pattern/flags" string, or a
   * plain column name matched exactly, ignoring case.
   */
  column: RegExp | string;
  /** Accepted when within either bound; with neither set, a relative DEFAULT_TOLERANCE. */
  tolerance?: { abs?: number; rel?: number };
  /** For the report only, e.g. "USD". */
  unit?: string;
  /** The value is a 0-1 ratio: a result on the 0-100 scale (a percentage) is accepted too, its tolerance scaled with it. */
  ratio?: true;
} & (
  | {
      /**
       * Ground truth computed at grade time, so it never rots as data drifts.
       * Without `extract`, the value is the first row's figure (kpi.ts).
       */
      referenceSql: { sql: string; extract?: ReferenceSql['extract']; connection?: string };
      value?: never;
    }
  | { value: number; referenceSql?: never }
);

/** One graded dimension, score in 0..1. */
export interface GradeResult {
  dimension: 'tool_usage' | 'data_quality' | 'table_routing' | 'widgets' | 'workflow' | 'answer_accuracy' | 'kpi';
  score: number;
  /** Sub-checks that fed the score, for human-readable reports. */
  checks: { name: string; passed: boolean; detail?: string }[];
}

/** What the shared graders read from a case. The harness's EvalCase extends it. */
export interface GradableCase {
  id: string;
  mode: EvalMode;
  prompt: string;

  // (1) "tool calls happen"
  expectTools?: ToolExpectations;

  // (2) "data quality is there"
  referenceSql?: ReferenceSql;
  /** Exact substrings (case-insensitive) or patterns the final answer must contain. */
  expectedFacts?: (string | RegExp)[];
  /** Rubric handed to the LLM judge to score answer quality 0..1. */
  judgeRubric?: string;
  /** Figures checked against the run's query results; the judge is told not to grade them. */
  expectKpis?: KpiExpectation[];

  // (2b) dashboard mode: "are the saved widgets built on the right SQL?"
  expectWidgets?: WidgetExpectations;

  /** Relative weight in the suite aggregate (default 1). */
  weight?: number;
  /** Overall score below this fails the case (default 0.7). */
  passThreshold?: number;
}

/** Runs a trusted reference query on the org connection `connection` (none: the default) and returns its rows. */
export type RunReferenceSql = (sql: string, connection?: string) => Promise<Record<string, unknown>[]>;
