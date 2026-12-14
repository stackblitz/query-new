import { SAVED_SQL_MAX_ROWS } from '@/lib/warehouse/saved-sql';

// A scheduled run whose query returned more than SAVED_SQL_MAX_ROWS rows, with
// no threshold that reads every row: it completes on the first rows, as the
// Slack CSV does past its 10,000, and says so in that CSV note's words (send-run-result.ts, execute-scheduled-query.ts).

const CAP = SAVED_SQL_MAX_ROWS.toLocaleString('en-US');

/** The run's result (the report's, in report mode) was cut at the cap. */
export const RESULT_TRUNCATED_NOTE = `Result truncated to ${CAP} rows (full result: more than ${CAP} rows).`;
/** In report mode, the check's result was cut at the cap. */
export const CHECK_RESULT_TRUNCATED_NOTE = `Check result truncated to ${CAP} rows (full result: more than ${CAP} rows).`;

const MORE_THAN_CAP = `more than ${CAP}`;

/** A result's row count as a run reports it: one cut at the cap has more rows than the ones it kept. */
export function rowCountText(rowCount: number, truncated: boolean): string {
  return truncated ? MORE_THAN_CAP : String(rowCount);
}

/**
 * A threshold's actual value as a run reports it: a row_count over a result cut at the cap is the kept rows' count,
 * and the whole result has more. Every other metric a cut run reports is the whole result's
 * (thresholdNeedsWholeResult).
 */
export function actualValueText(metric: string | null, actualValue: number | null, truncated: boolean): string {
  return metric === 'row_count' && truncated ? MORE_THAN_CAP : String(actualValue);
}

/** A run's truncation notes, in the order they are stored on it, sent in its alert and posted. */
export function truncationNotes(run: { resultTruncated: boolean; checkResultTruncated: boolean }): string[] {
  return [run.checkResultTruncated && CHECK_RESULT_TRUNCATED_NOTE, run.resultTruncated && RESULT_TRUNCATED_NOTE].filter((note): note is string => !!note);
}

/**
 * Whether a threshold over a result cut at the cap would read a wrong value. sum and avg read every row; first_value
 * only the rows up to the first that has one, so one found among the kept rows is the whole result's. row_count is
 * the kept rows' count (actualValue), and the whole result has more: under a threshold below that count every
 * operator gives the whole result's verdict (`row_count gt 0` alerts), at or above it none can tell.
 */
export function thresholdNeedsWholeResult(metric: string, actualValue: number | null, threshold: number): boolean {
  if (metric === 'row_count') return !(actualValue !== null && threshold < actualValue);
  return metric !== 'first_value' || actualValue === null;
}

/**
 * The notes of a completed run's error (where a skipped report is noted too, first: isReportSkipped), for a late
 * Slack post that reads the stored run.
 */
export function storedTruncation(run: { status: string; error: string | null }): { resultTruncated: boolean; checkResultTruncated: boolean } {
  const error = run.status === 'completed' ? run.error ?? '' : '';
  return { resultTruncated: error.includes(RESULT_TRUNCATED_NOTE), checkResultTruncated: error.includes(CHECK_RESULT_TRUNCATED_NOTE) };
}
