import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { QueryTimeoutError } from '@/lib/warehouse/errors';
import { TOOL_FAILED_MESSAGE, TOOL_SETTINGS_FAILED_MESSAGE, ToolApiError } from '@/lib/dashboards/data-sources/tool-failure';
import { QUERY_FAILED_MESSAGE } from '@/lib/warehouse/query-failure';
import { ConnectionToolError } from '@/lib/warehouse/run-connections';

/**
 * The dashboard tools and the widget's connection (W.8): a widget
 * the agent writes SQL to records the run's connection, or with two or more
 * the one the call names; an edit that writes no SQL keeps the
 * widget's; validation runs a widget's SQL on the widget's own connection,
 * never on the run's instead. The DB is mocked: each select resolves to the
 * next queued rows, and inserts and updates are captured.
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
/** The org's stored config sections, read by a tool widget's loadConnectorSetup: nothing stored, unless a test says otherwise. */
const getOrgSection = vi.hoisted(() => vi.fn(async (_orgId: string, _section: string): Promise<unknown> => undefined));
vi.mock('@/lib/org-config/current', () => ({ getPromptSemantic: async () => null, getOrgSection: (orgId: string, section: string) => getOrgSection(orgId, section) }));
/** The dialect each widget is linted in, by its title. */
const lintedIn = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/lib/dashboards/widget-lint', () => ({
  lintWidget: (widget: { title: string }, _filters: unknown, _semantic: unknown, dialect: unknown) => (lintedIn.set(widget.title, dialect), []),
  lintKpiQueryResult: () => [],
}));
/** The org's default connection, what a widget with no connection_id runs on. */
const resolveConnectionId = vi.fn(async (_orgId: string) => 'finance');
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveConnectionId: (orgId: string) => resolveConnectionId(orgId) }));
/** The history each logged query is written to: here, just which connection it names. */
const logs = vi.hoisted(() => [] as { connectionId: string | null }[]);
/** A logged query's admission (admitWarehouseQuery): admitted, unless a test makes it fail. */
const admitQuery = vi.hoisted(() => vi.fn(async (): Promise<void> => {}));
vi.mock('@/lib/warehouse/query-log', () => ({
  withQueryLog: async (log: { connectionId: string | null } | undefined, _sql: string, run: () => Promise<unknown>) => {
    if (log) {
      logs.push(log);
      await admitQuery();
    }
    return run();
  },
}));

/** A tool-backed widget's rows; the error-text cases run the real fetch. */
const fetchToolWidgetData = vi.hoisted(() => vi.fn<typeof import('@/lib/dashboards/data-sources').fetchToolWidgetData>(async () => ({ columns: ['n'], rows: [{ n: 1 }] })));
vi.mock('@/lib/dashboards/data-sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboards/data-sources')>()),
  fetchToolWidgetData,
}));

/** Whether the one-time pin of unset saved SQL has run. */
const pin = vi.hoisted(() => ({ hasRun: true }));
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => pin.hasRun }));

const { executeAddDashboardWidget, executeUpdateDashboardWidget, executeValidateDashboardWidgets, VALIDATION_APP_FAILED_MESSAGE } = await import('./dashboard');

const DASHBOARD = '11111111-1111-4111-8111-111111111111';
const ORG = '33333333-3333-4333-8333-333333333333';
const POSITION = { x: 0, y: 0, w: 6, h: 4 };
type Connections = Parameters<typeof executeUpdateDashboardWidget>[4];
/** What add_dashboard_widget test-runs its SQL on where a case doesn't say: any connection, Snowflake or not, answers a row. */
const testRunClient = { runQuery: async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } }) } as never;
/** A Snowflake client whose adapter runQuery answers with `run(sql, binds)`. */
const sf = (run: (sql: string, binds?: unknown) => Promise<unknown>) => ({ runQuery: (sql: string, options: { params?: unknown }) => run(sql, options.params) });
const add = (over: Record<string, unknown>, runConnectionId?: string, connections?: Connections) => {
  selects.push([{ id: DASHBOARD }], [{ maxOrder: 0 }]);
  return executeAddDashboardWidget(
    { dashboard_id: DASHBOARD, type: 'table', title: 'T', config: { columns: ['N'], rows: [] }, position: POSITION, ...over } as never,
    ORG,
    runConnectionId,
    connections && { list: connections, client: async () => ({ client: testRunClient }) },
    { snowflake: testRunClient },
  );
};
const update = (current: Record<string, unknown>, args: Record<string, unknown>, runConnectionId: string | null = 'finance', connections?: Connections) => {
  selects.push([{ type: 'table', config: {}, query: null, queryParams: null, dataSource: null, connectionId: null, ...current }]);
  return executeUpdateDashboardWidget({ widget_id: 'w1', ...args } as never, DASHBOARD, ORG, runConnectionId ?? undefined, connections);
};
const FINANCE = { id: 'finance', label: 'Finance', type: 'snowflake' as const, dialect: 'snowflake' as const, default: true, scope: [] };
const SALES = { id: 'sales', label: 'Sales', type: 'snowflake' as const, dialect: 'snowflake' as const, default: false, scope: [] };
const APP_DB = { id: 'app_db', label: 'App', type: 'postgres' as const, dialect: 'postgres' as const, default: false, scope: [] };

beforeEach(() => {
  selects.length = 0;
  inserted.length = 0;
  updated.length = 0;
  resolveConnectionId.mockClear();
});

describe('add_dashboard_widget', () => {
  it("records the run's connection on a widget with SQL", async () => {
    await add({ query: 'SELECT 1' }, 'finance');
    expect(inserted[0]).toMatchObject({ query: 'SELECT 1', connectionId: 'finance' });
  });

  it('records it for grain queries without a widget query', async () => {
    await add({
      type: 'chart',
      config: { type: 'line', xAxis: 'D', yAxis: 'N', granularity: { active: 'day', options: [{ key: 'day', query: 'SELECT 2' }] } },
    }, 'finance');
    expect(inserted[0]).toMatchObject({ query: null, connectionId: 'finance' });
  });

  it('records none on an inline widget, or when the run has no known connection', async () => {
    await add({}, 'finance');
    await add({ query: 'SELECT 1' });
    expect(inserted.map((w) => 'connectionId' in w)).toEqual([false, false]);
  });
});

describe('add_dashboard_widget with two or more connections', () => {
  const list = [FINANCE, APP_DB];

  it('records the connection the call names, not the run\'s', async () => {
    await add({ query: 'SELECT 1', connection: 'app_db' }, 'finance', list);
    await add({ query: 'SELECT 1', connection: 'finance' }, 'finance', list);
    expect(inserted.map((w) => w.connectionId)).toEqual(['app_db', 'finance']);
  });

  it('refuses a widget with SQL that names no connection, or one the run has not, saving nothing', async () => {
    await expect(add({ query: 'SELECT 1' }, 'finance', list)).rejects.toThrow('connection is required when add_dashboard_widget writes SQL');
    await expect(add({ query: 'SELECT 1', connection: 'sales' }, 'finance', list)).rejects.toThrow('No connection "sales". Use one of: finance, app_db.');
    expect(inserted).toEqual([]);
  });

  it('needs none for a widget with no SQL', async () => {
    await add({}, 'finance', list);
    expect('connectionId' in inserted[0]).toBe(false);
  });

  it('ignores connection with one, as the tool then has no such field', async () => {
    await add({ query: 'SELECT 1', connection: 'app_db' }, 'finance', [FINANCE]);
    expect(inserted[0]).toMatchObject({ connectionId: 'finance' });
  });
});

// As save_app_query does, so SQL named on the wrong connection isn't saved until validation finds it.
describe('add_dashboard_widget test-runs its SQL before saving', () => {
  const snowflakeQuery = vi.fn(async (_sql: string, _binds?: unknown) => ({ columns: ['N'], rows: [{ N: 1 }] }));
  const client = { ...sf(snowflakeQuery), connectionId: 'finance' } as never;
  const runQuery = vi.fn(async (_sql: string, _options: unknown) => ({ columns: ['n'], rows: [{ n: 1 }], truncated: false, usage: { durationMs: 1 } }));
  const salesQuery = vi.fn(async (_sql: string, _binds?: unknown) => ({ columns: ['N'], rows: [{ N: 1 }] }));
  const runs = (list: (typeof FINANCE | typeof SALES | typeof APP_DB)[]) => ({
    list,
    client: vi.fn(async (id: string) => ({ client: (id === 'sales' ? sf(salesQuery) : { runQuery }) as never })),
  });
  const log = { orgId: ORG, userId: 'u-1', purpose: 'agent-run' as const, runId: 'r-1', connectionId: 'finance' };
  const FILTERS = { range_start: '2026-01-01', range_end: '2026-01-31', region: 'us' };
  const RANGE_SQL = 'SELECT d, n FROM signups WHERE d BETWEEN :range_start AND :range_end';
  const addOn = (over: Record<string, unknown>, connections?: ReturnType<typeof runs>, snowflake: unknown = client, runConnectionId = 'finance') => {
    selects.push([{ id: DASHBOARD, filterValues: FILTERS, filterDefinitions: [] }], [{ maxOrder: 0 }]);
    return executeAddDashboardWidget(
      { dashboard_id: DASHBOARD, type: 'table', title: 'T', config: { columns: ['N'], rows: [] }, position: POSITION, ...over } as never,
      ORG,
      runConnectionId,
      connections,
      { snowflake: snowflake as never, log },
    );
  };
  let consoleError: MockInstance<typeof console.error>;
  beforeAll(async () => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The adapter's import can take seconds on a loaded runner: here, not in the first test that reads its rule.
    await (await import('@/lib/warehouse/connections')).ADAPTERS.postgres();
  }, 120_000);
  afterAll(() => consoleError.mockRestore());
  beforeEach(() => {
    snowflakeQuery.mockClear();
    runQuery.mockClear();
    salesQuery.mockClear();
    consoleError.mockClear();
    logs.length = 0;
  });

  it('refuses Postgres SQL named on the Snowflake default, where it fails, and writes nothing', async () => {
    snowflakeQuery.mockRejectedValueOnce(new Error("SQL compilation error: invalid identifier 'NOW'", { cause: { sqlState: '42000', code: '000904' } }));
    await expect(addOn({ query: 'SELECT now()::date AS d', connection: 'finance' }, runs([FINANCE, APP_DB]))).rejects.toThrow(
      'The widget wasn\'t saved: its SQL failed when test-run on "finance". query: SQL compilation error: invalid identifier \'NOW\'',
    );
    expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(['SELECT now()::date AS d']);
    expect(runQuery).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("refuses it on a one-connection org's run client too", async () => {
    snowflakeQuery.mockRejectedValueOnce(new Error("SQL compilation error: invalid identifier 'NOW'", { cause: { sqlState: '42000', code: '000904' } }));
    await expect(addOn({ query: 'SELECT now()::date AS d' })).rejects.toThrow('its SQL failed when test-run on "finance". query: SQL compilation error');
    expect(inserted).toEqual([]);
  });

  it('test-runs on the Postgres connection the call names, through its adapter, bound in its dialect and in history there, then saves', async () => {
    const both = runs([FINANCE, APP_DB]);
    expect(await addOn({ query: RANGE_SQL, connection: 'app_db' }, both)).toMatchObject({ widget_id: 'w-new' });
    expect(both.client).toHaveBeenCalledWith('app_db');
    expect(runQuery).toHaveBeenCalledWith('SELECT d, n FROM signups WHERE d BETWEEN CAST($1 AS DATE) AND CAST($2 AS DATE)', expect.objectContaining({ maxRows: 100_000, params: ['2026-01-01', '2026-01-31'] }));
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(logs.map((l) => l.connectionId)).toEqual(['app_db']);
    expect(inserted[0]).toMatchObject({ query: RANGE_SQL, connectionId: 'app_db' });
  });

  it("refuses SQL that fails on the named Postgres connection, in its adapter's words", async () => {
    runQuery.mockRejectedValueOnce(new Error('Query execution failed: relation "fct_orderz" does not exist', { cause: { code: '42P01' } }));
    await expect(addOn({ query: 'SELECT n FROM fct_orderz', connection: 'app_db' }, runs([FINANCE, APP_DB]))).rejects.toThrow(
      'its SQL failed when test-run on "app_db". query: Query execution failed: relation "fct_orderz" does not exist',
    );
    expect(inserted).toEqual([]);
  });

  it("runs each grain's and the aggregate's as a refresh binds them, and names each one that failed", async () => {
    snowflakeQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT week')) throw new Error('SQL compilation error: week', { cause: { sqlState: '42000', code: '000904' } });
      return { columns: ['N'], rows: [{ N: 1 }] };
    });
    try {
      const config = {
        type: 'line', xAxis: 'D', yAxis: 'N',
        granularity: { active: 'day', options: [
          { key: 'day', label: 'Daily', query: 'SELECT day FROM t WHERE d >= :range_start AND region = :region' },
          { key: 'week', label: 'Weekly', query: 'SELECT week FROM t WHERE d <= :range_end' },
        ] },
        aggregate: { label: 'Total', query: 'SELECT SUM(n) AS total FROM t WHERE region = :region' },
      };
      await expect(addOn({ type: 'chart', config, query_params: { region: 'region' } })).rejects.toThrow('its SQL failed when test-run on "finance". granularity:week: SQL compilation error: week');
      expect(snowflakeQuery.mock.calls.map(([sql, binds]) => [sql, binds])).toEqual([
        ['SELECT day FROM t WHERE d >= ? AND region = ?', ['2026-01-01', 'us']],
        ['SELECT week FROM t WHERE d <= ?', ['2026-01-31']],
        ['SELECT SUM(n) AS total FROM t WHERE region = ?', ['us']],
      ]);
      expect(inserted).toEqual([]);
    } finally {
      snowflakeQuery.mockImplementation(async () => ({ columns: ['N'], rows: [{ N: 1 }] }));
    }
  });

  it('refuses SQL that fails the read-only check without running it', async () => {
    await expect(addOn({ query: 'DELETE FROM t' })).rejects.toThrow('query: Query failed read-only validation.');
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("refuses when the named connection can't be opened, naming only its id", async () => {
    const unavailable = runs([FINANCE, APP_DB]);
    unavailable.client.mockRejectedValueOnce(new ConnectionToolError('App is unavailable: getaddrinfo ENOTFOUND db-zz.internal.'));
    const refusal = await addOn({ query: 'SELECT 1', connection: 'app_db' }, unavailable).catch((e: Error) => e.message);
    expect(refusal).toBe('The widget wasn\'t saved: its SQL failed when test-run on "app_db". The connection "app_db" can\'t be used.');
    expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(/db-zz/);
    expect(runQuery).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("test-runs on another Snowflake connection's own client, also in a run limited to picks without the default", async () => {
    await addOn({ query: "SELECT 'mine'", connection: 'sales' }, runs([FINANCE, SALES]));
    await addOn({ query: "SELECT 'mine'" }, runs([SALES]), client, 'sales');
    expect(salesQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'", "SELECT 'mine'"]);
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(inserted.map((w) => w.connectionId)).toEqual(['sales', 'sales']);
  });

  it('runs nothing for a widget with no SQL, or an inline chart whose aggregate no refresh runs', async () => {
    await addOn({});
    await addOn({ type: 'chart', config: { type: 'line', xAxis: 'D', yAxis: 'N', data: [{ D: 1, N: 1 }], aggregate: { label: 'Total', query: 'SELECT 1' } } });
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(2);
  });

  it('refuses SQL with no client to test it on', async () => {
    await expect(addOn({ query: 'SELECT 1' }, undefined, null)).rejects.toThrow("No Snowflake connection is available to test this widget's SQL, so it wasn't saved.");
    expect(inserted).toEqual([]);
  });
});

describe('update_dashboard_widget', () => {
  it("moves a widget to the run's connection when it writes new SQL", async () => {
    await update({ query: 'SELECT 1' }, { query: 'SELECT 2' });
    expect(updated[0]).toMatchObject({ query: 'SELECT 2', connectionId: 'finance' });
  });

  it("keeps the widget's connection on an edit that writes no SQL", async () => {
    await update({ query: 'SELECT 1' }, { title: 'New' });
    await update({ query: 'SELECT 1' }, { config: { columns: ['N'], rows: [] } });
    expect(updated.map((u) => 'connectionId' in u)).toEqual([false, false]);
  });

  describe('SQL re-sent unchanged', () => {
    const grainConfig = (colour: string, weekQuery = 'SELECT week') => ({
      type: 'line', xAxis: 'D', yAxis: 'N', data: [], colors: [colour],
      granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT day' }, { key: 'week', label: 'Weekly', query: weekQuery }] },
      aggregate: { label: 'Total', query: 'SELECT total' },
    });
    const chart = (config: Record<string, unknown>) => ({ type: 'chart', config, connectionId: 'sales' });

    it("keeps the widget's connection on a colour edit that re-sends its grain and aggregate SQL", async () => {
      await update(chart(grainConfig('#000')), { config: grainConfig('#fff') });
      expect('connectionId' in updated[0]).toBe(false);
    });

    it('keeps it when the same query and params are re-sent', async () => {
      await update({ query: 'SELECT 1', queryParams: { a: '1', b: '2' } }, { query: 'SELECT 1', query_params: { b: '2', a: '1' }, title: 'New' });
      await update({ query: 'SELECT 1' }, { data_source: { kind: 'snowflake', query: 'SELECT 1' } });
      expect(updated.map((u) => 'connectionId' in u)).toEqual([false, false]);
    });

    it('keeps it when an edit only removes SQL', async () => {
      await update(chart(grainConfig('#000')), { config: { ...grainConfig('#000'), aggregate: null } });
      expect('connectionId' in updated[0]).toBe(false);
      expect(updated[0].config).not.toHaveProperty('aggregate');
    });

    it('keeps it on a colour edit that leaves out the grain and aggregate SQL', async () => {
      await update(chart(grainConfig('#000')), { config: { colors: ['#fff'] } });
      expect('connectionId' in updated[0]).toBe(false);
      expect(updated[0].config).toMatchObject({ aggregate: { query: 'SELECT total' } });
    });

    it("records the run's connection when a grain's SQL or the params change on it", async () => {
      await update({ ...chart(grainConfig('#000')), connectionId: 'finance' }, { config: grainConfig('#000', 'SELECT week_v2') });
      await update({ query: 'SELECT 1', queryParams: { a: '1' } }, { query_params: { a: '2' } });
      expect(updated.map((u) => u.connectionId)).toEqual(['finance', 'finance']);
    });
  });

  describe("a widget on another connection than the run's", () => {
    const grainConfig = (weekQuery: string, colour = '#000') => ({
      type: 'line', xAxis: 'D', yAxis: 'N', data: [], colors: [colour],
      granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT day' }, { key: 'week', label: 'Weekly', query: weekQuery }] },
    });
    const refusal = 'Widget w1 runs on the connection "sales"; this run\'s SQL runs on "finance". '
      + "Its SQL (query, grains, aggregate, query_params) can't be edited here: create a new widget with add_dashboard_widget on this run's connection instead. "
      + 'Edits that write no SQL (title, colours, position) still work.';

    it('refuses an edit to one grain, which would move the untouched grains with it', async () => {
      await expect(update({ type: 'chart', config: grainConfig('SELECT week'), query: 'SELECT src', connectionId: 'sales' }, { config: grainConfig('SELECT week_v2') }))
        .rejects.toThrow(refusal);
      expect(updated).toEqual([]);
    });

    it("refuses an edit to the aggregate's SQL, which the agent can now write", async () => {
      const config = { ...grainConfig('SELECT week'), aggregate: { label: 'Total', query: 'SELECT total' } };
      await expect(update({ type: 'chart', config, connectionId: 'sales' }, { config: { aggregate: { label: 'Total', query: 'SELECT total_v2' } } }))
        .rejects.toThrow(refusal);
      expect(updated).toEqual([]);
    });

    it('refuses a query_params change that only alters values', async () => {
      await expect(update({ query: 'SELECT 1', queryParams: { region: 'us' }, connectionId: 'sales' }, { query_params: { region: 'eu' } }))
        .rejects.toThrow(refusal);
      expect(updated).toEqual([]);
    });

    it("refuses a widget with no connection when the org's default isn't the run's", async () => {
      resolveConnectionId.mockResolvedValueOnce('warehouse');
      await expect(update({ query: 'SELECT 1' }, { query: 'SELECT 2' })).rejects.toThrow('runs on the connection "warehouse"');
      expect(resolveConnectionId).toHaveBeenCalledWith(ORG);
    });

    it('still applies edits that write no SQL, keeping its connection', async () => {
      await update({ type: 'chart', config: grainConfig('SELECT week'), connectionId: 'sales' }, { title: 'New', position: POSITION, config: grainConfig('SELECT week', '#fff') });
      expect(updated[0]).toMatchObject({ title: 'New', position: POSITION });
      expect('connectionId' in updated[0]).toBe(false);
    });

    it('adds SQL to a widget that had none, on any connection', async () => {
      await update({ connectionId: 'sales' }, { query: 'SELECT 1' });
      expect(updated[0]).toMatchObject({ query: 'SELECT 1', connectionId: 'finance' });
    });

    it("writes the SQL as before when the run's connection isn't known", async () => {
      await update({ query: 'SELECT 1', connectionId: 'sales' }, { query: 'SELECT 2' }, null);
      expect(updated[0]).toMatchObject({ query: 'SELECT 2' });
      expect('connectionId' in updated[0]).toBe(false);
      expect(resolveConnectionId).not.toHaveBeenCalled();
    });
  });
});

describe('update_dashboard_widget with two or more connections', () => {
  const list = [FINANCE, APP_DB];

  it("saves an edit's SQL on the widget's own connection when the call names it", async () => {
    await update({ query: 'SELECT 1', connectionId: 'app_db' }, { query: 'SELECT 2', connection: 'app_db' }, 'finance', list);
    expect(updated[0]).toMatchObject({ query: 'SELECT 2', connectionId: 'app_db' });
  });

  it('adds SQL to a widget that had none on the connection the call names', async () => {
    await update({ connectionId: null }, { query: 'SELECT 1', connection: 'app_db' }, 'finance', list);
    expect(updated[0]).toMatchObject({ query: 'SELECT 1', connectionId: 'app_db' });
  });

  it("refuses SQL from another connection than the widget's, or none named, writing nothing", async () => {
    await expect(update({ query: 'SELECT 1', connectionId: 'app_db' }, { query: 'SELECT 2', connection: 'finance' }, 'finance', list))
      .rejects.toThrow('Widget w1 runs on the connection "app_db"; this edit\'s SQL ran on "finance".');
    // No connection on the widget: it runs on the org's default, finance.
    await expect(update({ query: 'SELECT 1' }, { query: 'SELECT 2', connection: 'app_db' }, 'finance', list)).rejects.toThrow('runs on the connection "finance"');
    await expect(update({ query: 'SELECT 1', connectionId: 'app_db' }, { query: 'SELECT 2' }, 'finance', list)).rejects.toThrow('connection is required when update_dashboard_widget writes SQL');
    expect(updated).toEqual([]);
  });

  it('needs none for an edit that writes no SQL, and keeps the widget\'s connection', async () => {
    await update({ query: 'SELECT 1', connectionId: 'app_db' }, { title: 'New' }, 'finance', list);
    expect(updated[0]).toMatchObject({ title: 'New' });
    expect('connectionId' in updated[0]).toBe(false);
  });
});

describe('validate_dashboard_widgets', () => {
  const widget = (id: string, connectionId: string | null) => ({
    id, dashboardId: DASHBOARD, type: 'table', title: id, config: {}, query: `SELECT '${id}'`, queryParams: null, dataSource: null, connectionId,
  });
  const snowflakeQuery = vi.fn(async (_sql: string, _binds?: unknown) => ({ columns: ['N'], rows: [{ N: 1 }] }));
  const client = sf(snowflakeQuery) as never;
  /** What validation logs of a failure: its code, never its text. */
  let consoleError: MockInstance<typeof console.error>;
  beforeAll(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(() => consoleError.mockRestore());

  beforeEach(() => snowflakeQuery.mockClear());
  afterEach(() => consoleError.mockClear());

  it("skips a widget on another connection than the run's without the run's connections, and runs the rest", async () => {
    selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('mine', 'finance'), widget('legacy', null), widget('other', 'sales')]);
    const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance');
    expect(results.map((r) => [r.widget_id, r.status])).toEqual([['mine', 'ok'], ['legacy', 'ok'], ['other', 'skipped']]);
    expect(results[2].note).toBe('Runs on the connection "sales"; this run\'s SQL runs on "finance".');
    expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'", "SELECT 'legacy'"]);
  });

  it("runs every widget when the run's connection isn't known, as before", async () => {
    selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('other', 'sales')]);
    const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG);
    expect(results.map((r) => r.status)).toEqual(['ok']);
  });

  describe('on another engine', () => {
    const runQuery = vi.fn(async (_sql: string, _options: unknown) => ({ columns: ['n'], rows: [{ n: 1 }, { n: 2 }], truncated: false, usage: { durationMs: 1 } }));
    const connections = (list: (typeof FINANCE | typeof SALES | typeof APP_DB)[]) => ({ list, client: vi.fn(async (_id: string) => ({ client: { runQuery } as never })) });
    const RANGE_SQL = 'SELECT d, n FROM signups WHERE d BETWEEN :range_start AND :range_end';
    const log = { orgId: ORG, userId: 'u-1', purpose: 'agent-run' as const, runId: 'r-1', connectionId: 'finance' };

    beforeEach(() => {
      runQuery.mockClear();
      logs.length = 0;
    });

    it("runs a widget on a Postgres connection there, through its adapter, bound in its dialect; the run's Snowflake widgets as before", async () => {
      const both = connections([FINANCE, APP_DB]);
      selects.push(
        [{ id: DASHBOARD, filterValues: { range_start: '2026-01-01', range_end: '2026-01-31' }, filterDefinitions: [] }],
        [{ ...widget('pg', 'app_db'), query: RANGE_SQL }, widget('mine', 'finance')],
      );
      const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, log, 'finance', undefined, both);

      expect(results.map((r) => [r.widget_id, r.status, r.row_count])).toEqual([['pg', 'ok', 2], ['mine', 'ok', 1]]);
      expect(both.client).toHaveBeenCalledWith('app_db');
      expect(runQuery).toHaveBeenCalledWith('SELECT d, n FROM signups WHERE d BETWEEN CAST($1 AS DATE) AND CAST($2 AS DATE)', expect.objectContaining({ maxRows: 100_000, params: expect.any(Array) }));
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'"]);
      // In history on the widget's connection, not the run's.
      expect(logs.map((l) => l.connectionId)).toEqual(['app_db', 'finance']);
    });

    it('runs a widget with no connection on a Postgres default run, which has no Snowflake client', async () => {
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('legacy', null)]);
      const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, null, ORG, undefined, 'app_db', undefined, connections([{ ...APP_DB, default: true }]));
      expect(results.map((r) => [r.widget_id, r.status])).toEqual([['legacy', 'ok']]);
      expect(runQuery).toHaveBeenCalledWith("SELECT 'legacy'", expect.anything());
    });

    it('refuses a widget with no connection on a Postgres default until the one-time pin has run, as its refresh does', async () => {
      pin.hasRun = false;
      try {
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('legacy', null), widget('pg', 'app_db')]);
        const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, null, ORG, undefined, 'app_db', undefined, connections([{ ...APP_DB, default: true }]));
        expect(results.map((r) => [r.widget_id, r.status, r.error])).toEqual([
          ['legacy', 'error', 'Saved with no connection: it doesn\'t run on "app_db" until the one-time pin of such SQL has run.'],
          ['pg', 'ok', undefined],
        ]);
        expect(runQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'pg'"]);
      } finally {
        pin.hasRun = true;
      }
    });

    it("lints each widget in the dialect of the connection it runs on, and an unset one on a Postgres default as Snowflake SQL until the one-time pin has run", async () => {
      lintedIn.clear();
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('pg', 'app_db'), widget('mine', 'finance'), widget('other', 'sales')]);
      await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, connections([FINANCE, APP_DB]));
      expect(Object.fromEntries(lintedIn)).toEqual({ pg: 'postgres', mine: 'snowflake', other: 'snowflake' });

      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('legacy', null)]);
      await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, null, ORG, undefined, 'app_db', undefined, connections([{ ...APP_DB, default: true }]));
      expect(lintedIn.get('legacy')).toBe('postgres');
      pin.hasRun = false;
      try {
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('legacy', null)]);
        await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, null, ORG, undefined, 'app_db', undefined, connections([{ ...APP_DB, default: true }]));
        expect(lintedIn.get('legacy')).toBe('snowflake');
      } finally {
        pin.hasRun = true;
      }
    });

    // The SQL tools reach every connection (W.9), so a widget saved on another Snowflake connection is checked there.
    it("runs a widget on another Snowflake connection than the run's on that connection's own client, logged there", async () => {
      const salesQuery = vi.fn(async (_sql: string) => ({ columns: ['N'], rows: [{ N: 1 }, { N: 2 }, { N: 3 }] }));
      const three = { list: [FINANCE, SALES, APP_DB], client: vi.fn(async (_id: string) => ({ connection: SALES, client: sf(salesQuery) as never })) };
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('mine', 'finance'), widget('other', 'sales')]);
      const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, log, 'finance', undefined, three);

      expect(results.map((r) => [r.widget_id, r.status, r.row_count])).toEqual([['mine', 'ok', 1], ['other', 'ok', 3]]);
      expect(three.client.mock.calls).toEqual([['sales']]);
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'"]);
      expect(salesQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'other'"]);
      expect(logs.map((l) => l.connectionId)).toEqual(['finance', 'sales']);
    });

    it("reports a widget on another Snowflake connection that can't connect as its error, naming the connection, not the connect error", async () => {
      const refusing = { list: [FINANCE, SALES], client: vi.fn(async (id: string) => { throw new ConnectionToolError(`Sales is unavailable: Failed to connect to xy12345.us-east-1.snowflakecomputing.com (${id}).`); }) };
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('down', 'sales')]);
      const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, log, 'finance', undefined, refusing);
      expect(results).toMatchObject([{ widget_id: 'down', status: 'error', error: 'The connection "sales" this widget runs on can\'t be used' }]);
      expect(consoleError.mock.calls.flat().join(' ')).toContain('Could not connect to "sales" to validate widget down');
      expect(JSON.stringify([results, consoleError.mock.calls])).not.toMatch(/xy12345/);
      expect(snowflakeQuery).not.toHaveBeenCalled();
    });

    it("reads a failed query on another Snowflake connection by Snowflake's rule: a login's generic, the SQL's own redacted", async () => {
      const salesQuery = vi.fn(async (_sql: string): Promise<{ columns: string[]; rows: unknown[] }> => ({ columns: ['N'], rows: [] }));
      const runs = { list: [FINANCE, SALES], client: vi.fn(async (_id: string) => ({ connection: SALES, client: sf(salesQuery) as never })) };
      const validateSales = async () => {
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('other', 'sales')]);
        return (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, log, 'finance', undefined, runs)).results[0];
      };
      salesQuery.mockRejectedValueOnce(new Error('Failed to connect to xy12345.us-east-1.snowflakecomputing.com: Incorrect username or password was specified.', { cause: { code: '390100', sqlState: '08004' } }));
      expect(await validateSales()).toMatchObject({ status: 'error', error: `query: ${QUERY_FAILED_MESSAGE}` });
      salesQuery.mockRejectedValueOnce(new Error("Remote file 's3://zz-secret-lake/raw/x.csv' was not found.", { cause: { sqlState: '22000', code: '091016' } }));
      expect(await validateSales()).toMatchObject({ status: 'error', error: "query: Remote file '[redacted]' was not found." });
      const logged = consoleError.mock.calls.flat().join('\n');
      expect(logged).toContain('validation of widget other failed: SQLSTATE 08004');
      expect(logged).not.toMatch(/xy12345|zz-secret-lake|password/);
      expect(snowflakeQuery).not.toHaveBeenCalled();
    });

    // Disabled, removed or left unbound by an import: no edit can fix it, so it stays skipped, as it always was.
    it("skips a widget on a connection that isn't one of the run's, with one connection or more, connecting to nothing", async () => {
      for (const list of [[FINANCE, APP_DB], [FINANCE]]) {
        const runs = { list, client: vi.fn(async (_id: string) => ({ client: sf(snowflakeQuery) as never })) };
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('gone', 'sales'), widget('imported', 'unbound:snowflake:finance'), widget('mine', 'finance')]);
        const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, runs);
        expect(results.map((r) => [r.widget_id, r.status])).toEqual([['gone', 'skipped'], ['imported', 'skipped'], ['mine', 'ok']]);
        expect(results[0].note).toBe(`Runs on the connection "sales", which isn't one of this run's connections (${list.map((c) => c.id).join(', ')}), so it wasn't run. Editing its SQL can't move it to one of them.`);
        expect(runs.client).not.toHaveBeenCalled();
      }
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'", "SELECT 'mine'"]);
    });

    // A dashboard chat limited to picks that leave the org's default out: the run's Snowflake client is still the default's.
    describe("in a run limited to picks without the org's default", () => {
      const defaultClient = { ...sf(snowflakeQuery), connectionId: 'finance' } as never;
      const salesQuery = vi.fn(async (_sql: string) => ({ columns: ['N'], rows: [{ N: 1 }, { N: 2 }] }));
      const picked = (list: (typeof SALES | typeof APP_DB)[]) => ({
        list,
        client: vi.fn(async (id: string) => ({ client: (id === 'sales' ? sf(salesQuery) : { runQuery }) as never })),
      });
      beforeEach(() => salesQuery.mockClear());

      it("builds a widget on the picked Snowflake connection and validates it on that connection's client, not the default's", async () => {
        const sales = picked([SALES]);
        await add({ query: "SELECT 'mine'" }, 'sales', sales.list);
        expect(inserted[0]).toMatchObject({ connectionId: 'sales' });

        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('mine', 'sales')]);
        const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, defaultClient, ORG, log, 'sales', undefined, sales);
        expect(results.map((r) => [r.widget_id, r.status, r.row_count])).toEqual([['mine', 'ok', 2]]);
        expect(sales.client.mock.calls).toEqual([['sales']]);
        expect(salesQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'"]);
        expect(snowflakeQuery).not.toHaveBeenCalled();
        expect(logs.map((l) => l.connectionId)).toEqual(['sales']);
      });

      it("skips a widget saved with no connection, which refreshes on the org's default, running nothing for it", async () => {
        for (const [list, own] of [[[SALES], 'sales'], [[APP_DB], 'app_db']] as const) {
          const runs = picked([...list]);
          selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('legacy', null), widget('mine', own)]);
          const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, defaultClient, ORG, undefined, own, undefined, runs);
          expect(results.map((r) => [r.widget_id, r.status])).toEqual([['legacy', 'skipped'], ['mine', 'ok']]);
          expect(results[0].note).toBe(`Saved with no connection, it runs on the org's default connection, which isn't one of this run's connections (${own}), so it wasn't run. Editing its SQL can't move it to one of them.`);
          expect(runs.client.mock.calls).toEqual([[own]]);
        }
        expect(salesQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'"]);
        expect(runQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'"]);
        expect(snowflakeQuery).not.toHaveBeenCalled();
      });

      it("keeps the run's own client when the picks include the org's default", async () => {
        const runs = { list: [FINANCE, SALES], client: vi.fn(async (_id: string) => ({ client: sf(salesQuery) as never })) };
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('mine', 'finance'), widget('legacy', null)]);
        const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, defaultClient, ORG, undefined, 'finance', undefined, runs);
        expect(results.map((r) => [r.widget_id, r.status])).toEqual([['mine', 'ok'], ['legacy', 'ok']]);
        expect(runs.client).not.toHaveBeenCalled();
        expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(["SELECT 'mine'", "SELECT 'legacy'"]);
      });
    });

    it("reports a result over the cap as the widget's error", async () => {
      runQuery.mockResolvedValueOnce({ columns: ['n'], rows: [], truncated: true, usage: { durationMs: 1 } });
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('big', 'app_db')]);
      const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, connections([FINANCE, APP_DB]));
      expect(results[0]).toMatchObject({ status: 'error', error: expect.stringMatching(/more than 100,000 rows/) });
    });

    it("runs a chart's grains and aggregate there too, bound in its dialect", async () => {
      selects.push(
        [{ id: DASHBOARD, filterValues: { range_start: '2026-01-01', range_end: '2026-01-31' }, filterDefinitions: [] }],
        [{ ...widget('pg', 'app_db'), type: 'chart', query: null, config: { type: 'line', granularity: { active: 'day', options: [{ key: 'day', query: RANGE_SQL }] }, aggregate: { query: 'SELECT 1 AS total' } } }],
      );
      const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, connections([FINANCE, APP_DB]));
      expect(results.map((r) => [r.status, r.row_count])).toEqual([['ok', 2]]);
      expect(runQuery.mock.calls.map(([sql]) => sql)).toEqual(['SELECT d, n FROM signups WHERE d BETWEEN CAST($1 AS DATE) AND CAST($2 AS DATE)', 'SELECT 1 AS total']);
      expect(snowflakeQuery).not.toHaveBeenCalled();
    });
    describe('error text', () => {
      // The adapter's import can take seconds on a loaded runner: here, not in the first test that reads its rule.
      beforeAll(async () => {
        await (await import('@/lib/warehouse/connections')).ADAPTERS.postgres();
      }, 120_000);
      const validatePg = async () => {
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('pg', 'app_db')]);
        return (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, connections([FINANCE, APP_DB]))).results[0];
      };

      it("answers a failed Postgres login with the generic message, and logs its SQLSTATE, not its text", async () => {
        runQuery.mockRejectedValueOnce(new Error('Query execution failed: password authentication failed for user "zz_svc" at db-zz.internal:5432', { cause: { code: '28P01' } }));
        expect(await validatePg()).toMatchObject({ status: 'error', error: `query: ${QUERY_FAILED_MESSAGE}` });
        expect(consoleError.mock.calls.flat().join(' ')).toContain('SQLSTATE 28P01');
        expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(/zz_svc|db-zz/);
      });

      it("shows Postgres' SQL error, by its adapter's rule", async () => {
        runQuery.mockRejectedValueOnce(new Error('Query execution failed: relation "fct_orderz" does not exist', { cause: { code: '42P01' } }));
        expect(await validatePg()).toMatchObject({ status: 'error', error: 'query: Query execution failed: relation "fct_orderz" does not exist' });
      });

      describe("of a chart's grains and aggregate there", () => {
      const pgChart = (over: Record<string, unknown> = {}) => ({
        ...widget('pgc', 'app_db'), type: 'chart', query: null,
        config: { type: 'line', granularity: { active: 'day', options: [{ key: 'day', query: RANGE_SQL }] }, aggregate: { query: 'SELECT SUM(n) AS total FROM fct_orderz' } },
        ...over,
      });
      const validateOn = async (w: Record<string, unknown>, conns = connections([FINANCE, APP_DB])) => {
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [w]);
        return (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, conns)).results[0];
      };

      it("reads each one's failure by the adapter's rule: a login's generic, the SQL's own shown", async () => {
        runQuery
          .mockRejectedValueOnce(new Error('Query execution failed: password authentication failed for user "zz_svc" at db-zz.internal:5432', { cause: { code: '28P01' } }))
          .mockRejectedValueOnce(new Error('Query execution failed: relation "fct_orderz" does not exist', { cause: { code: '42P01' } }));
        expect(await validateOn(pgChart())).toMatchObject({
          status: 'error',
          error: `granularity:day: ${QUERY_FAILED_MESSAGE}; aggregate: Query execution failed: relation "fct_orderz" does not exist`,
        });
        expect(consoleError.mock.calls.flat().join(' ')).toContain('SQLSTATE 28P01');
        expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(/zz_svc|db-zz/);
      });

      it("names the connection once, and runs none of them, when it can't be opened", async () => {
        const unavailable = connections([FINANCE, APP_DB]);
        unavailable.client.mockRejectedValueOnce(new ConnectionToolError('App is unavailable: getaddrinfo ENOTFOUND db-zz.internal. An org admin can fix it in Settings → Databases.'));
        const result = await validateOn(pgChart(), unavailable);
        expect(result).toMatchObject({ status: 'error', error: 'The connection "app_db" this widget runs on can\'t be used' });
        expect(unavailable.client).toHaveBeenCalledTimes(1);
        expect(runQuery).not.toHaveBeenCalled();
        expect(JSON.stringify([result, consoleError.mock.calls])).not.toMatch(/db-zz/);
      });

      it("still checks a tool chart's tool when its aggregate's connection can't be opened", async () => {
        fetchToolWidgetData.mockClear();
        const unavailable = connections([FINANCE, APP_DB]);
        unavailable.client.mockRejectedValueOnce(new ConnectionToolError('App is unavailable: getaddrinfo ENOTFOUND db-zz.internal.'));
        const tool = pgChart({ dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} }, config: { type: 'line', aggregate: { query: 'SELECT 1 AS total' } } });
        expect(await validateOn(tool, unavailable)).toMatchObject({ status: 'error', error: 'aggregate: The connection "app_db" this widget runs on can\'t be used' });
        expect(fetchToolWidgetData).toHaveBeenCalled();
        expect(runQuery).not.toHaveBeenCalled();
      });
    });

    it("names the connection, not the connect error, when it can't be opened", async () => {
        const unavailable = connections([FINANCE, APP_DB]);
        unavailable.client.mockRejectedValueOnce(new ConnectionToolError('App is unavailable: getaddrinfo ENOTFOUND db-zz.internal. An org admin can fix it in Settings → Databases.'));
        selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('pg', 'app_db')]);
        const { results } = await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance', undefined, unavailable);
        expect(results[0]).toMatchObject({ status: 'error', error: 'The connection "app_db" this widget runs on can\'t be used' });
        expect(JSON.stringify([results, consoleError.mock.calls])).not.toMatch(/db-zz/);
        expect(runQuery).not.toHaveBeenCalled();
      });
    });
  });

  describe("a chart's grain and aggregate SQL", () => {
    const FILTERS = { range_start: '2026-01-01', range_end: '2026-01-31', region: 'us' };
    const chart = (over: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({
      ...widget('c', 'finance'),
      type: 'chart',
      query: "SELECT d, n FROM t WHERE d BETWEEN :range_start AND :range_end AND region = :region",
      queryParams: { region: 'region' },
      config: {
        type: 'line', xAxis: 'D', yAxis: 'N', data: [],
        granularity: { active: 'day', options: [
          { key: 'day', label: 'Daily', query: 'SELECT day FROM t WHERE d >= :range_start AND region = :region' },
          { key: 'week', label: 'Weekly', query: 'SELECT week FROM t WHERE d <= :range_end' },
          { key: 'month', label: 'Monthly' },
        ] },
        aggregate: { label: 'Total', query: 'SELECT SUM(n) AS total FROM t WHERE region = :region' },
        ...config,
      },
      ...over,
    });
    const validate = (w: Record<string, unknown>, dashboard: Record<string, unknown> = {}) => {
      selects.push([{ id: DASHBOARD, filterValues: FILTERS, filterDefinitions: [], ...dashboard }], [w]);
      return executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance');
    };
    const rows = (n: number) => ({ columns: ['N'], rows: Array.from({ length: n }, (_, i) => ({ N: i })) });

    it("runs each grain's and the aggregate's, with the range and the widget's params bound as a refresh binds them", async () => {
      const { results } = await validate(chart());
      expect(results.map((r) => [r.status, r.row_count, r.error])).toEqual([['ok', 1, undefined]]);
      expect(snowflakeQuery.mock.calls.map(([sql, binds]) => [sql, binds])).toEqual([
        ['SELECT day FROM t WHERE d >= ? AND region = ?', ['2026-01-01', 'us']],
        ['SELECT week FROM t WHERE d <= ?', ['2026-01-31']],
        ['SELECT SUM(n) AS total FROM t WHERE region = ?', ['us']],
      ]);
    });

    it("runs a chart's query and then its aggregate when it has no grains", async () => {
      const { results } = await validate(chart({}, { granularity: undefined }));
      expect(results.map((r) => [r.status, r.row_count])).toEqual([['ok', 1]]);
      expect(snowflakeQuery.mock.calls.map(([sql, binds]) => [sql, binds])).toEqual([
        ['SELECT d, n FROM t WHERE d BETWEEN ? AND ? AND region = ?', ['2026-01-01', '2026-01-31', 'us']],
        ['SELECT SUM(n) AS total FROM t WHERE region = ?', ['us']],
      ]);
    });

    it("doesn't run the query of a chart with grains, which its refresh never runs", async () => {
      const { results } = await validate(chart({ query: 'DROP TABLE t' }));
      expect(results.map((r) => [r.status, r.error])).toEqual([['ok', undefined]]);
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual([
        'SELECT day FROM t WHERE d >= ? AND region = ?',
        'SELECT week FROM t WHERE d <= ?',
        'SELECT SUM(n) AS total FROM t WHERE region = ?',
      ]);
    });

    it('takes row_count from the grain the chart shows', async () => {
      snowflakeQuery.mockImplementation(async (sql: string) => rows(sql.startsWith('SELECT week') ? 3 : 1));
      const withMonth = (month: Record<string, unknown>) => ({
        granularity: { active: 'month', options: [...chart().config.granularity.options.slice(0, 2), { key: 'month', label: 'Monthly', ...month }] },
      });
      try {
        const week = await validate(chart({}, { granularity: { ...chart().config.granularity, active: 'week' } }));
        expect(week.results.map((r) => [r.status, r.row_count])).toEqual([['ok', 3]]);
        // A shown grain with no query keeps its stored rows on refresh, and shows them.
        const stored = await validate(chart({}, withMonth({ data: [{ N: 1 }, { N: 2 }] })));
        expect(stored.results.map((r) => [r.status, r.row_count])).toEqual([['ok', 2]]);
        const none = await validate(chart({}, withMonth({})));
        expect(none.results.map((r) => [r.status, r.row_count])).toEqual([['empty', 0]]);
      } finally {
        snowflakeQuery.mockImplementation(async () => ({ columns: ['N'], rows: [{ N: 1 }] }));
      }
    });

    it("binds a cleared multi-select as all of its values, as the refresh route normalizes it", async () => {
      const { results } = await validate(
        chart({}, { granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT day FROM t WHERE region IN (:region)' }] }, aggregate: undefined }),
        {
          filterValues: { ...FILTERS, region: [] },
          filterDefinitions: [{ id: 'f-region', label: 'Region', type: 'multi_select', param_name: 'region', possible_values: ['us', 'eu'] }],
        },
      );
      expect(results.map((r) => r.status)).toEqual(['ok']);
      expect(snowflakeQuery.mock.calls.map(([sql, binds]) => [sql, binds])).toEqual([['SELECT day FROM t WHERE region IN (?, ?)', ['us', 'eu']]]);
    });

    it('names every statement that failed, and still runs the rest', async () => {
      snowflakeQuery.mockImplementation(async (sql: string) => {
        if (sql.startsWith('SELECT week') || sql.startsWith('SELECT SUM')) throw new Error(`SQL compilation error: ${sql.slice(7, 11)}`, { cause: { sqlState: '42000', code: '000904' } });
        return { columns: ['N'], rows: [{ N: 1 }] };
      });
      try {
        const { results } = await validate(chart());
        expect(results[0]).toMatchObject({ status: 'error', error: 'granularity:week: SQL compilation error: week; aggregate: SQL compilation error: SUM(' });
        expect(results[0].row_count).toBeUndefined();
        expect(snowflakeQuery).toHaveBeenCalledTimes(3);
      } finally {
        snowflakeQuery.mockImplementation(async () => ({ columns: ['N'], rows: [{ N: 1 }] }));
      }
    });

    it("reports a failing grain's and aggregate's driver text as a widget query's: redacted, or generic, and logged by code", async () => {
      snowflakeQuery.mockImplementation(async (sql: string) => {
        if (sql.startsWith('SELECT week')) throw new Error('Failed to connect to xy12345.us-east-1.snowflakecomputing.com: Incorrect username or password was specified.', { cause: { code: '390100', sqlState: '08004' } });
        if (sql.startsWith('SELECT SUM')) throw new Error("Remote file 's3://zz-secret-lake/raw/x.csv' was not found.", { cause: { sqlState: '22000', code: '091016' } });
        return { columns: ['N'], rows: [{ N: 1 }] };
      });
      try {
        const { results } = await validate(chart());
        expect(results[0]).toMatchObject({ status: 'error', error: `granularity:week: ${QUERY_FAILED_MESSAGE}; aggregate: Remote file '[redacted]' was not found.` });
        const logged = consoleError.mock.calls.flat().join('\n');
        expect(logged).toContain('validation of widget c failed: SQLSTATE 08004');
        expect(logged).toContain('validation of widget c failed: SQLSTATE 22000');
        expect(JSON.stringify([results, consoleError.mock.calls])).not.toMatch(/xy12345|zz-secret-lake|password/);
      } finally {
        snowflakeQuery.mockImplementation(async () => ({ columns: ['N'], rows: [{ N: 1 }] }));
      }
    });

    it("refuses an aggregate that isn't read-only without running it, as a refresh does", async () => {
      const { results } = await validate(chart({}, { aggregate: { query: 'DELETE FROM t' } }));
      expect(results[0]).toMatchObject({ status: 'error', error: 'aggregate: Query failed read-only validation.' });
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).not.toContain('DELETE FROM t');
    });

    it('names the query when it is the one that failed', async () => {
      const { results } = await validate(chart({ query: 'DROP TABLE t' }, { granularity: undefined }));
      expect(results[0]).toMatchObject({ status: 'error', error: 'query: Query failed read-only validation.' });
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(['SELECT SUM(n) AS total FROM t WHERE region = ?']);
    });

    it('checks a chart whose SQL is only in its grains, instead of skipping it as inline', async () => {
      snowflakeQuery.mockResolvedValueOnce({ columns: ['N'], rows: [] });
      const { results } = await validate(chart({ query: null, queryParams: null }, { aggregate: undefined }));
      expect(results.map((r) => [r.status, r.row_count])).toEqual([['empty', 0]]);
      expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(['SELECT day FROM t WHERE d >= ? AND region = :region', 'SELECT week FROM t WHERE d <= ?']);
    });

    it("skips an inline chart's aggregate, which its refresh never runs", async () => {
      const { results } = await validate(chart({ query: null, queryParams: null }, { granularity: undefined }));
      expect(results[0]).toMatchObject({ status: 'skipped', note: 'Widget uses inline data (no query or data source).' });
      expect(snowflakeQuery).not.toHaveBeenCalled();
    });

    it("skips the grains and aggregate of a chart on another connection than the run's, as its query", async () => {
      const { results } = await validate(chart({ query: null, connectionId: 'sales' }));
      expect(results[0]).toMatchObject({ status: 'skipped', note: 'Runs on the connection "sales"; this run\'s SQL runs on "finance".' });
      expect(snowflakeQuery).not.toHaveBeenCalled();
    });

    describe('on a tool-backed chart', () => {
      const toolChart = (connectionId: string | null) => chart(
        { query: null, queryParams: null, connectionId, dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} } },
        { granularity: undefined },
      );

      it('runs its aggregate after the tool', async () => {
        const { results } = await validate(toolChart('finance'));
        expect(results.map((r) => [r.status, r.row_count])).toEqual([['ok', 1]]);
        expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(['SELECT SUM(n) AS total FROM t WHERE region = :region']);
      });

      it("runs a tool-backed chart's grains instead of its tool, as a refresh does", async () => {
        fetchToolWidgetData.mockClear();
        const { results } = await validate(chart({ query: null, dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} } }, { aggregate: undefined }));
        expect(results.map((r) => [r.status, r.row_count])).toEqual([['ok', 1]]);
        expect(fetchToolWidgetData).not.toHaveBeenCalled();
        expect(snowflakeQuery.mock.calls.map(([sql]) => sql)).toEqual(['SELECT day FROM t WHERE d >= ? AND region = ?', 'SELECT week FROM t WHERE d <= ?']);
      });

      it("still checks the tool when its aggregate is on another connection than the run's", async () => {
        const { results } = await validate(toolChart('sales'));
        expect(results[0]).toMatchObject({ status: 'ok', note: 'Its aggregate wasn\'t run: Runs on the connection "sales"; this run\'s SQL runs on "finance".' });
        expect(snowflakeQuery).not.toHaveBeenCalled();
      });

    });
  });

  describe('error text on Snowflake', () => {
    const validate = async () => {
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('mine', 'finance')]);
      return (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance')).results[0];
    };

    it('answers a login or network failure with the generic message, and logs its code, not its text', async () => {
      snowflakeQuery.mockRejectedValueOnce(new Error('Failed to connect to xy12345.us-east-1.snowflakecomputing.com: Incorrect username or password was specified.', { cause: { code: '390100', sqlState: '08004' } }));
      expect(await validate()).toMatchObject({ status: 'error', error: `query: ${QUERY_FAILED_MESSAGE}` });
      snowflakeQuery.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.4.1.7:443'));
      expect(await validate()).toMatchObject({ status: 'error', error: `query: ${QUERY_FAILED_MESSAGE}` });
      const logged = consoleError.mock.calls.flat().join('\n');
      expect(logged).toContain('validation of widget mine failed: SQLSTATE 08004');
      expect(logged).toContain('validation of widget mine failed: no code');
      expect(logged).not.toMatch(/xy12345|10\.4\.1\.7|password/);
    });

    it("shows the SQL's own error, with the hosts and paths it names taken out", async () => {
      snowflakeQuery.mockRejectedValueOnce(new Error("SQL compilation error: invalid identifier 'ARRR'", { cause: { sqlState: '42000', code: '000904' } }));
      expect(await validate()).toMatchObject({ status: 'error', error: "query: SQL compilation error: invalid identifier 'ARRR'" });
      snowflakeQuery.mockRejectedValueOnce(new Error("Remote file 's3://zz-secret-lake/raw/x.csv' was not found.", { cause: { sqlState: '22000', code: '091016' } }));
      expect(await validate()).toMatchObject({ status: 'error', error: "query: Remote file '[redacted]' was not found." });
    });

    it("keeps a timeout's message", async () => {
      snowflakeQuery.mockRejectedValueOnce(new QueryTimeoutError('timeout', 110_000));
      expect(await validate()).toMatchObject({ status: 'error', error: 'query: Query timed out after 110s. Narrow the query and try again.' });
      expect(consoleError.mock.calls.flat().join(' ')).toContain('failed: timeout');
    });

    // The app database failing outside the tool's step has a generic message of its own, not the warehouse's.
    it("answers the app database's failure admitting the widget's SQL with the validation message, and logs its code, not its text", async () => {
      admitQuery.mockRejectedValueOnce(new DrizzleQueryError('select count(*) from "app"."warehouse_query_log" where "org_id" = $1', ['ZZ_SECRET_ORG'], Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })));
      selects.push([{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }], [widget('mine', 'finance')]);
      const log = { orgId: ORG, userId: 'u-1', purpose: 'agent-run' as const, runId: 'r-1', connectionId: 'finance' };
      const [result] = (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, log, 'finance')).results;
      expect(result).toMatchObject({ status: 'error', error: `query: ${VALIDATION_APP_FAILED_MESSAGE}` });
      expect(result.error).not.toMatch(/warehouse/i);
      expect(snowflakeQuery).not.toHaveBeenCalled();
      const logged = consoleError.mock.calls.flat().join('\n');
      expect(logged).toContain('validation of widget mine failed: code 57014');
      expect(logged).not.toMatch(/ZZ_SECRET_ORG|warehouse_query_log/);
    });
  });

  describe('error text on a tool widget', () => {
    const validateTool = async () => {
      // The tool's own fetch, not the rows the chart cases stub: its errors are what's read here.
      const actual = await vi.importActual<typeof import('@/lib/dashboards/data-sources')>('@/lib/dashboards/data-sources');
      fetchToolWidgetData.mockImplementationOnce(actual.fetchToolWidgetData);
      selects.push(
        [{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }],
        [{ ...widget('tool', null), query: null, dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} } }],
      );
      return (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance')).results[0];
    };
    afterEach(() => getOrgSection.mockReset().mockResolvedValue(undefined));

    it("shows the tool's own error, the widget's to fix", async () => {
      expect(await validateTool()).toMatchObject({ status: 'error', error: "list_linear_issues is not configured for this org, so this widget can't refresh" });
    });

    // A generic message of its own, not the warehouse's.
    it("answers the app database's failure loading the org's connectors with the tool-settings message, as refresh does, and logs its code", async () => {
      getOrgSection.mockRejectedValueOnce(new DrizzleQueryError('select "value" from "app"."org_config_sections" where "org_id" = $1', ['ZZ_SECRET_ORG', 'integrations'], Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })));
      const result = await validateTool();
      expect(result).toMatchObject({ status: 'error', error: TOOL_SETTINGS_FAILED_MESSAGE });
      expect(result.error).not.toMatch(/warehouse/i);
      const logged = consoleError.mock.calls.flat().join(' ');
      expect(logged).toContain('validation of widget tool failed: code 57014');
      expect(logged).not.toMatch(/ZZ_SECRET_ORG|org_config_sections/);
    });

    // As the first fetch and a refresh read it.
    it("answers the tool's network or login failure generically, keeps its own words redacted, and logs only codes", async () => {
      const validateFailing = async (failure: Error) => {
        fetchToolWidgetData.mockRejectedValueOnce(failure);
        selects.push(
          [{ id: DASHBOARD, filterValues: {}, filterDefinitions: [] }],
          [{ ...widget('tool', null), query: null, dataSource: { kind: 'tool', tool: 'list_linear_issues', args: {} } }],
        );
        return (await executeValidateDashboardWidgets({ dashboard_id: DASHBOARD }, client, ORG, undefined, 'finance')).results[0];
      };
      const refused = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.4.1.7:443 zz-secret', { cause: { code: 'ECONNREFUSED' } }) });
      expect(await validateFailing(refused)).toMatchObject({ status: 'error', error: TOOL_FAILED_MESSAGE });
      expect(await validateFailing(new ToolApiError('Front API 403 for https://api2.frontapp.com/zz-secret: invalid token', 403))).toMatchObject({ status: 'error', error: TOOL_FAILED_MESSAGE });
      // An outage is the tool's, not the warehouse's.
      expect(await validateFailing(new ToolApiError('Linear API 503: zz-secret upstream unavailable', 503))).toMatchObject({ status: 'error', error: 'The tool is unavailable. Try again later.' });
      expect(await validateFailing(new ToolApiError('Linear API 400: Invalid filter project for account "svc@zz-secret.example.com"', 400))).toMatchObject({
        status: 'error',
        error: 'Linear API 400: Invalid filter project for account "[redacted]"',
      });
      const logged = consoleError.mock.calls.flat().join('\n');
      expect(logged).toContain('validation of widget tool failed: code ECONNREFUSED');
      expect(logged).toContain('validation of widget tool failed: http 403');
      expect(logged).toContain('validation of widget tool failed: http 503');
      expect(logged).not.toMatch(/zz-secret|invalid token|10\.4\.1\.7/);
    });
  });
});

// add_dashboard_widget and update_dashboard_widget fetch a tool widget's rows at once.
describe("the first fetch of a tool widget's rows, when it fails", () => {
  const TOOL = { kind: 'tool', tool: 'list_linear_issues', args: {} };
  const warning = (detail: string) =>
    `Widget saved, but fetching live data from "list_linear_issues" failed: ${detail} Run validate_dashboard_widgets to diagnose, then fix the data_source args or credentials.`;
  // add_dashboard_widget's selects, the dashboard's filters between them: the target, the filters, the last sort order.
  const addTool = () => {
    selects.push([{ id: DASHBOARD }], [{ filterDefinitions: [], filterValues: {} }], [{ maxOrder: 0 }]);
    return executeAddDashboardWidget({ dashboard_id: DASHBOARD, type: 'table', title: 'T', config: { columns: ['N'], rows: [] }, position: POSITION, data_source: TOOL } as never, ORG, 'finance');
  };
  // update_dashboard_widget's: the widget, then the dashboard's filters.
  const updateTool = () => {
    selects.push([{ type: 'table', config: {}, query: null, queryParams: null, dataSource: null, connectionId: null }], [{ filterDefinitions: [], filterValues: {} }]);
    return executeUpdateDashboardWidget({ widget_id: 'w1', data_source: TOOL } as never, DASHBOARD, ORG, 'finance');
  };
  let consoleError: MockInstance<typeof console.error>;
  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    consoleError.mockRestore();
    getOrgSection.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ['direct Node error', () => Object.assign(new Error('connect ECONNREFUSED 10.4.1.7:443 as svc@zz-secret.example.com'), { code: 'ECONNREFUSED' }), 'code ECONNREFUSED'],
    ['wrapped Node error', () => new Error('request to https://api.linear.app/graphql failed, reason: connect ECONNREFUSED 10.4.1.7:443', { cause: { code: 'ECONNREFUSED' } }), 'code ECONNREFUSED'],
    ['fetch cause chain', () => new TypeError('fetch failed', { cause: new Error('connection failed at zz-secret', { cause: { code: 'ENOTFOUND' } }) }), 'code ENOTFOUND'],
    ['Undici timeout', () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }), 'code UND_ERR_CONNECT_TIMEOUT'],
    ['TLS failure', () => Object.assign(new Error('certificate for zz-secret is invalid'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'code ERR_TLS_CERT_ALTNAME_INVALID'],
    ['fetch deadline', () => new DOMException('zz-secret request timed out', 'TimeoutError'), 'timeout'],
    ['Linear login', () => new ToolApiError('Linear API 401: invalid token zz-secret', 401), 'http 401'],
    ['Front login', () => new ToolApiError('Front API 403 for https://api2.frontapp.com/zz-secret: invalid token', 403), 'http 403'],
    ['Mintlify login', () => new ToolApiError('Mintlify API 401 for https://api.mintlify.com/zz-secret: invalid token', 401), 'http 401'],
    ['Linear GraphQL login', () => new ToolApiError('Linear GraphQL error: Authentication required zz-secret', 401), 'http 401'],
    ['Linear rate limit', () => new ToolApiError('Linear API 429: {"errors":[{"message":"zz-secret rate limited"}]}', 429), 'http 429'],
    ['Linear outage', () => new ToolApiError('Linear API 503: zz-secret upstream unavailable', 503), 'http 503'],
    ['Front outage', () => new ToolApiError('Front API 502 for https://api2.frontapp.com/zz-secret: <html>Bad gateway</html>', 502), 'http 502'],
    ['Mintlify outage', () => new ToolApiError('Mintlify API 503 for https://api.mintlify.com/zz-secret: upstream unavailable', 503), 'http 503'],
  ])("answers a %s with the tool's generic message and logs only its code", async (_name, failure, code) => {
    fetchToolWidgetData.mockRejectedValueOnce(failure());
    expect(await addTool()).toMatchObject({ widget_id: 'w-new', warning: warning(TOOL_FAILED_MESSAGE) });
    fetchToolWidgetData.mockRejectedValueOnce(failure());
    expect(await updateTool()).toMatchObject({ success: true, warning: warning(TOOL_FAILED_MESSAGE) });
    const logged = consoleError.mock.calls.flat().join('\n');
    expect(logged).toContain(`[dashboard] auto-populate from "list_linear_issues" failed: ${code}`);
    expect(logged).not.toMatch(/linear\.app|10\.4\.1\.7|zz-secret|invalid token|fetch failed/);
  });

  it("keeps a tool input failure useful and redacted on add and update", async () => {
    const invalid = () => new ToolApiError('Linear API 400: Invalid filter project for account "svc@zz-secret.example.com" at https://api.linear.app/graphql', 400);
    const redacted = warning('Linear API 400: Invalid filter project for account "[redacted]" at [redacted].');
    fetchToolWidgetData.mockRejectedValueOnce(invalid());
    expect(await addTool()).toMatchObject({ warning: redacted });
    fetchToolWidgetData.mockRejectedValueOnce(invalid());
    expect(await updateTool()).toMatchObject({ warning: redacted });
    expect(consoleError.mock.calls.flat().join('\n')).not.toMatch(/zz-secret|linear\.app|Invalid filter/);
  });

  it("keeps a tool's own words that name nothing, as validation shows them", async () => {
    const actual = await vi.importActual<typeof import('@/lib/dashboards/data-sources')>('@/lib/dashboards/data-sources');
    fetchToolWidgetData.mockImplementationOnce(actual.fetchToolWidgetData);
    expect(await addTool()).toMatchObject({ warning: warning("list_linear_issues is not configured for this org, so this widget can't refresh.") });
  });

  // A generic message of its own, not the warehouse's.
  it("answers the app database's failure loading the org's connectors with the tool-settings message, and logs its code", async () => {
    const actual = await vi.importActual<typeof import('@/lib/dashboards/data-sources')>('@/lib/dashboards/data-sources');
    fetchToolWidgetData.mockImplementationOnce(actual.fetchToolWidgetData);
    getOrgSection.mockRejectedValueOnce(new DrizzleQueryError('select "value" from "app"."org_config_sections" where "org_id" = $1', ['ZZ_SECRET_ORG', 'integrations'], Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })));
    const result = await addTool();
    expect(result).toMatchObject({ warning: `Widget saved, but fetching live data from "list_linear_issues" failed: ${TOOL_SETTINGS_FAILED_MESSAGE}` });
    expect(result.warning).not.toMatch(/warehouse|data_source args|credentials/i);
    const logged = consoleError.mock.calls.flat().join('\n');
    expect(logged).toContain('[dashboard] auto-populate from "list_linear_issues" failed: code 57014');
    expect(logged).not.toMatch(/ZZ_SECRET_ORG|org_config_sections/);
  });
});
