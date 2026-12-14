import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type snowflake from 'snowflake-sdk';
import { gradeCase } from './grade';
import { gradeWithJudge } from './graders/judge';
import { runReferenceQuery } from './snowflake';
import type { EvalCase, EvalTrace } from './types';

vi.mock('./graders/judge', () => ({ gradeWithJudge: vi.fn() }));
vi.mock('./snowflake', () => ({ runReferenceQuery: vi.fn() }));

const trace: EvalTrace = {
  runId: 'r', sessionId: 's', status: 'completed', finalText: 'Current total ARR is $24.40M.', artifacts: [],
  toolCalls: [{ name: 'query_snowflake', input: { sql: 'SELECT …' }, result: { columns: ['TOTAL_ARR'], rows: [{ TOTAL_ARR: 24_404_590.19 }] } }],
  tokens: { input: 0, output: 0 }, durationMs: 0,
};
const kpiCase: EvalCase = {
  id: 'kpi-case', mode: 'dashboard', prompt: 'Add a KPI card showing our current total ARR.', judgeRubric: 'Presentation.',
  expectKpis: [{ name: 'current total ARR', column: /^TOTAL_ARR$/i, referenceSql: { sql: 'SELECT …', extract: (rows) => Number(rows[0].TOTAL_ARR) } }],
};
const conn = {} as snowflake.Connection;

describe('gradeCase with expectKpis', () => {
  beforeEach(() => {
    vi.mocked(gradeWithJudge).mockReset().mockResolvedValue({ score: 0.6, rationale: 'r', usage: { input: 1, output: 1 } });
    vi.mocked(runReferenceQuery).mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('adds a deterministic kpi dimension next to the judge', async () => {
    vi.mocked(runReferenceQuery).mockResolvedValue([{ TOTAL_ARR: 24_404_590.19 }]);
    const r = await gradeCase(kpiCase, trace, conn);
    expect(r.grades.map((g) => [g.dimension, g.score])).toEqual([['kpi', 1], ['data_quality', 0.6]]);
    expect(r.overall).toBeCloseTo(0.8);
  });

  it('scores a wrong figure 0 whatever the judge says', async () => {
    vi.mocked(gradeWithJudge).mockResolvedValue({ score: 1, rationale: 'r', usage: { input: 1, output: 1 } });
    vi.mocked(runReferenceQuery).mockResolvedValue([{ TOTAL_ARR: 25_109_187.31 }]);
    const r = await gradeCase(kpiCase, trace, conn);
    expect(r.grades.find((g) => g.dimension === 'kpi')?.score).toBe(0);
  });

  it('fails the case on a wrong figure even when the other dimensions would carry it', async () => {
    vi.mocked(gradeWithJudge).mockResolvedValue({ score: 1, rationale: 'r', usage: { input: 1, output: 1 } });
    vi.mocked(runReferenceQuery).mockResolvedValue([{ TOTAL_ARR: 25_109_187.31 }]);
    const c: EvalCase = { ...kpiCase, expectTools: { mustCall: ['query_snowflake'] }, expectWidgets: { custom: [{ name: 'any', test: () => true }] } };
    const built: EvalTrace = { ...trace, toolCalls: [...trace.toolCalls, { name: 'add_dashboard_widget', input: { type: 'kpi', query: 'SELECT …' }, result: { widget_id: 'w' } }] };
    const r = await gradeCase(c, built, conn);
    expect(r.grades.map((g) => [g.dimension, g.score])).toEqual([['tool_usage', 1], ['widgets', 1], ['kpi', 0], ['data_quality', 1]]);
    expect(r.passed).toBe(false);
    expect(r.overall).toBeLessThan(r.passThreshold);
  });

  it('fails a wrong figure even when passThreshold is below the cap margin', async () => {
    vi.mocked(gradeWithJudge).mockResolvedValue({ score: 1, rationale: 'r', usage: { input: 1, output: 1 } });
    vi.mocked(runReferenceQuery).mockResolvedValue([{ TOTAL_ARR: 25_109_187.31 }]);
    const r = await gradeCase({ ...kpiCase, passThreshold: 0 }, trace, conn);
    expect(r.overall).toBe(0);
    expect(r.passed).toBe(false);
  });

  it("doesn't run a KPI that names a connection on the harness's one warehouse", async () => {
    vi.mocked(runReferenceQuery).mockResolvedValue([{ TOTAL_ARR: 24_404_590.19 }]);
    const named: EvalCase = {
      ...kpiCase,
      expectKpis: [{ name: 'current total ARR', column: /^TOTAL_ARR$/i, referenceSql: { sql: 'SELECT …', extract: (rows) => Number(rows[0].TOTAL_ARR), connection: 'sales' } }],
    };
    const r = await gradeCase(named, trace, conn);
    expect(r.grades.map((g) => g.dimension)).toEqual(['data_quality']);
    expect(runReferenceQuery).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith('[eval] kpi-case: KPI current total ARR skipped — reference SQL names connection "sales", and the eval harness runs it on its one warehouse only');
    expect(r.kpisSkipped).toEqual([{ name: 'current total ARR', reason: 'reference SQL names connection "sales", and the eval harness runs it on its one warehouse only' }]);
  });

  it('skips only the KPI that names a connection: the rest still grade, and the case is partial, not passed', async () => {
    vi.mocked(gradeWithJudge).mockResolvedValue({ score: 1, rationale: 'r', usage: { input: 1, output: 1 } });
    const named = { name: 'sales ARR', column: /^TOTAL_ARR$/i, referenceSql: { sql: 'SELECT …', connection: 'sales' } };
    const mixed = (value: number): EvalCase => ({ ...kpiCase, passThreshold: 0, expectKpis: [{ name: 'fixed ARR', column: /^TOTAL_ARR$/i, value }, named] });

    const failing = await gradeCase(mixed(100), trace, conn);
    expect(failing.grades.find((g) => g.dimension === 'kpi')?.checks).toEqual([expect.objectContaining({ name: 'kpi fixed ARR', passed: false })]);
    expect(failing.passed).toBe(false);

    const otherwisePassing = await gradeCase(mixed(24_404_590.19), trace, conn);
    expect(otherwisePassing.grades.find((g) => g.dimension === 'kpi')?.score).toBe(1);
    expect(otherwisePassing.passed).toBe(false);
    expect(otherwisePassing.kpisSkipped?.map((k) => k.name)).toEqual(['sales ARR']);
    expect(runReferenceQuery).not.toHaveBeenCalled();
  });

  it('skips the KPI, not the case, without Snowflake or when the reference query fails, and reads partial', async () => {
    const offline = await gradeCase(kpiCase, trace, null);
    expect(offline.grades.map((g) => g.dimension)).toEqual(['data_quality']);
    expect(offline).toMatchObject({ passed: false, kpisSkipped: [{ name: 'current total ARR', reason: 'no Snowflake connection' }] });
    expect(offline.kpisSkipped?.[0].errored).toBeUndefined();
    expect(offline.allKpisErrored).toBeUndefined();
    vi.mocked(runReferenceQuery).mockRejectedValue(new Error('SQL compilation error'));
    expect((await gradeCase(kpiCase, trace, conn)).grades.map((g) => g.dimension)).toEqual(['data_quality']);
    expect(console.warn).toHaveBeenCalledWith('[eval] kpi-case: KPI current total ARR errored — SQL compilation error');
  });

  describe('one KPI whose reference query fails next to one that runs', () => {
    const twoKpis: EvalCase = {
      ...kpiCase,
      expectKpis: [
        { name: 'current total ARR', column: /^TOTAL_ARR$/i, referenceSql: { sql: 'SELECT total_arr', extract: (rows) => Number(rows[0].TOTAL_ARR) } },
        { name: 'seats', column: /^SEATS$/i, referenceSql: { sql: 'SELECT seats FROM missing_table', extract: (rows) => Number(rows[0].SEATS) } },
      ],
    };
    beforeEach(() => {
      vi.mocked(gradeWithJudge).mockResolvedValue({ score: 1, rationale: 'r', usage: { input: 1, output: 1 } });
    });

    it('marks only the failing KPI errored, with the reason, grades the other, and reads partial, not passed', async () => {
      vi.mocked(runReferenceQuery).mockImplementation(async (_c, sql) => {
        if (sql.includes('missing_table')) throw new Error("Object 'MISSING_TABLE' does not exist");
        return [{ TOTAL_ARR: 24_404_590.19 }];
      });
      const r = await gradeCase(twoKpis, trace, conn);
      expect(r.grades.find((g) => g.dimension === 'kpi')).toMatchObject({ score: 1, checks: [expect.objectContaining({ name: 'kpi current total ARR', passed: true })] });
      expect(r.passed).toBe(false);
      expect(r.kpisSkipped).toEqual([{ name: 'seats', reason: "Object 'MISSING_TABLE' does not exist", errored: true }]);
      expect(r.allKpisErrored).toBeUndefined();
      expect(console.warn).toHaveBeenCalledWith("[eval] kpi-case: KPI seats errored — Object 'MISSING_TABLE' does not exist");
    });

    it('errors the case when every KPI errored', async () => {
      vi.mocked(runReferenceQuery).mockRejectedValue(new Error('Query timed out'));
      const r = await gradeCase(twoKpis, trace, conn);
      expect(r.grades.map((g) => g.dimension)).toEqual(['data_quality']);
      expect(r).toMatchObject({ passed: false, allKpisErrored: true });
      expect(r.kpisSkipped?.map((k) => [k.name, k.errored])).toEqual([['current total ARR', true], ['seats', true]]);
    });

    it('is partial, not errored, when the KPI that did not error was skipped for naming a connection', async () => {
      vi.mocked(runReferenceQuery).mockRejectedValue(new Error('Query timed out'));
      const named: EvalCase = { ...twoKpis, expectKpis: [{ name: 'current total ARR', column: /^TOTAL_ARR$/i, referenceSql: { sql: 'SELECT total_arr', connection: 'sales' } }, twoKpis.expectKpis![1]] };
      const r = await gradeCase(named, trace, conn);
      expect(r.allKpisErrored).toBeUndefined();
      expect(r.kpisSkipped?.map((k) => [k.name, k.errored])).toEqual([['current total ARR', undefined], ['seats', true]]);
    });
  });
});
