import { Readable } from 'node:stream';
import SdkColumn from 'snowflake-sdk/dist/lib/connection/result/column.js';
import { toNativeType } from 'snowflake-sdk/dist/lib/connection/result/data_types.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type snowflake from 'snowflake-sdk';

/**
 * Dashboard widget refresh and validate_dashboard_widgets (and so certification's pre-audit, which runs it) on
 * Snowflake's adapter runQuery: what each widget gets, against a stand-in for snowflake-sdk's Connection whose values come from the pinned SDK's
 * own Column, as in tools/snowflake.test.ts: the wire text Snowflake sends, converted as the SDK does for
 * name-keyed rows (executeQuery) or arrays with fetchAsString (the adapter). The app database, the warehouse login
 * and the limit check are mocked; the refresh, the validation and the client are real.
 */

const ORG = '66666666-6666-4666-8666-666666666666';
const DASHBOARD = { id: 'd1', orgId: ORG, userId: 'owner' };

const state = vi.hoisted(() => ({
  selects: [] as unknown[][],
  sets: [] as { config: unknown }[],
  logged: [] as Record<string, unknown>[],
  connection: null as unknown,
}));
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: {
    // The query history writes.
    insert: () => ({ values: async (row: Record<string, unknown>) => void state.logged.push(row) }),
    select: () => ({ from: () => ({ where: async () => state.selects.shift() ?? [] }) }),
    update: () => ({ set: (values: { config: unknown }) => ({ where: async () => void state.sets.push(values) }) }),
  },
}));
// Every widget is on the Snowflake connection 'finance', whose pooled login is the stand-in.
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  resolveWarehouse: async (_ctx: unknown, id: string | undefined, chosen?: { id?: string; type?: string }) => {
    if (chosen) Object.assign(chosen, { id: id ?? 'finance', type: 'snowflake' });
    return state.connection;
  },
  resolveConnectionId: async () => 'finance',
}));
const limits = vi.hoisted(() => ({
  checkWarehouseLimits: vi.fn(async (_orgId: string) => null),
  admitWarehouseQuery: vi.fn(async (_orgId: string) => {}),
  noteWarehouseQueryDuration: () => {},
}));
// Connection health from query outcomes is query-health.test.ts's.
vi.mock('@/lib/warehouse/query-health', () => ({ trackQueryHealth: () => async () => {} }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => limits);
vi.mock('@/lib/org-config/current', () => ({ getPromptSemantic: async () => null, getOrgSection: async () => undefined }));

const { refreshDashboardWidgets } = await import('./refresh');
const { executeValidateDashboardWidgets } = await import('@/lib/agent/tools/dashboard');
const { pooledSnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake');
const { SAVED_SQL_MAX_ROWS } = await import('@/lib/warehouse/saved-sql');

// ── The stand-in SDK connection ─────────────────────────────

const SESSION = {
  DATE_OUTPUT_FORMAT: 'YYYY-MM-DD',
  TIMESTAMP_NTZ_OUTPUT_FORMAT: 'YYYY-MM-DD HH24:MI:SS.FF3',
  TIMEZONE: 'America/Los_Angeles',
  BINARY_OUTPUT_FORMAT: 'HEX',
};

interface WireColumn {
  name: string;
  type: string;
  scale?: number;
}
type Wire = { columns: WireColumn[]; rows: (string | null)[][] };

interface ExecuteOptions {
  sqlText: string;
  parameters?: Record<string, number>;
  streamResult?: boolean;
  rowMode?: string;
  fetchAsString?: string[];
  complete: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void;
}

type SdkValues = { _getRowValue(row: object): unknown; _getRowValueAsString(row: object): unknown; getName(): string; getType(): string };

/** Answers each statement with the wire result of the table it reads (`FROM <name>`) or the command it starts with; SHOW PARAMETERS with Snowflake's default. */
function sdkConnection(tables: Record<string, Wire>) {
  const streamed: { start: number; end: number }[] = [];
  const execute = vi.fn((options: ExecuteOptions) => {
    const wire = Object.entries(tables).find(([name]) => options.sqlText.includes(`FROM ${name}`) || options.sqlText.startsWith(name))![1];
    const columns = wire.columns.map(
      (c, index) =>
        new SdkColumn({
          columnMetadata: { name: c.name, type: c.type, nullable: true, scale: c.scale ?? 0, precision: 38 },
          index,
          statementParameters: SESSION,
          resultVersion: '1',
          onPrecisionLoss: () => {},
          onNonJsonCompliantVariant: () => {},
        }) as unknown as SdkValues,
    );
    // fetchAsString names native types as 'Number', 'Date'; toNativeType gives 'NUMBER', 'DATE'.
    const asString = new Set((options.fetchAsString ?? []).map((t) => t.toUpperCase()));
    const toRow = (values: (string | null)[]) => {
      // A copy: the SDK caches converted values in the row in place.
      const row = { values: [...values], _arrayProcessedColumns: [] };
      const value = (c: SdkValues) => (asString.has(toNativeType(c.getType())) ? c._getRowValueAsString(row) : c._getRowValue(row));
      if (options.rowMode === 'array') return columns.map(value);
      // As the SDK builds a name-keyed row: a later column of the same name overwrites the earlier one.
      return Object.fromEntries(columns.map((c) => [c.getName(), value(c)]));
    };
    const stmt = {
      cancel: (callback?: () => void) => callback?.(),
      getNumRows: () => wire.rows.length,
      getColumns: () => columns,
      streamRows: ({ start = 0, end = wire.rows.length - 1 }: { start?: number; end?: number }) => {
        streamed.push({ start, end });
        return Readable.from(wire.rows.slice(start, end + 1).map(toRow), { objectMode: true });
      },
    };
    queueMicrotask(() => options.complete(null, stmt, options.streamResult ? undefined : wire.rows.map(toRow)));
    return stmt;
  });
  const connection = {
    execute(this: unknown, options: ExecuteOptions) {
      if (!options.sqlText.startsWith('SHOW PARAMETERS')) return execute.call(this, options);
      queueMicrotask(() => options.complete(null, {}, [{ value: '172800' }]));
      return { cancel: () => {} };
    },
    destroy: (callback: (err?: Error) => void) => callback(),
  };
  return { connection: connection as unknown as snowflake.Connection, execute, streamed };
}

// ── The widgets ─────────────────────────────────────────────

const N = { name: 'N', type: 'fixed' };
const TABLES: Record<string, Wire> = {
  // This period's and last period's count under one name (SELECT this.n, last.n).
  periods: { columns: [N, N], rows: [['120', '100']] },
  // Two series under one name; DATE as days since the epoch.
  daily: { columns: [{ name: 'DAY', type: 'date' }, N, N], rows: [['19723', '120', '100'], ['19724', '130', '110']] },
  // a.id above 2^53 and b.id, a NUMBER(38,12) no double holds, a NaN FLOAT, TIMESTAMP_NTZ, BINARY (hex).
  accounts: {
    columns: [
      { name: 'ID', type: 'fixed' },
      { name: 'ID', type: 'fixed' },
      { name: 'RATIO', type: 'fixed', scale: 12 },
      { name: 'F', type: 'real' },
      { name: 'AT', type: 'timestamp_ntz', scale: 9 },
      { name: 'B', type: 'binary' },
    ],
    rows: [['9007199254740993', '7', '176366.841428571429', 'NaN', '1704067200.000000000', 'ABCD']],
  },
  totals: { columns: [{ name: 'TOTAL', type: 'fixed', scale: 12 }], rows: [['176366.841428571429']] },
  events: { columns: [N], rows: Array.from({ length: SAVED_SQL_MAX_ROWS + 1 }, (_, i) => [String(i)]) },
  'SHOW TABLES': { columns: [{ name: 'name', type: 'text' }], rows: [['FCT_ORDERS']] },
};

const widget = <C extends object>(id: string, type: string, over: { query?: string; config: C }) => ({
  id, dashboardId: 'd1', type, title: id, query: null as string | null, queryParams: null, dataSource: null, connectionId: 'finance', ...over,
});
const KPI = widget('kpi', 'kpi', { query: 'SELECT this.n, last.n FROM periods', config: { label: 'Signups', value: 0 } });
const KPI_SUM = widget('kpi-sum', 'kpi', { query: 'SELECT a.id, b.id, ratio, f, at, b FROM accounts', config: { label: 'Ratio', value: 0, metric: { aggregation: 'sum', column: 'RATIO' } } });
// Field mappings name the second series ID_2's way, as query_snowflake returns it.
const CHART = widget('chart', 'chart', {
  query: 'SELECT day, a.n, b.n FROM daily',
  config: { type: 'line', xAxis: 'DAY', yAxis: ['N', 'N_2'], data: [], aggregate: { label: 'Total', query: 'SELECT SUM(ratio) AS total FROM totals' } },
});
const GRANULAR = widget('granular', 'chart', {
  config: { type: 'line', xAxis: 'DAY', yAxis: ['N', 'N_2'], data: [], granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT day, a.n, b.n FROM daily', data: [] }] } },
});
const TABLE = widget('table', 'table', { query: 'SELECT a.id, b.id, ratio, f, at, b FROM accounts', config: { columns: [], rows: [] } });
// Its columns as a refresh stored them before: the name twice.
const TABLE_STORED = widget('table-stored', 'table', { query: 'SELECT a.id, b.id, ratio, f, at, b FROM accounts', config: { columns: ['ID', 'ID'], rows: [] } });
const WIDGETS = [KPI, KPI_SUM, CHART, GRANULAR, TABLE, TABLE_STORED];
// Snowflake rejects SHOW ... LIMIT past 10,000: sent as written, as executeQuery sent it.
const SHOWN = widget('tables', 'table', { query: 'SHOW TABLES IN SCHEMA marts', config: { columns: [], rows: [] } });

/** As the widget row and the refresh route's answer store them: JSON. */
const asStored = (value: unknown) => JSON.parse(JSON.stringify(value));

const refresh = () =>
  refreshDashboardWidgets({ dashboard: DASHBOARD, requesterId: 'u-1', filterDefs: [], filterValues: {}, persist: true, clientErrors: { showInputError: true } });

let sdk: ReturnType<typeof sdkConnection>;
beforeEach(() => {
  sdk = sdkConnection(TABLES);
  state.connection = sdk.connection;
  state.selects = [];
  state.sets = [];
  state.logged = [];
  limits.admitWarehouseQuery.mockClear();
});

// ── Refresh ─────────────────────────────────────────────────

describe('refreshDashboardWidgets on Snowflake: each widget on the adapter', () => {
  // Before the adapter, the SDK's name-keyed row gave both KPI cells the second N, and the chart's N series b.n.
  const ACCOUNT_AFTER = { ID: '9007199254740993', ID_2: 7, RATIO: '176366.841428571429', F: 'NaN', AT: '2024-01-01 00:00:00.000', B: 'q80=' };
  const AFTER = {
    kpi: { label: 'Signups', value: 120, comparisonValue: 100 },
    // parseFloat of the exact text.
    'kpi-sum': { label: 'Ratio', value: 176366.84142857144, metric: { aggregation: 'sum', column: 'RATIO' } },
    chart: {
      ...CHART.config,
      data: [{ DAY: '2024-01-01', N: 120, N_2: 100 }, { DAY: '2024-01-02', N: 130, N_2: 110 }],
      aggregate: { label: 'Total', query: 'SELECT SUM(ratio) AS total FROM totals', values: { TOTAL: '176366.841428571429' } },
    },
    granular: { ...GRANULAR.config, granularity: { active: 'day', options: [{ ...GRANULAR.config.granularity.options[0], data: [{ DAY: '2024-01-01', N: 120, N_2: 100 }, { DAY: '2024-01-02', N: 130, N_2: 110 }] }] } },
    table: { columns: ['ID', 'ID_2', 'RATIO', 'F', 'AT', 'B'], rows: [ACCOUNT_AFTER] },
    // The stored columns are kept while the result has them: ID twice, now a.id's value; ID_2 isn't shown.
    'table-stored': { columns: ['ID', 'ID'], rows: [ACCOUNT_AFTER] },
  };

  it('gives each widget the rows by position, exact NUMBERs and the date text', async () => {
    state.selects = [WIDGETS];
    const { results } = await refresh();

    expect(asStored(results)).toEqual(WIDGETS.map((w) => ({ widget_id: w.id, config: AFTER[w.id as keyof typeof AFTER] })));
    // What each widget row stores is what the refresh answered (in the order the widgets finish).
    expect(state.sets).toHaveLength(WIDGETS.length);
    expect(asStored(state.sets.map((s) => s.config))).toEqual(expect.arrayContaining(WIDGETS.map((w) => AFTER[w.id as keyof typeof AFTER])));
  });

  it('runs each statement capped at SAVED_SQL_MAX_ROWS, under the refresh deadline, and logs it without a per-query limit check', async () => {
    state.selects = [[KPI]];
    await refresh();

    const [afterCall] = sdk.execute.mock.calls.map(([o]) => o);
    // One row past the cap appended, and streamed no further.
    expect(afterCall.sqlText).toBe(`SELECT this.n, last.n FROM periods\nLIMIT ${SAVED_SQL_MAX_ROWS + 1}`);
    expect(sdk.streamed).toEqual([{ start: 0, end: SAVED_SQL_MAX_ROWS }]);
    // The refresh's 5 minutes, and Snowflake's own limit past them.
    expect(afterCall.parameters).toEqual({ STATEMENT_TIMEOUT_IN_SECONDS: 310 });
    expect(state.logged).toEqual([
      expect.objectContaining({ purpose: 'dashboard-refresh', dashboardId: 'd1', connectionId: 'finance', sqlText: 'SELECT this.n, last.n FROM periods', rowCount: 1, errorCode: null }),
    ]);
    // Admitted once for the whole refresh (skipLimitCheck), not per query.
    expect(limits.checkWarehouseLimits).toHaveBeenCalledWith(ORG);
    expect(limits.admitWarehouseQuery).not.toHaveBeenCalled();
  });

  it("sends a SHOW widget as written, as before: Snowflake rejects the cap's LIMIT on SHOW, and the stream still stops at it", async () => {
    state.selects = [[SHOWN]];
    const { results } = await refresh();

    expect(sdk.execute.mock.calls.map(([o]) => o.sqlText)).toEqual(['SHOW TABLES IN SCHEMA marts']);
    expect(sdk.streamed).toEqual([{ start: 0, end: SAVED_SQL_MAX_ROWS }]);
    expect(asStored(results)).toEqual([{ widget_id: 'tables', config: { columns: ['name'], rows: [{ name: 'FCT_ORDERS' }] } }]);
  });

  it('fails a widget past SAVED_SQL_MAX_ROWS and keeps its stored rows; before, it stored every row', async () => {
    const BIG = widget('big', 'table', { query: 'SELECT n FROM events', config: { columns: [], rows: [] } });
    state.selects = [[BIG]];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { results } = await refresh();
      expect(results).toEqual([{ widget_id: 'big', error: 'The query returned more than 100,000 rows. Aggregate or filter it.' }]);
    } finally {
      errorSpy.mockRestore();
    }
    expect(state.sets).toEqual([]);
    // History counts the rows fetched: one past the cap.
    expect(state.logged).toEqual([expect.objectContaining({ rowCount: SAVED_SQL_MAX_ROWS + 1, errorCode: null })]);
  });
});

// ── Validation (and certification's pre-audit) ──────────────

describe('validate_dashboard_widgets on Snowflake: on the adapter', () => {
  const LOG = { orgId: ORG, userId: 'u-1', purpose: 'certification', connectionId: null } as const;
  const validate = async (widgets: unknown[]) => {
    state.selects = [[{ id: 'd1', orgId: ORG, filterDefinitions: [], filterValues: {} }], widgets];
    const client = pooledSnowflakeClient(sdk.connection);
    return (await executeValidateDashboardWidgets({ dashboard_id: 'd1' }, client, ORG, LOG)).results;
  };

  it('reports the status and row_count of each widget, the rows its shown statement returns', async () => {
    const rows = { kpi: 1, 'kpi-sum': 1, chart: 2, granular: 2, table: 1, 'table-stored': 1 };

    const results = await validate(WIDGETS);

    expect(results.map((r) => [r.widget_id, r.status, r.row_count])).toEqual(WIDGETS.map((w) => [w.id, 'ok', rows[w.id as keyof typeof rows]]));
  });

  it("runs under the run's deadline and is admitted per query", async () => {
    await validate([KPI]);

    const [afterCall] = sdk.execute.mock.calls.map(([o]) => o);
    expect(afterCall.parameters).toEqual({ STATEMENT_TIMEOUT_IN_SECONDS: 610 });
    expect(afterCall.sqlText).toBe(`SELECT this.n, last.n FROM periods\nLIMIT ${SAVED_SQL_MAX_ROWS + 1}`);
    expect(limits.admitWarehouseQuery).toHaveBeenCalledWith(ORG);
    expect(state.logged).toEqual([expect.objectContaining({ purpose: 'certification', sqlText: 'SELECT this.n, last.n FROM periods', rowCount: 1, errorCode: null })]);
  });

  it('checks a SHOW widget as written, as before', async () => {
    const [result] = await validate([SHOWN]);

    expect(result).toMatchObject({ widget_id: 'tables', status: 'ok', row_count: 1 });
    expect(sdk.execute.mock.calls.map(([o]) => o.sqlText)).toEqual(['SHOW TABLES IN SCHEMA marts']);
  });

  it('reports a widget past SAVED_SQL_MAX_ROWS as an error, as its refresh now fails; before, it was ok', async () => {
    const BIG = widget('big', 'table', { query: 'SELECT n FROM events', config: { columns: [], rows: [] } });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const [result] = await validate([BIG]);
      expect(result).toMatchObject({ widget_id: 'big', status: 'error', error: 'query: The query returned more than 100,000 rows. Aggregate or filter it.' });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
