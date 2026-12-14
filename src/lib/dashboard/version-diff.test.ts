import { describe, expect, it } from 'vitest';
import type { ChartConfig, DashboardSnapshot, DashboardWidget } from '@/types';
import { diffDashboardSnapshots, type SnapshotFieldDiff } from './version-diff';

function widget(overrides: Partial<DashboardWidget> = {}): DashboardWidget {
  return {
    id: 'w1',
    dashboard_id: 'd1',
    type: 'kpi',
    title: 'Users',
    config: { label: 'Users', value: 3 },
    position: { x: 0, y: 0, w: 3, h: 2 },
    dataset_id: null,
    query: 'select count(*)\nfrom users',
    query_params: null,
    data_source: null,
    sort_order: 0,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function snapshot(widgets: DashboardWidget[], dashboard: Partial<DashboardSnapshot['dashboard']> = {}): DashboardSnapshot {
  return {
    schema_version: 1,
    dashboard: {
      title: 'Revenue',
      description: null,
      layout_config: { columns: 12, rowHeight: 80 },
      filter_definitions: [],
      filter_values: {},
      thumbnail: null,
      ...dashboard,
    },
    widgets,
  };
}

const lines = (field: SnapshotFieldDiff | undefined) => field?.hunks.flatMap((h) => h.lines).filter((l) => l.kind !== 'context');
const field = (fields: SnapshotFieldDiff[], label: string) => fields.find((f) => f.label === label);

describe('diffDashboardSnapshots', () => {
  it('reports nothing for identical snapshots', () => {
    expect(diffDashboardSnapshots(snapshot([widget()]), snapshot([widget()]))).toEqual({ dashboard: [], widgets: [] });
  });

  it('ignores a refresh of KPI values', () => {
    const kpi = (value: number, comparisonValue: number) => widget({ config: { label: 'Users', value, comparisonValue } });
    expect(diffDashboardSnapshots(snapshot([kpi(3, 2)]), snapshot([kpi(9, 7)])).widgets).toEqual([]);
  });

  // A metric reduces a source's rows to the value alone; a refresh never writes its comparison.
  const metricKpi = (value: number, comparisonValue: number) =>
    widget({ config: { label: 'Users', value, comparisonValue, metric: { aggregation: 'count' } } });

  it("ignores a refresh of a metric KPI's value", () => {
    expect(diffDashboardSnapshots(snapshot([metricKpi(3, 2)]), snapshot([metricKpi(9, 2)])).widgets).toEqual([]);
  });

  it("shows an edit to a metric KPI's comparison value", () => {
    const settings = field(diffDashboardSnapshots(snapshot([metricKpi(3, 2)]), snapshot([metricKpi(3, 5)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '  "comparisonValue": 2,' },
      { kind: 'add', text: '  "comparisonValue": 5,' },
    ]);
  });

  it('ignores a refresh of chart rows, grain rows and aggregate figures', () => {
    const chart = (rows: number, total: number): DashboardWidget => widget({
      id: 'c1',
      type: 'chart',
      config: {
        type: 'bar', xAxis: 'day', yAxis: 'n', data: [{ day: '2026-11-01', n: rows }],
        granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [{ n: rows }], query: 'select 1' }] },
        aggregate: { label: 'Total', query: 'select 2', values: { n: total } },
      } satisfies ChartConfig,
    });
    expect(diffDashboardSnapshots(snapshot([chart(1, 10)]), snapshot([chart(5, 50)])).widgets).toEqual([]);
  });

  it('shows edited rows of a grain without a query as a settings change', () => {
    const chart = (n: number): DashboardWidget => widget({
      type: 'chart',
      config: {
        type: 'bar', xAxis: 'day', yAxis: 'n', data: [],
        granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [{ n }] }] },
      } satisfies ChartConfig,
    });
    const fields = diffDashboardSnapshots(snapshot([chart(1)]), snapshot([chart(2)])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['Settings']);
    expect(lines(fields[0])).toEqual([
      { kind: 'remove', text: '            "n": 1' },
      { kind: 'add', text: '            "n": 2' },
    ]);
  });

  it('shows edited values of an aggregate without a query as a settings change', () => {
    const chart = (n: number): DashboardWidget => widget({
      type: 'chart',
      config: { type: 'bar', xAxis: 'day', yAxis: 'n', data: [], aggregate: { label: 'Total', values: { n } } } satisfies ChartConfig,
    });
    const fields = diffDashboardSnapshots(snapshot([chart(10)]), snapshot([chart(20)])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['Settings']);
    expect(lines(fields[0])).toEqual([
      { kind: 'remove', text: '      "n": 10' },
      { kind: 'add', text: '      "n": 20' },
    ]);
  });

  // Rows below are written in jsonb's key order (shorter keys first), as stored.
  const table = (columns: string[], rows: Record<string, unknown>[]) => widget({ id: 't1', type: 'table', config: { columns, rows } });

  it('ignores a refresh of table rows', () => {
    expect(diffDashboardSnapshots(snapshot([table(['a'], [{ a: 1 }])]), snapshot([table(['a'], [{ a: 2 }, { a: 3 }])])).widgets).toEqual([]);
  });

  it('ignores a refresh that adds a result column the table does not show', () => {
    const before = table(['a', 'b'], [{ a: 1, b: 2 }]);
    const after = table(['a', 'b'], [{ a: 1, b: 2, c: 3 }]);
    expect(diffDashboardSnapshots(snapshot([before]), snapshot([after])).widgets).toEqual([]);
  });

  it('ignores a refresh that drops a shown column', () => {
    const before = table(['name', 'id', 'email'], [{ id: 1, name: 'Ann', email: 'a@x.io' }]);
    const after = table(['name', 'id'], [{ id: 1, name: 'Ann' }]);
    expect(diffDashboardSnapshots(snapshot([before]), snapshot([after])).widgets).toEqual([]);
  });

  it('ignores a refresh that falls back to all result columns when none of the shown ones remain', () => {
    const before = table(['y', 'x'], [{ x: 1, y: 2 }]);
    const after = table(['name', 'id'], [{ id: 1, name: 'Ann' }]);
    expect(diffDashboardSnapshots(snapshot([before]), snapshot([after])).widgets).toEqual([]);
  });

  it('ignores columns a refresh would undo after a restore', () => {
    const live = table(['a', 'c'], [{ a: 1, c: 3 }]);
    const older = table(['a', 'b', 'c'], [{ a: 1, b: 2, c: 3 }]);
    expect(diffDashboardSnapshots(snapshot([live]), snapshot([older])).widgets).toEqual([]);
  });

  it("ignores a table's columns when it has no rows to compare them with", () => {
    expect(diffDashboardSnapshots(snapshot([table([], [])]), snapshot([table(['a', 'b'], [])])).widgets).toEqual([]);
  });

  it('shows a column the author hid from a table', () => {
    const rows = [{ a: 1, b: 2, c: 3 }];
    const settings = field(diffDashboardSnapshots(snapshot([table(['a', 'b', 'c'], rows)]), snapshot([table(['a', 'c'], rows)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([{ kind: 'remove', text: '    "b",' }]);
  });

  it("shows a reorder of a table's columns", () => {
    const rows = [{ a: 1, b: 2 }];
    const settings = field(diffDashboardSnapshots(snapshot([table(['a', 'b'], rows)]), snapshot([table(['b', 'a'], rows)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '    "a",' },
      { kind: 'remove', text: '    "b"' },
      { kind: 'add', text: '    "b",' },
      { kind: 'add', text: '    "a"' },
    ]);
  });

  it('shows a column the author added to a table that shows a subset', () => {
    const rows = [{ name: 'Ann', email: 'a@x.io' }];
    const settings = field(diffDashboardSnapshots(snapshot([table(['name'], rows)]), snapshot([table(['name', 'email'], rows)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '    "name"' },
      { kind: 'add', text: '    "name",' },
      { kind: 'add', text: '    "email"' },
    ]);
  });

  // Inline-data widgets have no query or data source, so a refresh skips them: their rows and figures are authored.
  const inline = (overrides: Partial<DashboardWidget>) => widget({ query: null, ...overrides });

  it("shows an edit to an inline KPI's value", () => {
    const kpi = (value: number) => inline({ config: { label: 'Users', value } });
    const settings = field(diffDashboardSnapshots(snapshot([kpi(3)]), snapshot([kpi(4)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '  "value": 3' },
      { kind: 'add', text: '  "value": 4' },
    ]);
  });

  it("shows an edit to an inline chart's rows", () => {
    const chart = (n: number) => inline({ type: 'chart', config: { type: 'bar', xAxis: 'day', yAxis: 'n', data: [{ day: 'x', n }] } });
    const settings = field(diffDashboardSnapshots(snapshot([chart(1)]), snapshot([chart(2)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '      "n": 1' },
      { kind: 'add', text: '      "n": 2' },
    ]);
  });

  it("shows an edit to an inline table's rows", () => {
    const rowsTable = (a: number) => inline({ id: 't1', type: 'table', config: { columns: ['a'], rows: [{ a }] } });
    const settings = field(diffDashboardSnapshots(snapshot([rowsTable(1)]), snapshot([rowsTable(2)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '      "a": 1' },
      { kind: 'add', text: '      "a": 2' },
    ]);
  });

  it("shows an edit to an inline table's columns when it has no rows", () => {
    const cols = (columns: string[]) => inline({ id: 't1', type: 'table', config: { columns, rows: [] } });
    const settings = field(diffDashboardSnapshots(snapshot([cols(['a'])]), snapshot([cols(['a', 'b'])])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '    "a"' },
      { kind: 'add', text: '    "a",' },
      { kind: 'add', text: '    "b"' },
    ]);
  });

  it("shows an edit to the rows of a grain that has no query", () => {
    const chart = (n: number) => widget({
      type: 'chart',
      config: {
        type: 'bar', xAxis: 'day', yAxis: 'n', data: [],
        granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [{ n: 1 }], query: 'select 1' }, { key: 'week', label: 'Weekly', data: [{ n }] }] },
      },
    });
    const settings = field(diffDashboardSnapshots(snapshot([chart(1)]), snapshot([chart(2)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '            "n": 1' },
      { kind: 'add', text: '            "n": 2' },
    ]);
  });

  it("shows an edit to an aggregate figure that no refresh recomputes", () => {
    const chart = (n: number) => inline({ type: 'chart', config: { type: 'bar', xAxis: 'day', yAxis: 'n', data: [], aggregate: { label: 'Total', query: 'select 2', values: { n } } } });
    const settings = field(diffDashboardSnapshots(snapshot([chart(1)]), snapshot([chart(2)])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '      "n": 1' },
      { kind: 'add', text: '      "n": 2' },
    ]);
  });

  it('ignores the top-level rows of a granular chart, which render from the active grain', () => {
    const chart = (n: number) => inline({
      type: 'chart',
      config: { type: 'bar', xAxis: 'day', yAxis: 'n', data: [{ n }], granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [] }] } },
    });
    expect(diffDashboardSnapshots(snapshot([chart(1)]), snapshot([chart(2)])).widgets).toEqual([]);
  });

  it("shows a change to a table's search column", () => {
    const searchTable = (searchColumn: string) => widget({ id: 't1', type: 'table', config: { columns: ['a', 'b'], rows: [], searchColumn } });
    const fields = diffDashboardSnapshots(snapshot([searchTable('a')]), snapshot([searchTable('b')])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['Settings']);
  });

  it('diffs a changed query line by line', () => {
    const diff = diffDashboardSnapshots(
      snapshot([widget()]),
      snapshot([widget({ query: 'select count(*)\nfrom active_users' })]),
    );
    expect(diff.widgets).toHaveLength(1);
    expect(diff.widgets[0]).toMatchObject({ id: 'w1', title: 'Users', status: 'changed' });
    expect(diff.widgets[0].fields.map((f) => f.label)).toEqual(['SQL']);
    expect(lines(field(diff.widgets[0].fields, 'SQL'))).toEqual([
      { kind: 'remove', text: 'from users' },
      { kind: 'add', text: 'from active_users' },
    ]);
  });

  it("reads a widget's SQL from its data source ahead of the legacy column", () => {
    const before = widget({ query: 'select stale', data_source: { kind: 'snowflake', query: 'select 1' } });
    const after = widget({ query: 'select stale', data_source: { kind: 'snowflake', query: 'select 2' } });
    const fields = diffDashboardSnapshots(snapshot([before]), snapshot([after])).widgets[0].fields;
    expect(lines(field(fields, 'SQL'))).toEqual([
      { kind: 'remove', text: 'select 1' },
      { kind: 'add', text: 'select 2' },
    ]);
  });

  // A stored 'sql' source (W.8) is read as refresh reads it.
  it("reads a 'sql' source's SQL and filter parameters", () => {
    const before = widget({ query: null, data_source: { kind: 'sql', connectionId: 'finance', query: 'select 1' } });
    const after = widget({ query: null, data_source: { kind: 'sql', connectionId: 'finance', query: 'select 2', queryParams: { region: 'region' } } });
    const fields = diffDashboardSnapshots(snapshot([before]), snapshot([after])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['SQL', 'Filter parameters']);
    expect(lines(field(fields, 'SQL'))).toEqual([
      { kind: 'remove', text: 'select 1' },
      { kind: 'add', text: 'select 2' },
    ]);
  });

  it("names each grain's and the aggregate's SQL by its label", () => {
    const chart = (grain: string, aggregate: string): DashboardWidget => widget({
      type: 'chart',
      config: {
        type: 'line', xAxis: 'week', yAxis: 'n', data: [],
        granularity: { active: 'week', options: [{ key: 'week', label: 'Weekly', data: [], query: grain }] },
        aggregate: { label: 'Period total', query: aggregate },
      },
    });
    const fields = diffDashboardSnapshots(snapshot([chart('select w1', 'select a1')]), snapshot([chart('select w2', 'select a2')])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['SQL (Weekly)', 'SQL (Period total)']);
  });

  it('reports every SQL change when grains and the aggregate share a label', () => {
    const chart = (n: number): DashboardWidget => widget({
      type: 'chart',
      config: {
        type: 'line', xAxis: 'week', yAxis: 'n', data: [],
        granularity: {
          active: 'week',
          options: [
            { key: 'week', label: 'Weekly', data: [], query: `select week ${n}` },
            { key: 'iso_week', label: 'Weekly', data: [], query: `select iso_week ${n}` },
          ],
        },
        aggregate: { label: 'Weekly', query: `select total ${n}` },
      },
    });
    const fields = diffDashboardSnapshots(snapshot([chart(1)]), snapshot([chart(2)])).widgets[0].fields;
    expect(fields.map((f) => [f.key, f.label])).toEqual([
      ['sql:grain:week', 'SQL (Weekly)'],
      ['sql:grain:iso_week', 'SQL (Weekly)'],
      ['sql:aggregate', 'SQL (Weekly)'],
    ]);
  });

  it('diffs a legacy chart snapshot whose granularity has no options', () => {
    const legacy = (type: ChartConfig['type']) => widget({
      type: 'chart',
      config: { type, xAxis: 'day', yAxis: 'n', data: [], granularity: { active: 'day' } } as unknown as ChartConfig,
    });
    const fields = diffDashboardSnapshots(snapshot([legacy('bar')]), snapshot([legacy('line')])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['Settings']);
  });

  it('shows a settings change without the rows or SQL in it', () => {
    const chart = (type: ChartConfig['type']): DashboardWidget => widget({
      type: 'chart',
      config: { type, xAxis: 'day', yAxis: 'n', data: [{ day: 'x', n: 1 }], aggregate: { label: 'Total', query: 'select 2' } },
    });
    const settings = field(diffDashboardSnapshots(snapshot([chart('bar')]), snapshot([chart('line')])).widgets[0].fields, 'Settings');
    expect(lines(settings)).toEqual([
      { kind: 'remove', text: '  "type": "bar",' },
      { kind: 'add', text: '  "type": "line",' },
    ]);
    const text = JSON.stringify(settings);
    expect(text).not.toContain('select 2');
    expect(text).not.toContain('"data"');
  });

  it('reports a moved widget as a position change', () => {
    const fields = diffDashboardSnapshots(
      snapshot([widget()]),
      snapshot([widget({ position: { x: 3, y: 0, w: 3, h: 2 } })]),
    ).widgets[0].fields;
    expect(lines(field(fields, 'Position'))).toEqual([
      { kind: 'remove', text: 'column 0, row 0, 3 wide × 2 high' },
      { kind: 'add', text: 'column 3, row 0, 3 wide × 2 high' },
    ]);
  });

  it("diffs a tool widget's data source", () => {
    const tool = (days: number) => widget({ query: null, data_source: { kind: 'tool', tool: 'get_cloud_spend', args: { days } } });
    const fields = diffDashboardSnapshots(snapshot([tool(7)]), snapshot([tool(30)])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['Data source']);
  });

  it('lists added widgets by sort order, then removed ones', () => {
    const diff = diffDashboardSnapshots(
      snapshot([widget({ id: 'gone', title: 'Old', sort_order: 0 }), widget({ id: 'kept', sort_order: 1 })]),
      snapshot([
        widget({ id: 'new-b', title: 'B', sort_order: 2 }),
        widget({ id: 'kept', sort_order: 1 }),
        widget({ id: 'new-a', title: 'A', sort_order: 0 }),
      ]),
    );
    expect(diff.widgets.map((w) => [w.id, w.status])).toEqual([
      ['new-a', 'added'],
      ['new-b', 'added'],
      ['gone', 'removed'],
    ]);
  });

  it('shows a drag reorder of widgets as a widget order change', () => {
    const a = (sort_order: number) => widget({ id: 'a', title: 'A', sort_order });
    const b = (sort_order: number) => widget({ id: 'b', title: 'B', sort_order });
    const diff = diffDashboardSnapshots(snapshot([a(0), b(1)]), snapshot([a(1), b(0)]));
    expect(diff.widgets).toEqual([]);
    expect(diff.dashboard.map((f) => f.label)).toEqual(['Widget order']);
    expect(field(diff.dashboard, 'Widget order')?.hunks.flatMap((h) => h.lines)).toEqual([
      { kind: 'remove', text: 'A' },
      { kind: 'context', text: 'B' },
      { kind: 'add', text: 'A' },
    ]);
  });

  it('ignores renumbered sort orders that keep the widgets in the same order', () => {
    const diff = diffDashboardSnapshots(
      snapshot([widget({ id: 'a', sort_order: 0 }), widget({ id: 'b', sort_order: 1 })]),
      snapshot([widget({ id: 'new', title: 'New', sort_order: 0 }), widget({ id: 'a', sort_order: 1 }), widget({ id: 'b', sort_order: 2 })]),
    );
    expect(diff.dashboard).toEqual([]);
  });

  it("names the widgets in a widget order change by the compared version's titles", () => {
    const diff = diffDashboardSnapshots(
      snapshot([widget({ id: 'a', title: 'A', sort_order: 0 }), widget({ id: 'b', title: 'B', sort_order: 1 })]),
      snapshot([widget({ id: 'a', title: 'A2', sort_order: 1 }), widget({ id: 'b', title: null, type: 'kpi', sort_order: 0 })]),
    );
    expect(field(diff.dashboard, 'Widget order')?.hunks.flatMap((h) => h.lines)).toEqual([
      { kind: 'remove', text: 'A2' },
      { kind: 'context', text: 'Untitled kpi' },
      { kind: 'add', text: 'A2' },
    ]);
  });

  it('breaks sort order ties by creation time, as the grid does', () => {
    const a = widget({ id: 'z', title: 'Z', sort_order: 0, created_at: '2026-11-01T00:00:00.000Z' });
    const b = widget({ id: 'a', title: 'A', sort_order: 0, created_at: '2026-11-02T00:00:00.000Z' });
    const diff = diffDashboardSnapshots(snapshot([a, b]), snapshot([{ ...a, sort_order: 1 }, { ...b, sort_order: 0 }]));
    expect(diff.dashboard.map((f) => f.label)).toEqual(['Widget order']);
  });

  it('ignores snapshots that list fully tied widgets in a different order', () => {
    const a = widget({ id: 'a', title: 'A', sort_order: 0 });
    const z = widget({ id: 'z', title: 'Z', sort_order: 0 });
    expect(diffDashboardSnapshots(snapshot([z, a]), snapshot([a, z])).dashboard).toEqual([]);
  });

  it("shows an added widget's fields as all added lines", () => {
    const added = diffDashboardSnapshots(snapshot([]), snapshot([widget()])).widgets[0];
    expect(added.fields.length).toBeGreaterThan(0);
    expect(added.fields.every((f) => f.removed === 0 && f.added > 0)).toBe(true);
  });

  it("shows a removed widget's fields as all removed lines", () => {
    const removed = diffDashboardSnapshots(snapshot([widget()]), snapshot([])).widgets[0];
    expect(removed.fields.length).toBeGreaterThan(0);
    expect(removed.fields.every((f) => f.added === 0 && f.removed > 0)).toBe(true);
  });

  it("diffs a widget's filter parameters", () => {
    const bound = (param: string) => widget({ query_params: { region: param } });
    const fields = diffDashboardSnapshots(snapshot([bound('region')]), snapshot([bound('country')])).widgets[0].fields;
    expect(fields.map((f) => f.label)).toEqual(['Filter parameters']);
  });

  it("diffs the dashboard's filter defaults", () => {
    const diff = diffDashboardSnapshots(snapshot([]), snapshot([], { filter_values: { region: 'EU' } }));
    expect(diff.dashboard.map((f) => f.label)).toEqual(['Filter values']);
  });

  it('diffs the dashboard title, description and filters', () => {
    const filter = { id: 'f1', label: 'Region', type: 'select' as const, param_name: 'region', default_value: 'EU', required: false };
    const diff = diffDashboardSnapshots(
      snapshot([], { title: 'Revenue' }),
      snapshot([], { title: 'Revenue (EU)', description: 'Monthly', filter_definitions: [filter] }),
    );
    expect(diff.dashboard.map((f) => f.label)).toEqual(['Title', 'Description', 'Filters']);
    expect(lines(field(diff.dashboard, 'Title'))).toEqual([
      { kind: 'remove', text: 'Revenue' },
      { kind: 'add', text: 'Revenue (EU)' },
    ]);
  });

  it('ignores object key order', () => {
    const a = widget({ config: { label: 'Users', format: 'number', value: 1 } });
    const b = widget({ config: { format: 'number', value: 1, label: 'Users' } });
    expect(diffDashboardSnapshots(snapshot([a]), snapshot([b])).widgets).toEqual([]);
  });

  it('treats a missing earlier snapshot as an empty dashboard', () => {
    const diff = diffDashboardSnapshots(null, snapshot([widget()]));
    expect(diff.dashboard.map((f) => f.label)).toEqual(['Title', 'Layout']);
    expect(diff.widgets).toEqual([expect.objectContaining({ id: 'w1', status: 'added' })]);
  });
});
