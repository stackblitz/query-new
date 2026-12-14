// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { scheduledQueryRun } from './__fixtures__/scheduled-queries';
import { RunHistoryDrawer } from './RunHistoryDrawer';

/**
 * A run's error box: a completed run's error is a note (a skipped report,
 * a result cut at the row cap; report-mode.ts, truncated-run.ts) and reads as
 * one, a failed run's stays red. fetch returns the runs.
 */

const TRUNCATED = 'Result truncated to 100,000 rows (full result: more than 100,000 rows).';
const SKIPPED = 'Report query skipped: Your organization has run 1,000 warehouse queries in the last hour.';
const FAILED = 'The query returned more than 100,000 rows. Aggregate or filter it.';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Run = Omit<ReturnType<typeof scheduledQueryRun>, 'error'> & { error: string | null };

async function openRuns(runs: Run[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ runs }))));
  render(<RunHistoryDrawer queryId="q1" queryName="Daily signups" open onClose={() => {}} />);
  for (const run of runs) fireEvent.click((await screen.findByText(`${run.resultRowCount} rows`)).closest('button')!);
}

async function listRuns(runs: Run[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ runs }))));
  render(<RunHistoryDrawer queryId="q1" queryName="Daily signups" open onClose={() => {}} />);
  await screen.findAllByText(/rows$/);
}

const isRed = (text: string) => screen.getByText(text).className.includes('destructive');

describe('RunHistoryDrawer', () => {
  it("shows a completed run's notes as neutral, and a failed run's error in red", async () => {
    await openRuns([
      { ...scheduledQueryRun('r1', 100000), error: TRUNCATED },
      { ...scheduledQueryRun('r2', 3), error: `${SKIPPED} ${TRUNCATED}` },
      { ...scheduledQueryRun('r3', 0), status: 'failed', error: FAILED },
    ]);

    expect(isRed(TRUNCATED)).toBe(false);
    expect(isRed(`${SKIPPED} ${TRUNCATED}`)).toBe(false);
    expect(screen.getByText(TRUNCATED).className).toContain('text-muted-foreground');
    expect(isRed(FAILED)).toBe(true);
  });

  // A run cut at the row cap stores the rows it kept (100000) and the route says it was cut: the history
  // says more than that, for its rows and its row_count value, not the kept count as exact.
  it('says a run cut at the row cap has more than 100,000 rows, and its row_count value too', async () => {
    await listRuns([
      { ...scheduledQueryRun('r1', 100000), error: TRUNCATED, resultTruncated: true, thresholdMetric: 'row_count', thresholdTriggered: true, thresholdActualValue: '100000.000000' },
      { ...scheduledQueryRun('r2', 7), thresholdMetric: 'row_count', thresholdActualValue: '7.000000' },
    ]);

    expect(screen.getByText('more than 100,000 rows')).toBeTruthy();
    expect(screen.getByText('value: more than 100,000')).toBeTruthy();
    expect(screen.queryByText('100000 rows')).toBeNull();
    expect(screen.getByText('7 rows')).toBeTruthy();
    expect(screen.getByText('value: 7.000000')).toBeTruthy();
  });

  it("reads a report run's value off its check's cut, and its report rows off the report's", async () => {
    const report = { ...scheduledQueryRun('r1', 3), reportSql: 'SELECT deal FROM waterfall', thresholdMetric: 'row_count', thresholdTriggered: true };
    await listRuns([
      { ...report, checkResultTruncated: true, thresholdActualValue: '100000.000000' },
      { ...report, id: 'r2', resultRowCount: 100000, resultTruncated: true, thresholdActualValue: '2.000000' },
    ]);

    expect(screen.getByText('3 report rows')).toBeTruthy();
    expect(screen.getByText('value: more than 100,000')).toBeTruthy();
    expect(screen.getByText('more than 100,000 report rows')).toBeTruthy();
    expect(screen.getByText('value: 2.000000')).toBeTruthy();
  });

  it('gives a first_value read off a cut result as it is: the kept rows hold the whole result\'s', async () => {
    await listRuns([{ ...scheduledQueryRun('r1', 100000), resultTruncated: true, thresholdMetric: 'first_value', thresholdTriggered: true, thresholdActualValue: '0.000000' }]);
    expect(screen.getByText('more than 100,000 rows')).toBeTruthy();
    expect(screen.getByText('value: 0.000000')).toBeTruthy();
  });
});
