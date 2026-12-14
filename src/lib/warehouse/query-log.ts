import { createHash } from 'node:crypto';
import { and, desc, eq, gte, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, getPool } from '@/lib/db';
import { profiles, warehouseQueryLog } from '@/lib/db/schema';
import { cursorTimestamp, decodeCursor, encodeCursor, type Page } from '@/lib/keyset';
import { trackQueryHealth } from './query-health';
import { QueryRefusedError, queryErrorCode, REFUSED_BY_LIMIT, storedErrorCode, WarehouseLimitError } from './query-errors';
import { admitWarehouseQuery, noteWarehouseQueryDuration } from './warehouse-limits';
import { assertTableAccess } from './table-access';
import type { WarehousePurpose } from './types';

// Warehouse query history: one warehouse_query_log row per
// user-meaningful query, with its SQL (capped at MAX_LOGGED_SQL_BYTES), for the org's admins
// (Settings → Admin → Query history). stdout never gets the text: a failed
// write logs the digest and the error's code only.
//
// Logged, by passing a QueryLogContext where the query runs: runQuery
// (agent run_sql, artifact re-runs, CSV downloads, scheduled queries
// and their reports), dashboard widget queries (refresh and the agent's
// validate_dashboard_widgets, and a certification review's pre-audit),
// workflow app queries (the app bridge and save_app_query's test run), and
// check_data_availability's freshness MAX() on another engine's default,
// which reads the table rather than its metadata. A query
// runQuery refuses (not read-only) is logged too, error_code 'refused': nothing
// ran, but someone tried. Its text is not stored (REFUSED_SQL_PLACEHOLDER, the
// digest only): such statements (ALTER USER ... PASSWORD=, CREATE STAGE ...
// CREDENTIALS=) can carry secrets. The dashboard widget paths refuse such SQL before
// they log, so it doesn't appear for them. A query refused by the org's
// warehouse limits (warehouse-limits.ts) is logged as 'refused-by-limit', its
// text likewise not stored.
//
// Not logged: metadata and introspection the app issues itself (list_tables,
// describe_table and object lookups, scoping's SHOW commands, the onboarding
// drafter's metadata collection), the health check's SELECT 1 and connection
// tests. They carry no user data and would drown the history.
//
// Impersonation: user_id is the user acted as, acting_user_id the admin
// (queryLogUser). Agent runs record only the run's user: a run row doesn't
// keep who started it while impersonating, and the worker runs it later.

/**
 * What history rows say a query was for: the WarehousePurposes that log
 * (onboarding reads only metadata) and a certification review's pre-audit.
 */
export const QUERY_LOG_PURPOSES = [
  'agent-run',
  'download',
  'artifact-query',
  'workflow-app',
  'dashboard-refresh',
  'scheduled-query',
  'certification',
  'eval',
] as const satisfies readonly (WarehousePurpose | 'certification')[];

export type QueryLogPurpose = (typeof QUERY_LOG_PURPOSES)[number];

/** sql_text for a refused statement: only its digest is kept. */
export const REFUSED_SQL_PLACEHOLDER = '[refused statement not stored]';

/** At most this much of a query's SQL is stored (64 KB, cut on a UTF-8 boundary); the digest covers all of it. */
export const MAX_LOGGED_SQL_BYTES = 64 * 1024;

/** Who ran a query and what for. The refs say where it came from; all optional. */
export interface QueryLogContext {
  orgId: string;
  /** The user whose action this is (a scheduled query's owner); null when nobody is. */
  userId: string | null;
  /** The admin acting as userId while impersonating, or who clicked Run now on a scheduled query. */
  actingUserId?: string | null;
  purpose: QueryLogPurpose;
  sessionId?: string | null;
  runId?: string | null;
  dashboardId?: string | null;
  scheduledQueryId?: string | null;
  workflowId?: string | null;
  /**
   * The org connection the query runs on, as resolved for it (ChosenConnection,
   * SnowflakeClient.connectionId), not the id asked for: none asked is the
   * default, which can change. Required so no writer leaves it out; null only
   * where the caller's client doesn't know its connection.
   */
  connectionId: string | null;
  /**
   * The caller already applied the org's warehouse limits (checkWarehouseLimits)
   * and decided this query runs: a scheduled query, whose alert must not be lost,
   * or a dashboard refresh, admitted or refused whole.
   */
  skipLimitCheck?: boolean;
}

/**
 * The context for an agent tool call's queries (ConnectorContext's fields);
 * none without the run's org, which every run sets.
 */
// No workflowId: the agent's connector context doesn't carry one, so a workflow
// run's run_sql rows link through run_id instead.
export function agentQueryLog(ctx: { orgId?: string; userId?: string; runId?: string; dashboardId?: string; connectionId?: string }): QueryLogContext | undefined {
  if (!ctx.orgId) return undefined;
  return {
    orgId: ctx.orgId,
    userId: ctx.userId ?? null,
    purpose: 'agent-run',
    runId: ctx.runId ?? null,
    dashboardId: ctx.dashboardId ?? null,
    connectionId: ctx.connectionId ?? null,
  };
}

/** userId and actingUserId for a getAuthenticatedUser() user: the admin's own id while impersonating. */
export function queryLogUser(user: { id: string; realUserId?: string }): { userId: string; actingUserId: string | null } {
  return { userId: user.id, actingUserId: user.realUserId ?? null };
}

/** `sqlText` cut to MAX_LOGGED_SQL_BYTES of UTF-8, and whether it was cut. */
export function capSql(sqlText: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(sqlText, 'utf8') <= MAX_LOGGED_SQL_BYTES) return { text: sqlText, truncated: false };
  // A character split by the cut decodes to U+FFFD; drop it.
  const text = Buffer.from(sqlText, 'utf8').subarray(0, MAX_LOGGED_SQL_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
  return { text, truncated: true };
}

// The shared pool is busy when a checkout would wait: the history write is
// then skipped rather than queued in front of the app's own queries.
function poolUnderPressure(): boolean {
  const pool = getPool();
  const max = (pool as unknown as { options?: { max?: number } }).options?.max ?? 10;
  return pool.waitingCount > 0 || (pool.totalCount >= max && pool.idleCount === 0);
}

const SKIP_WARN_INTERVAL_MS = 60_000;
const skipped = { count: 0, lastWarnAt: 0 };

/** Writes skipped under pool pressure since the process started. */
export function skippedQueryLogWrites(): number {
  return skipped.count;
}

function skipUnderPressure(): void {
  skipped.count++;
  const now = Date.now();
  if (now - skipped.lastWarnAt < SKIP_WARN_INTERVAL_MS) return;
  skipped.lastWarnAt = now;
  console.warn(`[query-log] database pool busy: skipped query history writes (${skipped.count} since start)`);
}

/** The id logs use for a query instead of its text: sha256, first 12 hex chars. */
export function sqlDigest(sqlText: string): string {
  return createHash('sha256').update(sqlText).digest('hex').slice(0, 12);
}

/**
 * Runs `run` and, with a context, records the query once it settles. The
 * write is fire-and-forget: it never delays or fails the query. Errors are
 * rethrown unchanged.
 *
 * A failed query is recorded as `errorCodeOf` reads it: the engine's own code,
 * from the client that ran it (WarehouseClient.errorCode). No
 * default: Snowflake's queryErrorCode misreads another engine's errors.
 *
 * With a context, the org's table access rules for its user (tableAccess,
 * table-access.ts) are checked first: a refusal is recorded like the
 * read-only guard's (error_code 'refused', text not stored) and a
 * TableAccessRefusedError thrown, without calling `run`. Then the org's
 * warehouse limits (unless skipLimitCheck): over one, `run` is not called, the
 * refusal is recorded (error_code 'refused-by-limit') and a WarehouseLimitError
 * thrown.
 *
 * With a connection id, the outcome of `run` also goes to the connection's
 * health (W.12, warehouse/query-health.ts), as fire-and-forget as the log.
 *
 * `bytesProcessedOf` reads the bytes the engine reports for a successful
 * query (QueryUsage.bytesProcessed); without it, or when it reports
 * none, bytes_processed stays null.
 */
export async function withQueryLog<T>(
  log: QueryLogContext | undefined,
  sqlText: string,
  run: () => Promise<T>,
  rowCountOf: (result: T) => number,
  errorCodeOf: (error: unknown) => string,
  bytesProcessedOf?: (result: T) => number | undefined,
): Promise<T> {
  if (!log) return run();
  try {
    await assertTableAccess(log, sqlText);
  } catch (error) {
    recordWarehouseQuery(log, sqlText, null, 0, queryErrorCode(error), error instanceof QueryRefusedError, null);
    throw error;
  }
  if (!log.skipLimitCheck) {
    try {
      await admitWarehouseQuery(log.orgId);
    } catch (error) {
      recordWarehouseQuery(log, sqlText, null, 0, queryErrorCode(error), error instanceof WarehouseLimitError, null);
      throw error;
    }
  }
  const start = Date.now();
  const health = log.connectionId === null ? undefined : trackQueryHealth(log.orgId, log.connectionId, { at: new Date(start), busy: poolUnderPressure });
  let result: T;
  try {
    result = await run();
  } catch (error) {
    noteWarehouseQueryDuration(log.orgId, Date.now() - start);
    recordWarehouseQuery(log, sqlText, null, Date.now() - start, failureCode(error, errorCodeOf), error instanceof QueryRefusedError || error instanceof WarehouseLimitError, null);
    void health?.({ ok: false, error });
    throw error;
  }
  const durationMs = Date.now() - start;
  noteWarehouseQueryDuration(log.orgId, durationMs);
  // A throwing rowCountOf must not turn the successful query into a failure.
  let rowCount: number | null = null;
  try {
    rowCount = rowCountOf(result);
  } catch {
    // Recorded without a row count.
  }
  recordWarehouseQuery(log, sqlText, rowCount, durationMs, null, false, storedBytes(result, bytesProcessedOf));
  void health?.({ ok: true });
  return result;
}

// A warehouse limit is the org's, which no engine's code knows. A code function
// that throws must not replace the query's own error: the row is still written.
function failureCode(error: unknown, errorCodeOf: (error: unknown) => string): string {
  if (error instanceof WarehouseLimitError) return REFUSED_BY_LIMIT;
  try {
    return errorCodeOf(error);
  } catch {
    return 'no code';
  }
}

// An engine's reported bytes, as bytes_processed stores them: a whole number
// within what the bigint column reads back exactly, else none. Like rowCountOf,
// a throwing reader must not turn the successful query into a failure.
function storedBytes<T>(result: T, bytesProcessedOf: ((result: T) => number | undefined) | undefined): number | null {
  try {
    const bytes = bytesProcessedOf?.(result);
    return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

// `refused`: nothing ran, so the text isn't stored. Told by the error's class, not
// its code: an engine's code for a refusal can be its own (BigQuery's 'refused-bytes').
function recordWarehouseQuery(
  log: QueryLogContext,
  sqlText: string,
  rowCount: number | null,
  durationMs: number,
  errorCode: string | null,
  refusedError: boolean,
  bytesProcessed: number | null,
): void {
  const digest = sqlDigest(sqlText);
  try {
    if (poolUnderPressure()) return skipUnderPressure();
    // A limit refusal comes before runQuery's read-only check, so its text may be a refused statement too.
    const refused = refusedError || errorCode === 'refused' || errorCode === REFUSED_BY_LIMIT;
    const stored = refused ? { text: REFUSED_SQL_PLACEHOLDER, truncated: false } : capSql(sqlText);
    db.insert(warehouseQueryLog)
      .values({
        orgId: log.orgId,
        userId: log.userId,
        actingUserId: log.actingUserId ?? null,
        purpose: log.purpose,
        sessionId: log.sessionId ?? null,
        runId: log.runId ?? null,
        dashboardId: log.dashboardId ?? null,
        scheduledQueryId: log.scheduledQueryId ?? null,
        workflowId: log.workflowId ?? null,
        connectionId: log.connectionId,
        sqlText: stored.text,
        sqlTruncated: stored.truncated,
        sqlDigest: digest,
        rowCount,
        durationMs,
        bytesProcessed,
        errorCode: errorCode === null ? null : storedErrorCode(errorCode),
      })
      .then(undefined, (error: unknown) => logWriteFailure(digest, log.purpose, error));
  } catch (error) {
    logWriteFailure(digest, log.purpose, error);
  }
}

// Drizzle's error message quotes the INSERT's params, the SQL text among
// them: only the Postgres code (or the error's name) is logged.
function logWriteFailure(digest: string, purpose: string, error: unknown): void {
  const cause = error instanceof Error && typeof error.cause === 'object' && error.cause !== null ? (error.cause as { code?: unknown }) : {};
  const code = typeof cause.code === 'string' ? cause.code : error instanceof Error ? error.name : 'unknown';
  console.error(`[query-log] failed to record query sql ${digest} (${purpose}): ${code}`);
}

export interface WarehouseQueryFilters {
  /** The profile id of the user who ran them. */
  userId?: string;
  purpose?: string;
  /** The org connection they ran on (idx_warehouse_query_log_org_connection_created); rows logged before it was recorded have none and never match. */
  connectionId?: string;
  from?: Date;
  /** Exclusive. */
  to?: Date;
}

export interface WarehouseQueryRow {
  id: string;
  createdAt: string;
  userId: string | null;
  userEmail: string | null;
  /** The admin acting as the user (impersonation), or who clicked Run now. */
  actingUserId: string | null;
  actingUserEmail: string | null;
  purpose: string;
  sessionId: string | null;
  runId: string | null;
  dashboardId: string | null;
  scheduledQueryId: string | null;
  workflowId: string | null;
  /** The connection the query ran on; null when logged before that was recorded. */
  connectionId: string | null;
  sqlText: string;
  sqlTruncated: boolean;
  sqlDigest: string;
  rowCount: number | null;
  durationMs: number;
  errorCode: string | null;
}

/**
 * The connection ids `orgId`'s query history names, sorted: query history's
 * filter offers those no longer in the org's config. Rows from
 * before the connection was recorded (null) name none.
 */
export async function listQueryLogConnectionIds(orgId: string): Promise<string[]> {
  const t = warehouseQueryLog;
  const rows = await db
    .selectDistinct({ connectionId: t.connectionId })
    .from(warehouseQueryLog)
    .where(and(eq(warehouseQueryLog.orgId, orgId), isNotNull(t.connectionId)))
    .orderBy(t.connectionId);
  return rows.flatMap((r) => (r.connectionId ? [r.connectionId] : []));
}

/** `orgId`'s queries, newest first, `limit` per page from `cursor` (from a previous page's nextCursor). */
export async function listWarehouseQueries(
  orgId: string,
  filters: WarehouseQueryFilters,
  { limit, cursor }: { limit: number; cursor?: string | null },
): Promise<Page<WarehouseQueryRow>> {
  const t = warehouseQueryLog;
  const acting = alias(profiles, 'acting');
  const after = cursor ? decodeCursor(cursor) : null;
  const where: SQL[] = [];
  if (filters.userId) where.push(eq(t.userId, filters.userId));
  if (filters.purpose) where.push(eq(t.purpose, filters.purpose));
  if (filters.connectionId) where.push(eq(t.connectionId, filters.connectionId));
  if (filters.from) where.push(gte(t.createdAt, filters.from));
  if (filters.to) where.push(lt(t.createdAt, filters.to));
  if (after) where.push(sql`(${t.createdAt}, ${t.id}) < (${after.createdAt}::timestamptz, ${after.id}::uuid)`);

  const rows = await db
    .select({
      id: t.id,
      cursorAt: cursorTimestamp(t.createdAt),
      createdAt: t.createdAt,
      userId: t.userId,
      userEmail: profiles.email,
      actingUserId: t.actingUserId,
      actingUserEmail: acting.email,
      purpose: t.purpose,
      sessionId: t.sessionId,
      runId: t.runId,
      dashboardId: t.dashboardId,
      scheduledQueryId: t.scheduledQueryId,
      workflowId: t.workflowId,
      connectionId: t.connectionId,
      sqlText: t.sqlText,
      sqlTruncated: t.sqlTruncated,
      sqlDigest: t.sqlDigest,
      rowCount: t.rowCount,
      durationMs: t.durationMs,
      errorCode: t.errorCode,
    })
    .from(warehouseQueryLog)
    .leftJoin(profiles, eq(profiles.id, t.userId))
    .leftJoin(acting, eq(acting.id, t.actingUserId))
    .where(and(eq(warehouseQueryLog.orgId, orgId), ...where))
    .orderBy(desc(t.createdAt), desc(t.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ cursorAt: _cursorAt, createdAt, ...row }) => ({ ...row, createdAt: createdAt.toISOString() })),
    nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.cursorAt, id: last.id }) : null,
  };
}
