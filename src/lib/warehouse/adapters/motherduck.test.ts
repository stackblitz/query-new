import { EventEmitter } from 'node:events';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { AMBIENT_IDENTITY, passwordsSent, startupSent } from '@/lib/net/__fixtures__/pg-password-server';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import {
  createMotherDuckAdapter,
  describeMotherDuckConnectError,
  isMotherDuckInputError,
  motherDuckAdapter,
  motherDuckClientConfig,
  MotherDuckSettingsSchema,
  type MotherDuckAdapterOptions,
  type MotherDuckSettings,
} from './motherduck';
import { PG_JSON_TYPES, pgErrorCode, QueryTimeoutError } from './postgres';

// Offline: there is no MotherDuck here, so a fake pg.Client stands in for the
// Postgres endpoint (it records the config and every statement, and answers
// from a responder). What only a real account can show (extended protocol
// support, duckdb_*() over the endpoint, SQLSTATEs, readonly with a read
// scaling token) is in motherduck.db.test.ts.

const TOKEN = 'mdtoken-never-shown-8812';
const SECRETS = { token: TOKEN };
const RUN = { maxRows: 10, timeoutMs: 5_000 };

interface Sent {
  text: string;
  values?: unknown[];
  queryMode?: string;
  query_timeout?: number;
  rowMode?: string;
}

/** Rows by field name, or by position (for same-named fields). */
type Answer = { rows?: (Record<string, unknown> | unknown[])[]; fields?: string[] } | Error | 'hang' | 'pgTimeout';
type Responder = (query: Sent) => Answer | Promise<Answer>;

class FakeClient extends EventEmitter {
  readonly sent: Sent[] = [];
  ended = false;
  readonly destroyed = vi.fn();
  readonly connection = { stream: Object.assign(new EventEmitter(), { destroy: this.destroyed }) };

  constructor(
    readonly config: pg.ClientConfig,
    private readonly respond: Responder,
    private readonly connectError?: Error,
  ) {
    super();
  }

  async connect() {
    if (this.connectError) throw this.connectError;
  }

  async end() {
    this.ended = true;
  }

  query(config: Sent) {
    const sent: Sent = { text: config.text, values: config.values, queryMode: config.queryMode, query_timeout: config.query_timeout };
    const arrays = config.rowMode === 'array';
    this.sent.push(sent);
    return Promise.resolve(this.respond(sent)).then((answer) => {
      // A server that never answers; pg's query_timeout is the client giving up on it.
      if (answer === 'hang') return new Promise(() => {});
      if (answer === 'pgTimeout') return new Promise((_, reject) => setTimeout(() => reject(new Error('Query read timeout')), sent.query_timeout));
      if (answer instanceof Error) throw answer;
      const rows = answer.rows ?? [];
      const names = answer.fields ?? Object.keys(rows[0] ?? {});
      // As pg does: arrays for rowMode 'array', else objects keyed by name (the last same-named field wins).
      const values = (row: Record<string, unknown> | unknown[]) => (Array.isArray(row) ? row : names.map((name) => row[name]));
      return {
        rows: rows.map((row) => (arrays ? values(row) : Object.fromEntries(names.map((name, i) => [name, values(row)[i]])))),
        fields: names.map((name) => ({ name })),
      };
    });
  }
}

/** A call's outcome, and whether it has one yet. */
function track(call: Promise<unknown>) {
  const tracked = { settled: false, outcome: call.catch((e: unknown) => e) };
  void tracked.outcome.finally(() => (tracked.settled = true));
  return tracked;
}

function fake(respond: Responder = () => ({ rows: [] }), options: MotherDuckAdapterOptions & { connectError?: Error } = {}) {
  const clients: FakeClient[] = [];
  const { connectError, ...adapterOptions } = options;
  const adapter = createMotherDuckAdapter({
    hostGuard: ANY_HOST,
    timeoutGraceMs: 30,
    ...adapterOptions,
    createClient: (config) => {
      const client = new FakeClient(config, respond, connectError);
      clients.push(client);
      return client as unknown as pg.Client;
    },
  });
  return { adapter, clients };
}

function settings(overrides: Record<string, unknown> = {}): MotherDuckSettings {
  return MotherDuckSettingsSchema.parse({
    database: 'analytics',
    schemas: ['main', 'marts'],
    auth: { mode: 'token', secretRef: 'secret:MD_TOKEN' },
    ...overrides,
  });
}

const sqlError = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});
const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('settings', () => {
  it('defaults the host, the schemas and the token kind', () => {
    const parsed = MotherDuckSettingsSchema.parse({ database: 'my_db', auth: { mode: 'token', secretRef: 'env:MOTHERDUCK_TOKEN' } });
    expect(parsed).toEqual({
      host: 'pg.us-east-1-aws.motherduck.com',
      database: 'my_db',
      schemas: ['main'],
      auth: { mode: 'token', tokenKind: 'read-scaling', secretRef: 'env:MOTHERDUCK_TOKEN' },
    });
    expect(motherDuckAdapter.secretRefs(parsed)).toEqual({ token: 'env:MOTHERDUCK_TOKEN' });
    expect(motherDuckAdapter.dialect).toBe('duckdb');
  });

  it("accepts only MotherDuck's Postgres endpoint hosts", () => {
    for (const host of ['pg.us-east-1-aws.motherduck.com', 'pg.eu-central-1-aws.motherduck.com', 'pg.westeurope-azure.motherduck.com']) {
      expect(() => settings({ host })).not.toThrow();
    }
    for (const host of ['pg.example.com', 'pg.us-east-1.motherduck.com', 'evil.com/pg.us-east-1-aws.motherduck.com', 'pg.us-east-1-aws.motherduck.com.evil.com', 'PG.US-EAST-1-AWS.MOTHERDUCK.COM']) {
      expect(() => settings({ host }), host).toThrow();
    }
  });

  it('takes one database name, never md: (which attaches every database)', () => {
    for (const database of ['md:', 'md:analytics', 'a b', '', 'db;drop', '"x"']) expect(() => settings({ database }), database).toThrow();
    for (const database of ['analytics', 'my_db', '_private', 'sales-2024', '123db']) expect(() => settings({ database })).not.toThrow();
    expect(() => settings({ database: '-x' })).toThrow();
  });

  it('refuses unknown fields, a literal token and an unknown token kind', () => {
    expect(() => settings({ port: 5432 })).toThrow();
    expect(() => settings({ auth: { mode: 'token', secretRef: TOKEN } })).toThrow();
    expect(() => settings({ auth: { mode: 'token', tokenKind: 'admin', secretRef: 'secret:MD_TOKEN' } })).toThrow();
    expect(() => settings({ schemas: [] })).toThrow();
  });
});

describe('connect', () => {
  it('signs in as postgres with the token, verified TLS and only the named database attached; no statement_timeout anywhere', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS, { connectTimeoutMs: 7_000 });
    await client.runQuery('SELECT 1', RUN);
    await client.listTables();
    await client.close();

    const { config } = clients[0];
    expect(config).toMatchObject({
      host: 'pg.us-east-1-aws.motherduck.com',
      port: 5432,
      database: 'analytics',
      user: 'postgres',
      password: TOKEN,
      options: '--attach_mode=single',
      application_name: 'query.new',
      connectionTimeoutMillis: 7_000,
      ssl: { rejectUnauthorized: true, servername: 'pg.us-east-1-aws.motherduck.com' },
    });
    expect(config.types).toBe(PG_JSON_TYPES);
    expect(JSON.stringify(config)).not.toMatch(/statement_timeout/);
    expect(clients[0].sent.map((s) => s.text).join('\n')).not.toMatch(/statement_timeout|^\s*(SET|BEGIN)\b/im);
    expect(clients[0].ended).toBe(true);
  });

  it("parses MotherDuck's Postgres types exactly (PG_JSON_TYPES)", () => {
    const parse = (oid: number, text: string) => (PG_JSON_TYPES.getTypeParser as (oid: number, format?: string) => (t: string) => unknown)(oid, 'text')(text);
    expect(parse(20, '42')).toBe(42); // BIGINT
    expect(parse(20, '9007199254740993')).toBe('9007199254740993');
    expect(parse(1700, '12345678901234567890.5')).toBe('12345678901234567890.5'); // HUGEINT / DECIMAL
    expect(parse(1082, '2024-01-15')).toBe('2024-01-15');
    expect(parse(1184, '2024-01-16 08:30:00.5+09')).toBe('2024-01-15T23:30:00.5Z');
  });

  it('describes a rejected token, and never echoes it', async () => {
    const { adapter } = fake(undefined, { connectError: sqlError(`password authentication failed for user "postgres" (${TOKEN})`, '28P01') });
    const error = (await adapter.connect(settings(), SECRETS).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('The MotherDuck token was rejected (expired or revoked?). Create a new token and store it as secret:MD_TOKEN.');
    expect(error.message).not.toContain(TOKEN);
  });

  it('refuses to connect without a token', async () => {
    const { adapter, clients } = fake();
    await expect(adapter.connect(settings(), {})).rejects.toThrow(/No token: the secret "secret:MD_TOKEN"/);
    expect(clients).toHaveLength(0);
  });

  // Behind the check above: the client config never lets pg fill a missing token from the app server. The stand-in speaks no TLS.
  it.each(['PGPASSWORD', '~/.pgpass'] as const)("sends an empty password, never the server's %s, when the config has no token", async (ambient) => {
    expect(await passwordsSent(pg.Client, motherDuckClientConfig(settings(), '', 1000), ambient)).toEqual(['']);
  });

  // Nor a user or database from PGUSER / PGDATABASE or the OS user: the user is fixed and the database a required setting.
  it("names its own user and the settings' database, never the server's PGUSER / PGDATABASE", async () => {
    vi.stubEnv('PGUSER', AMBIENT_IDENTITY.PGUSER);
    vi.stubEnv('PGDATABASE', AMBIENT_IDENTITY.PGDATABASE);
    expect(await startupSent(pg.Client, motherDuckClientConfig(settings(), 'tok', 1000))).toMatchObject({ user: 'postgres', database: 'analytics' });
    expect(() => settings({ database: '' })).toThrow();
    vi.unstubAllEnvs();
  });
});

describe('runQuery', () => {
  it.each([
    "SELECT * FROM read_text('/etc/passwd')",
    "SELECT * FROM read_csv('s3://bucket/x.csv')",
    "SELECT getenv('HOME')",
    "SELECT * FROM glob('*')",
    "SELECT * FROM query('DROP TABLE t')",
    "ATTACH 'md:other' AS o",
    "COPY t TO '/tmp/out.csv'",
    'INSTALL httpfs',
    'LOAD httpfs',
    'SET threads = 1',
    'CREATE TEMP TABLE t AS SELECT 1',
    'SELECT 1; SELECT 2',
    'INSERT INTO t VALUES (1)',
  ])('refuses %s without sending it', async (sql) => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect(adapter.errorCode(error)).toBe('refused');
    expect(adapter.isInputError(error)).toBe(true);
    expect(clients[0].sent).toEqual([]);
  });

  it('sends one statement over the extended protocol, capped at maxRows + 1, with the time limit as query_timeout', async () => {
    const { adapter, clients } = fake(() => ({ rows: [{ x: 1 }] }));
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const result = await client.runQuery('SELECT 1 AS x', { maxRows: 10, timeoutMs: 5_000 });
    expect(result).toMatchObject({ columns: ['x'], rows: [{ x: 1 }], truncated: false });
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
    const [sent] = clients[0].sent;
    expect(sent.text).toBe('SELECT 1 AS x\nLIMIT 11');
    expect(sent.queryMode).toBe('extended');
    expect(sent.query_timeout).toBe(5_000);
  });

  it("uses the simple protocol when configured", async () => {
    const { adapter, clients } = fake(() => ({ rows: [] }), { protocol: 'simple' });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1', RUN);
    expect(clients[0].sent[0].queryMode).toBeUndefined();
  });

  it('returns at most maxRows and says when there were more', async () => {
    let n = 11;
    const { adapter, clients } = fake(() => ({ rows: rowsOf(n) }));
    const client = await adapter.connect(settings(), SECRETS);
    const capped = await client.runQuery('SELECT x FROM t ORDER BY x', RUN);
    expect(capped.rows).toHaveLength(10);
    expect(capped.truncated).toBe(true);
    n = 10;
    expect((await client.runQuery('SELECT x FROM t', RUN)).truncated).toBe(false);
    // Its own smaller cap stands; a statement that takes no LIMIT is capped as a subquery.
    await client.runQuery('SELECT x FROM t LIMIT 5', RUN);
    expect(clients[0].sent[2].text).toBe('SELECT x FROM t LIMIT 5');
    n = 50;
    const shown = await client.runQuery('SHOW TABLES', RUN);
    expect(clients[0].sent[3].text).toBe('SELECT * FROM (\nSHOW TABLES\n) AS qn_row_limit\nLIMIT 11');
    expect(shown).toMatchObject({ truncated: true });
    expect(shown.rows).toHaveLength(10);
  });

  it('keeps both values of same-named columns: SELECT a.id, b.id gives id and id_2', async () => {
    const { adapter } = fake(() => ({ fields: ['id', 'id'], rows: [[1, 10], [2, 20]] }));
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT a.id, b.id FROM a JOIN b ON b.a_id = a.id', RUN);
    expect(result.columns).toEqual(['id', 'id_2']);
    expect(result.rows).toEqual([
      { id: 1, id_2: 10 },
      { id: 2, id_2: 20 },
    ]);
  });

  it('binds positional params and refuses named ones before sending anything', async () => {
    const { adapter, clients } = fake(() => ({ rows: [] }));
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT * FROM t WHERE id = $1 AND name = $2', { ...RUN, params: [7, 'a'] });
    expect(clients[0].sent[0].values).toEqual([7, 'a']);
    await expect(client.runQuery('SELECT $id', { ...RUN, params: { id: 1 } })).rejects.toThrow(/positional parameters/);
    expect(clients[0].sent).toHaveLength(1);
  });

  it('returns JSON-safe rows', async () => {
    const { adapter } = fake(() => ({
      rows: [{ big: BigInt('9007199254740993'), small: BigInt('5'), at: new Date('2024-01-15T00:00:00Z'), bytes: Buffer.from('hi'), list: [1, BigInt('2')], nan: Number.NaN }],
    }));
    const client = await adapter.connect(settings(), SECRETS);
    const { rows } = await client.runQuery('SELECT 1', RUN);
    expect(rows).toEqual([{ big: '9007199254740993', small: 5, at: '2024-01-15T00:00:00.000Z', bytes: 'aGk=', list: [1, 2], nan: null }]);
    expect(JSON.parse(JSON.stringify(rows))).toEqual(rows);
  });

  it('runs concurrent calls one after another; a queued call keeps its own time limit and signal', async () => {
    const events: string[] = [];
    let release!: () => void;
    const { adapter, clients } = fake(async (q) => {
      events.push(`start ${q.text.split('\n')[0]}`);
      if (q.text.startsWith('SELECT 1')) await new Promise<void>((resolve) => (release = resolve));
      events.push(`end ${q.text.split('\n')[0]}`);
      return { rows: [] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const first = client.runQuery('SELECT 1', RUN);
    const timedOut = track(client.runQuery('SELECT 2', { maxRows: 10, timeoutMs: 50 }));
    const controller = new AbortController();
    const aborted = track(client.runQuery('SELECT 3', { ...RUN, signal: controller.signal }));
    const later = client.runQuery('SELECT 4', RUN);
    // Both reject on time, behind a call that is still running: at the abort, and at the limit plus the 30ms grace period.
    await vi.advanceTimersByTimeAsync(20);
    expect(aborted.settled).toBe(false);
    controller.abort();
    expect(await aborted.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    await vi.advanceTimersByTimeAsync(59);
    expect(timedOut.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut.settled).toBe(true);
    expect(await timedOut.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
    expect(events).toEqual(['start SELECT 1']);
    await vi.advanceTimersByTimeAsync(20);
    release();
    await Promise.all([first, later]);
    // Neither stopped call was sent, the connection was kept, and the later call got what was left of its limit at 100ms.
    expect(events).toEqual(['start SELECT 1', 'end SELECT 1', 'start SELECT 4', 'end SELECT 4']);
    expect(clients[0].destroyed).not.toHaveBeenCalled();
    expect(clients[0].sent.map((s) => s.query_timeout)).toEqual([5_000, 4_900]);
  });

  it("drops the connection when pg's query_timeout fires, and reports a timeout", async () => {
    const { adapter, clients } = fake(() => 'pgTimeout', { timeoutGraceMs: 5_000 });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 40 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'timeout', message: 'Query timed out after 40ms' });
    expect(((error as Error).cause as Error).message).toBe('Query read timeout');
    expect(adapter.errorCode(error)).toBe('timeout');
    expect(adapter.isInputError(error)).toBe(false);
    expect(clients[0].destroyed).toHaveBeenCalled();
    expect(clients[0].ended).toBe(true);
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow(/connection is closed/);
  });

  it('drops the connection from the guard timer when nothing answers at all', async () => {
    const { adapter, clients } = fake(() => 'hang', { timeoutGraceMs: 30 });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const run = track(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 40 }));
    // The limit plus the grace period.
    await vi.advanceTimersByTimeAsync(69);
    expect(run.settled).toBe(false);
    expect(clients[0].destroyed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await run.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
    expect(clients[0].destroyed).toHaveBeenCalled();
  });

  it('drops the connection when the signal aborts, and sends nothing for one already aborted', async () => {
    const { adapter, clients } = fake(() => 'hang');
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    expect(clients[0].destroyed).toHaveBeenCalled();

    const other = await fake().adapter.connect(settings(), SECRETS);
    const aborted = new AbortController();
    aborted.abort();
    await expect(other.runQuery('SELECT 1', { ...RUN, signal: aborted.signal })).rejects.toMatchObject({ reason: 'aborted' });
  });

  it('refuses a zero timeout', async () => {
    const { adapter } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 0 })).rejects.toThrow(/Invalid timeout/);
  });

  it('wraps engine errors with the original as cause, the token redacted', async () => {
    const { adapter } = fake(() => sqlError(`Catalog Error: Table with name nope does not exist! ${TOKEN}`));
    const client = await adapter.connect(settings(), SECRETS);
    const error = (await client.runQuery('SELECT * FROM nope', RUN).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('Query execution failed: Catalog Error: Table with name nope does not exist! [redacted]');
    expect((error.cause as Error).message).toContain('Catalog Error');
    expect(adapter.isInputError(error)).toBe(true);
    expect(adapter.errorCode(error)).toBe('no code');
  });

  it("records a failed query under MotherDuck's own code in query history: the client's", async () => {
    const { adapter } = fake(() => sqlError('Permission Error: Cannot write in read-only mode', 'XX000'));
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', RUN).catch((e: unknown) => e);
    expect(client.errorCode(error)).toBe('SQLSTATE XX000');
    expect(client.errorCode(error)).toBe(adapter.errorCode(error));
  });
});

// One cell can be a gigabyte (DuckDB's repeat() makes one): the rows are capped by size too.
describe('the byte budget (maxBytes)', () => {
  /** A responder that sends each row as the server would, one chunk a row, until the socket is dropped; `sent` counts them. */
  function onTheWire(rows: Record<string, unknown>[]) {
    const wire = { sent: 0, clients: [] as FakeClient[] };
    const respond: Responder = () => {
      const stream = wire.clients[0].connection.stream;
      for (const row of rows) {
        if (wire.clients[0].destroyed.mock.calls.length > 0) break;
        stream.emit('data', Buffer.from(JSON.stringify(row)));
        wire.sent++;
      }
      return { rows };
    };
    return { wire, respond };
  }

  it('drops the connection at a cell past the budget, and fails with ResultTooLargeError', async () => {
    const { wire, respond } = onTheWire([{ big: 'x'.repeat(5_000) }]);
    const { adapter, clients } = fake(respond);
    wire.clients = clients;
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery("SELECT repeat('x', 5000) AS big", { ...RUN, maxBytes: 1_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResultTooLargeError);
    expect(adapter.errorCode(error)).toBe('result-too-large');
    expect(adapter.isInputError(error)).toBe(true);
    expect(clients[0].destroyed).toHaveBeenCalledTimes(1);
  });

  it('stops reading many small rows once they pass the budget', async () => {
    const { wire, respond } = onTheWire(rowsOf(1_000));
    const { adapter, clients } = fake(respond);
    wire.clients = clients;
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT x FROM t', { maxRows: 10_000, timeoutMs: 5_000, maxBytes: 1_000 })).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(wire.sent).toBeLessThan(200);
  });

  it('returns a result under the budget unchanged', async () => {
    const { wire, respond } = onTheWire(rowsOf(3));
    const { adapter, clients } = fake(respond);
    wire.clients = clients;
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT x FROM t', { ...RUN, maxBytes: 1_000 });
    expect(result).toMatchObject({ columns: ['x'], rows: rowsOf(3), truncated: false });
    expect(clients[0].destroyed).not.toHaveBeenCalled();
  });
});

describe('errorCode and isInputError', () => {
  it.each([
    [sqlError('syntax error', '42601'), true, 'SQLSTATE 42601'],
    [sqlError('relation does not exist', '42P01'), true, 'SQLSTATE 42P01'],
    [sqlError('division by zero', '22012'), true, 'SQLSTATE 22012'],
    [sqlError('connection failure', '08006'), false, 'SQLSTATE 08006'],
    [sqlError('auth', '28P01'), false, 'SQLSTATE 28P01'],
    // DuckDB's classes when the endpoint sends no SQLSTATE, or the catch-all XX000.
    [sqlError('Parser Error: syntax error at or near "SELEC"'), true, 'no code'],
    [sqlError('Binder Error: Referenced column "x" not found'), true, 'no code'],
    [sqlError('Catalog Error: Table with name t does not exist!'), true, 'no code'],
    [sqlError("Conversion Error: Could not convert string 'a' to INT32"), true, 'no code'],
    [sqlError('Invalid Input Error: bad'), true, 'no code'],
    [sqlError('Out of Range Error: Overflow'), true, 'no code'],
    [sqlError('Permission Error: Cannot write in read-only mode', 'XX000'), true, 'SQLSTATE XX000'],
    [sqlError('IO Error: could not reach storage'), false, 'no code'],
    [sqlError('Connection Error: lost'), false, 'no code'],
    [sqlError('INTERRUPT Error: Interrupted!'), false, 'no code'],
    [sqlError('Catalog Error: but over a dead socket', 'ECONNRESET'), false, 'code ECONNRESET'],
    [new QueryTimeoutError('timeout', 1000), false, 'timeout'],
  ])('%s → input %s, %s', (error, input, code) => {
    expect(isMotherDuckInputError(error)).toBe(input);
    expect(isMotherDuckInputError(new Error('Query execution failed', { cause: error }))).toBe(input);
    expect(pgErrorCode(error)).toBe(code);
  });

  it('describes sign-in failures with MotherDuck causes', () => {
    const describe = (error: unknown) => describeMotherDuckConnectError(error, settings(), 10_000, [TOKEN]);
    expect(describe(sqlError('password authentication failed for user "postgres"'))).toMatch(/token was rejected/);
    expect(describe(sqlError('getaddrinfo ENOTFOUND', 'ENOTFOUND'))).toMatch(/Couldn't resolve host .* md_user_info\(\)/);
    expect(describe(sqlError('database does not exist', '3D000'))).toMatch(/Database "analytics" doesn't exist .* shared/);
    expect(describe(new Error('timeout expired'))).toMatch(/No answer from pg.us-east-1-aws.motherduck.com:5432/);
    expect(describe(new Error(`odd ${TOKEN}`))).toBe('Could not sign in: odd [redacted]');
  });
});

describe('introspection', () => {
  const tableRows = [
    { schema: 'main', name: 'orders', kind: 'TABLE', row_estimate: 2000, description: 'One row per order' },
    { schema: 'marts', name: 'v_revenue', kind: 'VIEW', row_estimate: null, description: null },
  ];

  it('lists tables and views with duckdb_tables() and duckdb_views(), names bound, inside the scope', async () => {
    const { adapter, clients } = fake((q) => ({ rows: q.text.includes('duckdb_tables()') ? tableRows : [] }));
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listTables()).toEqual([
      { schema: 'main', name: 'orders', kind: 'TABLE', rowEstimate: 2000, description: 'One row per order' },
      { schema: 'marts', name: 'v_revenue', kind: 'VIEW', rowEstimate: null, description: null },
    ]);
    const [sent] = clients[0].sent;
    expect(sent.text).toMatch(/FROM duckdb_tables\(\)[\s\S]*schema_name IN \(\$1, \$2\)[\s\S]*FROM duckdb_views\(\)[\s\S]*NOT internal/);
    expect(sent.values).toEqual(['main', 'marts']);
    expect(sent.queryMode).toBe('extended');

    await client.listTables({ schemas: ['marts', 'secret'] });
    expect(clients[0].sent[1].values).toEqual(['marts']);
    expect(await client.listTables({ schemas: ['secret'] })).toEqual([]);
    expect(clients[0].sent).toHaveLength(2);
    expect(await client.listTables({ pattern: '%order%' })).toEqual([expect.objectContaining({ name: 'orders' })]);
  });

  it('falls back to information_schema when duckdb_*() fail over the endpoint, and stays there', async () => {
    const { adapter, clients } = fake((q) => {
      if (q.text.includes('duckdb_')) return sqlError('Catalog Error: Table Function with name duckdb_tables does not exist!');
      return { rows: [{ schema: 'main', name: 'orders', kind: 'BASE TABLE' }, { schema: 'main', name: 'v', kind: 'VIEW' }] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listTables()).toEqual([
      { schema: 'main', name: 'orders', kind: 'TABLE', rowEstimate: null, description: null },
      { schema: 'main', name: 'v', kind: 'VIEW', rowEstimate: null, description: null },
    ]);
    expect(clients[0].sent[1].text).toMatch(/FROM information_schema\.tables[\s\S]*table_catalog = current_database\(\)/);
    await client.listTables();
    expect(clients[0].sent.map((s) => /duckdb_/.test(s.text))).toEqual([true, false, false]);
  });

  it("doesn't fall back, or stay on information_schema, after a transient engine error", async () => {
    let failing = true;
    const { adapter, clients } = fake((q) => {
      if (q.text.includes('duckdb_') && failing) return sqlError('Out of Memory Error: could not allocate block', 'XX000');
      return { rows: q.text.includes('duckdb_tables()') ? tableRows : [] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.listTables()).rejects.toThrow(/Out of Memory Error/);
    expect(clients[0].sent).toHaveLength(1);
    failing = false;
    expect(await client.listTables()).toHaveLength(2);
    expect(clients[0].sent.map((s) => /duckdb_/.test(s.text))).toEqual([true, true]);
  });

  it.each(['42P01', '42883', '42704', '42000'])('falls back on a Catalog Error sent as SQLSTATE %s', async (code) => {
    const { adapter, clients } = fake((q) => {
      if (q.text.includes('duckdb_')) return sqlError('Catalog Error: Table Function with name duckdb_tables does not exist!', code);
      return { rows: [{ schema: 'main', name: 'orders', kind: 'BASE TABLE' }] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listTables()).toEqual([expect.objectContaining({ name: 'orders', kind: 'TABLE' })]);
    expect(clients[0].sent.map((s) => /duckdb_/.test(s.text))).toEqual([true, false]);
  });

  it.each([
    ['Out of Memory Error: could not allocate block', '42P01'],
    ['permission denied for function duckdb_tables', '42501'],
    ['Catalog Error: but over a dead socket', 'ECONNRESET'],
    ['Catalog Error: Table Function with name duckdb_tables does not exist!', '53200'],
  ])("doesn't fall back on %j with code %s", async (message, code) => {
    const { adapter, clients } = fake(() => sqlError(message, code));
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.listTables()).rejects.toThrow();
    expect(clients[0].sent).toHaveLength(1);
  });

  it("doesn't fall back when the connection itself failed", async () => {
    const { adapter, clients } = fake(() => sqlError('read ECONNRESET', 'ECONNRESET'));
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.listTables()).rejects.toThrow(/ECONNRESET/);
    expect(clients[0].sent).toHaveLength(1);
  });

  it('inlines names as literals over the simple protocol', async () => {
    const { adapter, clients } = fake(() => ({ rows: [] }), { protocol: 'simple' });
    const client = await adapter.connect(settings({ schemas: ["it's"] }), SECRETS);
    await client.listTables();
    expect(clients[0].sent[0].text).toContain("schema_name IN ('it''s')");
    expect(clients[0].sent[0].values).toBeUndefined();
  });

  it('lists every schema of the database, configured or not, with its tables and views, internal ones but main left out', async () => {
    // count() is a BIGINT: pg sends it as text.
    const { adapter, clients } = fake(() => ({ rows: [{ schema: 'main', table_count: '3' }, { schema: 'marts', table_count: '1' }, { schema: 'raw', table_count: '0' }] }));
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listSchemas()).toEqual({ schemas: [
      { name: 'main', tableCount: 3 },
      { name: 'marts', tableCount: 1 },
      { name: 'raw', tableCount: 0 },
    ], complete: true });
    const [sent] = clients[0].sent;
    expect(sent.text).toMatch(/FROM duckdb_tables\(\) WHERE database_name = current_database\(\)[\s\S]*FROM duckdb_views\(\) WHERE database_name = current_database\(\) AND NOT internal/);
    // DuckDB 2.0.1 reports `main` as internal = true: a bare NOT s.internal would drop it.
    expect(sent.text).toMatch(/FROM duckdb_schemas\(\) s[\s\S]*WHERE s\.database_name = current_database\(\) AND \(NOT s\.internal OR s\.schema_name = 'main'\)/);
    // Not limited to the configured schemas: nothing is bound.
    expect(sent.values).toEqual([]);
  });

  it('lists schemas from information_schema when duckdb_*() fail over the endpoint', async () => {
    const { adapter, clients } = fake((q) => {
      if (q.text.includes('duckdb_')) return sqlError('Catalog Error: Table Function with name duckdb_schemas does not exist!');
      return { rows: [{ schema: 'main', table_count: '2' }] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listSchemas()).toEqual({ schemas: [{ name: 'main', tableCount: 2 }], complete: true });
    expect(clients[0].sent[1].text).toMatch(/FROM information_schema\.schemata s[\s\S]*WHERE s\.catalog_name = current_database\(\) AND s\.schema_name NOT IN \('information_schema', 'pg_catalog'\)/);
  });

  it('describes a table with duckdb_columns()', async () => {
    const { adapter, clients } = fake((q) => {
      if (q.text.includes('duckdb_columns()')) {
        return {
          rows: [
            { name: 'id', type: 'BIGINT', nullable: false, default_value: null, comment: 'Order id' },
            { name: 'region', type: 'VARCHAR', nullable: true, default_value: "'NA'", comment: null },
          ],
        };
      }
      return { rows: [{ kind: 'TABLE', description: 'One row per order' }] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.describeTable({ schema: 'main', name: 'orders' })).toEqual({
      table: { schema: 'main', name: 'orders' },
      kind: 'TABLE',
      description: 'One row per order',
      columns: [
        { name: 'id', type: 'BIGINT', nullable: false, defaultValue: null, comment: 'Order id' },
        { name: 'region', type: 'VARCHAR', nullable: true, defaultValue: "'NA'", comment: null },
      ],
    });
    expect(clients[0].sent[1].text).toMatch(/schema_name = \$1 AND table_name = \$2\s+ORDER BY column_index/);
    expect(clients[0].sent[1].values).toEqual(['main', 'orders']);
  });

  it('falls back to information_schema.columns, and says "not found" outside the scope or for no columns', async () => {
    const { adapter, clients } = fake((q) => {
      if (q.text.includes('duckdb_')) return sqlError('Catalog Error: no duckdb_columns');
      if (q.text.includes('information_schema.columns')) {
        return q.values?.[1] === 'orders' ? { rows: [{ name: 'id', type: 'BIGINT', nullable: 'YES', default_value: null }] } : { rows: [] };
      }
      return { rows: [{ kind: 'VIEW' }] };
    });
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.describeTable({ schema: 'main', name: 'orders' })).toEqual({
      table: { schema: 'main', name: 'orders' },
      kind: 'VIEW',
      description: null,
      columns: [{ name: 'id', type: 'BIGINT', nullable: true, defaultValue: null, comment: null }],
    });
    await expect(client.describeTable({ schema: 'main', name: 'nope' })).rejects.toThrow('Table main.nope not found (or not visible to this user)');
    // Our words naming only what it was given: the agent tool passes it on as it is.
    await expect(client.describeTable({ schema: 'main', name: 'nope' })).rejects.toBeInstanceOf(ObjectNameError);
    const sent = clients[0].sent.length;
    await expect(client.describeTable({ schema: 'secret', name: 'orders' })).rejects.toThrow(/not found/);
    await expect(client.describeTable({ schema: 'secret', name: 'orders' })).rejects.toBeInstanceOf(ObjectNameError);
    expect(clients[0].sent).toHaveLength(sent);
  });

  it('says "not found" for a catalog other than the configured database', async () => {
    const { adapter, clients } = fake(() => ({ rows: [{ name: 'id', type: 'BIGINT', nullable: true, default_value: null, comment: null, kind: 'TABLE' }] }));
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.describeTable({ catalog: 'does_not_exist', schema: 'main', name: 'orders' })).rejects.toThrow(
      'Table does_not_exist.main.orders not found (or not visible to this user)',
    );
    expect(clients[0].sent).toHaveLength(0);
    expect((await client.describeTable({ catalog: 'analytics', schema: 'main', name: 'orders' })).columns).toHaveLength(1);
  });

  it("drops the connection when the caller's signal aborts listTables", async () => {
    const { adapter, clients } = fake(() => 'hang');
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.listTables({}, { timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    expect(clients[0].destroyed).toHaveBeenCalled();
  });

  it("describeTable takes the caller's time limit in place of the 30s one", async () => {
    const { adapter, clients } = fake(() => 'pgTimeout', { timeoutGraceMs: 5_000 });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const described = track(client.describeTable({ schema: 'main', name: 'orders' }, { timeoutMs: 40 }));
    await vi.advanceTimersByTimeAsync(39);
    expect(described.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await described.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 40ms' });
    expect(clients[0].sent.map((s) => s.query_timeout)).toEqual([40]);
    expect(clients[0].destroyed).toHaveBeenCalled();
  });
});

describe('test connection', () => {
  function respond(readonly: Answer | boolean, schemas = ['main', 'marts']): Responder {
    return (q) => {
      if (q.text.includes('version()')) return { rows: [{ db: 'analytics', version: 'v1.3.2' }] };
      if (q.text.includes('duckdb_schemas()')) return { rows: schemas.map((schema) => ({ schema })) };
      if (q.text.includes('duckdb_databases()')) return typeof readonly === 'boolean' ? { rows: [{ readonly }] } : readonly;
      return { rows: [] };
    };
  }

  it('passes with a read-only connection, and closes it', async () => {
    const { adapter, clients } = fake(respond(true));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ['secret', 'pass'],
      ['connect', 'pass'],
      ['query', 'pass'],
      ['schemas', 'pass'],
      ['readOnly', 'pass'],
    ]);
    const readOnly = result.checks[4];
    expect(readOnly.message).toMatch(/read-only, e.g. with a read scaling token/);
    expect(readOnly.notes?.join(' ')).toMatch(/lag .* minutes/);
    expect(result.checks[2].message).toBe('Ran a query on analytics: DuckDB v1.3.2.');
    expect(clients[0].ended).toBe(true);
    expect(clients[0].sent.map((s) => s.text).join('\n')).not.toMatch(/INSERT|CREATE|UPDATE|DELETE/);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('fails a connection that can write, with how to get a read scaling token', async () => {
    const { adapter } = fake(respond(false));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.ok).toBe(false);
    const readOnly = result.checks[4];
    expect(readOnly).toMatchObject({ status: 'fail', message: 'This connection can write to analytics: use a read scaling token.' });
    expect(readOnly.fix).toMatch(/Settings → Access tokens → Create token, with token type "Read Scaling"/);
    expect(readOnly.notes?.join(' ')).toMatch(/Read\/Write token/);
  });

  it("says unknown when duckdb_databases() isn't available over the endpoint", async () => {
    const { adapter } = fake(respond(sqlError('Catalog Error: Table Function with name duckdb_databases does not exist!')));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.ok).toBe(true);
    expect(result.checks[4]).toMatchObject({ status: 'unknown', message: expect.stringMatching(/not available over the Postgres endpoint/) });
  });

  it('fails the read-only check when the connection breaks during the probe, rather than calling it unknown', async () => {
    const { adapter } = fake(respond(sqlError('Connection terminated unexpectedly', '08006')));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.ok).toBe(false);
    expect(result.checks[4]).toMatchObject({ status: 'fail', message: 'Connection terminated unexpectedly' });
  });

  it('says unknown, not fail, for a declared read-write token, with a note that the guard is the only write barrier', async () => {
    const { adapter } = fake(respond(false));
    const readWrite = settings({ auth: { mode: 'token', tokenKind: 'read-write', secretRef: 'secret:MD_TOKEN' } });
    const result = await adapter.test(readWrite, SECRETS);
    expect(result.ok).toBe(true);
    expect(result.checks[4]).toMatchObject({ status: 'unknown', message: 'This connection can write to analytics, as auth.tokenKind "read-write" says.' });
    expect(result.checks[4].notes?.join(' ')).toMatch(/read-only guard is the only write barrier/);
  });

  it('logs a warning, without the token, when connecting with a read-write token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { adapter } = fake();
    await adapter.connect(settings(), SECRETS);
    expect(warn).not.toHaveBeenCalled();
    await adapter.connect(settings({ auth: { mode: 'token', tokenKind: 'read-write', secretRef: 'secret:MD_TOKEN' } }), SECRETS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/analytics: connected with a read-write token; the read-only guard is the only write barrier/);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it('notes a token kind that disagrees with the connection', async () => {
    const { adapter } = fake(respond(true));
    const result = await adapter.test(settings({ auth: { mode: 'token', tokenKind: 'read-write', secretRef: 'secret:MD_TOKEN' } }), SECRETS);
    expect(result.checks[4].notes?.join(' ')).toMatch(/auth.tokenKind says "read-write"/);
  });

  it('fails missing schemas, and falls back to information_schema.schemata', async () => {
    const { adapter } = fake(respond(true, ['main']));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks[3]).toMatchObject({ status: 'fail', message: expect.stringContaining('Not found in analytics: marts') });

    const fallback = fake((q) => {
      if (q.text.includes('duckdb_schemas()')) return sqlError('Catalog Error: nope');
      if (q.text.includes('information_schema.schemata')) return { rows: [{ schema: 'main' }, { schema: 'marts' }] };
      return respond(true)(q);
    });
    expect((await fallback.adapter.test(settings(), SECRETS)).checks[3].status).toBe('pass');
  });

  it('fails on a missing secret without connecting', async () => {
    const { adapter, clients } = fake();
    const result = await adapter.test(settings(), {});
    expect(result.checks[0]).toMatchObject({ status: 'fail', message: 'The secret "secret:MD_TOKEN" is empty or could not be read.' });
    expect(result.checks[1].message).toBe('Not checked: an earlier step failed.');
    expect(clients).toHaveLength(0);
  });

  it('fails sign-in with a rejected token', async () => {
    const { adapter } = fake(undefined, { connectError: sqlError('password authentication failed', '28P01') });
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks[1]).toMatchObject({ status: 'fail', message: expect.stringMatching(/token was rejected \(expired or revoked\?\)/) });
  });

  it('fails the query step with the redacted error', async () => {
    const { adapter } = fake(() => sqlError(`IO Error: something ${TOKEN}`));
    const result = await adapter.test(settings(), SECRETS);
    expect(result.checks[2]).toMatchObject({ status: 'fail', message: 'A test query failed: IO Error: something [redacted]' });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('stops at its deadline and closes the connection', async () => {
    const { adapter, clients } = fake(() => 'hang', { timeoutGraceMs: 5_000 });
    vi.useFakeTimers();
    const testing = track(adapter.test(settings(), SECRETS, { timeoutMs: 60 }));
    await vi.advanceTimersByTimeAsync(59);
    expect(testing.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = (await testing.outcome) as Awaited<ReturnType<typeof adapter.test>>;
    expect(result.checks[2]).toMatchObject({ status: 'fail', message: 'Timed out: the test stops after 60ms.' });
    expect(clients[0].ended).toBe(true);
  });
});

describe('setupGuide', () => {
  it('walks through a service account, a Read Scaling token, the region and the database', () => {
    const guide = motherDuckAdapter.setupGuide(settings({ database: 'sales-2024' }));
    expect(guide).toMatch(/Read Scaling/);
    expect(guide).toContain('SELECT * FROM md_user_info();');
    expect(guide).toContain('CREATE SHARE "sales-2024_share" FROM "sales-2024";');
    expect(guide).toContain('`secret:MD_TOKEN`');
    expect(guide).toMatch(/lag .* minutes/);
    expect(guide).toMatch(/A Read\/Write token works too .* read-only guard is the only write barrier: Test connection reports the read-only check as unknown/);
  });

  it('uses placeholders without settings', () => {
    const guide = motherDuckAdapter.setupGuide({});
    expect(guide).toContain('CREATE SHARE <share> FROM <database>;');
    expect(guide).toContain('pg.<region>-aws.motherduck.com');
  });
});
