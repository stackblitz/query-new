import { afterEach, describe, test, expect, vi } from 'vitest';
import { buildRoutingReport } from './routing-report';
import {
  compareToBaseline,
  buildSuiteResult,
  cliFilter,
  coverageOf,
  failsOnMissing,
  filteredBy,
  infraFailures,
  missingFromRun,
  overrideLines,
  printSummary,
  summarizeOverrides,
} from './report';
import type { CaseResult, SuiteResult } from './types';

function c(id: string, overall: number, infra = false): CaseResult {
  return {
    caseId: id, mode: 'analytics', weight: 1, passThreshold: 0.8,
    status: infra ? 'failed' : 'completed', error: infra ? 'terminated' : undefined,
    infraFailure: infra || undefined, attempts: infra ? 2 : 1,
    overall, passed: overall >= 0.8, grades: [], toolCalls: [], durationMs: 1000,
    tokens: { input: 1, output: 1 }, judgeTokens: { input: 0, output: 0 },
    routing: { layer: 'marts', domain: 'core', difficulty: 'medium', expectedTables: ['dim_x'],
      referencedModels: ['dim_x'], primaryHit: !infra, secondaryHit: false, judgeUsed: false },
  };
}

// A run killed by a 529 / dropped stream scores a forced 0 (grade.ts short-circuits
// a failed trace), which is indistinguishable from a routing miss in the accuracy
// column. These assertions lock in the separation the reports rely on.
test('infra failures are separated from routing misses', () => {
  const cases = [c('a', 1), c('b', 0, true), c('c', 0)];
  const report = buildRoutingReport(cases, new Date().toISOString());
  expect(report.overall.infraFailures).toBe(1);
  expect(report.overall.meanAccuracy).toBeCloseTo(1 / 3);
  expect(report.overall.meanAccuracyExclInfra).toBeCloseTo(0.5);
  expect(infraFailures(cases).map((x) => x.caseId)).toEqual(['b']);

  const suite: SuiteResult = buildSuiteResult(cases, new Date().toISOString(), 1000);
  const baseline: SuiteResult = buildSuiteResult([c('a', 1), c('b', 1), c('c', 1)], '', 0);
  // 'b' dropped 1.00 -> 0.00 but only because the stream died: not a regression.
  expect(compareToBaseline(suite, baseline).map((r) => r.caseId)).toEqual(['c']);
});

describe('baseline cases that did not run', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const baseline = buildSuiteResult([c('a', 1), c('b', 1), c('c', 1), c('d@dashboard', 1)], '', 0);

  /** A non-routing case: a chat case, a native dashboard case, or a chat case's @dashboard mirror. */
  function plain(id: string, mode: CaseResult['mode'] = 'analytics'): CaseResult {
    return { ...c(id, 1), mode, routing: undefined };
  }
  function routed(id: string, routing: Partial<NonNullable<CaseResult['routing']>> = {}): CaseResult {
    const base = c(id, 1);
    return { ...base, mode: id.endsWith('@dashboard') ? 'dashboard' : 'analytics', routing: { ...base.routing!, ...routing } };
  }
  const none = { missing: [], filtered: {}, allowMissing: false };

  test('lists baseline cases with no result, in baseline order; infra failures did run', () => {
    const suite = buildSuiteResult([c('c', 1), c('a', 0, true)], '', 0);
    expect(missingFromRun(suite.cases, baseline)).toEqual(['b', 'd@dashboard']);
    expect(missingFromRun(suite.cases, null)).toEqual([]);
    // A case new in this run is not "missing".
    expect(missingFromRun([...baseline.cases, c('e', 1)], baseline)).toEqual([]);
  });

  test('modes: default runs chat only, so @dashboard mirrors are filtered; native dashboard and builder cases are not', () => {
    expect(filteredBy(routed('table-routing-001@dashboard'), {})).toBe('dashboard mode off (EVAL_MODES)');
    expect(filteredBy(plain('scope-1@dashboard', 'dashboard'), {})).toBe('dashboard mode off (EVAL_MODES)');
    expect(filteredBy(routed('table-routing-001'), {})).toBeNull();
    expect(filteredBy(plain('scope-1'), {})).toBeNull();
    expect(filteredBy(plain('dash-1', 'dashboard'), { EVAL_MODES: 'analytics' })).toBeNull();
    expect(filteredBy(plain('build-1', 'builder'), { EVAL_MODES: 'dashboard' })).toBeNull();
    // EVAL_MODES=dashboard drops the chat cases instead.
    expect(filteredBy(plain('scope-1'), { EVAL_MODES: 'dashboard' })).toBe('analytics mode off (EVAL_MODES)');
    expect(filteredBy(plain('scope-1@dashboard', 'dashboard'), { EVAL_MODES: ' Dashboard ' })).toBeNull();
  });

  test('modes: ROUTING_MODES overrides EVAL_MODES for routing cases only, like the loader', () => {
    const env = { ROUTING_MODES: 'analytics,dashboard' };
    expect(filteredBy(routed('table-routing-001@dashboard'), env)).toBeNull();
    expect(filteredBy(plain('scope-1@dashboard', 'dashboard'), env)).toBe('dashboard mode off (EVAL_MODES)');
    expect(filteredBy(routed('table-routing-001'), { ROUTING_MODES: 'dashboard', EVAL_MODES: 'analytics' })).toBe(
      'analytics mode off (ROUTING_MODES)',
    );
    // An empty ROUTING_MODES falls back to EVAL_MODES (`ROUTING_MODES || EVAL_MODES`).
    expect(filteredBy(routed('table-routing-001@dashboard'), { ROUTING_MODES: '', EVAL_MODES: 'analytics,dashboard' })).toBeNull();
  });

  test('routing filters: marts by default, ROUTING_IDS bypasses it, the rest narrow', () => {
    const staging = routed('table-routing-090', { layer: 'staging' });
    expect(filteredBy(staging, {})).toBe('routing default: marts layer only');
    expect(filteredBy(staging, { ROUTING_LAYERS: 'marts,staging' })).toBeNull();
    expect(filteredBy(routed('table-routing-001'), { ROUTING_LAYERS: 'staging' })).toBe('ROUTING_LAYERS');
    expect(filteredBy(staging, { ROUTING_IDS: 'TABLE-ROUTING-090' })).toBeNull();
    expect(filteredBy(routed('table-routing-001'), { ROUTING_IDS: 'table-routing-090' })).toBe('ROUTING_IDS');
    // A mirror is selected by its chat case's id.
    expect(filteredBy(routed('table-routing-090@dashboard', { layer: 'staging' }), {
      ROUTING_IDS: 'table-routing-090', ROUTING_MODES: 'analytics,dashboard',
    })).toBeNull();
    expect(filteredBy(routed('table-routing-001'), { ROUTING_DOMAINS: 'finance' })).toBe('ROUTING_DOMAINS');
    expect(filteredBy(routed('table-routing-001'), { ROUTING_DOMAINS: 'Core' })).toBeNull();
    expect(filteredBy(routed('table-routing-001'), { ROUTING_DIFFICULTY: 'hard' })).toBe('ROUTING_DIFFICULTY');
    expect(filteredBy(routed('table-routing-001'), { ROUTING_SAMPLE: '20' })).toBe('ROUTING_SAMPLE');
    expect(filteredBy(routed('table-routing-001'), { ROUTING_LIMIT: '5' })).toBe('ROUTING_LIMIT');
    // Values the loader ignores (blank, non-numeric, zero) aren't a filter.
    expect(filteredBy(routed('table-routing-001'), { ROUTING_SAMPLE: '  ', ROUTING_LIMIT: 'abc', ROUTING_DOMAINS: ' , ' })).toBeNull();
    expect(filteredBy(routed('table-routing-001'), { ROUTING_LIMIT: '0' })).toBeNull();
    // ROUTING_* never filters a non-routing case.
    expect(filteredBy(plain('scope-1'), { ROUTING_SAMPLE: '20', ROUTING_IDS: 'x' })).toBeNull();
  });

  test('names the CLI narrowing, or null', () => {
    expect(cliFilter({})).toBeNull();
    expect(cliFilter({ files: [] })).toBeNull();
    expect(cliFilter({ testNamePattern: /scoping/ })).toBe('-t scoping');
    expect(cliFilter({ testNamePattern: /a/, files: ['scoping.eval.ts'] })).toBe('-t a, files scoping.eval.ts');
  });

  // The real baseline shape: chat routing cases, their @dashboard mirrors, a native dashboard case.
  const full = buildSuiteResult(
    [routed('table-routing-001'), routed('table-routing-001@dashboard'), routed('table-routing-002'),
      routed('table-routing-002@dashboard'), plain('dash-1', 'dashboard')],
    '', 0,
  );
  const chatOnly = full.cases.filter((x) => !x.caseId.endsWith('@dashboard'));

  test('a default-modes run counts the dashboard mirrors as filtered and does not fail', () => {
    const cov = coverageOf(chatOnly, full, {}, {});
    expect(cov).toEqual({ missing: [], filtered: { 'dashboard mode off (EVAL_MODES)': 2 }, allowMissing: false });
    expect(failsOnMissing(cov)).toBe(false);
  });

  test('an all-modes run missing a dashboard mirror fails, listing only that case', () => {
    const ran = full.cases.filter((x) => x.caseId !== 'table-routing-002@dashboard');
    const cov = coverageOf(ran, full, {}, { ROUTING_MODES: 'analytics,dashboard' });
    expect(cov).toEqual({ missing: ['table-routing-002@dashboard'], filtered: {}, allowMissing: false });
    expect(failsOnMissing(cov)).toBe(true);
    // Same through EVAL_MODES.
    expect(coverageOf(ran, full, {}, { EVAL_MODES: 'analytics,dashboard' }).missing).toEqual(['table-routing-002@dashboard']);
  });

  test('a case the configuration selected and that did not run is missing, next to the filtered ones', () => {
    const ran = chatOnly.filter((x) => x.caseId !== 'dash-1');
    const cov = coverageOf(ran, full, {}, {});
    expect(cov.missing).toEqual(['dash-1']);
    expect(cov.filtered).toEqual({ 'dashboard mode off (EVAL_MODES)': 2 });
    expect(failsOnMissing(cov)).toBe(true);
  });

  test('-t or file filters only count what did not run; the configuration reason wins when there is one', () => {
    const ran = [full.cases[0]];
    const cov = coverageOf(ran, full, { testNamePattern: /table-routing-001/ }, {});
    expect(cov).toEqual({
      missing: [],
      filtered: { 'dashboard mode off (EVAL_MODES)': 2, '-t table-routing-001': 2 },
      allowMissing: false,
    });
    expect(failsOnMissing(cov)).toBe(false);
    const byFile = coverageOf([], full, { files: ['dashboard.eval.ts'] }, { ROUTING_MODES: 'analytics,dashboard' });
    expect(byFile).toEqual({ missing: [], filtered: { 'files dashboard.eval.ts': 5 }, allowMissing: false });
    expect(failsOnMissing(byFile)).toBe(false);
  });

  test('EVAL_ALLOW_MISSING=1 keeps the missing list but does not fail', () => {
    const cov = coverageOf([], full, {}, { EVAL_ALLOW_MISSING: '1', ROUTING_MODES: 'analytics,dashboard' });
    expect(cov.missing).toHaveLength(5);
    expect(cov.allowMissing).toBe(true);
    expect(failsOnMissing(cov)).toBe(false);
    expect(coverageOf([], full, {}, { EVAL_ALLOW_MISSING: 'true' }).allowMissing).toBe(false);
  });

  test('no baseline: nothing missing or filtered', () => {
    expect(coverageOf(chatOnly, null, {}, {})).toEqual(none);
  });

  test('the summary lists missing cases and no longer claims a clean run', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    // Every case that ran is perfect: this is the "aggregate 1.000, no regressions" run.
    const suite = buildSuiteResult([c('a', 1), c('c', 1)], '', 0);
    printSummary(suite, baseline, { ...none, missing: missingFromRun(suite.cases, baseline) });
    const logged = log.mock.calls.map((a) => String(a[0])).join('\n');
    const warned = warn.mock.calls.map((a) => String(a[0])).join('\n');
    expect(logged).toContain('No regressions vs baseline among the cases that ran.');
    expect(logged).not.toContain('filtered out');
    expect(warned).toContain('2 of 4 baseline case(s) did not run');
    expect(warned).toContain('   b\n   d@dashboard');
    expect(warned).toContain('Failing the run.');
  });

  test('filtered cases are counted per reason, not listed', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const suite = buildSuiteResult([c('a', 1)], '', 0);
    printSummary(suite, baseline, { ...none, filtered: { 'dashboard mode off (EVAL_MODES)': 1, '-t a': 2 } });
    const logged = log.mock.calls.map((a) => String(a[0]));
    expect(logged).toContain(
      "\n3 of 4 baseline case(s) filtered out by this run's configuration (1 dashboard mode off (EVAL_MODES), 2 -t a).",
    );
    expect(logged).toContain('\n✓ No regressions vs baseline among the cases that ran.');
    expect(warn).not.toHaveBeenCalled();
  });

  test('EVAL_ALLOW_MISSING=1 lists them without failing', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const suite = buildSuiteResult([c('a', 1)], '', 0);
    printSummary(suite, baseline, { ...none, missing: missingFromRun(suite.cases, baseline), allowMissing: true });
    const warned = warn.mock.calls.map((a) => String(a[0])).join('\n');
    expect(warned).toContain('   b\n   c\n   d@dashboard');
    expect(warned).toContain('EVAL_ALLOW_MISSING=1: reported, not failing the run.');
  });

  test('a full run prints nothing about coverage', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    printSummary(baseline, baseline);
    expect(log.mock.calls.map((a) => String(a[0]))).toContain('\n✓ No regressions vs baseline.');
    expect(log.mock.calls.map((a) => String(a[0])).join('\n')).not.toContain('filtered out');
    expect(warn).not.toHaveBeenCalled();
  });
});

test('a case with a skipped KPI reads partial, not passed or failed, and lists the KPI', () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const table = vi.spyOn(console, 'table').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const partial: CaseResult = { ...c('a', 1), passed: false, kpisSkipped: [{ name: 'sales ARR', reason: 'reference SQL names connection "sales"' }] };
  printSummary(buildSuiteResult([partial, c('b', 1), c('c', 0)], '', 0), null, { missing: [], filtered: {}, allowMissing: false });
  expect((table.mock.calls[0][0] as { pass: string }[]).map((r) => r.pass)).toEqual(['partial', '✓', '✗']);
  const warned = warn.mock.calls.map((a) => String(a[0])).join('\n');
  expect(warned).toContain('1 case(s) partial or errored, not passed');
  expect(warned).toContain('   a: KPI sales ARR — reference SQL names connection "sales"');
  vi.restoreAllMocks();
});

test('a case whose KPI reference query failed says the KPI errored, and reads errored when every KPI did', () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const table = vi.spyOn(console, 'table').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const failedQuery = { name: 'seats', reason: 'Query timed out', errored: true as const };
  const partial: CaseResult = { ...c('a', 1), passed: false, kpisSkipped: [failedQuery] };
  const errored: CaseResult = { ...c('b', 1), passed: false, kpisSkipped: [failedQuery], allKpisErrored: true };
  printSummary(buildSuiteResult([partial, errored], '', 0), null, { missing: [], filtered: {}, allowMissing: false });
  expect((table.mock.calls[0][0] as { pass: string }[]).map((r) => r.pass)).toEqual(['partial', 'errored']);
  expect(warn.mock.calls.map((a) => String(a[0]))).toContain('   a: KPI seats errored — Query timed out');
  vi.restoreAllMocks();
});

describe('UI overrides in the report', () => {
  test('lists each case once by what its override did, and only the lists that have cases', () => {
    expect(
      summarizeOverrides([
        { caseId: 'a', state: 'applied' },
        { caseId: 'a@dashboard', state: 'applied' },
        { caseId: 'a', state: 'applied' },
        { caseId: 'b', state: 'stale' },
        { caseId: 'c', state: 'off' },
        { caseId: 'd', state: 'invalid', error: 'prompt: too long' },
        { warning: 'UI overrides could not be read, the repo cases ran: boom' },
        { warning: 'UI overrides could not be read, the repo cases ran: boom' },
      ]),
    ).toEqual({
      applied: ['a', 'a@dashboard'],
      stale: ['b'],
      off: ['c'],
      invalid: [{ caseId: 'd', error: 'prompt: too long' }],
      warnings: ['UI overrides could not be read, the repo cases ran: boom'],
    });
    expect(summarizeOverrides([{ caseId: 'c', state: 'off' }])).toEqual({ off: ['c'] });
    expect(summarizeOverrides([])).toBeUndefined();
  });

  test('goes in the suite JSON only when there is something to say', () => {
    expect(buildSuiteResult([c('a', 1)], 't', 0)).not.toHaveProperty('overrides');
    expect(buildSuiteResult([c('a', 1)], 't', 0, { stale: ['a'] }).overrides).toEqual({ stale: ['a'] });
  });

  test('a case off in the UI is left out of the baseline, not missing', () => {
    const baseline = buildSuiteResult([c('a', 1), c('b', 1)], '', 0);
    const plain = { ...c('a', 1), routing: undefined };
    expect(coverageOf([plain], baseline, {}, {}, ['b'])).toEqual({ missing: [], filtered: { 'off in the UI': 1 }, allowMissing: false });
  });

  test('prints one line per list', () => {
    expect(overrideLines({ applied: ['a'], off: ['c', 'c@dashboard'], invalid: [{ caseId: 'd', error: 'prompt: too long' }] })).toEqual([
      'Ran with UI overrides: a',
      'Off in the UI: c, c@dashboard',
      'Overrides not applied (repo version ran): d (prompt: too long)',
    ]);
    expect(overrideLines(undefined)).toEqual([]);
  });
});
