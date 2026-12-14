import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';

/**
 * refreshDashboardWidgets on a connection of another engine than Snowflake:
 * the widget's query, grains and aggregate run through that
 * connection's adapter, bound in its dialect, capped, under the refresh's
 * deadline and the org's host policy, and the client is closed afterwards.
 * Snowflake widgets beside them keep their pooled login (now on its adapter runQuery). The
 * DB, the warehouse and the limit check are mocked; the refresh is real.
 */

const ORG = '66666666-6666-4666-8666-666666666666';
const DASHBOARD = { id: 'd1', orgId: ORG, userId: 'owner' };

const state = vi.hoisted(() => ({ widgets: [] as unknown[], logged: [] as { sqlText: string; connectionId: string | null; rowCount: number | null }[] }));
const selectWhere = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => state.widgets));
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: {
    insert: () => ({ values: async (row: (typeof state.logged)[number]) => void state.logged.push(row) }),
    select: () => ({ from: () => ({ where: async () => selectWhere() }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
}));
// 'app_db' is Postgres: no Snowflake login, as connectWarehouse reports it.
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string; type?: string }) => {
    if (chosen) Object.assign(chosen, { id: id ?? 'warehouse', type: id === 'app_db' ? 'postgres' : 'snowflake' });
    return id === 'app_db' ? null : { id: id ?? 'default' };
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
// SnowflakeClient.runQuery on the pooled connection resolveWarehouse returned.
const snowflakeRunQuery = vi.hoisted(() => vi.fn(async (_conn: unknown, _sql: string, _options: RunQueryOptions): Promise<QueryResult> => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } })));
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: object | null) => conn && { runQuery: (sql: string, options: RunQueryOptions) => snowflakeRunQuery(conn, sql, options) },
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

const runQuery = vi.hoisted(() =>
  vi.fn(async (sql: string, _options: RunQueryOptions): Promise<QueryResult> => ({
    columns: ['d', 'n'],
    rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }],
    truncated: false,
    usage: { durationMs: 1 },
  })),
);
const close = vi.hoisted(() => vi.fn(async () => {}));
const connect = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ runQuery, close })));
const isInputError = vi.hoisted(() => vi.fn((_error: unknown) => false));
// The org's connections, for the names a refusal gives; none listed by default, as with one.
const listPortableConnections = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<{ id: string; type: string; label: string; enabled: boolean }[]> => []));
// 'lake' is BigQuery (@name binds), for the cases that need a named bind style.
vi.mock('@/lib/warehouse/connections', () => ({
  listPortableConnections,
  getConnection: async (_orgId: string, id: string) =>
    id === 'app_db' || id === 'lake'
      ? { id, type: id === 'lake' ? 'bigquery' : 'postgres', settings: { host: 'db.example.com' }, secrets: { password: 'pw' }, adapter: { connect, isInputError } }
      : null,
}));

const { refreshDashboardWidgets, NoSnowflakeConnectionError } = await import('./refresh');
const { QUERY_FAILED_MESSAGE, QUERY_INPUT_HIDDEN_MESSAGE } = await import('@/lib/warehouse/query-failure');
const { SAVED_SQL_MAX_ROWS } = await import('@/lib/warehouse/saved-sql');
const { LARGE_RESULT_MAX_BYTES } = await import('@/lib/warehouse/result-size');
const { QUERY_DEADLINES_MS } = await import('@/lib/warehouse/deadlines');

const RANGE = { preset: 'custom', start: '2026-01-01', end: '2026-01-31' };
const widget = (id: string, over: Record<string, unknown>) => ({
  id, dashboardId: 'd1', type: 'table', query: null, queryParams: null, dataSource: null, connectionId: null, config: {}, ...over,
});
const refresh = (filterValues: Record<string, unknown> = {}) =>
  refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues, persist: true, clientErrors: { showInputError: true } });

beforeEach(() => {
  runQuery.mockClear();
  snowflakeRunQuery.mockClear();
  connect.mockClear();
  close.mockClear();
  selectWhere.mockClear();
  state.logged = [];
});

describe('refreshDashboardWidgets on another engine', () => {
  it("runs a Postgres widget's query, grains and aggregate through its adapter, with $n binds and date-cast range bounds", async () => {
    state.widgets = [
      widget('chart', {
        type: 'chart',
        connectionId: 'app_db',
        queryParams: { region: 'region' },
        config: {
          timeRange: RANGE,
          granularity: { active: 'day', options: [{ key: 'day', query: "SELECT d, n FROM t WHERE d BETWEEN :range_start AND :range_end AND region IN (:region) AND note <> ':region'" }] },
          aggregate: { query: 'SELECT 99 AS n /* aggregate */ FROM t WHERE region IN (:region)' },
        },
      }),
      widget('snowflake', { query: 'SELECT 1', connectionId: 'finance' }),
    ];

    const { results } = await refresh({ region: ['EU', 'US'] });

    expect(results.filter((r) => 'error' in r)).toEqual([]);
    expect(runQuery.mock.calls).toEqual([
      [
        "SELECT d, n FROM t WHERE d BETWEEN CAST($1 AS DATE) AND CAST($2 AS DATE) AND region IN ($3, $4) AND note <> ':region'",
        { maxRows: SAVED_SQL_MAX_ROWS, maxBytes: LARGE_RESULT_MAX_BYTES, timeoutMs: QUERY_DEADLINES_MS['dashboard-refresh'], params: ['2026-01-01', '2026-01-31', 'EU', 'US'] },
      ],
      ['SELECT 99 AS n /* aggregate */ FROM t WHERE region IN ($1, $2)', expect.objectContaining({ params: ['EU', 'US'] })],
    ]);
    const chart = results.find((r) => r.widget_id === 'chart') as { config: { aggregate: { values: unknown } } };
    expect(chart.config.aggregate.values).toEqual({ d: '2026-01-01', n: 99 });
    // The Snowflake widget beside it: its pooled login, as before.
    expect(snowflakeRunQuery).toHaveBeenCalledTimes(1);
    // One client for the connection, under the org's host policy, closed when the refresh ends.
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0][2]).toEqual({ hostPolicy: { allowPrivate: expect.any(Boolean) } });
    expect(close).toHaveBeenCalledTimes(1);
    expect(state.logged.filter((r) => r.connectionId === 'app_db')).toHaveLength(2);
  });

  // A session engine runs its client's calls one after another, and a call's limit counts its wait: each
  // query is sent when the one before it settles, so its 5 minutes start then. BigQuery's run at once.
  it("sends a Postgres client's queries one at a time, so each one's deadline starts when it is sent, and BigQuery's at once", async () => {
    const running = { now: 0, max: 0 };
    runQuery.mockImplementation(async () => {
      running.max = Math.max(running.max, ++running.now);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running.now--;
      return { columns: ['n'], rows: [{ n: 1 }], truncated: false, usage: { durationMs: 1 } };
    });
    try {
      state.widgets = ['a', 'b', 'c'].map((id) => widget(id, { query: `SELECT n FROM ${id}`, connectionId: 'app_db' }));
      const { results } = await refresh();
      expect(results.filter((r) => 'error' in r)).toEqual([]);
      expect(runQuery).toHaveBeenCalledTimes(3);
      expect(running.max).toBe(1);

      running.max = 0;
      state.widgets = ['a', 'b', 'c'].map((id) => widget(id, { query: `SELECT n FROM ${id}`, connectionId: 'lake' }));
      resolveWarehouse.mockImplementationOnce(async (_ctx, id, chosen) => (Object.assign(chosen!, { id, type: 'bigquery' }), null));
      expect((await refresh()).results.filter((r) => 'error' in r)).toEqual([]);
      expect(running.max).toBe(3);
    } finally {
      runQuery.mockReset().mockImplementation(async (sql: string) => ({
        columns: ['d', 'n'],
        rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }],
        truncated: false,
        usage: { durationMs: 1 },
      }));
    }
  });

  // Whatever stalled two in a row (a lock, say) would stall each: the refresh would hold the database for one limit after another.
  it("fails a Postgres client's queued queries unsent once two of them in a row time out", async () => {
    const { QueryTimeoutError } = await import('@/lib/warehouse/errors');
    state.widgets = ['a', 'b', 'c'].map((id) => widget(id, { query: `SELECT n FROM ${id}`, connectionId: 'app_db' }));
    runQuery
      .mockRejectedValueOnce(new QueryTimeoutError('timeout', QUERY_DEADLINES_MS['dashboard-refresh']))
      .mockRejectedValueOnce(new QueryTimeoutError('timeout', QUERY_DEADLINES_MS['dashboard-refresh']));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { results } = await refresh();

    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(results).toEqual([
      { widget_id: 'a', error: expect.stringMatching(/^Query timed out after 300s/) },
      { widget_id: 'b', error: expect.stringMatching(/^Query timed out after 300s/) },
      { widget_id: 'c', error: 'Not run: two queries before it on this connection timed out' },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  // One slow widget, the role's own statement_timeout say, fails alone: the queries behind it are sent.
  it("sends every query behind one Postgres timeout, a chart's aggregate included", async () => {
    const { QueryTimeoutError } = await import('@/lib/warehouse/errors');
    state.widgets = [
      widget('chart', { type: 'chart', query: 'SELECT d, n FROM t', connectionId: 'app_db', config: { aggregate: { query: 'SELECT 99 AS n /* aggregate */ FROM t', values: { n: 1 } } } }),
      widget('slow', { query: 'SELECT n FROM slow', connectionId: 'app_db' }),
      widget('kpi', { query: 'SELECT n FROM kpi', connectionId: 'app_db' }),
    ];
    runQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('slow')) throw new QueryTimeoutError('timeout', 30_000);
      return { columns: ['d', 'n'], rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }], truncated: false, usage: { durationMs: 1 } };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { results } = await refresh();

      expect(runQuery).toHaveBeenCalledTimes(4);
      expect(results.filter((r) => 'error' in r)).toEqual([{ widget_id: 'slow', error: expect.stringMatching(/^Query timed out after 30s/) }]);
      const chart = results.find((r) => r.widget_id === 'chart') as { config: { aggregate: { values: unknown } } };
      expect(chart.config.aggregate.values).toEqual({ d: '2026-01-01', n: 99 });
      expect(results.find((r) => r.widget_id === 'kpi')).not.toHaveProperty('error');
    } finally {
      runQuery.mockReset().mockImplementation(async (sql: string) => ({
        columns: ['d', 'n'],
        rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }],
        truncated: false,
        usage: { durationMs: 1 },
      }));
    }
  });

  // A chart's grains are queued next to each other: one slow chart is one slow widget, however many grains time out.
  const grains = (table: string) => ({
    granularity: { active: 'day', options: ['day', 'week', 'month'].map((key) => ({ key, query: `SELECT d, n FROM ${table} /* ${key} */` })) },
  });
  it("counts a chart's timed-out grains as one slow widget, so the queries behind it are sent", async () => {
    const { QueryTimeoutError } = await import('@/lib/warehouse/errors');
    state.widgets = [
      widget('chart', { type: 'chart', query: 'SELECT d, n FROM t', connectionId: 'app_db', config: { aggregate: { query: 'SELECT 99 AS n /* aggregate */ FROM t', values: { n: 1 } } } }),
      widget('slow-chart', { type: 'chart', connectionId: 'app_db', config: grains('slow') }),
      widget('kpi', { query: 'SELECT n FROM kpi', connectionId: 'app_db' }),
      widget('table', { query: 'SELECT n FROM tbl', connectionId: 'app_db' }),
    ];
    runQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('slow')) throw new QueryTimeoutError('timeout', 30_000);
      return { columns: ['d', 'n'], rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }], truncated: false, usage: { durationMs: 1 } };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const showInputError of [true, false]) {
        runQuery.mockClear();
        const { results } = await refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: showInputError, clientErrors: { showInputError } });

        // The chart, three grains, the KPI, the table and the chart's aggregate: all sent.
        expect(runQuery).toHaveBeenCalledTimes(7);
        expect(results.filter((r) => 'error' in r)).toEqual([{ widget_id: 'slow-chart', error: expect.stringMatching(/timed out/) }]);
        const chart = results.find((r) => r.widget_id === 'chart') as { config: { aggregate: { values: unknown } } };
        expect(chart.config.aggregate.values).toEqual({ d: '2026-01-01', n: 99 });
      }
    } finally {
      runQuery.mockReset().mockImplementation(async (sql: string) => ({
        columns: ['d', 'n'],
        rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }],
        truncated: false,
        usage: { durationMs: 1 },
      }));
    }
  });

  it('still fails the queue unsent once a slow chart and the widget after it time out', async () => {
    const { QueryTimeoutError } = await import('@/lib/warehouse/errors');
    state.widgets = [
      widget('slow-chart', { type: 'chart', connectionId: 'app_db', config: grains('slow') }),
      widget('slow', { query: 'SELECT n FROM slow', connectionId: 'app_db' }),
      widget('kpi', { query: 'SELECT n FROM kpi', connectionId: 'app_db' }),
    ];
    runQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('slow')) throw new QueryTimeoutError('timeout', 30_000);
      return { columns: ['n'], rows: [{ n: 1 }], truncated: false, usage: { durationMs: 1 } };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { results } = await refresh();

      expect(runQuery).toHaveBeenCalledTimes(4);
      expect(results.find((r) => r.widget_id === 'kpi')).toEqual({ widget_id: 'kpi', error: 'Not run: two queries before it on this connection timed out' });
    } finally {
      runQuery.mockReset().mockImplementation(async (sql: string) => ({
        columns: ['d', 'n'],
        rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }],
        truncated: false,
        usage: { durationMs: 1 },
      }));
    }
  });

  // "In a row": a query that succeeds, or fails otherwise, between two slow widgets resets the count.
  it('sends every query when something other than a timeout runs between two slow widgets', async () => {
    const { QueryTimeoutError } = await import('@/lib/warehouse/errors');
    state.widgets = ['slow1', 'ok', 'slow2', 'kpi'].map((id) => widget(id, { query: `SELECT n FROM ${id}`, connectionId: 'app_db' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const between of ['succeeds', 'fails'] as const) {
        runQuery.mockClear();
        runQuery.mockImplementation(async (sql: string) => {
          if (sql.includes('slow')) throw new QueryTimeoutError('timeout', 30_000);
          if (sql.includes(' ok') && between === 'fails') throw new Error('connection reset');
          return { columns: ['n'], rows: [{ n: 1 }], truncated: false, usage: { durationMs: 1 } };
        });

        const { results } = await refresh();

        expect(runQuery).toHaveBeenCalledTimes(4);
        expect(results.filter((r) => 'error' in r).map((r) => r.widget_id)).toEqual(between === 'succeeds' ? ['slow1', 'slow2'] : ['slow1', 'ok', 'slow2']);
        expect(results.find((r) => r.widget_id === 'kpi')).not.toHaveProperty('error');
      }
    } finally {
      runQuery.mockReset().mockImplementation(async (sql: string) => ({
        columns: ['d', 'n'],
        rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }],
        truncated: false,
        usage: { durationMs: 1 },
      }));
    }
  });

  it('fails a widget whose result is over the cap rather than plotting part of it', async () => {
    state.widgets = [widget('big', { query: 'SELECT n FROM t', connectionId: 'app_db' })];
    runQuery.mockResolvedValueOnce({ columns: ['n'], rows: [{ n: 1 }], truncated: true, usage: { durationMs: 1 } });

    const { results } = await refresh();

    expect(results).toEqual([{ widget_id: 'big', error: expect.stringMatching(/more than 100,000 rows/) }]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("for a client, shows another engine's SQL error only as its adapter classes it, and the cap's", async () => {
    state.widgets = [
      widget('bad-sql', { query: 'SELECT n FROM missing', connectionId: 'app_db' }),
      widget('down', { query: 'SELECT n FROM t', connectionId: 'app_db' }),
      widget('big', { query: 'SELECT n FROM big', connectionId: 'app_db' }),
    ];
    const inputError = Object.assign(new Error('relation "missing" does not exist'), { code: '42P01' });
    runQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('missing')) throw inputError;
      if (sql.includes('big')) return { columns: ['n'], rows: [{ n: 1 }], truncated: true, usage: { durationMs: 1 } };
      throw new Error('connect ETIMEDOUT db.internal.example.com:5432');
    });
    isInputError.mockImplementation((error) => error === inputError);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = (showInputError: boolean) =>
      refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: false, clientErrors: { showInputError } });

    try {
      expect((await run(true)).results).toEqual([
        { widget_id: 'bad-sql', error: 'relation "missing" does not exist' },
        { widget_id: 'down', error: QUERY_FAILED_MESSAGE },
        { widget_id: 'big', error: expect.stringMatching(/more than 100,000 rows/) },
      ]);
      expect((await run(false)).results).toEqual([
        { widget_id: 'bad-sql', error: QUERY_INPUT_HIDDEN_MESSAGE },
        { widget_id: 'down', error: QUERY_FAILED_MESSAGE },
        { widget_id: 'big', error: expect.stringMatching(/more than 100,000 rows/) },
      ]);
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('db.internal');
    } finally {
      runQuery.mockReset();
      runQuery.mockImplementation(async (sql: string) => ({ columns: ['d', 'n'], rows: [{ d: '2026-01-01', n: sql.includes('aggregate') ? 99 : 1 }], truncated: false, usage: { durationMs: 1 } }));
      isInputError.mockReset();
      isInputError.mockReturnValue(false);
      errorLog.mockRestore();
    }
  });

  it("fails only its own widgets when the adapter can't connect, saying so to a client and logging the code", async () => {
    state.widgets = [widget('pg', { query: 'SELECT 1', connectionId: 'app_db' }), widget('sf', { query: 'SELECT 2', connectionId: 'finance' })];
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const showInputError of [true, false]) {
        connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED ZZ_SECRET_HOST:5432', { cause: { code: 'ECONNREFUSED' } }));
        const { results } = await refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: false, clientErrors: { showInputError } });
        expect(results).toEqual([
          { widget_id: 'pg', error: 'The connection "app_db" this widget runs on can\'t be used' },
          { widget_id: 'sf', config: expect.anything() },
        ]);
      }
      expect(runQuery).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith('[dashboard] Could not connect to "app_db": code ECONNREFUSED');
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ZZ_SECRET');
    } finally {
      errorLog.mockRestore();
    }
  });

  it("shows a client a bind error of another engine's dialect as the widget's own", async () => {
    // BigQuery names an array's binds region__0, …: a declared param of that name can't be told apart.
    state.widgets = [widget('bind', { query: 'SELECT n FROM t WHERE region IN (:region)', queryParams: { region: 'region', region__0: 'region' }, connectionId: 'lake' })];
    resolveWarehouse.mockImplementation(async (_ctx, id, chosen) => (Object.assign(chosen!, { id, type: 'bigquery' }), null));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = (showInputError: boolean) =>
      refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: { region: ['EU'] }, persist: false, clientErrors: { showInputError } });
    try {
      expect((await run(true)).results).toEqual([{ widget_id: 'bind', error: "Can't bind :region: its values would be named like the declared param :region__0" }]);
      expect((await run(false)).results).toEqual([{ widget_id: 'bind', error: QUERY_INPUT_HIDDEN_MESSAGE }]);
      expect(runQuery).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      resolveWarehouse.mockReset();
      resolveWarehouse.mockImplementation(async (_ctx, id, chosen) => {
        if (chosen) Object.assign(chosen, { id: id ?? 'warehouse', type: id === 'app_db' ? 'postgres' : 'snowflake' });
        return id === 'app_db' ? null : ({ id: id ?? 'default' } as never);
      });
      errorLog.mockRestore();
    }
  });

  it("refuses the refresh naming the connection, not Snowflake, when an org's only connection can't connect", async () => {
    state.widgets = [widget('pg', { query: 'SELECT 1', connectionId: 'app_db' })];
    connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});

    const refused = refresh();
    await expect(refused).rejects.toBeInstanceOf(NoSnowflakeConnectionError);
    await expect(refused).rejects.toThrow('No connection these widgets run on can be used: "app_db"');
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("refuses the refresh naming each connection by its label, never the driver's text, when none can connect", async () => {
    listPortableConnections.mockResolvedValueOnce([
      { id: 'app_db', type: 'postgres', label: 'App DB', enabled: true },
      { id: 'lake', type: 'bigquery', label: 'Marketing', enabled: true },
    ]);
    state.widgets = [widget('pg', { query: 'SELECT 1', connectionId: 'app_db' }), widget('bq', { query: 'SELECT 2', connectionId: 'lake' })];
    resolveWarehouse.mockImplementation(async (_ctx, id, chosen) => (Object.assign(chosen!, { id, type: id === 'lake' ? 'bigquery' : 'postgres' }), null));
    connect.mockRejectedValue(new Error("connect ECONNREFUSED zz-secret.internal:5432 as user 'zz_svc'"));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refused = refresh();
      await expect(refused).rejects.toBeInstanceOf(NoSnowflakeConnectionError);
      await expect(refused).rejects.toThrow(/^No connection these widgets run on can be used: App DB \(PostgreSQL\), Marketing \(BigQuery\)$/);
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      connect.mockReset().mockImplementation(async () => ({ runQuery, close }));
      resolveWarehouse.mockReset().mockImplementation(async (_ctx, id, chosen) => {
        if (chosen) Object.assign(chosen, { id: id ?? 'warehouse', type: id === 'app_db' ? 'postgres' : 'snowflake' });
        return id === 'app_db' ? null : ({ id: id ?? 'default' } as never);
      });
      vi.restoreAllMocks();
    }
  });

  it('closes an opened client when re-reading the unset widgets fails', async () => {
    state.widgets = [widget('pg', { query: 'SELECT 1', connectionId: 'app_db' }), widget('unset', { query: 'SELECT 2' })];
    // The first read loads the widgets; the re-read of the unset ones, after app_db is open, fails.
    selectWhere.mockImplementationOnce(async () => state.widgets).mockRejectedValueOnce(new Error('metadata read failed'));

    await expect(refresh()).rejects.toThrow('metadata read failed');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes a client still connecting when resolving another connection fails', async () => {
    state.widgets = [widget('pg', { query: 'SELECT 1', connectionId: 'app_db' }), widget('sf', { query: 'SELECT 2', connectionId: 'finance' })];
    let connected!: () => void;
    connect.mockImplementationOnce(() => new Promise((resolve) => (connected = () => resolve({ runQuery, close }))));
    // app_db resolves and starts connecting; finance's resolution then fails before app_db's connect returns.
    resolveWarehouse
      .mockImplementationOnce(async (_ctx, id, chosen) => (Object.assign(chosen!, { id, type: 'postgres' }), null))
      .mockImplementationOnce(async () => {
        setTimeout(() => connected(), 5);
        throw new Error('settings read failed');
      });

    await expect(refresh()).rejects.toThrow('settings read failed');
    await new Promise((r) => setTimeout(r, 20));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
