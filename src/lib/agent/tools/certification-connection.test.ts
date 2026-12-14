import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { QUERY_FAILED_MESSAGE } from '@/lib/warehouse/query-failure';

/**
 * apply_certification_proposal and the widget's connection (W.8):
 * the reviewer's SQL ran on the run's connection, so it is written only to a
 * widget on that connection (or on none), which then records it. The DB is
 * mocked: each select resolves to the next queued rows, and updates are captured.
 */

const selects: unknown[][] = [];
const updated: Record<string, unknown>[] = [];
/** The widget write's matched rows: none when it finds no widget of the run's dashboard in its org. */
let writtenRows: { id: string }[] = [{ id: 'w1' }];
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
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updated.push(values);
        return { where: () => ({ returning: async () => writtenRows }) };
      },
    }),
  },
}));
const refreshDashboardWidgets = vi.fn<(args: unknown) => Promise<{ results: unknown[] }>>(async () => ({ results: [{}] }));
vi.mock('@/lib/dashboards/refresh', () => ({
  refreshDashboardWidgets,
  normalizeFilterValues: () => ({}),
  NoSnowflakeConnectionError: class NoSnowflakeConnectionError extends Error {},
}));
const executeValidateDashboardWidgets = vi.fn<(...args: unknown[]) => Promise<{ results: unknown[] }>>(async () => ({ results: [{ widget_id: 'w1', status: 'ok', row_count: 3 }] }));
vi.mock('@/lib/agent/tools/dashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/tools/dashboard')>()),
  executeValidateDashboardWidgets,
}));

const { CERTIFICATION_REFRESH_FAILED_MESSAGE, executeApplyCertificationProposal } = await import('./certification');
const { NoSnowflakeConnectionError } = await import('@/lib/dashboards/refresh');

const CTX = { runId: 'run-1', dashboardId: 'd1', orgId: 'org-1', connectionId: 'finance' };
const apply = (connectionId: string | null, ctx: Partial<typeof CTX> = {}) => {
  selects.push(
    [{ widgets: [{ widget_id: 'w1', proposal: { sql: 'SELECT 2' } }], requestedBy: 'u1' }],
    [{ id: 'w1', type: 'table', config: {}, query: 'SELECT 1', queryParams: null, dataSource: null, connectionId }],
    [{ id: 'd1', userId: 'u1', filterDefinitions: [], filterValues: {} }],
  );
  return executeApplyCertificationProposal({ widget_id: 'w1' }, { ...CTX, ...ctx });
};

beforeEach(() => {
  selects.length = 0;
  updated.length = 0;
  writtenRows = [{ id: 'w1' }];
  refreshDashboardWidgets.mockClear();
  executeValidateDashboardWidgets.mockClear();
});

describe('apply_certification_proposal', () => {
  it("refuses a widget on another connection than the run's, writing and refreshing nothing", async () => {
    await expect(apply('sales')).rejects.toThrow('Widget w1 runs on the connection "sales"; this run\'s SQL runs on "finance".');
    expect(updated).toEqual([]);
    expect(refreshDashboardWidgets).not.toHaveBeenCalled();
  });

  it("writes the SQL with the run's connection to a widget on it or on none", async () => {
    await apply('finance');
    await apply(null);
    expect(updated.map((u) => [u.query, u.connectionId])).toEqual([['SELECT 2', 'finance'], ['SELECT 2', 'finance']]);
  });

  // The write is scoped to the run's dashboard in its org; one that matches nothing isn't reported as applied.
  it("refuses, refreshing nothing, when the write finds no widget of the run's dashboard in its org", async () => {
    writtenRows = [];
    await expect(apply('finance')).rejects.toThrow('Widget w1 is not on this dashboard.');
    expect(refreshDashboardWidgets).not.toHaveBeenCalled();
  });

  it("keeps the widget's connection when the run's isn't known, as before", async () => {
    await apply('sales', { connectionId: undefined });
    expect(updated[0]).toMatchObject({ query: 'SELECT 2' });
    expect('connectionId' in updated[0]).toBe(false);
  });
});

// Written where refresh reads it (widgetSqlSource), so a 'sql' source keeps its connection.
describe('apply_certification_proposal on a data source', () => {
  const applyTo = (dataSource: Record<string, unknown>, ctx: Partial<typeof CTX> = {}) => {
    selects.push(
      [{ widgets: [{ widget_id: 'w1', proposal: { sql: 'SELECT 2' } }], requestedBy: 'u1' }],
      [{ id: 'w1', type: 'table', config: {}, query: null, queryParams: null, dataSource, connectionId: null }],
      [{ id: 'd1', userId: 'u1', filterDefinitions: [], filterValues: {} }],
    );
    return executeApplyCertificationProposal({ widget_id: 'w1' }, { ...CTX, ...ctx });
  };

  it("writes into a 'sql' source, keeping its connection", async () => {
    await applyTo({ kind: 'sql', connectionId: 'sales', query: 'SELECT 1', queryParams: { region: 'region' } }, { connectionId: undefined });
    expect(updated[0]).toMatchObject({ dataSource: { kind: 'sql', connectionId: 'sales', query: 'SELECT 2', queryParams: { region: 'region' } } });
    expect('query' in updated[0]).toBe(false);
  });

  // A widget on another engine refreshes on its own connection, so the source must keep it.
  it("writes into a 'sql' source on Postgres when the run's SQL ran there, and refreshes the widget", async () => {
    await applyTo({ kind: 'sql', connectionId: 'app_db', query: 'SELECT 1', queryParams: { region: 'region' } }, { connectionId: 'app_db' });
    expect(updated[0]).toMatchObject({ dataSource: { kind: 'sql', connectionId: 'app_db', query: 'SELECT 2', queryParams: { region: 'region' } }, connectionId: 'app_db' });
    expect('query' in updated[0]).toBe(false);
    expect(refreshDashboardWidgets).toHaveBeenCalledWith(expect.objectContaining({ widgetIds: ['w1'], persist: true }));
  });

  it("refuses a 'sql' source on Postgres when the run's SQL ran on Snowflake, writing nothing", async () => {
    await expect(applyTo({ kind: 'sql', connectionId: 'app_db', query: 'SELECT 1' })).rejects.toThrow('Widget w1 runs on the connection "app_db"; this run\'s SQL runs on "finance".');
    expect(updated).toEqual([]);
    expect(refreshDashboardWidgets).not.toHaveBeenCalled();
  });
});

// With the run's connections, a widget pinned to another is tested on its own, then written there.
describe('apply_certification_proposal on a widget pinned to another connection', () => {
  const connections = {
    list: [
      { id: 'finance', label: 'Finance', type: 'snowflake', dialect: 'snowflake', default: true, scope: [] },
      { id: 'app_db', label: 'App database', type: 'postgres', dialect: 'postgres', default: false, scope: [] },
    ],
    client: vi.fn(),
  } as never;
  const applyOn = (dataSource: Record<string, unknown> | null, connectionId: string | null) => {
    selects.push(
      [{ widgets: [{ widget_id: 'w1', proposal: { sql: 'SELECT 2' } }], requestedBy: 'u1' }],
      [{ id: 'w1', type: 'table', config: {}, query: dataSource ? null : 'SELECT 1', queryParams: null, dataSource, connectionId }],
      [{ id: 'd1', userId: 'u1', filterDefinitions: [], filterValues: {} }],
    );
    return executeApplyCertificationProposal({ widget_id: 'w1' }, { ...CTX, userId: 'u1', connections });
  };

  it("tests the proposal on the widget's connection, then writes it there and refreshes the widget", async () => {
    await applyOn(null, 'app_db');
    expect(executeValidateDashboardWidgets).toHaveBeenCalledTimes(1);
    const [args, , orgId, log, runConnectionId, , passed, candidates] = executeValidateDashboardWidgets.mock.calls[0];
    expect([args, orgId, runConnectionId, passed]).toEqual([{ dashboard_id: 'd1', widget_ids: ['w1'] }, 'org-1', 'finance', connections]);
    expect(log).toMatchObject({ orgId: 'org-1', userId: 'u1', runId: 'run-1', dashboardId: 'd1', purpose: 'agent-run' });
    expect(candidates).toEqual([expect.objectContaining({ id: 'w1', query: 'SELECT 2', dataSource: null, connectionId: 'app_db' })]);
    expect(updated.map((u) => [u.query, u.connectionId])).toEqual([['SELECT 2', 'app_db']]);
    expect(refreshDashboardWidgets).toHaveBeenCalledWith(expect.objectContaining({ widgetIds: ['w1'], persist: true }));
  });

  it("tests a 'sql' source on its own connection, keeping it", async () => {
    await applyOn({ kind: 'sql', connectionId: 'app_db', query: 'SELECT 1' }, null);
    expect(executeValidateDashboardWidgets.mock.calls[0][7]).toEqual([expect.objectContaining({ dataSource: { kind: 'sql', connectionId: 'app_db', query: 'SELECT 2' } })]);
    expect(updated[0]).toMatchObject({ dataSource: { kind: 'sql', connectionId: 'app_db', query: 'SELECT 2' }, connectionId: 'app_db' });
  });

  it('writes and refreshes nothing when the proposal fails there, or is not run', async () => {
    executeValidateDashboardWidgets.mockResolvedValueOnce({ results: [{ widget_id: 'w1', status: 'error', error: 'query: relation "orders" does not exist' }] });
    await expect(applyOn(null, 'app_db')).rejects.toThrow('The proposal for widget w1 failed on the connection "app_db" it runs on, so it wasn\'t applied: query: relation "orders" does not exist. Leave it for the owner to fix.');
    // The dashboard's row, never read: the call stopped before the refresh.
    selects.length = 0;
    executeValidateDashboardWidgets.mockResolvedValueOnce({ results: [{ widget_id: 'w1', status: 'skipped', note: 'Runs on the connection "sales", which isn\'t one of this run\'s connections (finance, app_db), so it wasn\'t run.' }] });
    await expect(applyOn(null, 'sales')).rejects.toThrow('so it wasn\'t applied: Runs on the connection "sales", which isn\'t one of this run\'s connections (finance, app_db), so it wasn\'t run. Leave it');
    expect(updated).toEqual([]);
    expect(refreshDashboardWidgets).not.toHaveBeenCalled();
  });

  it("doesn't test a widget on the run's connection, as before", async () => {
    await applyOn(null, 'finance');
    expect(executeValidateDashboardWidgets).not.toHaveBeenCalled();
    expect(updated.map((u) => [u.query, u.connectionId])).toEqual([['SELECT 2', 'finance']]);
  });
});

// What the fix run is told when the refresh of the widget it rewrote fails.
describe('apply_certification_proposal: a failed refresh', () => {
  let consoleError: MockInstance<typeof console.error>;
  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => consoleError.mockRestore());

  it("asks refresh for a widget's error as the refresh route gives an editor: the SQL's own redacted, a login's generic", async () => {
    await apply('finance');
    expect(refreshDashboardWidgets).toHaveBeenCalledWith(expect.objectContaining({ widgetIds: ['w1'], clientErrors: { showInputError: true } }));
  });

  // The app database's failure has a generic message of its own, not the warehouse's.
  it("answers a refresh that fails whole with a generic message, the app database's of its own, and logs its code, not its text", async () => {
    refreshDashboardWidgets.mockRejectedValueOnce(
      new DrizzleQueryError('select "value" from "app"."org_config_sections" where "org_id" = $1', ['ZZ_SECRET_ORG'], Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })),
    );
    const result = await apply('finance');
    expect(result).toEqual({ applied: true, widget_id: 'w1', changes_numbers: undefined, refresh_error: CERTIFICATION_REFRESH_FAILED_MESSAGE });
    expect(result.refresh_error).not.toMatch(/warehouse|ZZ_SECRET/i);
    refreshDashboardWidgets.mockRejectedValueOnce(new Error('Failed to connect to xy12345.us-east-1.snowflakecomputing.com: Incorrect username or password was specified.', { cause: { code: '390100', sqlState: '08004' } }));
    expect(await apply('finance')).toMatchObject({ refresh_error: QUERY_FAILED_MESSAGE });
    const logged = consoleError.mock.calls.flat().join('\n');
    expect(logged).toContain('[certification] refresh of widget w1 after its proposal failed: code 57014');
    expect(logged).toContain('[certification] refresh of widget w1 after its proposal failed: SQLSTATE 08004');
    expect(logged).not.toMatch(/ZZ_SECRET_ORG|org_config_sections|xy12345|password/);
  });

  it("keeps refresh's own words when no connection can be used, and a warehouse limit's message", async () => {
    refreshDashboardWidgets.mockRejectedValueOnce(new NoSnowflakeConnectionError('No connection these widgets run on can be used: "app_db"'));
    expect(await apply('finance')).toMatchObject({ refresh_error: 'No connection these widgets run on can be used: "app_db"' });
    refreshDashboardWidgets.mockRejectedValueOnce(new WarehouseLimitError('warehouseQueriesPerHour', 'This org has reached its limit of 100 warehouse queries per hour.'));
    expect(await apply('finance')).toMatchObject({ refresh_error: 'This org has reached its limit of 100 warehouse queries per hour.' });
  });

  it("passes on the widget's error as refresh gives it", async () => {
    refreshDashboardWidgets.mockResolvedValueOnce({ results: [{ widget_id: 'w1', error: QUERY_FAILED_MESSAGE }] });
    expect(await apply('finance')).toMatchObject({ refresh_error: QUERY_FAILED_MESSAGE });
  });
});
