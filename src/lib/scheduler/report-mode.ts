export interface ReportConfig {
  thresholdEnabled: boolean;
  reportSqlQuery: string | null;
  slackNotifyAlways: boolean;
  slackNotifyOnThreshold: boolean;
}

/** POST defaults for a new scheduled query. */
export const NEW_ITEM_CONFIG: ReportConfig = {
  thresholdEnabled: false,
  reportSqlQuery: null,
  slackNotifyAlways: false,
  slackNotifyOnThreshold: false,
};

/** Merge a request body over the existing config and apply the report-query save rules. */
export function normalizeReportConfig(existing: ReportConfig, body: Record<string, unknown>): ReportConfig {
  const pick = <K extends keyof ReportConfig>(key: K): unknown => (key in body ? body[key] : existing[key]);

  const rawSql = pick('reportSqlQuery');
  let reportSqlQuery = typeof rawSql === 'string' ? rawSql.trim() || null : rawSql === null ? null : existing.reportSqlQuery;
  const pickBool = (key: 'thresholdEnabled' | 'slackNotifyAlways' | 'slackNotifyOnThreshold'): boolean => {
    const v = pick(key);
    return typeof v === 'boolean' ? v : existing[key];
  };
  const thresholdEnabled = pickBool('thresholdEnabled');
  let slackNotifyAlways = pickBool('slackNotifyAlways');
  let slackNotifyOnThreshold = pickBool('slackNotifyOnThreshold');

  if (!thresholdEnabled) reportSqlQuery = null;
  if (reportSqlQuery) {
    slackNotifyAlways = false;
    slackNotifyOnThreshold = true;
  }
  return { thresholdEnabled, reportSqlQuery, slackNotifyAlways, slackNotifyOnThreshold };
}

/** Values the scheduler's threshold evaluation understands (execute-scheduled-query). */
export const THRESHOLD_METRICS = ['row_count', 'first_value', 'sum', 'avg'] as const;
export const THRESHOLD_OPERATORS = ['gt', 'lt', 'gte', 'lte', 'eq', 'neq'] as const;
export type ThresholdMetric = (typeof THRESHOLD_METRICS)[number];
export type ThresholdOperator = (typeof THRESHOLD_OPERATORS)[number];

/** numeric(20, 6) holds at most 14 integer digits; larger values overflow in Postgres. */
const THRESHOLD_LIMIT = 1e14;

/**
 * Plain decimal or exponent notation. Number() also accepts hex, binary and
 * octal ('0x10'); Postgres before 16 rejects them, so reject them here on every
 * version. Strings are stored as sent. The integer part is matched
 * by a single \d+ so a long digit run can't backtrack quadratically.
 */
const DECIMAL = /^[ \t\n\r]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?[ \t\n\r]*$/i;

/**
 * Number() turns '0e1073741823' into 0, but Postgres overflows on huge
 * exponents. No threshold needs |e| > 1000.
 */
const MAX_EXPONENT = 1000;

/**
 * Whether a request's threshold value can be stored in the numeric column.
 * The client sends `parseFloat(input)`, so a blank field arrives as `null`
 * (JSON has no NaN).
 */
export function isFiniteThreshold(value: unknown): boolean {
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string') {
    const match = DECIMAL.exec(value);
    if (!match || (match[1] !== undefined && Math.abs(Number(match[1])) > MAX_EXPONENT)) return false;
    n = Number(value);
  } else return false;
  return Number.isFinite(n) && Math.abs(n) < THRESHOLD_LIMIT;
}

/**
 * A result value as a threshold reads it: a number, or text that is all one
 * decimal number (DECIMAL), as exact NUMBER and NUMERIC columns arrive.
 * Anything else is NaN and doesn't count: a DATE arrives as '2024-01-01', whose
 * parseFloat is the year, so an alert on a date column compared it.
 */
export function thresholdNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && DECIMAL.test(value)) return Number(value);
  return NaN;
}

/** Whether a run would post to Slack; mirrors the gate in send-run-result. `hasToken`: hasSlack(the schedule's org), src/lib/slack/credentials.ts. */
/**
 * Starts the error of a completed run whose check tripped but whose report
 * query was skipped over the org's warehouse limits, ahead of any truncation note
 * (truncated-run.ts), the only other error a completed run carries. Delivery posts
 * its check rows with a note (send-run-result.ts).
 */
export const REPORT_SKIPPED_PREFIX = 'Report query skipped: ';

/** Whether a stored run is one whose report query was skipped (REPORT_SKIPPED_PREFIX). */
export function isReportSkipped(run: { status: string; error: string | null }): boolean {
  return run.status === 'completed' && !!run.error?.startsWith(REPORT_SKIPPED_PREFIX);
}

export function wouldPost(
  sq: { slackChannels: string[]; slackNotifyAlways: boolean; slackNotifyOnThreshold: boolean },
  triggered: boolean,
  hasToken: boolean,
): boolean {
  if (!hasToken || sq.slackChannels.length === 0) return false;
  return sq.slackNotifyAlways || (sq.slackNotifyOnThreshold && triggered);
}
