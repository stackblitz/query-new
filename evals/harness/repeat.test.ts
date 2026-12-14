import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runAndGradeRepeated } from './repeat';
import { gradeCase } from './grade';
import { runAgentCaseWithRetry } from './driver';
import { saveTrajectory } from './trajectory';
import { caseForRun } from './overrides';
import { toHarnessCase } from './db-results';
import type { HarnessCaseInput } from '@/lib/evals/harness-results';
import type { CaseResult, EvalCase, EvalTrace, GradeResult } from './types';

vi.mock('./driver', () => ({ runAgentCaseWithRetry: vi.fn(async () => ({}) as EvalTrace) }));
vi.mock('./grade', () => ({ gradeCase: vi.fn() }));
vi.mock('./snowflake', () => ({ getEvalConnection: vi.fn(async () => null) }));
vi.mock('./collector', () => ({ recordCaseResult: vi.fn() }));
vi.mock('./trace-dump', () => ({ dumpTrace: vi.fn() }));
vi.mock('./trajectory', () => ({ saveTrajectory: vi.fn() }));
vi.mock('./overrides', () => ({ caseForRun: vi.fn(async (c: EvalCase) => c) }));

const evalCase: EvalCase = { id: 'kpi-case', mode: 'dashboard', prompt: 'Add a KPI card.' };
const ctx = { skip: vi.fn((): never => { throw new Error('skipped'); }) };

function run(overall: number, grades: GradeResult[], passThreshold = 0.6): CaseResult {
  return {
    caseId: 'kpi-case', mode: 'dashboard', weight: 1, passThreshold, status: 'completed', overall,
    passed: overall >= passThreshold, grades, toolCalls: [], durationMs: 0, tokens: { input: 0, output: 0 }, judgeTokens: { input: 0, output: 0 },
  };
}
const kpi = (score: number): GradeResult => ({ dimension: 'kpi', score, checks: [] });
const skipped = (r: CaseResult, name = 'Orders'): CaseResult => ({ ...r, passed: false, kpisSkipped: [{ name, reason: 'its reference SQL names connection sales' }] });
const failedRun = (): CaseResult => ({ ...run(0, []), status: 'failed', passed: false });

describe('runAndGradeRepeated with a KPI check', () => {
  beforeEach(() => {
    vi.mocked(gradeCase).mockReset();
  });

  it('fails the aggregate when one run missed a KPI, even if the mean passes', async () => {
    vi.mocked(gradeCase).mockResolvedValueOnce(run(1, [kpi(1)])).mockResolvedValueOnce(run(1, [kpi(1)])).mockResolvedValueOnce(run(0.59, [kpi(0)]));
    const { aggregate } = await runAndGradeRepeated(evalCase, 3, ctx);
    expect(aggregate.overall).toBeGreaterThan(0.6);
    expect(aggregate.passed).toBe(false);
  });

  it('passes the aggregate when every run passed its KPI check', async () => {
    vi.mocked(gradeCase).mockResolvedValue(run(0.9, [kpi(1)]));
    expect((await runAndGradeRepeated(evalCase, 3, ctx)).aggregate.passed).toBe(true);
  });

  it('never passes the aggregate when a run skipped a KPI, and lists every run\'s skipped KPIs once', async () => {
    vi.mocked(gradeCase).mockResolvedValue(skipped(run(0.9, [kpi(1)])));
    const all = (await runAndGradeRepeated(evalCase, 3, ctx)).aggregate;
    expect(all.passed).toBe(false);
    expect(all.kpisSkipped).toEqual([{ name: 'Orders', reason: 'its reference SQL names connection sales' }]);
    expect(toHarnessCase(all)).toMatchObject({ status: 'not_graded', grades: { warnings: ['KPI Orders skipped — its reference SQL names connection sales'] } });

    // Only the run furthest from the mean skipped it: the representative carries no kpisSkipped of its own.
    vi.mocked(gradeCase).mockReset().mockResolvedValueOnce(run(0.9, [kpi(1)])).mockResolvedValueOnce(run(0.9, [kpi(1)])).mockResolvedValueOnce(skipped(run(0.6, [kpi(1)]), 'Refunds'));
    const one = (await runAndGradeRepeated(evalCase, 3, ctx)).aggregate;
    expect(one.passed).toBe(false);
    expect(one.kpisSkipped).toEqual([{ name: 'Refunds', reason: 'its reference SQL names connection sales' }]);
  });

  it('stores an aggregate with a skipped KPI as failed, not not_graded, when another run missed a KPI', async () => {
    vi.mocked(gradeCase).mockResolvedValueOnce(run(0.9, [kpi(1)])).mockResolvedValueOnce(skipped(run(0.9, [kpi(1)]))).mockResolvedValueOnce(run(0.59, [kpi(0)]));
    const { aggregate } = await runAndGradeRepeated(evalCase, 3, ctx);
    expect(aggregate.kpisSkipped).toHaveLength(1);
    expect(toHarnessCase(aggregate)).toMatchObject({ status: 'failed', score: aggregate.overall });
  });

  // A KPI-only case: a run whose reference query failed has no grades and the KPI under kpisSkipped.
  const ungraded = () => ({ ...run(0, []), passed: false, kpisSkipped: [{ name: 'Orders', reason: 'reference query failed' }] });

  it('errors the aggregate only when every run had every KPI error', async () => {
    const allErrored = (): CaseResult => ({ ...run(0, []), passed: false, kpisSkipped: [{ name: 'Orders', reason: 'Query timed out', errored: true }], allKpisErrored: true });
    vi.mocked(gradeCase).mockResolvedValue(allErrored());
    const every = (await runAndGradeRepeated(evalCase, 2, ctx)).aggregate;
    expect(every.allKpisErrored).toBe(true);
    expect(toHarnessCase(every)).toMatchObject({ status: 'errored', score: null });

    // One run graded its KPI: the representative may be the errored run, but the aggregate isn't errored.
    vi.mocked(gradeCase).mockReset().mockResolvedValueOnce(allErrored()).mockResolvedValueOnce(run(1, [kpi(1)]));
    const one = (await runAndGradeRepeated(evalCase, 2, ctx)).aggregate;
    expect(one.allKpisErrored).toBeUndefined();
    expect(toHarnessCase(one)).toMatchObject({ status: 'not_graded', score: 1 });
  });

  it.each([['ungraded first', 0], ['ungraded second', 1]])('stores an ungraded run beside a missed KPI as failed (%s)', async (_, at) => {
    const runs = [run(0, [kpi(0)])];
    runs.splice(at, 0, ungraded());
    vi.mocked(gradeCase).mockResolvedValueOnce(runs[0]).mockResolvedValueOnce(runs[1]);
    const { aggregate } = await runAndGradeRepeated(evalCase, 2, ctx);
    expect(toHarnessCase(aggregate)).toMatchObject({ status: 'failed', score: 0 });
  });

  // The ungraded run is left out of the mean, so the status doesn't depend on K.
  it.each([
    [2, 'ungraded first', 0], [2, 'ungraded second', 1],
    [3, 'ungraded first', 0], [3, 'ungraded second', 1], [3, 'ungraded last', 2],
  ])('stores an ungraded run beside passed KPIs as not_graded, with their mean (K=%i, %s)', async (k, _, at) => {
    const runs = Array.from({ length: k - 1 }, () => run(1, [kpi(1)]));
    runs.splice(at, 0, ungraded());
    for (const r of runs) vi.mocked(gradeCase).mockResolvedValueOnce(r);
    const { aggregate } = await runAndGradeRepeated(evalCase, k, ctx);
    expect(aggregate).toMatchObject({ overall: 1, passed: false, consistency: { scoreStdDev: 0 } });
    expect(toHarnessCase(aggregate)).toMatchObject({ status: 'not_graded', score: 1 });
  });

  it('measures the spread over the runs the mean reads: an ungraded run left out, a failed run as 0', async () => {
    for (const r of [ungraded(), run(1, [kpi(1)]), run(0.5, [kpi(1)])]) vi.mocked(gradeCase).mockResolvedValueOnce(r);
    const withUngraded = await runAndGradeRepeated(evalCase, 3, ctx);
    expect(withUngraded.aggregate.overall).toBe(0.75);
    expect(withUngraded.consistency.scoreStdDev).toBeCloseTo(0.25);

    vi.mocked(gradeCase).mockReset().mockResolvedValueOnce(failedRun()).mockResolvedValueOnce(run(1, [kpi(1)]));
    const withFailed = await runAndGradeRepeated(evalCase, 2, ctx);
    expect(withFailed.aggregate.overall).toBe(0.5);
    expect(withFailed.consistency.scoreStdDev).toBeCloseTo(0.5);
  });
});

describe('runAndGradeRepeated with failed runs', () => {
  beforeEach(() => {
    vi.mocked(gradeCase).mockReset();
  });

  it('takes the representative from the completed runs, so a mostly failed case is stored failed with the mean, not not_graded', async () => {
    vi.mocked(gradeCase).mockResolvedValueOnce(failedRun()).mockResolvedValueOnce(run(1, [kpi(1)])).mockResolvedValueOnce(failedRun());
    const { aggregate } = await runAndGradeRepeated(evalCase, 3, ctx);
    expect(aggregate).toMatchObject({ status: 'completed', passed: false, grades: [kpi(1)] });
    expect(aggregate.overall).toBeCloseTo(1 / 3);
    expect(toHarnessCase(aggregate)).toMatchObject({ status: 'failed', score: aggregate.overall });
  });

  it('stores a case whose every run failed as errored', async () => {
    vi.mocked(gradeCase).mockResolvedValue(failedRun());
    const { aggregate } = await runAndGradeRepeated(evalCase, 2, ctx);
    expect(toHarnessCase(aggregate)).toMatchObject({ status: 'errored', score: null });
  });
});

// Every distinct order of the runs.
function orders<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  const seen = new Set<string>();
  return xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]))
    .filter((o) => !seen.has(JSON.stringify(o)) && seen.add(JSON.stringify(o)));
}

describe('runAndGradeRepeated stored status, in every run order', () => {
  beforeEach(() => {
    vi.mocked(gradeCase).mockReset();
  });

  const routing = (score: number): GradeResult => ({ dimension: 'table_routing', score, checks: [] });
  const named = {
    hit: run(1, [routing(1)]),
    miss: run(0, [routing(0)]),
    hitSkipped: skipped(run(1, [routing(1)])),
    missSkipped: skipped(run(0, [routing(0)])),
    unscored: run(0, []),
    kpiMiss: { ...run(0.9, [routing(1), kpi(0)]), passed: false },
    // One of two figures wrong.
    kpiPartial: { ...run(0.9, [routing(1), kpi(0.5)]), passed: false },
    failed: failedRun(),
  };
  type Name = keyof typeof named;
  // Nothing scored → not_graded. Otherwise the mean of the scored and failed runs (unscored runs left out) below 0.6, or
  // any run's missed KPI → failed; otherwise any skipped KPI or unscored run → not_graded; otherwise passed.
  const sets: [HarnessCaseInput['status'], Name[]][] = [
    // Graded checks fail in every run, and a KPI was skipped (review 6068848946).
    ['failed', ['missSkipped']],
    ['failed', ['missSkipped', 'missSkipped']],
    ['failed', ['missSkipped', 'missSkipped', 'missSkipped']],
    ['failed', ['missSkipped', 'missSkipped', 'hit']],
    ['failed', ['miss']],
    ['failed', ['missSkipped', 'hit']],
    ['failed', ['miss', 'hit']],
    ['failed', ['miss', 'unscored']],
    // The unscored run is left out: the mean is 0.5.
    ['failed', ['miss', 'unscored', 'hit']],
    ['failed', ['kpiMiss']],
    ['failed', ['kpiMiss', 'hit', 'hit']],
    ['failed', ['kpiPartial', 'hit', 'hit']],
    ['failed', ['failed', 'hit']],
    ['failed', ['failed', 'hit', 'failed']],
    ['not_graded', ['hitSkipped']],
    ['not_graded', ['unscored']],
    ['not_graded', ['failed', 'unscored']],
    ['not_graded', ['unscored', 'hit']],
    ['not_graded', ['hitSkipped', 'hit']],
    ['not_graded', ['missSkipped', 'hit', 'hit']],
    ['not_graded', ['unscored', 'hit', 'hit']],
    ['not_graded', ['hitSkipped', 'unscored', 'hit']],
    ['passed', ['hit']],
    ['passed', ['hit', 'hit']],
    ['passed', ['hit', 'hit', 'hit']],
    // One run below the threshold: the mean of 0.67 passes.
    ['passed', ['miss', 'hit', 'hit']],
    ['passed', ['failed', 'hit', 'hit']],
    // The mean is exactly the threshold, 0.6.
    ['passed', ['hit', 'hit', 'hit', 'miss', 'miss']],
  ];
  const rows = sets.flatMap(([status, set]) => orders(set).map((o) => [o.length, o.join(', '), status, o] as const));

  it.each(rows)('K=%i [%s] is stored %s', async (k, _, status, order) => {
    for (const n of order) vi.mocked(gradeCase).mockResolvedValueOnce(named[n]);
    const { aggregate } = await runAndGradeRepeated(evalCase, k, ctx);
    expect(toHarnessCase(aggregate).status).toBe(status);
    // The report (report.ts, slack-report.ts) reads `passed`: it agrees with the stored status.
    expect(aggregate.passed).toBe(status === 'passed');
    // K=1 agrees with the same run stored without EVAL_REPEAT.
    if (k === 1) expect(toHarnessCase(named[order[0]]).status).toBe(status);
  });
});

describe('runAndGradeRepeated with a mean on the threshold, in every run order', () => {
  beforeEach(() => {
    vi.mocked(gradeCase).mockReset();
  });

  // Each mean is the threshold on paper; summed as floats it lands either side of it depending on the order
  // (0.6, 0.8, 1 at the routing threshold of 0.8; 0.7 runs at the default 0.7).
  const sets: [number, number[]][] = [
    [0.8, [0.6, 0.8, 1]],
    [0.8, [0.8, 0.8, 0.8, 0.8, 0.8, 0.8]],
    [0.7, [0.4, 0.7, 1]],
    [0.7, [0.7, 0.7, 0.7]],
  ];
  const rows = sets.flatMap(([threshold, scores]) => orders(scores).map((o) => [o.join(', '), threshold, o] as const));

  it.each(rows)('[%s] at %s is passed, with the threshold as its score', async (_, threshold, order) => {
    for (const s of order) vi.mocked(gradeCase).mockResolvedValueOnce(run(s, [{ dimension: 'table_routing', score: s, checks: [] }], threshold));
    const { aggregate } = await runAndGradeRepeated(evalCase, order.length, ctx);
    expect(aggregate).toMatchObject({ overall: threshold, passed: true });
    expect(toHarnessCase(aggregate)).toMatchObject({ status: 'passed', score: threshold });
  });
});

describe('runAndGradeRepeated trajectories', () => {
  const trace = { runId: 'r', toolCalls: [] } as unknown as EvalTrace;
  beforeEach(() => {
    vi.mocked(runAgentCaseWithRetry).mockReset().mockResolvedValue({ ...trace, transcript: { system: 'prompt' } } as never);
    vi.mocked(gradeCase).mockReset().mockResolvedValue(run(1, []));
    vi.mocked(saveTrajectory).mockReset();
    vi.mocked(caseForRun).mockClear();
  });

  it('runs every repeat with the UI override, read once', async () => {
    const overridden = { ...evalCase, prompt: 'From the UI.' };
    vi.mocked(caseForRun).mockResolvedValueOnce(overridden);
    await runAndGradeRepeated(evalCase, 2, ctx);
    expect(caseForRun).toHaveBeenCalledExactlyOnceWith(evalCase, ctx);
    expect(vi.mocked(runAgentCaseWithRetry).mock.calls).toEqual([[overridden], [overridden]]);
  });

  it('grades each repeat on the trace without its transcript', async () => {
    await runAndGradeRepeated(evalCase, 2, ctx);
    expect(vi.mocked(gradeCase).mock.calls.map((c) => c[1])).toEqual([trace, trace]);
  });

  it('saves one trajectory per repeat, with its transcript', async () => {
    await runAndGradeRepeated(evalCase, 2, ctx);
    expect(vi.mocked(saveTrajectory).mock.calls.map((c) => [c[0], c[3]])).toEqual([
      ['kpi-case.run1', { system: 'prompt' }],
      ['kpi-case.run2', { system: 'prompt' }],
    ]);
  });

  it('saves the trajectory of a repeat whose grading throws, ungraded', async () => {
    vi.mocked(gradeCase).mockResolvedValueOnce(run(1, [])).mockRejectedValueOnce(new Error('judge unavailable'));
    await runAndGradeRepeated(evalCase, 2, ctx).catch(() => {});
    expect(vi.mocked(saveTrajectory).mock.calls.map((c) => [c[0], c[4]])).toEqual([
      ['kpi-case.run1', run(1, [])],
      ['kpi-case.run2', { gradeError: 'judge unavailable' }],
    ]);
  });
});
