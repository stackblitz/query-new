import type { z } from 'zod';
import type { HostPolicy } from '@/lib/net/host-policy';
import type { WarehouseMetadata } from '@/lib/onboarding/types';
import type { SemanticRole } from '@/types';

// The shape every database adapter implements (W.1). Snowflake's
// adapter (adapters/snowflake.ts) wraps adapters/snowflake/*, which the app's
// tools still call directly until they route through connections;
// connections in org.yaml (W.6), the agent tools (W.9) and the settings UI
// (W.10) build on it. Adapters are pure: secrets arrive resolved, and nothing
// here reads org config or the environment.

/** Engines with an adapter under src/lib/warehouse/adapters. */
import type { ConnectionType } from './settings/spec';
import type { ConnectionFormDefinition } from './forms/form';

export type { ConnectionType };

/**
 * SQL dialects the read-only guard and the row-limit helper understand (dialects.ts).
 */
export type SqlDialect = 'postgres' | 'redshift' | 'bigquery' | 'databricks' | 'clickhouse' | 'duckdb' | 'sqlite' | 'mysql' | 'mariadb' | 'snowflake';

/**
 * How SQL marks a bind parameter: `?` (question), `$1` (dollar), `@name`
 * (at-name), `:name` (colon-name) or `{name:Type}` (brace-typed). Positional
 * styles take QueryParams as an array, named ones as an object.
 */
export type BindStyle = 'question' | 'dollar' | 'at-name' | 'colon-name' | 'brace-typed';

/** What the warehouse queries are for. */
export type WarehousePurpose =
  /** An agent run: chat, the workflow builder, certification, MCP, Slack. */
  | 'agent-run'
  /** A CSV download of a query from a session. */
  | 'download'
  /** Re-running a chat artifact's SQL after a user edited it. */
  | 'artifact-query'
  /** A workflow app running one of its saved queries. */
  | 'workflow-app'
  /** Re-running a dashboard's widget queries. */
  | 'dashboard-refresh'
  /** The scheduler running a scheduled query. */
  | 'scheduled-query'
  /** An in-app eval run grading a case: its trusted reference queries (src/lib/evals/runner.ts). */
  | 'eval'
  /** The onboarding drafter reading warehouse metadata, started by an admin. */
  | 'onboarding';

/** What an engine does beyond the interface, for callers that adapt to it (prompts, dashboards, the settings UI). */
export interface AdapterCapabilities {
  /** Semantic views: listed as SEMANTIC_VIEW and queried through SEMANTIC_VIEW() (Snowflake). */
  semanticViews: boolean;
  /** A query's cost can be estimated before it runs, free (BigQuery's dry run). */
  dryRun: boolean;
  /** runQuery caps rows through the engine or its protocol (a cursor, a page size, row_limit), never by rewriting the SQL. */
  serverRowLimit: boolean;
  /** Every query runs in a session or transaction the engine itself holds read-only (BEGIN READ ONLY, readonly=1). */
  readOnlySession: boolean;
  /** runQuery's usage reports bytes (bytesProcessed or bytesBilled). */
  bytesUsage: boolean;
}

/** What the onboarding drafter reads: schemas, tables, columns, semantic views and their low-cardinality value sets. */
export type CatalogSnapshot = WarehouseMetadata;

export interface CatalogSnapshotOptions {
  /** Schemas whose columns are not read (personal dbt schemas, sandboxes). Their tables are still listed. */
  skipColumnsOf?: (schema: string) => boolean;
  /** Schemas whose tables are described first (the likely answer surface), so a budget that runs out leaves the others without columns. Snowflake's reads every column in one statement and ignores it. */
  describeFirst?: (schema: string) => boolean;
  onProgress?: (message: string) => void;
}

/** A value that survives JSON.stringify unchanged: what every adapter returns in rows. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A bind value. Adapters say which shape (positional or named) their engine takes. */
export type QueryParamValue = string | number | boolean | null | (string | number)[];
export type QueryParams = QueryParamValue[] | Record<string, QueryParamValue>;

export interface RunQueryOptions {
  /** At most this many rows come back; `truncated` says whether the query had more. */
  maxRows: number;
  /**
   * At most about this many bytes of result are read (result-size.ts): past
   * them the adapter stops reading and the call rejects with
   * ResultTooLargeError. Default DEFAULT_RESULT_MAX_BYTES.
   */
  maxBytes?: number;
  /** The query is cancelled (and the call rejects) after this long. */
  timeoutMs: number;
  params?: QueryParams;
  signal?: AbortSignal;
}

export interface QueryUsage {
  durationMs: number;
  /** Engines that report scanned or billed bytes (BigQuery, ClickHouse): AdapterCapabilities.bytesUsage. */
  bytesProcessed?: number;
  bytesBilled?: number;
  rowsRead?: number;
}

export interface QueryResult {
  /**
   * Unique names, from dedupeColumnNames (normalize.ts): a repeated name
   * (`SELECT a.id, b.id`) comes back as id, id_2, ... so no value is lost.
   */
  columns: string[];
  /**
   * One object per row, keyed by `columns`, built positionally (the i-th
   * value under columns[i]), never from a driver's name-keyed row, which
   * keeps only one of two same-named columns. JSON-safe values (normalize.ts):
   * no BigInt, Date, Buffer or driver wrapper objects.
   */
  rows: Record<string, JsonValue>[];
  truncated: boolean;
  usage: QueryUsage;
}

/** SEMANTIC_VIEW: Snowflake's, queried through SEMANTIC_VIEW(), not SELECT ... FROM. */
export type TableKind = 'TABLE' | 'VIEW' | 'MATERIALIZED_VIEW' | 'FOREIGN_TABLE' | 'EXTERNAL_TABLE' | 'SEMANTIC_VIEW' | 'OTHER';

export interface TableRef {
  /** Database, project or catalog, for engines with three-part names. */
  catalog?: string;
  schema: string;
  name: string;
}

export interface TableInfo extends TableRef {
  kind: TableKind;
  /** The engine's own name for the kind, which `kind` can drop: Snowflake's MATERIALIZED VIEW, DYNAMIC TABLE (OTHER). */
  engineKind?: string;
  /** The engine's estimate; null when unknown (never analysed, or a view). */
  rowEstimate?: number | null;
  /** The table's comment or description. */
  description?: string | null;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  defaultValue?: string | null;
  comment?: string | null;
  /** Semantic views only: the SEMANTIC_VIEW() clause the column belongs in. */
  semanticRole?: SemanticRole;
  /** Semantic views only: the logical table the dimension, metric or fact is defined on. */
  logicalTable?: string;
}

export interface TableDescription {
  table: TableRef;
  kind?: TableKind;
  description?: string | null;
  columns: ColumnInfo[];
  /** The exact row count, when the caller asked for one and the engine counted it (Snowflake's describeTable, `rowCount`). */
  rowCount?: number;
}

/**
 * A schema (dataset, database) of the connection's own database, project or
 * catalog that the user can see, configured or not: what Settings → Databases'
 * Choose data step offers and checks a pick against.
 */
export interface SchemaInfo {
  /** Database, project or catalog, for engines with three-part names. */
  catalog?: string;
  name: string;
  /** Tables, views and the other kinds listTables lists in it that the user can read. */
  tableCount: number;
  /** Set when the engine stopped listing the schema's objects before the end: it has at least tableCount. */
  tableCountIsLowerBound?: true;
}

/** listSchemas' answer. */
export interface SchemaList {
  /** In name order. */
  schemas: SchemaInfo[];
  /** False when the engine stopped listing schemas before the end: one missing from `schemas` may still exist. */
  complete: boolean;
}

export interface ListTablesFilter {
  /** Only these schemas (datasets, databases); the adapter's configured scope applies either way. */
  schemas?: string[];
  /** SQL LIKE pattern, case-insensitive, matched against the name or the description (filterTables). */
  pattern?: string;
}

/** A catalog lookup's limits, as runQuery's: cancelled at timeoutMs or when the signal aborts. Without one, the adapter's own bound. */
export type IntrospectionDeadline = Pick<RunQueryOptions, 'timeoutMs' | 'signal'>;

/** An open connection. Callers close it; pooling is W.6's job. */
export interface WarehouseClient {
  runQuery(sql: string, options: RunQueryOptions): Promise<QueryResult>;
  /** Its adapter's errorCode (WarehouseAdapter.errorCode): what a failed query on this engine is logged as. */
  errorCode(error: unknown): string;
  listTables(filter?: ListTablesFilter, deadline?: IntrospectionDeadline): Promise<TableInfo[]>;
  /**
   * Every schema the user can see in the configured database, project or catalog, the configured
   * schemas or not, in name order; `complete: false` when the engine stopped listing before the end
   * (Snowflake past its SHOW cap), so the list may be partial. Unlike listTables, not limited to the
   * configured schemas; never another database's. Catalog reads only: no rows.
   */
  listSchemas(deadline?: IntrospectionDeadline): Promise<SchemaList>;
  describeTable(table: TableRef, deadline?: IntrospectionDeadline): Promise<TableDescription>;
  /** The onboarding drafter's catalog, within its own query and time budget: Snowflake's over SHOW and INFORMATION_SCHEMA, the others' over listTables and describeTable (snapshot.ts). */
  snapshot(options?: CatalogSnapshotOptions): Promise<CatalogSnapshot>;
  /** False once its session has dropped (a server idle timeout, a pooler disconnect): every later call would fail. Engines without a long-lived session leave it out. */
  isOpen?(): boolean;
  /**
   * Checks the sign-in and that the engine is reachable without starting compute: /api/health's
   * check, for engines where any query starts or bills compute but an API call doesn't.
   * Without it, the check is `SELECT 1`.
   */
  ping?(deadline: IntrospectionDeadline): Promise<void>;
  close(): Promise<void>;
}

export type CheckStatus = 'pass' | 'fail' | 'unknown';

export interface ConnectionCheck {
  id: string;
  label: string;
  status: CheckStatus;
  /** Plain words, never a secret value. */
  message: string;
  /** Worth knowing, but not a failure. */
  notes?: string[];
  /** How to fix a failure: usually SQL for the customer's DBA. */
  fix?: string;
}

export interface ConnectionTestResult {
  /** No check failed ('unknown' doesn't fail the test). */
  ok: boolean;
  checks: ConnectionCheck[];
}

export interface ConnectOptions {
  connectTimeoutMs?: number;
  /** Which hosts the connection may reach: hostPolicyForOrg(orgId). Unset = TENANT_HOST_POLICY (no private networks). */
  hostPolicy?: HostPolicy;
}

export interface TestOptions {
  /** For the whole test, sign-in included. */
  timeoutMs?: number;
  /** As for ConnectOptions. */
  hostPolicy?: HostPolicy;
}

export interface WarehouseAdapter<Settings, Client extends WarehouseClient = WarehouseClient> {
  readonly type: ConnectionType;
  /** Display name, e.g. "PostgreSQL". */
  readonly label: string;
  readonly dialect: SqlDialect;
  /** The connection's settings as org.yaml will hold them (W.6), secrets as `secret:` references. */
  readonly settingsSchema: z.ZodType<Settings>;
  /** The secret references in `settings` by role, e.g. { password: 'secret:DB_PASSWORD' }. */
  secretRefs(settings: Settings): Record<string, string>;
  /** The host `settings` connect to, for hostNameRefusal when they are saved; null when the engine's endpoint is fixed. */
  host(settings: Settings): string | null;
  /** Opens a connection. `secrets` holds the resolved values of secretRefs(settings), by the same keys. */
  connect(settings: Settings, secrets: Record<string, string>, options?: ConnectOptions): Promise<Client>;
  /** Settings → Databases "Test connection": the engine's checks, in order. */
  test(settings: Settings, secrets: Record<string, string>, options?: TestOptions): Promise<ConnectionTestResult>;
  /** What a failed query is logged as: a SQLSTATE or engine code, never the message (it can quote literals). */
  errorCode(error: unknown): string;
  /** Whether a failure is the SQL's fault (the agent should fix and retry) rather than the engine's or the network's. */
  isInputError(error: unknown): boolean;
  /** Settings → Databases' form for these settings (W.10); ./forms has every engine's without the drivers. */
  readonly form: ConnectionFormDefinition;
  /** Markdown with the SQL a DBA runs to create a read-only user for these settings. */
  setupGuide(settings: Partial<Settings>): string;
  readonly capabilities: AdapterCapabilities;
  /** The bind styles runQuery's `params` take, the preferred one first. */
  readonly binds: readonly BindStyle[];
}
