import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import {
  closedDaysThisMonth,
  mergeBudget,
  mergeLimits,
  monthlyResetText,
  platformBoundLimits,
  readLimitSettings,
  utcMonth,
} from '@/lib/agent/org-run-limits';
import type { LimitsSection } from '@/lib/org-config/schema';
import { REFUSED_BY_LIMIT, WarehouseLimitError } from './query-errors';

/**
 * Per-org caps on warehouse queries: a runaway guard on the
 * org's own warehouse (a script looping on MCP, a dashboard left refreshing),
 * not billing. They count warehouse_query_log, so they cover exactly what Query
 * history shows: every query that passes a QueryLogContext to withQueryLog,
 * which checks them before it runs one. Metadata and introspection queries
 * aren't logged, so they are neither counted nor refused.
 *
 * Accepted gaps, as for the run limits:
 * - admitWarehouseQuery reserves a slot atomically within this process (checks
 *   and increments the cached counter in the same synchronous step), but other
 *   processes running against the same database can overshoot by up to
 *   USAGE_TTL_MS worth of queries before the next read picks them up.
 * - The log write is fire-and-forget and skipped when the pool is busy
 *   (query-log.ts), so the counts can run low under load.
 * - Duration is wall time seen from here (queueing and fetch included), summed
 *   across concurrent queries. In-flight queries and queries running in other
 *   replicas can push past the warehouseQuerySecondsPerDay threshold before it
 *   is enforced; this is an approximate runaway guard, not a hard spend limit.
 *   No queries are cancelled.
 */

/** The caps with a platform default: rolling windows, a runaway guard. */
type RollingWarehouseLimitName = 'warehouseQueriesPerHour' | 'warehouseQuerySecondsPerDay';
/** Plus the monthly query-time budget, which an org sets for itself and has no default. */
export type WarehouseLimitName = RollingWarehouseLimitName | 'warehouseQuerySecondsPerMonth';

/** null = no limit. */
export type OrgWarehouseLimits = Record<WarehouseLimitName, number | null>;

export interface OrgWarehouseUsage {
  /** Queries run in the last hour, failed ones included. */
  queriesLastHour: number;
  /** Their summed duration over the last 24 hours, in whole seconds. */
  querySecondsLast24h: number;
  /** The same, this calendar month (UTC); read only when asked for. */
  querySecondsThisMonth?: number;
}

/**
 * Defaults for every org but the deployment's own, and the most such an org
 * may set. Sized to stop a runaway, not normal use:
 * - 1,000 queries an hour: an agent run makes ~5-20, so this is 50+ runs an
 *   hour (the run limit is 60) with room for dashboard refreshes; a loop
 *   firing every few seconds reaches it within the hour.
 * - 14,400 seconds (4 hours) of query time a day: a typical query takes
 *   seconds, so a day of heavy use stays well under it. This is an
 *   approximate guard: in-flight queries and cross-replica queries can
 *   overshoot the threshold; it is not a hard credit-spend limit and does
 *   not cancel running queries.
 */
export const TENANT_WAREHOUSE_LIMITS: Readonly<Record<RollingWarehouseLimitName, number>> = {
  warehouseQueriesPerHour: 1_000,
  warehouseQuerySecondsPerDay: 14_400,
};

/** The deployment's own org reads unset limits from its env, like the run limits. */
const DEPLOYMENT_ENV: Readonly<Record<RollingWarehouseLimitName, string>> = {
  warehouseQueriesPerHour: 'WAREHOUSE_LIMIT_QUERIES_PER_HOUR',
  warehouseQuerySecondsPerDay: 'WAREHOUSE_LIMIT_QUERY_SECONDS_PER_DAY',
};

/** How long a usage read is reused before the next check reads it again. */
export const USAGE_TTL_MS = 30_000;

/** The effective limits from the stored section, the env, the org and its platform overrides. Pure. */
export function mergeOrgWarehouseLimits(
  orgId: string,
  section: LimitsSection | undefined,
  env: Record<string, string | undefined> = process.env,
  overrides: LimitsSection = {},
): OrgWarehouseLimits {
  return {
    ...mergeLimits(orgId, section, TENANT_WAREHOUSE_LIMITS, DEPLOYMENT_ENV, env, overrides),
    warehouseQuerySecondsPerMonth: mergeBudget(section?.warehouseQuerySecondsPerMonth, overrides.warehouseQuerySecondsPerMonth),
  };
}

export async function resolveOrgWarehouseLimits(orgId: string): Promise<OrgWarehouseLimits> {
  const { section, overrides } = await readLimitSettings(orgId);
  return mergeOrgWarehouseLimits(orgId, section, process.env, overrides);
}

const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
// Refusals don't count: nothing ran, and counting them would keep a retrying
// client at its limit forever. The retention purge's daily totals leave them
// out by this too.
export const RAN = sql`(error_code IS NULL OR error_code NOT IN ('refused', ${REFUSED_BY_LIMIT}))`;

/**
 * The count behind the org's usage: one range scan of
 * idx_warehouse_query_log_org_created (org_id, created_at, id) over 24 hours,
 * which also covers today (UTC, from `dayStart`) for the monthly budget.
 * Exported for its EXPLAIN test.
 */
export function usageQuery(orgId: string, dayStart = utcMonth(Date.now()).dayStart) {
  return sql`
    SELECT
      COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 hour')::int AS queries_last_hour,
      COALESCE(SUM(duration_ms), 0)::bigint AS duration_ms_last_24h,
      COALESCE(SUM(duration_ms) FILTER (WHERE created_at >= ${ts(dayStart)}), 0)::bigint AS duration_ms_today
    FROM app.warehouse_query_log
    WHERE org_id = ${orgId} AND created_at >= NOW() - INTERVAL '24 hours'
      AND ${RAN}
  `;
}

const utcDate = (d: Date) => sql`${d.toISOString().slice(0, 10)}::date`;

/**
 * Query time on the org's days this month before today, read once a day
 * (closedDaysThisMonth): what the query history still holds, on the same index,
 * plus the daily totals of what the retention purge has deleted from it.
 * The purge moves each row from one to the other in one statement,
 * and this is one statement too, so it sees each row in exactly one of them.
 * Exported for its EXPLAIN test.
 */
export function monthDurationQuery(orgId: string, monthStart: Date, dayStart: Date) {
  return sql`
    SELECT (
      (SELECT COALESCE(SUM(duration_ms), 0)
       FROM app.warehouse_query_log
       WHERE org_id = ${orgId} AND created_at >= ${ts(monthStart)} AND created_at < ${ts(dayStart)}
         AND ${RAN})
      + (SELECT COALESCE(SUM(duration_ms), 0)
         FROM app.warehouse_query_daily_usage
         WHERE org_id = ${orgId} AND day >= ${utcDate(monthStart)} AND day < ${utcDate(dayStart)})
    )::bigint AS duration_ms_before_today
  `;
}

async function readUsage(orgId: string, now: number, month: boolean): Promise<RawUsage> {
  const { dayStart } = utcMonth(now);
  // One after the other, so a check holds one pooled connection at a time.
  const closedMs = month
    ? await closedDaysThisMonth(`warehouse:${orgId}`, now, async (from, to) => {
        const r = await runWithOrg(orgId, () => db.execute(monthDurationQuery(orgId, from, to)));
        return Number((r.rows[0] as Record<string, unknown> | undefined)?.duration_ms_before_today ?? 0);
      })
    : undefined;
  const result = await runWithOrg(orgId, () => db.execute(usageQuery(orgId, dayStart)));
  const row = (result.rows[0] ?? {}) as Record<string, unknown>;
  return {
    queriesLastHour: Number(row.queries_last_hour ?? 0),
    durationMs: Number(row.duration_ms_last_24h ?? 0),
    durationMsToday: Number(row.duration_ms_today ?? 0),
    closedMs,
  };
}

// Kept in milliseconds while cached, so the durations counted forward add up exactly.
interface RawUsage {
  queriesLastHour: number;
  durationMs: number;
  durationMsToday: number;
  /** This month before today; undefined when the month wasn't read. */
  closedMs?: number;
}

const inSeconds = ({ queriesLastHour, durationMs, durationMsToday, closedMs }: RawUsage): OrgWarehouseUsage => ({
  queriesLastHour,
  querySecondsLast24h: Math.floor(durationMs / 1000),
  ...(closedMs !== undefined ? { querySecondsThisMonth: Math.floor((closedMs + durationMsToday) / 1000) } : {}),
});

/** The org's warehouse usage, month to date included, read in the org's own scope. */
export async function getOrgWarehouseUsage(orgId: string, now = Date.now()): Promise<OrgWarehouseUsage> {
  return inSeconds(await readUsage(orgId, now, true));
}

const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * The first limit `usage` has reached, or null. Pure. The monthly budget
 * counts only when the usage has the month; `now` dates its reset.
 */
export function warehouseLimitVerdict(limits: OrgWarehouseLimits, usage: OrgWarehouseUsage, now = Date.now()): WarehouseLimitError | null {
  const { warehouseQueriesPerHour: perHour, warehouseQuerySecondsPerDay: perDay, warehouseQuerySecondsPerMonth: perMonth } = limits;
  if (perHour !== null && usage.queriesLastHour >= perHour) {
    return new WarehouseLimitError(
      'warehouseQueriesPerHour',
      `Your organization has run ${fmt(usage.queriesLastHour)} warehouse queries in the last hour, its limit of ${fmt(perHour)} an hour. Try again in a few minutes.`,
    );
  }
  // Monthly before daily, as for the LLM budgets: with both used up, the month's reset date is the one to show.
  const month = usage.querySecondsThisMonth;
  if (perMonth !== null && month !== undefined && month >= perMonth) {
    return new WarehouseLimitError(
      'warehouseQuerySecondsPerMonth',
      `Your organization has used its monthly warehouse query time budget (${fmt(month)} of ${fmt(perMonth)} seconds this month). Queries can run again on ${monthlyResetText(now)}, when it resets.`,
    );
  }
  if (perDay !== null && usage.querySecondsLast24h >= perDay) {
    return new WarehouseLimitError(
      'warehouseQuerySecondsPerDay',
      `Your organization has used its warehouse query time for the last 24 hours (${fmt(usage.querySecondsLast24h)} of ${fmt(perDay)} seconds). Queries can run again as earlier ones pass 24 hours old.`,
    );
  }
  return null;
}

interface CachedUsage {
  readAt: number;
  /** The UTC day it was read on: today's part starts afresh at midnight. */
  dayStart: number;
  /** Whether it has the month. */
  month: boolean;
  usage: Promise<RawUsage>;
  /** The read once it lands, counted forward by this process's queries since. */
  value?: RawUsage;
}

const usageCache = new Map<string, CachedUsage>();

/** Forget every cached usage read. For tests. */
export function clearWarehouseUsageCache(): void {
  usageCache.clear();
}

// Concurrent checks on a cold or expired entry share one read.
function cachedUsage(orgId: string, now: number, month: boolean): Promise<RawUsage> {
  const hit = usageCache.get(orgId);
  const dayStart = utcMonth(now).dayStart.getTime();
  if (hit && now - hit.readAt < USAGE_TTL_MS && hit.dayStart === dayStart && (hit.month || !month)) return hit.usage;
  const entry: CachedUsage = { readAt: now, dayStart, month, usage: readUsage(orgId, now, month) };
  usageCache.set(orgId, entry);
  entry.usage.then(
    (value) => { entry.value = value; },
    () => { if (usageCache.get(orgId) === entry) usageCache.delete(orgId); },
  );
  return entry.usage;
}

/**
 * The org's limits and its usage against them, for its admins (the Usage
 * page), with the limits a platform override sets: not from the usage cache,
 * but the month's days before today come from closedDaysThisMonth's
 * once-a-day read.
 */
export async function getOrgWarehouseLimitStatus(
  orgId: string,
): Promise<{ limits: OrgWarehouseLimits; usage: OrgWarehouseUsage; platformBound: WarehouseLimitName[] }> {
  const [{ section, overrides }, usage] = await Promise.all([readLimitSettings(orgId), getOrgWarehouseUsage(orgId)]);
  const limits = mergeOrgWarehouseLimits(orgId, section, process.env, overrides);
  return { limits, usage, platformBound: platformBoundLimits(limits, overrides) };
}

const LIMIT_NAMES: readonly WarehouseLimitName[] = [
  ...(Object.keys(TENANT_WAREHOUSE_LIMITS) as RollingWarehouseLimitName[]),
  'warehouseQuerySecondsPerMonth',
];

const noneSet = (limits: OrgWarehouseLimits) => LIMIT_NAMES.every((name) => limits[name] === null);

/**
 * Whether the org may run another warehouse query now, by the limits in
 * `checked`: the refusal, or null. With none of them set (the deployment's org
 * by default) it reads no usage. A failed read of the limits or the usage
 * admits the query: refusing every query in the org because the app database
 * hiccuped would hurt more than a missed cap.
 */
export async function checkWarehouseLimits(
  orgId: string,
  now = Date.now(),
  checked: readonly WarehouseLimitName[] = LIMIT_NAMES,
): Promise<WarehouseLimitError | null> {
  try {
    const resolved = await resolveOrgWarehouseLimits(orgId);
    const limits = Object.fromEntries(
      LIMIT_NAMES.map((name) => [name, checked.includes(name) ? resolved[name] : null]),
    ) as OrgWarehouseLimits;
    if (noneSet(limits)) return null;
    const usage = await cachedUsage(orgId, now, limits.warehouseQuerySecondsPerMonth !== null);
    return warehouseLimitVerdict(limits, inSeconds(usage), now);
  } catch (err) {
    console.error(`[warehouse-limits] limit check failed for org ${orgId}; admitting the query:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Checks whether the org may run another warehouse query and, if so, reserves
 * the slot by incrementing the in-process counter — verdict check and increment
 * happen in the same synchronous step with no await between, so concurrent
 * callers cannot both see the last free slot and both succeed. Throws on
 * refusal. Keep checkWarehouseLimits for read-only verdict checks.
 */
export async function admitWarehouseQuery(orgId: string, now = Date.now()): Promise<void> {
  let limits: OrgWarehouseLimits;
  let usage: RawUsage;
  try {
    limits = await resolveOrgWarehouseLimits(orgId);
    if (noneSet(limits)) return;
    usage = await cachedUsage(orgId, now, limits.warehouseQuerySecondsPerMonth !== null);
  } catch (err) {
    // Fail-open: a hiccup reading limits or usage must not block all queries.
    console.error(`[warehouse-limits] limit check failed for org ${orgId}; admitting the query:`, err instanceof Error ? err.message : err);
    return;
  }
  // The shared promise resolves to the same usage object for every caller.
  // No await between verdict and reservation: each sees the prior admission.
  const refusal = warehouseLimitVerdict(limits, inSeconds(usage), now);
  if (refusal) throw refusal;
  usage.queriesLastHour++;
}

/** Adds a query's duration to the org's cached usage, once it has run. */
export function noteWarehouseQueryDuration(orgId: string, durationMs: number): void {
  const value = usageCache.get(orgId)?.value;
  if (value) {
    value.durationMs += durationMs;
    value.durationMsToday += durationMs;
  }
}
