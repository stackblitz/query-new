import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultKpiExtract,
  everyKpiErrored,
  extractKpiValue,
  gradeKpis,
  isErroredKpiWarning,
  NoReferenceWarehouseError,
  resolveKpiTruths,
  ungradedKpiWarning,
  withinTolerance,
} from './kpi';
import type { EvalTrace, KpiExpectation, ToolCall } from './types';

function trace(toolCalls: ToolCall[]): EvalTrace {
  return { runId: 'r', sessionId: 's', status: 'completed', toolCalls, finalText: '', artifacts: [], tokens: { input: 0, output: 0 }, durationMs: 0 };
}
const q = (columns: string[], rows: Record<string, unknown>[], asJson = false): ToolCall => {
  const result = { columns, rows, row_count: rows.length };
  return { name: 'query_snowflake', input: { sql: 'SELECT …' }, result: asJson ? JSON.stringify(result) : result };
};
const arr: KpiExpectation = { name: 'current total ARR', column: /^(CURRENT_)?(TOTAL_)?ARR$/i, value: 24_404_590.19, unit: 'USD' };

describe('extractKpiValue', () => {
  it('takes the last query result with a matching column, not the prose or other tools', () => {
    const t = trace([
      q(['TOTAL_ARR', 'AS_OF_DATE'], [{ TOTAL_ARR: 1, AS_OF_DATE: '2026-10-31' }]),
      q(['DIM_DATE', 'A'], [{ DIM_DATE: '2026-11-05', A: 2 }]),
      q(['AS_OF_DATE', 'total_arr'], [{ AS_OF_DATE: '2026-11-05', total_arr: 24_404_590.19 }], true),
      q(['DIM_DATE', 'A'], [{ DIM_DATE: '2026-11-06', A: 3 }]),
      { name: 'add_dashboard_widget', input: { data: [{ TOTAL_ARR: 99 }] }, result: { widget_id: 'w' } },
    ]);
    expect(extractKpiValue(t, arr)).toEqual({ value: 24_404_590.19, column: 'total_arr' });
  });

  it('reads run_sql results, and query_snowflake ones from before the rename', () => {
    const run = (name: string, total: number): ToolCall => ({ ...q(['TOTAL_ARR'], [{ TOTAL_ARR: total }]), name });
    expect(extractKpiValue(trace([run('query_snowflake', 1), run('run_sql', 2)]), arr)).toEqual({ value: 2, column: 'TOTAL_ARR' });
    expect(extractKpiValue(trace([run('run_sql', 2), run('query_snowflake', 1)]), arr)).toEqual({ value: 1, column: 'TOTAL_ARR' });
  });

  it('does not match a component column like SUBSCRIPTION_ARR', () => {
    expect(extractKpiValue(trace([q(['SUBSCRIPTION_ARR'], [{ SUBSCRIPTION_ARR: 5 }])]), arr)).toEqual({
      error: 'no run_sql result has a column matching /^(CURRENT_)?(TOTAL_)?ARR$/i',
    });
  });

  it('skips a newer multi-row result with a matching column for an earlier one-row result', () => {
    const t = trace([
      q(['TOTAL_ARR'], [{ TOTAL_ARR: 24_404_590.19 }]),
      q(['DIM_DATE', 'TOTAL_ARR'], [{ DIM_DATE: '2026-11-05', TOTAL_ARR: 24_404_590.19 }, { DIM_DATE: '2026-11-04', TOTAL_ARR: 24_400_000 }]),
    ]);
    expect(extractKpiValue(t, arr)).toEqual({ value: 24_404_590.19, column: 'TOTAL_ARR' });
  });

  it('takes the column as a "/pattern/flags" string or a plain name matched exactly, ignoring case', () => {
    const t = trace([q(['SUBSCRIPTION_ARR', 'total_arr'], [{ SUBSCRIPTION_ARR: 5, total_arr: 7 }])]);
    expect(extractKpiValue(t, { ...arr, column: '/^(CURRENT_)?(TOTAL_)?ARR$/i' })).toEqual({ value: 7, column: 'total_arr' });
    expect(extractKpiValue(t, { ...arr, column: 'TOTAL_ARR' })).toEqual({ value: 7, column: 'total_arr' });
    expect(extractKpiValue(t, { ...arr, column: 'ARR' })).toEqual({ error: 'no run_sql result has a column matching /^ARR$/i' });
  });

  it('refuses a multi-row result, a non-number, and skips error strings', () => {
    expect(extractKpiValue(trace([q(['TOTAL_ARR'], [{ TOTAL_ARR: 1 }, { TOTAL_ARR: 2 }])]), arr)).toEqual({
      error: 'last result with TOTAL_ARR has 2 rows, expected 1',
    });
    expect(extractKpiValue(trace([q(['TOTAL_ARR'], [{ TOTAL_ARR: null }])]), arr)).toEqual({ error: 'TOTAL_ARR is not a number: null' });
    const t = trace([q(['TOTAL_ARR'], [{ TOTAL_ARR: '24404590.19' }]), { name: 'query_snowflake', input: {}, result: 'Error: SQL compilation error' }]);
    expect(extractKpiValue(t, arr)).toEqual({ value: 24_404_590.19, column: 'TOTAL_ARR' });
  });
});

describe('withinTolerance', () => {
  it('defaults to a relative 1%', () => {
    expect(withinTolerance(100.9, 100, undefined)).toBe(true);
    expect(withinTolerance(101.1, 100, undefined)).toBe(false);
  });
  it('accepts either bound when both are set', () => {
    expect(withinTolerance(103, 100, { abs: 3, rel: 0.001 })).toBe(true);
    expect(withinTolerance(100.05, 100, { abs: 0, rel: 0.001 })).toBe(true);
    expect(withinTolerance(104, 100, { abs: 3, rel: 0.001 })).toBe(false);
  });
  it('uses only the bound given', () => {
    expect(withinTolerance(100.5, 100, { abs: 0.1 })).toBe(false);
    expect(withinTolerance(-99.5, -100, { rel: 0.01 })).toBe(true);
  });
});

describe('gradeKpis', () => {
  const good = trace([q(['TOTAL_ARR'], [{ TOTAL_ARR: 24_404_590.19 }])]);
  it('scores the share of KPIs within tolerance, with both figures in the detail', () => {
    const second: KpiExpectation = { name: 'customers', column: /^CUSTOMERS$/i, value: 10 };
    const g = gradeKpis([arr, second], good, [24_404_590.19, 10]);
    expect(g?.dimension).toBe('kpi');
    expect(g?.score).toBe(0.5);
    expect(g?.checks[0]).toEqual({ name: 'kpi current total ARR', passed: true, detail: 'TOTAL_ARR=24,404,590.19 USD, reference 24,404,590.19 USD' });
    expect(g?.checks[1]).toMatchObject({ name: 'kpi customers', passed: false });
    expect(g?.checks[1].detail).toContain('no run_sql result has a column matching');
  });
  it('fails a wrong figure', () => {
    expect(gradeKpis([arr], trace([q(['TOTAL_ARR'], [{ TOTAL_ARR: 25_109_187.31 }])]), [24_404_590.19])?.score).toBe(0);
  });
  describe('a ratio KPI', () => {
    const onTime: KpiExpectation = { name: 'on-time rate', column: /ON_TIME_RATE/, value: 0.894737, tolerance: { abs: 0.005 }, ratio: true };
    const rate = (v: number) => trace([q(['ON_TIME_RATE'], [{ ON_TIME_RATE: v }])]);
    it('passes the figure on the 0-1 scale', () => {
      expect(gradeKpis([onTime], rate(0.8947), [0.894737])?.checks[0]).toMatchObject({ passed: true, detail: 'ON_TIME_RATE=0.89, reference 0.89' });
    });
    it('passes the figure as a percentage, and reports the reference as one', () => {
      expect(gradeKpis([onTime], rate(89.5), [0.894737])?.checks[0]).toMatchObject({ passed: true, detail: 'ON_TIME_RATE=89.5, reference 89.47 (read as a percentage)' });
    });
    it('fails a percentage outside the tolerance scaled with it', () => {
      expect(gradeKpis([onTime], rate(88.9), [0.894737])?.score).toBe(0);
    });
    it('fails a percentage when the KPI is not marked as a ratio', () => {
      expect(gradeKpis([{ ...onTime, ratio: undefined }], rate(89.5), [0.894737])?.score).toBe(0);
    });
  });
  it('leaves a KPI without ground truth ungraded, and returns null when none is graded', () => {
    expect(gradeKpis([arr], good, [null])).toBeNull();
  });
});

describe('resolveKpiTruths', () => {
  const runReferenceSql = vi.fn<(sql: string) => Promise<Record<string, unknown>[]>>();
  const fromSql: KpiExpectation = { name: 'arr', column: /ARR/, referenceSql: { sql: 'SELECT 1 AS TOTAL_ARR', extract: (rows) => Number(rows[0]?.TOTAL_ARR) } };
  beforeEach(() => {
    runReferenceSql.mockReset();
  });
  it('uses a fixed value as is and runs reference SQL', async () => {
    runReferenceSql.mockResolvedValue([{ TOTAL_ARR: 7 }]);
    expect(await resolveKpiTruths(runReferenceSql, [arr, fromSql])).toEqual({ truths: [24_404_590.19, 7], ungraded: [] });
    expect(runReferenceSql).toHaveBeenCalledWith('SELECT 1 AS TOTAL_ARR');
  });
  it('is null, and ungraded, for reference SQL without a warehouse', async () => {
    expect(await resolveKpiTruths(null, [arr, fromSql])).toEqual({ truths: [24_404_590.19, null], ungraded: [{ name: 'arr', reason: 'no Snowflake connection' }] });
  });
  it('leaves a KPI ungraded when its reference result is not a number', async () => {
    runReferenceSql.mockResolvedValue([]);
    expect(await resolveKpiTruths(runReferenceSql, [fromSql])).toEqual({ truths: [null], ungraded: [{ name: 'arr', reason: 'reference for arr is not a number: NaN', errored: true }] });
  });
  it('leaves only the KPI whose reference query fails ungraded, and keeps the others', async () => {
    const seats: KpiExpectation = { name: 'seats', column: 'SEATS', referenceSql: { sql: 'SELECT 42 AS SEATS', connection: 'sales' } };
    runReferenceSql.mockImplementation(async (sql) => {
      if (sql === 'SELECT 42 AS SEATS') return [{ SEATS: 42 }];
      throw new NoReferenceWarehouseError('no Snowflake connection to run reference SQL on');
    });
    expect(await resolveKpiTruths(runReferenceSql, [arr, fromSql, seats])).toEqual({
      truths: [24_404_590.19, null, 42],
      ungraded: [{ name: 'arr', reason: 'no Snowflake connection to run reference SQL on' }],
    });
  });
  it('marks a KPI whose reference query fails errored, with the reason, and still resolves the others', async () => {
    const seats: KpiExpectation = { name: 'seats', column: 'SEATS', referenceSql: { sql: 'SELECT seats FROM missing_table' } };
    runReferenceSql.mockImplementation(async (sql) => {
      if (sql === 'SELECT seats FROM missing_table') throw new Error("Object 'MISSING_TABLE' does not exist");
      return [{ TOTAL_ARR: 7 }];
    });
    expect(await resolveKpiTruths(runReferenceSql, [fromSql, seats])).toEqual({
      truths: [7, null],
      ungraded: [{ name: 'seats', reason: "Object 'MISSING_TABLE' does not exist", errored: true }],
    });
  });
  it('without an extract, takes the first row\'s figure', async () => {
    runReferenceSql.mockResolvedValue([{ AS_OF: '2026-11-05', TOTAL_ARR: '7.5' }]);
    expect(await resolveKpiTruths(runReferenceSql, [{ name: 'arr', column: 'total_arr', referenceSql: { sql: 'SELECT …' } }])).toEqual({ truths: [7.5], ungraded: [] });
  });
});

describe('everyKpiErrored', () => {
  const kpis = [{}, {}];
  it('is true only when the case has KPIs and each one errored', () => {
    expect(everyKpiErrored(kpis, [{ name: 'a', reason: 'x', errored: true }, { name: 'b', reason: 'y', errored: true }])).toBe(true);
    expect(everyKpiErrored(kpis, [{ name: 'a', reason: 'x', errored: true }])).toBe(false);
    expect(everyKpiErrored(kpis, [{ name: 'a', reason: 'x', errored: true }, { name: 'b', reason: 'no Snowflake connection' }])).toBe(false);
    expect(everyKpiErrored([], [])).toBe(false);
  });
});

describe('ungradedKpiWarning / isErroredKpiWarning', () => {
  it('reads back whether the warning is of an errored KPI, whatever its reason says', () => {
    const errored = ungradedKpiWarning({ name: 'Seats', reason: 'SQL compilation error', errored: true });
    expect(errored).toBe('KPI Seats errored — SQL compilation error');
    expect(isErroredKpiWarning(errored)).toBe(true);
    expect(isErroredKpiWarning(ungradedKpiWarning({ name: 'Seats', reason: 'no Snowflake connection' }))).toBe(false);
    expect(isErroredKpiWarning(ungradedKpiWarning({ name: 'Seats', reason: 'upstream: KPI x errored — y' }))).toBe(false);
    expect(isErroredKpiWarning(ungradedKpiWarning({ name: 'Net\nseats', reason: 'timeout', errored: true }))).toBe(true);
    expect(isErroredKpiWarning('data quality not scored — no judge, and no expected facts')).toBe(false);
  });
});

describe('defaultKpiExtract', () => {
  it('reads the column matching the KPI, else the first column', () => {
    expect(defaultKpiExtract({ column: /ARR/ }, [{ AS_OF: 1, TOTAL_ARR: 7 }, { AS_OF: 2, TOTAL_ARR: 8 }])).toBe(7);
    expect(defaultKpiExtract({ column: 'MRR' }, [{ C: 3 }])).toBe(3);
    expect(defaultKpiExtract({ column: 'ARR' }, [{ A: 1, B: 2 }])).toBe(1);
  });
  it('is NaN for no rows or a non-number', () => {
    expect(defaultKpiExtract({ column: 'ARR' }, [])).toBeNaN();
    expect(defaultKpiExtract({ column: 'ARR' }, [{ ARR: null }])).toBeNaN();
  });
});
