import type snowflake from 'snowflake-sdk';
import { connectionLoginSecrets, createConnection as defaultCreateConnection, destroyConnection, executeQuery, statementTimeout, statementTimeoutParameters, statementTimeoutSecondsParameters } from '@/lib/warehouse/adapters/snowflake/connection';
import { describeTable, listSchemas, listTablesChecked, type DescribableObjectType, type ResolvedObject, type SnowflakeColumnInfo, type SnowflakeTableInfo } from '@/lib/warehouse/adapters/snowflake/queries';
import { isQueryInputError, queryErrorCode } from '@/lib/warehouse/query-errors';
import { resolveWarehouse, warehouseSectionCredentials, WarehouseConnectionError, type ChosenConnection, type WarehouseContext } from '@/lib/warehouse/adapters/snowflake/resolve';
import { CONNECTION_TEST_TIMEOUT_MS, defaultConnectionTestDeps, testWarehouseConnection } from '@/lib/warehouse/adapters/snowflake/test-connection';
import type { DecryptedCredentials } from '@/types';
import { collectWarehouseMetadata, STATEMENT_TIMEOUT_SECONDS, type MetadataQuery } from '@/lib/onboarding/collect';
import { redactSecrets } from '../checks';
import { DIALECTS } from '../dialects';
import { QueryTimeoutError } from '../errors';
import { dedupeColumnNames, decimalToJson, int64ToJson, toJsonSafe } from '../normalize';
import { assertReadOnlySql } from '../read-only';
import { ResultBudget } from '../result-size';
import { applyRowLimit } from '../row-limit';
import type {
  CatalogSnapshot,
  CatalogSnapshotOptions,
  ColumnInfo,
  JsonValue,
  IntrospectionDeadline,
  ListTablesFilter,
  QueryParams,
  QueryResult,
  RunQueryOptions,
  SchemaList,
  TableDescription,
  TableInfo,
  TableKind,
  TableRef,
  WarehouseAdapter,
  WarehouseClient,
} from '../types';
import { snowflakeConnection, type SnowflakeSettings } from '../settings/snowflake';
import { snowflakeForm } from '../forms/snowflake';
import { snowflakeSetupGuide } from '../guides/snowflake';

// Snowflake behind the adapter interface (W.1), over the code the
// app runs today: the same login (snowflake/connection.ts), the shared read-only
// guard and row cap (../read-only.ts, ../row-limit.ts), SHOW-based
// introspection (listTables, describeTable) and grant-walk "Test connection"
// (snowflake/test-connection.ts). The app's Snowflake callers hold a
// SnowflakeClient (pooledSnowflakeClient over resolveWarehouse's pooled
// connection) and query through its runQuery, listTables and describeTable.
//
// What differs from snowflake/queries.ts's runQuery, as the interface asks:
// rows come positionally (rowMode 'array'), so `SELECT a.id, b.id` keeps both;
// NUMBER is exact (an integer above 2^53 stays a string instead of rounding);
// dates and times are the session-formatted text the app's JSON already shows;
// the query is cancelled at timeoutMs or on the signal.
//
// The endpoint is <account>.snowflakecomputing.com, built by the SDK, which
// accepts only a subdomain-shaped account: host() is null and the host policy
// doesn't apply (a PrivateLink account resolves to private addresses by design).

// ---------------------------------------------------------------------------
// Settings

export { SnowflakeSettingsSchema, type SnowflakeSettings } from '../settings/snowflake';

const { secretRefs } = snowflakeConnection;

/**
 * The login for `settings` with their secrets resolved, as resolveWarehouseCredentials
 * builds it. Throws WarehouseConnectionError, naming the reference, for an
 * empty secret or a private key that can't be read.
 */
export function snowflakeCredentials(settings: SnowflakeSettings, secrets: Record<string, string>): DecryptedCredentials {
  const refs = secretRefs(settings);
  for (const key of ['secret', 'passphrase'] as const) {
    if (refs[key] && !secrets[key]) throw new WarehouseConnectionError(`Warehouse connection: the secret "${refs[key]}" is empty or could not be read`);
  }
  return warehouseSectionCredentials(settings, secrets.secret, secrets.passphrase);
}

// ---------------------------------------------------------------------------
// Values

// The SQL types the SDK hands over as text: those runQuery's fetchAsString ['Number', 'Date'] covers
// (snowflake-sdk's MAP_SQL_TO_NATIVE), and TIME, which has no JS type and is always text (toValueFromTime).
// Every other type keeps SQL NULL as null.
const FETCHED_AS_STRING = new Set(['fixed', 'real', 'date', 'time', 'timestamp_ltz', 'timestamp_ntz', 'timestamp_tz']);

// Structured ARRAY, OBJECT and MAP: the SDK parses them itself, so fetchAsString doesn't reach their elements.
const STRUCTURED = new Set(['array', 'object', 'map']);

/**
 * A structured value with the SDK's dates and times inside it as the text their own toJSON() writes.
 * The SDK builds a TIMESTAMP element as a Date and a TIME element as a plain object of getters, each with an own
 * toJSON() giving the session-formatted text, as a scalar column of that type arrives (and as the SDK's name-keyed
 * rows' JSON showed them). toJsonSafe, shared by every adapter, would write the Date as ISO and the TIME as its fields.
 */
function withSdkTemporalText(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  // Own, not inherited: a Buffer's prototype toJSON writes { type, data }.
  const own = Object.hasOwn(value, 'toJSON') ? (value as { toJSON: unknown }).toJSON : undefined;
  if (typeof own === 'function') return own.call(value);
  if (Array.isArray(value)) return value.map(withSdkTemporalText);
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, withSdkTemporalText(v)]));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withSdkTemporalText(v)]));
}

/** Driver values as JSON (normalize.ts): NUMBER arrives as its exact text (fetchAsString), dates as the session's formatted text. */
export function snowflakeValueToJson(value: unknown, column: Pick<snowflake.Column, 'getType' | 'getScale'>): JsonValue {
  if (typeof value === 'string') {
    const type = column.getType();
    // As text, the SDK writes SQL NULL as 'NULL' (representNullAsStringNull, a process-wide setting
    // that defaults to true, so it can't be turned off for these connections alone); a number, date
    // or time is never that text.
    if (value === 'NULL' && FETCHED_AS_STRING.has(type)) return null;
    if (type === 'fixed') return column.getScale() > 0 ? decimalToJson(value) : int64ToJson(value);
    // FLOAT: a number when finite ('inf' and 'NaN' stay text, as JSON has neither).
    if (type === 'real') return Number.isFinite(Number(value)) ? Number(value) : value;
  }
  if (STRUCTURED.has(column.getType())) return toJsonSafe(withSdkTemporalText(value));
  return toJsonSafe(value);
}

// ---------------------------------------------------------------------------
// The client

/** Snowflake binds are positional (`?` or :1, :2, ...), and scalar: arrays only bind a bulk INSERT. */
function positionalBinds(params: QueryParams | undefined): snowflake.Bind[] | undefined {
  if (params === undefined) return undefined;
  if (!Array.isArray(params)) throw new Error('Snowflake takes positional parameters (? or :1, :2, ...) as an array, not named ones');
  return params.map((value, i) => {
    if (Array.isArray(value)) throw new Error(`Parameter ${i + 1}: Snowflake binds one value per parameter, not an array`);
    return value;
  });
}

/**
 * Runs `sql` and streams at most `fetchRows` rows of its result, as arrays
 * (rowMode 'array'). Rejects with QueryTimeoutError at `timeoutMs` or when
 * `signal` aborts, and cancels the statement on Snowflake. Snowflake stops it
 * itself shortly after (statementTimeoutParameters). Each row is counted
 * against `budget` as it arrives: past it the stream is dropped the same way
 * and the call rejects with ResultTooLargeError.
 */
function executeCapped(
  connection: snowflake.Connection,
  sql: string,
  { fetchRows, budget, binds, timeoutMs, signal }: { fetchRows: number; budget: ResultBudget; binds?: snowflake.Bind[]; timeoutMs: number; signal?: AbortSignal },
): Promise<{ columns: snowflake.Column[]; rows: unknown[][] }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let statement: snowflake.RowStatement | undefined;
    let stream: { destroy(): void } | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const stop = (error: unknown) =>
      settle(() => {
        reject(error);
        stream?.destroy();
        // Best effort: the statement may already have finished on Snowflake, or not be sent yet.
        try {
          statement?.cancel(() => {});
        } catch {
          // Nothing to cancel.
        }
      });
    // As connection.ts does it: the cause keeps the SDK's sqlState and code for queryErrorCode and isQueryInputError.
    const fail = (err: Error) => settle(() => reject(statementTimeout(err) ?? new Error(`Query execution failed: ${err.message}`, { cause: err })));
    const timer = setTimeout(() => stop(new QueryTimeoutError('timeout', timeoutMs)), timeoutMs);
    const onAbort = () => stop(new QueryTimeoutError('aborted', timeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });

    void statementTimeoutParameters(connection, timeoutMs).then((parameters) => {
      // Stopped while the session's limit was read: nothing is sent.
      if (settled) return;
      try {
        statement = connection.execute({
          sqlText: sql,
          binds,
          parameters,
          streamResult: true,
          rowMode: 'array',
          fetchAsString: ['Number', 'Date'],
          complete: (err, stmt) => {
            if (err) return fail(err);
            // The SDK calls this outside the promise: a throw here would leave it pending.
            try {
              const columns = stmt.getColumns() ?? [];
              const rows: unknown[][] = [];
              const rowStream = stmt.streamRows({ start: 0, end: fetchRows - 1 });
              stream = rowStream;
              rowStream
                .on('data', (row: unknown[]) => {
                  // The SDK has already parsed this row's chunk; counting here stops the next ones.
                  try {
                    budget.addRow(row);
                  } catch (error) {
                    return stop(error);
                  }
                  rows.push(row);
                })
                .on('error', fail)
                .on('end', () => settle(() => resolve({ columns, rows })));
            } catch (error) {
              fail(error instanceof Error ? error : new Error(String(error)));
            }
          },
        });
      } catch (error) {
        settle(() => reject(error));
      }
    });
  });
}

const TABLE_KINDS = new Set<TableKind>(['TABLE', 'VIEW', 'MATERIALIZED_VIEW', 'EXTERNAL_TABLE', 'SEMANTIC_VIEW']);

/** SHOW OBJECTS' kind (or SEMANTIC_VIEW, from mapListObjectsRows) as a TableKind. */
export function snowflakeTableKind(kind: string | undefined): TableKind {
  const upper = (kind ?? '').toUpperCase().replace(/ /g, '_');
  return TABLE_KINDS.has(upper as TableKind) ? (upper as TableKind) : 'OTHER';
}

/** A name exactly as Snowflake stores it (as listTables returns it), quoted: case kept. */
function quoteName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function toTableInfo(table: SnowflakeTableInfo): TableInfo {
  return {
    catalog: table.table_catalog,
    schema: table.table_schema,
    name: table.table_name,
    kind: snowflakeTableKind(table.object_type),
    engineKind: table.object_type,
    rowEstimate: table.row_count ?? null,
    description: table.description ?? null,
  };
}

const DESCRIBED_KINDS: Record<DescribableObjectType, TableKind> = { TABLE: 'TABLE', VIEW: 'VIEW', SEMANTIC_VIEW: 'SEMANTIC_VIEW' };

function toColumnInfo(column: SnowflakeColumnInfo): ColumnInfo {
  return {
    name: column.column_name,
    type: column.data_type,
    nullable: column.is_nullable,
    defaultValue: column.column_default ?? null,
    comment: column.comment ?? null,
    ...(column.semantic_role !== undefined && { semanticRole: column.semantic_role, logicalTable: column.logical_table }),
  };
}

/**
 * list_tables' filter: `sqlSchema` is its `schema` as the agent wrote it (`marts`, `PROD.MARTS`), resolved as
 * Snowflake resolves a name in SQL (unquoted parts upper-cased), where `schemas` are exact names.
 */
export interface SnowflakeListTablesFilter extends ListTablesFilter {
  sqlSchema?: string;
}

/** describe_table's table as the agent wrote it (`DIM_USERS`, `marts.dim_users`, `DB.SCHEMA.T`): a bare name is in the session's schema. */
export interface SqlTableName {
  sql: string;
}

/** `resolved`: the object the name found, so a bare name's schema is known. */
export type SqlTableDescription = Omit<TableDescription, 'table'> & { table: SqlTableName; resolved: ResolvedObject };

export interface DescribeTableOptions {
  /** Count the rows (SELECT COUNT(*)): TableDescription.rowCount. Never for a semantic view, and left out when the count fails. */
  rowCount?: boolean;
}

/**
 * A MetadataQuery over a Snowflake connection, each statement capped at
 * STATEMENT_TIMEOUT_SECONDS, or the session's lower limit. A
 * statement parameter, so a pooled connection's session is left as it was.
 * None when the session's value can't be read: the statement then has no
 * server-side cap, only the client's cancel 5s after STATEMENT_TIMEOUT_SECONDS.
 */
export function snowflakeMetadataQuery(connection: snowflake.Connection): MetadataQuery {
  return async (sql) => {
    const parameters = await statementTimeoutSecondsParameters(connection, STATEMENT_TIMEOUT_SECONDS);
    return new Promise((resolve, reject) => {
      let settled = false;
      const statement = connection.execute({
        sqlText: sql,
        ...(parameters && { parameters }),
        complete: (err, _stmt, rows) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(new Error(`Query execution failed: ${err.message}`));
          else resolve((rows as Record<string, unknown>[]) ?? []);
        },
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        statement.cancel();
        reject(new Error(`Query timed out after ${STATEMENT_TIMEOUT_SECONDS}s`));
      }, (STATEMENT_TIMEOUT_SECONDS + 5) * 1000);
    });
  };
}

export class SnowflakeClient implements WarehouseClient {
  /**
   * `pooled`: the caller keeps the connection (the pool in snowflake/session-connection.ts, the eval harness), so close() leaves it open.
   * `connectionId`: the org connection it is, when the caller knows (resolveRunClient).
   * `secrets`: the login's secret values (connect), taken out of the messages of the errors it throws, with
   * those the connection logged in with (connectionLoginSecrets): a pooled connection's too.
   */
  constructor(
    private readonly connection: snowflake.Connection,
    private readonly pooled = false,
    readonly connectionId?: string,
    private readonly secrets: readonly string[] = [],
  ) {}

  errorCode(error: unknown): string {
    return snowflakeErrorCode(error);
  }

  runQuery(sql: string, options: RunQueryOptions): Promise<QueryResult> {
    return this.redacted(this.runCapped(sql, options));
  }

  private async runCapped(sql: string, { maxRows, maxBytes, timeoutMs, params, signal }: RunQueryOptions): Promise<QueryResult> {
    // First: refused SQL must never reach Snowflake.
    const scan = assertReadOnlySql(sql, DIALECTS.snowflake);
    if (!Number.isInteger(maxRows) || maxRows < 1) throw new Error(`Invalid maxRows: ${maxRows}`);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`Invalid timeout: ${timeoutMs}`);
    const budget = new ResultBudget(maxBytes);
    const ms = Math.ceil(timeoutMs);
    if (signal?.aborted) throw new QueryTimeoutError('aborted', ms);
    const binds = positionalBinds(params);
    const started = Date.now();
    // One row past the cap tells whether there were more; a cap of the SQL's own, a larger one or one that
    // isn't a number (LIMIT ?), is kept and clamped by the stream (RowLimitSyntax.keepOwnCap).
    const { columns, rows } = await executeCapped(this.connection, applyRowLimit(sql, scan, DIALECTS.snowflake, maxRows + 1).sql, {
      fetchRows: maxRows + 1,
      budget,
      binds,
      timeoutMs: ms,
      signal,
    });
    const names = dedupeColumnNames(columns.map((c) => c.getName()));
    return {
      columns: names,
      rows: rows
        .slice(0, maxRows)
        .map((row) => Object.fromEntries(names.map((name, i) => [name, snowflakeValueToJson(row[i], columns[i])]))),
      truncated: rows.length > maxRows,
      usage: { durationMs: Date.now() - started },
    };
  }

  /** The connection's database when `schemas` is unset, as list_tables does; else each schema, by its exact name. With `sqlSchema`, that schema as SQL names it. */
  async listTables(filter: SnowflakeListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<TableInfo[]> {
    return (await this.listTablesChecked(filter, deadline)).tables;
  }

  /** listTables, plus why each scope's listing may be incomplete (queries.ts listTablesChecked), for list_tables to say. */
  listTablesChecked(filter: SnowflakeListTablesFilter = {}, deadline?: IntrospectionDeadline): Promise<{ tables: TableInfo[]; cut: string[] }> {
    return this.redacted(this.listEach(filter, deadline));
  }

  private async listEach({ schemas, pattern, sqlSchema }: SnowflakeListTablesFilter, deadline?: IntrospectionDeadline): Promise<{ tables: TableInfo[]; cut: string[] }> {
    const scopes = sqlSchema !== undefined ? [sqlSchema] : schemas ? schemas.map(quoteName) : [undefined];
    const lists = await Promise.all(scopes.map((scope) => listTablesChecked(this.connection, scope, pattern, deadline)));
    return { tables: lists.flatMap((list) => list.tables).map(toTableInfo), cut: lists.flatMap((list) => (list.cut === undefined ? [] : [list.cut])) };
  }

  /** The connection database's schemas, configured or not (queries.ts listSchemas). */
  listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList> {
    return this.redacted(listSchemas(this.connection, deadline));
  }

  /** By exact names; without a catalog, the schema is the connection database's. A SqlTableName as SQL names it (describe_table). */
  describeTable(table: TableRef, deadline?: IntrospectionDeadline, options?: DescribeTableOptions): Promise<TableDescription>;
  describeTable(table: SqlTableName, deadline?: IntrospectionDeadline, options?: DescribeTableOptions): Promise<SqlTableDescription>;
  describeTable(table: TableRef | SqlTableName, deadline?: IntrospectionDeadline, options: DescribeTableOptions = {}): Promise<SqlTableDescription | TableDescription> {
    return this.redacted(this.describeOne(table, deadline, options));
  }

  private async describeOne(table: TableRef | SqlTableName, deadline: IntrospectionDeadline | undefined, options: DescribeTableOptions): Promise<SqlTableDescription | TableDescription> {
    const fullName = 'sql' in table ? table.sql : [table.catalog, table.schema, table.name].filter((part): part is string => part !== undefined).map(quoteName).join('.');
    const { objectType, comment, columns, rowCount, resolved } = await describeTable(this.connection, fullName, options.rowCount, deadline);
    const described = { kind: DESCRIBED_KINDS[objectType], description: comment, columns: columns.map(toColumnInfo), ...(rowCount !== undefined && { rowCount }) };
    if ('sql' in table) return { table: { sql: table.sql }, ...described, resolved };
    return { table: { ...(table.catalog !== undefined && { catalog: table.catalog }), schema: table.schema, name: table.name }, ...described };
  }

  /** onboarding/collect.ts's metadata of the connection's current database, over SHOW and INFORMATION_SCHEMA. */
  snapshot(options: CatalogSnapshotOptions = {}): Promise<CatalogSnapshot> {
    return this.redacted(collectWarehouseMetadata(snowflakeMetadataQuery(this.connection), options));
  }

  /**
   * /api/health's check: SELECT 1, answered by cloud services without
   * resuming a warehouse, auto-resume or not. Sent as it is, with no statement
   * deadline: one would first read the session's STATEMENT_TIMEOUT_IN_SECONDS
   * (SHOW PARAMETERS). The caller bounds the wait.
   */
  async ping(): Promise<void> {
    await this.redacted(executeQuery(this.connection, 'SELECT 1'));
  }

  private redacted<T>(promise: Promise<T>): Promise<T> {
    return withoutSecrets(promise, this.connection, this.secrets);
  }

  close(): Promise<void> {
    return this.pooled ? Promise.resolve() : destroyConnection(this.connection);
  }
}

/**
 * A client over a connection the caller keeps: the pool's (connectWarehouse, resolveWarehouse)
 * or the eval harness's. close() leaves it open. Null stays null.
 */
export function pooledSnowflakeClient(connection: snowflake.Connection): SnowflakeClient;
export function pooledSnowflakeClient(connection: snowflake.Connection | null): SnowflakeClient | null;
export function pooledSnowflakeClient(connection: snowflake.Connection | null): SnowflakeClient | null {
  return connection && new SnowflakeClient(connection, true);
}

/**
 * pooledSnowflakeClient(resolveWarehouse(ctx)) for an agent run, carrying the
 * id of the connection that was selected for it: the run records that id on the
 * SQL it saves, so replay runs where the run did, even if the default changes.
 * Null, and nothing logged, when the default is another engine: the run's SQL
 * tools reach it through its adapter (RunConnections).
 */
export async function resolveRunClient(ctx: WarehouseContext): Promise<SnowflakeClient | null> {
  const chosen: ChosenConnection = {};
  const connection = await resolveWarehouse(ctx, undefined, chosen, { quietOtherEngine: true });
  return connection && new SnowflakeClient(connection, true, chosen.id);
}

// ---------------------------------------------------------------------------
// Errors

/**
 * `error` with `secrets` taken out of its message, as the other adapters' errors
 * are (redactSecrets). The same error, so its class and its cause (the SDK's
 * error, for the error code and input-error rule) are kept.
 */
export function redactError(error: unknown, secrets: readonly string[]): unknown {
  if (error instanceof Error) {
    error.message = redactSecrets(error.message, secrets);
    // The stack begins with the message as it was thrown.
    if (error.stack) error.stack = redactSecrets(error.stack, secrets);
  }
  return error;
}

/** `promise`, its error without `secrets` and those `connection` logged in with (connectionLoginSecrets). */
function withoutSecrets<T>(promise: Promise<T>, connection: snowflake.Connection, secrets: readonly string[]): Promise<T> {
  return promise.catch((error: unknown) => {
    throw redactError(error, [...secrets, ...connectionLoginSecrets(connection)]);
  });
}

/** What a failed query is logged as: queryErrorCode's SQLSTATE or SDK code, or 'timeout'. */
export function snowflakeErrorCode(error: unknown): string {
  return error instanceof QueryTimeoutError ? 'timeout' : queryErrorCode(error);
}

/** isQueryInputError: refused, SQLSTATE class 22, 42 or 0A, or a missing database or schema (02000). A timeout is not the SQL's fault. */
export function isSnowflakeInputError(error: unknown): boolean {
  return !(error instanceof QueryTimeoutError) && isQueryInputError(error);
}

// ---------------------------------------------------------------------------
// The adapter

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

export interface SnowflakeAdapterOptions {
  /** Stand-in for snowflake/connection.ts's createConnection (tests). */
  createConnection?: typeof defaultCreateConnection;
}

export function createSnowflakeAdapter(options: SnowflakeAdapterOptions = {}): WarehouseAdapter<SnowflakeSettings> {
  const createConnection = options.createConnection ?? defaultCreateConnection;
  return {
    type: 'snowflake',
    label: 'Snowflake',
    dialect: 'snowflake',
    settingsSchema: snowflakeConnection.settingsSchema,
    secretRefs,
    host: snowflakeConnection.host,
    async connect(settings, secrets, connectOptions = {}) {
      const credentials = snowflakeCredentials(settings, secrets);
      const secretValues = [secrets.secret, secrets.passphrase, credentials.privateKey].filter((s): s is string => Boolean(s));
      // Per HTTP request, as for Test connection: the SDK's default is minutes.
      const connection = await createConnection(credentials, { timeout: connectOptions.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS }).catch((error: unknown) => {
        throw redactError(error, secretValues);
      });
      return new SnowflakeClient(connection, false, undefined, secretValues);
    },
    test: (settings, secrets, testOptions = {}) =>
      // No org: the credentials come from `secrets`, so nothing resolves a reference or reads the env.
      testWarehouseConnection({ type: 'snowflake', ...settings }, '', {
        ...defaultConnectionTestDeps,
        resolveCredentials: async (section) => snowflakeCredentials(section, secrets),
        connect: (credentials) => createConnection(credentials, { timeout: CONNECTION_TEST_TIMEOUT_MS }),
        timeoutMs: testOptions.timeoutMs ?? defaultConnectionTestDeps.timeoutMs,
        // A caller's timeoutMs is for the whole test (types.ts): the grant walk gets what's left of it.
        readOnlyWithinTimeout: testOptions.timeoutMs !== undefined,
      }),
    errorCode: snowflakeErrorCode,
    isInputError: isSnowflakeInputError,
    form: snowflakeForm,
    setupGuide: snowflakeSetupGuide,
    // The role's grants are the boundary (no read-only session); LIMIT appended, then the stream stops at the cap.
    capabilities: { semanticViews: true, dryRun: false, serverRowLimit: false, readOnlySession: false, bytesUsage: false },
    binds: ['question'],
  };
}

export const snowflakeAdapter = createSnowflakeAdapter();
