import type { MetadataTable } from '@/lib/onboarding/types';
import { QUERY_DEADLINES_MS } from './deadlines';
import type { ConnectionType } from './settings/spec';
import type { CatalogSnapshot, CatalogSnapshotOptions, TableKind, WarehouseClient } from './types';

// The onboarding drafter's catalog snapshot for every engine but Snowflake,
// whose own (onboarding/collect.ts) adds semantic views and value
// profiles. Built on the client's listTables and describeTable, so it reads
// only what the agent's tools can: the connection's configured scope, with the
// adapter's privilege filters. Each call has the metadata deadline (60s), and
// the whole snapshot collect.ts's budget: time, tables and columns.

export interface SnapshotLimits {
  /** Wall-clock budget for the whole snapshot. */
  timeoutMs: number;
  maxTables: number;
  /** Columns in total; tables described after the cap is reached have none listed. */
  maxColumns: number;
  /** Tables that failed to describe named one by one in `notes`; the rest are counted. */
  maxFailureNotes: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = {
  timeoutMs: 5 * 60_000,
  maxTables: 2_000,
  maxColumns: 20_000,
  maxFailureNotes: 10,
};

/** What the snapshot is of: the connection's engine and database (project, catalog), and its default schema when it has one. */
export interface SnapshotScope {
  engine: ConnectionType;
  database: string;
  defaultSchema?: string | null;
}

export interface IntrospectionSnapshotOptions extends CatalogSnapshotOptions {
  limits?: Partial<SnapshotLimits>;
  now?: () => number;
}

// INFORMATION_SCHEMA.TABLES.TABLE_TYPE's words, as Snowflake's snapshot stores them (MetadataTable.type).
const TABLE_TYPES: Record<TableKind, string> = {
  TABLE: 'BASE TABLE',
  VIEW: 'VIEW',
  MATERIALIZED_VIEW: 'MATERIALIZED VIEW',
  FOREIGN_TABLE: 'FOREIGN TABLE',
  EXTERNAL_TABLE: 'EXTERNAL TABLE',
  SEMANTIC_VIEW: 'SEMANTIC VIEW',
  OTHER: 'OTHER',
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/**
 * `client`'s catalog within `scope`. Throws when the tables can't be listed,
 * or the session drops before every table is described; a table that can't be
 * described, or a limit hit, is recorded in `notes`.
 */
export async function introspectionSnapshot(
  client: Pick<WarehouseClient, 'listTables' | 'describeTable' | 'isOpen'>,
  scope: SnapshotScope,
  options: IntrospectionSnapshotOptions = {},
): Promise<CatalogSnapshot> {
  const limits = { ...DEFAULT_SNAPSHOT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const deadline = now() + limits.timeoutMs;
  const progress = options.onProgress ?? (() => {});
  const notes: string[] = [];
  const remaining = () => Math.min(QUERY_DEADLINES_MS.metadata, deadline - now());

  progress('Listing tables');
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const listed = (await client.listTables({}, { timeoutMs: remaining() })).sort(
    (a, b) => order(a.schema, b.schema) || order(a.name, b.name) || order(a.catalog ?? '', b.catalog ?? ''),
  );
  let queries = 1;
  if (listed.length > limits.maxTables) notes.push(`Only the first ${limits.maxTables} tables (by schema and name) were read.`);
  const kept = listed.slice(0, limits.maxTables);
  // A BigQuery dataset of another project keeps its project.
  const databaseOf = (t: { catalog?: string }) => (t.catalog !== undefined && t.catalog !== scope.database ? t.catalog : undefined);
  const tables: MetadataTable[] = kept.map((t) => ({
    ...(databaseOf(t) !== undefined && { database: databaseOf(t) }),
    schema: t.schema,
    name: t.name,
    type: TABLE_TYPES[t.kind],
    rowCount: t.rowEstimate ?? null,
    comment: t.description ?? null,
    columns: [],
  }));
  const schemas: CatalogSnapshot['schemas'] = [];
  for (const t of tables) {
    if (!schemas.some((s) => s.name === t.schema && s.database === t.database)) schemas.push({ ...(t.database !== undefined && { database: t.database }), name: t.schema, comment: null });
  }

  const nameOf = (t: MetadataTable) => `${t.database !== undefined ? `${t.database}.` : ''}${t.schema}.${t.name}`;
  const first = options.describeFirst ?? (() => false);
  // Stable: the likely answer surface first, each part by schema and name.
  const described = kept
    .map((t, i) => ({ ref: t, table: tables[i] }))
    .filter(({ table }) => !options.skipColumnsOf?.(table.schema))
    .sort((a, b) => Number(first(b.table.schema)) - Number(first(a.table.schema)));
  let columns = 0;
  const failed: string[] = [];
  const budgetNote = (i: number, table: MetadataTable) =>
    `Collection stopped early: the time budget (${Math.round(limits.timeoutMs / 1000)}s) ran out after ${i} of ${described.length} tables were described, ` +
    `so ${nameOf(table)}${i < described.length - 1 ? ` and ${described.length - i - 1} later table(s)` : ''} have no columns listed. Configure fewer schemas on the connection to have every table described.`;
  for (const [i, { ref, table }] of described.entries()) {
    if (columns >= limits.maxColumns) {
      notes.push(`Only the first ${limits.maxColumns} columns were read; later tables have none listed.`);
      break;
    }
    // Read once: a second read can reach 0, and no adapter takes a timeout under 1ms.
    const left = remaining();
    if (left <= 0) {
      notes.push(budgetNote(i, table));
      break;
    }
    if (i % 25 === 0) progress(`Reading columns: table ${i + 1} of ${described.length}`);
    queries++;
    let description: Awaited<ReturnType<typeof client.describeTable>>;
    try {
      description = await client.describeTable({ ...(ref.catalog !== undefined && { catalog: ref.catalog }), schema: ref.schema, name: ref.name }, { timeoutMs: left });
    } catch (error) {
      // The budget ran out during this call: a session the timeout abandoned is the budget's end, not a failure.
      if (remaining() <= 0) {
        notes.push(budgetNote(i, table));
        break;
      }
      // A dropped session (a timed-out call abandons it) fails every later call: the snapshot would be partial without saying so.
      if (client.isOpen?.() === false) {
        throw new Error(`The connection closed while the catalog was read, after ${i} of ${described.length} tables were described: ${message(error)}`, { cause: error });
      }
      failed.push(`${nameOf(table)} (${message(error)})`);
      continue;
    }
    const room = limits.maxColumns - columns;
    for (const c of description.columns.slice(0, room)) table.columns.push({ name: c.name, dataType: c.type, comment: c.comment ?? null });
    columns += table.columns.length;
    if (table.comment === null && description.description) table.comment = description.description;
    if (description.columns.length > room) {
      notes.push(
        `Only the first ${limits.maxColumns} columns were read: ${nameOf(table)} has ${room} of its ${description.columns.length} listed${i < described.length - 1 ? ', and later tables none' : ''}.`,
      );
      break;
    }
  }
  if (failed.length > 0) {
    const named = failed.slice(0, limits.maxFailureNotes).join('; ');
    const more = failed.length > limits.maxFailureNotes ? `; and ${failed.length - limits.maxFailureNotes} more` : '';
    notes.push(`${failed.length} table(s) could not be described, so their columns are not listed: ${named}${more}.`);
  }

  return { engine: scope.engine, database: scope.database, defaultSchema: scope.defaultSchema ?? null, schemas, tables, semanticViews: [], profiles: [], notes, queries };
}
