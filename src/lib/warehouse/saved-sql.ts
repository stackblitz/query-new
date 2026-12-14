import { withQueryLog, type QueryLogContext } from '@/lib/warehouse/query-log';
import type { QueryDeadline } from './deadlines';
import { connectionDialect } from './dialect-hints';
import { LARGE_RESULT_MAX_BYTES } from './result-size';
import type { RunConnection } from './run-connections';
import type { ConnectionType, QueryParams, QueryResult, SqlDialect, WarehouseAdapter, WarehouseClient } from './types';

// Saved SQL on a connection of another engine than Snowflake: the
// artifact re-run, CSV downloads, workflow app queries, scheduled queries,
// dashboard refresh and widget validation run it as run_sql does (W.9). The
// connection's adapter connects under the org's host policy, and its runQuery
// applies the dialect's read-only guard, the row cap and the deadline
// (deadlines.ts); withQueryLog adds the org's limits and query history.
// Snowflake connections keep their pooled logins (snowflake/resolve.ts) and run
// on SnowflakeClient.runQuery (workflow app queries, dashboard widget
// refresh and validation, CSV downloads and scheduled queries):
// connectWarehouse's `chosen.type` tells a caller which client a
// connection takes.

/**
 * The most rows a saved query that has no cap of its own (a widget refresh or
 * validation, a scheduled query) reads on another engine, and on Snowflake too:
 * a widget refresh or validation (before, uncapped there, every row
 * was stored in the widget's config and sent to each viewer) and a scheduled
 * query. runQuery needs one. More is refused (SavedSqlRowLimitError)
 * rather than cut, so a chart or an alert never reads part of a result as all of it;
 * a scheduled query whose threshold doesn't read every row keeps the first rows and
 * says so (scheduler/truncated-run.ts).
 */
export const SAVED_SQL_MAX_ROWS = 100_000;

/** A saved query that returned more than SAVED_SQL_MAX_ROWS rows. */
export class SavedSqlRowLimitError extends Error {
  constructor() {
    super(`The query returned more than ${SAVED_SQL_MAX_ROWS.toLocaleString('en-US')} rows. Aggregate or filter it.`);
    this.name = 'SavedSqlRowLimitError';
  }
}

/** An open client for a connection of another engine than Snowflake. Callers close it. */
export interface OtherEngineClient {
  connectionId: string;
  type: ConnectionType;
  dialect: SqlDialect;
  client: WarehouseClient;
  /** The adapter's: whether a failure is the SQL's fault rather than the engine's or the network's. */
  isInputError(error: unknown): boolean;
}

/**
 * Opens the org's connection `id` through its adapter, under the org's host
 * policy: what the agent's run_sql connects with (run-connections.ts).
 * `adapters` stands in for an engine's (tests). Rejects with the reason, never
 * a secret value: unknown, disabled, a secret that doesn't resolve, or the
 * adapter's connect error.
 */
export async function connectOtherEngine(
  orgId: string,
  id: string,
  adapters?: Partial<Record<ConnectionType, WarehouseAdapter<never>>>,
): Promise<OtherEngineClient> {
  // Imported on use, as in run-connections.ts: the drivers load only for an engine that needs them.
  const [{ getConnection }, { hostPolicyForOrg }] = await Promise.all([import('./connections'), import('@/lib/orgs/platform')]);
  const resolved = await getConnection(orgId, id);
  if (!resolved) throw new Error(`no connection "${id}" is stored`);
  const adapter = (adapters?.[resolved.type] ?? resolved.adapter) as WarehouseAdapter<typeof resolved.settings>;
  const client = await adapter.connect(resolved.settings, resolved.secrets, { hostPolicy: hostPolicyForOrg(orgId) });
  return {
    connectionId: resolved.id,
    type: resolved.type,
    dialect: connectionDialect(resolved.type, resolved.type === 'mysql' ? resolved.settings : undefined),
    client,
    isInputError: (error) => adapter.isInputError(error),
  };
}

/**
 * The dialect of the org's connection `id` (none: its default, once the one-time
 * pin has run, as savedSqlDialects), for SQL the app writes with literals inlined
 * (a dashboard drill-down) before it runs there, or checks before it saves.
 * Snowflake when the connection isn't found or the config can't be read: such
 * SQL still runs through its own connection's read-only guard.
 */
export async function savedSqlDialect(orgId: string, id: string | null | undefined): Promise<SqlDialect> {
  try {
    const { listRunConnections } = await import('./run-connections');
    const list = await listRunConnections(orgId);
    const connection = id ? list.find((c) => c.id === id) : list.find((c) => c.default);
    // Until the pin has run, SQL with no connection is Snowflake SQL; read only when that changes the answer.
    // savedSqlDialectIn's rule, copied (route tests mock run-connections wholesale): keep the two in sync.
    if (!id && connection && connection.dialect !== 'snowflake') {
      const { unsetSavedSqlFollowsDefault } = await import('./pin-off-snowflake-defaults');
      if (!(await unsetSavedSqlFollowsDefault())) return 'snowflake';
    }
    return connection?.dialect ?? 'snowflake';
  } catch (error) {
    console.error(`[saved-sql] Could not read the dialect of connection "${id ?? '(default)'}":`, error instanceof Error ? error.message : error);
    return 'snowflake';
  }
}

/**
 * savedSqlDialectIn for the org's connections, read once: the dialect of saved SQL by the connection it records (none:
 * the default's, once the one-time pin has run). `list`: the run's connections, when the caller has them. Snowflake
 * for every id when the config can't be read, as savedSqlDialect.
 */
export async function savedSqlDialects(orgId: string, list?: readonly RunConnection[]): Promise<(id: string | null | undefined) => SqlDialect> {
  let connections: readonly RunConnection[] = [];
  try {
    connections = list ?? (await (await import('./run-connections')).listRunConnections(orgId));
  } catch (error) {
    console.error('[saved-sql] Could not read the dialects of the connections:', error instanceof Error ? error.message : error);
  }
  const { savedSqlDialectIn } = await import('./run-connections');
  // Only a default of another engine makes the pin matter; it is read once, and only then.
  let unsetFollowsDefault = true;
  if (savedSqlDialectIn(connections, undefined) !== 'snowflake') {
    const { unsetSavedSqlFollowsDefault } = await import('./pin-off-snowflake-defaults');
    unsetFollowsDefault = await unsetSavedSqlFollowsDefault();
  }
  return (id) => savedSqlDialectIn(connections, id, unsetFollowsDefault);
}

export interface RunSavedSqlOptions {
  maxRows: number;
  /** As RunQueryOptions.maxBytes: the adapter's default without one. */
  maxBytes?: number;
  /** Binds in the dialect's style (parameterizeQuery with the connection's dialect). */
  params?: QueryParams;
  log: QueryLogContext | undefined;
  deadline: QueryDeadline;
}

/**
 * Runs `sql` on `target` as run_sql does (executeQuerySnowflake): the adapter's
 * runQuery under the org's query log and limits, cancelled at the deadline or
 * when its signal aborts.
 */
export function runOnOtherEngine(target: Pick<OtherEngineClient, 'client'>, sql: string, { maxRows, maxBytes, params, log, deadline }: RunSavedSqlOptions): Promise<QueryResult> {
  return withQueryLog(
    log,
    sql,
    () =>
      target.client.runQuery(sql, {
        maxRows,
        ...(maxBytes !== undefined && { maxBytes }),
        timeoutMs: deadline.timeoutMs,
        ...(params !== undefined && { params }),
        ...(deadline.signal && { signal: deadline.signal }),
      }),
    // As run_sql's history counts them: one past the cap when truncated.
    (r) => r.rows.length + (r.truncated ? 1 : 0),
    (error) => target.client.errorCode(error),
    (r) => r.usage.bytesProcessed,
  );
}

/**
 * runOnOtherEngine capped at SAVED_SQL_MAX_ROWS, refusing a larger result (SavedSqlRowLimitError), and at
 * LARGE_RESULT_MAX_BYTES (ResultTooLargeError).
 */
export async function runWholeOnOtherEngine(target: Pick<OtherEngineClient, 'client'>, sql: string, options: Omit<RunSavedSqlOptions, 'maxRows' | 'maxBytes'>): Promise<QueryResult> {
  const result = await runOnOtherEngine(target, sql, { ...options, maxRows: SAVED_SQL_MAX_ROWS, maxBytes: LARGE_RESULT_MAX_BYTES });
  if (result.truncated) throw new SavedSqlRowLimitError();
  return result;
}
