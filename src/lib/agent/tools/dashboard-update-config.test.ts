import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * update_dashboard_widget with a config: the config the agent sends
 * is merged into the stored one, so fields it leaves out (an aggregate from the
 * UI or a certification proposal, series colours, annotations, the rows a
 * refresh filled in) survive the edit; null removes a field. The DB is mocked:
 * each select resolves to the next queued rows, and updates are captured.
 */

const selects: unknown[][] = [];
const inserted: Record<string, unknown>[] = [];
const updated: Record<string, unknown>[] = [];
function chain(): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(selects.shift() ?? []);
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({
  db: {
    select: () => chain(),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserted.push(values);
        return { returning: async () => [{ id: 'w-new' }] };
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updated.push(values);
        return { where: async () => undefined };
      },
    }),
  },
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveConnectionId: async () => 'finance' }));

const { executeAddDashboardWidget, executeUpdateDashboardWidget } = await import('./dashboard');

const DASHBOARD = '11111111-1111-4111-8111-111111111111';
const ORG = '33333333-3333-4333-8333-333333333333';

const dayRows = [{ D: '2026-11-01', N: 3 }];
const weekRows = [{ W: '2026-10-27', N: 9 }];
const stored = {
  type: 'line',
  data: dayRows,
  xAxis: 'D',
  yAxis: 'N',
  title: 'Signups',
  colors: ['#111'],
  stacked: false,
  granularity: {
    active: 'day',
    options: [
      { key: 'day', label: 'Daily', query: 'SELECT day', data: dayRows },
      { key: 'week', label: 'Weekly', query: 'SELECT week', data: weekRows, xAxis: 'W' },
    ],
  },
  aggregate: { label: 'Total', query: 'SELECT total', values: { N: 12 }, note: 'Distinct users' },
  seriesColors: { N: '#f00' },
  annotations: { referenceLines: [{ y: 10, label: 'Target' }] },
  takeaway: 'Signups doubled.',
  timeRange: { preset: 'last_30_days', start: '2026-10-18', end: '2026-11-16' },
  yDomain: [0, 20],
};
/** On a connection other than the run's, so an edit that wrote SQL would be refused. */
const chart = (config: Record<string, unknown> = stored) =>
  ({ type: 'chart', config, query: 'SELECT day', queryParams: null, dataSource: null, connectionId: 'sales' });
/** On the run's connection, so an edit that writes SQL is allowed. */
const onRun = (current: Record<string, unknown>) => ({ ...current, connectionId: 'finance' });
const update = (current: Record<string, unknown>, args: Record<string, unknown>) => {
  selects.push([current]);
  return executeUpdateDashboardWidget({ widget_id: 'w1', ...args } as never, DASHBOARD, ORG, 'finance');
};

beforeEach(() => {
  selects.length = 0;
  inserted.length = 0;
  updated.length = 0;
});

describe('update_dashboard_widget config on a chart with an aggregate and granularity', () => {
  it('keeps every other field on a colour-only edit', async () => {
    await update(chart(), { config: { colors: ['#0f0'] } });
    expect(updated[0].config).toEqual({ ...stored, colors: ['#0f0'] });
    expect('connectionId' in updated[0]).toBe(false);
  });

  it('keeps the aggregate and grains on an axis edit, in either spelling', async () => {
    await update(chart(), { config: { y_axis: ['N', 'M'] } });
    await update(chart(), { config: { xAxis: 'Day' } });
    expect(updated.map((u) => u.config)).toEqual([{ ...stored, yAxis: ['N', 'M'] }, { ...stored, xAxis: 'Day' }]);
  });

  it('keeps them when the agent re-sends the whole config it was shown, minus the refreshed rows', async () => {
    const { data: _data, ...resent } = stored;
    const granularity = { ...stored.granularity, options: stored.granularity.options.map(({ data: _rows, ...o }) => o) };
    const { values: _values, ...aggregate } = stored.aggregate;
    await update(chart(), { config: { ...resent, granularity, aggregate, colors: ['#0f0'] } });
    expect(updated[0].config).toEqual({ ...stored, colors: ['#0f0'] });
  });

  it('removes a field the agent sets to null, and replaces one it sends', async () => {
    await update(chart(), { config: { aggregate: null, takeaway: 'Flat.', granularity: null, data: null } });
    const { aggregate: _a, granularity: _g, ...rest } = stored;
    expect(updated[0].config).toEqual({ ...rest, takeaway: 'Flat.', data: [] });
  });

  it("doesn't carry refreshed figures over to SQL the agent changed", async () => {
    selects.push([chart({ ...stored })]);
    await executeUpdateDashboardWidget(
      { widget_id: 'w1', config: { aggregate: { label: 'Total', query: 'SELECT total_v2' }, granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT day_v2' }] } } } as never,
      DASHBOARD, ORG,
    );
    const config = updated[0].config as typeof stored;
    expect(config.aggregate).toEqual({ label: 'Total', query: 'SELECT total_v2' });
    expect(config.granularity.options).toEqual([{ key: 'day', label: 'day', query: 'SELECT day_v2', data: [] }]);
  });

  it('takes top-level data over the stored rows', async () => {
    await update(chart(), { config: { colors: ['#0f0'] }, data: weekRows });
    expect((updated[0].config as typeof stored).data).toEqual(weekRows);
  });

  it('drops the stored rows when the same update changes the SQL behind them', async () => {
    await update(onRun(chart()), { query: 'SELECT month AS M', config: { xAxis: 'M' } });
    expect((updated[0].config as typeof stored).data).toEqual([]);
    // Grains and the aggregate run their own SQL: a new top-level query leaves them.
    expect((updated[0].config as typeof stored).aggregate).toEqual(stored.aggregate);
    expect((updated[0].config as typeof stored).granularity).toEqual(stored.granularity);
  });

  it('drops every refreshed figure when the time range or the query params change', async () => {
    const { values: _values, ...aggregate } = stored.aggregate;
    const granularity = { ...stored.granularity, options: stored.granularity.options.map(({ data: _rows, ...o }) => o) };
    const timeRange = { preset: 'last_7_days', start: '2026-11-10', end: '2026-11-16' };
    await update(chart(), { config: { timeRange, aggregate, granularity } });
    await update(onRun(chart()), { query_params: { region: 'region' }, config: { aggregate, granularity } });
    for (const { config } of updated) {
      const c = config as typeof stored;
      expect(c.data).toEqual([]);
      expect(c.aggregate).toEqual(aggregate);
      expect(c.granularity.options.map((o) => o.data)).toEqual([[], []]);
    }
  });

  it('drops the stored grain rows and aggregate figures the agent left out when the time range or params change', async () => {
    const timeRange = { preset: 'last_7_days', start: '2026-11-10', end: '2026-11-16' };
    await update(chart(), { config: { timeRange, colors: ['#0f0'] } });
    await update(onRun(chart()), { query_params: { region: 'region' } });
    const { values: _values, ...aggregate } = stored.aggregate;
    for (const { config } of updated) {
      const c = config as typeof stored;
      expect(c.data).toEqual([]);
      expect(c.aggregate).toEqual(aggregate);
      expect(c.granularity).toEqual({ ...stored.granularity, options: stored.granularity.options.map((o) => ({ ...o, data: [] })) });
    }
  });

  it('keeps the rows when the query and params are re-sent unchanged', async () => {
    const current = { ...chart(), queryParams: { region: 'region', plan: 'plan' } };
    await update(current, { query: 'SELECT day', query_params: { plan: 'plan', region: 'region' }, config: { colors: ['#0f0'] } });
    expect(updated[0].config).toEqual({ ...stored, colors: ['#0f0'] });
  });

  it('accepts null aggregate figures, which refresh stores for SQL NULL', async () => {
    const aggregate = { ...stored.aggregate, values: { N: null } };
    await update(chart({ ...stored, aggregate }), { config: { aggregate, colors: ['#0f0'] } });
    expect((updated[0].config as typeof stored).aggregate).toEqual(aggregate);
  });

  it('refuses a malformed field instead of storing it', async () => {
    await expect(update(chart(), { config: { aggregate: { query: 'SELECT 1' } } })).rejects.toThrow('aggregate');
    await expect(update(chart(), { config: { seriesColors: ['#f00'] } })).rejects.toThrow('seriesColors');
    expect(updated).toEqual([]);
  });

  it('refuses more annotations than generate_chart allows', async () => {
    const events = Array.from({ length: 7 }, (_, i) => ({ x: `2026-10-0${i + 1}`, label: `e${i}` }));
    await expect(update(chart(), { config: { annotations: { events } } })).rejects.toThrow('annotations');
    await update(chart(), { config: { annotations: { events: events.slice(0, 6) } } });
    expect(updated).toHaveLength(1);
  });

  it('keeps a stored field it would refuse from the agent', async () => {
    const legacy = { ...stored, seriesColors: ['#f00'] };
    await update(chart(legacy), { config: { colors: ['#0f0'] } });
    expect(updated[0].config).toEqual({ ...legacy, colors: ['#0f0'] });
  });
});

describe('update_dashboard_widget config on KPIs and tables', () => {
  it('merges a KPI edit into the stored config', async () => {
    const kpi = { label: 'ARR', value: 12, format: 'currency', comparisonValue: 10, metric: { aggregation: 'sum', column: 'amount' } };
    await update({ ...chart(kpi), type: 'kpi' }, { config: { label: 'Total ARR', comparisonValue: null } });
    const { comparisonValue: _c, ...rest } = kpi;
    expect(updated[0].config).toEqual({ ...rest, label: 'Total ARR' });
  });

  it("drops a KPI's value and a table's rows when the update changes the query", async () => {
    const kpi = { label: 'Active', value: 12, comparisonValue: 10, format: 'number' };
    const table = { columns: ['A', 'B'], rows: [{ A: 1, B: 2 }], searchColumn: 'B' };
    await update(onRun({ ...chart(kpi), type: 'kpi' }), { query: 'SELECT churned', config: { label: 'Churned' } });
    await update(onRun({ ...chart(table), type: 'table' }), { query: 'SELECT a, b FROM t2', config: { searchColumn: 'A' } });
    expect(updated.map((u) => u.config)).toEqual([
      { label: 'Churned', format: 'number' },
      { columns: ['A', 'B'], searchColumn: 'A' },
    ]);
  });

  it('drops the refreshed rows when only the query changes, with no config sent', async () => {
    const kpi = { label: 'Active', value: 12, format: 'number' };
    await update(onRun({ ...chart(kpi), type: 'kpi' }), { query: 'SELECT churned' });
    await update(onRun(chart()), { query: 'SELECT month AS M' });
    expect(updated[0].config).toEqual({ label: 'Active', format: 'number' });
    expect((updated[1].config as typeof stored).data).toEqual([]);
    expect((updated[1].config as typeof stored).aggregate).toEqual(stored.aggregate);
  });

  it('turns table rows sent without columns into objects keyed by the stored columns', async () => {
    const table = { columns: ['A', 'B'], rows: [{ A: 1, B: 2 }] };
    await update({ ...chart(table), type: 'table' }, { config: { rows: [[3, 4]] } });
    expect(updated[0].config).toEqual({ columns: ['A', 'B'], rows: [{ A: 3, B: 4 }] });
  });

  it('keeps refreshed rows and table settings on a table edit', async () => {
    const table = { columns: ['A', 'B'], rows: [{ A: 1, B: 2 }], filterColumns: ['A'], searchColumn: 'B' };
    await update({ ...chart(table), type: 'table' }, { config: { columns: ['B', 'A'] } });
    expect(updated[0].config).toEqual({ ...table, columns: ['B', 'A'] });
  });
});

describe('add_dashboard_widget chart config', () => {
  it('keeps the chart fields it was given beyond type, axes and colours', async () => {
    selects.push([{ id: DASHBOARD }], [{ maxOrder: 0 }]);
    const { data: _d, ...config } = stored;
    // Its grains' SQL is test-run before it is saved.
    const snowflake = { runQuery: async () => ({ columns: ['D', 'N'], rows: dayRows, truncated: false, usage: { durationMs: 1 } }) } as never;
    await executeAddDashboardWidget({ dashboard_id: DASHBOARD, type: 'chart', title: 'T', config, data: dayRows, position: { x: 0, y: 0, w: 6, h: 4 } } as never, ORG, undefined, undefined, { snowflake });
    expect(inserted[0].config).toEqual(stored);
  });
});

describe('chart series (two scales)', () => {
  const rows = [{ D: '2026-11-01', N: 3, R: 40 }];
  const series = [{ key: 'N', type: 'bar' }, { key: 'R', type: 'line', axis: 'right' }];
  const combo = { type: 'bar', data: rows, xAxis: 'D', yAxis: ['N', 'R'], title: 'T', colors: ['#111'], stacked: false, series };

  it('keeps series on add, and on an edit that leaves it out', async () => {
    selects.push([{ id: DASHBOARD }], [{ maxOrder: 0 }]);
    const { data: _d, ...config } = combo;
    await executeAddDashboardWidget({ dashboard_id: DASHBOARD, type: 'chart', title: 'T', config, data: rows, position: { x: 0, y: 0, w: 6, h: 4 } } as never, ORG);
    expect(inserted[0].config).toEqual(combo);
    await update(chart(combo), { config: { colors: ['#0f0'] } });
    expect(updated[0].config).toEqual({ ...combo, colors: ['#0f0'] });
  });

  it('removes series when the agent sets it to null', async () => {
    await update(chart(combo), { config: { series: null } });
    expect('series' in (updated[0].config as object)).toBe(false);
  });

  it('refuses a series key that is not a yAxis column, or one on a pie', async () => {
    await expect(update(chart(combo), { config: { series: [{ key: 'X' }] } })).rejects.toThrow('"X" is not one of the yAxis columns (N, R)');
    await expect(update(chart(combo), { config: { type: 'pie' } })).rejects.toThrow('bar and line charts only, not pie');
    await expect(update(chart(combo), { config: { series: [{ key: 'N', axis: 'top' }] } })).rejects.toThrow('Invalid chart config field "series"');
    expect(updated).toHaveLength(0);
  });

  it('says how to drop the stored list when an edit that left series out trips over it', async () => {
    await expect(update(chart(combo), { config: { type: 'area' } })).rejects.toThrow('series works on bar and line charts only, not area; send series: null to drop the stored list.');
    await expect(update(chart(combo), { config: { yAxis: ['N'] } })).rejects.toThrow('"R" is not one of the yAxis columns (N); send series: null to drop the stored list.');
    const sentIssue = await update(chart(combo), { config: { series: [{ key: 'X' }] } }).catch((e: Error) => e.message);
    expect(sentIssue).not.toContain('send series: null');
    await update(chart(combo), { config: { type: 'area', series: null } });
    expect(updated).toHaveLength(1);
  });

  it("checks series against a grain's own yAxis", async () => {
    const grain = (yAxis: string[]) => ({ active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT day', data: rows }, { key: 'week', label: 'Weekly', query: 'SELECT week', yAxis }] });
    await expect(update(onRun(chart(combo)), { config: { granularity: grain(['N', 'W']) } })).rejects.toThrow(
      'for grain "week": series key "R" is not one of the yAxis columns (N, W). series needs the same y column names in every grain (the chart\'s: N, R); alias them in the grain SQL; send series: null to drop the stored list.',
    );
    await update(onRun(chart(combo)), { config: { granularity: grain(['N', 'R']) } });
    expect(updated).toHaveLength(1);
  });
});
