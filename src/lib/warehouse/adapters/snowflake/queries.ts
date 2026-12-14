import snowflake from 'snowflake-sdk';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { assertReadOnlySql, checkReadOnlySql } from '@/lib/warehouse/read-only';
import type { QueryDeadline } from '@/lib/warehouse/deadlines';
import { ObjectNameError, QueryTimeoutError } from '@/lib/warehouse/errors';
import { executeQuery } from './connection';
import { queryErrorCode } from '../../query-errors';
import { SemanticRole } from '@/types';

/** An object as SHOW OBJECTS gives it; the adapter hands out TableInfo (src/lib/warehouse/types.ts). */
export interface SnowflakeTableInfo {
  table_name: string;
  table_schema: string;
  table_catalog: string;
  /** Snowflake object kind from SHOW OBJECTS: 'TABLE', 'VIEW', 'MATERIALIZED_VIEW', ...,
   *  or 'SEMANTIC_VIEW' (SHOW OBJECTS itself reports those as plain 'VIEW'). */
  object_type?: string;
  /** Row count for tables; undefined for views (no storage of their own). */
  row_count?: number;
  /** First sentence of the table's dbt description (Snowflake COMMENT); full text via describe_table. */
  description?: string;
}

/** A column as DESCRIBE TABLE / VIEW / SEMANTIC VIEW gives it; the adapter hands out ColumnInfo (src/lib/warehouse/types.ts). */
export interface SnowflakeColumnInfo {
  column_name: string;
  data_type: string;
  is_nullable: boolean;
  column_default: string | null;
  comment: string | null;
  /** Semantic views only: which SEMANTIC_VIEW() clause the column belongs in. */
  semantic_role?: SemanticRole;
  /** Semantic views only: the logical table the dimension/metric/fact is defined on. */
  logical_table?: string;
}

/**
 * Whether `sql` is one read-only Snowflake statement, by the shared guard
 * (src/lib/warehouse/read-only.ts), for callers that refuse with their own
 * message. runQuery refuses with the reason (SqlRefusedError).
 */
export function validateReadOnlyQuery(sql: string, { quiet = false }: { quiet?: boolean } = {}): boolean {
  return checkReadOnlySql(sql, DIALECTS.snowflake, { quiet }).ok;
}

/**
 * A Snowflake single-quoted string literal for `value`. Snowflake reads a backslash
 * in a string literal as an escape, so it is doubled along with single quotes:
 * otherwise a value ending in \' would close the literal early.
 */
export function stringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * Build the discovery statement behind `list_tables`.
 *
 * `SHOW OBJECTS` (not `SHOW TABLES`) so views come back too — several marts
 * surfaces (e.g. a reverse-ETL feed to a CRM) are
 * views and were invisible to the agent before. Snowflake's grammar puts the
 * `LIKE` filter BEFORE the `IN` scope; the other order is a syntax error.
 *
 * `command` is swapped for `SHOW SEMANTIC VIEWS` to fetch the same scope's
 * semantic views, which SHOW OBJECTS can't tell apart from plain views.
 */
export function buildListObjectsSql(
  schemaFilter?: string,
  patternFilter?: string,
  command: 'SHOW OBJECTS' | 'SHOW SEMANTIC VIEWS' = 'SHOW OBJECTS'
): string {
  let sql: string = command;
  if (patternFilter) {
    sql += ` LIKE ${stringLiteral(patternFilter)}`;
  }
  sql += schemaFilter ? ` IN SCHEMA ${schemaFilter}` : ' IN DATABASE';
  return sql;
}

const objectKey = (row: Record<string, unknown>) =>
  [row['database_name'], row['schema_name'], row['name']].map((p) => String(p ?? '').toUpperCase()).join('.');

/**
 * Shape SHOW OBJECTS rows into SnowflakeTableInfo. Drops INFORMATION_SCHEMA
 * system views (an unscoped SHOW OBJECTS returns ~60 of them — pure noise for
 * discovery). Views report 0 rows in SHOW OBJECTS because they own no storage;
 * that would read as "empty", so only tables carry a row_count.
 *
 * SHOW OBJECTS reports semantic views as kind 'VIEW'. Rows that also appear in
 * `semanticViewRows` (SHOW SEMANTIC VIEWS over the same scope) are relabelled
 * 'SEMANTIC_VIEW' so the agent knows to query them through SEMANTIC_VIEW().
 */
/** Max length of a table COMMENT's first sentence in a list_tables summary (full text comes from describe_table). */
const LIST_DESCRIPTION_MAX = 200;
/** Max length of the whole summary, first sentence plus its "Use for:" line. */
const LIST_SUMMARY_MAX = 400;

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * A table COMMENT's first sentence, plus its "Use for: ..." line when it has
 * one, capped so a listing of ~100 objects stays small. The dbt descriptions
 * open with what a table is and put what it answers in a "Use for:" line
 * further down (54 of 136 marts models); the first sentence alone hid it on
 * all but 2, so the agent picked tables by name.
 */
export function summarizeComment(comment: unknown): string | undefined {
  const text = typeof comment === 'string' ? comment.replace(/\s+/g, ' ').trim() : '';
  if (!text) return undefined;
  const firstSentence = cap(text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text, LIST_DESCRIPTION_MAX);
  // The line runs to the next labelled section ("Not for:", "See also:", ...) or the end.
  const useFor = text.match(/\bUse for:.*?(?=\s+(?:Not for|See also|Grain|Routing|IMPORTANT):|$)/)?.[0];
  if (!useFor || firstSentence.includes('Use for:')) return firstSentence;
  return cap(`${firstSentence} ${useFor}`, LIST_SUMMARY_MAX);
}

export function mapListObjectsRows(
  rows: Record<string, unknown>[],
  semanticViewRows: Record<string, unknown>[] = []
): SnowflakeTableInfo[] {
  const semanticKeys = new Set(semanticViewRows.map(objectKey));
  return rows
    .filter((row) => String(row['schema_name'] ?? '').toUpperCase() !== 'INFORMATION_SCHEMA')
    .map((row) => {
      let kind = String(row['kind'] ?? 'TABLE').toUpperCase();
      if (semanticKeys.has(objectKey(row))) kind = 'SEMANTIC_VIEW';
      return {
        table_name: row['name'] as string,
        table_schema: row['schema_name'] as string,
        table_catalog: row['database_name'] as string,
        object_type: kind,
        row_count: kind === 'TABLE' ? (row['rows'] as number | undefined) : undefined,
        description: summarizeComment(row['comment']),
      };
    });
}

/** SQL LIKE pattern (`%` any run, `_` any char) as a case-insensitive regex; anchored unless `substring`. */
function likeToRegExp(pattern: string, substring = false): RegExp {
  const body = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '[\\s\\S]*')
    .replace(/_/g, '[\\s\\S]');
  return new RegExp(substring ? body : `^${body}$`, 'i');
}

/**
 * Keep rows whose name matches the LIKE pattern (as SHOW ... LIKE would), OR whose
 * table COMMENT contains it. Searching descriptions lets a question's own words
 * ("spend", "customer") find a table named differently (e.g. fact_acquisition_cost_by_region).
 */
export function filterRowsByPattern(rows: Record<string, unknown>[], pattern: string): Record<string, unknown>[] {
  const byName = likeToRegExp(pattern);
  const inComment = likeToRegExp(pattern, true);
  return rows.filter(
    (row) => byName.test(String(row['name'] ?? '')) || inComment.test(String(row['comment'] ?? ''))
  );
}

// A plain or double-quoted Snowflake identifier, and up to three of them
// joined by dots (database.schema.object).
// Quoted parts may not hold a backslash or a single quote either: the name also
// goes into string literals (SHOW ... LIKE '<name>'), where \' would end the literal.
const IDENTIFIER = '(?:[A-Za-z_][A-Za-z0-9_$]*|"[^"\\\\\']+")';
const OBJECT_NAME = new RegExp('^' + IDENTIFIER + '(?:\\.' + IDENTIFIER + ')*$');

/**
 * Throws unless `name` is a Snowflake object name of at most `maxParts`
 * dot-separated identifiers. The tools interpolate schema and object names
 * into SHOW/DESCRIBE/SELECT, which don't take bind parameters, and every user
 * shares the pooled warehouse session, so a value that isn't a name (e.g. one
 * carrying `->>` or `;` and a second statement) must never reach the warehouse.
 */
export function assertObjectName(name: string, what: string, maxParts = 3): string {
  const trimmed = name.trim();
  const parts = trimmed.match(new RegExp(IDENTIFIER, 'g'))?.length ?? 0;
  if (!OBJECT_NAME.test(trimmed) || parts > maxParts) {
    const example = maxParts === 2 ? 'MARTS or ANALYTICS.MARTS' : 'DIM_USERS or ANALYTICS.MARTS.DIM_USERS';
    throw new ObjectNameError(`Invalid ${what}: expected a Snowflake name like ${example}, with "quotes" around any part that isn't letters, digits, _ or $`);
  }
  return trimmed;
}

/** The most rows Snowflake returns for one SHOW, whatever its LIMIT; past them it drops the rest without an error. */
const SHOW_MAX_ROWS = 10_000;

/** SHOW OBJECTS pages read for one schema: past SHOW_MAX_PAGES * SHOW_MAX_ROWS objects the listing is cut, and says so. */
const SHOW_MAX_PAGES = 5;

/**
 * SHOW OBJECTS over the scope, every row of it where that can be read.
 * A SHOW returns at most SHOW_MAX_ROWS rows and silently drops the
 * rest, so a schema's listing that fills one is read on with
 * `LIMIT 10000 FROM '<last name>'`: SHOW OBJECTS returns a schema's objects in
 * name order, and FROM starts the next page at that name (a repeat of it is
 * dropped). The whole database can't be paged that way: its rows are in
 * schema, then name order, so a name cursor would skip rows of later schemas.
 *
 * `cut` says why the rows may be incomplete: the database's listing filled a
 * SHOW, or a schema's filled SHOW_MAX_PAGES pages, brought a page of nothing
 * new after a full one, or a later page failed (out of time, or any error:
 * Snowflake refusing LIMIT … FROM would otherwise turn a listing cut at 10,000
 * into no listing). The pages share one deadline, counted from the first; an
 * error on the first page, or a stopped run on any, still throws.
 */
async function listObjectRows(
  connection: snowflake.Connection,
  schemaFilter: string | undefined,
  deadline: QueryDeadline | undefined,
): Promise<{ rows: Record<string, unknown>[]; cut?: string }> {
  const endsAt = deadline && Date.now() + deadline.timeoutMs;
  const sql = buildListObjectsSql(schemaFilter);
  let page = (await executeQuery(connection, sql, undefined, deadline)).rows;
  if (page.length < SHOW_MAX_ROWS) return { rows: page };
  const most = SHOW_MAX_ROWS.toLocaleString('en-US');
  if (!schemaFilter) {
    return { rows: page, cut: `${sql} returned ${most} objects, the most Snowflake returns for a SHOW: objects past them are not listed, so one missing here may still exist. Pass schema to list one schema in full.` };
  }
  const rows = [...page];
  const seen = new Set(rows.map((row) => row['name']));
  const cut = () => `${sql} may have more objects than the ${rows.length.toLocaleString('en-US')} read: objects past them are not listed, so one missing here may still exist. Describe it by name instead.`;
  for (let pages = 1; page.length >= SHOW_MAX_ROWS; pages++) {
    const last = page[page.length - 1]['name'];
    if (pages >= SHOW_MAX_PAGES || typeof last !== 'string') return { rows, cut: cut() };
    const left = endsAt === undefined ? undefined : { ...deadline, timeoutMs: Math.max(1, endsAt - Date.now()) };
    try {
      page = (await executeQuery(connection, `${sql} LIMIT ${SHOW_MAX_ROWS} FROM ${stringLiteral(last)}`, undefined, left)).rows;
    } catch (error) {
      // A stopped run still stops. Any other failure of a later page leaves the rows read, said to be cut.
      if (error instanceof QueryTimeoutError && error.reason === 'aborted') throw error;
      // The code only: an error's message can quote names or literals from the SQL.
      console.warn(`[snowflake] ${sql}: page ${pages + 1} failed (${queryErrorCode(error)}); listing the ${rows.length} objects read as possibly cut`);
      return { rows, cut: cut() };
    }
    const fresh = page.filter((row) => !seen.has(row['name']));
    // Nothing new after a full page: FROM didn't move on, or the schema ends on a page boundary. Snowflake keeping
    // to its 10,000 rows ahead of FROM (SHOW OBJECTS' docs: rows past them aren't returned "even with a filter
    // applied") would look the same, so the listing isn't called complete on it.
    if (fresh.length === 0) return { rows, cut: cut() };
    for (const row of fresh) {
      seen.add(row['name']);
      rows.push(row);
    }
  }
  return { rows };
}

/** listTables, with `cut` when the listing may be incomplete (listObjectRows). */
export async function listTablesChecked(
  connection: snowflake.Connection,
  schemaFilter?: string,
  patternFilter?: string,
  deadline?: QueryDeadline,
): Promise<{ tables: SnowflakeTableInfo[]; cut?: string }> {
  if (schemaFilter) schemaFilter = assertObjectName(schemaFilter, 'schema', 2);
  // SHOW ... LIKE only matches object names, so a pattern is applied client-side
  // (name OR description) over the unfiltered listing for the scope.
  const result = await listObjectRows(connection, schemaFilter, deadline);
  let semanticViewRows: Record<string, unknown>[] = [];
  try {
    const semantic = await executeQuery(connection, buildListObjectsSql(schemaFilter, undefined, 'SHOW SEMANTIC VIEWS'), undefined, deadline);
    semanticViewRows = semantic.rows;
  } catch (error) {
    // A stopped run stops here too, rather than listing what it has.
    if (deadline?.signal?.aborted) throw error;
    // Enrichment only — without it semantic views are still listed, just as 'VIEW'.
  }
  const rows = patternFilter ? filterRowsByPattern(result.rows, patternFilter) : result.rows;
  return { tables: mapListObjectsRows(rows, semanticViewRows), ...(result.cut !== undefined && { cut: result.cut }) };
}

/** With a `deadline`, each SHOW is cancelled at it or when its signal aborts; a schema's SHOW OBJECTS pages share it. */
export async function listTables(
  connection: snowflake.Connection,
  schemaFilter?: string,
  patternFilter?: string,
  deadline?: QueryDeadline,
): Promise<SnowflakeTableInfo[]> {
  return (await listTablesChecked(connection, schemaFilter, patternFilter, deadline)).tables;
}

/** listSchemas' per-schema SHOW OBJECTS in flight at once. */
const SCHEMA_COUNT_CONCURRENCY = 8;

/**
 * The connection database's schemas (SHOW SCHEMAS IN DATABASE: those the role
 * has a privilege on), INFORMATION_SCHEMA left out as listTables leaves it
 * out, each with how many objects listTables lists in it. SHOW only, so no
 * warehouse resumes. One SHOW OBJECTS IN DATABASE counts them all unless it
 * fills a SHOW; then each schema is counted from its own listing, paged as
 * listTables pages one (listObjectRows), and a schema cut there counts the
 * objects read, flagged as a lower bound. A SHOW SCHEMAS that fills a SHOW
 * may have dropped schemas: the list is then not complete. The SHOWs share
 * one deadline, counted from the first.
 */
export async function listSchemas(
  connection: snowflake.Connection,
  deadline?: QueryDeadline,
): Promise<{ schemas: { catalog: string; name: string; tableCount: number; tableCountIsLowerBound?: true }[]; complete: boolean }> {
  const endsAt = deadline && Date.now() + deadline.timeoutMs;
  const left = () => (endsAt === undefined ? undefined : { ...deadline, timeoutMs: Math.max(1, endsAt - Date.now()) });
  const schemaRows = (await executeQuery(connection, 'SHOW SCHEMAS IN DATABASE', undefined, deadline)).rows;
  const schemas = schemaRows
    .filter((row) => String(row['name'] ?? '').toUpperCase() !== 'INFORMATION_SCHEMA')
    .map((row) => ({ catalog: String(row['database_name']), name: String(row['name']) }));
  const database = await listObjectRows(connection, undefined, left());
  const counts = new Map<string, number>();
  const lowerBounds = new Set<string>();
  if (database.cut === undefined) {
    for (const table of mapListObjectsRows(database.rows)) counts.set(table.table_schema, (counts.get(table.table_schema) ?? 0) + 1);
  } else {
    let next = 0;
    const worker = async () => {
      while (next < schemas.length) {
        const { name } = schemas[next++];
        // The exact name SHOW SCHEMAS gave, quoted.
        const { rows, cut } = await listObjectRows(connection, `"${name.replace(/"/g, '""')}"`, left());
        counts.set(name, mapListObjectsRows(rows).length);
        if (cut !== undefined) lowerBounds.add(name);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SCHEMA_COUNT_CONCURRENCY, schemas.length) }, worker));
  }
  return {
    schemas: schemas.map((schema) => ({ ...schema, tableCount: counts.get(schema.name) ?? 0, ...(lowerBounds.has(schema.name) && { tableCountIsLowerBound: true as const }) })),
    complete: schemaRows.length < SHOW_MAX_ROWS,
  };
}

export type DescribableObjectType = 'TABLE' | 'VIEW' | 'SEMANTIC_VIEW';

const DESCRIBE_COMMANDS: Record<DescribableObjectType, string> = {
  TABLE: 'DESCRIBE TABLE',
  VIEW: 'DESCRIBE VIEW',
  SEMANTIC_VIEW: 'DESCRIBE SEMANTIC VIEW',
};

/**
 * Split `db.schema.name` / `schema.name` / `name` into the object name and the
 * `IN SCHEMA` scope a SHOW lookup needs. Unquoted identifiers are upper-cased
 * (Snowflake's resolution rule); quoted ones keep their case.
 */
export function parseObjectName(fullName: string): { name: string; scope?: string } {
  const parts = (fullName.trim().match(/"[^"]*"|[^.]+/g) ?? []).map((part) =>
    part.startsWith('"') ? part.slice(1, -1) : part.trim().toUpperCase()
  );
  const name = parts.pop() ?? '';
  return { name, scope: parts.length ? parts.map((p) => `"${p}"`).join('.') : undefined };
}

/**
 * `SHOW <command> LIKE '<name>' IN SCHEMA [<scope>]`. A bare name gets a bare
 * `IN SCHEMA`, the session's current schema, where DESCRIBE resolves it: with no
 * IN clause SHOW searches the whole current database, and lists only one of
 * same-named objects in different schemas.
 */
export function buildObjectLookupSql(
  command: 'SHOW OBJECTS' | 'SHOW SEMANTIC VIEWS',
  object: { name: string; scope?: string }
): string {
  const sql = `${command} LIKE ${stringLiteral(object.name)}`;
  return object.scope ? `${sql} IN SCHEMA ${object.scope}` : `${sql} IN SCHEMA`;
}

/**
 * Find what kind of object `fullName` is, so it can get the DESCRIBE that
 * matches it. SHOW OBJECTS reports semantic views as plain 'VIEW', so a view
 * is checked against SHOW SEMANTIC VIEWS before being treated as one.
 */
export async function resolveObjectType(
  connection: snowflake.Connection,
  fullName: string
): Promise<DescribableObjectType> {
  return (await resolveObject(connection, fullName)).objectType;
}

/** The object a describe found, as SHOW OBJECTS names it: a bare name resolves in the session's schema. */
export interface ResolvedObject {
  catalog?: string;
  schema?: string;
  name: string;
}

/** {@link resolveObjectType} plus the object's table-level COMMENT (dbt `description:`, via persist_docs), and the object it found. */
export async function resolveObject(
  connection: snowflake.Connection,
  fullName: string,
  deadline?: QueryDeadline,
): Promise<{ objectType: DescribableObjectType; comment: string | null; resolved: ResolvedObject }> {
  const object = parseObjectName(fullName);
  // LIKE treats `_` as a wildcard, so keep only the exact-name match.
  const exact = (rows: Record<string, unknown>[]) => rows.find((row) => row['name'] === object.name);

  const match = exact((await executeQuery(connection, buildObjectLookupSql('SHOW OBJECTS', object), undefined, deadline)).rows);
  if (!match) {
    throw new ObjectNameError(
      `Object '${fullName}' not found${object.scope ? ` in ${object.scope}` : ' in the default schema'}. ` +
        'Qualify it as <schema>.<name>, or use list_tables to find it.'
    );
  }
  const comment = (row: Record<string, unknown>) => (row['comment'] as string | null) || null;
  const part = (key: string) => (typeof match[key] === 'string' && match[key] ? (match[key] as string) : undefined);
  const resolved = { ...(part('database_name') && { catalog: part('database_name') }), ...(part('schema_name') && { schema: part('schema_name') }), name: object.name };
  if (String(match['kind']).toUpperCase() !== 'VIEW') return { objectType: 'TABLE', comment: comment(match), resolved };

  const semantic = exact((await executeQuery(connection, buildObjectLookupSql('SHOW SEMANTIC VIEWS', object), undefined, deadline)).rows);
  return semantic
    ? { objectType: 'SEMANTIC_VIEW', comment: comment(semantic), resolved }
    : { objectType: 'VIEW', comment: comment(match), resolved };
}

const SEMANTIC_ROLES: Record<string, SemanticRole> = {
  DIMENSION: 'dimension',
  FACT: 'fact',
  METRIC: 'metric',
  DERIVED_METRIC: 'metric',
};

/**
 * Shape DESCRIBE output into columns. DESCRIBE TABLE / VIEW return one row per
 * column. DESCRIBE SEMANTIC VIEW returns one row per *property*
 * (object_kind, object_name, property, property_value), so its dimension,
 * fact and metric rows are folded into one column each; logical-table and
 * relationship rows are dropped.
 */
export function mapDescribeRows(
  rows: Record<string, unknown>[],
  objectType: DescribableObjectType
): SnowflakeColumnInfo[] {
  if (objectType !== 'SEMANTIC_VIEW') {
    return rows.map((row) => ({
      column_name: row['name'] as string,
      data_type: row['type'] as string,
      is_nullable: (row['null?'] as string) === 'Y',
      column_default: row['default'] as string | null,
      comment: row['comment'] as string | null,
    }));
  }

  const columns = new Map<string, SnowflakeColumnInfo>();
  for (const row of rows) {
    const role = SEMANTIC_ROLES[String(row['object_kind'])];
    if (!role) continue;
    const name = row['object_name'] as string;
    let column = columns.get(name);
    if (!column) {
      column = {
        column_name: name,
        data_type: '',
        is_nullable: true,
        column_default: null,
        comment: null,
        semantic_role: role,
        logical_table: (row['parent_entity'] as string | null) ?? undefined,
      };
      columns.set(name, column);
    }
    const value = row['property_value'] as string | null;
    if (row['property'] === 'DATA_TYPE') column.data_type = value ?? '';
    if (row['property'] === 'COMMENT') column.comment = value || null;
  }
  return [...columns.values()];
}

/** With a `deadline`, each statement (SHOW, DESCRIBE, COUNT(*)) is cancelled at it or when its signal aborts. */
export async function describeTable(
  connection: snowflake.Connection,
  tableName: string,
  includeStats?: boolean,
  deadline?: QueryDeadline,
): Promise<{
  objectType: DescribableObjectType;
  comment: string | null;
  columns: SnowflakeColumnInfo[];
  rowCount?: number;
  resolved: ResolvedObject;
}> {
  tableName = assertObjectName(tableName, 'table name');
  const { objectType, comment, resolved } = await resolveObject(connection, tableName, deadline);
  const result = await executeQuery(connection, `${DESCRIBE_COMMANDS[objectType]} ${tableName}`, undefined, deadline);
  const columns = mapDescribeRows(result.rows, objectType);

  // A semantic view only answers SEMANTIC_VIEW() queries, so COUNT(*) can't run.
  let rowCount: number | undefined;
  if (includeStats && objectType !== 'SEMANTIC_VIEW') {
    try {
      const countResult = await executeQuery(
        connection,
        `SELECT COUNT(*) as count FROM ${tableName}`,
        undefined,
        deadline,
      );
      rowCount = countResult.rows[0]?.['COUNT'] as number;
    } catch (error) {
      if (deadline?.signal?.aborted) throw error;
      // Ignore count errors (a timed-out count too: the columns are still worth returning)
    }
  }

  return { objectType, comment, columns, rowCount, resolved };
}

/**
 * Runs a read-only query and returns every row; refuses anything else with
 * SqlRefusedError, which says why. For the health check and the eval harness's
 * trusted reference SQL: every other caller runs on SnowflakeClient.runQuery
 * (src/lib/warehouse/adapters/snowflake.ts), which caps the rows and has a
 * deadline.
 */
export async function runQuery(
  connection: snowflake.Connection,
  sql: string,
): Promise<{
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  executionTimeMs: number;
}> {
  const startTime = Date.now();
  assertReadOnlySql(sql, DIALECTS.snowflake);
  const result = await executeQuery(connection, sql);
  const executionTimeMs = Date.now() - startTime;

  return {
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rows.length,
    executionTimeMs,
  };
}
