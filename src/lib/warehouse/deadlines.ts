import type { QueryLogPurpose } from '@/lib/warehouse/query-log';

// The client-side deadline of each warehouse query path. At the
// deadline, or when the caller's signal aborts (a stopped or timed-out run, a
// dropped request), the query is cancelled on the warehouse: through the
// adapter's runQuery (RunQueryOptions.timeoutMs and signal) on every engine,
// and the same statement cancel for the app's Snowflake queries
// (snowflake/connection.ts withStatementDeadline).
//
// No org setting holds a per-query limit (org.yaml `limits` caps queries per
// hour and seconds per day, not one query's length), so these are defaults.
// The warehouse's own limits still apply when lower: Snowflake's
// STATEMENT_TIMEOUT_IN_SECONDS (account, user or warehouse), ClickHouse's
// max_execution_time (MAX_EXECUTION_TIME_S, 300s).
//
// Each statement also carries a limit the warehouse enforces itself, so it
// stops when this process dies before its timer fires (a deploy, an OOM kill):
// Snowflake's STATEMENT_TIMEOUT_IN_SECONDS (SERVER_TIMEOUT_MARGIN_MS
// past the deadline), statement_timeout on Postgres and Redshift,
// max_execution_time on MySQL (max_statement_time on MariaDB), BigQuery's
// jobTimeoutMs (under the project or organization default_query_job_timeout_ms;
// none past 5 minutes when that can't be read), each never above a lower one the customer already has.
// ClickHouse's max_execution_time is never above the MAX of the profile's
// constraint on it, the customer's cap; its default isn't one, since the setup
// guide's (60s) expects more. Databricks' Statement Execution API
// can't carry one, so its Test connection warns when the warehouse's or the
// workspace's STATEMENT_TIMEOUT is longer than the longest deadline here.

/**
 * How long a caller waits on a pooled Snowflake login. The SDK's
 * login retries go on for minutes, and every caller of the connection waits on
 * the one login. Its `timeout` option can't shorten them: that is the HTTP
 * timeout of every request on the connection, statements included. Below every
 * QUERY_DEADLINES_MS entry, so a stuck login fails sooner than any query could.
 * A caller that passes its deadline stops waiting sooner, at that deadline or
 * its signal; the routes start theirs before the login (startQueryDeadline), so
 * the login counts against it. The SDK login itself can't be
 * aborted: it runs until the SDK settles it.
 */
export const POOLED_LOGIN_TIMEOUT_MS = 30_000;

/** How long past the client's deadline Snowflake's own limit is set: the client cancels first, and reports a QueryTimeoutError. */
export const SERVER_TIMEOUT_MARGIN_MS = 10_000;

export interface QueryDeadline {
  /** The query is cancelled, and the call rejects with QueryTimeoutError, after this long. */
  timeoutMs: number;
  /** Aborting it cancels the query the same way. */
  signal?: AbortSignal;
}

/** Inside the 120s maxDuration of the routes that wait on one query, so it is cancelled before the request is cut. */
const ROUTE_QUERY_TIMEOUT_MS = 110_000;

/** A sub-agent's time limit (SUBAGENT_SPAWN_OPTIONS); a run's Stop or MAX_RUNTIME_MS cancels sooner, through its signal. */
const RUN_QUERY_TIMEOUT_MS = 10 * 60_000;

/**
 * What a deadline is for: a logged query's purpose, or 'metadata', the agent's
 * catalog lookups (list_tables, describe_table, check_data_availability), which
 * aren't in the query history.
 */
export type QueryDeadlinePurpose = QueryLogPurpose | 'metadata';

export const QUERY_DEADLINES_MS: Record<QueryDeadlinePurpose, number> = {
  'agent-run': RUN_QUERY_TIMEOUT_MS,
  certification: RUN_QUERY_TIMEOUT_MS,
  eval: RUN_QUERY_TIMEOUT_MS,
  'artifact-query': ROUTE_QUERY_TIMEOUT_MS,
  download: ROUTE_QUERY_TIMEOUT_MS,
  'workflow-app': ROUTE_QUERY_TIMEOUT_MS,
  // Per widget query; the route has no maxDuration of its own.
  'dashboard-refresh': 5 * 60_000,
  // Nobody waits on it, but it holds the schedule's advisory lock.
  'scheduled-query': 30 * 60_000,
  // Per statement (SHOW, DESCRIBE, include_stats' COUNT(*)) or per adapter
  // introspection call. SHOW and DESCRIBE run in Snowflake's cloud services and
  // usually answer in under a second; this leaves room for a SHOW OBJECTS IN
  // DATABASE over thousands of objects, or a COUNT(*) that waits on a suspended
  // warehouse to resume. Twice the adapters' own introspection bound (30s), and
  // far inside the run's 10 minutes: a stuck lookup fails one tool call, and the
  // agent can retry or narrow it.
  metadata: 60_000,
};

/** The deadline for a query run for `purpose`, cancelled early when `signal` aborts. */
export function queryDeadline(purpose: QueryDeadlinePurpose, signal?: AbortSignal): QueryDeadline {
  return { timeoutMs: QUERY_DEADLINES_MS[purpose], ...(signal && { signal }) };
}

/**
 * queryDeadline(purpose, signal), counted from now, for a caller that connects
 * before its query: pass `left()` to the connect and to the query, so the
 * Snowflake login or another engine's connect counts against the deadline the
 * route's maxDuration was sized for. Other engines' connect()
 * timeouts (10s by default; BigQuery connects without a request) are below
 * every QUERY_DEADLINES_MS entry. At least 1ms: a query left with no time
 * times out at once instead of getting a fresh deadline.
 */
export function startQueryDeadline(purpose: QueryDeadlinePurpose, signal?: AbortSignal): { left(): QueryDeadline } {
  const endsAt = Date.now() + QUERY_DEADLINES_MS[purpose];
  return { left: () => ({ timeoutMs: Math.max(1, endsAt - Date.now()), ...(signal && { signal }) }) };
}
