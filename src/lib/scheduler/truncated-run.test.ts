import { describe, expect, it } from 'vitest';
import { actualValueText, CHECK_RESULT_TRUNCATED_NOTE, RESULT_TRUNCATED_NOTE, rowCountText, storedTruncation, thresholdNeedsWholeResult, truncationNotes } from './truncated-run';
import { REPORT_SKIPPED_PREFIX, isReportSkipped } from './report-mode';

describe('truncated-run', () => {
  it("words a cut result as the Slack CSV's truncation note does", () => {
    expect(RESULT_TRUNCATED_NOTE).toBe('Result truncated to 100,000 rows (full result: more than 100,000 rows).');
    expect(CHECK_RESULT_TRUNCATED_NOTE).toBe('Check result truncated to 100,000 rows (full result: more than 100,000 rows).');
  });

  // The kept rows' count of a cut result reads as exact; the whole result had more.
  it('says a cut result has more than the cap rows, and a whole one its count', () => {
    expect(rowCountText(100_000, true)).toBe('more than 100,000');
    expect(rowCountText(100_000, false)).toBe('100000');
    expect(rowCountText(3, false)).toBe('3');
  });

  it("says a row_count over a cut result is more than the cap, and leaves every other value as it is", () => {
    expect(actualValueText('row_count', 100_000, true)).toBe('more than 100,000');
    expect(actualValueText('row_count', 100_000, false)).toBe('100000');
    // A first_value found among the kept rows is the whole result's (thresholdNeedsWholeResult).
    expect(actualValueText('first_value', 0, true)).toBe('0');
    expect(actualValueText(null, 2, true)).toBe('2');
    expect(actualValueText('row_count', null, false)).toBe('null');
  });

  it("lists the check's note before the result's, and none for a whole result", () => {
    expect(truncationNotes({ resultTruncated: false, checkResultTruncated: false })).toEqual([]);
    expect(truncationNotes({ resultTruncated: true, checkResultTruncated: false })).toEqual([RESULT_TRUNCATED_NOTE]);
    expect(truncationNotes({ resultTruncated: true, checkResultTruncated: true })).toEqual([CHECK_RESULT_TRUNCATED_NOTE, RESULT_TRUNCATED_NOTE]);
  });

  it('needs the whole result for every threshold but a first_value found among the kept rows', () => {
    for (const metric of ['sum', 'avg', 'min', 'max', 'unknown']) {
      expect(thresholdNeedsWholeResult(metric, 3, 0), metric).toBe(true);
      expect(thresholdNeedsWholeResult(metric, null, 0), metric).toBe(true);
    }
    expect(thresholdNeedsWholeResult('first_value', 3, 0)).toBe(false);
    // No value among the kept rows: the cut-off rows may have one.
    expect(thresholdNeedsWholeResult('first_value', null, 0)).toBe(true);
  });

  it('settles a row_count threshold below the kept rows, where every operator gives the whole result\'s verdict', () => {
    // The whole result has more than 100 rows: gt/gte/neq hold and lt/lte/eq don't, as they do at 100.
    for (const threshold of [0, 99, 99.5]) expect(thresholdNeedsWholeResult('row_count', 100, threshold), String(threshold)).toBe(false);
    // At or above it, the whole result's count may sit on either side.
    for (const threshold of [100, 100.5, 101, 1e9, NaN]) expect(thresholdNeedsWholeResult('row_count', 100, threshold), String(threshold)).toBe(true);
  });

  it("reads the notes back from a completed run's error, after a skipped report's, which still reads as skipped", () => {
    const error = [`${REPORT_SKIPPED_PREFIX}Your organization has run 1,000 warehouse queries in the last hour.`, RESULT_TRUNCATED_NOTE].join(' ');
    expect(storedTruncation({ status: 'completed', error })).toEqual({ resultTruncated: true, checkResultTruncated: false });
    expect(isReportSkipped({ status: 'completed', error })).toBe(true);
    expect(storedTruncation({ status: 'completed', error: CHECK_RESULT_TRUNCATED_NOTE })).toEqual({ resultTruncated: false, checkResultTruncated: true });
    expect(storedTruncation({ status: 'completed', error: truncationNotes({ resultTruncated: true, checkResultTruncated: true }).join(' ') })).toEqual({
      resultTruncated: true,
      checkResultTruncated: true,
    });
    expect(storedTruncation({ status: 'completed', error: null })).toEqual({ resultTruncated: false, checkResultTruncated: false });
    // A failed run's error is its failure, never a note.
    expect(storedTruncation({ status: 'failed', error: RESULT_TRUNCATED_NOTE })).toEqual({ resultTruncated: false, checkResultTruncated: false });
  });
});
