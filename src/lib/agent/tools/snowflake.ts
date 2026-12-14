import { z } from 'zod';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { TableRef, WarehouseClient } from '@/lib/warehouse/types';
import type { SemanticRole } from '@/types';
import type { SemanticYaml } from '@/lib/org-config/schema';
import { withQueryLog, type QueryLogContext } from '@/lib/warehouse/query-log';
import type { QueryDeadline } from '@/lib/warehouse/deadlines';
import { ObjectNameError } from '@/lib/warehouse/errors';
import { TableAccessRefusedError, tableAccessVerdict, tableNameVerdict, type TableAccessPolicy } from '@/lib/warehouse/table-access';
import { toColumnar } from './tabular';
import { RUN_SQL_TOOL } from '../tool-names';

// Rows the agent gets back from one query. 500 covers a year of daily data for a
// chart or widget; more than 1000 rows is never worth the tokens — aggregate.
export const QUERY_DEFAULT_LIMIT = 500;
export const QUERY_MAX_LIMIT = 1000;

// Tool schemas
// `connection` is in the model's schema only with two or more connections (withConnectionTools).
const connectionArg = z.string().optional();

export const listTablesSchema = z.object({
  connection: connectionArg,
  schema: z.string().optional().describe('Filter by schema name'),
  pattern: z.string().optional().describe('Filter by pattern (SQL LIKE syntax, e.g. "%HUBSPOT%"; case-insensitive). Matches the object name OR its description.'),
});

export const describeTableSchema = z.object({
  connection: connectionArg,
  table: z.string().describe('Full table, view, or semantic view name (schema.name or just name)'),
  include_stats: z.boolean().optional().describe('Include row counts'),
});

export const querySnowflakeSchema = z.object({
  connection: connectionArg,
  sql: z.string().describe('SQL query to execute (SELECT only)'),
  limit: z.number().optional().default(QUERY_DEFAULT_LIMIT).describe(`Max rows to return (default ${QUERY_DEFAULT_LIMIT}, max ${QUERY_MAX_LIMIT})`),
});

// Tool definitions for Claude API
export const snowflakeTools = [
  {
    name: 'list_tables',
    description: 'List tables, views, and semantic views in the connected Snowflake database (each entry carries object_type: TABLE, VIEW, SEMANTIC_VIEW, ...). Use this to discover available objects before querying; only tables have a row_count. SEMANTIC_VIEW objects can only be queried through SELECT * FROM SEMANTIC_VIEW(...).',
    input_schema: {
      type: 'object' as const,
      properties: {
        schema: {
          type: 'string',
          description: 'Filter by schema name',
        },
        pattern: {
          type: 'string',
          description: 'Filter by pattern (SQL LIKE syntax, e.g. "%sales%"; case-insensitive). Matches the object name OR its description, so a topic word (e.g. "%spend%", "%churn%") also finds tables named differently.',
        },
      },
      required: [],
    },
  },
  {
    name: 'describe_table',
    description: 'Get column names, types, and descriptions for a table, view, or semantic view. Use this to understand structure before writing queries. For a semantic view (cube) it returns its dimensions, metrics, and facts, each tagged with semantic_role — the SEMANTIC_VIEW() clause it belongs in.',
    input_schema: {
      type: 'object' as const,
      properties: {
        table: {
          type: 'string',
          description: 'Full table, view, or semantic view name (schema.name or just name)',
        },
        include_stats: {
          type: 'boolean',
          description: 'Include row counts (ignored for semantic views)',
        },
      },
      required: ['table'],
    },
  },
  {
    name: RUN_SQL_TOOL,
    description: `Execute a read-only SQL query against Snowflake. Only SELECT statements are allowed. Returns {columns, rows, row_count}: rows are arrays in column order, and can be passed to generate_chart or a dashboard widget's data as-is. truncated: true means the query had more rows than the limit; aggregate, filter, or raise limit (max ${QUERY_MAX_LIMIT}).`,
    input_schema: {
      type: 'object' as const,
      properties: {
        sql: {
          type: 'string',
          description: 'SQL query to execute (SELECT only)',
        },
        limit: {
          type: 'number',
          description: `Max rows to return (default: ${QUERY_DEFAULT_LIMIT}, max: ${QUERY_MAX_LIMIT})`,
        },
      },
      required: ['sql'],
    },
  },
];

// Model views: what the agent reads instead of the raw result (see
// formatToolResult). They only drop what carries no information; the field
// names the prompts refer to (object_type, description, semantic_role, usage)
// stay as they are.

/** list_tables, with the database named once instead of on every row. */
export function listTablesForModel<T extends { table_catalog?: string }>(result: { tables: T[]; count: number; truncated?: true; truncated_reason?: string }) {
  const catalogs = new Set(result.tables.map((t) => t.table_catalog));
  if (catalogs.size !== 1) return result;
  const { tables, count, ...cut } = result;
  return {
    database: [...catalogs][0],
    tables: tables.map(({ table_catalog: _catalog, ...rest }) => rest),
    count,
    ...cut,
  };
}

/**
 * describe_table without the per-column fields that are almost always empty:
 * column_default (null), is_nullable when true, a null comment, and the
 * 16777216 length Snowflake puts on every unsized VARCHAR.
 */
interface ModelColumn {
  column_name: string;
  data_type: string;
  is_nullable: boolean;
  column_default: string | null;
  comment: string | null;
  semantic_role?: SemanticRole;
  logical_table?: string;
}

export function describeTableForModel<T extends { columns: ModelColumn[] }>(result: T) {
  return {
    ...result,
    columns: result.columns.map(({ column_name, data_type, is_nullable, column_default, comment, semantic_role, logical_table }) => ({
      column_name,
      data_type: data_type.replace(/^VARCHAR\(16777216\)$/i, 'VARCHAR'),
      ...(is_nullable === false && { is_nullable }),
      ...(column_default != null && { column_default }),
      ...(comment != null && { comment }),
      ...(semantic_role && { semantic_role }),
      ...(logical_table && { logical_table }),
    })),
  };
}

// Tool execution functions. The metadata ones take queryDeadline('metadata', <the run's signal>), and the tableAccess
// policy of the run's user on the connection: a listing leaves out the tables it refuses, describe_table
// refuses them before DESCRIBE or COUNT(*) runs.

/** Throws TableAccessRefusedError when `policy` keeps the run's user from `table` (exact names). */
function assertTableName(table: { catalog?: string; schema: string; name: string }, policy: TableAccessPolicy | null | undefined): void {
  if (!policy) return;
  const verdict = tableNameVerdict(table, policy);
  if (!verdict.ok) throw new TableAccessRefusedError(verdict.reason);
}

const visible = (policy: TableAccessPolicy | null | undefined) => (t: { table_catalog?: string; table_schema: string; table_name: string }) =>
  !policy || tableNameVerdict({ catalog: t.table_catalog, schema: t.table_schema, name: t.table_name }, policy).ok;

/**
 * list_tables on Snowflake, through the adapter's listTables: `schema` as the agent wrote it
 * (`marts`, `PROD.MARTS`), and each row as SHOW OBJECTS gave it: its own kind (MATERIALIZED VIEW, DYNAMIC TABLE),
 * a row count only on a table. A listing that may be incomplete (Snowflake's SHOW row cap) says so in
 * `truncated` and `truncated_reason`, so a table missing from it isn't taken as absent.
 */
export async function executeListTables(
  client: SnowflakeClient,
  args: z.infer<typeof listTablesSchema>,
  deadline: QueryDeadline,
  access?: TableAccessPolicy | null,
) {
  const { tables: listed, cut } = await client.listTablesChecked({ sqlSchema: args.schema, pattern: args.pattern }, deadline);
  const tables = listed.map((t) => ({
    table_name: t.name,
    table_schema: t.schema,
    table_catalog: t.catalog,
    object_type: t.engineKind ?? t.kind,
    row_count: t.kind === 'TABLE' ? t.rowEstimate : undefined,
    description: t.description ?? undefined,
  })).filter(visible(access));
  return {
    tables,
    count: tables.length,
    ...(cut.length > 0 && { truncated: true as const, truncated_reason: cut.join(' ') }),
  };
}

/** describe_table's retired check: semantic.yaml's retired tables, and the connection the call ran on. */
export interface DescribeRetired {
  retiredTables: SemanticYaml['retiredTables'] | undefined;
  connectionId: string | undefined;
}

/**
 * describe_table on Snowflake, through the adapter's describeTable: `table` as the agent wrote it
 * (`DIM_USERS`, `marts.dim_users`), a semantic view's semantic_role and logical_table, and include_stats' row count.
 * With `retired`, the retired mark of the object the name resolved to, not of the name as written.
 */
export async function executeDescribeTable(
  client: SnowflakeClient,
  args: z.infer<typeof describeTableSchema>,
  deadline: QueryDeadline,
  retired?: DescribeRetired,
  access?: TableAccessPolicy | null,
) {
  if (access) {
    // DESCRIBE and COUNT(*) run on the name as written (queries.ts describeTable): checked as SQL naming it is.
    const verdict = tableAccessVerdict(`SELECT COUNT(*) FROM ${args.table}`, access);
    if (!verdict.ok) throw new TableAccessRefusedError(verdict.reason);
  }
  const result = await client.describeTable({ sql: args.table }, deadline, { rowCount: args.include_stats });
  const { catalog, schema, name } = result.resolved;
  return {
    table: args.table,
    object_type: result.kind,
    // Table-level description (dbt `description:`): what the table is for, grain, tie-breaks vs. siblings.
    description: result.description ?? null,
    columns: result.columns.map((c) => ({
      column_name: c.name,
      data_type: c.type,
      is_nullable: c.nullable,
      column_default: c.defaultValue ?? null,
      comment: c.comment ?? null,
      ...(c.semanticRole !== undefined && { semantic_role: c.semanticRole, logical_table: c.logicalTable }),
    })),
    row_count: result.rowCount,
    ...(result.kind === 'SEMANTIC_VIEW' && {
      usage: `Semantic view: plain SELECT/COUNT(*) against it fails. Query it as SELECT * FROM SEMANTIC_VIEW(${args.table} DIMENSIONS <semantic_role=dimension names> METRICS <semantic_role=metric names> [WHERE ...]); facts go in a FACTS clause and cannot be combined with METRICS.`,
    }),
    ...(retired && retiredMark(retired.retiredTables, retired.connectionId, [catalog, schema, name])),
  };
}

/** list_tables on another engine's client (WarehouseClient.listTables), in the Snowflake listing's shape. */
export async function executeListTablesOn(client: WarehouseClient, args: z.infer<typeof listTablesSchema>, deadline: QueryDeadline, access?: TableAccessPolicy | null) {
  const listed = await client.listTables({ ...(args.schema && { schemas: [args.schema] }), ...(args.pattern && { pattern: args.pattern }) }, deadline);
  const tables = listed.map((t) => ({
    table_name: t.name,
    table_schema: t.schema,
    ...(t.catalog !== undefined && { table_catalog: t.catalog }),
    object_type: t.kind,
    ...(t.kind === 'TABLE' && t.rowEstimate != null && { row_count: t.rowEstimate }),
    ...(t.description && { description: t.description }),
  })).filter(visible(access));
  return { tables, count: tables.length };
}

/** `name` split into its parts: dots outside "quotes" and `backticks` separate them (a backticked whole path too). */
export function splitTableName(name: string): string[] {
  const trimmed = name.trim();
  const whole = /^`([^`]+)`$/.exec(trimmed);
  const text = whole ? whole[1] : trimmed;
  return (text.match(/`[^`]*`|"[^"]*"|[^.]+/g) ?? []).map((part) => part.trim().replace(/^([`"])(.*)\1$/, '$2'));
}

/**
 * The table `name` names: catalog.schema.name, schema.name, or a bare name
 * found by listing (exactly one match, case-insensitive, or a plain error).
 */
async function resolveTableRef(client: WarehouseClient, name: string, deadline: QueryDeadline, access?: TableAccessPolicy | null): Promise<TableRef> {
  const parts = splitTableName(name);
  if (parts.length === 3) return { catalog: parts[0], schema: parts[1], name: parts[2] };
  if (parts.length === 2) return { schema: parts[0], name: parts[1] };
  if (parts.length !== 1 || !parts[0]) throw new ObjectNameError(`Invalid table name "${name}": expected schema.name or just name`);
  // Unescaped: the adapters' LIKE (filterTables) has no escape, and `_` or `%` as a wildcard still matches the name itself.
  const named = (await client.listTables({ pattern: parts[0] }, deadline)).filter((t) => t.name.toLowerCase() === parts[0].toLowerCase());
  // A table the caller may not read neither makes the name ambiguous nor is named in the error; when none is readable, the refusal names the first.
  const matches = named.filter((t) => !access || tableNameVerdict(t, access).ok);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0 && named.length > 0) return named[0];
  if (matches.length === 0) throw new ObjectNameError(`Table "${name}" not found. Qualify it as <schema>.<name>, or use list_tables to find it.`);
  throw new ObjectNameError(`"${name}" is in more than one schema (${matches.map((t) => t.schema).join(', ')}): qualify it as <schema>.<name>.`);
}

/**
 * describe_table on another engine's client (WarehouseClient.describeTable), in the Snowflake result's shape.
 * With `retired`, the retired mark of the table the name resolved to (a bare name's by listing), not of the name as written.
 */
export async function executeDescribeTableOn(
  client: WarehouseClient,
  args: z.infer<typeof describeTableSchema>,
  deadline: QueryDeadline,
  retired?: DescribeRetired,
  access?: TableAccessPolicy | null,
) {
  const ref = await resolveTableRef(client, args.table, deadline, access);
  // The table a bare name resolved to by listing, by its exact names, as the adapter describes it.
  assertTableName(ref, access);
  const described = await client.describeTable(ref, deadline);
  // And the table the adapter read, which can differ from the ref: Postgres and Redshift drop its catalog, BigQuery finds the dataset's project.
  assertTableName(described.table, access);
  return {
    table: args.table,
    object_type: described.kind ?? 'TABLE',
    description: described.description ?? null,
    columns: described.columns.map((c) => ({
      column_name: c.name,
      data_type: c.type,
      is_nullable: c.nullable,
      column_default: c.defaultValue ?? null,
      comment: c.comment ?? null,
    })),
    ...(retired && retiredMark(retired.retiredTables, retired.connectionId, [ref.catalog, ref.schema, ref.name])),
  };
}

/**
 * How list_tables and describe_table mark a table semantic.yaml retires: `retired` and its
 * `replacement`, for the table named by `parts` (catalog, schema, name as listed, or as describe_table resolved it). Names match case-insensitively from the right, so a bare entry matches in any schema. An entry naming a
 * connection retires the table there only; unnamed, or on a call whose connection is unknown, everywhere, as the
 * dashboard check reads them (widget-lint.ts). Nothing for a table that isn't retired.
 */
export function retiredMark(
  retiredTables: SemanticYaml['retiredTables'] | undefined,
  connectionId: string | undefined,
  parts: (string | undefined)[],
): { retired: true; replacement?: string } | undefined {
  const got = parts.filter((p): p is string => !!p).map((p) => p.toUpperCase());
  const entry = retiredTables?.find((t) => {
    if (t.connection !== undefined && connectionId !== undefined && t.connection !== connectionId) return false;
    const want = splitTableName(t.name).map((p) => p.toUpperCase());
    const shared = Math.min(want.length, got.length);
    for (let k = 1; k <= shared; k++) if (want[want.length - k] !== got[got.length - k]) return false;
    return shared > 0;
  });
  return entry && { retired: true, ...(entry.replacement !== undefined && { replacement: entry.replacement }) };
}

/** The row cap a run_sql call actually runs at: 1..QUERY_MAX_LIMIT, the default when unset or 0. */
export function clampQueryLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, Math.floor(limit || QUERY_DEFAULT_LIMIT)), QUERY_MAX_LIMIT);
}

/**
 * Run the agent's query on the adapter (SnowflakeClient.runQuery) and cap what
 * comes back: its read-only guard, LIMIT append and streamed cap of limit + 1
 * rows, so truncation is known rather than guessed. With `log`, the org's
 * warehouse limits and query history apply as for every logged query. The
 * adapter cancels the query at `deadline` or when its signal aborts
 * (queryDeadline: the run's, the request's).
 *
 * `raw` keeps the shape run_events and the UI store; `model` is the columnar
 * view the agent reads (see formatToolResult).
 */
export async function executeQuerySnowflake(
  client: Pick<WarehouseClient, 'runQuery' | 'errorCode'>,
  args: z.infer<typeof querySnowflakeSchema>,
  log: QueryLogContext | undefined,
  { timeoutMs, signal }: QueryDeadline,
) {
  const limit = clampQueryLimit(args.limit);
  const result = await withQueryLog(
    log,
    args.sql,
    () => client.runQuery(args.sql, { maxRows: limit, timeoutMs, ...(signal && { signal }) }),
    // The rows fetched, as history counted them before: one past the limit when truncated.
    (r) => r.rows.length + (r.truncated ? 1 : 0),
    (error) => client.errorCode(error),
    (r) => r.usage.bytesProcessed,
  );
  const { columns, rows, truncated } = result;
  return {
    raw: {
      columns,
      rows,
      row_count: rows.length,
      execution_time_ms: result.usage.durationMs,
      ...(truncated && { truncated }),
    },
    model: {
      ...toColumnar(columns, rows),
      row_count: rows.length,
      ...(truncated && { truncated }),
    },
  };
}
