import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';

/**
 * refreshDashboardWidgets on the widgets' connections (W.8): each
 * distinct connection the widgets name is resolved once, every query of a
 * widget (its query, grains and aggregate) runs on the widget's, a widget
 * without one runs on the org's default, and a connection that can't be used
 * fails only its own widgets. The DB, the warehouse and the limit check are
 * mocked; the refresh is real.
 */

const ORG = '66666666-6666-4666-8666-666666666666';
const DASHBOARD = { id: 'd1', orgId: ORG, userId: 'owner' };

const state = vi.hoisted(() => ({ widgets: [] as unknown[], updates: 0, sets: [] as Record<string, unknown>[], updateError: null as Error | null, logged: [] as { sqlText: string; connectionId: string | null }[] }));
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: {
    // The query history writes.
    insert: () => ({ values: async (row: { sqlText: string; connectionId: string | null }) => void state.logged.push(row) }),
    select: () => ({ from: () => ({ where: async () => state.widgets }) }),
    update: () => {
      state.updates++;
      return {
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            state.sets.push(values);
            if (state.updateError) throw state.updateError;
          },
        }),
      };
    },
  },
}));
// A connection per id ('default' for the org's default, whose id is 'warehouse'); 'broken' resolves none.
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
    if (chosen) chosen.id = id ?? 'warehouse';
    return id === 'broken' ? null : { id: id ?? 'default' };
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
// SnowflakeClient.runQuery (the adapter's) on the connection resolveWarehouse returned.
const runQuery = vi.hoisted(() =>
  vi.fn(async (_conn: { id: string }, _sql: string, _options?: RunQueryOptions): Promise<QueryResult> => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } })),
);
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: { id: string } | null) => conn && { runQuery: (sql: string, options: RunQueryOptions) => runQuery(conn, sql, options) },
}));
// Connection health from query outcomes is query-health.test.ts's.
vi.mock('@/lib/warehouse/query-health', () => ({ trackQueryHealth: () => async () => {} }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({
  checkWarehouseLimits: async () => null,
  admitWarehouseQuery: async () => {},
  noteWarehouseQueryDuration: () => {},
}));
const fetchToolWidgetData = vi.hoisted(() => vi.fn<typeof import('@/lib/dashboards/data-sources').fetchToolWidgetData>(async () => oneRow()));
vi.mock('@/lib/dashboards/data-sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboards/data-sources')>()),
  fetchToolWidgetData,
}));

// The org's connections, for the names a failure gives; none listed by default, as with one.
const listPortableConnections = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<{ id: string; type: string; label: string; enabled: boolean; default?: boolean }[]> => []));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connections')>()),
  listPortableConnections,
}));

const { refreshDashboardWidgets, NoSnowflakeConnectionError, REFRESH_SAVE_FAILED_MESSAGE } = await import('./refresh');
const { TOOL_FAILED_MESSAGE, ToolApiError } = await import('./data-sources/tool-failure');
const { QUERY_FAILED_MESSAGE } = await import('@/lib/warehouse/query-failure');
const { SavedSqlRowLimitError } = await import('@/lib/warehouse/saved-sql');

const widget = (id: string, over: Record<string, unknown>) => ({
  id, dashboardId: 'd1', type: 'table', query: null, queryParams: null, dataSource: null, connectionId: null, config: {}, ...over,
});
const refresh = () =>
  refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: true, clientErrors: { showInputError: true } });
/** Which connection each SQL statement ran on. */
const ranOn = () => Object.fromEntries(runQuery.mock.calls.map(([conn, sql]) => [sql, conn.id]));
const CTX = { purpose: 'dashboard-refresh', orgId: ORG, requesterId: 'u-1', ownerId: 'owner' };
const oneRow = (): QueryResult => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } });

beforeEach(() => {
  resolveWarehouse.mockClear();
  runQuery.mockClear();
  state.updates = 0;
  state.sets = [];
  state.updateError = null;
  state.logged = [];
});

describe('refreshDashboardWidgets on connections', () => {
  it("runs each widget's query, grains and aggregate on its connection, resolving each connection once", async () => {
    state.widgets = [
      widget('legacy', { query: 'SELECT 1' }),
      widget('finance', { query: 'SELECT 2', connectionId: 'finance' }),
      widget('source', { dataSource: { kind: 'snowflake', query: 'SELECT 3' }, connectionId: 'sales' }),
      widget('granular', {
        type: 'chart',
        connectionId: 'sales',
        config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 4' }] }, aggregate: { query: 'SELECT 5' } },
      }),
      widget('stored-sql', { dataSource: { kind: 'sql', connectionId: 'finance', query: 'SELECT 6' } }),
    ];

    const { results } = await refresh();

    expect(results.filter((r) => 'error' in r)).toEqual([]);
    expect(ranOn()).toEqual({ 'SELECT 1': 'default', 'SELECT 2': 'finance', 'SELECT 3': 'sales', 'SELECT 4': 'sales', 'SELECT 5': 'sales', 'SELECT 6': 'finance' });
    expect(resolveWarehouse.mock.calls.map(([ctx, id]) => [ctx, id])).toEqual([[CTX, undefined], [CTX, 'finance'], [CTX, 'sales']]);
    // History names the connection each ran on; the default's by its resolved id.
    expect(Object.fromEntries(state.logged.map((r) => [r.sqlText, r.connectionId]))).toEqual({
      'SELECT 1': 'warehouse', 'SELECT 2': 'finance', 'SELECT 3': 'sales', 'SELECT 4': 'sales', 'SELECT 5': 'sales', 'SELECT 6': 'finance',
    });
  });

  it("runs a stored 'sql' source that names no connection on the widget's", async () => {
    state.widgets = [widget('stored-sql', { dataSource: { kind: 'sql', query: 'SELECT 7' }, connectionId: 'sales' })];
    await refresh();
    expect(ranOn()).toEqual({ 'SELECT 7': 'sales' });
  });

  it("fails only the widgets of a connection that can't be used", async () => {
    state.widgets = [widget('ok', { query: 'SELECT 1', connectionId: 'finance' }), widget('gone', { query: 'SELECT 2', connectionId: 'broken' })];

    const { results } = await refresh();

    expect(results).toEqual([
      { widget_id: 'ok', config: expect.anything() },
      { widget_id: 'gone', error: 'The connection "broken" this widget runs on can\'t be used' },
    ]);
    expect(ranOn()).toEqual({ 'SELECT 1': 'finance' });
    expect(state.updates).toBe(1);
  });

  it('runs a widget on the outgoing default when a save moves the default after the widgets were read', async () => {
    state.widgets = [widget('legacy', { query: 'SELECT 1' }), widget('sales', { query: 'SELECT 2', connectionId: 'sales' })];
    // The save commits between the refresh's read of the widgets and its read of the default:
    // it pins the widget with none to the outgoing default ('finance') and the default becomes 'app_db'.
    resolveWarehouse.mockImplementationOnce(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
      state.widgets = state.widgets.map((w) => ((w as { connectionId: string | null }).connectionId ? w : { ...(w as object), connectionId: 'finance' }));
      if (chosen) chosen.id = id ?? 'app_db';
      return { id: id ?? 'app_db' };
    });

    const { results } = await refresh();

    expect(results.filter((r) => 'error' in r)).toEqual([]);
    expect(ranOn()).toEqual({ 'SELECT 1': 'finance', 'SELECT 2': 'sales' });
    expect(Object.fromEntries(state.logged.map((r) => [r.sqlText, r.connectionId]))).toEqual({ 'SELECT 1': 'finance', 'SELECT 2': 'sales' });
  });

  // Its aggregate is the only SQL on the dashboard, so no other widget opens its connection.
  it("runs a tool-backed chart's aggregate on its connection when it is the dashboard's only widget", async () => {
    const toolChart = (connectionId: string | null) =>
      widget('tool-chart', { type: 'chart', connectionId, dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} }, config: { aggregate: { query: 'SELECT agg', values: { N: 0 } } } });
    for (const [connectionId, ranOnId] of [['sales', 'sales'], [null, 'default']] as const) {
      runQuery.mockClear();
      state.widgets = [toolChart(connectionId)];

      const { results } = await refresh();

      expect(results).toEqual([{ widget_id: 'tool-chart', config: expect.objectContaining({ aggregate: { query: 'SELECT agg', values: { N: 1 } } }) }]);
      expect(ranOn()).toEqual({ 'SELECT agg': ranOnId });
    }
  });

  it("fails only the aggregate of a tool-backed chart whose connection can't be used, refreshing its rows", async () => {
    state.widgets = [widget('tool-chart', { type: 'chart', connectionId: 'broken', dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} }, config: { aggregate: { query: 'SELECT agg', values: { N: 0 } } } })];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { results } = await refresh();
      expect(results).toEqual([
        {
          widget_id: 'tool-chart',
          config: expect.objectContaining({ aggregate: { query: 'SELECT agg', values: { N: 0 } } }),
          partial_error: 'aggregate: The connection "broken" this widget runs on can\'t be used',
        },
      ]);
      expect(runQuery).not.toHaveBeenCalled();
      expect(state.updates).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refuses the refresh whole when no connection can be used, as with one', async () => {
    state.widgets = [widget('gone', { query: 'SELECT 2', connectionId: 'broken' })];
    await expect(refresh()).rejects.toBeInstanceOf(NoSnowflakeConnectionError);
    expect(runQuery).not.toHaveBeenCalled();
  });
});

// A widget's error is queryFailure's; every caller says who reads it, so none gets the driver's text.
// data_updated_at clears other tabs' flags, so a write that kept some old rows must not bump it.
describe("refreshDashboardWidgets and a widget row's data_updated_at", () => {
  const grains = { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT day' }, { key: 'week', query: 'SELECT week' }] }, aggregate: { query: 'SELECT agg' } };
  /** runQuery failing the statements that name one of `failing`. */
  const failing = (...failing: string[]) =>
    runQuery.mockImplementation(async (_conn, sql) => {
      if (failing.some((name) => sql.includes(name))) throw new Error('boom');
      return oneRow();
    });
  const written = async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { results } = await refresh();
    expect(results.filter((r) => 'error' in r)).toEqual([]);
    return state.sets;
  };
  afterEach(() => {
    runQuery.mockReset().mockImplementation(async () => oneRow());
    vi.restoreAllMocks();
  });

  it('bumps it with updated_at when every query of a flat widget and a granular chart came back', async () => {
    state.widgets = [widget('flat', { query: 'SELECT 1' }), widget('chart', { type: 'chart', config: grains })];
    const sets = await written();
    expect(sets).toHaveLength(2);
    for (const set of sets) expect(set).toEqual({ config: expect.anything(), updatedAt: expect.any(Date), dataUpdatedAt: set.updatedAt });
  });

  it("writes only updated_at when a chart's aggregate failed", async () => {
    failing('SELECT agg');
    state.widgets = [widget('flat-chart', { type: 'chart', query: 'SELECT 1', config: { aggregate: { query: 'SELECT agg', values: { N: 0 } } } }), widget('chart', { type: 'chart', config: grains })];
    const sets = await written();
    expect(sets).toHaveLength(2);
    for (const set of sets) expect(set).toEqual({ config: expect.anything(), updatedAt: expect.any(Date) });
  });

  it('writes only updated_at when some grains failed and others came back', async () => {
    failing('SELECT week');
    state.widgets = [widget('chart', { type: 'chart', config: grains })];
    const sets = await written();
    expect(sets).toEqual([{ config: expect.anything(), updatedAt: expect.any(Date) }]);
  });
});

describe('refreshDashboardWidgets: a failed widget', () => {
  it('requires clientErrors', () => {
    // @ts-expect-error -- a caller that doesn't choose doesn't compile.
    const args: Parameters<typeof refreshDashboardWidgets>[0] = { dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: true };
    expect(args).not.toHaveProperty('clientErrors');
  });

  // The failed save is the app database's, with a generic message of its own, not the warehouse's.
  it('maps the driver text by clientErrors, never returning it', async () => {
    const { DrizzleQueryError } = await import('drizzle-orm');
    const denied = "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'";
    runQuery.mockImplementation(async (_conn, sql) => {
      if (sql === 'SELECT 1') throw new Error(denied, { cause: { sqlState: '42501', code: '003001' } });
      return oneRow();
    });
    state.updateError = new DrizzleQueryError('update "dashboard_widgets" set "config" = $1 where "dashboard_widgets"."id" = $2', ['ZZ_SECRET_ROWS', 'unsaved'], new Error('deadlock detected'));
    state.widgets = [widget('denied', { query: 'SELECT 1' }), widget('unsaved', { query: 'SELECT 2' })];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const errors = async (clientErrors: { showInputError: boolean }) =>
        (await refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: true, clientErrors })).results.map(
          (r) => ('error' in r ? r.error : undefined),
        );

      expect(state.updateError.message).toContain('ZZ_SECRET_ROWS');
      expect(await errors({ showInputError: true })).toEqual([
        "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'",
        REFRESH_SAVE_FAILED_MESSAGE,
      ]);
      expect(await errors({ showInputError: false })).toEqual([
        'The query failed. Someone who can edit it can see why.',
        REFRESH_SAVE_FAILED_MESSAGE,
      ]);
    } finally {
      errorSpy.mockRestore();
      runQuery.mockImplementation(async () => oneRow());
    }
  });

  // A tool's network or upstream login failure isn't the widget's to fix; its own words still are.
  it("answers a tool's network or login failure generically, keeps its own words redacted, and logs only codes", async () => {
    const tool = widget('tool', { dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} } });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const errorFor = async (failure: Error, showInputError = true) => {
        fetchToolWidgetData.mockRejectedValueOnce(failure);
        state.widgets = [tool];
        const [result] = (await refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: false, clientErrors: { showInputError } })).results;
        return 'error' in result ? result.error : undefined;
      };
      const refused = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.4.1.7:443 zz-secret', { cause: { code: 'ECONNREFUSED' } }) });
      expect(await errorFor(refused)).toBe(TOOL_FAILED_MESSAGE);
      expect(await errorFor(new ToolApiError('Linear API 401: invalid token zz-secret', 401))).toBe(TOOL_FAILED_MESSAGE);
      // An outage is the tool's, not the warehouse's, to an editor and a viewer alike.
      expect(await errorFor(new ToolApiError('Linear API 503: zz-secret upstream unavailable', 503))).toBe('The tool is unavailable. Try again later.');
      expect(await errorFor(new ToolApiError('Linear API 503: zz-secret upstream unavailable', 503), false)).toBe('The tool is unavailable. Try again later.');
      const invalid = () => new ToolApiError('Linear API 400: Invalid filter project for account "svc@zz-secret.example.com"', 400);
      expect(await errorFor(invalid())).toBe('Linear API 400: Invalid filter project for account "[redacted]"');
      expect(await errorFor(invalid(), false)).toBe('The query failed. Someone who can edit it can see why.');
      const logged = errorSpy.mock.calls.flat().join('\n');
      expect(logged).toContain('[dashboard] widget tool of dashboard d1 failed: tool error, code ECONNREFUSED');
      expect(logged).toContain('[dashboard] widget tool of dashboard d1 failed: tool error, http 401');
      expect(logged).toContain('[dashboard] widget tool of dashboard d1 failed: tool error, http 503');
      expect(logged).not.toMatch(/zz-secret|invalid token|10\.4\.1\.7/);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// W.11: with two or more connections, a widget's failure names its own, by the org's label; never the driver's text.
describe('refreshDashboardWidgets: a failure names its connection', () => {
  const CONNECTIONS = [
    { id: 'warehouse', type: 'snowflake', label: 'Warehouse', enabled: true, default: true },
    { id: 'marketing', type: 'bigquery', label: 'Marketing', enabled: true },
    { id: 'broken', type: 'postgres', label: 'Broken', enabled: true },
  ];
  const SECRET = "Failed to connect to zz-secret.internal:5432 as user 'zz_svc'";
  const DENIED = "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'";
  /** runQuery failing every statement on `id` with `error`. */
  const failOn = (id: string, error: () => Error) =>
    runQuery.mockImplementation(async (conn, _sql) => {
      if (conn.id === id) throw error();
      return oneRow();
    });
  const errorsBy = async (showInputError: boolean) => {
    const { results } = await refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: false, clientErrors: { showInputError } });
    expect(JSON.stringify(results)).not.toMatch(/zz.secret|zz_svc/i);
    return Object.fromEntries(results.map((r) => [r.widget_id, 'error' in r ? r.error : 'partial_error' in r ? `partial: ${r.partial_error}` : undefined]));
  };
  beforeEach(() => {
    listPortableConnections.mockResolvedValue(CONNECTIONS);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    listPortableConnections.mockReset().mockResolvedValue([]);
    runQuery.mockReset().mockImplementation(async () => oneRow());
    vi.restoreAllMocks();
  });

  it("fails only the failing connection's widgets, naming it, to an editor and a viewer alike", async () => {
    failOn('marketing', () => new Error(SECRET));
    state.widgets = [
      widget('default', { query: 'SELECT 1' }),
      widget('campaigns', { query: 'SELECT 2', connectionId: 'marketing' }),
      widget('stored-sql', { dataSource: { kind: 'sql', connectionId: 'marketing', query: 'SELECT 3' } }),
    ];
    for (const showInputError of [true, false]) {
      expect(await errorsBy(showInputError)).toEqual({
        default: undefined,
        campaigns: "Marketing (BigQuery) didn't answer. Try again later.",
        'stored-sql': "Marketing (BigQuery) didn't answer. Try again later.",
      });
    }
  });

  it("names the org's default by the connection it resolved to", async () => {
    failOn('default', () => new Error(SECRET));
    state.widgets = [widget('legacy', { query: 'SELECT 1' }), widget('campaigns', { query: 'SELECT 2', connectionId: 'marketing' })];
    expect(await errorsBy(false)).toEqual({ legacy: "Warehouse (Snowflake) didn't answer. Try again later.", campaigns: undefined });
  });

  it("puts the name before the SQL's own error, redacted to an editor and hidden from a viewer", async () => {
    failOn('marketing', () => new Error(DENIED, { cause: { sqlState: '42501', code: '003001' } }));
    state.widgets = [widget('campaigns', { query: 'SELECT 2', connectionId: 'marketing' })];
    expect(await errorsBy(true)).toEqual({
      campaigns: "Marketing (BigQuery): Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'",
    });
    expect(await errorsBy(false)).toEqual({ campaigns: 'Marketing (BigQuery): The query failed. Someone who can edit it can see why.' });
  });

  it("names a connection that can't be used by its label", async () => {
    state.widgets = [widget('ok', { query: 'SELECT 1', connectionId: 'marketing' }), widget('gone', { query: 'SELECT 2', connectionId: 'broken' })];
    expect(await errorsBy(false)).toEqual({ ok: undefined, gone: "This widget's connection, Broken (PostgreSQL), can't be used" });
  });

  it("names it in a granular chart's failed grain and aggregate", async () => {
    failOn('marketing', () => new Error(SECRET));
    state.widgets = [
      widget('chart', { type: 'chart', connectionId: 'marketing', config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT day' }] } } }),
      widget('tool-chart', { type: 'chart', connectionId: 'marketing', dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} }, config: { aggregate: { query: 'SELECT agg', values: { N: 0 } } } }),
    ];
    expect(await errorsBy(false)).toEqual({
      chart: "All grains failed — day: Marketing (BigQuery) didn't answer. Try again later.",
      'tool-chart': "partial: aggregate: Marketing (BigQuery) didn't answer. Try again later.",
    });
  });

  it("doesn't name a connection for the row cap, the widget's own SQL to fix", async () => {
    runQuery.mockImplementation(async (conn) => (conn.id === 'marketing' ? { ...oneRow(), truncated: true } : oneRow()));
    state.widgets = [
      widget('campaigns', { query: 'SELECT 2', connectionId: 'marketing' }),
      widget('stored-sql', { dataSource: { kind: 'sql', connectionId: 'marketing', query: 'SELECT 3' } }),
    ];
    const rowCap = new SavedSqlRowLimitError().message;
    expect(await errorsBy(false)).toEqual({ campaigns: rowCap, 'stored-sql': rowCap });
  });

  it("doesn't name a connection for a tool's own failure", async () => {
    fetchToolWidgetData.mockRejectedValueOnce(new ToolApiError('Linear API 401: invalid token zz-secret', 401));
    state.widgets = [widget('tool', { connectionId: 'marketing', dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} } })];
    expect(await errorsBy(false)).toEqual({ tool: TOOL_FAILED_MESSAGE });
  });

  // The whole refusal names them as a widget's error does, by id only when the org lists none.
  it("refuses the refresh naming each connection that can't be used by its label, else its id", async () => {
    resolveWarehouse.mockImplementation(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
      if (chosen) chosen.id = id ?? 'warehouse';
      return null;
    });
    try {
      state.widgets = [
        widget('gone', { query: 'SELECT 1', connectionId: 'broken' }),
        widget('campaigns', { query: 'SELECT 2', connectionId: 'marketing' }),
        widget('unlisted', { query: 'SELECT 3', connectionId: 'zz_unlisted' }),
      ];
      const refused = refresh();
      await expect(refused).rejects.toBeInstanceOf(NoSnowflakeConnectionError);
      await expect(refused).rejects.toThrow('No connection these widgets run on can be used: Broken (PostgreSQL), Marketing (BigQuery), "zz_unlisted"');
      state.widgets = [widget('legacy', { query: 'SELECT 1' }), widget('pinned', { query: 'SELECT 2', connectionId: 'warehouse' })];
      await expect(refresh()).rejects.toThrow(/^No connection these widgets run on can be used: Warehouse \(Snowflake\)$/);
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      resolveWarehouse.mockReset().mockImplementation(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
        if (chosen) chosen.id = id ?? 'warehouse';
        return id === 'broken' ? null : { id: id ?? 'default' };
      });
    }
  });

  it.each([
    ['one connection is enabled', async () => CONNECTIONS.map((c) => ({ ...c, enabled: c.id === 'warehouse' }))],
    ["the org's connections can't be read", async () => Promise.reject(new Error('config unreadable'))],
  ])('words the errors as before when %s', async (_case, listed) => {
    listPortableConnections.mockImplementation(listed);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    failOn('marketing', () => new Error(SECRET));
    state.widgets = [widget('campaigns', { query: 'SELECT 2', connectionId: 'marketing' }), widget('gone', { query: 'SELECT 3', connectionId: 'broken' })];
    expect(await errorsBy(false)).toEqual({ campaigns: QUERY_FAILED_MESSAGE, gone: 'The connection "broken" this widget runs on can\'t be used' });
  });
});
