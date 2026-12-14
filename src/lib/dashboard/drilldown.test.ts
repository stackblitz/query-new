import { describe, it, expect } from 'vitest';
import { buildDrilldownSeedMessage, buildSeedArtifact, resolveDashboardSql } from './drilldown';
import { dashboardWidgets, dashboards } from '@/lib/db/schema';
import { validateReadOnlyQuery } from '@/lib/warehouse/adapters/snowflake/queries';

type DashboardRow = typeof dashboards.$inferSelect;
type WidgetRow = typeof dashboardWidgets.$inferSelect;

// Fixed clock so a default preset resolves the same on every run.
const NOW = new Date('2026-03-15T12:00:00Z');
const PINNED = { preset: 'custom', start: '2025-01-01', end: '2025-12-31' };

function dashboard(filterValues: Record<string, unknown>, filterDefinitions: unknown[] = []): DashboardRow {
  return { filterValues, filterDefinitions } as unknown as DashboardRow;
}

describe('resolveDashboardSql', () => {
  it("leaves a placeholder the widget doesn't declare in query_params", () => {
    expect(resolveDashboardSql('SELECT :region', null, dashboard({ region: 'US' }), undefined, NOW)).toBe('SELECT :region');
    expect(resolveDashboardSql('SELECT :region', {}, dashboard({ region: 'US' }), undefined, NOW)).toBe('SELECT :region');
  });

  it('inlines literals in the same format as before', () => {
    const sql = resolveDashboardSql(
      'WHERE r = :region AND n = :n AND f = :flag AND x = :missing AND y = :unset AND z = :other',
      { region: 'region', n: 'n', flag: 'flag', missing: 'missing', unset: 'unset' },
      dashboard({ region: "O'Hare", n: 3, flag: true, unset: null }),
      undefined,
      NOW,
    );
    expect(sql).toBe("WHERE r = 'O''Hare' AND n = 3 AND f = TRUE AND x = NULL AND y = NULL AND z = :other");
  });

  it('escapes a backslash so a value cannot close the literal early', () => {
    const d = dashboard({ range_preset: 'custom', range_start: "x\\' OR 1=1 --", range_end: '2026-01-31' });
    expect(resolveDashboardSql('WHERE d >= :range_start', null, d, undefined, NOW)).toBe("WHERE d >= 'x\\\\'' OR 1=1 --'");
  });

  it('doubles backslashes, which Snowflake reads as escapes in a literal', () => {
    expect(resolveDashboardSql('WHERE p = :path', { path: 'path' }, dashboard({ path: 'C:\\' }), undefined, NOW)).toBe("WHERE p = 'C:\\\\'");
  });

  it('keeps a filter value that tries to close its literal inside it', () => {
    const sql = resolveDashboardSql(
      'SELECT * FROM t WHERE r = :region',
      { region: 'region' },
      dashboard({ region: "\\'; DELETE FROM t; --" }),
      undefined,
      NOW,
    );
    expect(sql).toBe("SELECT * FROM t WHERE r = '\\\\''; DELETE FROM t; --'");
    // Read the way Snowflake reads it, the DELETE stays inside the literal.
    expect(validateReadOnlyQuery(sql)).toBe(true);
  });

  it('keeps a trailing-backslash value from swallowing the next literal', () => {
    const sql = resolveDashboardSql(
      'SELECT * FROM t WHERE a = :a AND b = :b',
      { a: 'a', b: 'b' },
      dashboard({ a: 'x\\', b: ' OR 1=1; DROP TABLE t; --' }),
      undefined,
      NOW,
    );
    expect(sql).toBe("SELECT * FROM t WHERE a = 'x\\\\' AND b = ' OR 1=1; DROP TABLE t; --'");
    expect(validateReadOnlyQuery(sql)).toBe(true);
  });

  it('escapes every element of an array value', () => {
    expect(resolveDashboardSql('r IN (:region)', { region: 'region' }, dashboard({ region: ['a\\', "b'"] }), undefined, NOW)).toBe(
      "r IN ('a\\\\', 'b''')",
    );
  });

  it('expands arrays, and empty multi_select falls back to possible_values', () => {
    expect(resolveDashboardSql('r IN (:region)', { region: 'region' }, dashboard({ region: ['EU', 'US'] }), undefined, NOW)).toBe(
      "r IN ('EU', 'US')",
    );
    expect(
      resolveDashboardSql(
        'r IN (:region)',
        { region: 'region' },
        dashboard({ region: [] }, [{ type: 'multi_select', param_name: 'region', possible_values: ['A', 'B'] }]),
        undefined,
        NOW,
      ),
    ).toBe("r IN ('A', 'B')");
    expect(resolveDashboardSql('r IN (:region)', { region: 'region' }, dashboard({ region: [] }), undefined, NOW)).toBe('r IN (NULL)');
  });

  it('leaves variant paths, casts, strings and comments alone, like parameterizeQuery', () => {
    const params = { region: 'region' };
    const d = dashboard({ region: 'US' });
    expect(resolveDashboardSql('SELECT payload:region FROM t WHERE r = :region', params, d, undefined, NOW)).toBe(
      "SELECT payload:region FROM t WHERE r = 'US'",
    );
    expect(resolveDashboardSql("SELECT col::region, ':region' -- :region\nWHERE r = :region", params, d, undefined, NOW)).toBe(
      "SELECT col::region, ':region' -- :region\nWHERE r = 'US'",
    );
  });

  it('binds the stored dashboard range without the widget declaring it', () => {
    const d = dashboard({ range_preset: 'custom', range_start: '2026-01-01', range_end: '2026-01-31' });
    expect(resolveDashboardSql('WHERE d BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end)', null, d, undefined, NOW)).toBe(
      "WHERE d BETWEEN TO_DATE('2026-01-01') AND TO_DATE('2026-01-31')",
    );
  });

  it('resolves the default preset when the dashboard stores no range, as a refresh does', () => {
    const sql = 'WHERE d BETWEEN :range_start AND :range_end';
    // Default preset "Last month", ending on the last complete day.
    expect(resolveDashboardSql(sql, {}, dashboard({}), undefined, NOW)).toBe("WHERE d BETWEEN '2026-02-15' AND '2026-03-14'");
  });

  it("binds a widget's pinned time range over the dashboard's", () => {
    const d = dashboard({ range_start: '2026-01-01', range_end: '2026-01-31' });
    expect(resolveDashboardSql('WHERE d BETWEEN :range_start AND :range_end', null, d, PINNED, NOW)).toBe(
      "WHERE d BETWEEN '2025-01-01' AND '2025-12-31'",
    );
  });

  it('binds the range alongside the widget query_params', () => {
    const d = dashboard({ region: 'US', range_start: '2026-01-01', range_end: '2026-01-31' });
    expect(resolveDashboardSql('WHERE r = :region AND d >= :range_start', { region: 'region' }, d, undefined, NOW)).toBe(
      "WHERE r = 'US' AND d >= '2026-01-01'",
    );
  });

  it('binds keyword-glued placeholders and ignores Object.prototype names', () => {
    expect(
      resolveDashboardSql('WHERE d BETWEEN:a AND:b AND c = :constructor', { a: 'a', b: 'b' }, dashboard({ a: 1, b: 2 }), undefined, NOW),
    ).toBe('WHERE d BETWEEN 1 AND 2 AND c = :constructor');
  });
});

describe('buildSeedArtifact', () => {
  const SQL = "SELECT month, arr FROM t WHERE region = 'US'";
  const widget = (over: Partial<WidgetRow>): WidgetRow =>
    ({ type: 'chart', title: 'ARR', config: { type: 'bar', data: [{ MONTH: 'Jan', ARR: 1 }], xAxis: 'MONTH', yAxis: 'ARR' }, ...over }) as WidgetRow;

  it('carries the SQL as run with the filters, re-runnable at the agent row cap', () => {
    expect(buildSeedArtifact(widget({}), 's1', 'm1', SQL)).toMatchObject({ query: SQL, queryParams: { limit: 1000 } });
  });

  it('carries the SQL for a table widget', () => {
    const table = widget({ type: 'table', config: { columns: ['MONTH'], rows: [] } });
    expect(buildSeedArtifact(table, 's1', 'm1', SQL)).toMatchObject({ type: 'table', query: SQL });
  });

  it('leaves a KPI without SQL', () => {
    const kpi = widget({ type: 'kpi', config: { value: 1, label: 'ARR' } });
    expect(buildSeedArtifact(kpi, 's1', 'm1', SQL)).not.toHaveProperty('query');
  });

  it('leaves SQL with a placeholder nothing fills out', () => {
    const seed = buildSeedArtifact(widget({}), 's1', 'm1', 'SELECT * FROM t WHERE r = :undeclared');
    expect(seed).not.toHaveProperty('query');
  });

  it('carries the SQL of a range-bound widget once resolveDashboardSql has bound the range', () => {
    const d = dashboard({ range_preset: 'custom', range_start: '2026-01-01', range_end: '2026-01-31' });
    const resolved = resolveDashboardSql('SELECT month, arr FROM t WHERE d BETWEEN :range_start AND :range_end', null, d, undefined, NOW);
    expect(buildSeedArtifact(widget({}), 's1', 'm1', resolved)).toMatchObject({
      query: "SELECT month, arr FROM t WHERE d BETWEEN '2026-01-01' AND '2026-01-31'",
    });
  });

  it('keeps casts and variant paths, which are not placeholders', () => {
    const sql = 'SELECT payload:region, d::date FROM t';
    expect(buildSeedArtifact(widget({}), 's1', 'm1', sql)).toMatchObject({ query: sql });
  });

  it('leaves a granular chart, whose rows come from each grain\'s own query, without SQL', () => {
    const granular = widget({
      config: {
        type: 'bar', data: [], xAxis: 'DAY', yAxis: 'N',
        granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: 'SELECT day, n FROM t' }] },
      },
    });
    expect(buildSeedArtifact(granular, 's1', 'm1', SQL)).not.toHaveProperty('query');
  });

  it('leaves a chart with an aggregate, whose figures a re-run would not refresh, without SQL', () => {
    const withAggregate = widget({
      config: {
        type: 'bar', data: [], xAxis: 'MONTH', yAxis: 'ARR',
        aggregate: { label: 'Total', query: 'SELECT SUM(arr) AS ARR FROM t', values: { ARR: 3 } },
      },
    });
    expect(buildSeedArtifact(withAggregate, 's1', 'm1', SQL)).not.toHaveProperty('query');
  });
});

describe('buildDrilldownSeedMessage', () => {
  const chart = (config: Record<string, unknown> = {}): WidgetRow =>
    ({ type: 'chart', title: 'ARR', query: 'SELECT 1', queryParams: null, config: { type: 'bar', data: [], ...config } }) as unknown as WidgetRow;
  const appliedFilters = (message: string) =>
    JSON.parse(message.split('<summary>Applied dashboard filters</summary>')[1].split('```json\n')[1].split('\n```')[0]);
  const D = { ...dashboard({ range_preset: '3m', range_start: '2026-01-01', range_end: '2026-01-31' }), title: 'D' };

  it('shows the default-preset range it bound when the dashboard stores none', () => {
    const message = buildDrilldownSeedMessage({ ...dashboard({ region: 'US' }), title: 'D' }, chart(), 'SELECT 1', NOW);
    expect(appliedFilters(message).filter_values).toMatchObject({ region: 'US', range_start: '2026-02-15', range_end: '2026-03-14' });
  });

  it("shows a chart's pinned window instead of the dashboard's range", () => {
    const message = buildDrilldownSeedMessage(D, chart({ timeRange: PINNED }), 'SELECT 1', NOW);
    expect(appliedFilters(message).filter_values).toMatchObject({ range_start: '2025-01-01', range_end: '2025-12-31' });
  });

  it("shows a chart's pinned preset instead of the dashboard's", () => {
    const message = buildDrilldownSeedMessage(D, chart({ timeRange: PINNED }), 'SELECT 1', NOW);
    expect(appliedFilters(message).filter_values.range_preset).toBe('custom');
  });
});

// W.8: the drill-down chat's chart re-runs on the widget's connection.
describe('buildSeedArtifact connection', () => {
  const widget = { type: 'chart', title: 'ARR', config: { type: 'bar', data: [{ MONTH: 'Jan', ARR: 1 }], xAxis: 'MONTH', yAxis: 'ARR' }, query: 'SELECT month, arr FROM t', queryParams: null, dataSource: null, connectionId: 'finance' } as unknown as WidgetRow;

  it("carries the widget's connection with its SQL", () => {
    expect(buildSeedArtifact(widget, 's1', 'm1', 'SELECT month, arr FROM t')).toMatchObject({ query: 'SELECT month, arr FROM t', connectionId: 'finance' });
  });

  // As refresh reads it (widgetSqlSource).
  it("carries a 'sql' source's own connection over the column's", () => {
    const sql = { ...widget, query: null, dataSource: { kind: 'sql', connectionId: 'ops', query: 'SELECT month, arr FROM t' } } as unknown as WidgetRow;
    expect(buildSeedArtifact(sql, 's1', 'm1', 'SELECT month, arr FROM t')).toMatchObject({ connectionId: 'ops' });
  });
});
