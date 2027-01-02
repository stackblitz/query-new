import { describe, it, expect } from 'vitest';
import { ToolCallPairer } from './tool-pairing';
import { describeWidgetWrites, extractWidgetWrites, gradeWidgets } from './widgets';
import type { EvalTrace, ToolCall } from './types';

function trace(toolCalls: ToolCall[]): EvalTrace {
  return {
    runId: 'r',
    sessionId: 's',
    status: 'completed',
    toolCalls,
    finalText: '',
    artifacts: [],
    tokens: { input: 0, output: 0 },
    durationMs: 0,
  };
}

const ARR_SQL = `SELECT SUM("METRIC_ARR") AS arr FROM SEMANTIC_VIEW(CUBE_ACCOUNTS_DAILY METRICS METRIC_ARR
  WHERE DIM_SOURCE IN ('billing') AND DIM_IS_MONTH_LATEST IN ('TRUE'))`;

describe('extractWidgetWrites', () => {
  it('keeps add/update widget calls in order and ignores everything else', () => {
    const widgets = extractWidgetWrites(
      trace([
        { name: 'query_snowflake', input: { sql: 'SELECT 1' } },
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'ARR', query: ARR_SQL, config: { label: 'ARR' } } },
        { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { label: 'Total ARR' } } },
        { name: 'validate_dashboard_widgets', input: { dashboard_id: 'd' } },
      ]),
    );
    expect(widgets.map((w) => w.tool)).toEqual(['add_dashboard_widget', 'update_dashboard_widget']);
    expect(widgets[0].query).toBe(ARR_SQL);
    expect(widgets[1].query).toBeUndefined();
  });

  it('captures a tool-backed data_source', () => {
    const [w] = extractWidgetWrites(
      trace([{ name: 'add_dashboard_widget', input: { type: 'kpi', data_source: { kind: 'tool', tool: 'get_webinar_events' } } }]),
    );
    expect(w.dataSource).toEqual({ kind: 'tool', tool: 'get_webinar_events' });
  });
});

describe('gradeWidgets', () => {
  const widgets = extractWidgetWrites(trace([{ name: 'add_dashboard_widget', input: { type: 'kpi', query: ARR_SQL } }]));

  it('passes when the stored SQL has the required shape', () => {
    const g = gradeWidgets(
      { sqlMustMatch: [/CUBE_ACCOUNTS_DAILY/i, /billing/i], sqlMustNotMatch: [/'20\d\d-\d\d-\d\d/] },
      widgets,
    );
    expect(g.dimension).toBe('widgets');
    expect(g.score).toBe(1);
  });

  it('fails the specific check that is violated', () => {
    const g = gradeWidgets({ sqlMustNotMatch: [/DIM_IS_MONTH_LATEST/i] }, widgets);
    expect(g.score).toBe(0.5);
    expect(g.checks.find((c) => !c.passed)?.detail).toMatch(/matched in/);
  });

  it('scores a run that never wrote a widget low instead of vacuously passing', () => {
    const g = gradeWidgets({ sqlMustNotMatch: [/anything/] }, []);
    expect(g.checks[0]).toMatchObject({ name: 'wrote a widget', passed: false });
    expect(g.score).toBe(0.5);
  });

  it('is not tripped up by a global-flag regex', () => {
    const re = /CUBE_ACCOUNTS_DAILY/g;
    expect(gradeWidgets({ sqlMustMatch: [re, re] }, widgets).score).toBe(1);
  });

  it('reads string patterns as regexes: "/pattern/flags", or a bare source with no flags', () => {
    const g = gradeWidgets({ sqlMustMatch: ['/cube_accounts_daily/i', 'DIM_SOURCE\\s+IN'], sqlMustNotMatch: ["'20\\d\\d-\\d\\d-\\d\\d"] }, widgets);
    expect(g.checks.map((c) => [c.name, c.passed])).toEqual([
      ['wrote a widget', true],
      ['widget SQL matches /cube_accounts_daily/i', true],
      ['widget SQL matches /DIM_SOURCE\\s+IN/', true],
      ["widget SQL avoids /'20\\d\\d-\\d\\d-\\d\\d/", true],
    ]);
    expect(gradeWidgets({ sqlMustMatch: ['cube_accounts_daily'] }, widgets).score).toBe(0.5);
  });

  it('fails an invalid string pattern as its own check instead of throwing', () => {
    const g = gradeWidgets({ sqlMustMatch: ['(', /CUBE_ACCOUNTS_DAILY/i], sqlMustNotMatch: ['/x/q'] }, widgets);
    expect(g.checks.map((c) => [c.name, c.passed])).toEqual([
      ['wrote a widget', true],
      ['widget SQL matches (', false],
      ['widget SQL matches /CUBE_ACCOUNTS_DAILY/i', true],
      ['widget SQL avoids /x/q', false],
    ]);
    expect(g.checks[1].detail).toMatch(/^invalid pattern: /);
  });

  it('runs custom checks and treats a throw as a failure', () => {
    const g = gradeWidgets(
      {
        custom: [
          { name: 'is a KPI', test: (ws) => ws.some((w) => w.type === 'kpi') },
          { name: 'throws', test: () => { throw new Error('boom'); } },
        ],
      },
      widgets,
    );
    expect(g.checks.map((c) => c.passed)).toEqual([true, true, false]);
  });
});

describe('describeWidgetWrites', () => {
  it('drops inline rows but keeps the query', () => {
    const text = describeWidgetWrites(
      extractWidgetWrites(
        trace([{ name: 'add_dashboard_widget', input: { type: 'chart', query: 'SELECT 1', config: { data: [{ a: 1 }, { a: 2 }] } } }]),
      ),
    );
    expect(text).toContain('SELECT 1');
    expect(text).toContain('[2 rows]');
  });

  it('omits an empty row array on a SQL-backed widget', () => {
    const text = describeWidgetWrites(
      extractWidgetWrites(
        trace([{ name: 'add_dashboard_widget', input: { type: 'table', query: 'SELECT 1', config: { rows: [], title: 'T' } } }]),
      ),
    );
    expect(text).not.toContain('0 rows');
    expect(text).not.toContain('"rows"');
    expect(text).toContain('"title":"T"');
  });

  it('keeps an empty row array on an inline-data widget', () => {
    const text = describeWidgetWrites(
      extractWidgetWrites(trace([{ name: 'add_dashboard_widget', input: { type: 'chart', config: { data: [] } } }])),
    );
    expect(text).toContain('[0 rows]');
  });
});

describe('extractWidgetWrites merges updates into the widget they target', () => {
  // Shape of a real run (dashboard-plan-filter): one add, then partial updates by widget_id.
  const calls: ToolCall[] = [
    {
      name: 'add_dashboard_widget',
      input: { type: 'chart', title: 'Monthly ARR by Plan', query: `${ARR_SQL} AND DIM_DATE >= '2025-10-01'`, config: { x: 'month' } },
      result: { widget_id: 'w1', position: { x: 0, y: 0, w: 12, h: 3 } },
    },
    { name: 'update_dashboard_widget', input: { widget_id: 'w1', query: ARR_SQL } },
    { name: 'update_dashboard_widget', input: { widget_id: 'w1', title: 'Monthly ARR by Plan (incl. reloads)' } },
  ];

  it('returns one widget in its final state', () => {
    const widgets = extractWidgetWrites(trace(calls));
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toMatchObject({
      tool: 'add_dashboard_widget',
      widgetId: 'w1',
      type: 'chart',
      title: 'Monthly ARR by Plan (incl. reloads)',
      query: ARR_SQL,
      config: { x: 'month' },
      updates: 2,
    });
  });

  it('reads the widget_id from a JSON-string tool result too', () => {
    const [add, ...updates] = calls;
    const widgets = extractWidgetWrites(trace([{ ...add, result: JSON.stringify(add.result) }, ...updates]));
    expect(widgets).toHaveLength(1);
  });

  it('grades the final query, not a superseded draft', () => {
    const grade = gradeWidgets({ sqlMustNotMatch: [/'20\d\d-\d\d-\d\d/] }, extractWidgetWrites(trace(calls)));
    expect(grade.score).toBe(1);
  });

  it('merges a colour-only config update into the chart, as update_dashboard_widget does', () => {
    const aggregate = { label: 'Total ARR', query: ARR_SQL, values: { ARR: 120 } };
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'chart', query: ARR_SQL, config: { chart_type: 'line', x_axis: 'month', y_axis: 'arr', aggregate } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { colors: ['#123456'] } } },
    ]));
    expect(w.config).toEqual({ type: 'line', xAxis: 'month', yAxis: 'arr', aggregate, colors: ['#123456'] });
    expect(gradeWidgets({ custom: [{ name: 'line chart', test: (ws) => ws[0].config?.type === 'line' }] }, [w]).score).toBe(1);
  });

  it('skips a chart update whose series update_dashboard_widget refuses, as the tool stores none of it', () => {
    const series = [{ key: 'orders' }, { key: 'rate', type: 'line', axis: 'right' }];
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'chart', query: ARR_SQL, config: { type: 'bar', xAxis: 'month', yAxis: ['orders', 'rate'], series } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', title: 'Pie', config: { type: 'pie' } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { colors: ['#123456'] } } },
    ]));
    expect(w.config).toEqual({ type: 'bar', xAxis: 'month', yAxis: ['orders', 'rate'], series, colors: ['#123456'] });
    expect(w.title).not.toBe('Pie');
    expect(w.updates).toBe(1);
  });

  it('skips a chart update the tool refuses for an out-of-enum series entry or a grain whose yAxis lacks a series key', () => {
    const series = [{ key: 'orders' }, { key: 'rate', type: 'line', axis: 'right' }];
    const grains = (y_axis: string[]) => ({ active: 'month', options: [{ key: 'month', label: 'Month', query: ARR_SQL }, { key: 'week', label: 'Week', query: ARR_SQL, y_axis }] });
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'chart', query: ARR_SQL, config: { type: 'bar', xAxis: 'month', yAxis: ['orders', 'rate'], series } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { series: [{ key: 'orders', axis: 'top' }] } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { series: [{ key: 'orders', type: 'area' }] } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { granularity: grains(['orders', 'wk_rate']) } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { granularity: grains(['orders', 'rate']) } } },
    ]));
    expect(w.config).toMatchObject({ series, granularity: grains(['orders', 'rate']) });
    expect(w.updates).toBe(1);
  });

  it('drops refreshed aggregate figures and grain rows once the time range changes, as update_dashboard_widget does (#641)', () => {
    const granularity = { default: 'month', options: [{ key: 'month', label: 'Month', query: ARR_SQL, data: [{ month: '2026-01', arr: 1 }] }] };
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'chart', query: ARR_SQL, config: { type: 'line', timeRange: { preset: 'last_30_days', start: 'a', end: 'b' }, granularity, aggregate: { label: 'Total ARR', query: ARR_SQL, values: { ARR: 120 } } } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { timeRange: { preset: 'last_90_days', start: 'c', end: 'd' } } } },
    ]));
    expect(w.config?.aggregate).toEqual({ label: 'Total ARR', query: ARR_SQL });
    expect(w.config?.granularity).toEqual({ default: 'month', options: [{ key: 'month', label: 'Month', query: ARR_SQL }] });
    expect(describeWidgetWrites([w])).not.toContain('120');
  });

  it('drops refreshed aggregate figures when query_params or data_source change, and keeps them otherwise', () => {
    const aggregate = { label: 'Total ARR', query: ARR_SQL, values: { ARR: 120 } };
    const add = { ...calls[0], input: { type: 'chart', query: ARR_SQL, query_params: { plan: 'pro' }, config: { type: 'line', aggregate } } };
    const after = (update: Record<string, unknown>) =>
      extractWidgetWrites(trace([add, { name: 'update_dashboard_widget', input: { widget_id: 'w1', ...update } }]))[0].config?.aggregate;
    expect(after({ query_params: { plan: 'free' } })).toEqual({ label: 'Total ARR', query: ARR_SQL });
    expect(after({ data_source: { kind: 'tool', tool: 'get_webinar_events' }, config: { colors: ['#123456'] } })).toEqual({ label: 'Total ARR', query: ARR_SQL });
    expect(after({ query_params: { plan: 'pro' }, config: { colors: ['#123456'] } })).toEqual(aggregate);
    expect(after({ config: { aggregate: { label: 'ARR', query: ARR_SQL } } })).toEqual({ label: 'ARR', query: ARR_SQL, values: { ARR: 120 } });
  });

  it('removes a config field sent as null and maps a re-sent alias onto the stored key', () => {
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'chart', config: { type: 'bar', xAxis: 'month', stacked: true } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { chart_type: 'area', stacked: null } } },
    ]));
    expect(w.config).toEqual({ type: 'area', xAxis: 'month' });
  });

  it('stores an added chart config with canonical keys, as the tool does, update or not', () => {
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'chart', config: { chart_type: 'pie', x_axis: 'plan', show_total: true } } },
    ]));
    expect(w.config).toEqual({ type: 'pie', xAxis: 'plan', showTotal: true });
  });

  it('merges a non-chart config without chart aliases', () => {
    const [w] = extractWidgetWrites(trace([
      { ...calls[0], input: { type: 'kpi', config: { label: 'ARR', prefix: 'USD ' } } },
      { name: 'update_dashboard_widget', input: { widget_id: 'w1', config: { label: 'Total ARR', chart_type: 'x' } } },
    ]));
    expect(w.config).toEqual({ label: 'Total ARR', prefix: 'USD ', chart_type: 'x' });
  });

  it('drops a kpi value or table rows once the query or bindings change, unless re-sent, as update_dashboard_widget does', () => {
    const kpi = { ...calls[0], input: { type: 'kpi', query: 'SELECT 12', config: { label: 'Active', value: 12, comparisonValue: 10 } } };
    const after = (add: ToolCall, update: Record<string, unknown>) =>
      extractWidgetWrites(trace([add, { name: 'update_dashboard_widget', input: { widget_id: 'w1', ...update } }]))[0].config;
    expect(after(kpi, { query: 'SELECT 3', config: { label: 'Churned' } })).toEqual({ label: 'Churned' });
    expect(after(kpi, { query_params: { plan: 'pro' } })).toEqual({ label: 'Active' });
    expect(after(kpi, { query: 'SELECT 3', config: { label: 'Churned', value: 3 } })).toEqual({ label: 'Churned', value: 3 });
    expect(after(kpi, { query: 'SELECT 12', config: { label: 'Churned' } })).toEqual({ label: 'Churned', value: 12, comparisonValue: 10 });
    const table = { ...calls[0], input: { type: 'table', query: 'SELECT 1', config: { title: 'T', rows: [{ a: 1 }] } } };
    expect(after(table, { data_source: { kind: 'tool', tool: 'get_webinar_events' } })).toEqual({ title: 'T' });
    expect(after(table, { config: { title: 'U' } })).toEqual({ title: 'U', rows: [{ a: 1 }] });
  });

  it('tells the judge it is one widget, updated, and shows its final state', () => {
    const text = describeWidgetWrites(extractWidgetWrites(trace(calls)));
    expect(text).toMatch(/^#1 add_dashboard_widget type=chart title="Monthly ARR by Plan \(incl\. reloads\)" \(then updated 2x; final state shown\)/);
    expect(text).not.toMatch(/#2/);
    expect(text).not.toContain('2025-10-01');
  });
});

describe('extractWidgetWrites excludes removed and failed widget calls', () => {
  it('drops a widget when remove_dashboard_widget succeeds and preserves other widgets in order', () => {
    const widgets = extractWidgetWrites(
      trace([
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'First', query: ARR_SQL }, result: { widget_id: 'w1' } },
        { name: 'add_dashboard_widget', input: { type: 'chart', title: 'Second', query: ARR_SQL }, result: { widget_id: 'w2' } },
        { name: 'add_dashboard_widget', input: { type: 'table', title: 'Third', query: ARR_SQL }, result: { widget_id: 'w3' } },
        { name: 'remove_dashboard_widget', input: { widget_id: 'w2' }, result: { success: true } },
      ]),
    );
    expect(widgets.map((w) => [w.widgetId, w.title])).toEqual([
      ['w1', 'First'],
      ['w3', 'Third'],
    ]);
  });

  it('drops a pre-existing widget that was updated and then removed', () => {
    const widgets = extractWidgetWrites(
      trace([
        { name: 'update_dashboard_widget', input: { widget_id: 'w-existing', title: 'Patched', query: ARR_SQL }, result: { success: true } },
        { name: 'remove_dashboard_widget', input: { widget_id: 'w-existing' }, result: { success: true } },
      ]),
    );
    expect(widgets).toEqual([]);
  });

  it('keeps a widget when remove_dashboard_widget fails and ignores removing an unknown widget_id', () => {
    const widgets = extractWidgetWrites(
      trace([
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'ARR', query: ARR_SQL }, result: { widget_id: 'w1' } },
        { name: 'remove_dashboard_widget', input: { widget_id: 'w1' }, result: 'Error: Widget w1 not found', isError: true },
        { name: 'remove_dashboard_widget', input: { widget_id: 'w-other' }, result: { success: true } },
      ]),
    );
    expect(widgets).toHaveLength(1);
    expect(widgets[0].widgetId).toBe('w1');
  });

  it('skips a refused add_dashboard_widget call so it is neither graded nor masks a later wrong widget', () => {
    const wrongSql = 'SELECT SUM(revenue) FROM FCT_REVENUE_FORECAST';
    const pairer = new ToolCallPairer();
    pairer.use({ toolName: 'add_dashboard_widget', toolInput: { type: 'chart', title: 'Good', query: ARR_SQL }, callId: 'c1' });
    pairer.result({ toolName: 'add_dashboard_widget', toolResult: "Error: The widget wasn't saved: SQL failed", toolIsError: true, callId: 'c1' });
    pairer.use({ toolName: 'add_dashboard_widget', toolInput: { type: 'chart', title: 'Wrong', query: wrongSql }, callId: 'c2' });
    pairer.result({ toolName: 'add_dashboard_widget', toolResult: { widget_id: 'w2' }, toolIsError: false, callId: 'c2' });

    const widgets = extractWidgetWrites(trace(pairer.calls));
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toMatchObject({ widgetId: 'w2', title: 'Wrong', query: wrongSql });

    const g = gradeWidgets({ sqlMustMatch: [/CUBE_ACCOUNTS_DAILY/i], sqlMustNotMatch: [/FCT_REVENUE_FORECAST/i] }, widgets);
    expect(g.checks.map((c) => [c.name, c.passed])).toEqual([
      ['wrote a widget', true],
      ['widget SQL matches /CUBE_ACCOUNTS_DAILY/i', false],
      ['widget SQL avoids /FCT_REVENUE_FORECAST/i', false],
    ]);
  });

  it('skips an error-string add result even when isError is omitted on legacy traces', () => {
    const widgets = extractWidgetWrites(
      trace([
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'Refused', query: ARR_SQL }, result: "Error: The widget wasn't saved" },
      ]),
    );
    expect(widgets).toEqual([]);
  });

  it('skips a failed update_dashboard_widget call without altering the saved widget or adding a phantom entry', () => {
    const widgets = extractWidgetWrites(
      trace([
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'ARR', query: ARR_SQL }, result: { widget_id: 'w1' } },
        { name: 'update_dashboard_widget', input: { widget_id: 'w1', title: 'Broken', query: 'SELECT 1' }, result: 'Error: connection mismatch', isError: true },
        { name: 'update_dashboard_widget', input: { widget_id: 'w-missing', title: 'Ghost', query: ARR_SQL }, result: 'Error: Widget w-missing not found', isError: true },
      ]),
    );
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toMatchObject({ widgetId: 'w1', title: 'ARR', query: ARR_SQL });
    expect(widgets[0].updates).toBeUndefined();
  });

  it('fails wrote a widget when every added widget was removed or refused', () => {
    const removed = extractWidgetWrites(
      trace([
        { name: 'add_dashboard_widget', input: { type: 'kpi', title: 'ARR', query: ARR_SQL }, result: { widget_id: 'w1' } },
        { name: 'validate_dashboard_widgets', input: { dashboard_id: 'd1' }, result: { summary: { ok: 1 } } },
        { name: 'remove_dashboard_widget', input: { widget_id: 'w1' }, result: { success: true } },
      ]),
    );
    expect(removed).toEqual([]);
    const g = gradeWidgets({ sqlMustMatch: [/CUBE_ACCOUNTS_DAILY/i] }, removed);
    expect(g.score).toBe(0);
    expect(g.checks[0]).toEqual({ name: 'wrote a widget', passed: false, detail: 'no saved dashboard widget' });
  });
});
