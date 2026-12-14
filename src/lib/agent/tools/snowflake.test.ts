import { Readable } from 'node:stream';
import SdkColumn from 'snowflake-sdk/dist/lib/connection/result/column.js';
import { toNativeType } from 'snowflake-sdk/dist/lib/connection/result/data_types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type snowflake from 'snowflake-sdk';
import type { CatalogScope } from '@/lib/org-config/catalog';
import { MAX_RUNTIME_MS } from '@/lib/agent/run-limits';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { REFUSED_SQL_PLACEHOLDER, type QueryLogContext } from '@/lib/warehouse/query-log';
import { pooledSnowflakeClient, type SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';

// query_snowflake (and the artifact re-runs and eval reference SQL that share
// executeQuerySnowflake) on the adapter's runQuery, against a
// stand-in for snowflake-sdk's Connection whose values come from the pinned
// SDK's own Column: the wire text Snowflake sends, converted as the SDK does
// for name-keyed rows (executeQuery, under listTables and describeTable) or
// arrays with fetchAsString (runQuery). No Snowflake account is used; the query history write and the
// warehouse limit check are mocked.

const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: { insert: () => ({ values: (row: Record<string, unknown>) => (inserted.push(row), Promise.resolve()) }) },
}));
const limits = vi.hoisted(() => ({ admitWarehouseQuery: vi.fn(async (_orgId: string) => {}), noteWarehouseQueryDuration: vi.fn() }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => limits);

const {
  clampQueryLimit,
  describeTableForModel,
  describeTableSchema,
  executeDescribeTable,
  executeListTables,
  executeQuerySnowflake,
  listTablesForModel,
  listTablesSchema,
  querySnowflakeSchema,
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_LIMIT,
} = await import('./snowflake');
const { QUERY_DEADLINES_MS, queryDeadline } = await import('@/lib/warehouse/deadlines');
const { executeCheckDataAvailability, runShowOn, SHOW_MAX_ROWS } = await import('./scoping');

const DEADLINE = queryDeadline('agent-run');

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

interface ExecuteOptions {
  sqlText: string;
  streamResult?: boolean;
  rowMode?: string;
  fetchAsString?: string[];
  complete: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void;
}

type SdkValues = { _getRowValue(row: object): unknown; _getRowValueAsString(row: object): unknown; getName(): string; getType(): string };

/**
 * A connection answering every statement with `answer(sql)`'s columns and wire rows, or its `error`; `hang` never calls back.
 * SHOW PARAMETERS for the session's STATEMENT_TIMEOUT_IN_SECONDS answers Snowflake's default, and isn't in `execute`.
 */
function sdkConnection(answer: (sql: string) => { columns: WireColumn[]; rows: (string | null)[][]; hang?: boolean; error?: Error }) {
  const cancel = vi.fn((callback?: () => void) => callback?.());
  const streamed: { start: number; end: number }[] = [];
  const execute = vi.fn((options: ExecuteOptions) => {
    const wire = answer(options.sqlText);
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
      cancel,
      getNumRows: () => wire.rows.length,
      getColumns: () => columns,
      streamRows: ({ start = 0, end = wire.rows.length - 1 }: { start?: number; end?: number }) => {
        streamed.push({ start, end });
        return Readable.from(wire.rows.slice(start, end + 1).map(toRow), { objectMode: true });
      },
    };
    if (wire.error) queueMicrotask(() => options.complete(wire.error!, stmt));
    else if (!wire.hang) queueMicrotask(() => options.complete(null, stmt, options.streamResult ? undefined : wire.rows.map(toRow)));
    return stmt;
  });
  const destroy = vi.fn((callback: (err?: Error) => void) => callback());
  const connection = {
    execute(this: unknown, options: ExecuteOptions) {
      if (!options.sqlText.startsWith('SHOW PARAMETERS')) return execute.call(this, options);
      queueMicrotask(() => options.complete(null, {}, [{ value: '172800' }]));
      return { cancel: () => {} };
    },
    destroy,
  };
  return { connection: connection as unknown as snowflake.Connection, execute, cancel, destroy, streamed };
}

const dayRows = (n: number) => Array.from({ length: n }, (_, i) => [`d${i}`, String(i)]);
const DAY_COLUMNS: WireColumn[] = [
  { name: 'DAY', type: 'text' },
  { name: 'N', type: 'fixed' },
];

function daysClient(n: number) {
  const fake = sdkConnection(() => ({ columns: DAY_COLUMNS, rows: dayRows(n) }));
  return { client: pooledSnowflakeClient(fake.connection), ...fake };
}

const LOG: QueryLogContext = { orgId: 'org-a', userId: 'user-1', purpose: 'agent-run', runId: 'run-1', connectionId: null };

/** As run_events, artifacts and codemode scripts get them: JSON. */
const asStored = (value: unknown) => JSON.parse(JSON.stringify(value));

beforeEach(() => {
  inserted.length = 0;
  limits.admitWarehouseQuery.mockClear();
  limits.noteWarehouseQueryDuration.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('clampQueryLimit', () => {
  it('uses the default when no limit is given', () => {
    expect(clampQueryLimit(undefined)).toBe(QUERY_DEFAULT_LIMIT);
  });

  it('uses the default for a limit of 0', () => {
    expect(clampQueryLimit(0)).toBe(QUERY_DEFAULT_LIMIT);
  });

  it('raises a negative limit to 1', () => {
    expect(clampQueryLimit(-1)).toBe(1);
  });

  it('rounds a fractional limit down', () => {
    expect(clampQueryLimit(1.7)).toBe(1);
  });

  it('caps a limit at the maximum', () => {
    expect(clampQueryLimit(QUERY_MAX_LIMIT + 1)).toBe(QUERY_MAX_LIMIT);
  });

  it('keeps a limit within range', () => {
    expect(clampQueryLimit(42)).toBe(42);
  });
});

describe('executeQuerySnowflake: the rows on the adapter', () => {
  const COLUMNS: WireColumn[] = [
    { name: 'ID', type: 'fixed' },
    { name: 'ID', type: 'fixed' },
    { name: 'AMOUNT', type: 'fixed', scale: 2 },
    { name: 'RATIO', type: 'real' },
    { name: 'DAY', type: 'date' },
    { name: 'AT', type: 'timestamp_ntz', scale: 9 },
    { name: 'NAME', type: 'text' },
    { name: 'OK', type: 'boolean' },
    { name: 'V', type: 'variant' },
    { name: 'B', type: 'binary' },
  ];
  // As Snowflake sends them: a.id above 2^53, b.id, NUMBER(38,2), a NaN FLOAT, DATE as days since the epoch.
  const WIRE = [['9007199254740993', '7', '12.30', 'NaN', '19723', '1704067200.000000000', 'x', '1', '{"a":1}', 'ABCD']];
  const SQL = 'SELECT a.id, b.id, amount, ratio, day, at, name, ok, v, b FROM a JOIN b USING (k)';

  // The SDK's name-keyed row overwrote a.id with b.id and rounded NUMBERs to doubles, so NaN stored as null.
  // Positional rows under unique names, NUMBER exact, FLOAT's NaN as text, bytes as base64,
  // dates and timestamps as the session-formatted text.
  const AFTER = {
    columns: ['ID', 'ID_2', 'AMOUNT', 'RATIO', 'DAY', 'AT', 'NAME', 'OK', 'V', 'B'],
    rows: [{ ID: '9007199254740993', ID_2: 7, AMOUNT: 12.3, RATIO: 'NaN', DAY: '2024-01-01', AT: '2024-01-01 00:00:00.000', NAME: 'x', OK: true, V: { a: 1 }, B: 'q80=' }],
  };

  it('keeps both same-named columns, exact NUMBERs and the date text', async () => {
    const fake = sdkConnection(() => ({ columns: COLUMNS, rows: WIRE }));
    const client = pooledSnowflakeClient(fake.connection);

    const { raw, model } = await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: SQL }), undefined, DEADLINE);
    expect(asStored(raw)).toEqual({ ...AFTER, row_count: 1, execution_time_ms: expect.any(Number) });
    expect(asStored(model)).toEqual({ columns: AFTER.columns, rows: [Object.values(AFTER.rows[0])], row_count: 1 });
  });

  it("keeps a query's own LIMIT NULL and caps the fetch", async () => {
    const { client, execute, streamed } = daysClient(600);
    const sql = 'SELECT day, n FROM t LIMIT NULL';
    const { model } = await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql }), undefined, DEADLINE);
    expect(execute.mock.calls[0][0].sqlText).toBe(sql);
    expect(streamed.at(-1)).toEqual({ start: 0, end: QUERY_DEFAULT_LIMIT });
    expect(model).toMatchObject({ row_count: QUERY_DEFAULT_LIMIT, truncated: true });
  });

  it('keeps a small decimal a number; only a decimal no double holds becomes its exact text', async () => {
    const columns: WireColumn[] = [
      { name: 'SMALL', type: 'fixed', scale: 10 },
      { name: 'RATIO', type: 'fixed', scale: 12 },
    ];
    const fake = sdkConnection(() => ({ columns, rows: [['0.0000001000', '176366.841428571429']] }));
    const client = pooledSnowflakeClient(fake.connection);
    const sql = 'SELECT small, ratio FROM t';

    const { raw } = await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql }), undefined, DEADLINE);
    expect(asStored(raw.rows)).toEqual([{ SMALL: 1e-7, RATIO: '176366.841428571429' }]);
  });

  it('returns the columnar view to the model and the row objects to run events', async () => {
    const { client } = daysClient(3);
    const { raw, model } = await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT day, n FROM t' }), undefined, DEADLINE);
    expect(model).toEqual({ columns: ['DAY', 'N'], rows: [['d0', 0], ['d1', 1], ['d2', 2]], row_count: 3 });
    expect(raw).toEqual({
      columns: ['DAY', 'N'],
      rows: [{ DAY: 'd0', N: 0 }, { DAY: 'd1', N: 1 }, { DAY: 'd2', N: 2 }],
      row_count: 3,
      execution_time_ms: expect.any(Number),
    });
  });
});

// The security and cost controls the app's runQuery applied, on the adapter path.
describe('executeQuerySnowflake: controls on the adapter path', () => {
  it('refuses SQL that is not read-only before it reaches Snowflake, and logs the refusal without its text', async () => {
    const { client, execute } = daysClient(1);
    await expect(executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'DELETE FROM t' }), LOG, DEADLINE)).rejects.toBeInstanceOf(QueryRefusedError);
    await expect(executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT 1; DROP TABLE t' }), undefined, DEADLINE)).rejects.toBeInstanceOf(QueryRefusedError);
    expect(execute).not.toHaveBeenCalled();
    expect(inserted).toEqual([expect.objectContaining({ orgId: 'org-a', errorCode: 'refused', sqlText: REFUSED_SQL_PLACEHOLDER, rowCount: null })]);
  });

  it('appends LIMIT limit + 1, stops the fetch there, cuts to the limit and marks the result truncated', async () => {
    const { client, execute, streamed } = daysClient(50);
    const { raw, model } = await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT day, n FROM t', limit: 10 }), undefined, DEADLINE);
    expect(execute.mock.calls[0][0].sqlText).toBe('SELECT day, n FROM t\nLIMIT 11');
    expect(streamed).toEqual([{ start: 0, end: 10 }]);
    expect(model.rows).toHaveLength(10);
    expect(model).toMatchObject({ row_count: 10, truncated: true });
    expect(raw).toMatchObject({ row_count: 10, truncated: true });
  });

  it("keeps a query's own larger LIMIT and clamps it at the fetch", async () => {
    const { client, execute, streamed } = daysClient(5000);
    const sql = 'SELECT * FROM big LIMIT 5000';
    const { model } = await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql }), undefined, DEADLINE);
    expect(execute.mock.calls[0][0].sqlText).toBe(sql);
    expect(streamed).toEqual([{ start: 0, end: QUERY_DEFAULT_LIMIT }]);
    expect(model.rows).toHaveLength(QUERY_DEFAULT_LIMIT);
    expect(model.truncated).toBe(true);
  });

  it('caps an explicit limit at the maximum', async () => {
    const { client, execute, streamed } = daysClient(2);
    await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT 1', limit: 50_000 }), undefined, DEADLINE);
    expect(execute.mock.calls[0][0].sqlText).toBe(`SELECT 1\nLIMIT ${QUERY_MAX_LIMIT + 1}`);
    expect(streamed).toEqual([{ start: 0, end: QUERY_MAX_LIMIT }]);
  });

  it("checks the org's warehouse limits first and writes query history as the app's runQuery did", async () => {
    const { client, execute } = daysClient(11);
    await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT day, n FROM t', limit: 10 }), LOG, DEADLINE);
    expect(limits.admitWarehouseQuery).toHaveBeenCalledWith('org-a');
    expect(limits.admitWarehouseQuery.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]);
    expect(limits.noteWarehouseQueryDuration).toHaveBeenCalledWith('org-a', expect.any(Number));
    // The rows fetched, one past the limit, as history counted a truncated query before.
    expect(inserted).toEqual([
      expect.objectContaining({ orgId: 'org-a', userId: 'user-1', purpose: 'agent-run', runId: 'run-1', sqlText: 'SELECT day, n FROM t', rowCount: 11, errorCode: null }),
    ]);
  });

  it('runs nothing when the org is over a warehouse limit', async () => {
    const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
    limits.admitWarehouseQuery.mockRejectedValueOnce(new WarehouseLimitError('warehouseQueriesPerHour', 'over the limit'));
    const { client, execute } = daysClient(1);
    await expect(executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT 1' }), LOG, DEADLINE)).rejects.toThrow('over the limit');
    expect(execute).not.toHaveBeenCalled();
    expect(inserted).toEqual([expect.objectContaining({ errorCode: 'refused-by-limit' })]);
  });

  it('cancels the statement on Snowflake at the deadline, well inside the run limit, and logs it as a timeout', async () => {
    expect(QUERY_DEADLINES_MS['agent-run']).toBeLessThan(MAX_RUNTIME_MS);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = sdkConnection(() => ({ columns: DAY_COLUMNS, rows: [], hang: true }));
    const client = pooledSnowflakeClient(fake.connection);
    const runQuery = vi.spyOn(client, 'runQuery');
    const running = executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT 1' }), LOG, DEADLINE).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['agent-run'] - 1);
    expect(fake.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await running).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(runQuery).toHaveBeenCalledWith('SELECT 1', { maxRows: QUERY_DEFAULT_LIMIT, timeoutMs: QUERY_DEADLINES_MS['agent-run'] });
    expect(inserted).toEqual([expect.objectContaining({ errorCode: 'timeout', rowCount: null })]);
    // Nothing left behind: no timer, and the pooled connection stays open for the next query.
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.destroy).not.toHaveBeenCalled();
  });

  it("cancels the statement on Snowflake when the run's signal aborts (Stop, the run's time limit)", async () => {
    const fake = sdkConnection(() => ({ columns: DAY_COLUMNS, rows: [], hang: true }));
    const client = pooledSnowflakeClient(fake.connection);
    const stop = new AbortController();
    const running = executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT 1' }), LOG, queryDeadline('agent-run', stop.signal));
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
    stop.abort();
    await expect(running).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.destroy).not.toHaveBeenCalled();
  });

  it('runs on the connection the caller resolved (its login, role and pool slot) and leaves it open', async () => {
    const { client, execute, destroy, connection } = daysClient(1);
    await executeQuerySnowflake(client, querySnowflakeSchema.parse({ sql: 'SELECT 1' }), undefined, DEADLINE);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.contexts[0]).toBe(connection);
    expect(destroy).not.toHaveBeenCalled();
  });
});

/** `actual` is `expected`, in memory and byte for byte as JSON, as the model and run events get it. */
function pinned(actual: unknown, expected: unknown) {
  expect(actual).toEqual(expected);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

// list_tables and describe_table on the adapter's listTables and describeTable. The stand-in answers SHOW,
// DESCRIBE and COUNT(*) through the SDK's Column (name-keyed rows, as executeQuery gets them). The results are pinned
// as the tools returned them through the app's own queries before (object kinds, semantic roles, row counts, the
// schema and table names as the agent wrote them), with the errors and the statements sent.
describe('list_tables and describe_table: the results on the adapter', () => {
  const METADATA_DEADLINE = queryDeadline('metadata');
  const text = (name: string): WireColumn => ({ name, type: 'text' });

  const OBJECT_COLUMNS = [text('database_name'), text('schema_name'), text('name'), text('kind'), { name: 'rows', type: 'fixed' }, text('comment')];
  const OBJECTS: (string | null)[][] = [
    ['PROD', 'MARTS', 'FCT_ORDERS', 'TABLE', '42', 'Orders. One row per order.\nGrain: order. Use for: revenue by day.'],
    ['PROD', 'MARTS', 'DIM_USERS_V', 'VIEW', '0', null],
    ['PROD', 'MARTS', 'MV_DAILY', 'MATERIALIZED VIEW', '0', 'Daily rollup of orders.'],
    ['PROD', 'MARTS', 'DT_EVENTS', 'DYNAMIC TABLE', '7', ''],
    ['PROD', 'MARTS', 'REVENUE_SV', 'VIEW', '0', 'Revenue cube.'],
    ['PROD', 'MARTS', 'EXT_LOGS', 'EXTERNAL TABLE', null, null],
    // A table Snowflake gives no row count.
    ['PROD', 'MARTS', 'HYBRID_T', 'TABLE', null, null],
    ['PROD', 'INFORMATION_SCHEMA', 'TABLES', 'VIEW', '0', null],
  ];
  const SEMANTIC_VIEWS: (string | null)[][] = [['PROD', 'MARTS', 'REVENUE_SV', 'Revenue cube, the semantic view.']];
  const DESCRIBED: (string | null)[][] = [
    ['ORDER_ID', 'NUMBER(38,0)', 'N', null, 'The order'],
    ['NOTE', 'VARCHAR(16777216)', 'Y', "'none'", null],
  ];
  const SEMANTIC_ROWS: (string | null)[][] = [
    ['TABLE', 'ORDERS', null, 'BASE_TABLE_NAME', 'FCT_ORDERS'],
    ['DIMENSION', 'ORDER_DATE', 'ORDERS', 'DATA_TYPE', 'DATE'],
    ['DIMENSION', 'ORDER_DATE', 'ORDERS', 'COMMENT', 'The day ordered'],
    ['METRIC', 'REVENUE', 'ORDERS', 'DATA_TYPE', 'NUMBER(38,2)'],
    ['DERIVED_METRIC', 'MARGIN', null, 'DATA_TYPE', 'FLOAT'],
    ['FACT', 'AMOUNT', 'ORDERS', 'DATA_TYPE', 'NUMBER(38,2)'],
  ];

  function answer({ semanticFails = false, countFails = false } = {}) {
    const like = (sql: string) => /LIKE '([^']*)'/.exec(sql)?.[1];
    const named = (rows: (string | null)[][], sql: string) => (like(sql) === undefined ? rows : rows.filter((r) => r[2] === like(sql)));
    return (sql: string) => {
      if (sql.startsWith('SHOW OBJECTS')) return { columns: OBJECT_COLUMNS, rows: named(OBJECTS, sql) };
      if (sql.startsWith('SHOW SEMANTIC VIEWS')) {
        if (semanticFails) return { columns: [], rows: [], error: new Error('SHOW SEMANTIC VIEWS is not enabled') };
        return { columns: [text('database_name'), text('schema_name'), text('name'), text('comment')], rows: named(SEMANTIC_VIEWS, sql) };
      }
      if (sql.startsWith('DESCRIBE SEMANTIC VIEW')) return { columns: ['object_kind', 'object_name', 'parent_entity', 'property', 'property_value'].map(text), rows: SEMANTIC_ROWS };
      if (sql.startsWith('DESCRIBE')) return { columns: ['name', 'type', 'null?', 'default', 'comment'].map(text), rows: DESCRIBED };
      if (sql.startsWith('SELECT COUNT(*)')) {
        return countFails ? { columns: [], rows: [], error: new Error('Warehouse suspended') } : { columns: [{ name: 'COUNT', type: 'fixed' }], rows: [['1234']] };
      }
      throw new Error(`unexpected statement: ${sql}`);
    };
  }

  const settled = (promise: Promise<unknown>) => promise.then((value) => ({ value }), (error: Error) => ({ error: [error.constructor.name, error.message] }));

  /** Runs `call` on a stand-in: its result (or error) and the statements it sent. */
  async function run<A>(options: Parameters<typeof answer>[0], args: A, call: (c: SnowflakeClient, a: A) => Promise<unknown>) {
    const fake = sdkConnection(answer(options));
    const result = await settled(call(pooledSnowflakeClient(fake.connection), args));
    return { result, sent: fake.execute.mock.calls.map(([o]) => o.sqlText) };
  }

  const list = (c: SnowflakeClient, a: ReturnType<typeof listTablesSchema.parse>) => executeListTables(c, a, METADATA_DEADLINE);
  const describeOn = (c: SnowflakeClient, a: ReturnType<typeof describeTableSchema.parse>) => executeDescribeTable(c, a, METADATA_DEADLINE);

  const table = (table_name: string, object_type: string, more: object = {}) => ({ table_name, table_schema: 'MARTS', table_catalog: 'PROD', object_type, ...more });
  // Every object of the database but INFORMATION_SCHEMA's, as SHOW OBJECTS orders them.
  const LISTED = [
    table('FCT_ORDERS', 'TABLE', { row_count: 42, description: 'Orders. Use for: revenue by day.' }),
    table('DIM_USERS_V', 'VIEW'),
    table('MV_DAILY', 'MATERIALIZED VIEW', { description: 'Daily rollup of orders.' }),
    table('DT_EVENTS', 'DYNAMIC TABLE'),
    table('REVENUE_SV', 'SEMANTIC_VIEW', { description: 'Revenue cube.' }),
    table('EXT_LOGS', 'EXTERNAL TABLE'),
    table('HYBRID_T', 'TABLE', { row_count: null }),
  ];
  const listed = (names?: string[]) => {
    const tables = names ? LISTED.filter((t) => names.includes(t.table_name)) : LISTED;
    return { value: { tables, count: tables.length } };
  };

  it("lists every kind as SHOW OBJECTS names it, MATERIALIZED VIEW and DYNAMIC TABLE included, with semantic views marked and row counts only on tables", async () => {
    const { result, sent } = await run({}, listTablesSchema.parse({}), list);
    expect(sent).toEqual(['SHOW OBJECTS IN DATABASE', 'SHOW SEMANTIC VIEWS IN DATABASE']);
    pinned(result, listed());
  });

  it.each([
    ['a schema as written, unquoted', { schema: 'marts' }, 'IN SCHEMA marts', undefined],
    ['a DB.SCHEMA schema', { schema: 'PROD.MARTS', pattern: '%order%' }, 'IN SCHEMA PROD.MARTS', ['FCT_ORDERS', 'MV_DAILY']],
    ['a quoted schema', { schema: '"Mixed Case"' }, 'IN SCHEMA "Mixed Case"', undefined],
    ['an empty schema (the database)', { schema: '', pattern: '' }, 'IN DATABASE', undefined],
    ['a pattern only, matched on descriptions too', { pattern: '%rollup%' }, 'IN DATABASE', ['MV_DAILY']],
  ])('lists %s as before', async (_label, input, scope, names) => {
    const { result, sent } = await run({}, listTablesSchema.parse(input), list);
    expect(sent).toEqual([`SHOW OBJECTS ${scope}`, `SHOW SEMANTIC VIEWS ${scope}`]);
    pinned(result, listed(names));
  });

  it('lists semantic views as VIEW when SHOW SEMANTIC VIEWS fails, as before', async () => {
    const { result } = await run({ semanticFails: true }, listTablesSchema.parse({}), list);
    pinned(result, { value: { tables: LISTED.map((t) => (t.table_name === 'REVENUE_SV' ? { ...t, object_type: 'VIEW' } : t)), count: LISTED.length } });
  });

  it('refuses a schema that is not a Snowflake name, before anything is sent', async () => {
    const { result, sent } = await run({}, listTablesSchema.parse({ schema: 'MARTS; DROP TABLE x' }), list);
    pinned(result, { error: ['ObjectNameError', 'Invalid schema: expected a Snowflake name like MARTS or ANALYTICS.MARTS, with "quotes" around any part that isn\'t letters, digits, _ or $'] });
    expect(sent).toEqual([]);
  });

  it('gives the model the listing, the database named once', async () => {
    const fake = sdkConnection(answer());
    const listing = await executeListTables(pooledSnowflakeClient(fake.connection), listTablesSchema.parse({}), METADATA_DEADLINE);
    // JSON leaves out the undefined catalog, and keeps the order of the rest.
    const tables = LISTED.map((t) => ({ ...t, table_catalog: undefined }));
    expect(JSON.stringify(listTablesForModel(listing))).toBe(JSON.stringify({ database: 'PROD', tables, count: LISTED.length }));
  });

  it("says when Snowflake's SHOW cut the database's listing, and the model reads it too; a schema is read in full", async () => {
    const objects = (count: number) => Array.from({ length: count }, (_, i): (string | null)[] => ['PROD', 'MARTS', `T${String(i).padStart(5, '0')}`, 'TABLE', '1', null]);
    const reply = (all: (string | null)[][]) => (sql: string) => {
      if (!sql.startsWith('SHOW OBJECTS')) return { columns: [text('database_name'), text('schema_name'), text('name'), text('comment')], rows: [] };
      const from = /FROM '([^']*)'$/.exec(sql)?.[1];
      return { columns: OBJECT_COLUMNS, rows: all.filter((r) => from === undefined || String(r[2]) > from).slice(0, 10_000) };
    };
    const cutAt = await executeListTables(pooledSnowflakeClient(sdkConnection(reply(objects(12_000))).connection), listTablesSchema.parse({}), METADATA_DEADLINE);
    const reason = 'SHOW OBJECTS IN DATABASE returned 10,000 objects, the most Snowflake returns for a SHOW: objects past them are not listed, so one missing here may still exist. Pass schema to list one schema in full.';
    expect(cutAt).toMatchObject({ count: 10_000, truncated: true, truncated_reason: reason });
    expect(listTablesForModel(cutAt)).toMatchObject({ database: 'PROD', count: 10_000, truncated: true, truncated_reason: reason });

    const schema = await executeListTables(pooledSnowflakeClient(sdkConnection(reply(objects(12_000))).connection), listTablesSchema.parse({ schema: 'marts', pattern: 'T1100%' }), METADATA_DEADLINE);
    expect(schema.tables.map((t) => t.table_name)).toEqual(Array.from({ length: 10 }, (_, i) => `T1100${i}`));
    expect(schema).not.toHaveProperty('truncated');
  });

  const ORDERS_COMMENT = 'Orders. One row per order.\nGrain: order. Use for: revenue by day.';
  const DESCRIBED_COLUMNS = [
    { column_name: 'ORDER_ID', data_type: 'NUMBER(38,0)', is_nullable: false, column_default: null, comment: 'The order' },
    { column_name: 'NOTE', data_type: 'VARCHAR(16777216)', is_nullable: true, column_default: "'none'", comment: null },
  ];
  const SEMANTIC_USAGE =
    'Semantic view: plain SELECT/COUNT(*) against it fails. Query it as SELECT * FROM SEMANTIC_VIEW(PROD.MARTS.REVENUE_SV DIMENSIONS <semantic_role=dimension names> METRICS <semantic_role=metric names> [WHERE ...]); facts go in a FACTS clause and cannot be combined with METRICS.';

  it.each([
    [
      'a bare lower-case name, with its row count',
      { table: 'fct_orders', include_stats: true },
      {},
      { value: { table: 'fct_orders', object_type: 'TABLE', description: ORDERS_COMMENT, columns: DESCRIBED_COLUMNS, row_count: 1234 } },
      ["SHOW OBJECTS LIKE 'FCT_ORDERS' IN SCHEMA", 'DESCRIBE TABLE fct_orders', 'SELECT COUNT(*) as count FROM fct_orders'],
    ],
    [
      'a schema.name view',
      { table: 'marts.dim_users_v' },
      {},
      { value: { table: 'marts.dim_users_v', object_type: 'VIEW', description: null, columns: DESCRIBED_COLUMNS } },
      [`SHOW OBJECTS LIKE 'DIM_USERS_V' IN SCHEMA "MARTS"`, `SHOW SEMANTIC VIEWS LIKE 'DIM_USERS_V' IN SCHEMA "MARTS"`, 'DESCRIBE VIEW marts.dim_users_v'],
    ],
    [
      'a table whose count fails, without a row count',
      { table: 'FCT_ORDERS', include_stats: true },
      { countFails: true },
      { value: { table: 'FCT_ORDERS', object_type: 'TABLE', description: ORDERS_COMMENT, columns: DESCRIBED_COLUMNS } },
      ["SHOW OBJECTS LIKE 'FCT_ORDERS' IN SCHEMA", 'DESCRIBE TABLE FCT_ORDERS', 'SELECT COUNT(*) as count FROM FCT_ORDERS'],
    ],
    [
      'a name not found',
      { table: 'MARTS.NOPE' },
      {},
      { error: ['ObjectNameError', `Object 'MARTS.NOPE' not found in "MARTS". Qualify it as <schema>.<name>, or use list_tables to find it.`] },
      [`SHOW OBJECTS LIKE 'NOPE' IN SCHEMA "MARTS"`],
    ],
    [
      'a name that is not a Snowflake name',
      { table: 'x; DROP TABLE y' },
      {},
      { error: ['ObjectNameError', 'Invalid table name: expected a Snowflake name like DIM_USERS or ANALYTICS.MARTS.DIM_USERS, with "quotes" around any part that isn\'t letters, digits, _ or $'] },
      [],
    ],
  ])('describes %s as before', async (_label, input, options, expected, statements) => {
    const { result, sent } = await run(options, describeTableSchema.parse(input), describeOn);
    pinned(result, expected);
    expect(sent).toEqual(statements);
  });

  it("describes a semantic view by DB.SCHEMA.NAME with each column's semantic_role and logical_table, and counts nothing", async () => {
    const { result, sent } = await run({}, describeTableSchema.parse({ table: 'PROD.MARTS.REVENUE_SV', include_stats: true }), describeOn);
    expect(sent).toEqual([`SHOW OBJECTS LIKE 'REVENUE_SV' IN SCHEMA "PROD"."MARTS"`, `SHOW SEMANTIC VIEWS LIKE 'REVENUE_SV' IN SCHEMA "PROD"."MARTS"`, 'DESCRIBE SEMANTIC VIEW PROD.MARTS.REVENUE_SV']);
    pinned(result, {
      value: {
        table: 'PROD.MARTS.REVENUE_SV',
        object_type: 'SEMANTIC_VIEW',
        description: 'Revenue cube, the semantic view.',
        columns: [
          { column_name: 'ORDER_DATE', data_type: 'DATE', is_nullable: true, column_default: null, comment: 'The day ordered', semantic_role: 'dimension', logical_table: 'ORDERS' },
          { column_name: 'REVENUE', data_type: 'NUMBER(38,2)', is_nullable: true, column_default: null, comment: null, semantic_role: 'metric', logical_table: 'ORDERS' },
          { column_name: 'MARGIN', data_type: 'FLOAT', is_nullable: true, column_default: null, comment: null, semantic_role: 'metric' },
          { column_name: 'AMOUNT', data_type: 'NUMBER(38,2)', is_nullable: true, column_default: null, comment: null, semantic_role: 'fact', logical_table: 'ORDERS' },
        ],
        usage: SEMANTIC_USAGE,
      },
    });
  });

  it('gives the model the description: semantic roles kept, empty fields dropped', async () => {
    const forModel = async (input: object) => {
      const fake = sdkConnection(answer());
      return JSON.stringify(describeTableForModel(await executeDescribeTable(pooledSnowflakeClient(fake.connection), describeTableSchema.parse(input), METADATA_DEADLINE)));
    };
    expect(await forModel({ table: 'PROD.MARTS.REVENUE_SV' })).toBe(
      JSON.stringify({
        table: 'PROD.MARTS.REVENUE_SV',
        object_type: 'SEMANTIC_VIEW',
        description: 'Revenue cube, the semantic view.',
        columns: [
          { column_name: 'ORDER_DATE', data_type: 'DATE', comment: 'The day ordered', semantic_role: 'dimension', logical_table: 'ORDERS' },
          { column_name: 'REVENUE', data_type: 'NUMBER(38,2)', semantic_role: 'metric', logical_table: 'ORDERS' },
          { column_name: 'MARGIN', data_type: 'FLOAT', semantic_role: 'metric' },
          { column_name: 'AMOUNT', data_type: 'NUMBER(38,2)', semantic_role: 'fact', logical_table: 'ORDERS' },
        ],
        usage: SEMANTIC_USAGE,
      }),
    );
    expect(await forModel({ table: 'fct_orders', include_stats: true })).toBe(
      JSON.stringify({
        table: 'fct_orders',
        object_type: 'TABLE',
        description: ORDERS_COMMENT,
        columns: [
          { column_name: 'ORDER_ID', data_type: 'NUMBER(38,0)', is_nullable: false, comment: 'The order' },
          { column_name: 'NOTE', data_type: 'VARCHAR', column_default: "'none'" },
        ],
        row_count: 1234,
      }),
    );
  });
});

// check_data_availability's SHOWs on the Snowflake client's runQuery: the read-only guard, arrays with
// fetchAsString, at most SHOW_MAX_ROWS rows read. The stand-in answers SHOW OBJECTS, SHOW SEMANTIC VIEWS and SHOW
// COLUMNS for one catalog. The verdicts are pinned as they were when each SHOW was sent without a LIMIT and read as
// name-keyed rows, errors included, and so are the statements: runQuery appends no LIMIT above SHOW's 10,000-row
// ceiling, and SHOW COLUMNS has none.
describe("check_data_availability's SHOWs: the verdict on runQuery", () => {
  const text = (name: string): WireColumn => ({ name, type: 'text' });
  const SCOPE: CatalogScope = { source: 'org-config', database: 'PROD', schemas: ['MARTS', 'FINANCE'], defaultDatabase: 'PROD', defaultSchema: 'MARTS', excludeSchemas: [], excludeSchemaPrefixes: [], dbtOnlyLayers: [] };

  // Each SHOW's columns as Snowflake returns them, the ones the verdict doesn't read included (dates, numbers, JSON text).
  const OBJECT_COLUMNS = [{ name: 'created_on', type: 'timestamp_ltz' }, text('name'), text('database_name'), text('schema_name'), text('kind'), text('comment'), { name: 'rows', type: 'fixed' }];
  const OBJECTS: Record<string, (string | null)[][]> = {
    MARTS: [
      ['1700000000.000000000', 'FCT_ORDERS', 'PROD', 'MARTS', 'TABLE', 'Orders. One row per order.\nGrain: order.', '42'],
      ['1700000000.000000000', 'DIM_CUSTOMERS', 'PROD', 'MARTS', 'VIEW', null, '0'],
      ['1700000000.000000000', 'REVENUE_SV', 'PROD', 'MARTS', 'VIEW', 'Revenue cube.', '0'],
      ['1700000000.000000000', 'MV_DAILY', 'PROD', 'MARTS', 'MATERIALIZED VIEW', '', null],
    ],
    FINANCE: [['1700000000.000000000', 'FCT_INVOICES', 'PROD', 'FINANCE', 'TABLE', 'Invoices, in USD.', '7']],
  };
  const SEMANTIC_COLUMNS = [{ name: 'created_on', type: 'timestamp_ltz' }, text('name'), text('database_name'), text('schema_name'), text('comment')];
  const SEMANTIC_VIEWS: Record<string, (string | null)[][]> = { MARTS: [['1700000000.000000000', 'REVENUE_SV', 'PROD', 'MARTS', 'Revenue cube, the semantic view.']], FINANCE: [] };
  const COLUMN_COLUMNS = ['table_name', 'schema_name', 'column_name', 'data_type', 'null?', 'default', 'kind', 'expression', 'comment', 'database_name', 'autoincrement'].map(text);
  const COLUMNS: Record<string, (string | null)[][]> = {
    MARTS: [
      ['FCT_ORDERS', 'MARTS', 'ORDER_ID', '{"type":"FIXED","precision":38,"scale":0,"nullable":false}', 'false', '', 'COLUMN', null, 'The order', 'PROD', ''],
      ['FCT_ORDERS', 'MARTS', 'ACQUISITION_CHANNEL', '{"type":"TEXT","length":16777216,"nullable":true}', 'true', '', 'COLUMN', null, null, 'PROD', ''],
      ['DIM_CUSTOMERS', 'MARTS', 'SIGNUP_DATE', '{"type":"DATE","nullable":true}', 'true', '', 'COLUMN', null, 'Day the customer signed up', 'PROD', ''],
    ],
    FINANCE: [['FCT_INVOICES', 'FINANCE', 'AMOUNT_USD', '{"type":"FIXED","precision":38,"scale":2,"nullable":true}', 'true', '', 'COLUMN', null, 'Invoice total', 'PROD', '']],
  };

  function catalog({ failing }: { failing?: 'SHOW OBJECTS' | 'SHOW SEMANTIC VIEWS' | 'SHOW COLUMNS' } = {}) {
    return (sql: string) => {
      const schema = /IN SCHEMA PROD\.(\w+)/.exec(sql)?.[1] ?? '';
      if (failing && sql.startsWith(failing)) return { columns: [], rows: [], error: Object.assign(new Error(`SQL compilation error: ${failing} failed`), { sqlState: '42000', code: '002003' }) };
      if (sql.startsWith('SHOW OBJECTS')) return { columns: OBJECT_COLUMNS, rows: OBJECTS[schema] };
      if (sql.startsWith('SHOW SEMANTIC VIEWS')) return { columns: SEMANTIC_COLUMNS, rows: SEMANTIC_VIEWS[schema] };
      if (sql.startsWith('SHOW COLUMNS')) return { columns: COLUMN_COLUMNS, rows: COLUMNS[schema] };
      throw new Error(`unexpected statement: ${sql}`);
    };
  }

  const settled = (promise: Promise<unknown>) => promise.then((value) => ({ value }), (error: Error) => ({ error: [error.constructor.name, error.message] }));

  /** The verdict on a stand-in, the statements it sent and the rows it streamed. */
  async function check(args: Parameters<typeof executeCheckDataAvailability>[0], options: Parameters<typeof catalog>[0] = {}) {
    const fake = sdkConnection(catalog(options));
    const ctx = { runShow: runShowOn(pooledSnowflakeClient(fake.connection)), catalogScope: SCOPE, userId: 'user-1', runId: 'run-1', insertDraft: async () => ({ id: 'draft-1' }) };
    const result = await settled(executeCheckDataAvailability(args, ctx));
    return { result, sent: fake.execute.mock.calls.map(([o]) => o.sqlText), streamed: fake.streamed };
  }

  const ALL_SHOWS = [
    'SHOW OBJECTS IN SCHEMA PROD.MARTS',
    'SHOW OBJECTS IN SCHEMA PROD.FINANCE',
    'SHOW SEMANTIC VIEWS IN SCHEMA PROD.MARTS',
    'SHOW SEMANTIC VIEWS IN SCHEMA PROD.FINANCE',
    'SHOW COLUMNS IN SCHEMA PROD.MARTS',
    'SHOW COLUMNS IN SCHEMA PROD.FINANCE',
  ];
  const ORDERS = { table: 'FCT_ORDERS', matched_on: 'fct_orders', kind: 'table', description: 'Orders. One row per order.\nGrain: order.' };
  const NOT_CHECKED = 'Note: this reflects the answer surface only; whether an upstream (staging/intermediate) model already exists was not checked.';

  it('gives the verdict for tables, a semantic view and concepts found by column, in every configured schema, reading at most 10,000 rows of each SHOW', async () => {
    const { result, sent, streamed } = await check({ question: 'revenue by channel', candidate_tables: ['PROD.MARTS.FCT_ORDERS', 'revenue_sv', 'fct_invoices'], concepts: ['acquisition channel', 'signup date'] });
    pinned(result, {
      value: {
        type: 'data',
        data: {
          verdict: 'available',
          matched: [
            { ...ORDERS, matched_on: 'PROD.MARTS.FCT_ORDERS' },
            { table: 'REVENUE_SV', matched_on: 'revenue_sv', kind: 'semantic_view', description: 'Revenue cube.' },
            { table: 'FCT_INVOICES', matched_on: 'fct_invoices', kind: 'table', description: 'Invoices, in USD.' },
            { table: 'DIM_CUSTOMERS', matched_on: 'signup date', kind: 'view' },
          ],
          missing: [],
        },
      },
    });
    // Sent as written: runQuery's 10,001 is above SHOW's 10,000 ceiling, and SHOW COLUMNS takes no LIMIT.
    expect(sent).toEqual(ALL_SHOWS);
    expect(SHOW_MAX_ROWS).toBe(10_000);
    // runQuery streams one row past the cap: never fewer than the 10,000 Snowflake returns for a SHOW.
    expect(streamed).toEqual(sent.map(() => ({ start: 0, end: SHOW_MAX_ROWS })));
  });

  it('gives the partial verdict and the data-team draft for what is missing', async () => {
    const { result, sent } = await check({ question: 'churn by plan', candidate_tables: ['fct_orders', 'fct_churn'], concepts: ['plan tier'] });
    pinned(result, {
      value: {
        type: 'data',
        data: {
          verdict: 'partial',
          matched: [ORDERS],
          missing: [
            { concept_or_table: 'fct_churn', reason: 'Not found in the prod marts catalog.' },
            { concept_or_table: 'plan tier', reason: 'No matching table, column, or description found in the prod marts catalog.' },
          ],
          data_team_request: {
            title: 'Data request: churn by plan',
            description: [
              '**Request**',
              'churn by plan',
              '',
              '**Not available in prod marts**',
              '- fct_churn — Not found in the prod marts catalog.',
              '- plan tier — No matching table, column, or description found in the prod marts catalog.',
              '',
              '**Closest existing in prod marts**',
              '- `FCT_ORDERS` (table) — Orders. One row per order.',
              'Grain: order.',
              '',
              NOT_CHECKED,
            ].join('\n'),
            draft_id: 'draft-1',
          },
        },
      },
    });
    expect(sent).toEqual(ALL_SHOWS);
  });

  it('gives the degraded verdict when SHOW SEMANTIC VIEWS fails', async () => {
    const { result, sent } = await check({ question: 'q', candidate_tables: ['fct_orders'], concepts: ['acquisition channel'] }, { failing: 'SHOW SEMANTIC VIEWS' });
    pinned(result, {
      value: {
        type: 'data',
        data: { verdict: 'available', matched: [ORDERS], missing: [], enrichment_degraded: true, degraded_reasons: ['SHOW SEMANTIC VIEWS failed: semantic views were not checked.'] },
      },
    });
    expect(sent).toEqual(ALL_SHOWS.filter((sql) => sql !== 'SHOW SEMANTIC VIEWS IN SCHEMA PROD.FINANCE'));
  });

  it('gives the degraded verdict, and the data-team draft, when SHOW COLUMNS fails', async () => {
    const { result, sent } = await check({ question: 'q', candidate_tables: ['fct_orders'], concepts: ['acquisition channel'] }, { failing: 'SHOW COLUMNS' });
    pinned(result, {
      value: {
        type: 'data',
        data: {
          verdict: 'partial',
          matched: [ORDERS],
          missing: [{ concept_or_table: 'acquisition channel', reason: 'No matching table, column, or description found in the prod marts catalog.', related_table: 'FCT_ORDERS' }],
          enrichment_degraded: true,
          degraded_reasons: ['SHOW COLUMNS failed: no column names or comments were checked.'],
          data_team_request: {
            title: 'Data request: q',
            description: [
              '**Request**',
              'q',
              '',
              '**The check was incomplete**',
              'Part of the prod marts catalog was not read, so some of what is listed below as not found may already exist. Check for it before building anything new:',
              '- SHOW COLUMNS failed: no column names or comments were checked.',
              '',
              '**Not found in prod marts (the check was incomplete)**',
              '- acquisition channel (a breakdown of the existing `FCT_ORDERS`) — No matching table, column, or description found in the prod marts catalog.',
              '',
              '**Closest existing in prod marts**',
              '- `FCT_ORDERS` (table) — Orders. One row per order.',
              'Grain: order.',
              '',
              NOT_CHECKED,
            ].join('\n'),
            draft_id: 'draft-1',
          },
        },
      },
    });
    expect(sent).toEqual(ALL_SHOWS.filter((sql) => sql !== 'SHOW COLUMNS IN SCHEMA PROD.FINANCE'));
  });

  it('gives the error verdict, and no draft, when SHOW OBJECTS fails', async () => {
    const { result, sent } = await check({ question: 'q', candidate_tables: ['fct_orders'] }, { failing: 'SHOW OBJECTS' });
    pinned(result, { value: { type: 'data', data: { verdict: 'error', matched: [], missing: [], error: 'Query execution failed: SQL compilation error: SHOW OBJECTS failed' } } });
    expect(sent).toEqual(['SHOW OBJECTS IN SCHEMA PROD.MARTS']);
  });

  // Snowflake returns at most 10,000 rows for a SHOW and drops the rest without an error. Through runQuery,
  // a schema whose SHOW COLUMNS fills the cap degrades the verdict and names the SHOW; one row fewer is complete.
  it.each([
    [SHOW_MAX_ROWS, true],
    [SHOW_MAX_ROWS - 1, false],
  ])('degrades the verdict, naming the SHOW, when SHOW COLUMNS returns %i rows: %s', async (n, capped) => {
    const answer = catalog();
    const wide = sdkConnection((sql) =>
      sql.startsWith('SHOW COLUMNS IN SCHEMA PROD.MARTS')
        ? { columns: COLUMN_COLUMNS, rows: Array.from({ length: n }, (_, i) => [`WIDE_${Math.floor(i / 40)}`, 'MARTS', `COL_${i}`, '{"type":"TEXT","nullable":true}', 'true', '', 'COLUMN', null, null, 'PROD', '']) }
        : answer(sql),
    );
    const { data } = await executeCheckDataAvailability(
      { question: 'ad spend by keyword', candidate_tables: ['fct_orders'], concepts: ['ad spend by keyword'] },
      { runShow: runShowOn(pooledSnowflakeClient(wide.connection)), catalogScope: SCOPE },
    );
    expect(data).toMatchObject({ verdict: 'partial', missing: [{ concept_or_table: 'ad spend by keyword' }] });
    if (capped) {
      expect(data.enrichment_degraded).toBe(true);
      expect(data.degraded_reasons).toEqual(['`SHOW COLUMNS IN SCHEMA PROD.MARTS` returned 10,000 rows, the most Snowflake returns for a SHOW: anything past them was not checked.']);
    } else {
      expect(data).not.toHaveProperty('enrichment_degraded');
      expect(data).not.toHaveProperty('degraded_reasons');
    }
  });
});
