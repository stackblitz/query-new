import { EventEmitter } from 'node:events';
import net, { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { createServer as createMysqlServer, type FieldPacket } from 'mysql2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { DeadlineError } from '../checks';
import { QUERY_DEADLINES_MS, queryDeadline } from '../deadlines';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import {
  createMysqlAdapter,
  describeMysqlConnectError,
  findGrantProblems,
  isMysqlInputError,
  mysqlAdapter,
  mysqlConnectionOptions,
  mysqlDatetimeToJson,
  mysqlErrorCode,
  mysqlKillQuery,
  MysqlSettingsSchema,
  parseGrantLine,
  parseJsonText,
  QueryTimeoutError,
  type MysqlConnection,
  type MysqlSettings,
  type MysqlStatement,
} from './mysql';

// Offline: a fake connection records every statement and answers from a
// handler, and mysql2's own protocol server (in this process) stands in for
// MySQL where the real driver's parsing matters. Nothing here ran against a
// real MySQL or MariaDB: mysql.db.test.ts does, opt-in.

const PASSWORD = 'pw-never-shown-0451';
const SECRETS = { password: PASSWORD };
const RUN = { maxRows: 10, timeoutMs: 5000 };

function settings(overrides: Record<string, unknown> = {}): MysqlSettings {
  return MysqlSettingsSchema.parse({
    host: 'db.example.com',
    databases: ['app'],
    user: 'qn_reader',
    ssl: { mode: 'disable' },
    auth: { mode: 'password', secretRef: 'secret:MYSQL_PASSWORD' },
    ...overrides,
  });
}

/** Column metadata as mysql2 reports it. */
function field(name: string, columnType: number, extra: { extendedFormat?: string } = {}): FieldPacket {
  return { name, columnType, ...extra } as unknown as FieldPacket;
}

interface Answer {
  /** Objects keyed by name, or arrays (for same-named columns). */
  rows?: (Record<string, unknown> | unknown[])[];
  fields?: FieldPacket[];
}

type Handler = (sql: string, values: unknown[] | undefined) => Answer | Promise<Answer> | undefined;

interface Sent {
  sql: string;
  values?: unknown[];
  via: 'query' | 'execute';
}

/**
 * Answers the transaction's own statements (and KILL QUERY, unless `killHangs`) with OK; everything else goes to `handler`.
 * The read of the session's own time limit answers `sessionLimit` (default 0, none), counted in `shown`, not in `sent`.
 */
class FakeConnection extends EventEmitter implements MysqlConnection {
  readonly sent: Sent[] = [];
  shown = 0;
  threadId = 77;
  ended = false;
  destroyed = false;
  constructor(
    private readonly handler: Handler = () => undefined,
    private readonly options: { killHangs?: boolean; sessionLimit?: unknown } = {},
  ) {
    super();
  }
  query(statement: MysqlStatement) {
    return this.answer({ sql: sqlText(statement), via: 'query' }, statement);
  }
  execute(statement: MysqlStatement, values: unknown[]) {
    return this.answer({ sql: sqlText(statement), values, via: 'execute' }, statement);
  }
  private async answer(sent: Sent, statement: MysqlStatement): Promise<[unknown, FieldPacket[] | undefined]> {
    if (/^SELECT @@SESSION\.max_(execution|statement)_time AS `limit`$/.test(sent.sql)) {
      this.shown++;
      return [[{ limit: 'sessionLimit' in this.options ? this.options.sessionLimit : '0' }], undefined];
    }
    this.sent.push(sent);
    if (this.destroyed) throw Object.assign(new Error("Can't add new command when connection is in closed state"), { code: 'PROTOCOL_CONNECTION_LOST' });
    if (/^KILL QUERY/.test(sent.sql) && this.options.killHangs) return new Promise(() => {});
    if (/^(START TRANSACTION|SET SESSION|ROLLBACK|KILL QUERY)/.test(sent.sql)) return [{ affectedRows: 0 }, undefined];
    const answer = (await this.handler(sent.sql, sent.values)) ?? {};
    const fields = answer.fields ?? [];
    const asArray = typeof statement !== 'string' && statement.rowsAsArray;
    // As mysql2 does: rowsAsArray gives each row's values in column order.
    const rows = (answer.rows ?? []).map((row) => (asArray && !Array.isArray(row) ? fields.map((f) => row[f.name]) : row));
    return [rows, fields];
  }
  async end() {
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
  }
}

const sqlText = (statement: MysqlStatement) => (typeof statement === 'string' ? statement : statement.sql);

/** The adapter on fake connections: the first runs the calls, later ones (KILL QUERY) answer OK. */
function fakeAdapter(handler?: Handler, { sessionLimit, ...options }: { timeoutGraceMs?: number; sessionLimit?: unknown } = {}) {
  const connections: FakeConnection[] = [];
  const opened: unknown[] = [];
  const adapter = createMysqlAdapter({
    hostGuard: ANY_HOST,
    ...options,
    connect: async (config) => {
      opened.push(config);
      const connection = new FakeConnection(connections.length === 0 ? handler : undefined, sessionLimit === undefined ? {} : { sessionLimit });
      connections.push(connection);
      return connection;
    },
  });
  return { adapter, connections, opened };
}

async function fakeClient(handler?: Handler, overrides: Record<string, unknown> = {}, options: { timeoutGraceMs?: number; sessionLimit?: unknown } = {}) {
  const fake = fakeAdapter(handler, options);
  const client = await fake.adapter.connect(settings(overrides), SECRETS);
  return { ...fake, client, main: fake.connections[0] };
}

/** The SQL the main connection received, transaction statements included. */
const sqlOf = (connection: FakeConnection) => connection.sent.map((s) => s.sql);

const serverError = (errno: number, sqlState: string, code: string, message = 'server message') =>
  Object.assign(new Error(message), { errno, sqlState, code });

describe('settings', () => {
  it('fills in the defaults', () => {
    const parsed = MysqlSettingsSchema.parse({
      host: 'db.example.com',
      databases: ['app'],
      user: 'qn_reader',
      auth: { mode: 'password', secretRef: 'secret:MYSQL_PASSWORD' },
    });
    expect(parsed).toMatchObject({ flavor: 'mysql', port: 3306, ssl: { mode: 'verify-full' } });
  });

  it.each([
    ['no databases', { databases: [] }],
    ['an unknown flavor', { flavor: 'percona' }],
    ['an unknown field', { database: 'app' }],
    ['an inline password', { auth: { mode: 'password', secretRef: 'hunter2' } }],
    // The host is the config's choice: a deployment env var must never be sent there as a password.
    ['an env: password ref', { auth: { mode: 'password', secretRef: 'env:SNOWFLAKE_TOKEN' } }],
    ['a CA without verify-full', { ssl: { mode: 'require', caRef: 'secret:MYSQL_CA' } }],
    ['a port out of range', { port: 0 }],
  ])('refuses %s', (_, overrides) => {
    expect(() => settings(overrides)).toThrow();
  });

  it('names its secrets by role', () => {
    expect(mysqlAdapter.secretRefs(settings())).toEqual({ password: 'secret:MYSQL_PASSWORD' });
    expect(mysqlAdapter.secretRefs(settings({ ssl: { mode: 'verify-full', caRef: 'secret:MYSQL_CA' } }))).toEqual({
      password: 'secret:MYSQL_PASSWORD',
      ca: 'secret:MYSQL_CA',
    });
  });

  it('builds the mysql2 options: exact values, one statement per call, TLS by mode', () => {
    const base = { host: 'db.example.com', port: 3306, database: 'app', user: 'u', password: 'p', connectTimeoutMs: 1000 };
    const options = mysqlConnectionOptions({ ...base, ssl: { mode: 'disable' } });
    expect(options).toMatchObject({
      database: 'app',
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      // JSON as text, parsed once by the adapter: mysql2's own parse would make a JSON string scalar look like JSON text.
      jsonStrings: true,
      decimalNumbers: false,
      timezone: 'Z',
      charset: 'utf8mb4',
      connectTimeout: 1000,
    });
    expect(options.ssl).toBeUndefined();
    expect(mysqlConnectionOptions({ ...base, ssl: { mode: 'require' } }).ssl).toEqual({ rejectUnauthorized: false });
    // Without verifyIdentity, mysql2 accepts a valid certificate for any host.
    expect(mysqlConnectionOptions({ ...base, ssl: { mode: 'verify-full', ca: 'PEM' } }).ssl).toEqual({
      rejectUnauthorized: true,
      verifyIdentity: true,
      ca: 'PEM',
    });
  });

  it("dials through the host policy's lookup with mysql2's own socket defaults (no delay, keep-alive)", () => {
    const base = { host: 'db.example.com', port: 3306, database: 'app', user: 'u', password: 'p', connectTimeoutMs: 1000, ssl: { mode: 'disable' as const } };
    expect(mysqlConnectionOptions(base).stream).toBeUndefined();
    const socket = new net.Socket();
    const dial = vi.spyOn(net, 'connect').mockReturnValue(socket);
    try {
      const lookup: net.LookupFunction = () => {};
      const stream = mysqlConnectionOptions({ ...base, lookup }).stream as () => net.Socket;
      expect(stream()).toBe(socket);
      // mysql2 turns keep-alive on by default (enableKeepAlive), but only on a socket it dials itself.
      expect(dial).toHaveBeenCalledWith({ host: 'db.example.com', port: 3306, lookup, noDelay: true, keepAlive: true });
    } finally {
      dial.mockRestore();
      socket.destroy();
    }
  });

  it('connects to the first database', async () => {
    const { opened } = await fakeClient(undefined, { databases: ['app', 'billing'] });
    expect(opened[0]).toMatchObject({ database: 'app', user: 'qn_reader', password: PASSWORD });
  });
});

describe('runQuery', () => {
  it.each([
    ['a write', 'DELETE FROM orders'],
    ['two statements', 'SELECT 1; SELECT 2'],
    ['a statement hidden after a # comment', 'SELECT 1 #\n; DELETE FROM orders'],
    ['a write in an executable comment', 'SELECT 1 /*! ; DELETE FROM orders */'],
    ['INTO OUTFILE', "SELECT * FROM orders INTO OUTFILE '/tmp/x'"],
    ['LOAD_FILE', "SELECT LOAD_FILE('/etc/passwd')"],
    ['SET (the time limit escape)', 'SET SESSION max_execution_time = 0'],
    ['a row lock', 'SELECT * FROM orders FOR UPDATE'],
  ])('refuses %s before anything reaches the server', async (_, sql) => {
    const { client, main, connections } = await fakeClient();
    const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect(main.sent).toEqual([]);
    expect(connections).toHaveLength(1);
    expect(mysqlAdapter.errorCode(error)).toBe('refused');
    expect(mysqlAdapter.isInputError(error)).toBe(true);
  });

  it('runs each call as START TRANSACTION READ ONLY, the time limit, the capped query, ROLLBACK', async () => {
    const { client, main } = await fakeClient(() => ({ rows: [{ id: 1 }], fields: [field('id', 3)] }));
    const result = await client.runQuery('SELECT id FROM orders ORDER BY id', RUN);
    expect(result).toMatchObject({ columns: ['id'], rows: [{ id: 1 }], truncated: false });
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
    expect(main.sent).toEqual([
      { sql: 'START TRANSACTION READ ONLY', via: 'query' },
      { sql: "SET SESSION max_execution_time = 5000, time_zone = '+00:00'", via: 'query' },
      { sql: 'SELECT id FROM orders ORDER BY id\nLIMIT 11', via: 'query' },
      { sql: 'ROLLBACK', via: 'query' },
    ]);
  });

  it('sets max_statement_time in seconds on MariaDB', async () => {
    const { client, main } = await fakeClient(() => ({}), { flavor: 'mariadb' });
    await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 1500 });
    await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 1 });
    expect(sqlOf(main).filter((s) => s.startsWith('SET'))).toEqual([
      "SET SESSION max_statement_time = 1.5, time_zone = '+00:00'",
      "SET SESSION max_statement_time = 0.001, time_zone = '+00:00'",
    ]);
  });

  // SET SESSION outlasts the call, so the session's own limit is read once, before the first one.
  it.each([
    ['mysql', 'a lower one wins', '3000', "SET SESSION max_execution_time = 3000, time_zone = '+00:00'"],
    ['mysql', 'a higher one is lowered to the call', '60000', "SET SESSION max_execution_time = 5000, time_zone = '+00:00'"],
    ['mysql', 'none (0) is the call', '0', "SET SESSION max_execution_time = 5000, time_zone = '+00:00'"],
    ['mysql', "unreadable: the time zone only, theirs holds", null, "SET SESSION time_zone = '+00:00'"],
    ['mariadb', 'a lower one wins, in seconds', 2.5, "SET SESSION max_statement_time = 2.5, time_zone = '+00:00'"],
    ['mariadb', 'a higher one is lowered to the call', 600, "SET SESSION max_statement_time = 5, time_zone = '+00:00'"],
  ])("never raises the session's own time limit on %s: %s", async (flavor, _, sessionLimit, set) => {
    const { client, main } = await fakeClient(() => ({}), { flavor }, { sessionLimit });
    await client.runQuery('SELECT 1', RUN);
    await client.runQuery('SELECT 2', RUN);
    expect(main.shown).toBe(1);
    expect(sqlOf(main).filter((s) => s.startsWith('SET'))).toEqual([set, set]);
  });

  it("runs a connection's calls one after another, so a second call never lands in the first one's transaction", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { client, main } = await fakeClient(async (sql) => {
      if (sql.startsWith('SELECT 1')) await held;
      return {};
    });
    const first = client.runQuery('SELECT 1', RUN);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = client.runQuery('SELECT 2', RUN);
    const third = client.listTables();
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await Promise.all([first, second, third]);
    const limit = "SET SESSION max_execution_time = 5000, time_zone = '+00:00'";
    expect(sqlOf(main).map((s) => (s.startsWith('SELECT TABLE_SCHEMA') ? 'LIST' : s))).toEqual([
      'START TRANSACTION READ ONLY', limit, 'SELECT 1\nLIMIT 11', 'ROLLBACK',
      'START TRANSACTION READ ONLY', limit, 'SELECT 2\nLIMIT 11', 'ROLLBACK',
      'START TRANSACTION READ ONLY', "SET SESSION max_execution_time = 30000, time_zone = '+00:00'", 'LIST', 'ROLLBACK',
    ]);
  });

  it('caps rows at maxRows and says when there were more', async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));
    let answer = rows(11);
    const { client, main } = await fakeClient(() => ({ rows: answer, fields: [field('id', 3)] }));
    const capped = await client.runQuery('SELECT id FROM orders', RUN);
    expect(capped.rows).toHaveLength(10);
    expect(capped.rows[9]).toEqual({ id: 10 });
    expect(capped.truncated).toBe(true);

    answer = rows(10);
    expect((await client.runQuery('SELECT id FROM orders', RUN)).truncated).toBe(false);

    // Its own smaller LIMIT stays; a bigger plain one is lowered in place (no derived table, so
    // same-named columns can't hit ER 1060); a parameter gets wrapped.
    await client.runQuery('SELECT id FROM orders LIMIT 5', RUN);
    await client.runQuery('SELECT id FROM orders LIMIT 500', RUN);
    await client.runQuery('SELECT id FROM orders LIMIT ?', { ...RUN, params: [500] });
    // SHOW, DESCRIBE and EXPLAIN take no LIMIT, so they never reach the server uncapped.
    for (const sql of ['SHOW TABLES', 'DESCRIBE orders', 'EXPLAIN SELECT 1']) {
      await expect(client.runQuery(sql, RUN)).rejects.toThrow(SqlRefusedError);
    }
    const queries = main.sent.filter((s) => !/^(START|SET|ROLLBACK)/.test(s.sql)).map((s) => s.sql);
    expect(queries.slice(2)).toEqual([
      'SELECT id FROM orders LIMIT 5',
      'SELECT id FROM orders LIMIT 11',
      'SELECT * FROM (\nSELECT id FROM orders LIMIT ?\n) AS qn_row_limit\nLIMIT 11',
    ]);
  });

  it('binds positional parameters on the server, and refuses named or array ones before sending anything', async () => {
    const { client, main } = await fakeClient(() => ({ rows: [{ id: 3 }], fields: [field('id', 3)] }));
    await client.runQuery('SELECT id FROM orders WHERE id = ? AND region = ?', { ...RUN, params: [3, "EU' OR '1'='1"] });
    expect(main.sent[2]).toEqual({
      sql: 'SELECT id FROM orders WHERE id = ? AND region = ?\nLIMIT 11',
      values: [3, "EU' OR '1'='1"],
      via: 'execute',
    });
    const before = main.sent.length;
    await expect(client.runQuery('SELECT ?', { ...RUN, params: { id: 1 } })).rejects.toThrow(/positional parameters \(\?\) as an array/);
    await expect(client.runQuery('SELECT ?', { ...RUN, params: [[1, 2]] })).rejects.toThrow(/IN \(\?, \?, \.\.\.\)/);
    expect(main.sent).toHaveLength(before);
  });

  it('returns exact, JSON-safe values for every tricky type', async () => {
    const fields = [
      field('big_unsafe', 8), field('big_safe', 8), field('dec', 246), field('dec_huge', 246), field('dec_old', 0),
      field('d', 10), field('zero_d', 10), field('dt', 12), field('ts', 7), field('zero_ts', 7), field('t', 11), field('y', 13),
      field('bit1', 16), field('bit64', 16), field('j', 245), field('j_text', 245), field('maria_json', 252, { extendedFormat: 'json' }),
      field('blob', 252), field('txt', 253), field('geo', 255), field('vec', 242), field('f', 5), field('n', 3),
    ];
    const row = {
      big_unsafe: '9007199254740993', big_safe: '42', dec: '123.45', dec_huge: '12345678901234567890.123', dec_old: '1.10',
      d: '2024-01-15', zero_d: '0000-00-00', dt: '2024-01-15 23:30:00.123456', ts: '2024-01-15 23:30:00', zero_ts: '0000-00-00 00:00:00',
      t: '-838:59:59.5', y: 2024, bit1: Buffer.from([1]), bit64: Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      j: '{"k": [1, 2]}', j_text: '{"a":null}', maria_json: '[1,"x"]', blob: Buffer.from([1, 2]), txt: 'plain text',
      geo: { x: 1.5, y: -2 }, vec: new Float32Array([0.5, 1]), f: 1.25, n: null,
    };
    const { client } = await fakeClient(() => ({ rows: [row], fields }));
    const { rows, columns } = await client.runQuery('SELECT * FROM types', RUN);
    expect(columns).toEqual(fields.map((f) => f.name));
    expect(rows[0]).toEqual({
      big_unsafe: '9007199254740993',
      big_safe: 42,
      dec: 123.45,
      dec_huge: '12345678901234567890.123',
      dec_old: 1.1,
      d: '2024-01-15',
      zero_d: '0000-00-00',
      dt: '2024-01-15T23:30:00.123456',
      ts: '2024-01-15T23:30:00Z',
      zero_ts: '0000-00-00 00:00:00',
      t: '-838:59:59.5',
      y: 2024,
      bit1: 1,
      bit64: '18446744073709551615',
      j: { k: [1, 2] },
      j_text: { a: null },
      maria_json: [1, 'x'],
      blob: 'AQI=',
      txt: 'plain text',
      geo: { x: 1.5, y: -2 },
      vec: [0.5, 1],
      f: 1.25,
      n: null,
    });
    expect(JSON.parse(JSON.stringify(rows))).toEqual(rows);
  });

  it('parses JSON text once: a JSON string scalar stays a string, and numbers stay exact', async () => {
    const texts = [
      '"123"', '"null"', '"9007199254740993"', '9007199254740993', '12345678901234567890.125', '1.5', '-42', '1e3',
      '{"zip":"02134","n":9007199254740993,"s":"a \\" 9007199254740993","f":0.1,"a":[-9223372036854775808]}', 'null',
    ];
    const fields = texts.map((_, i) => field(`j${i}`, 245));
    const { client } = await fakeClient(() => ({ rows: [texts], fields }));
    const { rows } = await client.runQuery('SELECT j FROM docs', RUN);
    expect(Object.values(rows[0])).toEqual([
      '123', 'null', '9007199254740993', '9007199254740993', '12345678901234567890.125', 1.5, -42, 1000,
      { zip: '02134', n: '9007199254740993', s: 'a " 9007199254740993', f: 0.1, a: ['-9223372036854775808'] }, null,
    ]);
    expect(parseJsonText('not json')).toBe('not json');
  });

  it('keeps both values of same-named columns (SELECT a.id, b.id) under deduped names, in order', async () => {
    const { client } = await fakeClient(() => ({
      rows: [[1, 2, 'x', 3]],
      fields: [field('id', 3), field('id', 3), field('id_2', 253), field('id', 8)],
    }));
    const result = await client.runQuery('SELECT a.id, b.id, a.label AS id_2, c.id FROM a JOIN b ON a.k = b.k JOIN c ON c.k = a.k', RUN);
    expect(result.columns).toEqual(['id', 'id_3', 'id_2', 'id_4']);
    expect(result.rows).toEqual([{ id: 1, id_3: 2, id_2: 'x', id_4: 3 }]);
  });

  it('wraps server errors with the code on the cause, rolls back, and keeps the connection', async () => {
    const { client, main } = await fakeClient((sql) => {
      if (sql.startsWith('SELECT nope')) throw serverError(1054, '42S22', 'ER_BAD_FIELD_ERROR', "Unknown column 'nope' in 'field list'");
      return {};
    });
    const error = await client.runQuery('SELECT nope FROM orders', RUN).catch((e: unknown) => e);
    expect((error as Error).message).toBe("Query execution failed: Unknown column 'nope' in 'field list'");
    expect(((error as Error).cause as { errno: number }).errno).toBe(1054);
    expect(mysqlAdapter.errorCode(error)).toBe('SQLSTATE 42S22');
    // What query history records for it: the client's own code.
    expect(client.errorCode(error)).toBe('SQLSTATE 42S22');
    expect(mysqlAdapter.isInputError(error)).toBe(true);
    expect(sqlOf(main).at(-1)).toBe('ROLLBACK');
    await expect(client.runQuery('SELECT 1', RUN)).resolves.toMatchObject({ rows: [] });
  });

  it('never echoes the password from a driver message', async () => {
    const { client } = await fakeClient(() => {
      throw new Error(`odd failure mentioning ${PASSWORD}`);
    });
    const error = await client.runQuery('SELECT 1', RUN).catch((e: unknown) => e);
    expect((error as Error).message).toBe('Query execution failed: odd failure mentioning [redacted]');
  });

  it.each([
    ['MySQL', 'mysql', serverError(3024, 'HY000', 'ER_QUERY_TIMEOUT', 'Query execution was interrupted, maximum statement execution time exceeded')],
    ['MariaDB', 'mariadb', serverError(1969, '70100', 'ER_STATEMENT_TIMEOUT', 'Query execution was interrupted (max_statement_time exceeded)')],
  ])("reports %s's own time limit as a timeout and keeps the connection", async (_, flavor, serverTimeout) => {
    const { client, main, connections } = await fakeClient(
      () => {
        throw serverTimeout;
      },
      { flavor },
    );
    const error = await client.runQuery('SELECT 1', RUN).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 5s' });
    expect((error as Error).cause).toBe(serverTimeout);
    expect(mysqlAdapter.errorCode(error)).toBe('timeout');
    expect(mysqlAdapter.isInputError(error)).toBe(false);
    expect(sqlOf(main).at(-1)).toBe('ROLLBACK');
    expect(connections).toHaveLength(1);
    expect(main.destroyed).toBe(false);
  });

  it.each([
    ['MySQL', 'mysql', '2000', serverError(3024, 'HY000', 'ER_QUERY_TIMEOUT')],
    ['MariaDB', 'mariadb', 2, serverError(1969, '70100', 'ER_STATEMENT_TIMEOUT')],
  ])("names the session's lower time limit on %s when it is the one that fired", async (_, flavor, sessionLimit, serverTimeout) => {
    const { client } = await fakeClient(
      () => {
        throw serverTimeout;
      },
      { flavor },
      { sessionLimit },
    );
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toMatchObject({ reason: 'timeout', message: 'Query timed out after 2s' });
  });

  // A catalog lookup's 'metadata' deadline is set on the server too, never above the session's own.
  it.each([
    ['mysql', 'a lower one wins', '3000', "SET SESSION max_execution_time = 3000, time_zone = '+00:00'"],
    ['mysql', 'a higher one is lowered to the deadline', '600000', `SET SESSION max_execution_time = ${QUERY_DEADLINES_MS.metadata}, time_zone = '+00:00'`],
    ['mysql', 'none (0) is the deadline', '0', `SET SESSION max_execution_time = ${QUERY_DEADLINES_MS.metadata}, time_zone = '+00:00'`],
    ['mariadb', 'a lower one wins, in seconds', 2.5, "SET SESSION max_statement_time = 2.5, time_zone = '+00:00'"],
  ])("sets a catalog lookup's 'metadata' deadline as the server's limit on %s: %s", async (flavor, _, sessionLimit, set) => {
    const { client, main } = await fakeClient(() => ({}), { flavor }, { sessionLimit });
    await client.describeTable({ schema: 'app', name: 'orders' }, queryDeadline('metadata')).catch(() => {});
    expect(sqlOf(main).filter((s) => s.startsWith('SET'))).toEqual([set]);
  });

  it("names the session's lower time limit when it stops a catalog lookup", async () => {
    const { client } = await fakeClient(
      () => {
        throw serverError(3024, 'HY000', 'ER_QUERY_TIMEOUT');
      },
      {},
      { sessionLimit: '2000' },
    );
    await expect(client.listTables({}, queryDeadline('metadata'))).rejects.toMatchObject({ reason: 'timeout', message: 'Query timed out after 2s' });
  });
});

describe('timeout and cancel', () => {
  const hang = (sql: string) => (sql.startsWith('SELECT') ? new Promise<Answer>(() => {}) : undefined);

  it('runs KILL QUERY from a second connection when the server stops answering, then drops the connection', async () => {
    const { client, main, connections } = await fakeClient(hang, {}, { timeoutGraceMs: 20 });
    vi.useFakeTimers();
    try {
      let settled = false;
      const running = client
        .runQuery('SELECT SLEEP(100)', { maxRows: 10, timeoutMs: 50 })
        .catch((e: unknown) => e)
        .finally(() => (settled = true));
      // The limit plus the 20ms grace period for the server's own max_execution_time.
      await vi.advanceTimersByTimeAsync(69);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await running;
      expect(error).toBeInstanceOf(QueryTimeoutError);
      expect(error).toMatchObject({ reason: 'timeout', message: 'Query timed out after 50ms' });
      expect(mysqlAdapter.errorCode(error)).toBe('timeout');
      expect(mysqlAdapter.isInputError(error)).toBe(false);

      // The call has already rejected; the KILL and the drop follow.
      await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow(/connection is closed/);
      await vi.waitFor(() => expect(main.destroyed).toBe(true));
      const kill = connections[1];
      expect(sqlOf(kill)).toEqual(['KILL QUERY 77']);
      expect(kill.ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects as soon as the signal aborts, even if the answer lands while KILL QUERY is still out', async () => {
    const connections: FakeConnection[] = [];
    const adapter = createMysqlAdapter({
      hostGuard: ANY_HOST,
      connect: async () => {
        const late = (sql: string) => (sql.startsWith('SELECT') ? new Promise<Answer>((resolve) => setTimeout(() => resolve({ rows: [{ n: 1 }], fields: [field('n', 3)] }), 40)) : undefined);
        const connection = connections.length === 0 ? new FakeConnection(late) : new FakeConnection(undefined, { killHangs: true });
        connections.push(connection);
        return connection;
      },
    });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 10);
      let outcome: unknown;
      void client.runQuery('SELECT n FROM t', { ...RUN, signal: controller.signal }).then(
        () => (outcome = 'resolved'),
        (e: unknown) => (outcome = e),
      );
      await vi.advanceTimersByTimeAsync(9);
      expect(outcome).toBeUndefined();
      // At the abort, 30ms before the answer, with KILL QUERY still out.
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
      // The answer landing afterwards changes nothing.
      await vi.advanceTimersByTimeAsync(50);
      expect(outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
      expect(sqlOf(connections[1])).toEqual(['KILL QUERY 77']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys the KILL connection when KILL QUERY gets no answer in time', async () => {
    vi.useFakeTimers();
    try {
      const kill = new FakeConnection(undefined, { killHangs: true });
      const killing = mysqlKillQuery({}, async () => kill)(77).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(kill.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await killing).toBeInstanceOf(DeadlineError);
      expect(kill.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('kills the query when the signal aborts', async () => {
    const { client, connections } = await fakeClient(hang);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.runQuery('SELECT SLEEP(100)', { maxRows: 10, timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    await vi.waitFor(() => expect(connections[0].destroyed).toBe(true));
    expect(sqlOf(connections[1])).toEqual(['KILL QUERY 77']);
  });

  it("kills a catalog query when the caller's signal aborts", async () => {
    const { client, connections } = await fakeClient(hang);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.listTables({}, { timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    await vi.waitFor(() => expect(connections[0].destroyed).toBe(true));
    expect(sqlOf(connections[1])).toEqual(['KILL QUERY 77']);
  });

  it("bounds a catalog query by the caller's timeoutMs, not the 30s default", async () => {
    const { client, main, connections } = await fakeClient(hang, {}, { timeoutGraceMs: 20 });
    const error = await client.describeTable({ schema: 'app', name: 'orders' }, { timeoutMs: 50 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 50ms' });
    expect(sqlOf(main)).toContain("SET SESSION max_execution_time = 50, time_zone = '+00:00'");
    await vi.waitFor(() => expect(sqlOf(connections[1])).toEqual(['KILL QUERY 77']));
  });

  it('sends nothing for a signal that has already aborted', async () => {
    const { client, main } = await fakeClient();
    const controller = new AbortController();
    controller.abort();
    await expect(client.runQuery('SELECT 1', { ...RUN, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
    expect(main.sent).toEqual([]);
  });

  it('refuses a zero or negative timeout, which would mean no limit to the server', async () => {
    const { client, main } = await fakeClient();
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 0 })).rejects.toThrow(/Invalid timeout/);
    expect(main.sent).toEqual([]);
  });
});

describe('errorCode and isInputError', () => {
  const wrapped = (e: Error) => new Error('Query execution failed', { cause: e });

  it.each([
    [1064, '42000', 'ER_PARSE_ERROR', 'SQLSTATE 42000', true],
    [1146, '42S02', 'ER_NO_SUCH_TABLE', 'SQLSTATE 42S02', true],
    [1054, '42S22', 'ER_BAD_FIELD_ERROR', 'SQLSTATE 42S22', true],
    [1142, '42000', 'ER_TABLEACCESS_DENIED_ERROR', 'SQLSTATE 42000', true],
    [1143, '42000', 'ER_COLUMNACCESS_DENIED_ERROR', 'SQLSTATE 42000', true],
    [1792, '25006', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'SQLSTATE 25006', true],
    [1365, '22012', 'ER_DIVISION_BY_ZERO', 'SQLSTATE 22012', true],
    [3024, 'HY000', 'ER_QUERY_TIMEOUT', 'timeout', false],
    [1969, '70100', 'ER_STATEMENT_TIMEOUT', 'timeout', false],
    [1045, '28000', 'ER_ACCESS_DENIED_ERROR', 'SQLSTATE 28000', false],
    [1049, '42000', 'ER_BAD_DB_ERROR', 'SQLSTATE 42000', false],
    [1317, '70100', 'ER_QUERY_INTERRUPTED', 'SQLSTATE 70100', false],
    [1205, 'HY000', 'ER_LOCK_WAIT_TIMEOUT', 'errno 1205', false],
    // The account's grants and limits, SQLSTATE 42000 but not the SQL's.
    [1044, '42000', 'ER_DBACCESS_DENIED_ERROR', 'SQLSTATE 42000', false],
    [1203, '42000', 'ER_TOO_MANY_USER_CONNECTIONS', 'SQLSTATE 42000', false],
    [1226, '42000', 'ER_USER_LIMIT_REACHED', 'SQLSTATE 42000', false],
  ])('errno %s (%s) → %s, input error: %s', (errno, sqlState, code, logged, input) => {
    const error = serverError(errno, sqlState, code);
    expect(mysqlErrorCode(wrapped(error))).toBe(logged);
    expect(isMysqlInputError(wrapped(error))).toBe(input);
    expect(isMysqlInputError(error)).toBe(input);
  });

  it('reads network errors, timeouts and errors without a code', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', errno: -61 });
    expect(mysqlErrorCode(wrapped(refused))).toBe('code ECONNREFUSED');
    expect(isMysqlInputError(wrapped(refused))).toBe(false);
    const lost = Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true });
    expect(mysqlErrorCode(lost)).toBe('code PROTOCOL_CONNECTION_LOST');
    expect(isMysqlInputError(lost)).toBe(false);
    expect(isMysqlInputError(serverError(2013, 'HY000', 'CR_SERVER_LOST'))).toBe(false);
    expect(mysqlErrorCode(new QueryTimeoutError('aborted', 1000))).toBe('timeout');
    expect(isMysqlInputError(new QueryTimeoutError('timeout', 1000))).toBe(false);
    expect(mysqlErrorCode(new Error('x'))).toBe('no code');
    expect(mysqlErrorCode('x')).toBe('no code');
  });

  // A class 42 SQL state without the server's errno is another engine's error (Snowflake's, Databricks') or of unknown shape.
  it('does not count a SQL state without an errno as the SQL\'s fault', () => {
    expect(isMysqlInputError(wrapped(Object.assign(new Error('x'), { sqlState: '42000', code: '000904' })))).toBe(false);
    expect(isMysqlInputError({ sqlState: '42000' })).toBe(false);
  });

  it('describes sign-in failures in plain words, without secrets', () => {
    const target = { host: 'db.example.com', port: 3306, database: 'app', user: 'qn_reader' };
    const describe = (error: unknown) => describeMysqlConnectError(error, target, 10_000, [PASSWORD]);
    expect(describe(serverError(1045, '28000', 'ER_ACCESS_DENIED_ERROR', "Access denied for user 'qn_reader'@'1.2.3.4' (using password: YES)"))).toMatch(
      /^Access denied for user "qn_reader": the password is wrong/,
    );
    expect(describe(serverError(1049, '42000', 'ER_BAD_DB_ERROR'))).toBe('Database "app" doesn\'t exist on db.example.com:3306.');
    expect(describe(serverError(1044, '42000', 'ER_DBACCESS_DENIED_ERROR'))).toMatch(/no access to database "app"/);
    expect(describe(serverError(3159, 'HY000', 'ER_SECURE_TRANSPORT_REQUIRED'))).toMatch(/requires TLS/);
    expect(describe(Object.assign(new Error('x'), { code: 'ECONNREFUSED', errno: -61 }))).toMatch(/refused the connection/);
    expect(describe(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toMatch(/Couldn't resolve host "db.example.com"/);
    expect(describe(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toMatch(/No answer from db.example.com:3306 within 10s/);
    expect(describe(Object.assign(new Error('x'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }))).toMatch(/caRef/);
    expect(describe(Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))).toMatch(/isn't for "db.example.com"/);
    expect(describe(Object.assign(new Error('x'), { code: 'HANDSHAKE_NO_SSL_SUPPORT' }))).toMatch(/doesn't accept TLS/);
    expect(describe(new Error(`odd failure mentioning ${PASSWORD}`))).toBe('Could not sign in: odd failure mentioning [redacted]');
  });
});

describe('listTables and describeTable', () => {
  const tableRows = [
    { table_schema: 'app', table_name: 'orders', table_type: 'BASE TABLE', table_rows: '2000', table_comment: 'One row per order' },
    { table_schema: 'app', table_name: 'customers', table_type: 'BASE TABLE', table_rows: '0', table_comment: '' },
    { table_schema: 'app', table_name: 'v_revenue', table_type: 'VIEW', table_rows: null, table_comment: 'VIEW' },
    { table_schema: 'billing', table_name: 'invoices', table_type: 'SYSTEM VIEW', table_rows: null, table_comment: 'VIEW' },
  ];

  it('maps information_schema.TABLES, with bound database names', async () => {
    const { client, main } = await fakeClient(() => ({ rows: tableRows }), { databases: ['app', 'billing'] });
    expect(await client.listTables()).toEqual([
      { schema: 'app', name: 'orders', kind: 'TABLE', rowEstimate: 2000, description: 'One row per order' },
      { schema: 'app', name: 'customers', kind: 'TABLE', rowEstimate: 0, description: null },
      { schema: 'app', name: 'v_revenue', kind: 'VIEW', rowEstimate: null, description: null },
      { schema: 'billing', name: 'invoices', kind: 'OTHER', rowEstimate: null, description: 'VIEW' },
    ]);
    expect(main.sent[2]).toMatchObject({ via: 'execute', values: ['app', 'billing'] });
    expect(main.sent[2].sql).toContain('WHERE TABLE_SCHEMA IN (?, ?)');
    expect((await client.listTables({ pattern: 'ord%' })).map((t) => t.name)).toEqual(['orders']);
    expect((await client.listTables({ pattern: 'per order' })).map((t) => t.name)).toEqual(['orders']);
  });

  it('stays inside the configured databases, whatever the filter asks for', async () => {
    const { client, main } = await fakeClient(() => ({ rows: [] }), { databases: ['app', 'billing'] });
    expect(await client.listTables({ schemas: ['mysql'] })).toEqual([]);
    expect(main.sent).toEqual([]);
    await client.listTables({ schemas: ['billing', 'mysql'] });
    expect(main.sent[2].values).toEqual(['billing']);
  });

  it("lists every database the user can see, configured or not, with its table count, but the server's own", async () => {
    const { client, main } = await fakeClient(() => ({
      rows: [
        { name: 'app', table_count: 3 },
        // COUNT(*) is a BIGINT: a string from some servers, and names can arrive as binary.
        { name: Buffer.from('billing'), table_count: '1' },
        { name: 'empty_db', table_count: 0 },
      ],
    }));
    expect(await client.listSchemas()).toEqual({ schemas: [
      { name: 'app', tableCount: 3 },
      { name: 'billing', tableCount: 1 },
      { name: 'empty_db', tableCount: 0 },
    ], complete: true });
    const sent = main.sent.find((s) => s.sql.includes('information_schema.SCHEMATA'))!;
    expect(sent.sql).toContain("NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')");
    // Not limited to the configured databases: no database names are bound.
    expect(sent.values).toBeUndefined();
    expect(sqlOf(main)).toContain('ROLLBACK');
  });

  it('describes a table: columns with types, nullability, defaults and comments', async () => {
    const { client, main } = await fakeClient((sql) =>
      sql.includes('information_schema.COLUMNS')
        ? {
            rows: [
              { column_name: 'id', column_type: 'bigint unsigned', is_nullable: 'NO', column_default: null, column_comment: '' },
              { column_name: 'region', column_type: "enum('NA','EU')", is_nullable: 'YES', column_default: 'NA', column_comment: 'Sales region' },
            ],
          }
        : { rows: [{ table_type: 'BASE TABLE', table_comment: 'One row per order' }] },
    );
    const table = await client.describeTable({ schema: 'app', name: 'orders' });
    expect(table).toEqual({
      table: { schema: 'app', name: 'orders' },
      kind: 'TABLE',
      description: 'One row per order',
      columns: [
        { name: 'id', type: 'bigint unsigned', nullable: false, defaultValue: null, comment: null },
        { name: 'region', type: "enum('NA','EU')", nullable: true, defaultValue: 'NA', comment: 'Sales region' },
      ],
    });
    const executed = main.sent.filter((s) => s.via === 'execute');
    expect(executed.map((s) => s.values)).toEqual([['app', 'orders'], ['app', 'orders']]);
    expect(sqlOf(main)[0]).toBe('START TRANSACTION READ ONLY');
    expect(sqlOf(main).at(-1)).toBe('ROLLBACK');
  });

  it("reads a view's 'VIEW' comment as none, and MariaDB's 'NULL' default as null", async () => {
    const { client } = await fakeClient(
      (sql) =>
        sql.includes('information_schema.COLUMNS')
          ? { rows: [{ column_name: 'revenue', column_type: 'decimal(34,2)', is_nullable: 'YES', column_default: 'NULL', column_comment: '' }] }
          : { rows: [{ table_type: 'VIEW', table_comment: 'VIEW' }] },
      { flavor: 'mariadb' },
    );
    const view = await client.describeTable({ schema: 'app', name: 'v_revenue' });
    expect(view).toMatchObject({ kind: 'VIEW', description: null });
    expect(view.columns[0].defaultValue).toBeNull();
  });

  it('says not found for a missing table and for one outside the databases, without sending the latter', async () => {
    const { client, main } = await fakeClient(() => ({ rows: [] }));
    await expect(client.describeTable({ schema: 'mysql', name: 'user' })).rejects.toThrow('Table mysql.user not found (or not visible to this user)');
    // Our words naming only what it was given: the agent tool passes it on as it is.
    await expect(client.describeTable({ schema: 'mysql', name: 'user' })).rejects.toBeInstanceOf(ObjectNameError);
    expect(main.sent).toEqual([]);
    const injection = "orders' OR '1'='1";
    await expect(client.describeTable({ schema: 'app', name: injection })).rejects.toThrow(`Table app.${injection} not found`);
    await expect(client.describeTable({ schema: 'app', name: injection })).rejects.toBeInstanceOf(ObjectNameError);
    expect(main.sent.filter((s) => s.via === 'execute').every((s) => s.values?.[1] === injection && !s.sql.includes(injection))).toBe(true);
  });
});

describe('parseGrantLine', () => {
  it.each([
    ['GRANT USAGE ON *.* TO `qn_reader`@`%`', { kind: 'privileges', privileges: ['USAGE'], object: '*.*', grantOption: false }],
    ['GRANT SELECT, SHOW VIEW ON `app`.* TO `qn_reader`@`%`', { kind: 'privileges', privileges: ['SELECT', 'SHOW VIEW'], object: '`app`.*', grantOption: false }],
    ["GRANT ALL PRIVILEGES ON *.* TO 'root'@'localhost' WITH GRANT OPTION", { kind: 'privileges', privileges: ['ALL PRIVILEGES'], object: '*.*', grantOption: true }],
    ['GRANT SELECT (`id`, `on`), INSERT (`to`) ON `app`.`orders` TO `u`@`%`', { kind: 'privileges', privileges: ['SELECT', 'INSERT'], object: '`app`.`orders`', grantOption: false }],
    ['GRANT EXECUTE ON PROCEDURE `app`.`bump` TO `u`@`%`', { kind: 'privileges', privileges: ['EXECUTE'], object: 'PROCEDURE `app`.`bump`', grantOption: false }],
    ["GRANT PROXY ON ''@'%' TO 'root'@'localhost' WITH GRANT OPTION", { kind: 'privileges', privileges: ['PROXY'], object: "''@'%'", grantOption: true }],
    ['GRANT `r_read`@`%`,`r_write`@`%` TO `u`@`%`', { kind: 'roles', roles: '`r_read`@`%`,`r_write`@`%`' }],
    ['GRANT `analyst` TO `u`@`%`', { kind: 'roles', roles: '`analyst`' }],
    ['something else', { kind: 'other' }],
  ])('%s', (line, parsed) => {
    expect(parseGrantLine(line)).toEqual(parsed);
  });

  it('keeps nothing past the user, such as a MariaDB password hash', () => {
    const line = "GRANT USAGE ON *.* TO `u`@`%` IDENTIFIED BY PASSWORD '*6BB4837EB74329105EE4568DDA7DC67ED2CA2AD9'";
    expect(JSON.stringify(parseGrantLine(line))).not.toContain('6BB4837E');
    expect(findGrantProblems([line]).problems).toEqual([]);
  });
});

describe('test connection', () => {
  interface TestServer {
    grants?: string[];
    roleGrants?: Record<string, string[]>;
    schemata?: string[];
    version?: string;
    sqlMode?: string;
    failSession?: (sql: string) => Error | undefined;
  }

  function testAdapter(server: TestServer = {}) {
    return fakeAdapter((sql) => {
      if (sql.startsWith('SELECT VERSION()')) {
        const error = server.failSession?.(sql);
        if (error) throw error;
        return {
          rows: [{ version: server.version ?? '8.0.36', user: 'qn_reader@%', db: 'app', ro: '0', sql_mode: server.sqlMode ?? 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES' }],
        };
      }
      if (sql.includes('information_schema.SCHEMATA')) return { rows: (server.schemata ?? ['app', 'billing']).map((name) => ({ name })) };
      if (sql.startsWith('SHOW GRANTS FOR CURRENT_USER() USING ') || /^SHOW GRANTS FOR `/.test(sql)) {
        const key = sql.replace(/^SHOW GRANTS FOR (CURRENT_USER\(\) USING )?/, '');
        return { rows: (server.roleGrants?.[key] ?? []).map((g) => ({ 'Grants for x': g })) };
      }
      if (sql === 'SHOW GRANTS FOR CURRENT_USER()') {
        const grants = server.grants ?? ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT SELECT, SHOW VIEW ON `app`.* TO `qn_reader`@`%`'];
        return { rows: grants.map((g) => ({ 'Grants for qn_reader@%': g })) };
      }
      return {};
    });
  }

  const testSettings = (overrides: Record<string, unknown> = {}) => settings({ databases: ['app', 'billing'], ...overrides });

  it('passes for a read-only user, and closes the connection', async () => {
    const { adapter, connections } = testAdapter();
    const result = await adapter.test(testSettings(), SECRETS);
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ['secret', 'pass'],
      ['connect', 'pass'],
      ['query', 'pass'],
      ['databases', 'pass'],
      ['readOnly', 'pass'],
    ]);
    expect(result.checks[2].message).toBe('Ran as qn_reader@% on app: 8.0.36.');
    expect(result.checks[4].message).toBe('qn_reader@% holds only read privileges (SELECT, SHOW VIEW).');
    expect(connections[0].ended).toBe(true);
    // Every check ran in a read-only transaction.
    expect(sqlOf(connections[0]).filter((s) => s === 'START TRANSACTION READ ONLY')).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it('fails for FILE, with why and the SQL to fix it', async () => {
    const { adapter } = testAdapter({ grants: ['GRANT FILE ON *.* TO `qn_reader`@`%`', 'GRANT SELECT ON `app`.* TO `qn_reader`@`%`'] });
    const result = await adapter.test(testSettings(), SECRETS);
    expect(result.ok).toBe(false);
    const readOnly = result.checks[4];
    expect(readOnly).toMatchObject({ status: 'fail', message: 'qn_reader@% has more than read access: FILE on *.*. Use a user with only SELECT and SHOW VIEW.' });
    expect(readOnly.notes?.join(' ')).toMatch(/INTO OUTFILE/);
    expect(readOnly.fix).toBe(
      [
        "REVOKE FILE ON *.* FROM 'qn_reader'@'%';",
        '-- Then grant read access only:',
        "GRANT SELECT, SHOW VIEW ON `app`.* TO 'qn_reader'@'%';",
        "GRANT SELECT, SHOW VIEW ON `billing`.* TO 'qn_reader'@'%';",
      ].join('\n'),
    );
  });

  it('fails for ALL PRIVILEGES WITH GRANT OPTION, and for INSERT on one database', async () => {
    const all = await testAdapter({ grants: ["GRANT ALL PRIVILEGES ON *.* TO 'qn_reader'@'%' WITH GRANT OPTION"] }).adapter.test(testSettings(), SECRETS);
    expect(all.checks[4].message).toMatch(/ALL PRIVILEGES, GRANT OPTION on \*\.\*/);
    expect(all.checks[4].fix).toContain("REVOKE ALL PRIVILEGES ON *.* FROM 'qn_reader'@'%';\nREVOKE GRANT OPTION ON *.* FROM 'qn_reader'@'%';");

    const insert = await testAdapter({
      grants: ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT SELECT, INSERT, UPDATE ON `billing`.* TO `qn_reader`@`%`', 'GRANT SELECT ON `app`.* TO `qn_reader`@`%`'],
    }).adapter.test(testSettings(), SECRETS);
    expect(insert.checks[4]).toMatchObject({ status: 'fail', message: 'qn_reader@% has more than read access: INSERT, UPDATE on `billing`.*. Use a user with only SELECT and SHOW VIEW.' });
    expect(insert.checks[4].fix?.split('\n')[0]).toBe("REVOKE INSERT, UPDATE ON `billing`.* FROM 'qn_reader'@'%';");
  });

  it('fails for PROCESS, which shows other sessions\' SQL', async () => {
    const result = await testAdapter({ grants: ['GRANT PROCESS ON *.* TO `qn_reader`@`%`'] }).adapter.test(testSettings(), SECRETS);
    expect(result.checks[4].status).toBe('fail');
    expect(result.checks[4].notes?.join(' ')).toMatch(/SHOW PROCESSLIST/);
  });

  it("reads the privileges of granted roles (MySQL: USING; MariaDB: the role's own grants)", async () => {
    const mysql = await testAdapter({
      grants: ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT `writer`@`%` TO `qn_reader`@`%`'],
      roleGrants: { '`writer`@`%`': ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT DELETE ON `app`.* TO `qn_reader`@`%`', 'GRANT `writer`@`%` TO `qn_reader`@`%`'] },
    }).adapter.test(testSettings(), SECRETS);
    expect(mysql.checks[4].message).toMatch(/DELETE on `app`\.\*/);

    const mariadb = await testAdapter({
      version: '10.11.6-MariaDB',
      grants: ['GRANT `writer` TO `qn_reader`@`%`'],
      roleGrants: { '`writer`': ['GRANT DROP ON `app`.* TO `writer`'] },
    }).adapter.test(testSettings({ flavor: 'mariadb' }), SECRETS);
    expect(mariadb.checks[4].message).toMatch(/DROP on `app`\.\*/);
  });

  it('fixes a privilege that comes through a role by revoking the role, not the privilege', async () => {
    // MySQL: USING merges the user's own privileges (INSERT) with the role's (DELETE) into one line.
    const mysql = await testAdapter({
      grants: ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT SELECT, INSERT ON `app`.* TO `qn_reader`@`%`', 'GRANT `writer`@`%`,`reader`@`%` TO `qn_reader`@`%`'],
      roleGrants: {
        '`writer`@`%`': ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT SELECT, INSERT, DELETE ON `app`.* TO `qn_reader`@`%`'],
        '`reader`@`%`': ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT SELECT, INSERT ON `app`.* TO `qn_reader`@`%`'],
      },
    }).adapter.test(testSettings(), SECRETS);
    expect(mysql.checks[4].message).toBe(
      'qn_reader@% has more than read access: INSERT on `app`.*, DELETE on `app`.* (through role `writer`@`%`). Use a user with only SELECT and SHOW VIEW.',
    );
    expect(mysql.checks[4].fix?.split('\n').slice(0, 3)).toEqual([
      "REVOKE INSERT ON `app`.* FROM 'qn_reader'@'%';",
      "REVOKE `writer`@`%` FROM 'qn_reader'@'%';",
      '-- Then grant read access only:',
    ]);
    expect(mysql.checks[4].notes?.join(' ')).toMatch(/revoking the role from qn_reader@%/);

    // MariaDB: DROP comes from `loader`, granted to `analyst`, which the user holds.
    const mariadb = await testAdapter({
      version: '10.11.6-MariaDB',
      grants: ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT `analyst` TO `qn_reader`@`%`'],
      roleGrants: { '`analyst`': ['GRANT SELECT ON `app`.* TO `analyst`', 'GRANT `loader` TO `analyst`'], '`loader`': ['GRANT DROP ON `app`.* TO `loader`'] },
    }).adapter.test(testSettings({ flavor: 'mariadb' }), SECRETS);
    expect(mariadb.checks[4].message).toMatch(/DROP on `app`\.\* \(through role `analyst`\)/);
    expect(mariadb.checks[4].fix?.split('\n')[0]).toBe("REVOKE `analyst` FROM 'qn_reader'@'%';");
    expect(mariadb.checks[4].fix).not.toMatch(/REVOKE DROP/);
  });

  it("follows MariaDB roles granted to roles, and doesn't pass grants it couldn't read", async () => {
    const nested = await testAdapter({
      version: '10.11.6-MariaDB',
      grants: ['GRANT USAGE ON *.* TO `qn_reader`@`%`', 'GRANT `analyst` TO `qn_reader`@`%`'],
      roleGrants: {
        '`analyst`': ['GRANT SELECT ON `app`.* TO `analyst`', 'GRANT `loader` TO `analyst`'],
        '`loader`': ['GRANT INSERT ON `app`.* TO `loader`', 'GRANT `analyst` TO `loader`'],
      },
    }).adapter.test(testSettings({ flavor: 'mariadb' }), SECRETS);
    expect(nested.checks[4]).toMatchObject({ status: 'fail', message: expect.stringMatching(/INSERT on `app`\.\*/) });

    const unreadable = await testAdapter({ grants: ['GRANT SELECT ON `app`.* TO `qn_reader`@`%`', 'GRANT some_role TO `qn_reader`@`%`'] }).adapter.test(testSettings(), SECRETS);
    expect(unreadable.checks[4]).toMatchObject({ status: 'unknown', notes: ['A granted role could not be read; check its privileges by hand.'] });
    expect(unreadable.ok).toBe(true);
  });

  it('never shows a MariaDB password hash from SHOW GRANTS', async () => {
    const hash = '*6BB4837EB74329105EE4568DDA7DC67ED2CA2AD9';
    const result = await testAdapter({
      version: '10.6.16-MariaDB',
      grants: [`GRANT INSERT ON *.* TO \`qn_reader\`@\`%\` IDENTIFIED BY PASSWORD '${hash}'`],
    }).adapter.test(testSettings({ flavor: 'mariadb' }), SECRETS);
    expect(result.checks[4].status).toBe('fail');
    expect(JSON.stringify(result)).not.toContain(hash.slice(1, 12));
  });

  it.each([
    ['MySQL before 5.7.20', 'mysql', '5.7.19'],
    ['MariaDB before 11.1', 'mariadb', '10.6.16-MariaDB'],
  ])("runs on %s, which doesn't know transaction_read_only", async (_, flavor, version) => {
    const unknown = (name: string) => serverError(1193, 'HY000', 'ER_UNKNOWN_SYSTEM_VARIABLE', `Unknown system variable '${name}'`);
    const { adapter } = testAdapter({
      version,
      failSession: (sql) => (sql.includes('@@transaction_read_only') ? unknown('transaction_read_only') : sql.includes('@@tx_read_only') ? unknown('tx_read_only') : undefined),
    });
    const result = await adapter.test(testSettings({ flavor }), SECRETS);
    expect(result.checks[2]).toMatchObject({ status: 'pass', message: `Ran as qn_reader@% on app: ${version}.` });
  });

  it('says when the flavor is wrong', async () => {
    const { adapter } = fakeAdapter((sql) => {
      if (sql.startsWith('SELECT VERSION()')) throw serverError(1193, 'HY000', 'ER_UNKNOWN_SYSTEM_VARIABLE', "Unknown system variable 'max_execution_time'");
      return {};
    });
    const result = await adapter.test(testSettings(), SECRETS);
    expect(result.checks[2]).toMatchObject({ status: 'fail', message: 'The server doesn\'t know max_execution_time: is it MariaDB? Set flavor to "mariadb".' });
  });

  it('notes NO_BACKSLASH_ESCAPES and ANSI_QUOTES as handled, saying how', async () => {
    const result = await testAdapter({ sqlMode: 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES' }).adapter.test(testSettings(), SECRETS);
    expect(result.checks[2].status).toBe('pass');
    expect(result.checks[2].notes).toHaveLength(2);
    expect(result.checks[2].notes?.every((n) => /Handled/.test(n))).toBe(true);
    expect(result.checks[2].notes?.[1]).toMatch(/^sql_mode has ANSI_QUOTES\. Handled: the read-only check reads "\.\.\." both as a string and as a quoted name/);
    // The guard really does read it both ways: the ANSI_QUOTES form is refused like the backtick one.
    const { client } = await fakeClient();
    for (const sql of [`SELECT "get_lock"('x', 10)`, "SELECT `get_lock`('x', 10)"]) {
      await expect(client.runQuery(sql, RUN)).rejects.toBeInstanceOf(SqlRefusedError);
    }
  });

  it('lists the databases that are missing or not visible, with the grant to fix it', async () => {
    const result = await testAdapter({ schemata: ['app'] }).adapter.test(testSettings({ databases: ['app', 'billing', 'Nope'] }), SECRETS);
    expect(result.checks[3]).toMatchObject({
      status: 'fail',
      message: 'Missing, or qn_reader@% has no privileges on: billing, Nope. Names are case-sensitive on most servers.',
      fix: "GRANT SELECT, SHOW VIEW ON `billing`.* TO 'qn_reader'@'%';\nGRANT SELECT, SHOW VIEW ON `Nope`.* TO 'qn_reader'@'%';",
    });
  });

  it('stops at a missing secret', async () => {
    const { adapter, opened } = testAdapter();
    const result = await adapter.test(testSettings(), {});
    expect(result.checks[0]).toMatchObject({ id: 'secret', status: 'fail', message: 'The secret "secret:MYSQL_PASSWORD" is empty or could not be read.' });
    expect(result.checks.slice(1).every((c) => c.status === 'unknown')).toBe(true);
    expect(opened).toEqual([]);
  });

  it('explains a failed sign-in without the password', async () => {
    const adapter = createMysqlAdapter({
      hostGuard: ANY_HOST,
      connect: async () => {
        throw serverError(1045, '28000', 'ER_ACCESS_DENIED_ERROR', `Access denied for user 'qn_reader'@'10.0.0.1' (using password: YES) ${PASSWORD}`);
      },
    });
    const result = await adapter.test(testSettings(), SECRETS);
    expect(result.checks[1]).toMatchObject({ id: 'connect', status: 'fail' });
    expect(result.checks[1].message).toMatch(/^Access denied for user "qn_reader"/);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    const error = await adapter.connect(testSettings(), SECRETS).catch((e: unknown) => e);
    expect((error as Error).message).toBe(result.checks[1].message);
    expect(mysqlAdapter.isInputError(error)).toBe(false);
  });
});

describe('setupGuide', () => {
  it('fills in the settings', () => {
    const guide = mysqlAdapter.setupGuide({ user: 'qn_reader', databases: ['app', 'billing'] });
    expect(guide).toContain("CREATE USER 'qn_reader'@'%' IDENTIFIED BY '...';");
    expect(guide).toContain("GRANT SELECT, SHOW VIEW ON `app`.* TO 'qn_reader'@'%';");
    expect(guide).toContain("GRANT SELECT, SHOW VIEW ON `billing`.* TO 'qn_reader'@'%';");
    expect(guide).toMatch(/egress IP/);
    expect(guide).toMatch(/read replica/);
    expect(guide).not.toMatch(/MAX_STATEMENT_TIME/);
  });

  it('leaves placeholders, and adds the MariaDB statement time limit', () => {
    const guide = mysqlAdapter.setupGuide({ flavor: 'mariadb' });
    expect(guide).toContain("GRANT SELECT, SHOW VIEW ON <database>.* TO 'qn_reader'@'%';");
    expect(guide).toContain("ALTER USER 'qn_reader'@'%' WITH MAX_STATEMENT_TIME 300;");
  });
});

describe('mysqlDatetimeToJson', () => {
  it.each([
    ['2024-01-15 23:30:00', false, '2024-01-15T23:30:00'],
    ['2024-01-15 23:30:00.123456', true, '2024-01-15T23:30:00.123456Z'],
    ['0000-00-00 00:00:00', true, '0000-00-00 00:00:00'],
    ['not a date', false, 'not a date'],
  ])('%s (utc: %s) → %s', (text, utc, iso) => {
    expect(mysqlDatetimeToJson(text, utc)).toBe(iso);
  });
});

// mysql2 ships the server half of the protocol: the real driver, our options
// and its text-protocol parsing, against an in-process fake server.
// The in-process server is on loopback, which the host policy refuses.
const localAdapter = createMysqlAdapter({ hostGuard: ANY_HOST });

describe('through the real mysql2 driver (in-process protocol server)', () => {
  type ServerConnection = EventEmitter & {
    serverHandshake(args: Record<string, unknown>): void;
    writeOk(): void;
    writeError(args: { code: number; message: string }): void;
    writeColumns(columns: Record<string, unknown>[]): void;
    writeTextRow(values: (string | null)[]): void;
    writeEof(): void;
    sequenceId: number;
    clientHelloReply?: { clientFlags: number };
  };

  const received: { connection: number; sql: string }[] = [];
  const clientFlags: number[] = [];
  /** What the last SELECT flood sent, and whether its socket has closed. */
  const flood = { written: 0, closed: false };
  /** While set, the session's first statement is answered with about 20 MB. */
  const sessionFlood = { on: false };
  let connectionCount = 0;
  let port: number;
  const server = createMysqlServer((raw) => {
    const conn = raw as unknown as ServerConnection;
    const id = ++connectionCount;
    conn.on('error', () => {});
    // The server half never resets its packet counter between commands; do it after each reply.
    const done = () => {
      conn.sequenceId = 0;
    };
    const ok = conn.writeOk.bind(conn);
    conn.writeOk = () => {
      ok();
      done();
    };
    conn.serverHandshake({ protocolVersion: 10, serverVersion: '8.0.36', connectionId: 76 + id, statusFlags: 2, characterSet: 224, capabilityFlags: 0xffffff & ~0x800 });
    const onStatement = (sql: string) => {
      received.push({ connection: id, sql });
      if (conn.clientHelloReply) clientFlags.push(conn.clientHelloReply.clientFlags);
      if (!sql.startsWith('SELECT')) return conn.writeOk();
      if (sql.startsWith('SELECT SLEEP')) return; // never answers
      // Rows of 64 KB until the socket is gone or 64 MiB are out, the client's FIN or not.
      if (sql.startsWith('SELECT flood ')) {
        const socket = (conn as unknown as { stream: Socket }).stream;
        // net ends this side when the client's FIN arrives; a server of the tenant's needn't.
        socket.allowHalfOpen = true;
        Object.assign(flood, { written: 0, closed: false });
        socket.once('close', () => (flood.closed = true));
        conn.writeColumns([{ catalog: 'def', schema: 'app', table: 't', orgTable: 't', name: 'flood', orgName: 'flood', columnType: 253, characterSet: 224, columnLength: 255, flags: 0, decimals: 0 }]);
        const row = 'z'.repeat(64 * 1024);
        void (async () => {
          while (!socket.destroyed && flood.written < 64 * 1024 * 1024) {
            conn.writeTextRow([row]);
            flood.written += row.length;
            if (socket.writableNeedDrain) {
              await new Promise<void>((resolve) => {
                const go = () => {
                  socket.off('drain', go).off('close', go);
                  resolve();
                };
                socket.on('drain', go).on('close', go);
              });
            }
          }
        })();
        return;
      }
      // One cell of 200 KB, or 5,000 rows of 100 bytes.
      const sized = /^SELECT (big|pad) /.exec(sql)?.[1];
      if (sized) {
        conn.writeColumns([{ catalog: 'def', schema: 'app', table: 't', orgTable: 't', name: sized, orgName: sized, columnType: 253, characterSet: 224, columnLength: 255, flags: 0, decimals: 0 }]);
        if (sized === 'big') conn.writeTextRow(['x'.repeat(200_000)]);
        else for (let i = 0; i < 5_000; i++) conn.writeTextRow(['y'.repeat(100)]);
        conn.writeEof();
        return done();
      }
      if (sql.startsWith('SELECT @@SESSION.max_execution_time')) {
        // An unsigned integer: mysql2 hands it over as text (bigNumberStrings).
        conn.writeColumns([{ catalog: 'def', schema: '', table: '', orgTable: '', name: 'limit', orgName: '', columnType: 8, characterSet: 63, columnLength: 21, flags: 0x20, decimals: 0 }]);
        if (sessionFlood.on) for (let i = 0; i < 300; i++) conn.writeTextRow(['9'.repeat(64 * 1024)]);
        conn.writeTextRow(['2500']);
        conn.writeEof();
        return done();
      }
      const joined = sql.startsWith('SELECT a.id');
      const columns = (
        joined
          ? [['id', 3], ['id', 3], ['zip', 245], ['big_json', 245]]
          : [['big', 8], ['dec', 246], ['d', 10], ['dt', 12], ['ts', 7], ['t', 11], ['y', 13], ['j', 245], ['s', 253], ['n', 3]]
      ).map(([name, columnType]) => ({
        catalog: 'def', schema: 'app', table: 't', orgTable: 't', name, orgName: name, columnType,
        characterSet: columnType === 253 ? 224 : 63, columnLength: 20, flags: 0, decimals: 0,
      }));
      conn.writeColumns(columns);
      for (let i = 0; i < 3; i++) {
        conn.writeTextRow(
          joined
            ? ['1', '2', '"02134"', '{"n":9007199254740993}']
            : ['9007199254740993', '123.45', '2024-01-15', '2024-01-15 23:30:00.5', '2024-01-15 23:30:00', '-01:02:03', '2024', '{"k":[1,2]}', 'héllo', null],
        );
      }
      conn.writeEof();
      done();
    };
    conn.on('query', onStatement);
    // It routes statements starting with SET to its prepared-statement event.
    conn.on('stmt_prepare', onStatement);
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => (server as unknown as { listen(port: number, host: string, cb: () => void): void }).listen(0, '127.0.0.1', resolve));
    port = ((server as unknown as { _server: { address(): AddressInfo } })._server.address()).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve as never));
  });

  it('runs a call through the real driver: statements in order, one statement per call, exact values', async () => {
    received.length = 0;
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      const result = await client.runQuery('SELECT * FROM t', { maxRows: 2, timeoutMs: 5000 });
      expect(result.truncated).toBe(true);
      expect(result.columns).toEqual(['big', 'dec', 'd', 'dt', 'ts', 't', 'y', 'j', 's', 'n']);
      expect(result.rows).toEqual([1, 2].map(() => ({
        big: '9007199254740993', dec: 123.45, d: '2024-01-15', dt: '2024-01-15T23:30:00.5', ts: '2024-01-15T23:30:00Z',
        t: '-01:02:03', y: 2024, j: { k: [1, 2] }, s: 'héllo', n: null,
      })));
      expect(received.map((r) => r.sql)).toEqual([
        'SELECT @@SESSION.max_execution_time AS `limit`',
        'START TRANSACTION READ ONLY',
        // The server's own 2500ms is lower than the call's 5000.
        "SET SESSION max_execution_time = 2500, time_zone = '+00:00'",
        'SELECT * FROM t\nLIMIT 3',
        'ROLLBACK',
      ]);
      // CLIENT_MULTI_STATEMENTS (0x10000) is never asked for.
      expect(clientFlags.every((flags) => (flags & 0x10000) === 0)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('keeps same-named columns and parses JSON once, through the real driver', async () => {
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      const result = await client.runQuery('SELECT a.id, b.id, a.zip, a.doc FROM a JOIN b ON a.k = b.k', { maxRows: 1, timeoutMs: 5000 });
      expect(result.columns).toEqual(['id', 'id_2', 'zip', 'big_json']);
      expect(result.rows).toEqual([{ id: 1, id_2: 2, zip: '02134', big_json: { n: '9007199254740993' } }]);
    } finally {
      await client.close();
    }
  });

  it('drops the connection at a cell past the byte budget, through the real driver', async () => {
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      const error = await client.runQuery('SELECT big FROM blobs', { maxRows: 10, timeoutMs: 5000, maxBytes: 50_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(mysqlAdapter.errorCode(error)).toBe('result-too-large');
      expect(mysqlAdapter.isInputError(error)).toBe(true);
      // The rest was never read: the session ended with the socket, and the caller's next call opens a new one.
      await vi.waitFor(() => expect(client.isOpen?.()).toBe(false));
    } finally {
      await client.close();
    }
  });

  it('destroys the socket at the byte budget, so a server that goes on sending after the FIN is cut off', async () => {
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      await expect(client.runQuery('SELECT flood FROM t', { maxRows: 10, timeoutMs: 5000, maxBytes: 50_000 })).rejects.toBeInstanceOf(ResultTooLargeError);
      // mysql2's destroy() alone only half-closes: this server would send all 64 MiB, and the driver read them.
      await vi.waitFor(() => expect(flood.closed).toBe(true));
      expect(flood.written).toBeLessThan(16 * 1024 * 1024);
      expect(client.isOpen?.()).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("reads the session's own statements within the default budget: a huge answer to the first is cut off", async () => {
    sessionFlood.on = true;
    received.length = 0;
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      await expect(client.runQuery('SELECT * FROM t', { maxRows: 5, timeoutMs: 5000 })).rejects.toBeInstanceOf(ResultTooLargeError);
      // Nothing more was sent on the connection, and the session ended with it.
      const own = received.find((r) => r.sql.startsWith('SELECT @@SESSION'))?.connection;
      expect(received.filter((r) => r.connection === own).map((r) => r.sql)).toEqual(['SELECT @@SESSION.max_execution_time AS `limit`']);
      await vi.waitFor(() => expect(client.isOpen?.()).toBe(false));
    } finally {
      sessionFlood.on = false;
      await client.close();
    }
  });

  it('stops at many small rows past the byte budget, though maxRows allows them all', async () => {
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      await expect(client.runQuery('SELECT pad FROM t', { maxRows: 10_000, timeoutMs: 5000, maxBytes: 100_000 })).rejects.toBeInstanceOf(ResultTooLargeError);
    } finally {
      await client.close();
    }
  });

  it('returns a result under the byte budget unchanged, through the real driver', async () => {
    const client = await localAdapter.connect(settings({ host: '127.0.0.1', port }), SECRETS);
    try {
      const { usage: _, ...unbudgeted } = await client.runQuery('SELECT * FROM t', { maxRows: 5, timeoutMs: 5000 });
      expect(await client.runQuery('SELECT * FROM t', { maxRows: 5, timeoutMs: 5000, maxBytes: 10_000 })).toEqual({ ...unbudgeted, usage: expect.any(Object) });
      expect(client.isOpen?.()).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('kills a query the server never answers from a second real connection', async () => {
    received.length = 0;
    const client = await createMysqlAdapter({ timeoutGraceMs: 20, hostGuard: ANY_HOST }).connect(settings({ host: '127.0.0.1', port }), SECRETS);
    const error = await client.runQuery('SELECT SLEEP(100)', { maxRows: 10, timeoutMs: 30 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
    const main = received[0].connection;
    // The call rejects first; the KILL follows from its own connection.
    await vi.waitFor(() => expect(received.find((r) => r.sql.startsWith('KILL'))).toEqual({ connection: main + 1, sql: `KILL QUERY ${76 + main}` }));
    await client.close();
  });

  it('explains a refused connection without the password', async () => {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const closed = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    const result = await localAdapter.test(settings({ host: '127.0.0.1', port: closed }), SECRETS, { timeoutMs: 5000 });
    expect(result.checks[1]).toMatchObject({
      status: 'fail',
      message: `127.0.0.1:${closed} refused the connection. Check the host and the port, and that the server accepts TCP connections.`,
    });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    const error = await localAdapter.connect(settings({ host: '127.0.0.1', port: closed }), SECRETS).catch((e: unknown) => e);
    expect(mysqlAdapter.errorCode(error)).toBe('code ECONNREFUSED');
    expect(mysqlAdapter.isInputError(error)).toBe(false);
  });

});
