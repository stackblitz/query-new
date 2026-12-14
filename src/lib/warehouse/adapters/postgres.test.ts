import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import pg from 'pg';
import Cursor from 'pg-cursor';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { AMBIENT_IDENTITY, passwordsSent, startupSent } from '@/lib/net/__fixtures__/pg-password-server';
import { QUERY_DEADLINES_MS, queryDeadline } from '../deadlines';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import { DEFAULT_RESULT_MAX_BYTES, ResultBudget } from '../result-size';
import type { WarehouseClient } from '../types';
import {
  createPostgresAdapter,
  describePgConnectError,
  isPgInputError,
  pgCancelBackend,
  pgClientConfig,
  pgJsonToJson,
  pgErrorCode,
  pgTimestamptzToJson,
  pgTimeoutMs,
  PgSession,
  PostgresSettingsSchema,
  postgresAdapter,
  QueryTimeoutError,
  readCapped,
  readPgWithinBudget,
  type PostgresSettings,
} from './postgres';

// The adapter against PGlite (Postgres 18.7 compiled to WASM, in this
// process) through the real pg driver, over PGlite's socket server. PGlite
// runs one backend for every connection and has no login roles, so roles are
// emulated with SET ROLE right after sign-in, and the tests run one at a time.
// PGlite has no timers (statement_timeout never fires): the client-side
// timeout and cancel run against a fake client here, and against a real
// server in postgres.db.test.ts.

const PASSWORD = 'pw-never-shown-0451';
const SECRETS = { password: PASSWORD };

const FIXTURE_SQL = `
CREATE SCHEMA marts;
CREATE SCHEMA staging;
CREATE TABLE marts.dim_customers (customer_id int PRIMARY KEY, name text NOT NULL, region text DEFAULT 'NA');
INSERT INTO marts.dim_customers SELECT g, 'cust_' || g, (ARRAY['NA','EU','APAC'])[1 + g % 3] FROM generate_series(1,200) g;
CREATE TABLE marts.fct_orders (order_id bigint PRIMARY KEY, customer_id int, amount numeric(12,2), ordered_at timestamptz, order_date date);
INSERT INTO marts.fct_orders
  SELECT g, 1 + g % 200, round((g * 1.37)::numeric, 2), '2024-01-15 23:30:00+00'::timestamptz + g * interval '1 hour', ('2024-01-15'::date + (g / 24))
  FROM generate_series(1,2000) g;
CREATE VIEW marts.v_daily_revenue AS SELECT order_date, sum(amount) AS revenue FROM marts.fct_orders GROUP BY 1;
CREATE MATERIALIZED VIEW marts.mv_customer_ltv AS SELECT customer_id, sum(amount) AS ltv FROM marts.fct_orders GROUP BY 1;
CREATE TABLE staging.raw_orders (id int);
COMMENT ON TABLE marts.fct_orders IS 'One row per order';
COMMENT ON TABLE marts.dim_customers IS 'Customer dimension';
COMMENT ON VIEW marts.v_daily_revenue IS 'Revenue by day';
COMMENT ON MATERIALIZED VIEW marts.mv_customer_ltv IS 'Lifetime value per customer';
COMMENT ON COLUMN marts.fct_orders.amount IS 'Order amount in USD';
COMMENT ON COLUMN marts.v_daily_revenue.revenue IS 'Sum of amount';
COMMENT ON TABLE staging.raw_orders IS 'SECRET staging table';
ANALYZE marts.fct_orders;
CREATE FUNCTION marts.bump() RETURNS int LANGUAGE sql AS 'INSERT INTO marts.fct_orders (order_id) VALUES (999999) RETURNING 1';
CREATE ROLE qn_reader NOLOGIN;
GRANT USAGE ON SCHEMA marts TO qn_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA marts TO qn_reader;
CREATE TABLE marts.fct_orders_secret (x int);
COMMENT ON TABLE marts.fct_orders_secret IS 'hidden from the reader';
CREATE ROLE qn_writer NOLOGIN;
GRANT USAGE, CREATE ON SCHEMA marts TO qn_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON marts.fct_orders TO qn_writer;
`;

let db: PGlite;
let server: PGLiteSocketServer;
let port: number;

beforeAll(async () => {
  db = new PGlite();
  await db.waitReady;
  await db.exec(FIXTURE_SQL);
  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' });
  await server.start();
  port = Number(server.getServerConn().split(':').pop());
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await db?.close();
});

// Session state is shared by every connection to PGlite: undo what a test set.
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await db.exec('RESET ROLE; RESET TimeZone; RESET default_transaction_read_only; RESET DateStyle; RESET IntervalStyle; RESET statement_timeout');
});

/** A call's outcome, and whether it has one yet. */
function track(call: Promise<unknown>) {
  const tracked = { settled: false, outcome: call.catch((e: unknown) => e) };
  void tracked.outcome.finally(() => (tracked.settled = true));
  return tracked;
}

function settings(overrides: Record<string, unknown> = {}): PostgresSettings {
  return PostgresSettingsSchema.parse({
    host: '127.0.0.1',
    port,
    database: 'postgres',
    user: 'postgres',
    schemas: ['marts'],
    ssl: { mode: 'disable' },
    auth: { mode: 'password', secretRef: 'secret:PG_PASSWORD' },
    ...overrides,
  });
}

/** The adapter, signed in as `role` (SET ROLE after connect: PGlite has no login roles). */
function adapterAs(role?: string, options: { timeoutGraceMs?: number } = {}) {
  return createPostgresAdapter({
    hostGuard: ANY_HOST,
    ...options,
    createClient: (config) => {
      const client = new pg.Client(config);
      if (role) {
        const connect = client.connect.bind(client);
        client.connect = (async () => {
          await connect();
          await client.query(`SET ROLE ${role}`);
          return client;
        }) as typeof client.connect;
      }
      return client;
    },
  });
}

async function withClient<T>(role: string | undefined, fn: (client: WarehouseClient) => Promise<T>, overrides = {}): Promise<T> {
  const client = await adapterAs(role).connect(settings(overrides), SECRETS);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const RUN = { maxRows: 100, timeoutMs: 10_000 };

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port: free } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return free;
}

describe('settings', () => {
  it('fills in the defaults', () => {
    const parsed = PostgresSettingsSchema.parse({
      host: 'db.example.com',
      database: 'app',
      user: 'qn_reader',
      schemas: ['analytics'],
      auth: { mode: 'password', secretRef: 'secret:PG_PASSWORD' },
    });
    expect(parsed.port).toBe(5432);
    expect(parsed.ssl).toEqual({ mode: 'verify-full' });
  });

  it.each([
    ['no schemas', { schemas: [] }],
    ['an unknown field', { sslmode: 'disable' }],
    ['an inline password', { auth: { mode: 'password', secretRef: 'hunter2' } }],
    // The host is the config's choice: a deployment env var must never be sent there as a password.
    ['an env: password ref', { auth: { mode: 'password', secretRef: 'env:SNOWFLAKE_TOKEN' } }],
    ['a CA without verify-full', { ssl: { mode: 'require', caRef: 'secret:PG_CA' } }],
    ['a port out of range', { port: 70000 }],
    ['an empty host', { host: '  ' }],
  ])('refuses %s', (_, overrides) => {
    expect(() => settings(overrides)).toThrow();
  });

  it('names its secrets by role', () => {
    expect(postgresAdapter.secretRefs(settings())).toEqual({ password: 'secret:PG_PASSWORD' });
    expect(postgresAdapter.secretRefs(settings({ ssl: { mode: 'verify-full', caRef: 'secret:PG_CA' } }))).toEqual({
      password: 'secret:PG_PASSWORD',
      ca: 'secret:PG_CA',
    });
  });

  it('builds the client config per TLS mode, with per-client type parsers', () => {
    const base = { host: 'db.example.com', port: 5432, database: 'app', user: 'u', password: 'p', connectTimeoutMs: 1000 };
    expect(pgClientConfig({ ...base, ssl: { mode: 'disable' } }).ssl).toBe(false);
    expect(pgClientConfig({ ...base, ssl: { mode: 'require' } }).ssl).toEqual({ rejectUnauthorized: false });
    expect(pgClientConfig({ ...base, ssl: { mode: 'verify-full', ca: 'PEM' } }).ssl).toEqual({
      rejectUnauthorized: true,
      ca: 'PEM',
      servername: 'db.example.com',
    });
    // No SNI for an IP address; the certificate is still checked against it.
    expect(pgClientConfig({ ...base, host: '10.0.0.5', ssl: { mode: 'verify-full' } }).ssl).toEqual({ rejectUnauthorized: true });
    const config = pgClientConfig({ ...base, ssl: { mode: 'disable' } });
    expect(config).toMatchObject({ application_name: 'query.new', connectionTimeoutMillis: 1000 });
    expect(config.types).toBeDefined();
    expect(config.types).not.toBe(pg.types);
  });

  // The host is the config's choice: pg must never fill a missing password from the app server.
  it.each(['PGPASSWORD', '~/.pgpass'] as const)("sends an empty password, never the server's %s, when the config has none", async (ambient) => {
    const config = pgClientConfig({ host: 'db.example.com', port: 5432, database: 'app', user: 'u', password: '', ssl: { mode: 'disable' }, connectTimeoutMs: 1000 });
    expect(await passwordsSent(pg.Client, config, ambient)).toEqual(['']);
  });

  // Nor a user or database from PGUSER / PGDATABASE or the OS user: both are required settings, and pgClientConfig refuses them empty.
  it("names the settings' user and database, never the server's PGUSER / PGDATABASE, and refuses them empty", async () => {
    vi.stubEnv('PGUSER', AMBIENT_IDENTITY.PGUSER);
    vi.stubEnv('PGDATABASE', AMBIENT_IDENTITY.PGDATABASE);
    const s = settings();
    const base = { host: s.host, port: s.port, database: s.database, user: s.user, password: 'p', ssl: { mode: 'disable' as const }, connectTimeoutMs: 1000 };
    expect(await startupSent(pg.Client, pgClientConfig(base))).toEqual({ user: s.user, database: s.database });
    expect(() => pgClientConfig({ ...base, user: '' })).toThrow('No user: the connection settings name none.');
    expect(() => pgClientConfig({ ...base, database: '' })).toThrow('No database: the connection settings name none.');
    expect(() => settings({ user: ' ' })).toThrow();
    expect(() => settings({ database: '' })).toThrow();
  });
});

describe('runQuery', () => {
  it.each([
    ['a write', 'DELETE FROM marts.fct_orders'],
    ['two statements', 'SELECT 1; SELECT 2'],
    ['the SET TRANSACTION READ WRITE escape', 'SET TRANSACTION READ WRITE'],
    ['set_config', "SELECT set_config('transaction_read_only', 'off', true)"],
    ['an advisory lock', 'SELECT pg_advisory_lock(1)'],
  ])('refuses %s before anything reaches the server', async (_, sql) => {
    await withClient(undefined, async (client) => {
      const query = vi.spyOn(pg.Client.prototype, 'query');
      const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SqlRefusedError);
      expect(query).not.toHaveBeenCalled();
      expect(postgresAdapter.errorCode(error)).toBe('refused');
      expect(postgresAdapter.isInputError(error)).toBe(true);
    });
  });

  it('runs on the extended protocol, so the server refuses a second statement too', async () => {
    const client = new pg.Client({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres' });
    await client.connect();
    try {
      const error = await readCapped(client, 'SELECT 1; SELECT 2', undefined, 10).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: '42601' });
    } finally {
      await client.end();
    }
  });

  it('answers concurrent calls on one connection, each in a read-only transaction', async () => {
    await withClient(undefined, async (client) => {
      const sql = "SELECT current_setting('transaction_read_only') AS ro FROM pg_sleep(0.02)";
      const results = await Promise.all([client.runQuery(sql, RUN), client.runQuery(sql, RUN), client.listTables()]);
      expect(results[0].rows).toEqual([{ ro: 'on' }]);
      expect(results[1].rows).toEqual([{ ro: 'on' }]);
      expect(results[2].length).toBeGreaterThan(0);
    });
  });

  it("blocks a write in the read-only transaction, even for a role that has INSERT (25006)", async () => {
    await withClient('qn_writer', async (client) => {
      const error = await client.runQuery('SELECT marts.bump()', RUN).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/read-only transaction/);
      expect(((error as Error).cause as { code?: string }).code).toBe('25006');
      expect(postgresAdapter.errorCode(error)).toBe('SQLSTATE 25006');
      expect(postgresAdapter.isInputError(error)).toBe(true);
    });
    expect((await db.query('SELECT count(*)::int AS n FROM marts.fct_orders WHERE order_id = 999999')).rows).toEqual([{ n: 0 }]);
  });

  it('caps rows at maxRows and says when there were more, whatever LIMIT the SQL has', async () => {
    // node-sql-parser can't read FETCH FIRST; the guard says so and checks it by its other layers.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withClient('qn_reader', async (client) => {
      const capped = await client.runQuery('SELECT order_id FROM marts.fct_orders ORDER BY order_id LIMIT 500', RUN);
      expect(capped.rows).toHaveLength(100);
      expect(capped.truncated).toBe(true);
      expect(capped.rows[99]).toEqual({ order_id: 100 });
      expect(capped.columns).toEqual(['order_id']);

      const exact = await client.runQuery('SELECT order_id FROM marts.fct_orders ORDER BY order_id LIMIT 100', RUN);
      expect(exact.rows).toHaveLength(100);
      expect(exact.truncated).toBe(false);

      const small = await client.runQuery('SELECT order_id FROM marts.fct_orders FETCH FIRST 5 ROWS ONLY', RUN);
      expect(small.rows).toHaveLength(5);
      expect(small.truncated).toBe(false);
      expect(small.usage.durationMs).toBeGreaterThanOrEqual(0);

      // The cursor was closed and the transaction rolled back: the client goes on working.
      const after = await client.runQuery('SELECT count(*) AS n FROM marts.fct_orders', RUN);
      expect(after.rows).toEqual([{ n: 2000 }]);
    });
  });

  it('keeps both values of same-named columns: SELECT a.id, b.id gives id and id_2', async () => {
    await withClient('qn_reader', async (client) => {
      const joined = await client.runQuery(
        'SELECT a.customer_id AS id, b.order_id AS id FROM marts.dim_customers a JOIN marts.fct_orders b ON b.customer_id = a.customer_id ORDER BY b.order_id LIMIT 2',
        RUN,
      );
      expect(joined.columns).toEqual(['id', 'id_2']);
      expect(joined.rows).toEqual([
        { id: 2, id_2: 1 },
        { id: 3, id_2: 2 },
      ]);
      // A later duplicate skips a name the result already has; values stay in their own column.
      const taken = await client.runQuery('SELECT 1 AS id, 2 AS id, 3 AS id_2', RUN);
      expect(taken.columns).toEqual(['id', 'id_3', 'id_2']);
      expect(taken.rows).toEqual([{ id: 1, id_3: 2, id_2: 3 }]);
    });
  });

  it('returns the columns of an empty result', async () => {
    await withClient('qn_reader', async (client) => {
      const result = await client.runQuery('SELECT order_id, amount FROM marts.fct_orders WHERE false', RUN);
      expect(result).toMatchObject({ columns: ['order_id', 'amount'], rows: [], truncated: false });
    });
  });

  it('takes positional parameters and refuses named ones', async () => {
    await withClient('qn_reader', async (client) => {
      const result = await client.runQuery('SELECT order_id FROM marts.fct_orders WHERE order_id = ANY($1) AND customer_id > $2 ORDER BY 1', {
        ...RUN,
        params: [[1, 2, 3], 0],
      });
      expect(result.rows).toEqual([{ order_id: 1 }, { order_id: 2 }, { order_id: 3 }]);

      const query = vi.spyOn(pg.Client.prototype, 'query');
      await expect(client.runQuery('SELECT $1::int AS a', { ...RUN, params: { id: 1 } })).rejects.toThrow(/positional parameters/);
      expect(query).not.toHaveBeenCalled();
    });
  });

  it('returns exact, JSON-safe values, with dates on their own day east of UTC', async () => {
    // Both zones east of UTC: the host's (pg's default date parser used it) and the server session's.
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(new Date(2024, 0, 15).getTimezoneOffset()).toBe(-540);
    await db.exec("SET TimeZone = 'Asia/Tokyo'");
    const sql = String.raw`SELECT 9007199254740993::bigint AS big_unsafe, 42::bigint AS big_safe, 123.45::numeric(12,2) AS num,
      12345678901234567890.123::numeric AS num_huge, 'NaN'::numeric AS num_nan, '2024-01-15'::date AS d,
      '2024-01-15 23:30:00.123456'::timestamp AS ts, '2024-01-15 23:30:00.5+00'::timestamptz AS tstz,
      'infinity'::timestamptz AS tstz_inf, '-infinity'::date AS d_inf, '1 day 02:03:04'::interval AS iv,
      ARRAY[1, 9007199254740993]::bigint[] AS big_arr, ARRAY['2024-01-15'::date, NULL] AS d_arr, ARRAY['1.10'::numeric] AS num_arr,
      ARRAY['2024-01-15 23:30:00+00'::timestamptz] AS tstz_arr, '{"k":[1,2]}'::jsonb AS j, '\x0102'::bytea AS b,
      'NaN'::float8 AS f, NULL::int AS n, '{"id": 12345678901234567891, "n": 1.50, "e": 1e3, "s": "x"}'::json AS j_big,
      ARRAY['{"a": 9007199254740993}'::jsonb] AS jb_arr`;
    await withClient(undefined, async (client) => {
      const { rows } = await client.runQuery(sql, RUN);
      expect(rows[0]).toEqual({
        big_unsafe: '9007199254740993',
        big_safe: 42,
        num: 123.45,
        num_huge: '12345678901234567890.123',
        num_nan: 'NaN',
        d: '2024-01-15',
        ts: '2024-01-15T23:30:00.123456',
        tstz: '2024-01-15T23:30:00.5Z',
        tstz_inf: 'infinity',
        d_inf: '-infinity',
        iv: '1 day 02:03:04',
        big_arr: [1, '9007199254740993'],
        d_arr: ['2024-01-15', null],
        num_arr: [1.1],
        tstz_arr: ['2024-01-15T23:30:00Z'],
        j: { k: [1, 2] },
        b: 'AQI=',
        f: null,
        n: null,
        // JSON.parse alone would give 12345678901234567000 and 9007199254740992.
        j_big: { id: '12345678901234567891', n: 1.5, e: 1000, s: 'x' },
        jb_arr: [{ a: '9007199254740993' }],
      });
      expect(JSON.parse(JSON.stringify(rows))).toEqual(rows);
    });
    // The global parsers are untouched: other pg users in the process still get pg's defaults.
    expect(pg.types.getTypeParser(20, 'text')('42')).toBe('42');
  });

  it("returns ISO dates and intervals whatever DateStyle and IntervalStyle the role or database defaults to", async () => {
    await db.exec("SET DateStyle = 'SQL, DMY'; SET IntervalStyle = iso_8601");
    const sql = `SELECT '2024-01-15'::date AS d, '2024-01-15 23:30:00.5'::timestamp AS ts, '2024-01-15 23:30:00.5+00'::timestamptz AS tstz,
      ARRAY['2024-01-15'::date] AS d_arr, '1 day 02:03:04'::interval AS iv`;
    await withClient(undefined, async (client) => {
      const { rows } = await client.runQuery(sql, RUN);
      expect(rows[0]).toEqual({ d: '2024-01-15', ts: '2024-01-15T23:30:00.5', tstz: '2024-01-15T23:30:00.5Z', d_arr: ['2024-01-15'], iv: '1 day 02:03:04' });
    });
  });

  it('wraps driver errors with the SQLSTATE on the cause', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await withClient('qn_reader', async (client) => {
      const cases: [string, string][] = [
        ['SELECT * FROM marts.nope', '42P01'],
        ['SELECT nope FROM marts.fct_orders', '42703'],
        ['SELECT 1 +', '42601'],
        ['SELECT * FROM staging.raw_orders', '42501'],
        ['SELECT 1/0', '22012'],
        // Fixable SQL mistakes too: a scalar subquery with two rows, a set-returning function in CASE.
        ['SELECT (SELECT g FROM generate_series(1,2) g)', '21000'],
        ['SELECT CASE WHEN true THEN generate_series(1,2) END', '0A000'],
      ];
      for (const [sql, code] of cases) {
        const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
        expect(error, sql).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/^Query execution failed: /);
        expect(postgresAdapter.errorCode(error)).toBe(`SQLSTATE ${code}`);
        // What query history records for it: the client's own code.
        expect(client.errorCode(error)).toBe(`SQLSTATE ${code}`);
        expect(postgresAdapter.isInputError(error)).toBe(true);
      }
      // A failed query leaves the transaction rolled back and the client usable.
      expect((await client.runQuery('SELECT 1 AS one', RUN)).rows).toEqual([{ one: 1 }]);
    });
  });
});

// One cell can be a gigabyte, and the server can be one the org runs itself: the rows are capped by size too.
describe('the byte budget (maxBytes)', () => {
  it('drops the connection at a cell past the budget, and fails with ResultTooLargeError', async () => {
    await withClient(undefined, async (client) => {
      const error = await client.runQuery("SELECT repeat('x', 200000) AS big", { ...RUN, maxBytes: 50_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect((error as Error).message).toBe('The result is too large to read (over 50000 bytes). Narrow the query: select fewer columns or rows, or aggregate.');
      expect(postgresAdapter.errorCode(error)).toBe('result-too-large');
      expect(postgresAdapter.isInputError(error)).toBe(true);
      // The rest was never read: the session ends with the socket, and the caller's next call opens a new one.
      await vi.waitFor(() => expect(client.isOpen?.()).toBe(false));
    });
  });

  it('stops at many small rows past the budget, though maxRows allows them all', async () => {
    await withClient(undefined, async (client) => {
      const sql = "SELECT g AS n, repeat('y', 100) AS pad FROM generate_series(1, 5000) g";
      await expect(client.runQuery(sql, { ...RUN, maxRows: 10_000, maxBytes: 100_000 })).rejects.toBeInstanceOf(ResultTooLargeError);
    });
  });

  it('returns a result under the budget unchanged, and keeps the session', async () => {
    await withClient(undefined, async (client) => {
      const sql = 'SELECT order_id, amount, ordered_at FROM marts.fct_orders ORDER BY order_id';
      const { usage: _, ...unbudgeted } = await client.runQuery(sql, RUN);
      expect(await client.runQuery(sql, { ...RUN, maxBytes: 1_000_000 })).toEqual({ ...unbudgeted, usage: expect.any(Object) });
      expect(client.isOpen?.()).toBe(true);
    });
  });

  it('refuses an invalid budget before anything reaches the server', async () => {
    await withClient(undefined, async (client) => {
      const query = vi.spyOn(pg.Client.prototype, 'query');
      await expect(client.runQuery('SELECT 1', { ...RUN, maxBytes: 0 })).rejects.toThrow('Invalid maxBytes: 0');
      expect(query).not.toHaveBeenCalled();
    });
  });

  // A server can announce a message of any length, which pg buffers whole before there is a row to count.
  it("counts the socket's bytes, not parsed rows: a message that never ends is dropped", async () => {
    const socket = new EventEmitter();
    const destroy = vi.fn(() => socket.emit('close'));
    const fake = { connection: { stream: Object.assign(socket, { destroy }) }, end: async () => {} } as unknown as pg.Client;
    const read = new Promise<never>((_, reject) => socket.on('close', () => reject(new Error('Connection terminated unexpectedly'))));
    const reading = readPgWithinBudget(fake, new ResultBudget(1_000), () => read);
    for (let i = 0; i < 10; i++) socket.emit('data', Buffer.alloc(400));
    await expect(reading).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount('data')).toBe(0);
  });
});

describe('errorCode and isInputError', () => {
  const pgError = (code: string) => Object.assign(new Error('driver message'), { code });
  const wrapped = (code: string) => new Error('Query execution failed', { cause: pgError(code) });

  it.each([
    ['42P01', true],
    ['42703', true],
    ['42601', true],
    ['22P02', true],
    ['25006', true],
    ['21000', true],
    ['0A000', true],
    ['57014', false],
    ['08006', false],
    ['28P01', false],
    ['28000', false],
    ['53300', false],
  ])('SQLSTATE %s → input error: %s', (code, input) => {
    expect(pgErrorCode(wrapped(code))).toBe(`SQLSTATE ${code}`);
    expect(isPgInputError(wrapped(code))).toBe(input);
    expect(isPgInputError(pgError(code))).toBe(input);
  });

  it('reads timeouts, network errors and errors without a code', () => {
    expect(pgErrorCode(new QueryTimeoutError('timeout', 1000))).toBe('timeout');
    expect(pgErrorCode(new QueryTimeoutError('aborted', 1000))).toBe('timeout');
    expect(isPgInputError(new QueryTimeoutError('timeout', 1000, { cause: pgError('57014') }))).toBe(false);
    expect(pgErrorCode(wrapped('ECONNREFUSED'))).toBe('code ECONNREFUSED');
    expect(isPgInputError(wrapped('ECONNREFUSED'))).toBe(false);
    expect(pgErrorCode(new Error('x'))).toBe('no code');
    expect(pgErrorCode('x')).toBe('no code');
  });

  it('describes sign-in failures in plain words, without secrets', () => {
    const target = { host: 'db.example.com', port: 5432, database: 'app', user: 'qn_reader' };
    const describe = (error: unknown) => describePgConnectError(error, target, 10_000, [PASSWORD]);
    expect(describe(pgError('28P01'))).toBe('Password authentication failed for user "qn_reader".');
    expect(describe(pgError('28000'))).toMatch(/role doesn't exist .* pg_hba\.conf/);
    expect(describe(Object.assign(new Error('no pg_hba.conf entry for host "1.2.3.4", no encryption'), { code: '28000' }))).toMatch(/requires TLS/);
    expect(describe(pgError('3D000'))).toBe('Database "app" doesn\'t exist on db.example.com:5432.');
    expect(describe(pgError('ENOTFOUND'))).toMatch(/Couldn't resolve host "db.example.com"/);
    expect(describe(new Error('timeout expired'))).toMatch(/No answer from db.example.com:5432 within 10s/);
    expect(describe(pgError('SELF_SIGNED_CERT_IN_CHAIN'))).toMatch(/caRef/);
    expect(describe(pgError('ERR_TLS_CERT_ALTNAME_INVALID'))).toMatch(/isn't for "db.example.com"/);
    expect(describe(new Error('The server does not support SSL connections'))).toMatch(/doesn't accept TLS/);
    expect(describe(new Error(`odd failure mentioning ${PASSWORD}`))).toBe('Could not sign in: odd failure mentioning [redacted]');
  });
});

// The statement_timeout a query runs under, on a real engine.
describe('statement_timeout', () => {
  const effective = (client: WarehouseClient) => client.runQuery("SELECT current_setting('statement_timeout') AS t", RUN).then((r) => r.rows[0].t);

  it("is the call's limit, and the session's own is untouched afterwards", async () => {
    await withClient(undefined, async (client) => {
      expect(await effective(client)).toBe('10s');
      expect((await db.query<{ t: string }>("SELECT current_setting('statement_timeout') AS t")).rows[0].t).toBe('0');
    });
  });

  it('never raises a lower one the customer set', async () => {
    await db.exec("SET statement_timeout = '7s'");
    await withClient(undefined, async (client) => {
      expect(await effective(client)).toBe('7s');
    });
  });
});

describe('timeout and cancel (fake client: PGlite has no timers)', () => {
  /** The results of a transaction's opening round trip: BEGIN, two SET LOCALs, SHOW statement_timeout (`theirs`), the backend pid. */
  const opened = (theirs: string | undefined, pid: number) => [
    { rows: [] },
    { rows: [] },
    { rows: [] },
    { rows: theirs === undefined ? [] : [{ statement_timeout: theirs }] },
    { rows: [{ pid }] },
  ];

  /**
   * Answers the transaction's own statements; the query's cursor never answers unless `onCursor` makes it. With `hangCatalog`,
   * neither does a catalog query. The transaction's SHOW statement_timeout answers `statementTimeout` (Postgres's default, 0).
   */
  class FakeClient extends EventEmitter {
    readonly sql: string[] = [];
    readonly cancelled: unknown[] = [];
    ended = false;
    constructor(
      private readonly onCursor?: (cursor: Cursor) => void,
      private readonly statementTimeout = '0',
      private readonly hangCatalog = false,
    ) {
      super();
    }
    async connect() {}
    async end() {
      this.ended = true;
    }
    query(query: unknown, values?: unknown[]) {
      if (query instanceof Cursor) {
        this.onCursor?.(query);
        return query;
      }
      const text = String(query);
      this.sql.push(text);
      if (text.startsWith('SELECT pg_cancel_backend')) this.cancelled.push(...(values ?? []));
      if (text.startsWith('BEGIN READ ONLY')) return Promise.resolve(opened(this.statementTimeout, 4242));
      if (this.hangCatalog && text.includes('pg_catalog.')) return new Promise(() => {});
      return Promise.resolve({ rows: [] });
    }
  }

  function fakeAdapter(onCursor?: (cursor: Cursor) => void, { statementTimeout, hangCatalog = false }: { statementTimeout?: string; hangCatalog?: boolean } = {}) {
    const clients: FakeClient[] = [];
    const adapter = createPostgresAdapter({
      hostGuard: ANY_HOST,
      timeoutGraceMs: 20,
      createClient: () => {
        const client = new FakeClient(clients.length === 0 ? onCursor : undefined, statementTimeout, clients.length === 0 && hangCatalog);
        clients.push(client);
        return client as unknown as pg.Client;
      },
    });
    return { adapter, clients };
  }

  it('cancels the backend from a second connection when the server stops answering, then drops the connection', async () => {
    const { adapter, clients } = fakeAdapter();
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const run = track(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 50 }));
    // The limit plus the 20ms grace period for the server's own statement_timeout.
    await vi.advanceTimersByTimeAsync(69);
    expect(run.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await run.outcome;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect((error as QueryTimeoutError).reason).toBe('timeout');
    expect((error as Error).message).toBe('Query timed out after 50ms');
    expect(adapter.errorCode(error)).toBe('timeout');
    expect(adapter.isInputError(error)).toBe(false);

    const [main, cancel] = clients;
    expect(main.sql.slice(0, 2)).toEqual([
      'BEGIN READ ONLY; SET LOCAL DateStyle = ISO; SET LOCAL IntervalStyle = postgres; SHOW statement_timeout; SELECT pg_backend_pid() AS pid',
      'SET LOCAL statement_timeout = 50',
    ]);
    // The call has already rejected; the cancel and the drop run after it.
    await vi.waitFor(() => {
      expect(cancel.cancelled).toEqual([4242]);
      expect(cancel.ended).toBe(true);
      expect(main.ended).toBe(true);
    });
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow(/connection is closed/);
  });

  it('cancels when the signal aborts', async () => {
    const { adapter, clients } = fakeAdapter();
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    await vi.waitFor(() => expect(clients[1].cancelled).toEqual([4242]));
  });

  it("cancels a catalog query when the caller's signal aborts", async () => {
    const { adapter, clients } = fakeAdapter(undefined, { hangCatalog: true });
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.listTables({}, { timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    await vi.waitFor(() => expect(clients[1].cancelled).toEqual([4242]));
  });

  it("bounds a catalog query by the caller's timeoutMs, not the 30s default", async () => {
    const { adapter, clients } = fakeAdapter(undefined, { hangCatalog: true });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.describeTable({ schema: 'marts', name: 'fct_orders' }, { timeoutMs: 50 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 50ms' });
    expect(clients[0].sql[1]).toBe('SET LOCAL statement_timeout = 50');
    await vi.waitFor(() => expect(clients[1].cancelled).toEqual([4242]));
  });

  // A catalog lookup's 'metadata' deadline is set on the server too, never above the customer's own.
  it.each([
    ['a lower one the customer set wins', '7s', 7_000],
    ['a higher one is lowered to the deadline', '5min', QUERY_DEADLINES_MS.metadata],
    ['none (0) is the deadline', '0', QUERY_DEADLINES_MS.metadata],
  ])("sets a catalog lookup's 'metadata' deadline as its statement_timeout: %s", async (_, theirs, expected) => {
    const { adapter, clients } = fakeAdapter(undefined, { statementTimeout: theirs });
    const client = await adapter.connect(settings(), SECRETS);
    await client.describeTable({ schema: 'marts', name: 'fct_orders' }, queryDeadline('metadata')).catch(() => {});
    expect(clients[0].sql[1]).toBe(`SET LOCAL statement_timeout = ${expected}`);
  });

  it("names the customer's lower statement_timeout when it stops a catalog lookup", async () => {
    const { adapter, clients } = fakeAdapter(undefined, { statementTimeout: '2s' });
    const client = await adapter.connect(settings(), SECRETS);
    const answer = clients[0].query.bind(clients[0]);
    clients[0].query = ((query: unknown, values?: unknown[]) =>
      String(query).includes('pg_catalog.')
        ? Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))
        : answer(query, values)) as typeof answer;
    await expect(client.listTables({}, queryDeadline('metadata'))).rejects.toMatchObject({ reason: 'timeout', message: 'Query timed out after 2s' });
  });

  /**
   * A session on a fake client whose body for query 'HOLD' waits for `release`; the cancel takes `cancelMs`.
   * The transaction's SHOW statement_timeout answers `statementTimeout`, or the next of a list for each transaction
   * (one backend after another, as behind a transaction pooler). SET LOCAL statement_timeout goes to `timeouts`, not `sent`.
   */
  function holdingSession(cancelMs = 0, statementTimeout: string | string[] = '0') {
    const sent: string[] = [];
    const timeouts: number[] = [];
    const backends = [statementTimeout].flat();
    let transactions = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const fake = Object.assign(new EventEmitter(), {
      end: async () => {},
      query: async (text: string) => {
        const set = /SET LOCAL statement_timeout = (\d+)/.exec(text);
        if (set) timeouts.push(Number(set[1]));
        if (text.startsWith('SET LOCAL statement_timeout')) return { rows: [] };
        // Outside a transaction, as one before BEGIN would be: answered, but by whichever backend is free.
        if (text === 'SHOW statement_timeout') return { rows: [{ statement_timeout: backends[0] }] };
        sent.push(text.startsWith('BEGIN') ? 'BEGIN' : text);
        if (text === 'HOLD') await held;
        return text.startsWith('BEGIN') ? opened(backends[Math.min(transactions++, backends.length - 1)], 1) : { rows: [] };
      },
    });
    const session = new PgSession(fake as unknown as pg.Client, {
      graceMs: 20,
      cancelBackend: () => new Promise((resolve) => setTimeout(resolve, cancelMs)),
    });
    return { session, sent, timeouts, release };
  }

  // SET LOCAL overrides a statement_timeout the customer set on the role or database.
  it.each([
    ['a lower one the customer set wins', '5s', 5_000],
    ['in ms, as pg_settings has it', '2500', 2_500],
    ['a higher one is lowered to the call', '1min', 10_000],
    ['none (0) is the call', '0', 10_000],
  ])("never raises the session's own statement_timeout: %s", async (_, theirs, expected) => {
    const { session, timeouts } = holdingSession(0, theirs);
    await session.transaction(10_000, undefined, (client) => client.query('A'));
    await session.transaction(10_000, undefined, (client) => client.query('B'));
    expect(timeouts).toEqual([expected, expected]);
  });

  // Behind a transaction pooler each transaction can land on another backend, and an ALTER ROLE ... SET reaches only new ones.
  it("reads the customer's statement_timeout on the backend each transaction runs on", async () => {
    const { session, timeouts } = holdingSession(0, ['0', '5s', '0']);
    for (const query of ['A', 'B', 'C']) await session.transaction(110_000, undefined, (client) => client.query(query));
    expect(timeouts).toEqual([110_000, 5_000, 110_000]);
    expect(session.serverLimitMs(110_000)).toBe(110_000);
  });

  it("sets no statement_timeout when the session's can't be read, so the customer's holds", async () => {
    const sent: string[] = [];
    const fake = Object.assign(new EventEmitter(), {
      end: async () => {},
      query: async (text: string) => {
        sent.push(text);
        return text.startsWith('BEGIN') ? opened(undefined, 1) : { rows: [] };
      },
    });
    const session = new PgSession(fake as unknown as pg.Client, { cancelBackend: async () => {} });
    await session.transaction(10_000, undefined, (client) => client.query('A'));
    expect(sent).toEqual([
      'BEGIN READ ONLY; SET LOCAL DateStyle = ISO; SET LOCAL IntervalStyle = postgres; SHOW statement_timeout; SELECT pg_backend_pid() AS pid',
      'A',
      'ROLLBACK',
    ]);
  });

  // A server of the tenant's can answer the session's own statements with one huge message, which pg buffers whole.
  it("reads the session's own statements within the default byte budget, and drops the socket past it", async () => {
    const stream = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const body = vi.fn();
    const fake = Object.assign(new EventEmitter(), {
      connection: { stream },
      end: async () => {},
      query: (text: string) => {
        if (!text.startsWith('BEGIN')) return Promise.reject(new Error('Client was closed and is not queryable'));
        // SHOW statement_timeout's answer, past the budget; the message never completes.
        stream.emit('data', Buffer.alloc(DEFAULT_RESULT_MAX_BYTES + 1));
        return new Promise(() => {});
      },
    });
    const session = new PgSession(fake as unknown as pg.Client, { cancelBackend: async () => {} });
    await expect(session.transaction(10_000, undefined, body)).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(stream.destroy).toHaveBeenCalledTimes(1);
    expect(body).not.toHaveBeenCalled();
  });

  it('parses SHOW statement_timeout', () => {
    expect(['0', '250', '250ms', '30s', '5min', '2h', '1d', '1.5s', 'odd', '', undefined].map(pgTimeoutMs)).toEqual([
      0, 250, 250, 30_000, 300_000, 7_200_000, 86_400_000, 1_500, undefined, undefined, undefined,
    ]);
  });

  it('rejects a queued call when its signal aborts, without waiting for the call ahead of it', async () => {
    const { session, sent, release } = holdingSession();
    vi.useFakeTimers();
    const first = session.transaction(10_000, undefined, (client) => client.query('HOLD'));
    const controller = new AbortController();
    const second = track(session.transaction(10_000, controller.signal, (client) => client.query('B')));
    await vi.advanceTimersByTimeAsync(20);
    expect(second.settled).toBe(false);
    controller.abort();
    expect(await second.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    release();
    await first;
    // The aborted call left the queue unsent; nothing was cancelled, so the session goes on.
    await session.transaction(1000, undefined, (client) => client.query('C'));
    expect(sent).toEqual(['BEGIN', 'HOLD', 'ROLLBACK', 'BEGIN', 'C', 'ROLLBACK']);
  });

  it("counts a queued call's wait against its timeout, and gives the server what is left", async () => {
    const { session, sent, timeouts, release } = holdingSession();
    vi.useFakeTimers();
    const first = session.transaction(10_000, undefined, (client) => client.query('HOLD'));
    const timedOut = track(session.transaction(50, undefined, (client) => client.query('B')));
    // At its limit plus the 20ms grace period, still queued.
    await vi.advanceTimersByTimeAsync(69);
    expect(timedOut.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await timedOut.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 50ms' });
    const later = session.transaction(5000, undefined, (client) => client.query('C'));
    await vi.advanceTimersByTimeAsync(30);
    release();
    await first;
    await later;
    expect(sent).toEqual(['BEGIN', 'HOLD', 'ROLLBACK', 'BEGIN', 'C', 'ROLLBACK']);
    // The first call had nothing ahead of it; the later one waited 30ms behind it, and that came off its 5 s.
    expect(timeouts).toEqual([10_000, 4_970]);
  });

  it('rejects as soon as the signal aborts, even if the work finishes while the cancel is under way', async () => {
    // The cancel round trip takes 200 ms; the work finishes 10 ms after the abort.
    const { session, release } = holdingSession(200);
    vi.useFakeTimers();
    const controller = new AbortController();
    const call = track(
      session.transaction(10_000, controller.signal, async (client) => {
        await client.query('HOLD');
        return 'rows';
      }),
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    setTimeout(release, 10);
    await vi.advanceTimersByTimeAsync(10);
    // Rejected with the cancel still 190ms from answering.
    expect(call.settled).toBe(true);
    expect(await call.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    await expect(session.transaction(1000, undefined, async () => 'x')).rejects.toThrow(/connection is closed/);
  });

  it('bounds the cancel connection: an unanswered cancel destroys it at the deadline', async () => {
    let destroyed = false;
    const fake = Object.assign(new EventEmitter(), {
      connect: async () => {},
      // A wedged server: neither the cancel nor the goodbye is ever answered.
      query: () => new Promise(() => {}),
      end: () => new Promise(() => {}),
      connection: { stream: { destroy: () => (destroyed = true) } },
    });
    vi.useFakeTimers();
    const cancel = pgCancelBackend({}, () => fake as unknown as pg.Client, 30);
    const cancelling = track(cancel(4242));
    await vi.advanceTimersByTimeAsync(29);
    expect(cancelling.settled).toBe(false);
    expect(destroyed).toBe(false);
    // The cancel stops at 30ms; the goodbye gets what is left of the deadline (nothing), one timer tick.
    await vi.advanceTimersByTimeAsync(2);
    expect(cancelling.settled).toBe(true);
    expect(await cancelling.outcome).toBeInstanceOf(Error);
    expect(destroyed).toBe(true);
  });

  it('sends nothing for a signal that has already aborted', async () => {
    const { adapter, clients } = fakeAdapter();
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    controller.abort();
    await expect(client.runQuery('SELECT 1', { ...RUN, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
    expect(clients[0].sql).toEqual([]);
  });

  it("reports the server's statement_timeout (57014) as a timeout and keeps the connection", async () => {
    const { adapter, clients } = fakeAdapter((cursor) =>
      setImmediate(() =>
        (cursor as unknown as { handleError(e: Error): void }).handleError(
          Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
        ),
      ),
    );
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 5000 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 5s' });
    expect(((error as Error).cause as { code: string }).code).toBe('57014');
    expect(adapter.isInputError(error)).toBe(false);
    expect(clients[0].sql).toContain('ROLLBACK');
    expect(clients).toHaveLength(1);
    expect(clients[0].ended).toBe(false);
  });

  it("names the customer's lower statement_timeout when it is the one that fired", async () => {
    const timedOut = (cursor: Cursor) =>
      setImmediate(() =>
        (cursor as unknown as { handleError(e: Error): void }).handleError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })),
      );
    const { adapter } = fakeAdapter(timedOut, { statementTimeout: '2s' });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 5000 })).rejects.toMatchObject({ reason: 'timeout', message: 'Query timed out after 2s' });
  });

  it("runs a session's calls one after another, so a second call never lands in the first one's transaction", async () => {
    const sent: string[] = [];
    const fake = Object.assign(new EventEmitter(), {
      end: async () => {},
      query: async (text: string) => {
        sent.push(text.startsWith('BEGIN') ? 'BEGIN' : text);
        return text.startsWith('BEGIN') ? opened(undefined, 1) : { rows: [] };
      },
    });
    const session = new PgSession(fake as unknown as pg.Client, { cancelBackend: async () => {} });
    let release!: () => void;
    const first = session.transaction(1000, undefined, async (client) => {
      await client.query('A');
      await new Promise<void>((resolve) => (release = resolve));
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Without the queue, B's BEGIN would join A's transaction and B would run after A's ROLLBACK: not read-only, no time limit.
    const second = session.transaction(1000, undefined, (client) => client.query('B'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await Promise.all([first, second]);
    // SHOW statement_timeout unanswered here: no SET LOCAL statement_timeout.
    expect(sent).toEqual(['BEGIN', 'A', 'ROLLBACK', 'BEGIN', 'B', 'ROLLBACK']);
  });

  it('refuses a zero or negative timeout, which would mean no limit to Postgres', async () => {
    const { adapter } = fakeAdapter();
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 0 })).rejects.toThrow(/Invalid timeout/);
  });
});

describe('listTables', () => {
  it("lists tables, views and materialized views in the configured schemas, with comments and estimates", async () => {
    const tables = await withClient('qn_reader', (client) => client.listTables());
    expect(tables).toEqual([
      { schema: 'marts', name: 'dim_customers', kind: 'TABLE', rowEstimate: null, description: 'Customer dimension' },
      { schema: 'marts', name: 'fct_orders', kind: 'TABLE', rowEstimate: 2000, description: 'One row per order' },
      { schema: 'marts', name: 'mv_customer_ltv', kind: 'MATERIALIZED_VIEW', rowEstimate: null, description: 'Lifetime value per customer' },
      { schema: 'marts', name: 'v_daily_revenue', kind: 'VIEW', rowEstimate: null, description: 'Revenue by day' },
    ]);
  });

  it("hides what the role can't read, even in a configured schema", async () => {
    // fct_orders_secret (no grant) and the whole staging schema (no USAGE) stay hidden, comments included.
    const tables = await withClient('qn_reader', (client) => client.listTables(), { schemas: ['marts', 'staging'] });
    expect(tables.map((t) => t.name)).not.toContain('fct_orders_secret');
    expect(tables.some((t) => t.schema === 'staging')).toBe(false);
    expect(JSON.stringify(tables)).not.toMatch(/SECRET|hidden/);
  });

  it('stays inside the configured schemas, whatever the filter asks for', async () => {
    await withClient(undefined, async (client) => {
      expect(await client.listTables({ schemas: ['staging'] })).toEqual([]);
      expect((await client.listTables()).map((t) => t.name)).toContain('fct_orders_secret');
    });
    const both = await withClient(undefined, (client) => client.listTables({ schemas: ['staging'] }), { schemas: ['marts', 'staging'] });
    expect(both.map((t) => `${t.schema}.${t.name}`)).toEqual(['staging.raw_orders']);
  });

  it('filters by a LIKE pattern on the name or the description', async () => {
    await withClient('qn_reader', async (client) => {
      expect((await client.listTables({ pattern: 'fct%' })).map((t) => t.name)).toEqual(['fct_orders']);
      expect((await client.listTables({ pattern: 'revenue' })).map((t) => t.name)).toEqual(['v_daily_revenue']);
    });
  });
});

describe('listSchemas', () => {
  it('lists every schema the role can use, configured or not, with the tables it can read', async () => {
    // qn_reader: USAGE on marts only, and no grant on fct_orders_secret.
    expect(await withClient('qn_reader', (client) => client.listSchemas())).toEqual({ schemas: [
      { name: 'marts', tableCount: 4 },
      { name: 'public', tableCount: 0 },
    ], complete: true });
  });

  it('includes schemas outside the configured ones, and leaves out the system catalogs', async () => {
    const schemas = await withClient(undefined, (client) => client.listSchemas());
    expect(schemas).toEqual({ schemas: [
      { name: 'marts', tableCount: 5 },
      { name: 'public', tableCount: 0 },
      { name: 'staging', tableCount: 1 },
    ], complete: true });
  });
});

describe('describeTable', () => {
  it('returns columns with types, nullability, defaults and comments, and the table comment', async () => {
    await withClient('qn_reader', async (client) => {
      const orders = await client.describeTable({ schema: 'marts', name: 'fct_orders' });
      expect(orders).toMatchObject({ table: { schema: 'marts', name: 'fct_orders' }, kind: 'TABLE', description: 'One row per order' });
      expect(orders.columns).toEqual([
        { name: 'order_id', type: 'bigint', nullable: false, defaultValue: null, comment: null },
        { name: 'customer_id', type: 'integer', nullable: true, defaultValue: null, comment: null },
        { name: 'amount', type: 'numeric(12,2)', nullable: true, defaultValue: null, comment: 'Order amount in USD' },
        { name: 'ordered_at', type: 'timestamp with time zone', nullable: true, defaultValue: null, comment: null },
        { name: 'order_date', type: 'date', nullable: true, defaultValue: null, comment: null },
      ]);
      const customers = await client.describeTable({ schema: 'marts', name: 'dim_customers' });
      expect(customers.columns.find((c) => c.name === 'region')?.defaultValue).toBe("'NA'::text");
      const view = await client.describeTable({ schema: 'marts', name: 'v_daily_revenue' });
      expect(view).toMatchObject({ kind: 'VIEW', description: 'Revenue by day' });
      expect(view.columns.find((c) => c.name === 'revenue')?.comment).toBe('Sum of amount');
    });
  });

  it('says not found for a missing table, one outside the schemas, and one the role cannot read', async () => {
    await withClient('qn_reader', async (client) => {
      for (const table of [
        { schema: 'marts', name: 'nope' },
        { schema: 'staging', name: 'raw_orders' },
        { schema: 'marts', name: 'fct_orders_secret' },
        // Names are bound exactly, never interpolated or case-folded.
        { schema: 'marts', name: "FCT_ORDERS' OR '1'='1" },
      ]) {
        await expect(client.describeTable(table)).rejects.toThrow(`Table ${table.schema}.${table.name} not found (or not visible to this user)`);
        // Our words naming only what it was given: the agent tool passes it on as it is.
        await expect(client.describeTable(table)).rejects.toBeInstanceOf(ObjectNameError);
      }
    });
  });
});

describe('test connection', () => {
  it('passes for a read-only role, with notes about default_transaction_read_only and TEMP', async () => {
    try {
      // TEMP through PUBLIC, as on every stock server: a note, not a failure.
      const result = await adapterAs('qn_reader').test(settings(), SECRETS, { timeoutMs: 20_000 });
      expect(result.ok).toBe(true);
      expect(result.checks.map((c) => [c.id, c.status])).toEqual([
        ['secret', 'pass'],
        ['connect', 'pass'],
        ['query', 'pass'],
        ['schemas', 'pass'],
        ['readOnly', 'pass'],
      ]);
      expect(result.checks[2].message).toMatch(/^SELECT 1 ran as qn_reader on postgres: PostgreSQL 18\.\d+, time zone UTC\.$/);
      const readOnly = result.checks[4];
      expect(readOnly.notes?.[0]).toContain('ALTER ROLE "qn_reader" SET default_transaction_read_only = on;');
      expect(readOnly.notes?.[1]).toMatch(/^qn_reader can create temporary tables .*the read-only guard refuses CREATE and SELECT INTO.*other roles' temporary-table work\.$/);
      expect(readOnly.fix).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(PASSWORD);

      // With it on, and without TEMP, no notes.
      await db.exec('RESET ROLE');
      await db.exec('REVOKE TEMP ON DATABASE postgres FROM PUBLIC');
      await db.exec('SET default_transaction_read_only = on');
      const quiet = await adapterAs('qn_reader').test(settings(), SECRETS, { timeoutMs: 20_000 });
      expect(quiet.checks[4]).toMatchObject({ status: 'pass' });
      expect(quiet.checks[4].notes).toBeUndefined();
    } finally {
      // Separately: PGlite runs one exec as one transaction, still read-only before the RESET.
      // And as postgres: the session is still qn_reader's, whose GRANT would only warn.
      await db.exec('RESET ROLE');
      await db.exec('RESET default_transaction_read_only');
      await db.exec('GRANT TEMP ON DATABASE postgres TO PUBLIC');
    }
  });

  it('fails the read-only check for a role that can write, with the SQL to fix it', async () => {
    const result = await adapterAs('qn_writer').test(settings(), SECRETS, { timeoutMs: 20_000 });
    expect(result.ok).toBe(false);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toMatch(/^qn_writer can write to 1 table \(marts\.fct_orders\); can create objects in schema marts\./);
    expect(readOnly.fix).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA "marts" FROM "qn_writer";');
    expect(readOnly.fix).toContain('REVOKE CREATE ON SCHEMA "marts" FROM "qn_writer";');
    // TEMP is a note, never a REVOKE from PUBLIC.
    expect(readOnly.fix).not.toMatch(/REVOKE TEMP/);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it('fails the read-only check for a superuser', async () => {
    const result = await adapterAs().test(settings(), SECRETS, { timeoutMs: 20_000 });
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.message).toMatch(/^postgres is a superuser; can create roles; can create databases; /);
    expect(readOnly.fix).toContain('ALTER ROLE "postgres" NOSUPERUSER NOCREATEROLE NOCREATEDB;');
    expect(readOnly.fix).toContain('REVOKE CREATE ON DATABASE "postgres" FROM "postgres";');
  });

  it('lists the schemas that are missing or not usable', async () => {
    const result = await adapterAs('qn_reader').test(settings({ schemas: ['marts', 'staging', 'nope'] }), SECRETS, { timeoutMs: 20_000 });
    const schemas = result.checks.find((c) => c.id === 'schemas')!;
    expect(schemas).toMatchObject({ status: 'fail', message: 'Missing, or qn_reader has no USAGE on: staging, nope. Names are case-sensitive.' });
    expect(schemas.fix).toBe('GRANT USAGE ON SCHEMA "staging" TO "qn_reader";\nGRANT USAGE ON SCHEMA "nope" TO "qn_reader";');
  });

  it('refuses to connect when the configured CA secret is empty, naming the secret', async () => {
    const createClient = vi.fn();
    const adapter = createPostgresAdapter({ createClient, hostGuard: ANY_HOST });
    const error = await adapter.connect(settings({ ssl: { mode: 'verify-full', caRef: 'secret:PG_CA' } }), SECRETS).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/the secret "secret:PG_CA" is empty or could not be read/);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('stops at a missing secret', async () => {
    const result = await postgresAdapter.test(settings(), {});
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ id: 'secret', status: 'fail', message: 'The secret "secret:PG_PASSWORD" is empty or could not be read.' });
    expect(result.checks.slice(1).every((c) => c.status === 'unknown')).toBe(true);
  });

  it('explains a refused connection without the password', async () => {
    const closed = await freePort();
    const result = await adapterAs().test(settings({ port: closed }), SECRETS, { timeoutMs: 5000 });
    expect(result.checks[1]).toMatchObject({ id: 'connect', status: 'fail' });
    expect(result.checks[1].message).toBe(`127.0.0.1:${closed} refused the connection. Check the host and the port, and that the server accepts TCP connections.`);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);

    const error = await adapterAs().connect(settings({ port: closed }), SECRETS).catch((e: unknown) => e);
    expect((error as Error).message).toBe(result.checks[1].message);
    expect(postgresAdapter.errorCode(error)).toBe('code ECONNREFUSED');
    expect(postgresAdapter.isInputError(error)).toBe(false);
  });
});

describe('setupGuide', () => {
  it('fills in the settings, quoted', () => {
    const guide = postgresAdapter.setupGuide({ user: 'qn_reader', database: 'app', schemas: ['analytics', 'Marts'] });
    expect(guide).toContain(`CREATE ROLE "qn_reader" LOGIN PASSWORD '...';`);
    expect(guide).toContain('GRANT CONNECT ON DATABASE "app" TO "qn_reader";');
    expect(guide).toContain('GRANT USAGE ON SCHEMA "analytics" TO "qn_reader";');
    expect(guide).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA "Marts" TO "qn_reader";');
    expect(guide).toContain('ALTER DEFAULT PRIVILEGES IN SCHEMA "Marts" GRANT SELECT ON TABLES TO "qn_reader";');
    expect(guide).toContain('ALTER ROLE "qn_reader" SET default_transaction_read_only = on;');
    expect(guide).not.toMatch(/REVOKE TEMP/);
    expect(guide).toMatch(/Revoking TEMP from PUBLIC isn't needed/);
    expect(guide).toMatch(/read replica/);
  });

  it('leaves placeholders for what it does not know', () => {
    const guide = postgresAdapter.setupGuide({});
    expect(guide).toContain('GRANT CONNECT ON DATABASE <database> TO "qn_reader";');
    expect(guide).toContain('GRANT USAGE ON SCHEMA <schema> TO "qn_reader";');
  });
});

describe('pgJsonToJson', () => {
  it.each([
    ['{"id": 12345678901234567891}', { id: '12345678901234567891' }],
    ['[-9007199254740993, 9007199254740991, 1.50, 0.1, 1e3, 2E-2]', ['-9007199254740993', 9007199254740991, 1.5, 0.1, 1000, 0.02]],
    // Digits inside strings, escaped quotes included, are left alone.
    ['{"a\\"12345678901234567891": "x\\"12345678901234567891", "n": 12345678901234567891}', { 'a"12345678901234567891': 'x"12345678901234567891', n: '12345678901234567891' }],
    ['{"k": [true, null, {"v": 0.30000000000000004}]}', { k: [true, null, { v: 0.30000000000000004 }] }],
    ['123.4500000000000000001', '123.4500000000000000001'],
  ])('%s', (text, value) => {
    expect(pgJsonToJson(text)).toEqual(value);
  });
});

describe('pgTimestamptzToJson', () => {
  it.each([
    ['2024-01-16 08:30:00.5+09', '2024-01-15T23:30:00.5Z'],
    ['2024-01-15 23:30:00+00', '2024-01-15T23:30:00Z'],
    ['2024-01-15 18:00:00.123456-05:30', '2024-01-15T23:30:00.123456Z'],
    ['1900-01-01 00:00:00+05:53:28', '1899-12-31T18:06:32Z'],
    ['infinity', 'infinity'],
    ['0044-03-15 12:00:00+00 BC', '0044-03-15 12:00:00+00 BC'],
  ])('%s → %s', (text, iso) => {
    expect(pgTimestamptzToJson(text)).toBe(iso);
  });
});
