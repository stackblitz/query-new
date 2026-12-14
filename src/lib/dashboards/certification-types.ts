/**
 * Shapes shared by the dashboard certification review: the reviewer agent's
 * submit tool, the review rows in `dashboard_certification_reviews`, the API
 * that serves them, and the review card in the dashboard chat sidebar.
 *
 * Client-safe — types and constants only.
 */
import type { WidgetLintFinding } from './widget-lint';

/** The user message that starts a review run (and shows in the chat). */
export const CERTIFICATION_REVIEW_MESSAGE = 'Review this dashboard for certification.';

/** The data team's review criteria, plus the baseline "it runs and refreshes" and a real dashboard title. */
export type CertificationCriterion =
  | 'marts'
  | 'simplicity'
  | 'scope'
  | 'correctness'
  | 'refreshable'
  | 'time_range'
  | 'title';

export type CertificationVerdict = 'pass' | 'fail' | 'question';

export type CertificationReviewStatus =
  | 'running'
  // Every widget passed; the owner may now certify (which also publishes).
  | 'passed'
  // At least one widget failed or needs an answer from the owner.
  | 'changes_requested'
  // The reviewer ended without submitting a result, or the run failed.
  | 'incomplete';

/** Automatic fix rounds before the loop hands back: at most MAX_FIX_ROUNDS + 1 reviews. */
export const MAX_FIX_ROUNDS = 2;

/** Why the automatic fix loop handed the review back to the owner. */
export type CertificationLoopStopReason =
  | 'passed'
  // Only things the owner can resolve are left (questions, the dashboard title).
  | 'needs_owner'
  | 'max_rounds'
  // A fix round changed nothing, or the same widgets failed for the same reasons.
  | 'no_progress'
  // The owner sent their own message mid-loop.
  | 'owner_took_over'
  // The next step was refused by an org usage limit (src/lib/agent/org-run-limits.ts).
  | 'limit_reached'
  | 'cancelled'
  | 'failed'
  // The review didn't produce a result (it ended early, or the dashboard changed under it).
  | 'incomplete';

export interface CertificationFinding {
  criterion: CertificationCriterion;
  message: string;
}

/** Side-by-side run of the widget's current query and the proposed one. */
export interface CertificationResultComparison {
  matches: boolean;
  current_summary: string;
  proposed_summary: string;
  /** Why the numbers differ (or confirmation that they agree). */
  explanation: string;
}

/** A better query the reviewer wrote and ran, with a prompt that applies it. */
export interface CertificationProposal {
  /** Replaces the widget's query. */
  sql: string;
  /** Replacement SQL per granularity option key; grains left out keep their query. */
  granularity?: Record<string, string>;
  /** Replacement for a chart's aggregate (number toggle) query. */
  aggregate?: string;
  justification: string;
  /** True when the proposed query returns different numbers from the current one. */
  changes_numbers: boolean;
  result_comparison?: CertificationResultComparison;
  /** Ready-to-send instruction for the dashboard agent. */
  fix_prompt: string;
  /** An improvement on a widget that already passes — never blocks certification. */
  optional: boolean;
}

export interface CertificationWidgetReview {
  widget_id: string;
  title: string;
  verdict: CertificationVerdict;
  findings: CertificationFinding[];
  /** Things only the owner can answer (intent, a metric with no mart, ...). */
  questions: string[];
  proposal?: CertificationProposal;
  /** Verdict changes the server made on top of the reviewer's call, and why. */
  server_notes?: string[];
  /**
   * Why the reviewer re-opened a widget an earlier review settled (unchanged
   * since it passed, or now running that review's proposed SQL). Without one,
   * a judgement-call failure on such a widget doesn't block.
   */
  reopen_reason?: string;
}

export interface CertificationFixStep {
  title: string;
  widget_ids: string[];
  detail: string;
}

export interface CertificationFixPlan {
  steps: CertificationFixStep[];
  /** One message that applies every fix, for "fix all". */
  combined_prompt: string;
}

export interface TableRef {
  /** As written in the query, quotes stripped, folded as the widget's engine folds it. */
  name: string;
  /** Fully qualified against the connection defaults (ANALYTICS.MARTS). */
  resolved: string;
  isMart: boolean;
}

export interface ComplexitySignals {
  lines: number;
  joins: number;
  ctes: number;
  subqueries: number;
  windowFunctions: number;
  caseExpressions: number;
}

/**
 * Where a widget stands against earlier reviews of the same dashboard:
 * - carried: unchanged since a review that passed it (its judgement carries);
 * - applied_proposal: runs exactly the SQL the latest review proposed for it;
 * - changed: reviewed before, edited since;
 * - new: never reviewed.
 */
export type CertificationPriorStatus = 'carried' | 'applied_proposal' | 'changed' | 'new';

export interface CertificationPrior {
  status: CertificationPriorStatus;
  /** The earlier review this is relative to (absent for 'new'). */
  review_id?: string;
  reviewed_at?: string;
  verdict?: CertificationVerdict;
  findings?: CertificationFinding[];
}

/** Deterministic facts gathered before the reviewer runs. */
export interface CertificationPreAuditWidget {
  widget_id: string;
  title: string;
  type: string;
  /**
   * Hash of what certification vouches for on this widget, including the
   * filter definitions it reads. Absent on reviews recorded before it existed.
   */
  widget_hash?: string;
  prior?: CertificationPrior;
  source: 'snowflake' | 'tool' | 'inline';
  execution: { status: 'ok' | 'empty' | 'error' | 'skipped'; row_count?: number; error?: string };
  lint: WidgetLintFinding[];
  tables: TableRef[];
  non_mart_tables: string[];
  complexity: ComplexitySignals | null;
  /**
   * Whether the widget follows the dashboard's time range picker. Absent on
   * reviews recorded before the rule existed.
   */
  time_range?: {
    /** The timeframe the title names ("current", "last 7 days", "FY2025"), which exempts the widget. */
    title_timeframe: string | null;
    /** SQL statements ('query', 'granularity:<key>', 'aggregate') missing :range_start/:range_end. */
    unbound_statements: string[];
  };
}

export interface CertificationReviewDTO {
  id: string;
  dashboard_id: string;
  status: CertificationReviewStatus;
  summary: string | null;
  /** Problems with the dashboard as a whole (e.g. its title); any one blocks certification. */
  dashboard_findings: CertificationFinding[];
  widgets: CertificationWidgetReview[];
  fix_plan: CertificationFixPlan | null;
  created_at: string;
  completed_at: string | null;
  /** False once the dashboard has changed since this review ran. */
  is_current: boolean;
  /** True when the dashboard is currently certified on the strength of this review. */
  certified: boolean;
  /**
   * Null only when this review can certify the dashboard now: it passed, the
   * dashboard hasn't changed since, it is the dashboard's newest review, and the
   * dashboard isn't already certified (a due certification: only a review run
   * once it is due). Otherwise the reason it can't. The
   * confirm route enforces the same rule.
   */
  certify_blocker: string | null;
  /** The automatic fix loop this review is part of; null for reviews from before the loop. */
  loop: CertificationLoopDTO | null;
}

export interface CertificationLoopDTO {
  round: number;
  max_rounds: number;
  /** Set once the loop handed back (on this review). */
  stop_reason: CertificationLoopStopReason | null;
  /** A later round of the same loop exists; this review's issues went to a fix run. */
  superseded: boolean;
  /** The fix run that follows this review is queued or running. */
  fixing: boolean;
  /** Earlier rounds of the loop: what they sent to be fixed automatically. */
  earlier_rounds: {
    round: number;
    fixed: { widget_id: string; title: string; changes_numbers: boolean }[];
  }[];
}
