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
  SchemaInfo,
  SchemaList,
  TableInfo,
  TableKind,
  TableRef,
  WarehouseAdapter,
  WarehouseClient,
} from '../types';
import { introspectionSnapshot } from '../snapshot';
import { redshiftConnection, type RedshiftSettings } from '../settings/redshift';
import { redshiftForm } from '../forms/redshift';
import { redshiftSetupGuide } from '../guides/redshift';
import type { HostGuard } from '@/lib/net/host-policy';
import {
  checkPgHost,
  connectPgClient,
  defaultPgClientFactory,
  describePgConnectError,
  isPgInputError,
  pgCancelBackend,
  pgClientConfig,
  pgDriverCode,
  pgErrorCode,
  pgHostAccess,
  QueryTimeoutError,
  readPgWithinBudget,
  readPgWithinDefaultBudget,
  readStatementTimeout,
  statementTimeoutFor,
  type PgClientFactory,
  type PgHostAccess,
  type PgSessionOptions,
} from './postgres';

// Amazon Redshift, provisioned clusters and Serverless workgroups
// (W.3), over the Postgres wire protocol with the pg driver. Built from the AWS
// docs; nothing here has run against a real cluster yet (redshift.db.test.ts
// lists what to verify). Layers:
// 1. grants are the boundary (setupGuide, and test() checks them);
// 2. the Redshift read-only guard runs before anything reaches the server;
// 3. each call sets statement_timeout (it counts WLM queue time too), and a
//    client-side guard cancels with pg_cancel_backend from a second connection;
// 4. the query goes over the extended protocol, so the server should refuse a
//    second statement as Postgres does.
// No BEGIN READ ONLY: it is in Redshift's BEGIN grammar, but there are
// unverified reports of read-only transactions failing on some SELECTs.
// No pg-cursor: Redshift cursors need a transaction and are materialised on
// the leader node; rows are capped with LIMIT in SQL instead (row-limit.ts).
//
// Later steps: IAM sign-in (GetClusterCredentialsWithIAM, Serverless
// GetCredentials) and the Redshift Data API, which needs no network path to
// the cluster. Pasting an endpoint (`host:5439/dev`) into the form is W.10's.

// ---------------------------------------------------------------------------
// Settings: in ../settings/redshift.ts, which org config loads without this driver.

export { RedshiftSettingsSchema, type RedshiftSettings } from '../settings/redshift';

// ---------------------------------------------------------------------------
// Errors

function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 100) / 10}s`;
}

/** A driver error as ours: redacted message (plus the server's hint), the original as `cause`; 57014 as a timeout. */
function wrapQueryError(error: unknown, secrets: readonly string[], timeoutMs: number): Error {
  if (error instanceof QueryRefusedError || error instanceof QueryTimeoutError || error instanceof ResultTooLargeError) return error;
  if (pgDriverCode(error) === '57014') return new QueryTimeoutError('timeout', timeoutMs, { cause: error });
  const e = error as { message?: unknown; hint?: unknown };
  const hint = typeof e.hint === 'string' && e.hint ? ` (hint: ${e.hint})` : '';
  return new Error(redactSecrets(`Query execution failed: ${String(e.message ?? error)}${hint}`, secrets), { cause: error });
}

const NETWORK_HINT =
  ' On Redshift this is usually a paused provisioned cluster, or a cluster or Serverless workgroup that is not publicly accessible, or whose VPC security group does not allow this server\'s IP address on the port.';

/** describePgConnectError with Redshift's causes: a paused cluster or a closed network path looks like no answer or a refusal. */
export function describeRedshiftConnectError(
  error: unknown,
  target: { host: string; port: number; database: string; user: string },
  timeoutMs: number,
  secrets: readonly string[],
): string {
  const code = pgDriverCode(error);
  const message = error instanceof Error ? error.message : String(error);
  // Redshift reports a wrong password as 28000, not Postgres's 28P01 (from AWS forum reports; unverified).
  if (code === '28000') {
    return /password authentication failed/i.test(message)
      ? `Password authentication failed for user "${target.user}".`
      : `Redshift refused user "${target.user}": the user doesn't exist or can't sign in.`;
  }
  const described = describePgConnectError(error, target, timeoutMs, secrets);
  return described.startsWith('No answer from') || code === 'ECONNREFUSED' ? described + NETWORK_HINT : described;
}

// ---------------------------------------------------------------------------
// The session: one connection, calls queued, statement_timeout set per call

const DEFAULT_GRACE_MS = 2_000;
const CANCEL_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * One connected client. PgSession can't be reused: it wraps each call in
 * BEGIN READ ONLY with SET LOCAL, which Redshift doesn't get yet. Here each
 * call first runs `SET statement_timeout TO n; SET datestyle ...; SELECT
 * pg_backend_pid()` (one round trip), then its own statements, with no
 * transaction around them. datestyle is Redshift's default, set because the
 * type parsers read ISO output and a user can default to another style.
 * n is never above the user's own statement_timeout, read with SHOW before
 * the first call's SET (statementTimeoutFor): the SET outlasts the call.
 *
 * Calls run one after another, so one call's SET never lands between another
 * call's SET and its query (the agent runs tools in parallel). A call's time
 * limit and signal hold while it waits for its turn too, as in PgSession: it
 * rejects then and leaves the queue unsent; its statement_timeout is what is
 * left of the limit when its turn comes.
 *
 * If the server hasn't answered by the timeout plus a grace period, or the
 * signal aborts, the call rejects with QueryTimeoutError at once; in the
 * background the session cancels the query with pg_cancel_backend from a
 * second connection, then destroys its own connection.
 */
export class RedshiftSession {
  private closed = false;
  private readonly graceMs: number;
  /** The end of the last queued call: the next one starts after it, whatever its outcome. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Calls queued or running. */
  private inFlight = 0;
  /** readStatementTimeout's, read before this session's first SET. */
  private sessionTimeoutMs?: number | null;

  constructor(
    readonly client: pg.Client,
    private readonly options: PgSessionOptions,
  ) {
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    client.on('error', () => {
      this.closed = true;
    });
    client.on('end', () => {
      this.closed = true;
    });
  }

  get secrets(): readonly string[] {
    return this.options.secrets ?? [];
  }

  /** The statement_timeout a call limited to `ms` runs under: the session's own when lower. What a 57014 is reported as. */
  serverLimitMs(ms: number): number {
    return statementTimeoutFor(ms, this.sessionTimeoutMs ?? null) ?? ms;
  }

  async run<T>(timeoutMs: number, signal: AbortSignal | undefined, body: (client: pg.Client) => Promise<T>): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    // statement_timeout = 0 means no limit, so never round down to it.
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    const deadline = performance.now() + ms;
    // A call with nothing ahead of it gets its whole timeout, not one less across a millisecond tick.
    const queued = this.inFlight++ > 0;

    let stopped = false;
    let started = false;
    let pid: number | undefined;
    const client = this.client;
    const work = this.tail.then(async (): Promise<T> => {
      // Stopped while waiting for its turn: it leaves the queue unsent.
      if (stopped) return undefined as T;
      started = true;
      const remaining = queued ? Math.ceil(deadline - performance.now()) : ms;
      if (remaining < 1) throw new QueryTimeoutError('timeout', ms);
      if (this.closed) throw new Error('This connection is closed; open a new one.');
      if (this.sessionTimeoutMs === undefined) this.sessionTimeoutMs = await readStatementTimeout(client);
      const timeout = statementTimeoutFor(remaining, this.sessionTimeoutMs);
      // Our own fixed SQL, so the simple protocol's multiple statements are fine here.
      const opened = (await readPgWithinDefaultBudget(client, () =>
        client.query(`${timeout === undefined ? '' : `SET statement_timeout TO ${timeout}; `}SET datestyle TO 'ISO, MDY'; SELECT pg_backend_pid() AS pid`),
      )) as unknown as pg.QueryResult[];
      pid = Number(opened.at(-1)?.rows[0]?.pid);
      return body(client);
    });
    // The next call starts once this one's work has ended, or once it was cancelled: the connection is closed then.
    let releaseTail!: () => void;
    this.tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
      work.then(() => resolve(), () => resolve());
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      const stop = (reason: 'timeout' | 'aborted') => {
        if (stopped) return;
        stopped = true;
        // Reject first: work that finishes while the cancel is under way must not win the race.
        reject(new QueryTimeoutError(reason, ms));
        if (started) {
          void this.abandon(pid);
          releaseTail();
        }
      };
      timer = setTimeout(() => stop('timeout'), Math.max(0, deadline - performance.now()) + this.graceMs);
      onAbort = () => stop('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    // Once the guard has fired, the work fails with the connection; that failure is expected.
    work.catch(() => {}).finally(() => this.inFlight--);
    try {
      return await Promise.race([work, guard]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private async abandon(pid: number | undefined): Promise<void> {
    this.closed = true;
    if (pid !== undefined && Number.isInteger(pid)) {
      await beforeDeadline(this.options.cancelBackend(pid), Date.now() + CANCEL_TIMEOUT_MS).catch(() => {});
    }
    this.destroy();
  }

  /** Drops the socket without waiting for the server: end() alone waits for a reply a wedged server never sends. */
  private destroy(): void {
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
// Introspection. has_table_privilege and has_schema_privilege are leader-node
// functions that fail in a query that also reads an SVV view, so privileges
// come from pg_catalog in separate queries and are joined in JS. Schema lists
// are bound as IN ($1, $2, ...): Redshift has no array type to bind.

const placeholders = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `$${from + i}`).join(', ');

// The connected database's schemas, external ones included: a datashare's live in its own database_name.
const LIST_SCHEMAS_SQL = `SELECT schema_name FROM svv_all_schemas
WHERE database_name = current_database()
  AND schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_internal', 'pg_automv', 'pg_toast') AND schema_name NOT LIKE 'pg_temp%'
ORDER BY schema_name`;

const listTablesSql = (n: number) => `SELECT schema_name, table_name, table_type, remarks
FROM svv_all_tables
WHERE database_name = current_database() AND schema_name IN (${placeholders(n)})
ORDER BY schema_name, table_name`;

const usableSchemasSql = (n: number) => `SELECT nspname AS schema FROM pg_catalog.pg_namespace
WHERE nspname IN (${placeholders(n)}) AND has_schema_privilege(nspname, 'USAGE')`;

// Local tables and views only: external (Spectrum) and datashare tables aren't in pg_class.
const selectableSql = (n: number) => `SELECT n.nspname AS schema, c.relname AS name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN (${placeholders(n)}) AND c.relkind IN ('r', 'v')
  AND has_table_privilege(quote_ident(n.nspname) || '.' || quote_ident(c.relname), 'SELECT')`;

/**
 * Tables (and columns) readable through a column-level grant only: Redshift
 * documents no has_column_privilege or has_any_column_privilege, so this reads
 * SVV_COLUMN_PRIVILEGES (no has_* function here, so the view is allowed) for
 * grants to the current user, PUBLIC, or a role granted to it. A grant to a
 * group is not seen. Built from the AWS docs; unverified on a cluster.
 */
const columnGrantsSql = (n: number) => `SELECT DISTINCT namespace_name AS schema, relation_name AS name, column_name
FROM svv_column_privileges
WHERE privilege_type = 'SELECT' AND namespace_name IN (${placeholders(n)})
  AND (identity_type = 'public' OR (identity_type = 'user' AND identity_name = current_user)
       OR (identity_type = 'role' AND identity_name IN (SELECT role_name FROM svv_user_grants WHERE user_name = current_user)))`;

const tableColumnGrantsSql = `SELECT * FROM (${columnGrantsSql(1)}) AS g WHERE g.name = $2`;

// tbl_rows counts rows marked for deletion until VACUUM; close enough for an estimate.
const estimatesSql = (n: number) => `SELECT "schema" AS schema, "table" AS name, tbl_rows
FROM svv_table_info
WHERE "database" = current_database() AND "schema" IN (${placeholders(n)})`;

const DESCRIBE_TABLE_SQL = `SELECT table_type, remarks FROM svv_all_tables
WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2`;

const LOCAL_ACCESS_SQL = `SELECT has_schema_privilege($1, 'USAGE') AS usage,
       has_table_privilege(quote_ident($1) || '.' || quote_ident($2), 'SELECT') AS can_select`;

const SCHEMA_ACCESS_SQL = `SELECT has_schema_privilege($1, 'USAGE') AS usage`;

// Late-binding views have no column comments: remarks is null for them.
const DESCRIBE_COLUMNS_SQL = `SELECT column_name, data_type, character_maximum_length, numeric_precision, numeric_scale,
       is_nullable, column_default, remarks
FROM svv_all_columns
WHERE database_name = current_database() AND schema_name = $1 AND table_name = $2
ORDER BY ordinal_position`;

/** Local tables and views, which has_table_privilege can check. */
const LOCAL_TYPES = new Set(['TABLE', 'VIEW']);

function tableKind(value: unknown): TableKind {
  switch (value) {
    case 'TABLE':
      return 'TABLE';
    case 'VIEW':
      return 'VIEW';
    case 'EXTERNAL TABLE':
      return 'EXTERNAL_TABLE';
    default:
      // 'SHARED TABLE' (datashares) and anything newer.
      return 'OTHER';
  }
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function countOrNull(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** svv_all_columns' parts as one type: character varying(256), numeric(12,2). */
export function columnType(row: Record<string, unknown>): string {
  const type = String(row.data_type);
  const length = countOrNull(row.character_maximum_length);
  if (length !== null && /^(character varying|character|varchar|char|nchar|nvarchar|varbyte|binary varying)$/i.test(type)) return `${type}(${length})`;
  const precision = countOrNull(row.numeric_precision);
  if (precision !== null && /^(numeric|decimal)$/i.test(type)) return `${type}(${precision},${countOrNull(row.numeric_scale) ?? 0})`;
  return type;
}

const key = (schema: string, name: string) => `${schema}\u0000${name}`;

/** svv_all_tables' rows of `schemas` the user can read: USAGE on the schema, and SELECT (or a column grant) on a local table or view. */
async function visibleTables(client: pg.Client, schemas: string[]): Promise<Record<string, unknown>[]> {
  const n = schemas.length;
  const tables = (await client.query(listTablesSql(n), schemas)).rows;
  const usable = new Set((await client.query(usableSchemasSql(n), schemas)).rows.map((r) => String(r.schema)));
  const selectable = new Set((await client.query(selectableSql(n), schemas)).rows.map((r) => key(String(r.schema), String(r.name))));
  // Optional, like the estimates: if the view fails, column-grant-only tables stay hidden.
  const columnGrants = await client
    .query(columnGrantsSql(n), schemas)
    .then((r) => new Set(r.rows.map((row) => key(String(row.schema), String(row.name)))))
    .catch(() => new Set<string>());
  return tables.filter((row) => {
    const schema = String(row.schema_name);
    if (!usable.has(schema)) return false;
    // External and datashare tables: USAGE on the schema is what Redshift checks.
    const table = key(schema, String(row.table_name));
    return !LOCAL_TYPES.has(String(row.table_type)) || selectable.has(table) || columnGrants.has(table);
  });
}

/** Bounds list_tables and describe_table, which take no timeout of their own. */
const INTROSPECTION_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// The client

/** Params for Redshift: positional ($1, $2, ...) scalars; Redshift has no array type to bind. */
function positionalParams(params: QueryParams | undefined): unknown[] | undefined {
  if (params === undefined) return undefined;
  if (!Array.isArray(params)) throw new Error('Redshift takes positional parameters ($1, $2, ...) as an array, not named ones');
  if (params.some(Array.isArray)) throw new Error('Redshift has no array parameters: bind each value as its own $n');
  return params;
}

/**
 * The user's query on the extended protocol even without params, so the
 * server refuses a second statement too (Redshift's JDBC driver uses the
 * extended protocol; unverified here). @types/pg doesn't declare queryMode.
 */
function extendedQuery(text: string, values: unknown[] | undefined): pg.QueryConfig {
  // Rows as arrays: pg's name-keyed rows keep only the last of two same-named columns.
  return { text, values, queryMode: 'extended', rowMode: 'array' } as pg.QueryConfig;
}

class RedshiftClient implements WarehouseClient {
  constructor(
    private readonly session: RedshiftSession,
    private readonly schemas: readonly string[],
    private readonly database: string,
  ) {}

  errorCode(error: unknown): string {
    return pgErrorCode(error);
  }

  async runQuery(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach the server.
    const scan = assertReadOnlySql(sql, DIALECTS.redshift);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    const budget = new ResultBudget(maxBytes);
    const values = positionalParams(params);
    // One row past the cap says whether there were more. Appended after the query, or around it when its own cap is larger.
    const capped = applyRowLimit(sql, scan, DIALECTS.redshift, maxRows + 1);
    const started = Date.now();
    try {
      const result = await this.session.run(timeoutMs, signal, (client) => readPgWithinBudget(client, budget, () => client.query(extendedQuery(capped.sql, values))));
      const rows = result.rows as unknown[][];
      const columns = dedupeColumnNames((result.fields ?? []).map((f) => f.name));
      return {
        columns,
        rows: rows.slice(0, maxRows).map((row) => Object.fromEntries(columns.map((name, i) => [name, toJsonSafe(row[i])]))),
        truncated: rows.length > maxRows,
        usage: { durationMs: Date.now() - started },
      };
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.serverLimitMs(Math.ceil(timeoutMs)));
    }
  }

  async listTables(filter: ListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    const schemas = filter.schemas ? this.schemas.filter((s) => filter.schemas!.includes(s)) : [...this.schemas];
    if (schemas.length === 0) return [];
    const { visible, estimates } = await this.introspect(async (client) => ({
      visible: await visibleTables(client, schemas),
      // Optional: the view may hide rows from this user, or fail; then there are no estimates.
      estimates: await client
        .query(estimatesSql(schemas.length), schemas)
        .then((r) => new Map(r.rows.map((row) => [key(String(row.schema), String(row.name)), countOrNull(row.tbl_rows)])))
        .catch(() => new Map<string, number | null>()),
    }), deadline);
    return filterTables(
      visible.map(
        (row): TableInfo => ({
          schema: String(row.schema_name),
          name: String(row.table_name),
          kind: tableKind(row.table_type),
          rowEstimate: estimates.get(key(String(row.schema_name), String(row.table_name))) ?? null,
          description: textOrNull(row.remarks),
        }),
      ),
      filter.pattern,
    );
  }

  async listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    const schemas = await this.introspect(async (client): Promise<SchemaInfo[]> => {
      const names = (await client.query(LIST_SCHEMAS_SQL)).rows.map((r) => String(r.schema_name));
      if (names.length === 0) return [];
      const usable = new Set((await client.query(usableSchemasSql(names.length), names)).rows.map((r) => String(r.schema)));
      const schemas = names.filter((s) => usable.has(s));
      if (schemas.length === 0) return [];
      const counts = new Map<string, number>();
      for (const row of await visibleTables(client, schemas)) counts.set(String(row.schema_name), (counts.get(String(row.schema_name)) ?? 0) + 1);
      return schemas.map((name) => ({ name, tableCount: counts.get(name) ?? 0 }));
    }, deadline);
    return { schemas, complete: true };
  }

  async describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription> {
    const ref = { schema: table.schema, name: table.name };
    const notFound = () => new ObjectNameError(`Table ${table.schema}.${table.name} not found (or not visible to this user)`);
    if (!this.schemas.includes(table.schema)) throw notFound();
    const found = await this.introspect(async (client) => {
      const info = (await client.query(DESCRIBE_TABLE_SQL, [ref.schema, ref.name])).rows[0];
      if (!info) return undefined;
      const local = LOCAL_TYPES.has(String(info.table_type));
      const access = (await client.query(local ? LOCAL_ACCESS_SQL : SCHEMA_ACCESS_SQL, local ? [ref.schema, ref.name] : [ref.schema])).rows[0];
      if (access?.usage !== true) return undefined;
      const columns = (await client.query(DESCRIBE_COLUMNS_SQL, [ref.schema, ref.name])).rows;
      if (!local || access.can_select === true) return { info, columns };
      // No table-level SELECT: only the columns granted one by one, if any.
      const granted = await client
        .query(tableColumnGrantsSql, [ref.schema, ref.name])
        .then((r) => new Set(r.rows.map((row) => String(row.column_name))))
        .catch(() => new Set<string>());
      return granted.size === 0 ? undefined : { info, columns: columns.filter((c) => granted.has(String(c.column_name))) };
    }, deadline);
    if (!found || found.columns.length === 0) throw notFound();
    return {
      table: ref,
      kind: tableKind(found.info.table_type),
      description: textOrNull(found.info.remarks),
      columns: found.columns.map((row) => ({
        name: String(row.column_name),
        type: columnType(row),
        nullable: row.is_nullable !== 'NO',
        defaultValue: textOrNull(row.column_default),
        comment: textOrNull(row.remarks),
      })),
    };
  }

  private async introspect<T>(body: (client: pg.Client) => Promise<T>, { timeoutMs, signal }: IntrospectionDeadline = { timeoutMs: INTROSPECTION_TIMEOUT_MS }): Promise<T> {
    try {
      return await this.session.run(timeoutMs, signal, (client) => readPgWithinDefaultBudget(client, () => body(client)));
    } catch (error) {
      throw wrapQueryError(error, this.session.secrets, this.session.serverLimitMs(Math.ceil(timeoutMs)));
    }
  }

  /** The onboarding drafter's catalog over listTables and describeTable: the configured schemas of settings.database. */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot> {
    return introspectionSnapshot(this, { engine: 'redshift', database: this.database }, options);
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
  { id: 'readOnly', label: 'Read-only user' },
] as const;

const SESSION_SQL = 'SELECT 1 AS ok, current_user AS "user", current_database() AS database, version() AS version';

// pg_user: usesuper is CREATEUSER (a superuser), usecreatedb is CREATEDB.
const USER_SQL = `SELECT usesuper AS superuser, usecreatedb AS create_db,
       has_database_privilege(current_database(), 'CREATE') AS db_create,
       has_database_privilege(current_database(), 'TEMP') AS db_temp
FROM pg_catalog.pg_user WHERE usename = current_user`;

// One privilege per has_table_privilege call: Redshift takes no list, and has no TRUNCATE privilege to check.
const writableTablesSql = (n: number) => `SELECT n.nspname AS schema, c.relname AS name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN (${placeholders(n)}) AND c.relkind IN ('r', 'v')
  AND has_schema_privilege(n.nspname, 'USAGE')
  AND (${['INSERT', 'UPDATE', 'DELETE', 'DROP']
    .map((p) => `has_table_privilege(quote_ident(n.nspname) || '.' || quote_ident(c.relname), '${p}')`)
    .join('\n       OR ')})
ORDER BY 1, 2`;

// Schema-level ALTER and DROP let a user change or drop others' tables in the schema (has_schema_privilege takes both, per the AWS docs).
const schemaPrivilegesSql = (n: number) => `SELECT nspname AS schema, has_schema_privilege(nspname, 'CREATE') AS can_create,
       has_schema_privilege(nspname, 'ALTER') AS can_alter, has_schema_privilege(nspname, 'DROP') AS can_drop
FROM pg_catalog.pg_namespace
WHERE nspname IN (${placeholders(n)})
ORDER BY 1`;

const READ_ONLY_NOTE =
  "query.new doesn't run Redshift queries in read-only transactions yet: the grants checked here are the only server-side layer, so they must stay read-only.";

function listSome(items: string[]): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} and ${items.length - MAX_LISTED} more` : shown;
}

const q = (name: string) => DIALECTS.redshift.quoteIdentifier(name);

async function testConnection(
  settings: RedshiftSettings,
  secrets: Record<string, string>,
  timeoutMs: number,
  createClient: PgClientFactory,
  hosts: PgHostAccess,
): Promise<ConnectionTestResult> {
  const checks = new CheckList(CHECKS);
  const deadline = Date.now() + timeoutMs;
  const timedOut = `Timed out: the test stops after ${formatSeconds(timeoutMs)}.`;

  const password = secrets.password;
  if (!password) {
    checks.set('secret', 'fail', `The secret "${settings.auth.secretRef}" is empty or could not be read.`);
    return checks.result();
  }
  if (settings.ssl.caRef && !secrets.ca) {
    checks.set('secret', 'fail', `The secret "${settings.ssl.caRef}" (the CA certificate) is empty or could not be read.`);
    return checks.result();
  }
  checks.set('secret', 'pass', `Read ${[settings.auth.secretRef, settings.ssl.caRef].filter(Boolean).join(' and ')}.`);
  const secretValues = [password, secrets.ca].filter((s): s is string => Boolean(s));
  const redact = (text: string) => redactSecrets(text, secretValues);

  const connectTimeoutMs = Math.max(1, Math.min(DEFAULT_CONNECT_TIMEOUT_MS, deadline - Date.now()));
  const connecting = openSession(settings, secrets, connectTimeoutMs, createClient, hosts);
  let session: RedshiftSession;
  try {
    session = await beforeDeadline(connecting, deadline);
  } catch (error) {
    // A sign-in that completes after the deadline is closed, not leaked.
    if (error instanceof DeadlineError) connecting.then((late) => late.close()).catch(() => {});
    checks.set('connect', 'fail', describeRedshiftConnectError(error, settings, connectTimeoutMs, secretValues));
    return checks.result();
  }
  // Signed in once the connection is open: a full WLM queue can hold even SELECT 1, and that is the query's failure, not sign-in's.
  checks.set('connect', 'pass', `Signed in to ${settings.host}:${settings.port}/${settings.database} as ${settings.user}.`);
  const run = <T>(body: (client: pg.Client) => Promise<T>) =>
    beforeDeadline(session.run(Math.max(1, deadline - Date.now()), undefined, (client) => readPgWithinDefaultBudget(client, () => body(client))), deadline);
  const schemas = settings.schemas;
  const n = schemas.length;

  try {
    let row: Record<string, unknown>;
    try {
      [row] = (await run((client) => client.query(SESSION_SQL))).rows;
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      checks.set('query', 'fail', `SELECT 1 failed: ${redact(error instanceof Error ? error.message : String(error))}`);
      return checks.result();
    }
    const user = String(row.user);
    const version = String(row.version);
    const redshift = /Redshift [\d.]+/.exec(version)?.[0];
    checks.set('query', 'pass', `SELECT 1 ran as ${user} on ${String(row.database)}: ${redshift ?? (/^\S+ [\d.]+/.exec(version)?.[0] ?? version)}.`, {
      notes: redshift ? [] : ["The server's version() doesn't mention Redshift: check this is a Redshift endpoint."],
    });

    const visible = new Set((await run((client) => client.query(usableSchemasSql(n), schemas))).rows.map((r) => String(r.schema)));
    const missing = schemas.filter((s) => !visible.has(s));
    if (missing.length === 0) {
      checks.set('schemas', 'pass', `${user} can use ${listSome(schemas)}.`);
    } else {
      checks.set('schemas', 'fail', `Missing, or ${user} has no USAGE on: ${listSome(missing)}. Names are case-sensitive.`, {
        fix: missing.map((s) => `GRANT USAGE ON SCHEMA ${q(s)} TO ${q(user)};`).join('\n'),
      });
    }

    const { account, writable, schemaPrivileges } = await run(async (client) => ({
      account: (await client.query(USER_SQL)).rows[0] as Record<string, unknown> | undefined,
      writable: (await client.query(writableTablesSql(n), schemas)).rows.map((r) => ({ schema: String(r.schema), name: String(r.name) })),
      schemaPrivileges: (await client.query(schemaPrivilegesSql(n), schemas)).rows,
    }));
    const createSchemas = schemaPrivileges.filter((r) => r.can_create === true).map((r) => String(r.schema));
    const alterDropSchemas = schemaPrivileges
      .map((r) => ({ schema: String(r.schema), held: [r.can_alter === true && 'ALTER', r.can_drop === true && 'DROP'].filter((p): p is string => Boolean(p)) }))
      .filter((r) => r.held.length > 0);
    const problems: string[] = [];
    const fix: string[] = [];
    const flags = [account?.superuser === true && ['is a superuser', 'NOCREATEUSER'], account?.create_db === true && ['can create databases', 'NOCREATEDB']].filter(
      (f): f is string[] => Array.isArray(f),
    );
    if (flags.length > 0) {
      problems.push(...flags.map(([what]) => what));
      fix.push(`ALTER USER ${q(user)} ${flags.map(([, flag]) => flag).join(' ')};`);
    }
    if (writable.length > 0) {
      const names = writable.map((t) => `${t.schema}.${t.name}`);
      problems.push(`can write to or drop ${names.length} table${names.length === 1 ? '' : 's'} (${listSome(names)})`);
      for (const schema of new Set(writable.map((t) => t.schema))) {
        fix.push(`REVOKE INSERT, UPDATE, DELETE, DROP ON ALL TABLES IN SCHEMA ${q(schema)} FROM ${q(user)};`);
      }
      fix.push('-- A grant through a group, a role or PUBLIC is revoked there; a table the user owns needs another owner.');
    }
    if (createSchemas.length > 0) {
      problems.push(`can create objects in schema ${listSome(createSchemas)}`);
      for (const schema of createSchemas) fix.push(`REVOKE CREATE ON SCHEMA ${q(schema)} FROM ${q(user)};`);
      // PUBLIC has CREATE on schema public by default.
      if (createSchemas.includes('public')) fix.push('REVOKE CREATE ON SCHEMA public FROM PUBLIC;');
    }
    if (alterDropSchemas.length > 0) {
      problems.push(`can alter or drop tables in schema ${listSome(alterDropSchemas.map((s) => s.schema))}`);
      for (const { schema, held } of alterDropSchemas) fix.push(`REVOKE ${held.join(', ')} ON SCHEMA ${q(schema)} FROM ${q(user)};`);
    }
    const database = q(String(row.database));
    if (account?.db_create === true) {
      problems.push('can create schemas in the database');
      fix.push(`REVOKE CREATE ON DATABASE ${database} FROM ${q(user)};`);
    }
    const notes = [READ_ONLY_NOTE];
    if (account?.db_temp === true) {
      // Every user has TEMP through PUBLIC by default, and Spectrum needs it: not a failure.
      notes.push(
        `${user} can create temporary tables (TEMP on ${database}, which every user has through PUBLIC by default). Queries from here can't: the read-only guard refuses CREATE and SELECT INTO before they reach the cluster. Keep TEMP: Redshift Spectrum queries need it, and revoking it from PUBLIC would also stop other users' temporary-table work (dbt incremental models, ETL).`,
      );
    }
    if (problems.length > 0) {
      checks.set('readOnly', 'fail', `${user} ${problems.join('; ')}. Use a user with only USAGE and SELECT.`, { notes, fix: fix.join('\n') });
    } else {
      checks.set('readOnly', 'pass', `${user} can't change data in ${listSome(schemas)} or create objects.`, { notes });
    }
  } catch (error) {
    const step = checks.firstUnset();
    if (step) checks.set(step, 'fail', error instanceof DeadlineError ? timedOut : redact(error instanceof Error ? error.message : String(error)));
  } finally {
    await session.close().catch(() => {});
  }
  return checks.result();
}

// ---------------------------------------------------------------------------
// The adapter

export interface RedshiftAdapterOptions {
  /** Stand-in for pg.Client (tests). */
  createClient?: PgClientFactory;
  /** Past the statement_timeout, how long before the client cancels the query itself. */
  timeoutGraceMs?: number;
  /** Resolves and checks hosts against the host policy (tests swap the resolver). */
  hostGuard?: HostGuard;
}

async function openSession(
  settings: RedshiftSettings,
  secrets: Record<string, string>,
  connectTimeoutMs: number,
  createClient: PgClientFactory,
  hosts: PgHostAccess,
  graceMs?: number,
): Promise<RedshiftSession> {
  if (!secrets.password) throw new Error(`No password: the secret "${settings.auth.secretRef}" is empty or could not be read.`);
  // Without it, verify-full would check against the system CAs and fail on the certificate, not the missing secret.
  if (settings.ssl.caRef && !secrets.ca) throw new Error(`No CA certificate: the secret "${settings.ssl.caRef}" is empty or could not be read.`);
  const config = pgClientConfig({
    host: settings.host,
    port: settings.port,
    database: settings.database,
    user: settings.user,
    password: secrets.password,
    ssl: { mode: settings.ssl.mode, ca: secrets.ca },
    connectTimeoutMs,
    lookup: await checkPgHost(settings.host, hosts),
  });
  const client = await connectPgClient(config, createClient);
  return new RedshiftSession(client, {
    cancelBackend: pgCancelBackend(config, createClient),
    graceMs,
    secrets: [secrets.password, secrets.ca].filter((s): s is string => Boolean(s)),
  });
}

export function createRedshiftAdapter(options: RedshiftAdapterOptions = {}): WarehouseAdapter<RedshiftSettings> {
  const createClient = options.createClient ?? defaultPgClientFactory;
  return {
    type: 'redshift',
    label: 'Amazon Redshift',
    dialect: 'redshift',
    settingsSchema: redshiftConnection.settingsSchema,
    secretRefs: redshiftConnection.secretRefs,
    host: redshiftConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      const connectTimeoutMs = connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const secretValues = [secrets.password, secrets.ca].filter((s): s is string => Boolean(s));
      const hosts = pgHostAccess(options.hostGuard, connectOptions.hostPolicy);
      let session: RedshiftSession;
      try {
        session = await openSession(settings, secrets, connectTimeoutMs, createClient, hosts, options.timeoutGraceMs);
      } catch (error) {
        throw new Error(describeRedshiftConnectError(error, settings, connectTimeoutMs, secretValues), { cause: error });
      }
      return new RedshiftClient(session, settings.schemas, settings.database);
    },
    test: (settings, secrets, testOptions = {}) =>
      testConnection(settings, secrets, testOptions.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, createClient, pgHostAccess(options.hostGuard, testOptions.hostPolicy)),
    // SQLSTATEs arrive through pg as from Postgres; 57014 (statement_timeout or a cancel) is wrapped as a timeout.
    errorCode: pgErrorCode,
    isInputError: isPgInputError,
    form: redshiftForm,
    setupGuide: redshiftSetupGuide,
    // A LIMIT in the SQL (row-limit.ts); no BEGIN READ ONLY (see the top of this file).
    capabilities: { semanticViews: false, dryRun: false, serverRowLimit: false, readOnlySession: false, bytesUsage: false },
    binds: ['dollar'],
  };
}

export const redshiftAdapter = createRedshiftAdapter();
