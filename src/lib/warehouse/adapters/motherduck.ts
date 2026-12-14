import pg from 'pg';
import { QueryRefusedError } from '@/lib/warehouse/query-errors';
import { beforeDeadline, CheckList, DeadlineError, filterTables, redactSecrets } from '../checks';
import { ObjectNameError, ResultTooLargeError } from '../errors';
import { DIALECTS } from '../dialects';
import { dedupeColumnNames, toJsonSafe } from '../normalize';
import { assertReadOnlySql } from '../read-only';
import { applyRowLimit } from '../row-limit';
import { ResultBudget } from '../result-size';
import type {
  CatalogSnapshot,
  CatalogSnapshotOptions,
  ConnectionTestResult,
  IntrospectionDeadline,
  ListTablesFilter,
  QueryParams,
  QueryResult,
  RunQueryOptions,
  TableDescription,
  SchemaList,
  TableInfo,
  TableKind,
  TableRef,
  WarehouseAdapter,
  WarehouseClient,
} from '../types';
import { introspectionSnapshot } from '../snapshot';
import { motherDuckConnection, type MotherDuckSettings } from '../settings/motherduck';
import { motherDuckForm } from '../forms/motherduck';
import { motherDuckSetupGuide } from '../guides/motherduck';
import type { LookupFunction } from 'node:net';
import type { HostGuard } from '@/lib/net/host-policy';
import {
  checkPgHost,
  connectPgClient,
  defaultPgClientFactory,
  describePgConnectError,
  isPgInputError,
  pgClientConfig,
  pgDriverCode,
  pgErrorCode,
  pgHostAccess,
  QueryTimeoutError,
  readPgWithinBudget,
  type PgClientFactory,
  type PgHostAccess,
} from './postgres';

// MotherDuck (W.16) through its Postgres endpoint, with the pg driver.
//
// Why the endpoint and not the native DuckDB client (@duckdb/node-api): the
// native client runs a local DuckDB inside our Node process, where
// model-written SQL can read and write our server's files (read_text,
// read_csv, glob, COPY ... TO) unless every instance sets
// enable_external_access = false and lock_configuration = true, and whether
// that lock breaks MotherDuck's own network access is unknown. Through the
// endpoint everything runs at MotherDuck, and pg is pure JS (no native
// dependency).
//
// The endpoint speaks the Postgres wire protocol but runs DuckDB SQL: no pg_*
// catalogs, no statement_timeout, SET restricted, no temp tables. The layers:
// 1. the token: a read scaling token connects to read-only replicas, so
//    MotherDuck itself refuses writes (test() checks duckdb_databases());
// 2. the DuckDB read-only guard runs before anything is sent (it also refuses
//    read_*, glob, getenv, query(), ATTACH, INSTALL, LOAD, COPY);
// 3. the extended protocol, so the server runs at most one statement
//    (unverified on the endpoint: see `protocol`);
// 4. a client-side time limit (pg's query_timeout, a guard timer and the
//    caller's signal), which drops the connection: pg_cancel_backend isn't
//    supported here.
// No BEGIN READ ONLY or SET LOCAL: unsupported or unverified on the endpoint.
// The row cap is a LIMIT added to the SQL rather than pg-cursor, whose
// suspended portals are unverified there too.
//
// UNVERIFIED (no MotherDuck account when this was written; motherduck.db.test.ts
// answers these): extended protocol support, duckdb_*() functions over the
// endpoint, SQLSTATEs on DuckDB errors, duckdb_databases().readonly with a
// read scaling token, and how the endpoint behaves when a client drops mid-query.

// ---------------------------------------------------------------------------
// Settings: in ../settings/motherduck.ts, which org config loads without this driver.

export { MotherDuckSettingsSchema, type MotherDuckSettings } from '../settings/motherduck';

const PORT = 5432;
// The endpoint ignores the user name; the token is the password.
const USER = 'postgres';

// ---------------------------------------------------------------------------
// Connection config

/**
 * The pg.Client config: TLS verified against the system roots (MotherDuck's
 * certificate chains to Let's Encrypt), and `--attach_mode=single` so only the
 * named database is attached. No statement_timeout: the endpoint doesn't
 * support it, so the time limit is client-side.
 */
export function motherDuckClientConfig(settings: MotherDuckSettings, token: string, connectTimeoutMs: number, lookup?: LookupFunction): pg.ClientConfig {
  return {
    ...pgClientConfig({
      host: settings.host,
      port: PORT,
      database: settings.database,
      user: USER,
      password: token,
      ssl: { mode: 'verify-full' },
      connectTimeoutMs,
      lookup,
    }),
    options: '--attach_mode=single',
  };
}

// ---------------------------------------------------------------------------
// Errors

const READ_TIMEOUT = 'Query read timeout';

/** pg's own query_timeout firing: its error has this message and no code. */
function isReadTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === READ_TIMEOUT && pgDriverCode(error) === undefined;
}

// DuckDB's error classes, from the message ("Catalog Error: Table with name x does not exist!").
// Permission Error: a write through a read scaling token, or a file read: the SQL asked for something forbidden.
// IO Error, Connection Error and INTERRUPT Error are the engine's or the network's, so they stay false.
const DUCKDB_INPUT_ERRORS = /^(Parser|Binder|Catalog|Conversion|Invalid Input|Out of Range|Permission) Error\b/;

function messages(error: unknown): string[] {
  const out: string[] = [];
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const message = (e as { message?: unknown }).message;
    if (typeof message === 'string') out.push(message);
  }
  return out;
}

/**
 * Whether the SQL is at fault. A SQLSTATE decides when the endpoint sends a
 * meaningful one (isPgInputError: classes 42 and 22). Without one, or with
 * the catch-all XX000, DuckDB's error class at the start of the message
 * decides. Which of the two the endpoint actually sends is unverified:
 * check this against real responses (motherduck.db.test.ts).
 */
export function isMotherDuckInputError(error: unknown): boolean {
  if (isPgInputError(error)) return true;
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError) return false;
  const code = pgDriverCode(error);
  if (code !== undefined && code !== 'XX000') return false;
  return messages(error).some((m) => DUCKDB_INPUT_ERRORS.test(m));
}

/** A driver error as ours: redacted message (plus the server's hint), the original as `cause`. */
function wrapQueryError(error: unknown, secrets: readonly string[], timeoutMs: number): Error {
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError || error instanceof ResultTooLargeError) return error;
  if (pgDriverCode(error) === '57014') return new QueryTimeoutError('timeout', timeoutMs, { cause: error });
  const e = error as { message?: unknown; hint?: unknown };
  const hint = typeof e.hint === 'string' && e.hint ? ` (hint: ${e.hint})` : '';
  return new Error(redactSecrets(`Query execution failed: ${String(e.message ?? error)}${hint}`, secrets), { cause: error });
}

/** A failed sign-in in plain words, with MotherDuck's causes: a rejected token, a wrong region, an unshared database. */
export function describeMotherDuckConnectError(error: unknown, settings: MotherDuckSettings, timeoutMs: number, secrets: readonly string[]): string {
  const code = pgDriverCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (code === '28P01' || /password authentication failed/i.test(message)) {
    return `The MotherDuck token was rejected (expired or revoked?). Create a new token and store it as ${settings.auth.secretRef}.`;
  }
  const base = describePgConnectError(error, { host: settings.host, port: PORT, database: settings.database, user: USER }, timeoutMs, secrets);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `${base} The host must name your organization's region: run SELECT * FROM md_user_info() in the MotherDuck UI.`;
  }
  if (code === '3D000') {
    return `${base} A database another user owns must be shared with this token's user and attached first.`;
  }
  return base;
}

// ---------------------------------------------------------------------------
// The session: one connection, one statement at a time, client-side time limit

export type MotherDuckProtocol = 'extended' | 'simple';

/** One call's access to the connection. */
interface Turn {
  /** The caller's SQL, with its params; rows keyed by column name. */
  query(text: string, values?: unknown[]): Promise<pg.QueryResult>;
  /** The same, rows as arrays: pg's name-keyed rows keep only the last of two same-named columns. */
  queryRows(text: string, values?: unknown[]): Promise<pg.QueryResult<unknown[]>>;
  /** Our own SQL; `bind` gives a placeholder (extended protocol) or a DuckDB string literal (simple protocol). */
  catalog(build: (bind: (value: string) => string) => string): Promise<pg.QueryResult>;
}

const DEFAULT_GRACE_MS = 2_000;
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * Calls run one after another (the agent runs tools in parallel, and pg would
 * otherwise pipeline them onto one connection). A call's time limit and signal
 * hold while it waits for its turn too, as in PgSession: it rejects then and
 * leaves the queue unsent; its query_timeout is what is left of the limit.
 *
 * The limit: every statement carries pg's query_timeout (the time left in the
 * call); a guard timer at the limit plus a grace period covers a socket that
 * stops answering; the caller's signal stops it at once. On any of them the
 * connection is destroyed (the endpoint has no pg_cancel_backend, and the
 * connection may be mid-protocol) and the call rejects with
 * QueryTimeoutError. Whether MotherDuck then stops the query server-side is
 * unverified.
 */
class MotherDuckSession {
  private closed = false;
  private tail: Promise<unknown> = Promise.resolve();
  /** Calls queued or running. */
  private inFlight = 0;

  constructor(
    readonly client: pg.Client,
    private readonly options: { protocol: MotherDuckProtocol; graceMs: number; secrets: readonly string[] },
  ) {
    client.on('error', () => {
      this.closed = true;
    });
    client.on('end', () => {
      this.closed = true;
    });
  }

  get secrets(): readonly string[] {
    return this.options.secrets;
  }

  async run<T>(timeoutMs: number, signal: AbortSignal | undefined, body: (turn: Turn) => Promise<T>): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    const deadline = performance.now() + ms;
    // A call with nothing ahead of it starts its turn with its whole timeout; turn() still sends query_timeout as the time left at send, which can be 1ms less.
    const queued = this.inFlight++ > 0;

    let stopped: QueryTimeoutError | undefined;
    let started = false;
    const work = this.tail.then(async (): Promise<T> => {
      // Stopped while waiting for its turn: it leaves the queue unsent.
      if (stopped) return undefined as T;
      started = true;
      const remaining = queued ? Math.ceil(deadline - performance.now()) : ms;
      if (remaining < 1) throw new QueryTimeoutError('timeout', ms);
      if (this.closed) throw new Error('This connection is closed; open a new one.');
      return body(this.turn(Date.now() + remaining));
    });
    // The next call starts once this one's work has ended, or once it was stopped: the connection is gone then.
    let releaseTail!: () => void;
    this.tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
      work.then(() => resolve(), () => resolve());
    });
    // Once the guard has fired, the work fails with the connection; that failure is expected.
    work.catch(() => {}).finally(() => this.inFlight--);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      const stop = (reason: 'timeout' | 'aborted') => {
        if (stopped) return;
        stopped = new QueryTimeoutError(reason, ms);
        reject(stopped);
        if (started) {
          this.destroy();
          releaseTail();
        }
      };
      timer = setTimeout(() => stop('timeout'), Math.max(0, deadline - performance.now()) + this.options.graceMs);
      onAbort = () => stop('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (stopped) throw stopped;
      if (isReadTimeout(error)) {
        // pg gave up waiting, but the statement still holds the connection: drop it.
        this.destroy();
        throw new QueryTimeoutError('timeout', ms, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private turn(deadline: number): Turn {
    const extended = this.options.protocol === 'extended';
    const send = (text: string, values?: unknown[], arrays = false) =>
      this.client.query({
        text,
        values,
        query_timeout: Math.max(1, deadline - Date.now()),
        // Parse/Bind/Execute: the server refuses a query string holding more than one statement.
        ...(extended && { queryMode: 'extended' }),
        ...(arrays && { rowMode: 'array' }),
      } as pg.QueryConfig);
    return {
      query: (text, values) => send(text, values),
      queryRows: (text, values) => send(text, values, true) as Promise<pg.QueryResult<unknown[]>>,
      catalog: (build) => {
        const values: string[] = [];
        const text = build((value) => (extended ? `$${values.push(value)}` : DIALECTS.duckdb.stringLiteral(value)));
        return send(text, extended ? values : undefined);
      },
    };
  }

  /** Drops the socket without waiting for the server: end() alone waits for a reply a busy server may never send. */
  private destroy(): void {
    this.closed = true;
    this.client.end().catch(() => {});
    (this.client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.();
  }

  /** False once the session has ended: dropped by the server, abandoned after a timeout, or closed. */
  get open(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) {
      this.destroy();
      return;
    }
    this.closed = true;
    await beforeDeadline(this.client.end(), Date.now() + CLOSE_TIMEOUT_MS).catch(() => this.destroy());
  }
}

// ---------------------------------------------------------------------------
// Introspection: DuckDB's catalog functions carry comments and size
// estimates; information_schema (no comments) is the fallback if they don't
// work over the endpoint (unverified).

type Bind = (value: string) => string;
const inList = (values: readonly string[], bind: Bind) => values.map(bind).join(', ');

const LIST_TABLES_SQL = (schemas: readonly string[], bind: Bind) => {
  const list = inList(schemas, bind);
  return `SELECT schema_name AS schema, table_name AS name, 'TABLE' AS kind, estimated_size AS row_estimate, comment AS description
FROM duckdb_tables()
WHERE database_name = current_database() AND schema_name IN (${list})
UNION ALL
SELECT schema_name, view_name, 'VIEW', NULL, comment
FROM duckdb_views()
WHERE database_name = current_database() AND NOT internal AND schema_name IN (${list})
ORDER BY 1, 2`;
};

// Every schema of settings.database (the attached current_database()), with what listTables would list in it.
// DuckDB marks each database's default `main` schema internal, yet bare CREATE TABLE lands there, so it stays.
const LIST_SCHEMAS_SQL = `WITH objects AS (
  SELECT schema_name, table_name AS name FROM duckdb_tables() WHERE database_name = current_database()
  UNION ALL
  SELECT schema_name, view_name FROM duckdb_views() WHERE database_name = current_database() AND NOT internal
)
SELECT s.schema_name AS schema, count(o.name) AS table_count
FROM duckdb_schemas() s
LEFT JOIN objects o ON o.schema_name = s.schema_name
WHERE s.database_name = current_database() AND (NOT s.internal OR s.schema_name = 'main')
GROUP BY s.schema_name
ORDER BY 1`;

const LIST_SCHEMAS_FALLBACK_SQL = `SELECT s.schema_name AS schema, count(t.table_name) AS table_count
FROM information_schema.schemata s
LEFT JOIN information_schema.tables t ON t.table_catalog = s.catalog_name AND t.table_schema = s.schema_name
WHERE s.catalog_name = current_database() AND s.schema_name NOT IN ('information_schema', 'pg_catalog')
GROUP BY s.schema_name
ORDER BY 1`;

const LIST_TABLES_FALLBACK_SQL = (schemas: readonly string[], bind: Bind) =>
  `SELECT table_schema AS schema, table_name AS name, table_type AS kind
FROM information_schema.tables
WHERE table_catalog = current_database() AND table_schema IN (${inList(schemas, bind)})
ORDER BY 1, 2`;

const DESCRIBE_TABLE_SQL = (schema: string, name: string, bind: Bind) => {
  const [s, n] = [bind(schema), bind(name)];
  return `SELECT 'TABLE' AS kind, comment AS description FROM duckdb_tables()
WHERE database_name = current_database() AND schema_name = ${s} AND table_name = ${n}
UNION ALL
SELECT 'VIEW', comment FROM duckdb_views()
WHERE database_name = current_database() AND NOT internal AND schema_name = ${s} AND view_name = ${n}`;
};

const DESCRIBE_COLUMNS_SQL = (schema: string, name: string, bind: Bind) =>
  `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS default_value, comment
FROM duckdb_columns()
WHERE database_name = current_database() AND schema_name = ${bind(schema)} AND table_name = ${bind(name)}
ORDER BY column_index`;

const DESCRIBE_TABLE_FALLBACK_SQL = (schema: string, name: string, bind: Bind) =>
  `SELECT table_type AS kind FROM information_schema.tables
WHERE table_catalog = current_database() AND table_schema = ${bind(schema)} AND table_name = ${bind(name)}`;

const DESCRIBE_COLUMNS_FALLBACK_SQL = (schema: string, name: string, bind: Bind) =>
  `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS default_value
FROM information_schema.columns
WHERE table_catalog = current_database() AND table_schema = ${bind(schema)} AND table_name = ${bind(name)}
ORDER BY ordinal_position`;

const SCHEMAS_SQL = (schemas: readonly string[], bind: Bind) =>
  `SELECT schema_name AS schema FROM duckdb_schemas() WHERE database_name = current_database() AND schema_name IN (${inList(schemas, bind)})`;

const SCHEMAS_FALLBACK_SQL = (schemas: readonly string[], bind: Bind) =>
  `SELECT schema_name AS schema FROM information_schema.schemata WHERE catalog_name = current_database() AND schema_name IN (${inList(schemas, bind)})`;

function tableKind(value: unknown): TableKind {
  if (value === 'TABLE' || value === 'BASE TABLE') return 'TABLE';
  if (value === 'VIEW') return 'VIEW';
  return 'OTHER';
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
// duckdb_columns() has a boolean, information_schema 'YES'/'NO'.
const isNullable = (value: unknown) => value === true || value === 'YES';

/**
 * Whether the server said a catalog function isn't there or isn't supported
 * (42883, 0A000, DuckDB's Catalog or Not implemented error), as opposed to a
 * failure of this one call (out of memory, a dropped connection, a timeout).
 * A Catalog Error may come with any class-42 code (a missing table function
 * can map to 42P01, like a missing table).
 */
function isUnavailableFunction(error: unknown): boolean {
  const code = pgDriverCode(error);
  if (code === '42883' || code === '0A000') return true;
  if (code !== undefined && /^42[0-9A-Z]{3}$/.test(code)) return messages(error).some((m) => /^Catalog Error\b/.test(m));
  if (code !== undefined && code !== 'XX000') return false;
  return messages(error).some((m) => /^(Catalog|Not implemented) Error\b/.test(m));
}

/**
 * `primary`, or `fallback` when the server says primary's catalog functions
 * aren't available over the endpoint. Any other failure is thrown: a
 * transient one must not switch the client to information_schema for good.
 */
async function withFallback<T>(primary: () => Promise<T>, fallback: () => Promise<T>, onFallback: () => void = () => {}): Promise<T> {
  try {
    return await primary();
  } catch (error) {
    if (!isUnavailableFunction(error)) throw error;
    onFallback();
    return fallback();
  }
}

/** Bounds list_tables and describe_table, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// The client

/** Params for MotherDuck: positional ($1, $2, ...) only. */
function positionalParams(params: QueryParams | undefined): unknown[] | undefined {
  if (params === undefined) return undefined;
  if (!Array.isArray(params)) {
    throw new Error('MotherDuck takes positional parameters ($1, $2, ...) as an array, not named ones');
  }
  return params;
}

class MotherDuckClient implements WarehouseClient {
  /** Set once duckdb_*() fail over the endpoint, so later calls skip straight to information_schema. */
  private informationSchema = false;

  constructor(
    private readonly session: MotherDuckSession,
    private readonly database: string,
    private readonly schemas: readonly string[],
  ) {}

  errorCode(error: unknown): string {
    return pgErrorCode(error);
  }

  async runQuery(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach the server.
    const scan = assertReadOnlySql(sql, DIALECTS.duckdb);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    const budget = new ResultBudget(maxBytes);
    const values = positionalParams(params);
    // One row past the cap tells us whether there were more; the rest never leave MotherDuck.
    const limited = applyRowLimit(sql, scan, DIALECTS.duckdb, maxRows + 1);
    const started = Date.now();
    try {
      const result = await this.session.run(timeoutMs, signal, (turn) => readPgWithinBudget(this.session.client, budget, () => turn.queryRows(limited.sql, values)));
      const rows = result.rows.slice(0, maxRows);
      const columns = dedupeColumnNames(result.fields.map((f) => f.name));
      return {
        columns,
        rows: rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, toJsonSafe(row[i])]))),
        truncated: result.rows.length > maxRows,
        usage: { durationMs: Date.now() - started },
      };
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, Math.ceil(timeoutMs));
    }
  }

  async listTables(filter: ListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    const schemas = filter.schemas ? this.schemas.filter((s) => filter.schemas!.includes(s)) : [...this.schemas];
    if (schemas.length === 0) return [];
    const rows = await this.introspect((turn) =>
      this.catalog(
        async () => (await turn.catalog((bind) => LIST_TABLES_SQL(schemas, bind))).rows,
        async () => (await turn.catalog((bind) => LIST_TABLES_FALLBACK_SQL(schemas, bind))).rows,
      ),
      deadline,
    );
    const tables = rows.map(
      (row): TableInfo => ({
        schema: String(row.schema),
        name: String(row.name),
        kind: tableKind(row.kind),
        rowEstimate: typeof row.row_estimate === 'number' ? row.row_estimate : null,
        description: textOrNull(row.description),
      }),
    );
    return filterTables(tables, filter.pattern);
  }

  async listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    const rows = await this.introspect((turn) =>
      this.catalog(
        async () => (await turn.catalog(() => LIST_SCHEMAS_SQL)).rows,
        async () => (await turn.catalog(() => LIST_SCHEMAS_FALLBACK_SQL)).rows,
      ),
      deadline,
    );
    return { schemas: rows.map((row) => ({ name: String(row.schema), tableCount: Number(row.table_count) })), complete: true };
  }

  async describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription> {
    const ref = { schema: table.schema, name: table.name };
    const notFound = () => new ObjectNameError(`Table ${table.catalog ? `${table.catalog}.` : ''}${table.schema}.${table.name} not found (or not visible to this user)`);
    // Only settings.database is attached: another catalog is not this table.
    if (!this.schemas.includes(table.schema) || (table.catalog !== undefined && table.catalog !== this.database)) throw notFound();
    const { info, columns } = await this.introspect((turn) =>
      this.catalog(
        async () => ({
          info: (await turn.catalog((bind) => DESCRIBE_TABLE_SQL(ref.schema, ref.name, bind))).rows,
          columns: (await turn.catalog((bind) => DESCRIBE_COLUMNS_SQL(ref.schema, ref.name, bind))).rows,
        }),
        async () => ({
          info: (await turn.catalog((bind) => DESCRIBE_TABLE_FALLBACK_SQL(ref.schema, ref.name, bind))).rows,
          columns: (await turn.catalog((bind) => DESCRIBE_COLUMNS_FALLBACK_SQL(ref.schema, ref.name, bind))).rows,
        }),
      ),
      deadline,
    );
    if (columns.length === 0) throw notFound();
    return {
      table: ref,
      kind: tableKind(info[0]?.kind),
      description: textOrNull(info[0]?.description),
      columns: columns.map((row) => ({
        name: String(row.name),
        type: String(row.type),
        nullable: isNullable(row.nullable),
        defaultValue: textOrNull(row.default_value),
        comment: textOrNull(row.comment),
      })),
    };
  }

  private catalog<T>(primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (this.informationSchema) return fallback();
    return withFallback(primary, fallback, () => {
      this.informationSchema = true;
    });
  }

  private async introspect<T>(body: (turn: Turn) => Promise<T>, { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<T> {
    try {
      return await this.session.run(timeoutMs, signal, body);
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, Math.ceil(timeoutMs));
    }
  }

  /** The onboarding drafter's catalog over listTables and describeTable: the configured schemas of settings.database. */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'motherduck', database: this.database }, options);
  }

  isOpen(): boolean {
    return this.session.open;
  }

  close(): Promise<void> {
    return this.session.close();
  }
}

// ---------------------------------------------------------------------------
// Test connection

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_TEST_TIMEOUT_MS = 30_000;
const MAX_LISTED = 5;

const CHECKS = [
  { id: 'secret', label: 'Secret' },
  { id: 'connect', label: 'Sign in' },
  { id: 'query', label: 'Run a query' },
  { id: 'schemas', label: 'Schemas' },
  { id: 'readOnly', label: 'Read-only connection' },
] as const;

const SESSION_SQL = 'SELECT current_database() AS db, version() AS version';
const READ_ONLY_SQL = 'SELECT readonly FROM duckdb_databases() WHERE database_name = current_database()';

const LAG_NOTE = 'Read scaling replicas are eventually consistent: they can lag the database by a few minutes, so very recent changes may not show yet.';
const READ_WRITE_NOTE =
  "With a Read/Write token, query.new's read-only guard is the only write barrier: it refuses writing SQL before it is sent, but MotherDuck itself would accept a write. A read scaling token makes MotherDuck refuse writes too.";
const READ_SCALING_FIX = [
  'In MotherDuck: Settings → Access tokens → Create token, with token type "Read Scaling".',
  'Store it as this connection\'s secret, and set auth.tokenKind to "read-scaling".',
].join('\n');

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 't' || value === 'true') return true;
  if (value === 'f' || value === 'false') return false;
  return undefined;
}

async function testConnection(
  settings: MotherDuckSettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  options: ResolvedOptions,
  hosts: PgHostAccess,
): Promise<ConnectionTestResult> {
  const checks = new CheckList(CHECKS);
  const deadline = Date.now() + timeoutMs;
  const timedOut = `Timed out: the test stops after ${formatSeconds(timeoutMs)}.`;

  const token = secrets.token;
  if (!token) {
    checks.set('secret', 'fail', `The secret "${settings.auth.secretRef}" is empty or could not be read.`);
    return checks.result();
  }
  checks.set('secret', 'pass', `Read ${settings.auth.secretRef}.`);
  const redact = (text: string) => redactSecrets(text, [token]);

  const connectTimeoutMs = Math.max(1, Math.min(DEFAULT_CONNECT_TIMEOUT_MS, deadline - Date.now()));
  const connecting = openSession(settings, token, connectTimeoutMs, options, hosts);
  let session: MotherDuckSession;
  try {
    session = await beforeDeadline(connecting, deadline);
  } catch (error) {
    // A sign-in that completes after the deadline is closed, not leaked.
    if (error instanceof DeadlineError) connecting.then((late) => late.close()).catch(() => {});
    checks.set('connect', 'fail', describeMotherDuckConnectError(error, settings, connectTimeoutMs, [token]));
    return checks.result();
  }
  const where = `${settings.host}/${settings.database}`;
  checks.set('connect', 'pass', `Signed in to ${where} with the token.`);
  const run = <T>(body: (turn: Turn) => Promise<T>) => beforeDeadline(session.run(Math.max(1, deadline - Date.now()), undefined, body), deadline);
  const failure = (error: unknown) => redact(error instanceof Error ? error.message : String(error));

  try {
    let row: Record<string, unknown>;
    try {
      [row] = (await run((turn) => turn.query(SESSION_SQL))).rows;
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      checks.set('query', 'fail', `A test query failed: ${failure(error)}`);
      return checks.result();
    }
    checks.set('query', 'pass', `Ran a query on ${String(row?.db)}: DuckDB ${String(row?.version)}.`);

    const visible = new Set(
      (
        await run((turn) =>
          withFallback(
            async () => (await turn.catalog((bind) => SCHEMAS_SQL(settings.schemas, bind))).rows,
            async () => (await turn.catalog((bind) => SCHEMAS_FALLBACK_SQL(settings.schemas, bind))).rows,
          ),
        )
      ).map((r) => String(r.schema)),
    );
    const missing = settings.schemas.filter((s) => !visible.has(s));
    if (missing.length === 0) {
      checks.set('schemas', 'pass', `${settings.database} has ${listSome(settings.schemas)}.`);
    } else {
      checks.set('schemas', 'fail', `Not found in ${settings.database}: ${listSome(missing)}. Use the exact names duckdb_schemas() lists.`);
    }

    let readonly: boolean | undefined;
    let readable = true;
    try {
      readonly = asBoolean((await run((turn) => turn.query(READ_ONLY_SQL))).rows[0]?.readonly);
    } catch (error) {
      // Only a missing function means "can't tell"; a broken connection fails the check.
      if (error instanceof DeadlineError || !isUnavailableFunction(error)) throw error;
      readable = false;
    }
    const readScaling = settings.auth.tokenKind === 'read-scaling';
    if (readonly === false && !readScaling) {
      // Declared read-write: not a failure, but nothing at MotherDuck refuses writes.
      checks.set('readOnly', 'unknown', `This connection can write to ${settings.database}, as auth.tokenKind "read-write" says.`, {
        notes: [READ_WRITE_NOTE],
        fix: READ_SCALING_FIX,
      });
    } else if (readonly === true) {
      const notes = readScaling
        ? [LAG_NOTE]
        : ['auth.tokenKind says "read-write", but this connection is read-only (a read scaling token, or a shared database). Set auth.tokenKind to match the token.'];
      checks.set('readOnly', 'pass', 'Connected read-only, e.g. with a read scaling token: MotherDuck refuses writes on this connection.', { notes });
    } else if (readonly === false) {
      const notes = [
        'auth.tokenKind says "read-scaling", but this token can write: it is a Read/Write token.',
        'query.new refuses writing SQL before it is sent, but only a read scaling token makes MotherDuck itself refuse writes.',
        LAG_NOTE,
      ];
      checks.set('readOnly', 'fail', `This connection can write to ${settings.database}: use a read scaling token.`, { notes, fix: READ_SCALING_FIX });
    } else {
      const why = readable
        ? `duckdb_databases() returned no read-only flag for ${settings.database}`
        : 'duckdb_databases() is not available over the Postgres endpoint';
      checks.set('readOnly', 'unknown', `Couldn't tell whether this connection can write: ${why}. Use a read scaling token, which connects to read-only replicas.`, {
        notes: readScaling ? [LAG_NOTE] : [READ_WRITE_NOTE],
        fix: READ_SCALING_FIX,
      });
    }
  } catch (error) {
    const step = checks.firstUnset();
    if (step) checks.set(step, 'fail', error instanceof DeadlineError ? timedOut : failure(error));
  } finally {
    await session.close().catch(() => {});
  }
  return checks.result();
}

// ---------------------------------------------------------------------------
// The adapter

export interface MotherDuckAdapterOptions {
  /** Stand-in for pg.Client (tests). */
  createClient?: PgClientFactory;
  /**
   * "extended" (default): Parse/Bind/Execute, so the server refuses a query
   * string with more than one statement. "simple": one Query message, which
   * runs every statement in it, so the read-only guard is then the only layer
   * against a smuggled second statement; our own catalog queries inline their
   * (validated) names as literals instead of binding them. Whether the
   * endpoint supports the extended protocol is unverified: switch to "simple"
   * only if motherduck.db.test.ts shows it doesn't. Query params make pg use
   * the extended protocol either way.
   */
  protocol?: MotherDuckProtocol;
  /** Past the time limit, how long the guard timer waits for pg's own query_timeout before dropping the connection. */
  timeoutGraceMs?: number;
  /** Resolves and checks hosts against the host policy (tests swap the resolver). */
  hostGuard?: HostGuard;
}

interface ResolvedOptions {
  createClient: PgClientFactory;
  protocol: MotherDuckProtocol;
  graceMs: number;
  hostGuard?: HostGuard;
}

async function openSession(settings: MotherDuckSettings, token: string, connectTimeoutMs: number, options: ResolvedOptions, hosts: PgHostAccess): Promise<MotherDuckSession> {
  const lookup = await checkPgHost(settings.host, hosts);
  const client = await connectPgClient(motherDuckClientConfig(settings, token, connectTimeoutMs, lookup), options.createClient);
  return new MotherDuckSession(client, { protocol: options.protocol, graceMs: options.graceMs, secrets: [token] });
}

export function createMotherDuckAdapter(options: MotherDuckAdapterOptions = {}): WarehouseAdapter<MotherDuckSettings> {
  const resolved: ResolvedOptions = {
    createClient: options.createClient ?? defaultPgClientFactory,
    protocol: options.protocol ?? 'extended',
    graceMs: options.timeoutGraceMs ?? DEFAULT_GRACE_MS,
    hostGuard: options.hostGuard,
  };
  return {
    type: 'motherduck',
    label: 'MotherDuck',
    dialect: 'duckdb',
    settingsSchema: motherDuckConnection.settingsSchema,
    secretRefs: motherDuckConnection.secretRefs,
    host: motherDuckConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      const connectTimeoutMs = connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      if (!secrets.token) throw new Error(`No token: the secret "${settings.auth.secretRef}" is empty or could not be read.`);
      let session: MotherDuckSession;
      try {
        session = await openSession(settings, secrets.token, connectTimeoutMs, resolved, pgHostAccess(resolved.hostGuard, connectOptions.hostPolicy));
      } catch (error) {
        throw new Error(describeMotherDuckConnectError(error, settings, connectTimeoutMs, [secrets.token]), { cause: error });
      }
      if (settings.auth.tokenKind === 'read-write') {
        // The database and the setting only: never the token or its ref's value.
        console.warn(`[motherduck] ${settings.database}: connected with a read-write token; the read-only guard is the only write barrier`);
      }
      return new MotherDuckClient(session, settings.database, settings.schemas);
    },
    test: (settings, secrets, testOptions = {}) =>
      testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, resolved, pgHostAccess(resolved.hostGuard, testOptions.hostPolicy)),
    errorCode: pgErrorCode,
    isInputError: isMotherDuckInputError,
    form: motherDuckForm,
    setupGuide: motherDuckSetupGuide,
    // Read-only only with a read scaling token, which the settings don't require; a LIMIT in the SQL.
    capabilities: { semanticViews: false, dryRun: false, serverRowLimit: false, readOnlySession: false, bytesUsage: false },
    binds: ['dollar'],
  };
}

export const motherDuckAdapter = createMotherDuckAdapter();
