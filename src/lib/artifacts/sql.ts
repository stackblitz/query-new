import type { ArtifactQueryParams, ChartConfig, QuerySource, StatementConnection, TableData } from '@/types';

/** The SQL behind an artifact's rows and how it was run (artifacts.query / query_params). */
export interface ArtifactQuery {
  sql: string;
  params: ArtifactQueryParams;
  /** The org connection the SQL ran on (artifacts.connection_id); absent: the org's default. */
  connectionId?: string;
}

/** Artifact types whose data is query rows, so their SQL can be shown and re-run. */
export const SQL_ARTIFACT_TYPES = ['chart', 'table'] as const;
export type SqlArtifactType = (typeof SQL_ARTIFACT_TYPES)[number];

export function isSqlArtifactType(type: string): type is SqlArtifactType {
  return (SQL_ARTIFACT_TYPES as readonly string[]).includes(type);
}

/** The columns a chart reads from each row. */
export function chartColumns(chart: ChartConfig): string[] {
  const y = Array.isArray(chart.yAxis) ? chart.yAxis : [chart.yAxis];
  const sankey = chart.sankey ? [chart.sankey.sourceKey, chart.sankey.targetKey, chart.sankey.valueKey] : [];
  return [...new Set([chart.xAxis, ...y, ...sankey].filter((c): c is string => typeof c === 'string' && c !== ''))];
}

interface LoggedQuery {
  sql: string;
  params: ArtifactQueryParams;
  connectionId?: string;
  columns: string[];
  rowCount: number;
}

/**
 * The successful run_sql calls of one run, so a chart can be traced
 * back to the SQL behind it. generate_chart gets its rows from the model, not
 * from a query, so the link is inferred: the one query whose result has every
 * column the chart reads and the chart's row count (the result passed through
 * as-is). A chart whose rows differ in count (filtered, aggregated, pivoted),
 * whose columns no query returned, or that more than one distinct query
 * (connection, SQL and params) fits gets none: a re-run would replace its rows
 * with the wrong query's, or run it on the wrong database. Same-count transformations under the same column names (a
 * cumulative sum) can't be told apart and still link.
 */
export function createRunQueryLog() {
  const queries: LoggedQuery[] = [];
  return {
    record(sql: string, params: ArtifactQueryParams, result: { columns: string[]; row_count: number }, connectionId?: string) {
      queries.push({ sql, params, connectionId, columns: result.columns, rowCount: result.row_count });
    },
    sourceFor(chart: ChartConfig): ArtifactQuery | null {
      const needed = chartColumns(chart);
      if (needed.length === 0) return null;
      const rowCount = chart.data?.length ?? 0;
      const matches = queries.filter((q) => q.rowCount === rowCount && needed.every((c) => q.columns.includes(c)));
      const [first] = matches;
      if (!first) return null;
      const key = (q: LoggedQuery) => JSON.stringify([q.connectionId ?? null, q.sql, q.params]);
      if (matches.some((q) => key(q) !== key(first))) return null;
      return { sql: first.sql, params: first.params, ...(first.connectionId !== undefined && { connectionId: first.connectionId }) };
    },
    /**
     * The connection the run's SQL ran on, as run_sql's results named it (W.9):
     * `fallback` (the run's) when it ran none, null when it ran on two or more,
     * which one reply-level connection can't name (statements record their own).
     */
    connection(fallback: string | undefined): string | null | undefined {
      const ids = new Set(queries.map((q) => q.connectionId ?? fallback));
      if (ids.size === 0) return fallback;
      return ids.size === 1 ? [...ids][0] : null;
    },
    /**
     * For a reply whose SQL ran on two or more (connection() null): each of
     * `shown`, the statements the reply shows, with the connection run_sql ran
     * it on, so its Download CSV posts that one. A statement that
     * ran on two connections, that no run_sql ran, or whose connection is
     * unknown is left out: its download takes the reply's.
     */
    statementConnections(fallback: string | undefined, shown: string[]): StatementConnection[] {
      const ranOn = new Map<string, Set<string | undefined>>();
      for (const q of queries) {
        const k = statementKey(q.sql);
        ranOn.set(k, (ranOn.get(k) ?? new Set()).add(q.connectionId ?? fallback));
      }
      const found = new Map<string, string>();
      for (const k of shown.map(statementKey)) {
        const ids = ranOn.get(k);
        const [only] = ids ?? [];
        if (ids?.size === 1 && only !== undefined) found.set(k, only);
      }
      return [...found].map(([sql, connection]) => ({ sql, connection }));
    },
    /**
     * Each connection the run's SQL ran on, in the order first used, with how
     * many distinct statements (by statementKey) ran there: the answer's
     * Sources line (W.11). Every statement run_sql ran, shown in the
     * reply or not. One whose connection is unknown is left out.
     */
    sources(fallback: string | undefined): QuerySource[] {
      const ranOn = new Map<string, Set<string>>();
      for (const q of queries) {
        const id = q.connectionId ?? fallback;
        if (id !== undefined) ranOn.set(id, (ranOn.get(id) ?? new Set()).add(statementKey(q.sql)));
      }
      return [...ranOn].map(([connection, statements]) => ({ connection, queries: statements.size }));
    },
  };
}

/**
 * What tells a statement an answer shows from the SQL run_sql ran: whitespace
 * runs collapsed and a final `;` dropped. Only to find the connection it ran
 * on, never to run.
 */
export function statementKey(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().replace(/;+$/, '').trimEnd();
}

/** The connection `sql`, a statement of an answer, ran on, when the answer recorded it. */
export function statementConnection(statements: StatementConnection[] | undefined, sql: string): string | undefined {
  const key = statementKey(sql);
  return statements?.find((s) => s.sql === key)?.connection;
}

export type RunQueryLog = ReturnType<typeof createRunQueryLog>;

/**
 * An artifact's data with fresh query rows, keeping its presentation (chart
 * type, axes, colours, title; a table's filter, search and expandable
 * columns that still exist).
 * Throws ArtifactResultError when the rows lack a column the chart plots.
 */
export function withQueryRows<T extends ChartConfig | TableData>(
  type: SqlArtifactType,
  data: T,
  result: { columns: string[]; rows: Record<string, unknown>[] },
): T {
  if (type === 'chart') {
    const chart = data as ChartConfig;
    const missing = chartColumns(chart).filter((c) => !result.columns.includes(c));
    if (missing.length > 0) {
      throw new ArtifactResultError(
        `The result has no ${missing.map((c) => `"${c}"`).join(', ')} column${missing.length > 1 ? 's' : ''}, which the chart plots. Keep those column names (alias them with AS).`,
      );
    }
    return { ...chart, data: result.rows as ChartConfig['data'] } as T;
  }
  const table = data as TableData;
  const has = (c: string) => result.columns.includes(c);
  const { searchColumn, expandable, ...rest } = table;
  const filterColumns = table.filterColumns?.filter(has);
  return {
    ...rest,
    columns: result.columns,
    rows: result.rows,
    ...(table.filterColumns && { filterColumns }),
    ...(searchColumn !== undefined && has(searchColumn) && { searchColumn }),
    ...(expandable && has(expandable.column) && has(expandable.idColumn) && { expandable }),
  } as T;
}

/** A chart or table a run produced, with the SQL behind it when known. */
export interface RunArtifact {
  type: string;
  data: unknown;
  query: ArtifactQuery | null;
}

/** What a run artifact keeps in message metadata: no SQL, as before. */
export function toMessageArtifact({ type, data }: RunArtifact): { type: string; data: unknown } {
  return { type, data };
}

/** The artifacts-row columns for a run artifact, SQL included. */
export function toArtifactColumns(artifact: RunArtifact) {
  return {
    type: artifact.type,
    data: artifact.data as ChartConfig,
    query: artifact.query?.sql ?? null,
    queryParams: artifact.query?.params ?? null,
    ...(artifact.query?.connectionId !== undefined && { connectionId: artifact.query.connectionId }),
  };
}

/** Fresh rows that don't fit the artifact; the message is for the user. */
export class ArtifactResultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactResultError';
  }
}
