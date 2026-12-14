import { describe, expect, it, vi } from 'vitest';
import { resultsToDbEnabled, toHarnessCase, writeSuiteToDb } from './db-results';
import type { CaseResult, SuiteResult } from './types';

// The suite's results in eval_runs / eval_case_results, behind
// EVAL_RESULTS_TO_DB=1. The write itself is in src/lib/evals/eval-schedule.db.test.ts.

const base: CaseResult = {
  caseId: 'arr',
  mode: 'analytics',
  weight: 2,
  passThreshold: 0.7,
  status: 'completed',
  overall: 0.9,
  passed: true,
  grades: [{ dimension: 'data_quality', score: 0.9, checks: [] }] as unknown as CaseResult['grades'],
  toolCalls: [],
  durationMs: 1500,
  tokens: { input: 1, output: 1 },
  judgeTokens: { input: 10, output: 5 },
};

describe('resultsToDbEnabled', () => {
  it('is off unless EVAL_RESULTS_TO_DB=1', () => {
    expect(resultsToDbEnabled({})).toBe(false);
    expect(resultsToDbEnabled({ EVAL_RESULTS_TO_DB: 'true' })).toBe(false);
    expect(resultsToDbEnabled({ EVAL_RESULTS_TO_DB: '1' })).toBe(true);
  });
});

describe('toHarnessCase', () => {
  it('keeps a graded case with its grades, weight and judge tokens', () => {
    expect(toHarnessCase(base)).toEqual({
      caseId: 'arr',
      status: 'passed',
      score: 0.9,
      grades: { dimensions: base.grades, warnings: [], weight: 2, passThreshold: 0.7, judgeTokens: { input: 10, output: 5 } },
      durationMs: 1500,
      error: null,
    });
    expect(toHarnessCase({ ...base, passed: false, overall: 0.3 })).toMatchObject({ status: 'failed', score: 0.3 });
  });

  it('stores a transport failure or a failed agent run as errored, with no score', () => {
    expect(toHarnessCase({ ...base, passed: false, overall: 0, infraFailure: true })).toMatchObject({
      status: 'errored',
      score: null,
      error: 'The run died on a transport error before it could be graded.',
    });
    expect(toHarnessCase({ ...base, passed: false, overall: 0, status: 'failed', error: 'agent crashed' })).toMatchObject({ status: 'errored', score: null, error: 'agent crashed' });
  });

  // As the in-app runner records the same case (runner.ts): never failed with every stored check passing and no reason.
  it('stores a case with a skipped KPI and every graded check passing as not_graded, with the reasons as warnings', () => {
    const kpisSkipped = [{ name: 'arr', reason: 'no warehouse connection; the KPI was not graded' }];
    expect(toHarnessCase({ ...base, passed: false, kpisSkipped })).toMatchObject({
      status: 'not_graded',
      score: 0.9,
      grades: { warnings: ['KPI arr skipped — no warehouse connection; the KPI was not graded'] },
    });
    // A graded check failing still fails it, and keeps the reasons.
    expect(toHarnessCase({ ...base, passed: false, overall: 0.3, grades: [{ dimension: 'data_quality', score: 0.3, checks: [] }] as unknown as CaseResult['grades'], kpisSkipped })).toMatchObject({
      status: 'failed',
      score: 0.3,
      grades: { warnings: ['KPI arr skipped — no warehouse connection; the KPI was not graded'] },
    });
    // So does a graded KPI that missed, even with the overall above the threshold.
    expect(toHarnessCase({ ...base, passed: false, grades: [{ dimension: 'kpi', score: 0.5, checks: [] }, { dimension: 'data_quality', score: 1, checks: [] }] as unknown as CaseResult['grades'], kpisSkipped })).toMatchObject({ status: 'failed' });
  });

  it('stores a KPI whose reference query failed as errored in its warning, and the case as errored when every KPI did', () => {
    const kpisSkipped = [{ name: 'seats', reason: 'Query timed out', errored: true as const }];
    expect(toHarnessCase({ ...base, passed: false, kpisSkipped })).toMatchObject({ status: 'not_graded', grades: { warnings: ['KPI seats errored — Query timed out'] } });
    expect(toHarnessCase({ ...base, passed: false, kpisSkipped, allKpisErrored: true })).toMatchObject({
      status: 'errored',
      score: null,
      error: "This case couldn't be graded: every KPI's reference query failed (bad SQL, a timeout, or the warehouse was unavailable); the reasons are below.",
      grades: { warnings: ['KPI seats errored — Query timed out'] },
    });
  });

  it('stores a case that no check scored as not_graded, with no score', () => {
    expect(toHarnessCase({ ...base, passed: false, overall: 0, grades: [] })).toMatchObject({ status: 'not_graded', score: null });
  });
});

describe('writeSuiteToDb', () => {
  it('writes nothing, and opens no database, when off', async () => {
    const suite = { timestamp: '2026-11-18T05:00:00Z', durationMs: 1000, cases: [base] } as SuiteResult;
    const spy = vi.spyOn(console, 'log');
    expect(await writeSuiteToDb(suite, { dir: '/x/packs/acme/evals', label: 'packs/acme/evals' }, {})).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});
