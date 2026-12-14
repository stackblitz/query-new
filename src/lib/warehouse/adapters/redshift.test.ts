import { EventEmitter } from 'node:events';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANY_HOST } from '@/lib/net/__fixtures__/host-guard';
import { AMBIENT_IDENTITY, passwordsSent, startupSent } from '@/lib/net/__fixtures__/pg-password-server';
import { QUERY_DEADLINES_MS, queryDeadline } from '../deadlines';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { SqlRefusedError } from '../read-only';
import { DEFAULT_RESULT_MAX_BYTES } from '../result-size';
import { pgClientConfig, QueryTimeoutError } from './postgres';
import {
  columnType,
  createRedshiftAdapter,
  describeRedshiftConnectError,
  redshiftAdapter,
  RedshiftSettingsSchema,
  type RedshiftSettings,
} from './redshift';

// Offline: there is no Redshift emulator, so a fake pg.Client stands in for
// the server. It records every statement, answers the system-view queries
// from the recorded rows below (shaped as the AWS docs describe them), runs
// rows through the client's own type parsers as pg does, and can fail with a
// SQLSTATE or never answer. redshift.db.test.ts checks the same paths against
// a real cluster.

const PASSWORD = 'Pw-never-shown-0451';
const SECRETS = { password: PASSWORD };
const HOST = 'acme.abc123xyz.us-east-1.redshift.amazonaws.com';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A call's outcome, and whether it has one yet. */
function track(call: Promise<unknown>) {
  const tracked = { settled: false, outcome: call.catch((e: unknown) => e) };
  void tracked.outcome.finally(() => (tracked.settled = true));
  return tracked;
}

function settings(overrides: Record<string, unknown> = {}): RedshiftSettings {
  return RedshiftSettingsSchema.parse({
    host: HOST,
    user: 'qn_reader',
    schemas: ['analytics', 'spectrum'],
    auth: { mode: 'password', secretRef: 'secret:RS_PASSWORD' },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// The fake server

interface Sent {
  text: string;
  values?: unknown[];
  queryMode?: string;
}

interface FakeResult {
  /** By field name, or by position (for same-named fields). */
  rows: (Record<string, unknown> | unknown[])[];
  fields?: { name: string; dataTypeID: number }[];
}

/** Answers the user's query (anything not ours); undefined → the catalog fixtures. */
type UserQuery = (sent: Sent, client: FakeClient) => Promise<FakeResult> | FakeResult | undefined;

const pgError = (code: string, message = 'driver message') => Object.assign(new Error(message), { code });
const hang = () => new Promise<never>(() => {});

/** What the catalog shows, by default a reader of analytics and the spectrum external schema. */
interface Catalog {
  /** svv_all_schemas of the current database. */
  schemas: string[];
  tables: { schema_name: string; table_name: string; table_type: string; remarks: string | null }[];
  usable: string[];
  selectable: string[];
  estimates: { schema: string; name: string; tbl_rows: number }[] | Error;
  columns: Record<string, Record<string, unknown>[]>;
  user: Record<string, unknown>;
  writable: { schema: string; name: string }[];
  createSchemas: string[];
  alterSchemas: string[];
  dropSchemas: string[];
  /** SELECT granted column by column (svv_column_privileges), as schema.table.column. */
  columnGrants: string[];
  version: string;
}

const col = (column_name: string, data_type: string, extra: Record<string, unknown> = {}) => ({
  column_name,
  data_type,
  character_maximum_length: null,
  numeric_precision: null,
  numeric_scale: null,
  is_nullable: 'YES',
  column_default: null,
  remarks: null,
  ...extra,
});

function catalog(overrides: Partial<Catalog> = {}): Catalog {
  return {
    schemas: ['analytics', 'spectrum'],
    tables: [
      { schema_name: 'analytics', table_name: 'dim_customers', table_type: 'TABLE', remarks: '' },
      { schema_name: 'analytics', table_name: 'fct_orders', table_type: 'TABLE', remarks: 'One row per order' },
      { schema_name: 'analytics', table_name: 'secret_payroll', table_type: 'TABLE', remarks: 'SECRET hidden table' },
      { schema_name: 'analytics', table_name: 'shared_events', table_type: 'SHARED TABLE', remarks: null },
      { schema_name: 'analytics', table_name: 'v_daily_revenue', table_type: 'VIEW', remarks: 'Revenue by day' },
      { schema_name: 'spectrum', table_name: 'clickstream', table_type: 'EXTERNAL TABLE', remarks: 'S3 clickstream' },
    ],
    usable: ['analytics', 'spectrum'],
    selectable: ['analytics.dim_customers', 'analytics.fct_orders', 'analytics.v_daily_revenue'],
    estimates: [
      { schema: 'analytics', name: 'fct_orders', tbl_rows: 2000 },
      { schema: 'analytics', name: 'dim_customers', tbl_rows: 200 },
    ],
    columns: {
      'analytics.fct_orders': [
        col('order_id', 'bigint', { is_nullable: 'NO', numeric_precision: 64, numeric_scale: 0 }),
        col('status', 'character varying', { character_maximum_length: 256, column_default: "'new'::character varying" }),
        col('amount', 'numeric', { numeric_precision: 12, numeric_scale: 2, remarks: 'Order amount in USD' }),
        col('ordered_at', 'timestamp without time zone'),
        col('payload', 'super'),
      ],
      'spectrum.clickstream': [col('url', 'character varying', { character_maximum_length: 65535 })],
    },
    user: { superuser: false, create_db: false, db_create: false, db_temp: false },
    writable: [],
    createSchemas: [],
    alterSchemas: [],
    dropSchemas: [],
    columnGrants: [],
    version: 'PostgreSQL 8.0.2 on i686-pc-linux-gnu, compiled by GCC gcc (GCC) 3.4.2 20041017 (Red Hat 3.4.2-6.fc3), Redshift 1.0.77467',
    ...overrides,
  };
}

const inValues = (values: unknown[] | undefined) => new Set((values ?? []).map(String));

function catalogAnswer(sent: Sent, cat: Catalog): FakeResult | Error {
  const { text, values } = sent;
  const wanted = inValues(values);
  const dotted = (schema: string, name: string) => `${schema}.${name}`;
  if (text.includes('FROM svv_column_privileges')) {
    const grants = cat.columnGrants.map((g) => g.split('.')).map(([schema, name, column_name]) => ({ schema, name, column_name }));
    if (text.includes('g.name = $2')) return { rows: grants.filter((g) => g.schema === values?.[0] && g.name === values?.[1]) };
    return { rows: grants.filter((g) => wanted.has(g.schema)) };
  }
  if (text.includes('FROM svv_all_schemas')) return { rows: cat.schemas.map((schema_name) => ({ schema_name })) };
  if (text.includes('FROM svv_all_tables') && text.includes('table_name = $2')) {
    return { rows: cat.tables.filter((t) => t.schema_name === values?.[0] && t.table_name === values?.[1]) };
  }
  if (text.includes('FROM svv_all_tables')) return { rows: cat.tables.filter((t) => wanted.has(t.schema_name)) };
  if (text.includes('FROM svv_all_columns')) return { rows: cat.columns[dotted(String(values?.[0]), String(values?.[1]))] ?? [] };
  if (text.includes('FROM svv_table_info')) {
    if (cat.estimates instanceof Error) return cat.estimates;
    return { rows: cat.estimates.filter((e) => wanted.has(e.schema)) };
  }
  if (text.startsWith('SELECT has_schema_privilege($1')) {
    return {
      rows: [
        {
          usage: cat.usable.includes(String(values?.[0])),
          ...(values?.length === 2 && { can_select: cat.selectable.includes(dotted(String(values[0]), String(values[1]))) }),
        },
      ],
    };
  }
  if (text.includes("has_table_privilege(quote_ident(n.nspname) || '.' || quote_ident(c.relname), 'INSERT')")) {
    return { rows: cat.writable.filter((t) => wanted.has(t.schema)) };
  }
  if (text.includes("'SELECT')") && text.includes('FROM pg_catalog.pg_class')) {
    return { rows: cat.selectable.map((s) => s.split('.')).filter(([schema]) => wanted.has(schema)).map(([schema, name]) => ({ schema, name })) };
  }
  if (text.includes("has_schema_privilege(nspname, 'USAGE')")) return { rows: cat.usable.filter((s) => wanted.has(s)).map((schema) => ({ schema })) };
  if (text.includes("has_schema_privilege(nspname, 'CREATE')")) {
    return {
      rows: [...wanted].map((schema) => ({
        schema,
        can_create: cat.createSchemas.includes(schema),
        can_alter: cat.alterSchemas.includes(schema),
        can_drop: cat.dropSchemas.includes(schema),
      })),
    };
  }
  if (text.includes('FROM pg_catalog.pg_user')) return { rows: [cat.user] };
  if (text.startsWith('SELECT 1 AS ok')) return { rows: [{ ok: 1, user: 'qn_reader', database: 'dev', version: cat.version }] };
  return new Error(`fake server: unexpected SQL ${text.slice(0, 60)}`);
}

/** SHOW statement_timeout, answered with `statementTimeout` and kept out of `sent`; `shown` counts them. */
class FakeClient extends EventEmitter {
  readonly sent: Sent[] = [];
  shown = 0;
  ended = false;
  destroyed = false;
  readonly connection = { stream: Object.assign(new EventEmitter(), { destroy: () => void (this.destroyed = true) }) };

  constructor(
    readonly config: pg.ClientConfig,
    private readonly cat: Catalog,
    private readonly userQuery: UserQuery | undefined,
    private readonly connectError?: Error,
    private readonly statementTimeout = '0',
    /** The catalog queries of listTables and describeTable never answer. */
    private readonly hangCatalog = false,
  ) {
    super();
  }

  async connect() {
    if (this.connectError) throw this.connectError;
  }

  async end() {
    this.ended = true;
  }

  query(query: string | pg.QueryConfig, values?: unknown[]): Promise<unknown> {
    const sent: Sent =
      typeof query === 'string'
        ? { text: query, ...(values && { values }) }
        : { text: query.text, ...(query.values && { values: query.values }), ...((query as { queryMode?: string }).queryMode && { queryMode: (query as { queryMode?: string }).queryMode }) };
    if (sent.text === 'SHOW statement_timeout') {
      this.shown++;
      return Promise.resolve({ rows: [{ statement_timeout: this.statementTimeout }] });
    }
    this.sent.push(sent);
    if (sent.text.endsWith('SELECT pg_backend_pid() AS pid')) return Promise.resolve([{ rows: [] }, { rows: [] }, { rows: [{ pid: 4242 }] }]);
    if (sent.text.startsWith('SELECT pg_cancel_backend')) return Promise.resolve({ rows: [{ pg_cancel_backend: true }] });
    if (this.hangCatalog) return new Promise(() => {});
    const answer = sent.queryMode === 'extended' ? this.userQuery?.(sent, this) : undefined;
    const arrays = typeof query !== 'string' && (query as { rowMode?: string }).rowMode === 'array';
    if (answer !== undefined) return Promise.resolve(answer).then((r) => this.parse(r, arrays));
    const result = catalogAnswer(sent, this.cat);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  }

  /** Text values through the client's type parsers by column OID, as pg does; rowMode 'array' gives arrays, else objects keyed by name (the last same-named field wins). */
  private parse(result: FakeResult, arrays: boolean): FakeResult {
    if (!result.fields) return result;
    const fields = result.fields;
    const types = this.config.types as pg.CustomTypesConfig;
    const parsers = fields.map((f) => types.getTypeParser(f.dataTypeID, 'text') as (text: string) => unknown);
    const values = (row: Record<string, unknown> | unknown[]) =>
      fields.map((f, i) => {
        const raw = Array.isArray(row) ? row[i] : row[f.name];
        return raw === null ? null : parsers[i](String(raw));
      });
    return {
      fields,
      rows: result.rows.map((row) => (arrays ? values(row) : Object.fromEntries(fields.map((f, i) => [f.name, values(row)[i]])))),
    };
  }
}

function fake(
  options: { userQuery?: UserQuery; catalog?: Partial<Catalog>; connectError?: Error; timeoutGraceMs?: number; statementTimeout?: string; hangCatalog?: boolean } = {},
) {
  const clients: FakeClient[] = [];
  const cat = catalog(options.catalog);
  const adapter = createRedshiftAdapter({
    hostGuard: ANY_HOST,
    timeoutGraceMs: options.timeoutGraceMs ?? 20,
    createClient: (config) => {
      // The first client is the session's; later ones open to cancel.
      const client = new FakeClient(config, cat, clients.length === 0 ? options.userQuery : undefined, options.connectError, options.statementTimeout, clients.length === 0 && options.hangCatalog);
      clients.push(client);
      return client as unknown as pg.Client;
    },
  });
  return { adapter, clients };
}

const rowsOf = (n: number): FakeResult => ({
  fields: [{ name: 'id', dataTypeID: 23 }],
  rows: Array.from({ length: n }, (_, i) => ({ id: String(i + 1) })),
});

const RUN = { maxRows: 100, timeoutMs: 10_000 };
const SET_50 = "SET statement_timeout TO 50; SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid";
const SET_10S = "SET statement_timeout TO 10000; SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid";

// ---------------------------------------------------------------------------

describe('settings', () => {
  it('fills in the defaults', () => {
    const parsed = settings();
    expect(parsed.port).toBe(5439);
    expect(parsed.database).toBe('dev');
    expect(parsed.ssl).toEqual({ mode: 'verify-full' });
  });

  it('takes a Serverless workgroup endpoint and a CA', () => {
    const parsed = settings({ host: 'wg1.123456789012.eu-west-1.redshift-serverless.amazonaws.com', ssl: { mode: 'verify-full', caRef: 'secret:RS_CA' } });
    expect(parsed.host).toBe('wg1.123456789012.eu-west-1.redshift-serverless.amazonaws.com');
    expect(redshiftAdapter.secretRefs(parsed)).toEqual({ password: 'secret:RS_PASSWORD', ca: 'secret:RS_CA' });
    expect(redshiftAdapter.secretRefs(settings())).toEqual({ password: 'secret:RS_PASSWORD' });
  });

  it.each([
    ['no schemas', { schemas: [] }],
    ['TLS off', { ssl: { mode: 'disable' } }],
    ['a pasted endpoint with port and database', { host: `${HOST}:5439/dev` }],
    ['a URL', { host: `https://${HOST}` }],
    ['an unknown field', { sslmode: 'require' }],
    ['an inline password', { auth: { mode: 'password', secretRef: 'hunter2' } }],
    // The host is the config's choice: a deployment env var must never be sent there as a password.
    ['an env: password ref', { auth: { mode: 'password', secretRef: 'env:SNOWFLAKE_TOKEN' } }],
    ['a CA without verify-full', { ssl: { mode: 'require', caRef: 'secret:RS_CA' } }],
    ['IAM auth (a later step)', { auth: { mode: 'iam', secretRef: 'secret:RS_PASSWORD' } }],
  ])('refuses %s', (_, overrides) => {
    expect(() => settings(overrides)).toThrow();
  });

  it('builds a TLS-verifying client config with the Postgres JSON type parsers', () => {
    const { adapter, clients } = fake();
    return adapter.connect(settings(), SECRETS).then(async (client) => {
      expect(clients[0].config).toMatchObject({
        host: HOST,
        port: 5439,
        database: 'dev',
        user: 'qn_reader',
        application_name: 'query.new',
        ssl: { rejectUnauthorized: true, servername: HOST },
      });
      expect(clients[0].config.types).toBeDefined();
      await client.close();
    });
  });
});

// One cell can be a gigabyte, and the cluster's host is the org's to set: the rows are capped by size too.
describe('the byte budget (maxBytes)', () => {
  /** Sends each row of `result` as the server would, one chunk a row, until the socket is dropped; how many went out. */
  const onTheWire = (client: FakeClient, result: FakeResult) => {
    let sent = 0;
    for (const row of result.rows) {
      if (client.destroyed) break;
      client.connection.stream.emit('data', Buffer.from(JSON.stringify(row)));
      sent++;
    }
    return sent;
  };

  it('drops the connection at a cell past the budget, and fails with ResultTooLargeError', async () => {
    const big: FakeResult = { fields: [{ name: 'big', dataTypeID: 25 }], rows: [{ big: 'x'.repeat(5_000) }] };
    const { adapter, clients } = fake({ userQuery: (_, c) => (onTheWire(c, big), big) });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT big FROM analytics.blobs', { ...RUN, maxBytes: 1_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResultTooLargeError);
    expect(adapter.errorCode(error)).toBe('result-too-large');
    expect(adapter.isInputError(error)).toBe(true);
    expect(clients[0].destroyed).toBe(true);
  });

  it('stops reading many small rows once they pass the budget', async () => {
    const many = rowsOf(1_000);
    let sent = 0;
    const { adapter, clients } = fake({ userQuery: (_, c) => ((sent = onTheWire(c, many)), many) });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT id FROM analytics.fct_orders', { maxRows: 10_000, timeoutMs: 10_000, maxBytes: 1_000 })).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(clients[0].destroyed).toBe(true);
    expect(sent).toBeLessThan(200);
  });

  /** `client` answers a statement `match` picks with more than the default budget, in a message that never completes. */
  const flood = (client: FakeClient, match: (text: string) => boolean) => {
    const answer = client.query.bind(client);
    client.query = (query, values) => {
      if (!match(typeof query === 'string' ? query : query.text)) return answer(query, values);
      client.connection.stream.emit('data', Buffer.alloc(DEFAULT_RESULT_MAX_BYTES + 1));
      return new Promise(() => {});
    };
  };

  it("reads the session's own statements within the default budget: a huge answer to SHOW statement_timeout drops the connection", async () => {
    const userQuery = vi.fn();
    const { adapter, clients } = fake({ userQuery });
    const client = await adapter.connect(settings(), SECRETS);
    flood(clients[0], (text) => text === 'SHOW statement_timeout');
    await expect(client.runQuery('SELECT id FROM analytics.fct_orders', RUN)).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(clients[0].destroyed).toBe(true);
    expect(userQuery).not.toHaveBeenCalled();
  });

  it('reads introspection within the default budget: a huge catalog answer drops the connection', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    flood(clients[0], (text) => text.includes('FROM svv_all_tables'));
    await expect(client.listTables()).rejects.toBeInstanceOf(ResultTooLargeError);
    expect(clients[0].destroyed).toBe(true);
  });

  it('returns a result under the budget unchanged', async () => {
    const few = rowsOf(3);
    const { adapter, clients } = fake({ userQuery: (_, c) => (onTheWire(c, few), few) });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT id FROM analytics.fct_orders', { ...RUN, maxBytes: 1_000 });
    expect(result).toMatchObject({ columns: ['id'], rows: [{ id: 1 }, { id: 2 }, { id: 3 }], truncated: false });
    expect(clients[0].destroyed).toBe(false);
  });
});

describe('runQuery', () => {
  it.each([
    ['a write', 'DELETE FROM analytics.fct_orders'],
    ['two statements', 'SELECT 1; SELECT 2'],
    ['SELECT INTO', 'SELECT * INTO analytics.copy FROM analytics.fct_orders'],
    ['UNLOAD', "UNLOAD ('SELECT 1') TO 's3://bucket/x'"],
    ['a backslash-escape trick', String.raw`SELECT 'a\'; DROP TABLE analytics.fct_orders; --'`],
    ['pg_cancel_backend', 'SELECT pg_cancel_backend(1)'],
  ])('refuses %s before anything reaches the server', async (_, sql) => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = await client.runQuery(sql, RUN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlRefusedError);
    expect(clients[0].sent).toEqual([]);
    expect(adapter.errorCode(error)).toBe('refused');
    expect(adapter.isInputError(error)).toBe(true);
  });

  it('sets statement_timeout, then sends the capped query on the extended protocol', async () => {
    const { adapter, clients } = fake({ userQuery: () => rowsOf(3) });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT id FROM analytics.fct_orders ORDER BY id; -- done', { maxRows: 100, timeoutMs: 10_000 });
    expect(clients[0].sent).toEqual([
      { text: SET_10S },
      { text: 'SELECT id FROM analytics.fct_orders ORDER BY id\nLIMIT 101', queryMode: 'extended' },
    ]);
    expect(result).toMatchObject({ columns: ['id'], rows: [{ id: 1 }, { id: 2 }, { id: 3 }], truncated: false });
    expect(result.usage.durationMs).toBeGreaterThanOrEqual(0);
  });

  // The session-level SET outlasts the call, so the user's own value is read once, before the first one.
  it.each([
    ['a lower one the user set wins', '5s', 5_000],
    ['a higher one is lowered to the call', '1h', 10_000],
    ['none (0) is the call', '0', 10_000],
  ])("never raises the user's statement_timeout: %s", async (_, theirs, expected) => {
    const { adapter, clients } = fake({ userQuery: () => rowsOf(1), statementTimeout: theirs });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1', RUN);
    await client.runQuery('SELECT 2', RUN);
    expect(clients[0].shown).toBe(1);
    const timeouts = clients[0].sent.filter((s) => s.text.startsWith('SET statement_timeout')).map((s) => s.text);
    expect(timeouts).toEqual([0, 1].map(() => `SET statement_timeout TO ${expected}; SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid`));
  });

  it("sets no statement_timeout when the user's can't be read, so theirs holds", async () => {
    const { adapter, clients } = fake({ userQuery: () => rowsOf(1), statementTimeout: 'odd' });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT 1', RUN);
    expect(clients[0].sent[0]).toEqual({ text: "SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid" });
  });

  it.each([
    ['no cap: LIMIT appended', 'SELECT id FROM t', 'SELECT id FROM t\nLIMIT 11'],
    ['a smaller LIMIT: unchanged', 'SELECT id FROM t LIMIT 5', 'SELECT id FROM t LIMIT 5'],
    ['a larger LIMIT: replaced in place', 'SELECT id FROM t LIMIT 500', 'SELECT id FROM t LIMIT 11'],
    ['a larger TOP: replaced in place', 'SELECT TOP 500 id FROM t', 'SELECT TOP 11 id FROM t'],
    ['a cap that is not a plain number: wrapped', 'SELECT id FROM t LIMIT 1e9', 'SELECT * FROM (\nSELECT id FROM t LIMIT 1e9\n) AS qn_row_limit\nLIMIT 11'],
    ['a smaller TOP: unchanged', 'SELECT TOP 3 id FROM t', 'SELECT TOP 3 id FROM t'],
    ['a LIMIT inside a CTE only: appended', 'WITH x AS (SELECT id FROM t LIMIT 1000) SELECT id FROM x', 'WITH x AS (SELECT id FROM t LIMIT 1000) SELECT id FROM x\nLIMIT 11'],
  ])('caps rows with %s', async (_, sql, sent) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { adapter, clients } = fake({ userQuery: () => rowsOf(0) });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery(sql, { maxRows: 10, timeoutMs: 1000 });
    expect(clients[0].sent[1]).toEqual({ text: sent, queryMode: 'extended' });
  });

  it('returns at most maxRows and says when there were more', async () => {
    let n = 11;
    const { adapter } = fake({ userQuery: () => rowsOf(n) });
    const client = await adapter.connect(settings(), SECRETS);
    const over = await client.runQuery('SELECT id FROM t', { maxRows: 10, timeoutMs: 1000 });
    expect(over.rows).toHaveLength(10);
    expect(over.rows[9]).toEqual({ id: 10 });
    expect(over.truncated).toBe(true);
    n = 10;
    const exact = await client.runQuery('SELECT id FROM t', { maxRows: 10, timeoutMs: 1000 });
    expect(exact.rows).toHaveLength(10);
    expect(exact.truncated).toBe(false);
  });

  it('keeps both values of same-named columns: SELECT a.id, b.id gives id and id_2', async () => {
    const { adapter } = fake({
      userQuery: () => ({
        fields: [
          { name: 'id', dataTypeID: 23 },
          { name: 'id', dataTypeID: 23 },
        ],
        rows: [
          ['1', '10'],
          ['2', '20'],
        ],
      }),
    });
    const client = await adapter.connect(settings(), SECRETS);
    const result = await client.runQuery('SELECT a.id, b.id FROM a JOIN b ON b.a_id = a.id', RUN);
    expect(result.columns).toEqual(['id', 'id_2']);
    expect(result.rows).toEqual([
      { id: 1, id_2: 10 },
      { id: 2, id_2: 20 },
    ]);
  });

  it('binds positional parameters and refuses named or array ones before sending', async () => {
    const { adapter, clients } = fake({ userQuery: () => rowsOf(1) });
    const client = await adapter.connect(settings(), SECRETS);
    await client.runQuery('SELECT id FROM t WHERE id = $1 AND name = $2', { ...RUN, params: [7, 'x'] });
    expect(clients[0].sent[1]).toMatchObject({ values: [7, 'x'], queryMode: 'extended' });
    const before = clients[0].sent.length;
    await expect(client.runQuery('SELECT $1', { ...RUN, params: { id: 1 } })).rejects.toThrow(/positional parameters/);
    await expect(client.runQuery('SELECT $1', { ...RUN, params: [[1, 2]] })).rejects.toThrow(/no array parameters/);
    expect(clients[0].sent).toHaveLength(before);
  });

  it('runs concurrent calls one after another, so settings and queries never interleave', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { adapter, clients } = fake({
      userQuery: async (sent) => {
        if (sent.text.startsWith('SELECT 1 AS a')) await held;
        return rowsOf(1);
      },
    });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const first = client.runQuery('SELECT 1 AS a', { maxRows: 5, timeoutMs: 1000 });
    const second = client.runQuery('SELECT 2 AS b', { maxRows: 5, timeoutMs: 2000 });
    const third = client.describeTable({ schema: 'analytics', name: 'fct_orders' });
    await vi.advanceTimersByTimeAsync(10);
    // Nothing of the second call is sent while the first is still running.
    expect(clients[0].sent.map((s) => s.text)).toEqual(["SET statement_timeout TO 1000; SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid", 'SELECT 1 AS a\nLIMIT 6']);
    release();
    await Promise.all([first, second, third]);
    // A queued call's wait (10ms) counts against its limit: the server gets what is left, of the describe's 30s default too.
    const sent = clients[0].sent.map((s) => s.text.split('\n')[0]);
    const timeoutAt = (i: number) => Number(/^SET statement_timeout TO (\d+); SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid\(\) AS pid$/.exec(sent[i])?.[1]);
    expect(timeoutAt(2)).toBe(1_990);
    expect(timeoutAt(4)).toBe(29_990);
    expect(sent).toEqual([
      "SET statement_timeout TO 1000; SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid",
      'SELECT 1 AS a',
      sent[2],
      'SELECT 2 AS b',
      sent[4],
      'SELECT table_type, remarks FROM svv_all_tables',
      "SELECT has_schema_privilege($1, 'USAGE') AS usage,",
      'SELECT column_name, data_type, character_maximum_length, numeric_precision, numeric_scale,',
    ]);
  });

  it('returns exact, JSON-safe values through the Postgres type parsers; SUPER and GEOMETRY stay text', async () => {
    const values: Record<string, [number, string | null]> = {
      big_unsafe: [20, '9007199254740993'],
      big_safe: [20, '42'],
      num: [1700, '123.45'],
      num_huge: [1700, '12345678901234567890.123'],
      d: [1082, '2024-01-15'],
      ts: [1114, '2024-01-15 23:30:00.123456'],
      tstz: [1184, '2024-01-16 08:30:00.5+09'],
      flag: [16, 't'],
      f: [701, 'NaN'],
      super: [4000, '{"k":[1,2]}'],
      geom: [3000, '0101000000000000000000F03F0000000000000040'],
      n: [23, null],
    };
    const { adapter } = fake({
      userQuery: () => ({
        fields: Object.entries(values).map(([name, [dataTypeID]]) => ({ name, dataTypeID })),
        rows: [Object.fromEntries(Object.entries(values).map(([name, [, text]]) => [name, text]))],
      }),
    });
    vi.stubEnv('TZ', 'Asia/Tokyo');
    const client = await adapter.connect(settings(), SECRETS);
    const { rows } = await client.runQuery('SELECT 1', RUN);
    vi.unstubAllEnvs();
    expect(rows[0]).toEqual({
      big_unsafe: '9007199254740993',
      big_safe: 42,
      num: 123.45,
      num_huge: '12345678901234567890.123',
      d: '2024-01-15',
      ts: '2024-01-15T23:30:00.123456',
      tstz: '2024-01-15T23:30:00.5Z',
      flag: true,
      f: null,
      super: '{"k":[1,2]}',
      geom: '0101000000000000000000F03F0000000000000040',
      n: null,
    });
    expect(JSON.parse(JSON.stringify(rows))).toEqual(rows);
  });

  it('wraps server errors with the SQLSTATE on the cause, redacted, and keeps the connection', async () => {
    let failWith: Error | undefined;
    const { adapter } = fake({ userQuery: () => (failWith ? Promise.reject(failWith) : rowsOf(1)) });
    const client = await adapter.connect(settings(), SECRETS);
    for (const [code, input] of [['42P01', true], ['42703', true], ['42601', true], ['42501', true], ['22012', true], ['XX000', false]] as const) {
      failWith = Object.assign(pgError(code, `relation mentions ${PASSWORD}`), { hint: 'check it' });
      const error = await client.runQuery('SELECT 1', RUN).catch((e: unknown) => e);
      expect((error as Error).message).toBe('Query execution failed: relation mentions [redacted] (hint: check it)');
      expect(adapter.errorCode(error)).toBe(`SQLSTATE ${code}`);
      // What query history records for it: the client's own code.
      expect(client.errorCode(error)).toBe(`SQLSTATE ${code}`);
      expect(adapter.isInputError(error)).toBe(input);
    }
    failWith = undefined;
    expect((await client.runQuery('SELECT 1', RUN)).rows).toEqual([{ id: 1 }]);
  });
});

describe('timeout and cancel', () => {
  it('cancels the backend from a second connection when the server stops answering, then drops the connection', async () => {
    const { adapter, clients } = fake({ userQuery: hang });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const run = track(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 50 }));
    // The limit plus the 20ms grace period for the server's own statement_timeout.
    await vi.advanceTimersByTimeAsync(69);
    expect(run.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await run.outcome;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'timeout', message: 'Query timed out after 50ms' });
    expect(adapter.errorCode(error)).toBe('timeout');
    expect(adapter.isInputError(error)).toBe(false);

    const [main] = clients;
    expect(main.sent[0]).toEqual({ text: SET_50 });
    // The call has already rejected; the cancel and the drop run after it.
    await vi.waitFor(() => {
      expect(clients[1]?.sent).toEqual([{ text: 'SELECT pg_cancel_backend($1)', values: [4242] }]);
      expect(clients[1].ended).toBe(true);
      expect(main.destroyed).toBe(true);
    });
    expect(clients[1].config.password).toBe(PASSWORD);
    expect(main.ended).toBe(true);
    await expect(client.runQuery('SELECT 1', RUN)).rejects.toThrow(/connection is closed/);
  });

  it('cancels when the signal aborts', async () => {
    const { adapter, clients } = fake({ userQuery: hang });
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    await vi.waitFor(() => {
      expect(clients[1]?.sent).toEqual([{ text: 'SELECT pg_cancel_backend($1)', values: [4242] }]);
      expect(clients[0].destroyed).toBe(true);
    });
  });

  it("cancels a catalog query when the caller's signal aborts", async () => {
    const { adapter, clients } = fake({ hangCatalog: true });
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await client.listTables({}, { timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted', message: 'Query cancelled' });
    await vi.waitFor(() => {
      expect(clients[1]?.sent).toEqual([{ text: 'SELECT pg_cancel_backend($1)', values: [4242] }]);
      expect(clients[0].destroyed).toBe(true);
    });
  });

  it("bounds a catalog query by the caller's timeoutMs, not the 30s default", async () => {
    const { adapter, clients } = fake({ hangCatalog: true });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.describeTable({ schema: 'analytics', name: 'fct_orders' }, { timeoutMs: 50 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 50ms' });
    expect(clients[0].sent[0]).toEqual({ text: SET_50 });
    await vi.waitFor(() => expect(clients[1]?.sent).toEqual([{ text: 'SELECT pg_cancel_backend($1)', values: [4242] }]));
  });

  // A catalog lookup's 'metadata' deadline is set on the server too, never above the user's own.
  it.each([
    ['a lower one the user set wins', '7s', 7_000],
    ['a higher one is lowered to the deadline', '1h', QUERY_DEADLINES_MS.metadata],
    ['none (0) is the deadline', '0', QUERY_DEADLINES_MS.metadata],
  ])("sets a catalog lookup's 'metadata' deadline as its statement_timeout: %s", async (_, theirs, expected) => {
    const { adapter, clients } = fake({ statementTimeout: theirs });
    const client = await adapter.connect(settings(), SECRETS);
    await client.describeTable({ schema: 'analytics', name: 'fct_orders' }, queryDeadline('metadata')).catch(() => {});
    expect(clients[0].sent[0]).toEqual({ text: `SET statement_timeout TO ${expected}; SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid` });
  });

  it("names the user's lower statement_timeout when it stops a catalog lookup", async () => {
    const { adapter, clients } = fake({ statementTimeout: '2s' });
    const client = await adapter.connect(settings(), SECRETS);
    const answer = clients[0].query.bind(clients[0]);
    clients[0].query = ((query: string | pg.QueryConfig, values?: unknown[]) =>
      typeof query === 'string' && /^(SET|SHOW) statement_timeout/.test(query)
        ? answer(query, values)
        : Promise.reject(pgError('57014', 'canceling statement due to statement timeout'))) as typeof answer;
    await expect(client.listTables({}, queryDeadline('metadata'))).rejects.toMatchObject({ reason: 'timeout', message: 'Query timed out after 2s' });
  });

  it('rejects a queued call when its signal aborts or its time runs out, without waiting for the call ahead of it', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { adapter, clients } = fake({ userQuery: (sent) => (sent.text.startsWith('SELECT 1') ? held.then(() => rowsOf(1)) : rowsOf(2)) });
    const client = await adapter.connect(settings(), SECRETS);
    vi.useFakeTimers();
    const first = client.runQuery('SELECT 1', RUN);
    const controller = new AbortController();
    const aborted = track(client.runQuery('SELECT 2', { ...RUN, signal: controller.signal }));
    const timedOut = track(client.runQuery('SELECT 2', { maxRows: 10, timeoutMs: 50 }));
    // At the abort, and at the limit plus the grace period.
    await vi.advanceTimersByTimeAsync(20);
    expect(aborted.settled).toBe(false);
    controller.abort();
    expect(await aborted.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
    await vi.advanceTimersByTimeAsync(49);
    expect(timedOut.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut.settled).toBe(true);
    expect(await timedOut.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout' });
    release();
    expect((await first).rows).toEqual([{ id: 1 }]);
    // Neither queued call was sent, nothing was cancelled, and the session goes on.
    expect((await client.runQuery('SELECT 2', RUN)).rows).toHaveLength(2);
    expect(clients).toHaveLength(1);
    expect(clients[0].sent.filter((s) => s.queryMode === 'extended').map((s) => s.text.slice(0, 8))).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('rejects as soon as the signal aborts, even if the query answers while the cancel is under way', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { adapter } = fake({ userQuery: () => held.then(() => rowsOf(1)) });
    const client = await adapter.connect(settings(), SECRETS);
    // The cancel connection takes 200 ms to answer; the query answers 10 ms after the abort.
    const real = FakeClient.prototype.query;
    vi.spyOn(FakeClient.prototype, 'query').mockImplementation(function (this: FakeClient, query: string | pg.QueryConfig, values?: unknown[]) {
      const result = real.call(this, query, values);
      return typeof query === 'string' && query.startsWith('SELECT pg_cancel_backend') ? new Promise((r) => setTimeout(() => r(result), 200)) : result;
    });
    vi.useFakeTimers();
    const controller = new AbortController();
    const call = track(client.runQuery('SELECT 1', { ...RUN, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    setTimeout(release, 10);
    await vi.advanceTimersByTimeAsync(10);
    // Rejected with the cancel still 190ms from answering.
    expect(call.settled).toBe(true);
    expect(await call.outcome).toMatchObject({ name: 'QueryTimeoutError', reason: 'aborted' });
  });

  it('sends nothing for a signal that has already aborted', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    const controller = new AbortController();
    controller.abort();
    await expect(client.runQuery('SELECT 1', { ...RUN, signal: controller.signal })).rejects.toMatchObject({ reason: 'aborted' });
    expect(clients[0].sent).toEqual([]);
  });

  it("reports the server's statement_timeout (57014) as a timeout and keeps the connection", async () => {
    let timedOut = true;
    const { adapter, clients } = fake({
      userQuery: () => (timedOut ? Promise.reject(pgError('57014', 'Query (12345) cancelled on user\'s request')) : rowsOf(1)),
    });
    const client = await adapter.connect(settings(), SECRETS);
    const error = await client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 5000 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'QueryTimeoutError', reason: 'timeout', message: 'Query timed out after 5s' });
    expect(((error as Error).cause as { code: string }).code).toBe('57014');
    expect(adapter.isInputError(error)).toBe(false);
    expect(clients).toHaveLength(1);
    timedOut = false;
    expect((await client.runQuery('SELECT 1', RUN)).rows).toEqual([{ id: 1 }]);
  });

  it("names the user's lower statement_timeout when it is the one that fired", async () => {
    const { adapter } = fake({ userQuery: () => Promise.reject(pgError('57014', "Query (12345) cancelled on user's request")), statementTimeout: '2000' });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 5000 })).rejects.toMatchObject({ reason: 'timeout', message: 'Query timed out after 2s' });
  });

  it('refuses a zero timeout, which would mean no limit to Redshift', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.runQuery('SELECT 1', { maxRows: 10, timeoutMs: 0 })).rejects.toThrow(/Invalid timeout/);
    expect(clients[0].sent).toEqual([]);
  });
});

describe('listTables', () => {
  it('lists local, external and datashare tables the user can see, with remarks and estimates', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listTables()).toEqual([
      { schema: 'analytics', name: 'dim_customers', kind: 'TABLE', rowEstimate: 200, description: null },
      { schema: 'analytics', name: 'fct_orders', kind: 'TABLE', rowEstimate: 2000, description: 'One row per order' },
      { schema: 'analytics', name: 'shared_events', kind: 'OTHER', rowEstimate: null, description: null },
      { schema: 'analytics', name: 'v_daily_revenue', kind: 'VIEW', rowEstimate: null, description: 'Revenue by day' },
      { schema: 'spectrum', name: 'clickstream', kind: 'EXTERNAL_TABLE', rowEstimate: null, description: 'S3 clickstream' },
    ]);
    // Schemas bound as $1, $2 in every query, never interpolated.
    const catalogQueries = clients[0].sent.slice(1);
    expect(catalogQueries).toHaveLength(5);
    for (const sent of catalogQueries) {
      expect(sent.text).toContain('IN ($1, $2)');
      expect(sent.values).toEqual(['analytics', 'spectrum']);
    }
    // has_table_privilege never shares a query with an SVV view (leader-node functions fail there).
    for (const sent of catalogQueries) expect(sent.text.includes('svv_') && sent.text.includes('has_')).toBe(false);
  });

  it('hides tables without SELECT and schemas without USAGE, comments included', async () => {
    const { adapter } = fake({ catalog: { usable: ['analytics'] } });
    const client = await adapter.connect(settings(), SECRETS);
    const tables = await client.listTables();
    expect(tables.map((t) => t.name)).not.toContain('secret_payroll');
    expect(tables.some((t) => t.schema === 'spectrum')).toBe(false);
    expect(JSON.stringify(tables)).not.toMatch(/SECRET/);
  });

  it('lists a table readable through column-level grants only', async () => {
    const { adapter } = fake({ catalog: { columnGrants: ['analytics.secret_payroll.employee_id'] } });
    const client = await adapter.connect(settings(), SECRETS);
    expect((await client.listTables()).map((t) => t.name)).toContain('secret_payroll');
  });

  it('has no estimates when svv_table_info fails', async () => {
    const { adapter } = fake({ catalog: { estimates: pgError('42501', 'permission denied') } });
    const client = await adapter.connect(settings(), SECRETS);
    const tables = await client.listTables();
    expect(tables).toHaveLength(5);
    expect(tables.every((t) => t.rowEstimate === null)).toBe(true);
  });

  it('stays inside the configured schemas and filters by pattern', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings({ schemas: ['analytics'] }), SECRETS);
    const before = clients[0].sent.length;
    expect(await client.listTables({ schemas: ['spectrum'] })).toEqual([]);
    expect(clients[0].sent).toHaveLength(before);
    expect((await client.listTables({ pattern: 'fct%' })).map((t) => t.name)).toEqual(['fct_orders']);
    expect((await client.listTables({ pattern: 'revenue' })).map((t) => t.name)).toEqual(['v_daily_revenue']);
  });
});

describe('listSchemas', () => {
  const schemas = ['analytics', 'marketing', 'spectrum', 'staging'];
  const tables = [
    ...catalog().tables,
    { schema_name: 'marketing', table_name: 'campaigns', table_type: 'TABLE', remarks: null },
    { schema_name: 'marketing', table_name: 'spend', table_type: 'TABLE', remarks: null },
    { schema_name: 'staging', table_name: 'raw_orders', table_type: 'TABLE', remarks: null },
  ];

  it("lists the current database's schemas, configured or not, counting the tables listTables would show", async () => {
    const { adapter, clients } = fake({
      catalog: { schemas, tables, usable: ['analytics', 'marketing', 'spectrum'], selectable: [...catalog().selectable, 'marketing.campaigns'] },
    });
    const client = await adapter.connect(settings({ schemas: ['analytics'] }), SECRETS);
    // secret_payroll (no SELECT) and marketing.spend aren't counted; staging (no USAGE) isn't listed.
    expect(await client.listSchemas()).toEqual({ schemas: [
      { name: 'analytics', tableCount: 4 },
      { name: 'marketing', tableCount: 1 },
      { name: 'spectrum', tableCount: 1 },
    ], complete: true });
    const [listed, ...rest] = clients[0].sent.slice(1);
    expect(listed.text).toContain('database_name = current_database()');
    expect(listed.values).toBeUndefined();
    for (const sent of rest) expect(sent.text.includes('svv_') && sent.text.includes('has_')).toBe(false);
  });

  it('counts a table readable through column-level grants only, and lists a schema with nothing readable as 0', async () => {
    const { adapter } = fake({ catalog: { schemas, tables, usable: schemas, columnGrants: ['analytics.secret_payroll.employee_id'] } });
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.listSchemas()).toEqual({ schemas: [
      { name: 'analytics', tableCount: 5 },
      { name: 'marketing', tableCount: 0 },
      { name: 'spectrum', tableCount: 1 },
      { name: 'staging', tableCount: 0 },
    ], complete: true });
  });

  it('stops on the deadline', async () => {
    const { adapter } = fake({ hangCatalog: true });
    const client = await adapter.connect(settings(), SECRETS);
    await expect(client.listSchemas({ timeoutMs: 50 })).rejects.toMatchObject({ reason: 'timeout' });
  });
});

describe('describeTable', () => {
  it('returns columns with built types, nullability, defaults and remarks, and the table kind and remarks', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    expect(await client.describeTable({ schema: 'analytics', name: 'fct_orders' })).toEqual({
      table: { schema: 'analytics', name: 'fct_orders' },
      kind: 'TABLE',
      description: 'One row per order',
      columns: [
        { name: 'order_id', type: 'bigint', nullable: false, defaultValue: null, comment: null },
        { name: 'status', type: 'character varying(256)', nullable: true, defaultValue: "'new'::character varying", comment: null },
        { name: 'amount', type: 'numeric(12,2)', nullable: true, defaultValue: null, comment: 'Order amount in USD' },
        { name: 'ordered_at', type: 'timestamp without time zone', nullable: true, defaultValue: null, comment: null },
        { name: 'payload', type: 'super', nullable: true, defaultValue: null, comment: null },
      ],
    });
    for (const sent of clients[0].sent.slice(1)) expect(sent.values?.[0]).toBe('analytics');
  });

  it('describes an external table with USAGE on its schema', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings(), SECRETS);
    const table = await client.describeTable({ schema: 'spectrum', name: 'clickstream' });
    expect(table).toMatchObject({ kind: 'EXTERNAL_TABLE', description: 'S3 clickstream', columns: [{ name: 'url', type: 'character varying(65535)' }] });
    expect(clients[0].sent.some((s) => s.text.includes('has_table_privilege'))).toBe(false);
  });

  it('says not found for a missing table, one outside the schemas, and one the user cannot read', async () => {
    const { adapter, clients } = fake();
    const client = await adapter.connect(settings({ schemas: ['analytics'] }), SECRETS);
    for (const table of [
      { schema: 'analytics', name: 'nope' },
      { schema: 'spectrum', name: 'clickstream' },
      { schema: 'analytics', name: 'secret_payroll' },
      { schema: 'analytics', name: "fct_orders' OR '1'='1" },
    ]) {
      await expect(client.describeTable(table)).rejects.toThrow(`Table ${table.schema}.${table.name} not found (or not visible to this user)`);
      // Our words naming only what it was given: the agent tool passes it on as it is.
      await expect(client.describeTable(table)).rejects.toBeInstanceOf(ObjectNameError);
    }
    // Names only ever travel as bound values.
    expect(clients[0].sent.some((s) => s.text.includes('fct_orders'))).toBe(false);
  });

  it('describes a table readable through column-level grants, with only the granted columns', async () => {
    const { adapter } = fake({ catalog: { columnGrants: ['analytics.fct_orders.order_id', 'analytics.fct_orders.amount'], selectable: [] } });
    const client = await adapter.connect(settings(), SECRETS);
    const table = await client.describeTable({ schema: 'analytics', name: 'fct_orders' });
    expect(table.columns.map((c) => c.name)).toEqual(['order_id', 'amount']);
    await expect(client.describeTable({ schema: 'analytics', name: 'dim_customers' })).rejects.toThrow(/not found/);
  });

  it.each([
    [{ data_type: 'character', character_maximum_length: 10 }, 'character(10)'],
    [{ data_type: 'numeric', numeric_precision: 38, numeric_scale: 0 }, 'numeric(38,0)'],
    [{ data_type: 'integer', numeric_precision: 32, numeric_scale: 0 }, 'integer'],
    [{ data_type: 'geometry' }, 'geometry'],
  ])('builds the type %o → %s', (row, type) => {
    expect(columnType(row)).toBe(type);
  });
});

describe('test connection', () => {
  it('passes for a read-only user that has TEMP through PUBLIC, with notes on the grants and on TEMP', async () => {
    const { adapter, clients } = fake({ catalog: { user: { superuser: false, create_db: false, db_create: false, db_temp: true } } });
    const result = await adapter.test(settings(), SECRETS, { timeoutMs: 5000 });
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([
      ['secret', 'pass'],
      ['connect', 'pass'],
      ['query', 'pass'],
      ['schemas', 'pass'],
      ['readOnly', 'pass'],
    ]);
    expect(result.checks[2].message).toBe('SELECT 1 ran as qn_reader on dev: Redshift 1.0.77467.');
    expect(result.checks[4].notes?.[0]).toMatch(/doesn't run Redshift queries in read-only transactions yet/);
    expect(result.checks[4].notes?.[1]).toMatch(/^qn_reader can create temporary tables .*refuses CREATE and SELECT INTO.*Spectrum queries need it.*other users' temporary-table work/);
    expect(result.checks[4].fix).toBeUndefined();
    expect(clients[0].ended).toBe(true);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    // One privilege per has_table_privilege call.
    const writable = clients[0].sent.find((s) => s.text.includes("'INSERT')"))!;
    expect(writable.text.match(/has_table_privilege\(/g)).toHaveLength(4);
    expect(writable.text).not.toMatch(/'[A-Z]+, [A-Z]+'/);
  });

  it('fails the read-only check for a user that can write, with the SQL to fix it', async () => {
    const { adapter } = fake({
      catalog: {
        user: { superuser: false, create_db: true, db_create: true, db_temp: true },
        writable: [{ schema: 'analytics', name: 'fct_orders' }],
        createSchemas: ['analytics'],
        alterSchemas: ['spectrum'],
        dropSchemas: ['analytics', 'spectrum'],
      },
    });
    const result = await adapter.test(settings(), SECRETS, { timeoutMs: 5000 });
    expect(result.ok).toBe(false);
    const readOnly = result.checks.find((c) => c.id === 'readOnly')!;
    expect(readOnly.status).toBe('fail');
    expect(readOnly.message).toBe(
      'qn_reader can create databases; can write to or drop 1 table (analytics.fct_orders); can create objects in schema analytics; can alter or drop tables in schema analytics, spectrum; can create schemas in the database. Use a user with only USAGE and SELECT.',
    );
    expect(readOnly.fix?.split('\n')).toEqual([
      'ALTER USER "qn_reader" NOCREATEDB;',
      'REVOKE INSERT, UPDATE, DELETE, DROP ON ALL TABLES IN SCHEMA "analytics" FROM "qn_reader";',
      '-- A grant through a group, a role or PUBLIC is revoked there; a table the user owns needs another owner.',
      'REVOKE CREATE ON SCHEMA "analytics" FROM "qn_reader";',
      'REVOKE DROP ON SCHEMA "analytics" FROM "qn_reader";',
      'REVOKE ALTER, DROP ON SCHEMA "spectrum" FROM "qn_reader";',
      'REVOKE CREATE ON DATABASE "dev" FROM "qn_reader";',
    ]);
    // TEMP is a note, never a REVOKE from PUBLIC.
    expect(readOnly.notes?.join(' ')).toMatch(/can create temporary tables/);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it('fails for schema-level DROP alone, with no table writes and no CREATE', async () => {
    const { adapter } = fake({ catalog: { dropSchemas: ['analytics'] } });
    const readOnly = (await adapter.test(settings(), SECRETS)).checks[4];
    expect(readOnly).toMatchObject({ status: 'fail', fix: 'REVOKE DROP ON SCHEMA "analytics" FROM "qn_reader";' });
    expect(readOnly.message).toMatch(/^qn_reader can alter or drop tables in schema analytics\./);
  });

  it('refuses to connect when the configured CA secret is empty, naming the secret', async () => {
    const { adapter, clients } = fake();
    const error = await adapter.connect(settings({ ssl: { mode: 'verify-full', caRef: 'secret:RS_CA' } }), SECRETS).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/the secret "secret:RS_CA" is empty or could not be read/);
    expect(clients).toHaveLength(0);
  });

  it('fails for a superuser', async () => {
    const { adapter } = fake({ catalog: { user: { superuser: true, create_db: true, db_create: false, db_temp: false } } });
    const readOnly = (await adapter.test(settings(), SECRETS)).checks[4];
    expect(readOnly.message).toMatch(/^qn_reader is a superuser; can create databases\./);
    expect(readOnly.fix).toBe('ALTER USER "qn_reader" NOCREATEUSER NOCREATEDB;');
  });

  it('lists the schemas that are missing or not usable', async () => {
    const { adapter } = fake({ catalog: { usable: ['analytics'] } });
    const schemas = (await adapter.test(settings({ schemas: ['analytics', 'spectrum', 'nope'] }), SECRETS)).checks[3];
    expect(schemas).toMatchObject({ status: 'fail', message: 'Missing, or qn_reader has no USAGE on: spectrum, nope. Names are case-sensitive.' });
    expect(schemas.fix).toBe('GRANT USAGE ON SCHEMA "spectrum" TO "qn_reader";\nGRANT USAGE ON SCHEMA "nope" TO "qn_reader";');
  });

  it('notes a server that does not report Redshift', async () => {
    const { adapter } = fake({ catalog: { version: 'PostgreSQL 16.2 on x86_64-pc-linux-gnu' } });
    const query = (await adapter.test(settings(), SECRETS)).checks[2];
    expect(query).toMatchObject({ status: 'pass', message: 'SELECT 1 ran as qn_reader on dev: PostgreSQL 16.2.' });
    expect(query.notes?.[0]).toMatch(/doesn't mention Redshift/);
  });

  it('stops at a missing secret', async () => {
    const { adapter, clients } = fake();
    const result = await adapter.test(settings(), {});
    expect(result.checks[0]).toMatchObject({ id: 'secret', status: 'fail', message: 'The secret "secret:RS_PASSWORD" is empty or could not be read.' });
    expect(result.checks.slice(1).every((c) => c.status === 'unknown')).toBe(true);
    expect(clients).toHaveLength(0);
  });

  // Behind the check above: the client config openSession builds (pgClientConfig) never lets pg fill a missing password from the app server.
  it.each(['PGPASSWORD', '~/.pgpass'] as const)("sends an empty password, never the server's %s, when the config has none", async (ambient) => {
    const config = pgClientConfig({ host: HOST, port: 5439, database: 'dev', user: 'qn_reader', password: '', ssl: { mode: 'disable' }, connectTimeoutMs: 1000 });
    expect(await passwordsSent(pg.Client, config, ambient)).toEqual(['']);
  });

  // Nor a user or database from PGUSER / PGDATABASE or the OS user: the config openSession builds names the settings' own.
  it("names the settings' user and database, never the server's PGUSER / PGDATABASE", async () => {
    vi.stubEnv('PGUSER', AMBIENT_IDENTITY.PGUSER);
    vi.stubEnv('PGDATABASE', AMBIENT_IDENTITY.PGDATABASE);
    const { adapter, clients } = fake();
    await adapter.test(settings(), { password: 'pw' });
    expect(await startupSent(pg.Client, clients[0].config)).toEqual({ user: 'qn_reader', database: 'dev' });
    expect(() => settings({ user: '' })).toThrow();
    expect(() => settings({ database: ' ' })).toThrow();
    vi.unstubAllEnvs();
  });

  it.each([
    ['ECONNREFUSED', pgError('ECONNREFUSED'), new RegExp(`^${HOST.replace(/\./g, '\\.')}:5439 refused the connection\\..* paused provisioned cluster`)],
    ['a connect timeout', new Error('timeout expired'), /^No answer from .* within 5s\..* paused provisioned cluster.* VPC security group/],
    ['a wrong password (28000)', pgError('28000', 'password authentication failed for user "qn_reader"'), /^Password authentication failed for user "qn_reader"\.$/],
    ['an unknown user (28000)', pgError('28000', 'no such user'), /^Redshift refused user "qn_reader"/],
    ['a missing database', pgError('3D000'), /^Database "dev" doesn't exist/],
    ['an odd failure quoting the password', new Error(`odd failure ${PASSWORD}`), /^Could not sign in: odd failure \[redacted\]$/],
  ])('explains %s in plain words, without the password', async (_, connectError, message) => {
    const { adapter, clients } = fake({ connectError });
    const result = await adapter.test(settings(), SECRETS, { timeoutMs: 5000 });
    expect(result.checks[1]).toMatchObject({ id: 'connect', status: 'fail', message: expect.stringMatching(message) });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(clients[0].ended).toBe(true);

    const error = await adapter.connect(settings(), SECRETS, { connectTimeoutMs: 5000 }).catch((e: unknown) => e);
    expect((error as Error).message).toBe(result.checks[1].message);
    expect(adapter.isInputError(error)).toBe(false);
  });

  it('times out a server that signs in but never answers (a full WLM queue), and closes the connection', async () => {
    const { adapter, clients } = fake();
    const real = FakeClient.prototype.query;
    vi.spyOn(FakeClient.prototype, 'query').mockImplementation(function (this: FakeClient, query: string | pg.QueryConfig, values?: unknown[]) {
      return typeof query === 'string' && query.startsWith('SELECT 1 AS ok') ? hang() : real.call(this, query, values);
    });
    const result = await adapter.test(settings(), SECRETS, { timeoutMs: 100 });
    expect(result.checks[1]).toMatchObject({ id: 'connect', status: 'pass' });
    expect(result.checks[2]).toMatchObject({ id: 'query', status: 'fail', message: 'Timed out: the test stops after 100ms.' });
    expect(clients[0].ended).toBe(true);
  });

  it('builds plain connect messages directly', () => {
    const target = { host: HOST, port: 5439, database: 'dev', user: 'qn_reader' };
    expect(describeRedshiftConnectError(pgError('ENOTFOUND'), target, 10_000, [PASSWORD])).toBe(`Couldn't resolve host "${HOST}". Check the host name.`);
  });
});

describe('setupGuide', () => {
  it('fills in the settings, quoted', () => {
    const guide = redshiftAdapter.setupGuide({ user: 'qn_reader', database: 'warehouse', schemas: ['analytics', 'Marts'] });
    expect(guide).toContain(`CREATE USER "qn_reader" PASSWORD '...';`);
    expect(guide).toContain('GRANT USAGE ON SCHEMA "analytics" TO "qn_reader";');
    expect(guide).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA "Marts" TO "qn_reader";');
    expect(guide).toContain('ALTER DEFAULT PRIVILEGES IN SCHEMA "Marts" GRANT SELECT ON TABLES TO "qn_reader";');
    expect(guide).not.toMatch(/REVOKE TEMP/);
    expect(guide).toMatch(/Keep TEMP: .*Spectrum/);
    // Only when the agent reads from public.
    expect(guide).not.toContain('\nREVOKE CREATE ON SCHEMA public FROM PUBLIC;');
    expect(redshiftAdapter.setupGuide({ schemas: ['public'] })).toContain('\nREVOKE CREATE ON SCHEMA public FROM PUBLIC;\n');
    expect(guide).toMatch(/redshift-serverless\.amazonaws\.com/);
    expect(guide).toMatch(/security group/);
    expect(guide).toMatch(/IAM/);
  });

  it('defaults to dev and leaves a placeholder for the schemas', () => {
    const guide = redshiftAdapter.setupGuide({});
    expect(guide).toContain('GRANT USAGE ON SCHEMA <schema> TO "qn_reader";');
  });
});
