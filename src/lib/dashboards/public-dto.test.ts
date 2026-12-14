import { describe, expect, it } from 'vitest';
import type { ChartConfig, Dashboard, DashboardWidget } from '@/types';
import { REDACTED_CERTIFIER, toPublicDashboard, toPublicDashboardWidget, withoutConnectionIds } from './public-dto';

const SQL = 'select secret from reporting.marts.revenue';

const chartConfig: ChartConfig = {
  type: 'bar',
  data: [{ day: '2026-01-01', n: 1 }],
  xAxis: 'day',
  yAxis: 'n',
  granularity: {
    active: 'day',
    options: [{ key: 'day', label: 'Daily', data: [{ day: '2026-01-01', n: 1 }], query: SQL, description: 'Last 30 days' }],
  },
  aggregate: { label: 'Total', query: SQL, values: { n: 1 }, suffix: '%' },
};

const widget: DashboardWidget = {
  id: 'w1',
  dashboard_id: 'd1',
  type: 'chart',
  title: 'Revenue',
  config: chartConfig,
  position: { x: 0, y: 0, w: 6, h: 4 },
  dataset_id: null,
  query: SQL,
  query_params: { region: 'region' },
  data_source: { kind: 'snowflake', query: SQL },
  sort_order: 0,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const dashboard: Dashboard = {
  id: 'd1',
  user_id: 'owner-id',
  session_id: 'session-id',
  title: 'Revenue',
  description: null,
  layout_config: { columns: 12, rowHeight: 80 },
  filter_definitions: [],
  filter_values: {},
  is_public: true,
  org_can_edit: false,
  view_access: 'public',
  edit_access: 'private',
  thumbnail: null,
  active_version_id: null,
  certified_by: null,
  certified_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  widgets: [widget],
  labels: [
    {
      id: 'l1',
      name: 'Board',
      description: null,
      color: 'blue',
      owner: { id: 'owner-id', email: 'owner@acme.com' },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
  ],
};

describe('toPublicDashboardWidget', () => {
  it('carries no SQL anywhere', () => {
    expect(JSON.stringify(toPublicDashboardWidget(widget))).not.toContain('secret');
  });

  it('drops the query, its params and its data source', () => {
    const dto = toPublicDashboardWidget(widget);
    for (const key of ['query', 'query_params', 'data_source']) expect(key in dto).toBe(false);
  });

  it('drops the connection id, which only an editor acts on', () => {
    expect('connection_id' in toPublicDashboardWidget({ ...widget, connection_id: 'unbound:snowflake:finance' })).toBe(false);
  });

  it("keeps a chart's rows", () => {
    expect((toPublicDashboardWidget(widget).config as ChartConfig).data).toEqual(chartConfig.data);
  });

  it('keeps every grain, minus its SQL', () => {
    expect((toPublicDashboardWidget(widget).config as ChartConfig).granularity).toEqual({
      active: 'day',
      options: [{ key: 'day', label: 'Daily', data: [{ day: '2026-01-01', n: 1 }], description: 'Last 30 days', has_query: true }],
    });
  });

  it('keeps the aggregate figures, minus their SQL', () => {
    expect((toPublicDashboardWidget(widget).config as ChartConfig).aggregate).toEqual({ label: 'Total', values: { n: 1 }, suffix: '%' });
  });

  it('flags a widget with a query, so drill-down is still offered', () => {
    expect(toPublicDashboardWidget(widget).has_query).toBe(true);
  });

  it('flags a widget without a query as having none', () => {
    expect(toPublicDashboardWidget({ ...widget, query: null, data_source: null }).has_query).toBe(false);
  });

  // The SQL refresh runs, data_source first (widgetSqlSource).
  it("flags SQL that lives only in the widget's data source", () => {
    expect(toPublicDashboardWidget({ ...widget, query: null, data_source: { kind: 'sql', connectionId: 'finance', query: SQL } }).has_query).toBe(true);
  });

  it("doesn't flag a tool source's stale query column", () => {
    expect(toPublicDashboardWidget({ ...widget, data_source: { kind: 'tool', tool: 'get_cloud_spend', args: {} } }).has_query).toBe(false);
  });

  it('flags each grain by whether it has SQL of its own', () => {
    const grains: ChartConfig = {
      ...chartConfig,
      granularity: {
        active: 'day',
        options: [
          { key: 'day', label: 'Daily', data: [], query: SQL },
          { key: 'week', label: 'Weekly', data: [] },
        ],
      },
    };
    const config = toPublicDashboardWidget({ ...widget, config: grains }).config as ChartConfig;
    expect(config.granularity?.options.map((o) => [o.key, o.has_query])).toEqual([['day', true], ['week', false]]);
  });

  it('leaves a non-chart config as it is', () => {
    const kpi = { ...widget, type: 'kpi' as const, config: { label: 'Users', value: 3 } };
    expect(toPublicDashboardWidget(kpi).config).toEqual({ label: 'Users', value: 3 });
  });
});

describe('withoutConnectionIds', () => {
  it("drops the column and a 'sql' source's own connection id, and keeps the SQL", () => {
    const dto = withoutConnectionIds({ ...widget, connection_id: 'finance', data_source: { kind: 'sql', connectionId: 'finance', query: SQL } });
    expect('connection_id' in dto).toBe(false);
    expect(dto.data_source).toEqual({ kind: 'sql', query: SQL });
    expect(dto.query).toBe(SQL);
    expect(JSON.stringify(dto)).not.toContain('finance');
  });

  it('drops a connection id stored on a source of another kind', () => {
    const legacy = { kind: 'snowflake', query: SQL, connectionId: 'finance' } as unknown as DashboardWidget['data_source'];
    expect(withoutConnectionIds({ ...widget, data_source: legacy }).data_source).toEqual({ kind: 'snowflake', query: SQL });
  });

  it('leaves a source without one, or no source, as it is', () => {
    expect(withoutConnectionIds(widget).data_source).toEqual(widget.data_source);
    expect(withoutConnectionIds({ ...widget, data_source: null }).data_source).toBeNull();
  });
});

describe('toPublicDashboard', () => {
  it("drops the owner's user and session ids", () => {
    const dto = toPublicDashboard(dashboard);
    expect('user_id' in dto).toBe(false);
    expect('session_id' in dto).toBe(false);
    expect(JSON.stringify(dto)).not.toContain('owner-id');
  });

  it("drops label owners and their emails", () => {
    const dto = toPublicDashboard(dashboard);
    expect(dto.labels).toEqual([expect.not.objectContaining({ owner: expect.anything() })]);
    expect(JSON.stringify(dto)).not.toContain('owner@acme.com');
  });

  it("replaces the certifier's id, so the dashboard still shows as certified", () => {
    const dto = toPublicDashboard({ ...dashboard, certified_by: 'certifier-id', certified_at: '2026-01-02T00:00:00.000Z' });
    expect(dto).toMatchObject({ certified_by: REDACTED_CERTIFIER, certified_at: '2026-01-02T00:00:00.000Z' });
  });

  it("drops the certification's staleness and lapse, which are for signed-in viewers", () => {
    const edited = { version_number: 4, changed_widgets: 1, added_widgets: 0, removed_widgets: 0, title_changed: false };
    const dto = toPublicDashboard({
      ...dashboard,
      certified_by: 'certifier-id',
      certification_lapse: edited,
      certification_staleness: { edited, recertify_due_at: '2026-04-01T00:00:00.000Z', recertify_due: true },
    });
    expect('certification_staleness' in dto).toBe(false);
    expect('certification_lapse' in dto).toBe(false);
  });

  it('leaves an uncertified dashboard uncertified', () => {
    expect(toPublicDashboard(dashboard).certified_by).toBeNull();
  });

  it('keeps extra response fields', () => {
    const dto = toPublicDashboard({ ...dashboard, is_owner: false, can_edit: false });
    expect(dto).toMatchObject({ id: 'd1', title: 'Revenue', is_owner: false, can_edit: false });
  });

  it('strips the SQL from every widget', () => {
    expect(JSON.stringify(toPublicDashboard(dashboard).widgets)).not.toContain('secret');
  });
});
