import { Readable } from 'node:stream';
import SdkColumn from 'snowflake-sdk/dist/lib/connection/result/column.js';
import { toNativeType } from 'snowflake-sdk/dist/lib/connection/result/data_types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type snowflake from 'snowflake-sdk';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { REFUSED_SQL_PLACEHOLDER, type QueryLogContext } from '@/lib/warehouse/query-log';
import { pooledSnowflakeClient } from '@/lib/warehouse/adapters/snowflake';

// Workflow app queries (the app bridge's POST /api/workflows/[id]/app/query and
// save_app_query's test run) on the adapter's runQuery, against a
// stand-in for snowflake-sdk's Connection whose values come from the pinned
// SDK's own Column, as in snowflake.test.ts: the wire text Snowflake sends,
// converted as the SDK does for arrays with fetchAsString (the adapter).
// No Snowflake account is used; the query history write and the warehouse
// limit check are mocked.

const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: { insert: () => ({ values: (row: Record<string, unknown>) => (inserted.push(row), Promise.resolve()) }) },
}));
const limits = vi.hoisted(() => ({ admitWarehouseQuery: vi.fn(async (_orgId: string) => {}), noteWarehouseQueryDuration: vi.fn() }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => limits);

const { runAppQuery, runBoundAppQuery } = await import('./workflow-app');
const { APP_QUERY_ROW_LIMIT } = await import('@/lib/workflow-app/queries');
const { QUERY_DEADLINES_MS, queryDeadline } = await import('@/lib/warehouse/deadlines');

const DEADLINE = queryDeadline('workflow-app');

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
  binds?: unknown[];
  streamResult?: boolean;
  rowMode?: string;
  fetchAsString?: string[];
  complete: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void;
}

type SdkValues = { _getRowValue(row: object): unknown; _getRowValueAsString(row: object): unknown; getName(): string; getType(): string };

type Answer = { columns: WireColumn[]; rows: (string | null)[][]; hang?: boolean; error?: Error };

/**
 * A connection answering every statement with `answer(sql)`'s columns and wire rows; `hang` never calls back,
 * `error` fails the statement. SHOW PARAMETERS for the session's STATEMENT_TIMEOUT_IN_SECONDS answers
 * Snowflake's default, and isn't in `execute`.
 */
function sdkConnection(answer: (sql: string) => Answer) {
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
    if (!wire.hang) queueMicrotask(() => (wire.error ? options.complete(wire.error) : options.complete(null, stmt, undefined)));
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

const LOG: QueryLogContext = { orgId: 'org-a', userId: 'user-1', purpose: 'workflow-app', workflowId: 'w1', connectionId: null };

/** As the route answers the app (NextResponse.json) and save_app_query stores its sample: JSON. */
const asStored = (value: unknown) => JSON.parse(JSON.stringify(value));

beforeEach(() => {
  inserted.length = 0;
  limits.admitWarehouseQuery.mockClear();
  limits.noteWarehouseQueryDuration.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runBoundAppQuery on Snowflake: the rows on the adapter', () => {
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

  // Positional rows under unique names, NUMBER exact, FLOAT's NaN as text, bytes as base64,
  // DATE and TIMESTAMP_NTZ as the session's formatted text (no time zone). The SDK's name-keyed
  // row had overwritten a.id with b.id and rounded it, and given dates as UTC instants.
  const AFTER = {
    columns: ['ID', 'ID_2', 'AMOUNT', 'RATIO', 'DAY', 'AT', 'NAME', 'OK', 'V', 'B'],
    rows: [{ ID: '9007199254740993', ID_2: 7, AMOUNT: 12.3, RATIO: 'NaN', DAY: '2024-01-01', AT: '2024-01-01 00:00:00.000', NAME: 'x', OK: true, V: { a: 1 }, B: 'q80=' }],
    truncated: false,
  };

  it('keeps both same-named columns, exact NUMBERs and the date text', async () => {
    const fake = sdkConnection(() => ({ columns: COLUMNS, rows: WIRE }));
    const client = pooledSnowflakeClient(fake.connection);

    expect(asStored(await runBoundAppQuery(client, { sql: SQL, binds: [] }, APP_QUERY_ROW_LIMIT, undefined, DEADLINE))).toEqual(AFTER);
  });

  it("save_app_query's test run (runAppQuery, 5 rows) gets the same columns and sample rows it stores", async () => {
    const fake = sdkConnection(() => ({ columns: COLUMNS, rows: WIRE }));
    const client = pooledSnowflakeClient(fake.connection);
    const sample = await runAppQuery(client, { sql: SQL, params: {} }, {}, 5, undefined, DEADLINE);
    expect(asStored(sample)).toEqual(AFTER);
  });

  it('returns the rows, in order, with binds sent positionally', async () => {
    const { client, execute } = daysClient(3);
    const sql = 'SELECT day, n FROM t WHERE d >= ? ORDER BY day';
    const after = await runBoundAppQuery(client, { sql, binds: ['2026-01-01'] }, APP_QUERY_ROW_LIMIT, undefined, DEADLINE);
    const rows = [{ DAY: 'd0', N: 0 }, { DAY: 'd1', N: 1 }, { DAY: 'd2', N: 2 }];
    expect(after).toEqual({ columns: ['DAY', 'N'], rows, truncated: false });
    expect(execute.mock.calls.map((c) => c[0].binds)).toEqual([['2026-01-01']]);
  });
});

describe('runBoundAppQuery on Snowflake: truncated without the total row count', () => {
  it('marks a result over the limit truncated, as total > limit did, from a fetch of limit + 1 rows', async () => {
    const { client, execute, streamed } = daysClient(50);
    const sql = 'SELECT day, n FROM t ORDER BY day';
    const after = await runBoundAppQuery(client, { sql, binds: [] }, 10, undefined, DEADLINE);
    expect(after).toEqual({ columns: ['DAY', 'N'], rows: Array.from({ length: 10 }, (_, i) => ({ DAY: `d${i}`, N: i })), truncated: true });
    // LIMIT 11 after its ORDER BY (no subquery, which Snowflake would not keep ordered), and 11 streamed.
    expect(execute.mock.calls.map((c) => c[0].sqlText)).toEqual([`${sql}\nLIMIT 11`]);
    expect(streamed).toEqual([{ start: 0, end: 10 }]);
  });

  it('is not truncated at exactly the limit, as before', async () => {
    const { client } = daysClient(10);
    const sql = 'SELECT day, n FROM t';
    expect(await runBoundAppQuery(client, { sql, binds: [] }, 10, undefined, DEADLINE)).toMatchObject({ truncated: false, rows: expect.any(Array) });
    expect((await runBoundAppQuery(client, { sql, binds: [] }, 10, undefined, DEADLINE)).rows).toHaveLength(10);
  });

  it("keeps a query's own cap as written and stops the fetch at limit + 1", async () => {
    const { client, execute, streamed } = daysClient(5000);
    const sql = 'SELECT day, n FROM t ORDER BY day LIMIT 5000';
    const result = await runBoundAppQuery(client, { sql, binds: [] }, 100, undefined, DEADLINE);
    expect(execute.mock.calls[0][0].sqlText).toBe(sql);
    expect(streamed).toEqual([{ start: 0, end: 100 }]);
    expect(result.rows).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it('appends the LIMIT before a trailing semicolon and comment', async () => {
    const { client, execute } = daysClient(1);
    await runBoundAppQuery(client, { sql: 'SELECT day, n FROM t ORDER BY day; -- by day', binds: [] }, APP_QUERY_ROW_LIMIT, undefined, DEADLINE);
    expect(execute.mock.calls[0][0].sqlText).toBe(`SELECT day, n FROM t ORDER BY day\nLIMIT ${APP_QUERY_ROW_LIMIT + 1}`);
  });
});

describe('runBoundAppQuery on Snowflake: query history, limits, errors and the deadline as before', () => {
  it("checks the org's warehouse limits first and writes history with the rows returned, as before", async () => {
    const { client, execute } = daysClient(11);
    await runBoundAppQuery(client, { sql: 'SELECT day, n FROM t', binds: [] }, 10, LOG, DEADLINE);
    expect(limits.admitWarehouseQuery).toHaveBeenCalledWith('org-a');
    expect(limits.admitWarehouseQuery.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]);
    expect(limits.noteWarehouseQueryDuration).toHaveBeenCalledWith('org-a', expect.any(Number));
    // The bound SQL as the app sent it, and at most the limit: firstRows' rows.length.
    expect(inserted).toEqual([
      expect.objectContaining({ orgId: 'org-a', userId: 'user-1', purpose: 'workflow-app', workflowId: 'w1', sqlText: 'SELECT day, n FROM t', rowCount: 10, errorCode: null }),
    ]);
  });

  it('runs nothing when the org is over a warehouse limit', async () => {
    const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
    limits.admitWarehouseQuery.mockRejectedValueOnce(new WarehouseLimitError('warehouseQueriesPerHour', 'over the limit'));
    const { client, execute } = daysClient(1);
    await expect(runBoundAppQuery(client, { sql: 'SELECT 1', binds: [] }, 10, LOG, DEADLINE)).rejects.toThrow('over the limit');
    expect(execute).not.toHaveBeenCalled();
    expect(inserted).toEqual([expect.objectContaining({ errorCode: 'refused-by-limit' })]);
  });

  it("refuses SQL that isn't read-only before it reaches Snowflake (bindAppQuery refuses it first; now the adapter does too)", async () => {
    const { client, execute } = daysClient(1);
    await expect(runBoundAppQuery(client, { sql: 'DELETE FROM t', binds: [] }, 10, LOG, DEADLINE)).rejects.toBeInstanceOf(QueryRefusedError);
    expect(execute).not.toHaveBeenCalled();
    expect(inserted).toEqual([expect.objectContaining({ errorCode: 'refused', sqlText: REFUSED_SQL_PLACEHOLDER, rowCount: null })]);
  });

  it('fails with the message the app shows and the SDK error as its cause, as before', async () => {
    const sdkError = Object.assign(new Error("SQL compilation error: invalid identifier 'X'"), { code: '000904', sqlState: '42000' });
    const fake = sdkConnection(() => ({ columns: [], rows: [], error: sdkError }));
    const client = pooledSnowflakeClient(fake.connection);
    const error = await runBoundAppQuery(client, { sql: 'SELECT x FROM t', binds: [] }, 10, LOG, DEADLINE).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: "Query execution failed: SQL compilation error: invalid identifier 'X'", cause: sdkError });
    expect(inserted).toEqual([expect.objectContaining({ errorCode: 'SQLSTATE 42000', rowCount: null })]);
  });

  it('cancels the statement on Snowflake at the deadline and logs it as a timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = sdkConnection(() => ({ columns: DAY_COLUMNS, rows: [], hang: true }));
    const client = pooledSnowflakeClient(fake.connection);
    const runQuery = vi.spyOn(client, 'runQuery');
    const running = runBoundAppQuery(client, { sql: 'SELECT 1', binds: [] }, APP_QUERY_ROW_LIMIT, LOG, DEADLINE).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['workflow-app'] - 1);
    expect(fake.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await running).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(runQuery).toHaveBeenCalledWith('SELECT 1', { maxRows: APP_QUERY_ROW_LIMIT, timeoutMs: QUERY_DEADLINES_MS['workflow-app'], params: [] });
    expect(inserted).toEqual([expect.objectContaining({ errorCode: 'timeout', rowCount: null })]);
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.destroy).not.toHaveBeenCalled();
  });

  it('cancels the statement on Snowflake when the request is dropped', async () => {
    const fake = sdkConnection(() => ({ columns: DAY_COLUMNS, rows: [], hang: true }));
    const client = pooledSnowflakeClient(fake.connection);
    const dropped = new AbortController();
    const running = runBoundAppQuery(client, { sql: 'SELECT 1', binds: [] }, APP_QUERY_ROW_LIMIT, LOG, queryDeadline('workflow-app', dropped.signal));
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
    dropped.abort();
    await expect(running).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.destroy).not.toHaveBeenCalled();
  });
});
