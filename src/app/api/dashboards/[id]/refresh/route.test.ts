import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { NextRequest } from 'next/server';
import { QUERY_DEADLINES_MS, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { slowQueries } from '@/lib/warehouse/__fixtures__/slow-query';
import { QueryTimeoutError } from '@/lib/warehouse/errors';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';

/**
 * POST /api/dashboards/[id]/refresh when the dashboard's org is over a
 * warehouse limit: refused whole before a warehouse connection or any widget
 * query, nothing written, so the widgets keep their stored rows; a 429 the
 * page shows as a notice (useDashboard). The DB, auth, the warehouse and the
 * limit check are mocked; the route and refreshDashboardWidgets are real.
 */

const ORG = '66666666-6666-4666-8666-666666666666';
const DASHBOARD = { id: 'd1', orgId: ORG, userId: 'owner', filterValues: {}, filterDefinitions: [], isPublic: false, orgCanEdit: false };
const WIDGET = { id: 'w1', dashboardId: 'd1', type: 'table', query: 'SELECT 1', queryParams: null, dataSource: null, config: {} };

const state = vi.hoisted(() => ({ selects: [] as unknown[][], updates: 0, updateError: null as Error | null }));
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: {
    insert: () => ({ values: async () => undefined }),
    select: () => ({ from: () => ({ where: async () => state.selects.shift() ?? [] }) }),
    update: () => {
      state.updates++;
      return {
        set: () => ({
          where: async () => {
            if (state.updateError) throw state.updateError;
          },
        }),
      };
    },
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: 'owner', email: 'o@example.com' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG }));
const resolveWarehouse = vi.hoisted(() => vi.fn(async () => ({ id: 'conn' })));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
// SnowflakeClient.runQuery (the adapter's) on the connection resolveWarehouse returned; a stand-in SDK
// connection (one with execute) gets the real client.
const runQuery = vi.hoisted(() =>
  vi.fn(async (_conn: unknown, _sql: string, _options: RunQueryOptions): Promise<QueryResult> => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } })),
);
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>();
  return {
    ...actual,
    pooledSnowflakeClient: (conn: object | null) =>
      conn && ('execute' in conn ? actual.pooledSnowflakeClient(conn as never) : { runQuery: (sql: string, options: RunQueryOptions) => runQuery(conn, sql, options) }),
  };
});
const checkWarehouseLimits = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<unknown> => null));
// Per-query admission (withQueryLog), which a refresh must not go through.
const admitWarehouseQuery = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<void> => {}));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ checkWarehouseLimits, admitWarehouseQuery, noteWarehouseQueryDuration: () => {} }));
// The real tool fetch, unless a test makes its upstream call fail.
const fetchToolWidgetData = vi.hoisted(() => vi.fn());
vi.mock('@/lib/dashboards/data-sources', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dashboards/data-sources')>();
  fetchToolWidgetData.mockImplementation(actual.fetchToolWidgetData);
  return { ...actual, fetchToolWidgetData };
});
// One connection, so a failure names none: refresh.connections.test.ts covers how a failure names its connection.
vi.mock('@/lib/warehouse/connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/connections')>()),
  listPortableConnections: async () => [],
}));

const { POST } = await import('./route');
const { REFRESH_SAVE_FAILED_MESSAGE } = await import('@/lib/dashboards/refresh');
const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
const { TOOL_FAILED_MESSAGE, TOOL_SETTINGS_FAILED_MESSAGE, ToolApiError } = await import('@/lib/dashboards/data-sources/tool-failure');

const oneRow = (): QueryResult => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } });
/** The deadline runQuery was given. */
const deadlineOf = ({ timeoutMs, signal }: RunQueryOptions): QueryDeadline => ({ timeoutMs, ...(signal && { signal }) });

const refresh = (body: object = {}, signal?: AbortSignal) =>
  POST(new NextRequest('http://localhost/api/dashboards/d1/refresh', { method: 'POST', body: JSON.stringify(body), signal }), { params: Promise.resolve({ id: 'd1' }) });

beforeEach(() => {
  state.selects = [[DASHBOARD], [WIDGET]];
  state.updates = 0;
  resolveWarehouse.mockClear();
  runQuery.mockClear();
  checkWarehouseLimits.mockReset().mockResolvedValue(null);
  admitWarehouseQuery.mockReset().mockResolvedValue(undefined);
});

describe('POST /api/dashboards/[id]/refresh over a warehouse limit', () => {
  it("429s with the limit's message, running and writing nothing", async () => {
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    checkWarehouseLimits.mockResolvedValue(new WarehouseLimitError('warehouseQueriesPerHour', message));

    const res = await refresh();

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: message, warehouse_limit: true });
    expect(checkWarehouseLimits).toHaveBeenCalledWith(ORG);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(runQuery).not.toHaveBeenCalled();
    expect(state.updates).toBe(0);
  });

  it("429s without saving the request's filter values", async () => {
    checkWarehouseLimits.mockResolvedValue(new WarehouseLimitError('warehouseQueriesPerHour', 'Limit reached.'));

    const res = await refresh({ filter_values: { region: 'EMEA' } });

    expect(res.status).toBe(429);
    expect(state.updates).toBe(0);
  });

  it('saves the filter values of an admitted refresh', async () => {
    const res = await refresh({ filter_values: { region: 'EMEA' } });
    expect(res.status).toBe(200);
    // The dashboard's filters and the widget's rows.
    expect(state.updates).toBe(2);
  });

  it('admits a refresh near the cap whole: every widget, grain and aggregate runs and saves', async () => {
    const CHART = {
      id: 'w2', dashboardId: 'd1', type: 'chart', query: null, queryParams: null, dataSource: null,
      config: {
        granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }, { key: 'week', query: 'SELECT 3' }] },
        aggregate: { query: 'SELECT 4' },
      },
    };
    state.selects = [[DASHBOARD], [WIDGET, CHART]];
    // One query's slot left: per-query admission would refuse all but the first.
    admitWarehouseQuery.mockResolvedValueOnce(undefined).mockRejectedValue(new WarehouseLimitError('warehouseQueriesPerHour', 'Limit reached.'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await refresh();

    expect(res.status).toBe(200);
    const { results } = await res.json();
    expect(results.map((r: { widget_id: string }) => r.widget_id).sort()).toEqual(['w1', 'w2']);
    for (const r of results) {
      expect(r).not.toHaveProperty('error');
      expect(r).not.toHaveProperty('partial_error');
    }
    expect(results.find((r: { widget_id: string }) => r.widget_id === 'w2').config.aggregate.values).toEqual({ N: 1 });
    expect(checkWarehouseLimits).toHaveBeenCalledTimes(1);
    expect(runQuery).toHaveBeenCalledTimes(4);
    expect(state.updates).toBe(2);
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining('[dashboard] aggregate'));
    error.mockRestore();
  });

  it('refreshes as before under the limits', async () => {
    const res = await refresh();
    expect(res.status).toBe(200);
    expect(runQuery).toHaveBeenCalledTimes(1);
  });
});

// A refresh's widget queries are cancelled on the warehouse, not left running there.
describe('POST /api/dashboards/[id]/refresh: slow widget queries', () => {
  afterEach(() => {
    vi.useRealTimers();
    runQuery.mockReset().mockImplementation(async () => oneRow());
  });

  const TWO = { ...WIDGET, id: 'w2', query: 'SELECT 2' };
  // A viewer with filters of their own: a private refresh, which writes nothing shared.
  const VIEWED = { ...DASHBOARD, userId: 'someone-else', viewAccess: 'org', editAccess: 'private' };
  const PRIVATE_FILTERS = { filter_values: { region: 'EMEA' } };

  function slowWidgets(dashboard: object = DASHBOARD) {
    const slow = slowQueries();
    runQuery.mockImplementation((_conn, _sql, options) => slow.run(deadlineOf(options)));
    state.selects = [[dashboard], [WIDGET, TWO]];
    return slow;
  }

  it("are all cancelled when a private refresh's page goes away (the request is dropped), and nothing is saved", async () => {
    const slow = slowWidgets(VIEWED);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new AbortController();
    const response = refresh(PRIVATE_FILTERS, client.signal);
    await vi.waitFor(() => expect(slow.state.inFlight).toBe(2));
    client.abort();
    const { results } = await (await response).json();
    expect(results.map((r: { error?: string }) => r.error)).toEqual(['Query cancelled', 'Query cancelled']);
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['aborted', 'aborted'] });
    expect(state.updates).toBe(0);
    // Logged as aborted, not as a failure: nothing timed out.
    expect(warn.mock.calls).toEqual([['[dashboard] widget w1 of dashboard d1 aborted'], ['[dashboard] widget w2 of dashboard d1 aborted']]);
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it("logs a granular chart's dropped grains and the chart as aborted, not as all grains failed", async () => {
    const CHART = {
      id: 'w3', dashboardId: 'd1', type: 'chart', query: null, queryParams: null, dataSource: null,
      config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }, { key: 'week', query: 'SELECT 3' }] } },
    };
    const slow = slowWidgets(VIEWED);
    state.selects = [[VIEWED], [WIDGET, CHART]];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new AbortController();
    const response = refresh(PRIVATE_FILTERS, client.signal);
    await vi.waitFor(() => expect(slow.state.inFlight).toBe(3));
    client.abort();
    const { results } = await (await response).json();
    expect(results).toEqual([{ widget_id: 'w1', error: 'Query cancelled' }, { widget_id: 'w3', error: 'Query cancelled' }]);
    expect(warn.mock.calls.map(([line]) => line).sort()).toEqual([
      '[dashboard] grain day of widget w3 of dashboard d1 aborted',
      '[dashboard] grain week of widget w3 of dashboard d1 aborted',
      '[dashboard] widget w1 of dashboard d1 aborted',
      '[dashboard] widget w3 of dashboard d1 aborted',
    ]);
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it('are each cancelled at their deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const slow = slowWidgets();
    const response = refresh();
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['dashboard-refresh']);
    const { results } = await (await response).json();
    expect(results.map((r: { error?: string }) => r.error)).toEqual(['Query timed out after 300s. Narrow the query and try again.', 'Query timed out after 300s. Narrow the query and try again.']);
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['timeout', 'timeout'] });
  });

  it("aren't cancelled by a dropped request when the refresh saves the shared rows: the widgets' rows and the new filters are saved together", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    // A query that honours its signal, as the real ones do, and otherwise ends when the test says.
    runQuery.mockImplementation(
      (_conn, _sql, options) =>
        new Promise((resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new QueryTimeoutError('aborted', 1)), { once: true });
          void finished.then(() => resolve(oneRow()));
        }),
    );
    state.selects = [[DASHBOARD], [WIDGET, TWO]];
    const client = new AbortController();
    const response = refresh({ filter_values: { region: 'EMEA' } }, client.signal);
    await vi.waitFor(() => expect(runQuery).toHaveBeenCalledTimes(2));
    client.abort();
    finish();
    const { results } = await (await response).json();
    expect(results.map((r: { error?: string }) => r.error)).toEqual([undefined, undefined]);
    // Both widgets' rows, and the dashboard's filters.
    expect(state.updates).toBe(3);
  });
});

// A driver's text can name hosts and tables, or quote a widget's SQL.
describe("POST /api/dashboards/[id]/refresh: a widget's failed query", () => {
  const GENERIC = 'The warehouse could not run the query. Try again later.';
  const HIDDEN = 'The query failed. Someone who can edit it can see why.';
  // An org member who may view the dashboard but not edit it.
  const VIEWED = { ...DASHBOARD, userId: 'someone-else', viewAccess: 'org', editAccess: 'private' };
  const sqlError = () => new Error("Query execution failed: SQL compilation error: invalid identifier 'ZZ_SECRET_COLUMN'", { cause: { sqlState: '42000', code: '000904' } });
  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    runQuery.mockReset().mockImplementation(async () => oneRow());
    state.updateError = null;
  });

  const resultOf = async (res: Response) => (await res.json()).results[0] as { error?: string; partial_error?: string };
  // A viewer's own filters: a private refresh, which the widget's tooltip shows the errors of.
  const PRIVATE = { filter_values: { team: 'NOPE' } };

  it.each([
    ['a Snowflake login', new Error('Failed to connect to Snowflake: Incorrect username or password was specified for ZZ_SECRET_ACCOUNT.', { cause: { code: '390100' } }), 'code 390100'],
    ['a Snowflake warehouse', new Error("Query execution failed: Warehouse 'ZZ_SECRET_WH' is suspended.", { cause: { sqlState: '57P03', code: '000606' } }), 'SQLSTATE 57P03'],
    ['a Postgres login', new Error('Could not sign in: password authentication failed for user "svc" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }), 'code 28P01'],
    ['a Postgres network', new Error('Query execution failed: connect ECONNREFUSED ZZ_SECRET_HOST:5432', { cause: { code: 'ECONNREFUSED' } }), 'code ECONNREFUSED'],
  ])('reports a failed %s generically, to an editor too, and logs its code', async (_, error, code) => {
    for (const dashboard of [DASHBOARD, VIEWED]) {
      state.selects = [[dashboard], [WIDGET]];
      errorSpy.mockClear();
      runQuery.mockRejectedValueOnce(error);
      const res = await refresh();
      expect(res.status).toBe(200);
      expect(await resultOf(res)).toEqual({ widget_id: 'w1', error: GENERIC });
      expect(errorSpy).toHaveBeenCalledWith(`[dashboard] widget w1 of dashboard d1 failed: ${code}`);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
    }
  });

  it("shows a widget's SQL error to an editor only", async () => {
    runQuery.mockRejectedValueOnce(sqlError());
    expect(await resultOf(await refresh())).toEqual({ widget_id: 'w1', error: sqlError().message });

    state.selects = [[VIEWED], [WIDGET]];
    runQuery.mockRejectedValueOnce(sqlError());
    expect(await resultOf(await refresh())).toEqual({ widget_id: 'w1', error: HIDDEN });
  });

  // The same rules as the query routes (queryFailure).
  it("shows an editor a widget's SQL error without the account, host or path it names", async () => {
    runQuery.mockRejectedValueOnce(
      new Error("Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'", { cause: { sqlState: '42501', code: '003001' } }),
    );
    expect(await resultOf(await refresh())).toEqual({
      widget_id: 'w1',
      error: "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'",
    });
  });

  it("shows an editor a mistyped schema's error (02000)", async () => {
    const error = new Error("Query execution failed: SQL compilation error: Schema 'ANALYTICS.TYPO' does not exist or not authorized.", { cause: { sqlState: '02000', code: '002003' } });
    runQuery.mockRejectedValueOnce(error);
    expect(await resultOf(await refresh())).toEqual({ widget_id: 'w1', error: error.message });
  });

  it("reports Snowflake's own statement timeout (000630) as a timeout", async () => {
    const sdkError = Object.assign(new Error('Statement reached its statement or warehouse timeout of 60 second(s) and was canceled.'), { code: '000630', sqlState: '57014' });
    // The real client's runQuery on an SDK connection whose statement Snowflake stops; SHOW PARAMETERS answers its default.
    const timingOut = {
      execute: ({ sqlText, complete }: { sqlText: string; complete: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void }) => {
        if (sqlText.startsWith('SHOW PARAMETERS')) queueMicrotask(() => complete(null, {}, [{ value: '172800' }]));
        else queueMicrotask(() => complete(sdkError));
        return { cancel: () => {} };
      },
    };
    for (const dashboard of [DASHBOARD, VIEWED]) {
      state.selects = [[dashboard], [WIDGET]];
      resolveWarehouse.mockResolvedValueOnce(timingOut as never);
      expect(await resultOf(await refresh())).toEqual({ widget_id: 'w1', error: "Query timed out after 60s at Snowflake's STATEMENT_TIMEOUT_IN_SECONDS" });
    }
  });

  // A generic message of its own, not the warehouse's, which ran the query; a flat widget's and a chart's grains' alike.
  it('reports a failed save to the app database with the save message, to an editor too, and logs its code', async () => {
    const { DrizzleQueryError } = await import('drizzle-orm');
    state.updateError = new DrizzleQueryError('update "dashboard_widgets" set "config" = $1 where "dashboard_widgets"."id" = $2', ['ZZ_SECRET_ROWS', 'w1'], Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    const GRAINS = { ...WIDGET, id: 'w2', type: 'chart', query: null, config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }] } } };
    for (const widget of [WIDGET, GRAINS]) {
      for (const dashboard of [DASHBOARD, VIEWED]) {
        state.selects = [[dashboard], [widget]];
        errorSpy.mockClear();
        const result = await resultOf(await refresh());
        expect(result).toEqual({ widget_id: widget.id, error: REFRESH_SAVE_FAILED_MESSAGE });
        expect(result.error).not.toMatch(/warehouse/i);
        expect(errorSpy).toHaveBeenCalledWith(`[dashboard] widget ${widget.id} of dashboard d1 failed: refresh error, code 40P01`);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
      }
    }
  });

  describe('of a tool-backed widget', () => {
    const LINEAR = { ...WIDGET, id: 'w3', query: null, dataSource: { kind: 'tool', tool: 'linear_list_issues', args: {} } };

    it.each([
      ['an upstream input error', new ToolApiError('Linear API 400: {"errors":[{"message":"ZZ_SECRET_BODY"}]} from https://api.linear.app/graphql', 400), 'Linear API 400: {"errors":[{"message":"ZZ_SECRET_BODY"}]} from [redacted]'],
      ['the team allowlist', new Error('Team "NOPE" is not in the allowed list. Allowed teams: ZZ_SECRET_DAT, ZZ_SECRET_SEC.'), 'Team "NOPE" is not in the allowed list. Allowed teams: ZZ_SECRET_DAT, ZZ_SECRET_SEC.'],
    ])("hides %s from a viewer and shows an editor the tool's text, redacted", async (_, error, shown) => {
      state.selects = [[VIEWED], [LINEAR]];
      fetchToolWidgetData.mockRejectedValueOnce(error);
      expect(await resultOf(await refresh(PRIVATE))).toEqual({ widget_id: 'w3', error: HIDDEN });
      expect(errorSpy).toHaveBeenCalledWith('[dashboard] widget w3 of dashboard d1 failed: tool error, no code');
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');

      state.selects = [[DASHBOARD], [LINEAR]];
      fetchToolWidgetData.mockRejectedValueOnce(error);
      expect(await resultOf(await refresh())).toEqual({ widget_id: 'w3', error: shown });
    });

    // The upstream's login, not the widget's to fix.
    it('reports an upstream login failure generically, to an editor too, and logs its status', async () => {
      const error = () => new ToolApiError('Linear API 401: {"errors":[{"message":"ZZ_SECRET_BODY"}]} from https://api.linear.app/graphql', 401);
      for (const viewed of [VIEWED, DASHBOARD]) {
        state.selects = [[viewed], [LINEAR]];
        fetchToolWidgetData.mockRejectedValueOnce(error());
        expect(await resultOf(await refresh(viewed === VIEWED ? PRIVATE : undefined))).toEqual({ widget_id: 'w3', error: TOOL_FAILED_MESSAGE });
      }
      expect(errorSpy).toHaveBeenCalledWith('[dashboard] widget w3 of dashboard d1 failed: tool error, http 401');
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
    });

    it("hides a refresh's own tool message from a viewer", async () => {
      const TOOL = { ...WIDGET, id: 'w3', query: null, dataSource: { kind: 'tool', tool: 'zz_no_such_tool', args: {} } };
      state.selects = [[VIEWED], [TOOL]];
      expect(await resultOf(await refresh())).toEqual({ widget_id: 'w3', error: HIDDEN });
      state.selects = [[DASHBOARD], [TOOL]];
      expect(await resultOf(await refresh())).toEqual({ widget_id: 'w3', error: 'Unsupported dashboard data source tool: zz_no_such_tool' });
    });

    // A generic message of its own, not the warehouse's.
    it("reports the app database's failure while loading the tool with the tool-settings message, to an editor too", async () => {
      const { DrizzleQueryError } = await import('drizzle-orm');
      state.selects = [[DASHBOARD], [LINEAR]];
      fetchToolWidgetData.mockRejectedValueOnce(new DrizzleQueryError('select "config" from "org_configs" where "org_id" = $1', ['ZZ_SECRET_ORG'], new Error('connection terminated')));
      const result = await resultOf(await refresh());
      expect(result).toEqual({ widget_id: 'w3', error: TOOL_SETTINGS_FAILED_MESSAGE });
      expect(JSON.stringify(result)).not.toMatch(/warehouse|ZZ_SECRET/i);
    });
  });

  it("reports a failed grain's and aggregate's error the same way, and logs the aggregate's by code", async () => {
    const CHART = {
      id: 'w2', dashboardId: 'd1', type: 'chart', query: null, queryParams: null, dataSource: null,
      config: {
        granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }, { key: 'week', query: 'SELECT 3' }] },
        aggregate: { query: 'SELECT 4' },
      },
    };
    const refused = () => new Error('Could not sign in: password authentication failed at ZZ_SECRET_HOST', { cause: { code: '28P01' } });
    runQuery.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === 'SELECT 2') return oneRow();
      throw refused();
    });
    state.selects = [[VIEWED], [CHART]];
    const partial = await resultOf(await refresh());
    expect(partial.partial_error).toBe(`week: ${GENERIC}; aggregate: ${GENERIC}`);
    expect(errorSpy).toHaveBeenCalledWith('[dashboard] aggregate of widget w2 of dashboard d1 failed: code 28P01');

    runQuery.mockImplementation(async () => {
      throw refused();
    });
    state.selects = [[VIEWED], [CHART]];
    expect((await resultOf(await refresh())).error).toBe(`All grains failed — day: ${GENERIC}; week: ${GENERIC}`);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
  });

  it("logs an aggregate's failure in refresh's own words with its widget", async () => {
    const CHART = {
      id: 'w2', dashboardId: 'd1', type: 'chart', query: null, queryParams: null, dataSource: null,
      config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }] }, aggregate: { query: 'DELETE FROM t' } },
    };
    state.selects = [[DASHBOARD], [CHART]];
    expect((await resultOf(await refresh())).partial_error).toBe('aggregate: Invalid query');
    expect(errorSpy).toHaveBeenCalledWith('[dashboard] aggregate of widget w2 of dashboard d1 failed: Invalid query');
  });

  // The aggregate's failure was only logged, so the stale figure looked current.
  describe('of a chart whose aggregate fails', () => {
    const AGGREGATE = { query: 'SELECT 4', values: { N: 7 } };
    const FLAT = { id: 'w2', dashboardId: 'd1', type: 'chart', query: 'SELECT 2', queryParams: null, dataSource: null, config: { aggregate: AGGREGATE } };
    const GRANULAR = { ...FLAT, query: null, config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }] }, aggregate: AGGREGATE } };
    const denied = () =>
      new Error("Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'", { cause: { sqlState: '42501', code: '003001' } });

    it.each([
      ['a flat chart', FLAT],
      ['a granular chart', GRANULAR],
    ])("reports %s's as a partial_error: redacted for an editor, generic for a viewer, and keeps the previous figure", async (_, chart) => {
      runQuery.mockImplementation(async (...args: unknown[]) => {
        if (args[1] === 'SELECT 4') throw denied();
        return oneRow();
      });

      state.selects = [[DASHBOARD], [chart]];
      const body = await (await refresh()).json();
      const editor = body.results[0];
      expect(editor).toMatchObject({
        widget_id: 'w2',
        partial_error: "aggregate: Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'",
      });
      expect(editor).not.toHaveProperty('error');
      expect(editor.config.aggregate.values).toEqual({ N: 7 });
      // A shared refresh names the definitions too, so the page drops the flag once the widget is edited.
      expect(Object.keys(body.widget_versions)).toEqual(['w2']);

      for (const viewer of [{}, PRIVATE]) {
        state.selects = [[VIEWED], [chart]];
        const result = await resultOf(await refresh(viewer));
        expect(result.partial_error).toBe(`aggregate: ${HIDDEN}`);
        expect(result).not.toHaveProperty('error');
      }
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[dashboard\] aggregate of widget w2 of dashboard d1 failed: /));
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
    });
  });

  // refresh's own words are logged too, with the widget.
  it("logs a widget and its grains failing in refresh's own words", async () => {
    const INVALID = { ...WIDGET, query: 'DELETE FROM t' };
    const CHART = {
      id: 'w2', dashboardId: 'd1', type: 'chart', query: null, queryParams: null, dataSource: null,
      config: { granularity: { active: 'day', options: [{ key: 'day', query: 'DELETE FROM t' }, { key: 'week', query: 'DELETE FROM u' }] } },
    };
    state.selects = [[DASHBOARD], [INVALID, CHART]];
    const { results } = await (await refresh()).json();
    expect(results.map((r: { error?: string }) => r.error)).toEqual(['Invalid query', 'All grains failed — day: Invalid query; week: Invalid query']);
    expect(errorSpy.mock.calls.map(([line]) => line).sort()).toEqual([
      '[dashboard] grain day of widget w2 of dashboard d1 failed: Invalid query',
      '[dashboard] grain week of widget w2 of dashboard d1 failed: Invalid query',
      '[dashboard] widget w1 of dashboard d1 failed: Invalid query',
      '[dashboard] widget w2 of dashboard d1 failed: all grains failed',
    ]);
  });

  it("logs a widget whose grains all fail without the SQL errors an editor is shown", async () => {
    const CHART = {
      id: 'w2', dashboardId: 'd1', type: 'chart', query: null, queryParams: null, dataSource: null,
      config: { granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }] } },
    };
    runQuery.mockRejectedValueOnce(sqlError());
    state.selects = [[DASHBOARD], [CHART]];
    expect((await resultOf(await refresh())).error).toBe(`All grains failed — day: ${sqlError().message}`);
    expect(errorSpy).toHaveBeenCalledWith('[dashboard] widget w2 of dashboard d1 failed: all grains failed');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
  });
});

// An unexpected error rethrown was a bare 500, with no reason the page could show.
describe('POST /api/dashboards/[id]/refresh: an unexpected error', () => {
  it.each([
    ['the app database', async () => {
      const { DrizzleQueryError } = await import('drizzle-orm');
      return new DrizzleQueryError('select * from "warehouse_limits" where "org_id" = $1', ['ZZ_SECRET_ORG'], Object.assign(new Error('connection terminated'), { code: '57P01' }));
    }, 'code 57P01'],
    ['a bug', async () => new TypeError("Cannot read properties of undefined (reading 'ZZ_SECRET_FIELD')"), 'no code'],
  ])('from %s 500s with a viewer-safe JSON error and logs only its code', async (_, makeError, code) => {
    const error = await makeError();
    checkWarehouseLimits.mockRejectedValue(error);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await refresh({ filter_values: { region: 'EMEA' } });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'The dashboard could not be refreshed. Try again later.' });
    expect(text).not.toMatch(/ZZ_SECRET|select|\n\s+at /);
    expect(errorSpy).toHaveBeenCalledWith(`[dashboard] refresh of dashboard d1 failed: ${code}`);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
    // Nothing ran, and the request's filters weren't saved.
    expect(runQuery).not.toHaveBeenCalled();
    expect(state.updates).toBe(0);
    errorSpy.mockRestore();
  });
});
