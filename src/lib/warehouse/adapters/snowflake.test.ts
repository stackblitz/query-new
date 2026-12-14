import { generateKeyPairSync } from 'node:crypto';
import { Readable } from 'node:stream';
import SdkColumn from 'snowflake-sdk/dist/lib/connection/result/column.js';
import { toNativeType } from 'snowflake-sdk/dist/lib/connection/result/data_types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acmeWarehouse } from '@/lib/onboarding/__fixtures__/acme';
import { collectWarehouseMetadata } from '@/lib/onboarding/collect';
import { draftFromMetadata, skipsColumns } from '@/lib/onboarding/draft';
import type snowflake from 'snowflake-sdk';
import { executeQuery } from '@/lib/warehouse/adapters/snowflake/connection';
import { QueryRefusedError, queryErrorCode } from '@/lib/warehouse/query-errors';
import { WarehouseConnectionError } from '@/lib/warehouse/adapters/snowflake/resolve';
import type { DecryptedCredentials } from '@/types';
import { QUERY_DEADLINES_MS, queryDeadline, SERVER_TIMEOUT_MARGIN_MS, type QueryDeadline } from '../deadlines';
import { QueryTimeoutError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import { QueryTimeoutError as BigQueryTimeoutError } from './bigquery';
import { QueryTimeoutError as ClickHouseTimeoutError } from './clickhouse';
import { QueryTimeoutError as DatabricksTimeoutError } from './databricks';
import { QueryTimeoutError as MySqlTimeoutError } from './mysql';
import { QueryTimeoutError as PostgresTimeoutError } from './postgres';
import {
  createSnowflakeAdapter,
  isSnowflakeInputError,
  pooledSnowflakeClient,
  SnowflakeClient,
  snowflakeAdapter,
  snowflakeCredentials,
  snowflakeErrorCode,
  SnowflakeSettingsSchema,
  snowflakeTableKind,
  snowflakeValueToJson,
  type SnowflakeSettings,
} from './snowflake';

// The adapter against a stand-in for snowflake-sdk's Connection, shaped as
// the SDK calls back (complete after execute returns; streamRows from start
// to end inclusive). No Snowflake account is used.

const SETTINGS: SnowflakeSettings = SnowflakeSettingsSchema.parse({
  account: 'acme-xy12345',
  username: 'QUERY_NEW_USER',
  warehouse: 'QUERY_NEW_WH',
  database: 'ANALYTICS',
  schema: 'MARTS',
  role: 'QUERY_NEW_READER',
  auth: { mode: 'pat', secretRef: 'secret:SNOWFLAKE_TOKEN' },
});

const TOKEN = 'pat-never-shown-0451';

interface ColumnSpec {
  name: string;
  type?: string;
  scale?: number;
}

interface ExecuteOptions {
  sqlText: string;
  binds?: unknown[];
  parameters?: Record<string, unknown>;
  streamResult?: boolean;
  rowMode?: string;
  fetchAsString?: string[];
  complete: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void;
}

const SHOW_STATEMENT_TIMEOUT = "SHOW PARAMETERS LIKE 'STATEMENT_TIMEOUT_IN_SECONDS' IN SESSION";

/**
 * A connection answering every statement with `answer(sql)`: columns and rows
 * (arrays, for the adapter's rowMode 'array'; objects for the app's queries),
 * or an error. `hang` never calls back, as a long-running query.
 * SHOW PARAMETERS for the session's STATEMENT_TIMEOUT_IN_SECONDS is answered
 * with `statementTimeout` (Snowflake's default, 2 days) and kept out of
 * `execute`; `shown` counts them.
 */
function fakeConnection(
  answer: (sql: string) => { columns?: ColumnSpec[]; rows?: unknown[]; error?: Error; hang?: boolean },
  { statementTimeout = '172800' }: { statementTimeout?: string | Error } = {},
) {
  const cancel = vi.fn((callback?: () => void) => callback?.());
  const streamed: { start?: number; end?: number }[] = [];
  const shown = vi.fn((options: ExecuteOptions) => {
    queueMicrotask(() =>
      statementTimeout instanceof Error
        ? options.complete(statementTimeout)
        : options.complete(null, {}, [{ key: 'STATEMENT_TIMEOUT_IN_SECONDS', value: statementTimeout, default: '172800', level: '' }]),
    );
    return { cancel: vi.fn() };
  });
  const execute = vi.fn((options: ExecuteOptions) => {
    const reply = answer(options.sqlText);
    const rows = reply.rows ?? [];
    const stmt = {
      cancel,
      getNumRows: () => rows.length,
      getColumns: () =>
        (reply.columns ?? []).map((c) => ({ getName: () => c.name, getType: () => c.type ?? 'text', getScale: () => c.scale ?? 0 })),
      streamRows: (range: { start?: number; end?: number }) => {
        streamed.push(range);
        return Readable.from(rows.slice(range.start ?? 0, (range.end ?? rows.length - 1) + 1), { objectMode: true });
      },
    };
    if (!reply.hang) {
      queueMicrotask(() => (reply.error ? options.complete(reply.error) : options.complete(null, stmt, options.streamResult ? undefined : rows)));
    }
    return stmt;
  });
  const destroy = vi.fn((callback: (err?: Error) => void) => callback());
  const connection = { execute: (options: ExecuteOptions) => (options.sqlText === SHOW_STATEMENT_TIMEOUT ? shown(options) : execute(options)), destroy };
  return { connection, execute, cancel, streamed, destroy, shown };
}

function adapterWith(connection: unknown) {
  const createConnection = vi.fn(async (_credentials: DecryptedCredentials, _options?: object) => connection as never);
  return { adapter: createSnowflakeAdapter({ createConnection }), createConnection };
}

async function clientFor(answer: Parameters<typeof fakeConnection>[0]) {
  const fake = fakeConnection(answer);
  const { adapter } = adapterWith(fake.connection);
  return { client: await adapter.connect(SETTINGS, { secret: TOKEN }), ...fake };
}

const sqlError = (message: string, sqlState: string, code = '002003') => Object.assign(new Error(message), { sqlState, code });

describe('Snowflake settings', () => {
  it("are org.yaml's warehouse section without type, runAs defaulted", () => {
    expect(SETTINGS.runAs).toBe('service');
    expect(SnowflakeSettingsSchema.safeParse({ ...SETTINGS, type: 'snowflake' }).success).toBe(false);
    expect(SnowflakeSettingsSchema.safeParse({ ...SETTINGS, auth: { mode: 'pat', secretRef: 'secret:X', privateKeyPassphraseRef: 'secret:Y' } }).success).toBe(false);
  });

  it('name their secrets by role', () => {
    expect(snowflakeAdapter.secretRefs(SETTINGS)).toEqual({ secret: 'secret:SNOWFLAKE_TOKEN' });
    const keypair = SnowflakeSettingsSchema.parse({ ...SETTINGS, auth: { mode: 'keypair', secretRef: 'secret:KEY', privateKeyPassphraseRef: 'secret:PASS' } });
    expect(snowflakeAdapter.secretRefs(keypair)).toEqual({ secret: 'secret:KEY', passphrase: 'secret:PASS' });
  });

  it("have no host of their own: the SDK builds <account>.snowflakecomputing.com", () => {
    expect(snowflakeAdapter.host(SETTINGS)).toBeNull();
    expect(snowflakeAdapter.type).toBe('snowflake');
    expect(snowflakeAdapter.dialect).toBe('snowflake');
  });
});

describe('snowflakeCredentials', () => {
  it('builds the login resolveWarehouseCredentials builds, per auth mode', () => {
    expect(snowflakeCredentials(SETTINGS, { secret: TOKEN })).toEqual({
      account: 'acme-xy12345',
      username: 'QUERY_NEW_USER',
      token: TOKEN,
      password: undefined,
      privateKey: undefined,
      warehouse: 'QUERY_NEW_WH',
      database: 'ANALYTICS',
      schema: 'MARTS',
      role: 'QUERY_NEW_READER',
    });
    const password = { ...SETTINGS, auth: { mode: 'password' as const, secretRef: 'secret:PW' } };
    expect(snowflakeCredentials(password, { secret: 'pw' })).toMatchObject({ password: 'pw', token: undefined });
  });

  it('reads an encrypted private key with its passphrase', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'hunter2' }).toString();
    const keypair = { ...SETTINGS, auth: { mode: 'keypair' as const, secretRef: 'secret:KEY', privateKeyPassphraseRef: 'secret:PASS' } };
    expect(snowflakeCredentials(keypair, { secret: pem, passphrase: 'hunter2' }).privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(() => snowflakeCredentials(keypair, { secret: pem, passphrase: 'wrong' })).toThrow(WarehouseConnectionError);
  });

  it('names the reference of an empty secret, never a value', () => {
    expect(() => snowflakeCredentials(SETTINGS, { secret: '' })).toThrow('the secret "secret:SNOWFLAKE_TOKEN" is empty or could not be read');
    const keypair = { ...SETTINGS, auth: { mode: 'keypair' as const, secretRef: 'secret:KEY', privateKeyPassphraseRef: 'secret:PASS' } };
    expect(() => snowflakeCredentials(keypair, { secret: 'pem' })).toThrow('"secret:PASS"');
  });
});

describe('connect', () => {
  it('logs in with the resolved secret and a per-request timeout', async () => {
    const { connection } = fakeConnection(() => ({}));
    const { adapter, createConnection } = adapterWith(connection);
    await adapter.connect(SETTINGS, { secret: TOKEN }, { connectTimeoutMs: 5_000 });
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ account: 'acme-xy12345', token: TOKEN }), { timeout: 5_000 });
  });

  it('closes with the SDK', async () => {
    const { client, destroy } = await clientFor(() => ({}));
    await client.close();
    expect(destroy).toHaveBeenCalledOnce();
  });

  // As the other adapters' errors (redactSecrets).
  it('takes the secret out of a failed login, keeping the SDK error as the cause', async () => {
    const sdk = Object.assign(new Error(`Invalid token ${TOKEN}`), { code: '390144' });
    const createConnection = vi.fn(async () => {
      throw new Error(`Failed to connect to Snowflake: ${sdk.message}`, { cause: sdk });
    });
    const error = (await createSnowflakeAdapter({ createConnection }).connect(SETTINGS, { secret: TOKEN }).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('Failed to connect to Snowflake: Invalid token [redacted]');
    expect(error.stack).not.toContain(TOKEN);
    expect(queryErrorCode(error)).toBe('code 390144');
  });
});

describe('runQuery', () => {
  const options = { maxRows: 2, timeoutMs: 10_000 };

  it('refuses SQL that is not one read-only statement before anything is sent', async () => {
    const { client, execute } = await clientFor(() => ({}));
    await expect(client.runQuery('DELETE FROM t', options)).rejects.toBeInstanceOf(QueryRefusedError);
    await expect(client.runQuery('SELECT 1; SELECT 2', options)).rejects.toBeInstanceOf(QueryRefusedError);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses with the shared guard, which says why', async () => {
    const { client, execute } = await clientFor(() => ({}));
    await expect(client.runQuery('SELECT SYSTEM$WAIT(60)', options)).rejects.toThrow(
      new SqlRefusedError('it calls SYSTEM$WAIT(), which is not allowed'),
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('appends LIMIT maxRows + 1 and streams that many rows, as arrays with exact numbers', async () => {
    const { client, execute, streamed } = await clientFor(() => ({
      columns: [{ name: 'ID', type: 'fixed' }],
      rows: [['1'], ['2'], ['3']],
    }));
    const result = await client.runQuery('SELECT id FROM t -- trailing comment', options);
    expect(execute.mock.calls[0][0]).toMatchObject({
      // As the app's runQuery: after the last code, so the comment can't swallow it.
      sqlText: 'SELECT id FROM t\nLIMIT 3',
      streamResult: true,
      rowMode: 'array',
      fetchAsString: ['Number', 'Date'],
    });
    expect(streamed).toEqual([{ start: 0, end: 2 }]);
    expect(result).toMatchObject({ columns: ['ID'], rows: [{ ID: 1 }, { ID: 2 }], truncated: true });
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("keeps the SQL's own cap, and still fetches no more than maxRows + 1", async () => {
    const { client, execute, streamed } = await clientFor(() => ({ columns: [{ name: 'ID', type: 'fixed' }], rows: [['1']] }));
    const result = await client.runQuery('SELECT id FROM t LIMIT 100000000', options);
    expect(execute.mock.calls[0][0].sqlText).toBe('SELECT id FROM t LIMIT 100000000');
    expect(streamed).toEqual([{ start: 0, end: 2 }]);
    expect(result.truncated).toBe(false);
  });

  // DESCRIBE TABLE t\nLIMIT 3 is a syntax error to Snowflake.
  it('sends DESCRIBE and a SHOW without a LIMIT clause as written, and still fetches no more than maxRows + 1', async () => {
    for (const sql of ['DESCRIBE TABLE t', 'SHOW COLUMNS IN TABLE t']) {
      const { client, execute, streamed } = await clientFor(() => ({ columns: [{ name: 'name' }], rows: [['A'], ['B'], ['C']] }));
      const result = await client.runQuery(sql, options);
      expect(execute.mock.calls[0][0].sqlText).toBe(sql);
      expect(streamed).toEqual([{ start: 0, end: 2 }]);
      expect(result).toMatchObject({ columns: ['name'], rows: [{ name: 'A' }, { name: 'B' }], truncated: true });
    }
  });

  it('sends a cap that is not a number unchanged, clamped at the fetch, same-named columns kept', async () => {
    for (const sql of [
      'SELECT a.id, b.id FROM a JOIN b USING (k) LIMIT ?',
      'SELECT a.id, b.id FROM a JOIN b USING (k) LIMIT :1 OFFSET 5',
      'SELECT a.id, b.id FROM a JOIN b USING (k) LIMIT $max_rows',
      'SELECT a.id, b.id FROM a JOIN b USING (k) LIMIT NULL',
      "SELECT a.id, b.id FROM a JOIN b USING (k) LIMIT ''",
      'SELECT a.id, b.id FROM a JOIN b USING (k) ORDER BY 1 FETCH FIRST ? ROWS ONLY',
    ]) {
      const { client, execute, streamed } = await clientFor(() => ({ columns: [{ name: 'ID' }, { name: 'ID' }], rows: [['a', 'b'], ['c', 'd'], ['e', 'f']] }));
      const result = await client.runQuery(sql, { ...options, params: [10] });
      expect(execute.mock.calls[0][0]).toMatchObject({ sqlText: sql, binds: [10] });
      expect(streamed).toEqual([{ start: 0, end: 2 }]);
      expect(result).toMatchObject({ columns: ['ID', 'ID_2'], rows: [{ ID: 'a', ID_2: 'b' }, { ID: 'c', ID_2: 'd' }], truncated: true });
    }
    // A column named limit is no cap: the query still gets one.
    const { client, execute } = await clientFor(() => ({ columns: [{ name: 'LIMIT' }], rows: [] }));
    await client.runQuery('SELECT limit FROM t WHERE x = ?', { ...options, params: [1] });
    expect(execute.mock.calls[0][0].sqlText).toBe('SELECT limit FROM t WHERE x = ?\nLIMIT 3');
  });

  it('keeps both of two same-named columns', async () => {
    const { client } = await clientFor(() => ({ columns: [{ name: 'ID' }, { name: 'ID' }], rows: [['a', 'b']] }));
    const result = await client.runQuery('SELECT a.id, b.id FROM a JOIN b USING (k)', options);
    expect(result.columns).toEqual(['ID', 'ID_2']);
    expect(result.rows).toEqual([{ ID: 'a', ID_2: 'b' }]);
  });

  it('returns JSON-safe values', async () => {
    const { client } = await clientFor(() => ({
      columns: [
        { name: 'BIG', type: 'fixed' },
        { name: 'AMOUNT', type: 'fixed', scale: 2 },
        { name: 'RATIO', type: 'real' },
        { name: 'INF', type: 'real' },
        { name: 'DAY', type: 'date' },
        { name: 'V', type: 'variant' },
        { name: 'B', type: 'binary' },
        { name: 'OK', type: 'boolean' },
      ],
      rows: [['12345678901234567891', '12.50', '1.5e3', 'inf', '2024-01-15', { a: [1, null] }, Buffer.from('hi'), true]],
    }));
    const { rows } = await client.runQuery('SELECT * FROM t', options);
    expect(rows[0]).toEqual({ BIG: '12345678901234567891', AMOUNT: 12.5, RATIO: 1500, INF: 'inf', DAY: '2024-01-15', V: { a: [1, null] }, B: 'aGk=', OK: true });
  });

  it('binds positional parameters, and refuses named ones or arrays', async () => {
    const { client, execute } = await clientFor(() => ({ columns: [], rows: [] }));
    await client.runQuery('SELECT ? AS x', { ...options, params: ['a'] });
    expect(execute.mock.calls[0][0].binds).toEqual(['a']);
    await expect(client.runQuery('SELECT :x', { ...options, params: { x: 1 } })).rejects.toThrow('positional');
    await expect(client.runQuery('SELECT ?', { ...options, params: [[1, 2]] })).rejects.toThrow('not an array');
  });

  it('cancels the statement at the timeout', async () => {
    const { client, cancel } = await clientFor(() => ({ hang: true }));
    const error = await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 20 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as QueryTimeoutError).reason).toBe('timeout');
    expect(cancel).toHaveBeenCalledOnce();
    expect(snowflakeErrorCode(error)).toBe('timeout');
    expect(isSnowflakeInputError(error)).toBe(false);
  });

  it('cancels the statement when the signal aborts, and sends nothing for an aborted one', async () => {
    const { client, cancel, execute } = await clientFor(() => ({ hang: true }));
    const controller = new AbortController();
    const running = client.runQuery('SELECT 1', { ...options, signal: controller.signal });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(client.runQuery('SELECT 1', { ...options, signal: controller.signal })).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("keeps the SDK error as the cause, for the app's error code and input-error rule", async () => {
    const { client } = await clientFor(() => ({ error: sqlError("SQL compilation error: invalid identifier 'X'", '42000') }));
    const error = await client.runQuery('SELECT x FROM t', options).catch((e: unknown) => e);
    expect((error as Error).message).toBe("Query execution failed: SQL compilation error: invalid identifier 'X'");
    expect(snowflakeErrorCode(error)).toBe('SQLSTATE 42000');
    // What query history records for it: the client's own code, as before.
    expect(client.errorCode(error)).toBe('SQLSTATE 42000');
    expect(isSnowflakeInputError(error)).toBe(true);
    expect(isSnowflakeInputError(new Error('x', { cause: sqlError('Warehouse suspended', '57P03') }))).toBe(false);
    expect(snowflakeErrorCode(new QueryRefusedError())).toBe('refused');
  });

  it('takes the login\'s secret out of a failed query, keeping its cause', async () => {
    const { client } = await clientFor(() => ({ error: sqlError(`SQL compilation error: invalid identifier '${TOKEN}'`, '42000') }));
    const error = (await client.runQuery('SELECT x FROM t', options).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("Query execution failed: SQL compilation error: invalid identifier '[redacted]'");
    expect(error.stack).not.toContain(TOKEN);
    expect(isSnowflakeInputError(error)).toBe(true);
  });

  it('takes the login\'s secret out of a failed listTables or describeTable', async () => {
    const { client } = await clientFor(() => ({ error: sqlError(`Object '${TOKEN}' does not exist`, '02000') }));
    await expect(client.listTables()).rejects.toThrow("Object '[redacted]' does not exist");
    await expect(client.describeTable({ schema: 'MARTS', name: 'T' })).rejects.not.toThrow(TOKEN);
  });

  describe('the byte budget (maxBytes)', () => {
    /** A statement whose `count` rows are made only as its row stream is read; `pulled` says how many were. */
    function streaming(row: (i: number) => unknown[], count = 100_000) {
      const source = { pulled: 0, stream: undefined as Readable | undefined };
      const cancel = vi.fn((callback?: () => void) => callback?.());
      const connection = {
        execute: vi.fn((options: ExecuteOptions) => {
          const stmt = {
            cancel,
            getNumRows: () => count,
            getColumns: () => [{ getName: () => 'S', getType: () => 'text', getScale: () => 0 }],
            streamRows: ({ start = 0, end = count - 1 }: { start?: number; end?: number }) => {
              source.stream = Readable.from(
                (function* () {
                  for (let i = start; i <= Math.min(end, count - 1); i++, source.pulled++) yield row(i);
                })(),
              );
              return source.stream;
            },
          };
          queueMicrotask(() => options.complete(null, stmt));
          return stmt;
        }),
      };
      return { client: pooledSnowflakeClient(connection as never), source, cancel };
    }

    it('drops the stream at a single cell past the budget, and cancels the statement', async () => {
      const { client, source, cancel } = streaming(() => ['x'.repeat(10_000)], 1_000);
      const error = await client.runQuery('SELECT s FROM t', { ...options, maxBytes: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect((error as Error).message).toBe('The result is too large to read (over 1000 bytes). Narrow the query: select fewer columns or rows, or aggregate.');
      expect(source.stream!.destroyed).toBe(true);
      expect(source.pulled).toBeLessThan(20);
      expect(cancel).toHaveBeenCalledOnce();
    });

    it('stops reading many small rows once they pass the budget', async () => {
      const { client, source, cancel } = streaming(() => ['y'.repeat(40)], 10_000);
      const error = await client.runQuery('SELECT s FROM t', { maxRows: 100_000, timeoutMs: 10_000, maxBytes: 1_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(source.stream!.destroyed).toBe(true);
      expect(source.pulled).toBeLessThan(100);
      expect(cancel).toHaveBeenCalledOnce();
      expect(snowflakeAdapter.errorCode(error)).toBe('result-too-large');
      expect(snowflakeErrorCode(error)).toBe('result-too-large');
      expect(client.errorCode(error)).toBe('result-too-large');
      expect(snowflakeAdapter.isInputError(error)).toBe(true);
      expect(isSnowflakeInputError(error)).toBe(true);
    });

    it('returns a result under the budget unchanged', async () => {
      const { client } = await clientFor(() => ({ columns: [{ name: 'ID', type: 'fixed' }, { name: 'S' }], rows: [['1', 'a'], ['2', 'b'], ['3', 'c']] }));
      const plain = await client.runQuery('SELECT id, s FROM t', options);
      const budgeted = await client.runQuery('SELECT id, s FROM t', { ...options, maxBytes: 1_000 });
      expect(budgeted).toEqual({ ...plain, usage: { ...plain.usage, durationMs: budgeted.usage.durationMs } });
      expect(budgeted).toMatchObject({ rows: [{ ID: 1, S: 'a' }, { ID: 2, S: 'b' }], truncated: true });
    });

    it('refuses an invalid budget before anything is sent', async () => {
      const { client, execute, shown } = await clientFor(() => ({}));
      await expect(client.runQuery('SELECT 1', { ...options, maxBytes: 0 })).rejects.toThrow('Invalid maxBytes: 0');
      expect(execute).not.toHaveBeenCalled();
      expect(shown).not.toHaveBeenCalled();
    });
  });
});

// /api/health's check.
describe('ping', () => {
  it('sends exactly SELECT 1, with no statement parameters and no SHOW PARAMETERS first', async () => {
    const { connection, execute, shown } = fakeConnection(() => ({ columns: [{ name: '1' }], rows: [{ 1: 1 }] }));
    await expect(pooledSnowflakeClient(connection as never).ping()).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0].sqlText).toBe('SELECT 1');
    expect(execute.mock.calls[0][0].parameters).toBeUndefined();
    expect(shown).not.toHaveBeenCalled();
  });

  it("leaves a pooled login open, and rejects without the login's secret", async () => {
    const fake = fakeConnection(() => ({ error: sqlError(`JWT token '${TOKEN}' is invalid`, '08001', '390144') }));
    const pooled = pooledSnowflakeClient(fake.connection as never);
    await expect(pooled.ping()).rejects.toThrow('Query execution failed');
    await pooled.close();
    expect(fake.destroy).not.toHaveBeenCalled();

    const { client } = await clientFor(() => ({ error: sqlError(`JWT token '${TOKEN}' is invalid`, '08001', '390144') }));
    const error = (await (client as SnowflakeClient).ping().catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("Query execution failed: JWT token '[redacted]' is invalid");
    expect(error.stack).not.toContain(TOKEN);
  });
});

describe('listTables and describeTable', () => {
  const objects = (sql: string) => {
    if (sql.startsWith('SHOW SEMANTIC VIEWS')) {
      return { rows: [{ database_name: 'ANALYTICS', schema_name: 'MARTS', name: 'REVENUE_SV' }] };
    }
    return {
      rows: [
        { database_name: 'ANALYTICS', schema_name: 'MARTS', name: 'FCT_ORDERS', kind: 'TABLE', rows: 42, comment: 'Orders. One row per order.' },
        { database_name: 'ANALYTICS', schema_name: 'MARTS', name: 'REVENUE_SV', kind: 'VIEW', rows: 0, comment: null },
        { database_name: 'ANALYTICS', schema_name: 'MARTS', name: 'MV', kind: 'MATERIALIZED_VIEW', rows: 0 },
      ],
    };
  };

  it("lists the connection's database as list_tables does, semantic views marked", async () => {
    const { client, execute } = await clientFor(objects);
    const tables = await client.listTables();
    expect(execute.mock.calls.map((c) => c[0].sqlText)).toEqual(['SHOW OBJECTS IN DATABASE', 'SHOW SEMANTIC VIEWS IN DATABASE']);
    expect(tables).toEqual([
      { catalog: 'ANALYTICS', schema: 'MARTS', name: 'FCT_ORDERS', kind: 'TABLE', engineKind: 'TABLE', rowEstimate: 42, description: 'Orders.' },
      { catalog: 'ANALYTICS', schema: 'MARTS', name: 'REVENUE_SV', kind: 'SEMANTIC_VIEW', engineKind: 'SEMANTIC_VIEW', rowEstimate: null, description: null },
      { catalog: 'ANALYTICS', schema: 'MARTS', name: 'MV', kind: 'MATERIALIZED_VIEW', engineKind: 'MATERIALIZED_VIEW', rowEstimate: null, description: null },
    ]);
  });

  it('lists each schema by its exact name, with the pattern on names and descriptions', async () => {
    const { client, execute } = await clientFor(objects);
    const tables = await client.listTables({ schemas: ['MARTS', 'Mixed Case'], pattern: '%order%' });
    expect(execute.mock.calls.map((c) => c[0].sqlText)).toContain('SHOW OBJECTS IN SCHEMA "Mixed Case"');
    expect(execute.mock.calls.map((c) => c[0].sqlText)).toContain('SHOW OBJECTS IN SCHEMA "MARTS"');
    expect(tables.map((t) => t.name)).toEqual(['FCT_ORDERS', 'FCT_ORDERS']);
  });

  // A SHOW returns at most 10,000 rows and drops the rest without an error.
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ database_name: 'ANALYTICS', schema_name: 'MARTS', name: `T${String(i).padStart(5, '0')}`, kind: 'TABLE', rows: 1 }));
  /** SHOW OBJECTS over `all` as Snowflake answers it: 10,000 rows at most, in name order; with FROM, from that name on (`inclusive`) or after it. */
  const paged = (all: ReturnType<typeof many>, { inclusive = false } = {}) => (sql: string) => {
    if (sql.startsWith('SHOW SEMANTIC VIEWS')) return { rows: [] };
    const from = /LIMIT 10000 FROM '([^']*)'$/.exec(sql)?.[1];
    const rest = from === undefined ? all : all.filter((r) => (inclusive ? r.name >= from : r.name > from));
    return { rows: rest.slice(0, 10_000) };
  };
  /** clientFor's client as the SnowflakeClient it is, for listTablesChecked and sqlSchema. */
  const snowflakeClientFor = async (answer: Parameters<typeof fakeConnection>[0]) => {
    const fake = await clientFor(answer);
    return { ...fake, client: fake.client as SnowflakeClient };
  };
  const shows = (execute: ReturnType<typeof fakeConnection>['execute']) => execute.mock.calls.map((c) => c[0].sqlText).filter((sql) => sql.startsWith('SHOW OBJECTS'));

  it.each([
    ['after it', false],
    ['at it, the name repeated', true],
  ])("reads a schema past SHOW's 10,000 rows with LIMIT … FROM the last name, the next page starting %s", async (_label, inclusive) => {
    const { client, execute } = await snowflakeClientFor(paged(many(10_005), { inclusive }));
    const tables = await client.listTables({ sqlSchema: 'marts' });
    expect(shows(execute)).toEqual(['SHOW OBJECTS IN SCHEMA marts', "SHOW OBJECTS IN SCHEMA marts LIMIT 10000 FROM 'T09999'"]);
    expect(tables).toHaveLength(10_005);
    expect(new Set(tables.map((t) => t.name)).size).toBe(10_005);
    expect(tables.at(-1)).toMatchObject({ schema: 'MARTS', name: 'T10004' });
    expect(await client.listTablesChecked({ schemas: ['MARTS'] })).toMatchObject({ tables: { length: 10_005 }, cut: [] });
  });

  it.each([
    ['exactly 10,000 objects', paged(many(10_000))],
    // FROM applied to the 10,000 rows SHOW keeps, not to the schema: the next page is empty though 12,000 exist.
    ['12,000 objects, Snowflake keeping to its first 10,000 ahead of FROM', paged(many(12_000).slice(0, 10_000))],
  ])('stops at an empty page after a full one, saying the schema may have more: %s', async (_label, answer) => {
    const { client, execute } = await snowflakeClientFor(answer);
    const { tables, cut } = await client.listTablesChecked({ schemas: ['MARTS'] });
    expect(shows(execute)).toHaveLength(2);
    expect(tables).toHaveLength(10_000);
    expect(cut).toEqual([
      'SHOW OBJECTS IN SCHEMA "MARTS" may have more objects than the 10,000 read: objects past them are not listed, so one missing here may still exist. Describe it by name instead.',
    ]);
  });

  it("says the database's listing hit SHOW's 10,000 rows: its rows go by schema first, so it isn't paged by name", async () => {
    const { client, execute } = await snowflakeClientFor(paged(many(12_000)));
    const { tables, cut } = await client.listTablesChecked();
    expect(shows(execute)).toEqual(['SHOW OBJECTS IN DATABASE']);
    expect(tables).toHaveLength(10_000);
    expect(cut).toEqual([
      'SHOW OBJECTS IN DATABASE returned 10,000 objects, the most Snowflake returns for a SHOW: objects past them are not listed, so one missing here may still exist. Pass schema to list one schema in full.',
    ]);
  });

  it('reads at most 5 pages of a schema, and says it may have more', async () => {
    const { client, execute } = await snowflakeClientFor(paged(many(60_000)));
    const { tables, cut } = await client.listTablesChecked({ schemas: ['MARTS'] });
    expect(shows(execute)).toHaveLength(5);
    expect(tables).toHaveLength(50_000);
    expect(cut).toEqual([
      'SHOW OBJECTS IN SCHEMA "MARTS" may have more objects than the 50,000 read: objects past them are not listed, so one missing here may still exist. Describe it by name instead.',
    ]);
  });

  it('stops, saying so, when a full page brings nothing new rather than repeating it', async () => {
    const all = many(20_000);
    const { client, execute } = await snowflakeClientFor((sql) => (sql.startsWith('SHOW SEMANTIC VIEWS') ? { rows: [] } : { rows: all.slice(0, 10_000) }));
    const { tables, cut } = await client.listTablesChecked({ schemas: ['MARTS'] });
    expect(shows(execute)).toHaveLength(2);
    expect(tables).toHaveLength(10_000);
    expect(cut).toEqual([expect.stringMatching(/^SHOW OBJECTS IN SCHEMA "MARTS" may have more objects than the 10,000 read/)]);
  });

  it('gives the pages one deadline, counted from the first: a later page out of time cancels, and the rows read are said to be cut', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fake = fakeConnection((sql) => (sql.includes(' FROM ') ? { hang: true } : paged(many(10_005))(sql)));
      // The first page answers after 20s, leaving the next one 10s of the 30s.
      const slow = {
        ...fake.connection,
        execute: (o: ExecuteOptions) =>
          fake.connection.execute(o.sqlText === 'SHOW OBJECTS IN SCHEMA "MARTS"' ? { ...o, complete: (err, stmt, rows) => void setTimeout(() => o.complete(err, stmt, rows), 20_000) } : o),
      };
      const running = pooledSnowflakeClient(slow as never).listTablesChecked({ schemas: ['MARTS'] }, { timeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(shows(fake.execute)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fake.cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const { tables, cut } = await running;
      expect(fake.cancel).toHaveBeenCalledOnce();
      expect(tables).toHaveLength(10_000);
      expect(cut).toEqual([expect.stringMatching(/^SHOW OBJECTS IN SCHEMA "MARTS" may have more objects than the 10,000 read/)]);
      expect(warn).toHaveBeenCalledWith('[snowflake] SHOW OBJECTS IN SCHEMA "MARTS": page 2 failed (timeout); listing the 10000 objects read as possibly cut');
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  // Snowflake refusing LIMIT … FROM, or a later page failing any other way, mustn't turn a listing cut at 10,000 into none.
  it.each([
    ['Snowflake refusing the paged SHOW', sqlError(`SQL compilation error: syntax error line 1 at position 30 unexpected 'FROM' ${TOKEN}`, '42000', '001003'), 'SQLSTATE 42000'],
    ['an error without a code', new Error(`socket hang up ${TOKEN}`), 'no code'],
  ])('keeps the rows read when a later page fails, said to be cut, and logs only the code: %s', async (_label, error, code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { client, execute } = await snowflakeClientFor((sql) => (sql.includes(' FROM ') ? { error } : paged(many(10_005))(sql)));
      const { tables, cut } = await client.listTablesChecked({ sqlSchema: 'marts' });
      expect(shows(execute)).toEqual(['SHOW OBJECTS IN SCHEMA marts', "SHOW OBJECTS IN SCHEMA marts LIMIT 10000 FROM 'T09999'"]);
      expect(tables).toHaveLength(10_000);
      expect(cut).toEqual([
        'SHOW OBJECTS IN SCHEMA marts may have more objects than the 10,000 read: objects past them are not listed, so one missing here may still exist. Describe it by name instead.',
      ]);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(`[snowflake] SHOW OBJECTS IN SCHEMA marts: page 2 failed (${code}); listing the 10000 objects read as possibly cut`);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    } finally {
      warn.mockRestore();
    }
  });

  it('still fails a listing whose first page fails', async () => {
    const { client } = await snowflakeClientFor((sql) => (sql.startsWith('SHOW OBJECTS') ? { error: sqlError('Schema does not exist', '02000') } : { rows: [] }));
    await expect(client.listTablesChecked({ schemas: ['MARTS'] })).rejects.toThrow('Query execution failed: Schema does not exist');
  });

  it('stops with the run when its signal aborts during a later page', async () => {
    const fake = fakeConnection((sql) => (sql.includes(' FROM ') ? { hang: true } : paged(many(10_005))(sql)));
    const controller = new AbortController();
    const running = pooledSnowflakeClient(fake.connection as never).listTablesChecked({ schemas: ['MARTS'] }, { timeoutMs: 60_000, signal: controller.signal });
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.cancel).toHaveBeenCalledOnce();
  });

  describe('listSchemas', () => {
    const schemaRows = [
      { database_name: 'ANALYTICS', name: 'INFORMATION_SCHEMA' },
      { database_name: 'ANALYTICS', name: 'MARTS' },
      { database_name: 'ANALYTICS', name: 'Mixed "Case"' },
      { database_name: 'ANALYTICS', name: 'STAGING' },
    ];
    const object = (schema_name: string, name: string, kind = 'TABLE') => ({ database_name: 'ANALYTICS', schema_name, name, kind, rows: 1 });

    it("lists the connection database's schemas, configured or not, counting what listTables lists, from SHOWs only", async () => {
      const { client, execute } = await clientFor((sql) => {
        if (sql === 'SHOW SCHEMAS IN DATABASE') return { rows: schemaRows };
        return { rows: [object('INFORMATION_SCHEMA', 'TABLES', 'VIEW'), object('MARTS', 'FCT_ORDERS'), object('MARTS', 'V_REVENUE', 'VIEW'), object('Mixed "Case"', 'T')] };
      });
      expect(await client.listSchemas()).toEqual({ schemas: [
        { catalog: 'ANALYTICS', name: 'MARTS', tableCount: 2 },
        { catalog: 'ANALYTICS', name: 'Mixed "Case"', tableCount: 1 },
        { catalog: 'ANALYTICS', name: 'STAGING', tableCount: 0 },
      ], complete: true });
      expect(execute.mock.calls.map((c) => c[0].sqlText)).toEqual(['SHOW SCHEMAS IN DATABASE', 'SHOW OBJECTS IN DATABASE']);
    });

    it("counts schema by schema, paged, when the database's listing fills a SHOW", async () => {
      const { client, execute } = await snowflakeClientFor((sql) => {
        if (sql === 'SHOW SCHEMAS IN DATABASE') return { rows: schemaRows };
        if (sql.startsWith('SHOW OBJECTS IN SCHEMA "MARTS"')) return paged(many(10_005))(sql);
        if (sql === 'SHOW OBJECTS IN SCHEMA "Mixed ""Case"""') return { rows: [object('Mixed "Case"', 'T')] };
        if (sql === 'SHOW OBJECTS IN DATABASE') return { rows: many(10_000) };
        return { rows: [] };
      });
      expect(await client.listSchemas()).toEqual({ schemas: [
        { catalog: 'ANALYTICS', name: 'MARTS', tableCount: 10_005 },
        { catalog: 'ANALYTICS', name: 'Mixed "Case"', tableCount: 1 },
        { catalog: 'ANALYTICS', name: 'STAGING', tableCount: 0 },
      ], complete: true });
      expect(shows(execute).sort()).toEqual([
        'SHOW OBJECTS IN DATABASE',
        'SHOW OBJECTS IN SCHEMA "MARTS"',
        "SHOW OBJECTS IN SCHEMA \"MARTS\" LIMIT 10000 FROM 'T09999'",
        'SHOW OBJECTS IN SCHEMA "Mixed ""Case"""',
        'SHOW OBJECTS IN SCHEMA "STAGING"',
      ]);
    });

    it("flags a schema's count as a lower bound past listTables' 5 pages, and only that one", async () => {
      const { client } = await snowflakeClientFor((sql) => {
        if (sql === 'SHOW SCHEMAS IN DATABASE') return { rows: schemaRows };
        if (sql.startsWith('SHOW OBJECTS IN SCHEMA "MARTS"')) return paged(many(60_000))(sql);
        if (sql === 'SHOW OBJECTS IN DATABASE') return { rows: many(10_000) };
        return { rows: [] };
      });
      expect(await client.listSchemas()).toEqual({
        schemas: [
          { catalog: 'ANALYTICS', name: 'MARTS', tableCount: 50_000, tableCountIsLowerBound: true },
          { catalog: 'ANALYTICS', name: 'Mixed "Case"', tableCount: 0 },
          { catalog: 'ANALYTICS', name: 'STAGING', tableCount: 0 },
        ],
        complete: true,
      });
    });

    it("says the list isn't complete when SHOW SCHEMAS returns SHOW's 10,000 rows", async () => {
      const full = Array.from({ length: 10_000 }, (_, i) => ({ database_name: 'ANALYTICS', name: `S${String(i).padStart(5, '0')}` }));
      const { client } = await clientFor((sql) => (sql === 'SHOW SCHEMAS IN DATABASE' ? { rows: full } : { rows: [object('S00000', 'T')] }));
      const { schemas, complete } = await client.listSchemas();
      expect(complete).toBe(false);
      expect(schemas).toHaveLength(10_000);
      expect(schemas[0]).toEqual({ catalog: 'ANALYTICS', name: 'S00000', tableCount: 1 });

      const { client: short } = await clientFor((sql) => (sql === 'SHOW SCHEMAS IN DATABASE' ? { rows: full.slice(1) } : { rows: [] }));
      expect((await short.listSchemas()).complete).toBe(true);
    });

    it('stops with the run when its signal aborts', async () => {
      const fake = fakeConnection((sql) => (sql === 'SHOW SCHEMAS IN DATABASE' ? { rows: schemaRows } : { hang: true }));
      const controller = new AbortController();
      const running = pooledSnowflakeClient(fake.connection as never).listSchemas({ timeoutMs: 60_000, signal: controller.signal });
      await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledTimes(2));
      controller.abort();
      await expect(running).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
      expect(fake.cancel).toHaveBeenCalledOnce();
    });
  });

  it('describes by exact, quoted names', async () => {
    const { client, execute } = await clientFor((sql) => {
      if (sql.startsWith('SHOW OBJECTS')) return { rows: [{ name: 'FCT_ORDERS', kind: 'TABLE', comment: 'Orders.' }] };
      return { rows: [{ name: 'ID', type: 'NUMBER(38,0)', 'null?': 'N', default: null, comment: 'Order id' }] };
    });
    const description = await client.describeTable({ catalog: 'ANALYTICS', schema: 'MARTS', name: 'FCT_ORDERS' });
    expect(execute.mock.calls.map((c) => c[0].sqlText)).toEqual([
      `SHOW OBJECTS LIKE 'FCT_ORDERS' IN SCHEMA "ANALYTICS"."MARTS"`,
      'DESCRIBE TABLE "ANALYTICS"."MARTS"."FCT_ORDERS"',
    ]);
    expect(description).toEqual({
      table: { catalog: 'ANALYTICS', schema: 'MARTS', name: 'FCT_ORDERS' },
      kind: 'TABLE',
      description: 'Orders.',
      columns: [{ name: 'ID', type: 'NUMBER(38,0)', nullable: false, defaultValue: null, comment: 'Order id' }],
    });
  });

  it('maps SHOW OBJECTS kinds', () => {
    expect(['TABLE', 'VIEW', 'MATERIALIZED_VIEW', 'EXTERNAL TABLE', 'SEMANTIC_VIEW', 'DYNAMIC_TABLE', undefined].map(snowflakeTableKind)).toEqual([
      'TABLE', 'VIEW', 'MATERIALIZED_VIEW', 'EXTERNAL_TABLE', 'SEMANTIC_VIEW', 'OTHER', 'OTHER',
    ]);
  });
});

describe('snapshot', () => {
  afterEach(() => vi.restoreAllMocks());

  // Acme's fixture warehouse behind a stand-in connection, as the SDK calls back for a non-streamed statement.
  // SHOW PARAMETERS answers the session's STATEMENT_TIMEOUT_IN_SECONDS (`statementTimeout`) apart; `shown` counts them.
  function acmeConnection({ statementTimeout = '172800' }: { statementTimeout?: string } = {}) {
    const { run, statements } = acmeWarehouse();
    const parameters: unknown[] = [];
    const shown = vi.fn();
    const execute = vi.fn((options: ExecuteOptions & { parameters?: unknown }) => {
      if (options.sqlText === SHOW_STATEMENT_TIMEOUT) {
        shown();
        queueMicrotask(() => options.complete(null, {}, [{ key: 'STATEMENT_TIMEOUT_IN_SECONDS', value: statementTimeout, default: '172800', level: '' }]));
        return { cancel: vi.fn() };
      }
      parameters.push(options.parameters);
      run(options.sqlText).then(
        (rows) => options.complete(null, {}, rows),
        (error: Error) => options.complete(error),
      );
      return { cancel: vi.fn() };
    });
    return { connection: { execute, destroy: vi.fn((callback: () => void) => callback()) }, statements, parameters, shown };
  }

  // The lower of STATEMENT_TIMEOUT_SECONDS and the session's own, read once per connection.
  it.each([
    ['a lower limit the customer set wins', '30', 30],
    ['a higher one is capped at 60', '600', 60],
    ["none lower (0, Snowflake's 7 days) is 60", '0', 60],
  ])("caps each statement at the session's limit or 60s: %s", async (_case, theirs, expected) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = acmeConnection({ statementTimeout: theirs });
    await pooledSnowflakeClient(fake.connection as never).snapshot({ skipColumnsOf: skipsColumns });
    expect(fake.parameters.length).toBeGreaterThan(1);
    expect(fake.parameters).toEqual(fake.statements.map(() => ({ STATEMENT_TIMEOUT_IN_SECONDS: expected })));
    expect(fake.shown).toHaveBeenCalledOnce();
  });

  it("sends no limit when the session's can't be read, and asks again for each statement", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = acmeConnection({ statementTimeout: 'unreadable' });
    await pooledSnowflakeClient(fake.connection as never).snapshot({ skipColumnsOf: skipsColumns });
    expect(fake.parameters.length).toBeGreaterThan(1);
    expect(fake.parameters).toEqual(fake.statements.map(() => undefined));
    expect(fake.shown).toHaveBeenCalledTimes(fake.statements.length);
  });

  it("is the onboarding drafter's metadata, read through the client: the same statements and the same draft", async () => {
    // SEMANTIC_VIEW() is beyond the parser: the guard logs its fallback.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = acmeConnection();
    const { adapter } = adapterWith(fake.connection);
    const client = await adapter.connect(SETTINGS, { secret: TOKEN });
    const direct = acmeWarehouse();
    const expected = await collectWarehouseMetadata(direct.run, { skipColumnsOf: skipsColumns });

    const snapshot = await client.snapshot({ skipColumnsOf: skipsColumns });
    expect(snapshot).toEqual(expected);
    expect(draftFromMetadata(snapshot, null)).toEqual(draftFromMetadata(expected, null));
    expect(fake.statements).toEqual(direct.statements);
    // Each statement capped on Snowflake, leaving the session as it was.
    expect(fake.parameters).toEqual(fake.statements.map(() => ({ STATEMENT_TIMEOUT_IN_SECONDS: 60 })));
  });

  // Frozen before the other engines' snapshots were added; Snowflake's must not move.
  it("is unchanged: Acme's statements and snapshot match the golden", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fake = acmeConnection();
    const snapshot = await pooledSnowflakeClient(fake.connection as never).snapshot({ skipColumnsOf: skipsColumns });
    await expect(`${JSON.stringify({ statements: fake.statements, snapshot }, null, 2)}\n`).toMatchFileSnapshot('../__golden__/snowflake-snapshot-acme.json');
  });

  it('fails with the statement\'s error, as the drafter reports it', async () => {
    const execute = vi.fn((options: ExecuteOptions) => {
      queueMicrotask(() => options.complete(sqlError('insufficient privileges', '42501')));
      return { cancel: vi.fn() };
    });
    const connection = { execute };
    await expect(pooledSnowflakeClient(connection as never).snapshot()).rejects.toThrow('Query execution failed: insufficient privileges');
  });
});

// Every Snowflake caller is on the client's runQuery, listTables and describeTable.
describe('SnowflakeClient', () => {
  it("has no client.app: the app's previous queries (SnowflakeAppQueries) are gone", async () => {
    const client = pooledSnowflakeClient(fakeConnection(() => ({})).connection as never);
    expect('app' in client).toBe(false);
    expect(Object.keys(await import('./snowflake'))).not.toContain('SnowflakeAppQueries');
  });
});

// Catalog lookups under a deadline, cancelled on Snowflake as runQuery's are.
describe('catalog lookups under a deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The catalog lookups: the agent's list_tables and describe_table, and the adapter's own.
  const lookups: [string, (client: SnowflakeClient, deadline: QueryDeadline) => Promise<unknown>][] = [
    ['WarehouseClient.listTables', (k, d) => k.listTables({ schemas: ['MARTS'] }, d)],
    ['WarehouseClient.describeTable', (k, d) => k.describeTable({ schema: 'MARTS', name: 'DIM_USERS' }, d)],
    ['listTables by sqlSchema (list_tables)', (k, d) => k.listTables({ sqlSchema: 'marts' }, d)],
    ['describeTable by SqlTableName, counting (describe_table)', (k, d) => k.describeTable({ sql: 'MARTS.DIM_USERS' }, d, { rowCount: true })],
  ];

  it.each(lookups)('%s: cancels the statement at the deadline, and leaves no timer and the pooled connection open', async (_label, call) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = fakeConnection(() => ({ hang: true }));
    const running = call(pooledSnowflakeClient(fake.connection as never), { timeoutMs: 30_000 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fake.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const error = await running;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'timeout', message: 'Query timed out after 30s' });
    expect(queryErrorCode(error)).toBe('timeout');
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.destroy).not.toHaveBeenCalled();
  });

  it.each(lookups)('%s: cancels the statement when the signal aborts, and sends nothing once aborted', async (_label, call) => {
    const fake = fakeConnection(() => ({ hang: true }));
    const client = pooledSnowflakeClient(fake.connection as never);
    const controller = new AbortController();
    const running = call(client, { timeoutMs: 60_000, signal: controller.signal });
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    expect(fake.cancel).toHaveBeenCalledOnce();
    await expect(call(client, { timeoutMs: 60_000, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
    expect(fake.execute).toHaveBeenCalledOnce();
  });

  it("executeQuery (each lookup's statement): one that finishes in time stops its timer and its abort listener", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = fakeConnection(() => ({ columns: [{ name: 'N' }], rows: [{ N: 1 }] }));
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await executeQuery(fake.connection as never, 'SELECT ?', [1], { timeoutMs: 60_000, signal: controller.signal });
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    controller.abort();
    expect(fake.cancel).not.toHaveBeenCalled();
  });

  it('client.runQuery: stops the row stream of a statement that completed, which cancel no longer reaches', async () => {
    // The statement is done on Snowflake; its rows are still downloading.
    const rows = new Readable({ objectMode: true, read() {} });
    const cancel = vi.fn();
    const connection = {
      execute: vi.fn((options: ExecuteOptions) => {
        const stmt = { cancel, getNumRows: () => 1_000, getColumns: () => [], streamRows: () => rows };
        queueMicrotask(() => options.complete(null, stmt));
        return stmt;
      }),
    };
    const controller = new AbortController();
    const running = pooledSnowflakeClient(connection as never).runQuery('SELECT 1', { maxRows: 10, timeoutMs: 60_000, signal: controller.signal });
    await vi.waitFor(() => expect(rows.listenerCount('data')).toBe(1));
    controller.abort();
    await expect(running).rejects.toMatchObject({ reason: 'aborted' });
    expect(rows.destroyed).toBe(true);
  });

  it('keeps the SDK error, unchanged, for a statement that fails in time', async () => {
    const fake = fakeConnection(() => ({ error: sqlError("SQL compilation error: invalid identifier 'X'", '42000') }));
    const error = await executeQuery(fake.connection as never, 'SELECT x', [], { timeoutMs: 60_000 }).catch((e: unknown) => e);
    expect(queryErrorCode(error)).toBe('SQLSTATE 42000');
    expect(fake.cancel).not.toHaveBeenCalled();
  });
});

// A limit Snowflake enforces itself, for when this process dies before its timer fires.
describe('a server-side limit on every statement under a deadline', () => {
  const calls: [string, (connection: snowflake.Connection, timeoutMs: number) => Promise<unknown>][] = [
    ['client.runQuery (every query of the app on Snowflake)', (c, timeoutMs) => pooledSnowflakeClient(c).runQuery('SELECT 1', { maxRows: 5, timeoutMs })],
    ['executeQuery (catalog lookups)', (c, timeoutMs) => executeQuery(c, 'SELECT ?', [1], { timeoutMs })],
  ];
  const rows = () => ({ columns: [{ name: 'N' }], rows: [] });

  it.each(calls)('%s: sends STATEMENT_TIMEOUT_IN_SECONDS a little past the deadline, as a statement parameter', async (_label, call) => {
    const fake = fakeConnection(rows);
    await call(fake.connection as never, 110_000);
    expect(fake.execute).toHaveBeenCalledOnce();
    expect(fake.execute.mock.calls[0][0].parameters).toEqual({ STATEMENT_TIMEOUT_IN_SECONDS: 120 });
  });

  it.each(calls)('%s: never raises a lower limit the customer set', async (_label, call) => {
    const fake = fakeConnection(rows, { statementTimeout: '30' });
    await call(fake.connection as never, 110_000);
    expect(fake.execute.mock.calls[0][0].parameters).toEqual({ STATEMENT_TIMEOUT_IN_SECONDS: 30 });
  });

  it("reads the session's limit once per connection, and treats 0 (Snowflake's 7 days) as no lower limit", async () => {
    const fake = fakeConnection(rows, { statementTimeout: '0' });
    const client = pooledSnowflakeClient(fake.connection as never);
    await Promise.all([client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 1_000 }), executeQuery(fake.connection as never, 'SELECT 1', [], { timeoutMs: 30 * 60_000 })]);
    await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 1_000 });
    expect(fake.shown).toHaveBeenCalledOnce();
    expect(fake.execute.mock.calls.map(([o]) => o.parameters)).toEqual([
      { STATEMENT_TIMEOUT_IN_SECONDS: 11 },
      { STATEMENT_TIMEOUT_IN_SECONDS: 1_810 },
      { STATEMENT_TIMEOUT_IN_SECONDS: 11 },
    ]);
  });

  it("sends no limit when the session's can't be read, and asks again for the next statement", async () => {
    const fake = fakeConnection(rows, { statementTimeout: sqlError('insufficient privileges', '42501') });
    const client = pooledSnowflakeClient(fake.connection as never);
    await client.runQuery('SELECT 1', { maxRows: 1, timeoutMs: 1_000 });
    await executeQuery(fake.connection as never, 'SELECT 1', [], { timeoutMs: 1_000 });
    expect(fake.execute.mock.calls.map(([o]) => o.parameters)).toEqual([undefined, undefined]);
    expect(fake.shown).toHaveBeenCalledTimes(2);
  });

  // Each statement of a catalog lookup under the 'metadata' deadline.
  const lookups: [string, (client: SnowflakeClient, deadline: QueryDeadline) => Promise<unknown>][] = [
    ['WarehouseClient.listTables', (k, d) => k.listTables({ schemas: ['MARTS'] }, d)],
    ['WarehouseClient.describeTable', (k, d) => k.describeTable({ schema: 'MARTS', name: 'DIM_USERS' }, d)],
    ['listTables by sqlSchema (list_tables)', (k, d) => k.listTables({ sqlSchema: 'marts' }, d)],
    ['describeTable by SqlTableName, counting (describe_table)', (k, d) => k.describeTable({ sql: 'MARTS.DIM_USERS' }, d, { rowCount: true })],
  ];
  it.each(
    lookups.flatMap(([label, call]) => [
      [label, 'none lower (0)', '0', Math.ceil((QUERY_DEADLINES_MS.metadata + SERVER_TIMEOUT_MARGIN_MS) / 1000), call] as const,
      [label, 'a lower one the customer set wins', '30', 30, call] as const,
    ]),
  )("%s: sends the 'metadata' deadline's server-side limit on each statement: %s", async (_label, _case, theirs, expected, call) => {
    const fake = fakeConnection(rows, { statementTimeout: theirs });
    await call(pooledSnowflakeClient(fake.connection as never), queryDeadline('metadata')).catch(() => {});
    expect(fake.execute).toHaveBeenCalled();
    expect(fake.execute.mock.calls.map(([o]) => o.parameters)).toEqual(fake.execute.mock.calls.map(() => ({ STATEMENT_TIMEOUT_IN_SECONDS: expected })));
  });

  it('sends nothing, and reads nothing, without a deadline', async () => {
    const fake = fakeConnection(rows);
    await executeQuery(fake.connection as never, 'SELECT 1');
    expect(fake.shown).not.toHaveBeenCalled();
    expect(fake.execute.mock.calls[0][0].parameters).toBeUndefined();
  });
});

describe('pooledSnowflakeClient', () => {
  it('leaves the connection to the pool on close; a connected client destroys its own', async () => {
    const fake = fakeConnection(() => ({}));
    await pooledSnowflakeClient(fake.connection as never).close();
    expect(fake.destroy).not.toHaveBeenCalled();
    const { adapter } = adapterWith(fake.connection);
    await (await adapter.connect(SETTINGS, { secret: TOKEN })).close();
    expect(fake.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('test', () => {
  it('reports an empty secret by its reference, without signing in', async () => {
    const { adapter, createConnection } = adapterWith(fakeConnection(() => ({})).connection);
    const result = await adapter.test(SETTINGS, { secret: '' });
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ id: 'credentials', status: 'fail', message: 'the secret "secret:SNOWFLAKE_TOKEN" is empty or could not be read' });
    expect(createConnection).not.toHaveBeenCalled();
  });

  it("runs the app's checks on the resolved secret: a rejected token in plain words", async () => {
    const createConnection = vi.fn(async () => {
      throw new Error('Failed to connect to Snowflake: Incorrect username or password was specified.', {
        cause: Object.assign(new Error('Incorrect username or password was specified.'), { code: '390100' }),
      });
    });
    const result = await createSnowflakeAdapter({ createConnection }).test(SETTINGS, { secret: TOKEN });
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ token: TOKEN }), { timeout: 30_000 });
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ['credentials', 'pass'], ['connect', 'fail'], ['query', 'unknown'], ['warehouse', 'unknown'], ['database', 'unknown'], ['schemas', 'unknown'], ['readOnly', 'unknown'],
    ]);
    expect(result.checks[1].message).toBe('Authentication failed: Snowflake rejected the token for user "QUERY_NEW_USER".');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  describe('time budget', () => {
    afterEach(() => vi.useRealTimers());

    // Signs in and passes every check up to the grant walk, whose SHOW GRANTS never answers.
    function grantsHang() {
      return fakeConnection((sql) => {
        if (sql.startsWith('SELECT 1')) {
          return { rows: [{ OK: 1, ROLE: 'QUERY_NEW_READER', WAREHOUSE: 'QUERY_NEW_WH', DATABASE: 'ANALYTICS', SCHEMA: 'MARTS', SECONDARY_ROLES: '' }] };
        }
        if (sql.startsWith('SHOW WAREHOUSES')) return { rows: [{ name: 'QUERY_NEW_WH', state: 'STARTED' }] };
        if (sql.startsWith('SHOW TERSE SCHEMAS')) return { rows: [{ name: 'MARTS' }] };
        return { hang: true };
      }).connection;
    }

    async function settledAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
      let settled = false;
      void promise.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(ms);
      return settled;
    }

    it("ends the grant walk with the caller's timeoutMs, which is for the whole test", async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const testing = adapterWith(grantsHang()).adapter.test(SETTINGS, { secret: TOKEN }, { timeoutMs: 20_000 });
      expect(await settledAfter(testing, 20_000)).toBe(true);
      const readOnly = (await testing).checks.find((c) => c.id === 'readOnly');
      expect(readOnly).toMatchObject({ status: 'unknown' });
      expect(readOnly?.message).toContain("Grants couldn't all be read within 20s");
    });

    it('keeps the 90s grant walk when no timeoutMs is given', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const testing = adapterWith(grantsHang()).adapter.test(SETTINGS, { secret: TOKEN });
      expect(await settledAfter(testing, 89_000)).toBe(false);
      expect(await settledAfter(testing, 1_000)).toBe(true);
      expect((await testing).checks.find((c) => c.id === 'readOnly')?.message).toContain('within 90s');
    });
  });
});

describe('setupGuide', () => {
  it("grants the settings' names read-only access, quoting names Snowflake would fold", () => {
    const guide = snowflakeAdapter.setupGuide({ ...SETTINGS, schema: 'marts' });
    expect(guide).toContain('GRANT USAGE ON WAREHOUSE QUERY_NEW_WH TO ROLE QUERY_NEW_READER;');
    expect(guide).toContain('GRANT SELECT ON FUTURE VIEWS IN SCHEMA ANALYTICS."marts" TO ROLE QUERY_NEW_READER;');
    expect(guide).toContain('GRANT ROLE QUERY_NEW_READER TO USER QUERY_NEW_USER;');
    expect(guide).toContain('network policy');
    expect(snowflakeAdapter.setupGuide({})).toContain('GRANT USAGE ON SCHEMA <database>.<schema> TO ROLE QUERY_NEW_READER;');
  });
});

describe('snowflakeValueToJson', () => {
  const column = (type: string, scale = 0) => ({ getType: () => type, getScale: () => scale });

  it('keeps NUMBER exact: a number when it round-trips, else its text', () => {
    expect(snowflakeValueToJson('9007199254740993', column('fixed'))).toBe('9007199254740993');
    expect(snowflakeValueToJson('42', column('fixed'))).toBe(42);
    expect(snowflakeValueToJson('0.10000000000000000001', column('fixed', 20))).toBe('0.10000000000000000001');
    expect(snowflakeValueToJson('NaN', column('real'))).toBe('NaN');
    expect(snowflakeValueToJson('text', column('text'))).toBe('text');
    expect(snowflakeValueToJson(null, column('fixed'))).toBeNull();
  });

  it("reads the SDK's 'NULL' text as null for types it hands over as text, and keeps it in a text column", () => {
    for (const type of ['fixed', 'real', 'date', 'time', 'timestamp_ltz', 'timestamp_ntz', 'timestamp_tz']) {
      expect(snowflakeValueToJson('NULL', column(type, 2))).toBeNull();
    }
    expect(snowflakeValueToJson('NULL', column('text'))).toBe('NULL');
  });

  // The pinned SDK's own Column, extracting a SQL NULL as runQuery's stream does (row_stream.js:
  // as text when fetchAsString names the type's native type). Types it doesn't know (GEOGRAPHY,
  // VECTOR, DECFLOAT, ...) take its text path, as VARCHAR does.
  const SQL_TYPES = [
    'text', 'binary', 'boolean', 'fixed', 'real', 'date', 'time', 'timestamp_ltz', 'timestamp_ntz', 'timestamp_tz',
    'variant', 'object', 'array', 'map', 'geography', 'geometry', 'vector', 'decfloat',
  ];
  it.each(SQL_TYPES)('reads a NULL %s from the SDK as null', (type) => {
    const sdkColumn = new SdkColumn({
      columnMetadata: { name: 'C', type, nullable: true, scale: 2, precision: 38 },
      index: 0,
      statementParameters: { BINARY_OUTPUT_FORMAT: 'HEX' },
      resultVersion: '1',
      onPrecisionLoss: () => {},
      onNonJsonCompliantVariant: () => {},
    }) as unknown as { _getRowValue(row: object): unknown; _getRowValueAsString(row: object): unknown };
    const row = { values: [null], _arrayProcessedColumns: [] };
    const asString = ['NUMBER', 'DATE'].includes(toNativeType(type));
    const value = asString ? sdkColumn._getRowValueAsString(row) : sdkColumn._getRowValue(row);
    expect(snowflakeValueToJson(value, column(type, 2))).toBeNull();
  });

  // The pinned SDK's own Column, parsing a structured value as runQuery's stream does
  // (fetchAsString doesn't cover ARRAY, OBJECT or MAP). Before: ['2026-01-02T03:04:05.000Z'] for the
  // TIMESTAMP_NTZ element and { getMidnightSeconds: null, ... } for the TIME one.
  const PARAMS = {
    TIMESTAMP_OUTPUT_FORMAT: 'YYYY-MM-DD HH24:MI:SS.FF3 TZHTZM',
    TIMESTAMP_NTZ_OUTPUT_FORMAT: 'YYYY-MM-DD HH24:MI:SS.FF3',
    TIME_OUTPUT_FORMAT: 'HH24:MI:SS',
    TIMEZONE: 'America/Los_Angeles',
    BINARY_OUTPUT_FORMAT: 'HEX',
  };
  const structured = (type: string, fields: object[], raw: string) => {
    const sdkColumn = new SdkColumn({
      columnMetadata: { name: 'C', type, nullable: true, scale: 0, precision: 0, fields },
      index: 0,
      statementParameters: PARAMS,
      resultVersion: '1',
      onPrecisionLoss: () => {},
      onNonJsonCompliantVariant: () => {},
    }) as unknown as { _getRowValue(row: object): unknown };
    return snowflakeValueToJson(sdkColumn._getRowValue({ values: [raw], _arrayProcessedColumns: [] }), column(type));
  };

  it("writes dates and times inside structured ARRAY, OBJECT and MAP values as the session's text, as scalar columns", () => {
    expect(structured('array', [{ type: 'timestamp_ntz', scale: 3 }], '["2026-01-02 03:04:05.000"]')).toEqual(['2026-01-02 03:04:05.000']);
    expect(structured('array', [{ type: 'timestamp_ltz', scale: 3 }], '["2026-01-02 03:04:05.000 -0800"]')).toEqual(['2026-01-02 03:04:05.000 -0800']);
    expect(structured('array', [{ type: 'time', scale: 0 }], '["03:04:05"]')).toEqual(['03:04:05']);
    expect(
      structured(
        'object',
        [{ name: 'at', type: 'timestamp_ntz', scale: 3 }, { name: 't', type: 'time', scale: 0 }, { name: 'n', type: 'fixed', scale: 0 }, { name: 'b', type: 'binary' }],
        '{"at":"2026-01-02 03:04:05.000","t":"03:04:05","n":"7","b":"0AFF"}',
      ),
    ).toEqual({ at: '2026-01-02 03:04:05.000', t: '03:04:05', n: 7, b: [10, 255] });
    expect(structured('map', [{ type: 'text' }, { type: 'time', scale: 0 }], '{"k":"03:04:05"}')).toEqual({ k: '03:04:05' });
    expect(
      structured('array', [{ type: 'array', fields: [{ type: 'timestamp_ntz', scale: 3 }] }], '[["2026-01-02 03:04:05.000"]]'),
    ).toEqual([['2026-01-02 03:04:05.000']]);
  });
});

// Snowflake's own STATEMENT_TIMEOUT_IN_SECONDS stopping the statement reads as a timeout on every path.
describe("Snowflake's statement timeout (000630)", () => {
  const timedOut = () => ({ error: sqlError('Statement reached its statement or warehouse timeout of 60 second(s) and was canceled.', '57014', '000630') });

  it.each([
    ['runQuery (run_sql, the artifact query route)', async () => (await clientFor(timedOut)).client.runQuery('SELECT 1', { maxRows: 2, timeoutMs: 10_000 })],
    ['executeQuery (catalog lookups)', async () => executeQuery(fakeConnection(timedOut).connection as never, 'SELECT ?', [1], { timeoutMs: 60_000 })],
  ])('%s fails with a QueryTimeoutError that says where the limit came from', async (_path, run) => {
    const error = await run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'timeout', message: "Query timed out after 60s at Snowflake's STATEMENT_TIMEOUT_IN_SECONDS" });
    expect(snowflakeErrorCode(error)).toBe('timeout');
    expect(isSnowflakeInputError(error)).toBe(false);
  });
});

describe('QueryTimeoutError', () => {
  it('is one class across adapters, so callers can tell a timeout whichever engine ran the query', () => {
    for (const TimeoutError of [PostgresTimeoutError, MySqlTimeoutError, BigQueryTimeoutError, ClickHouseTimeoutError]) {
      expect(TimeoutError).toBe(QueryTimeoutError);
    }
    const databricks = new DatabricksTimeoutError('timeout', 2_500, 'PENDING');
    expect(databricks).toBeInstanceOf(QueryTimeoutError);
    expect(databricks).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', lastState: 'PENDING' });
    expect(databricks.message).toMatch(/^Query timed out after 2\.5s while the SQL warehouse was starting/);
    expect(new DatabricksTimeoutError('aborted', 2_500, 'PENDING').message).toBe('Query cancelled');
    expect(new QueryTimeoutError('timeout', 800, { cause: 'x' })).toMatchObject({ message: 'Query timed out after 800ms', cause: 'x' });
    expect('cause' in new QueryTimeoutError('aborted', 800)).toBe(false);
  });
});
