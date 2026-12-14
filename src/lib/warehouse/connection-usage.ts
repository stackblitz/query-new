import { and, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { warehouseQueryDailyUsage, warehouseQueryLog } from '@/lib/db/schema';
import { RAN } from './warehouse-limits';

// Queries per connection since a point in time (W.12 usage), for
// Settings → Databases' list ("412 queries in 7 days"), a connection's Usage
// tab, and the Usage and platform pages. Query history
// (warehouse_query_log) and what the retention purge moved out of it
// (warehouse_query_daily_usage, per UTC day) are summed: each query is in
// exactly one of the two. Refusals count in neither (RAN): nothing ran,
// and the purge leaves them out of the totals, so counting them in history
// would make a count drop as they age out. Rows logged before connections were
// recorded (a null or '' connection) count for no connection. Bytes are summed
// where the engine reported them (BigQuery, ClickHouse); a connection none of
// whose queries did has null bytes, not zero.

export interface ConnectionUsage {
  queries: number;
  /** Of them, the ones that failed; the purged days don't keep failures, so these are query history's only. */
  failed: number;
  durationMs: number;
  /** Bytes processed, summed over the queries whose engine reported them; null when none did. */
  bytesProcessed: number | null;
}

/** One connection's usage, for a list. */
export type ConnectionUsageRow = ConnectionUsage & { connectionId: string };

/** `usage` as a list, most queries first (then by id, so the order is stable). */
export function connectionUsageRows(usage: Map<string, ConnectionUsage> | undefined): ConnectionUsageRow[] {
  return [...(usage ?? [])]
    .map(([connectionId, u]) => ({ connectionId, ...u }))
    .sort((a, b) => b.queries - a.queries || a.connectionId.localeCompare(b.connectionId));
}

/** Each connection's usage in `orgId` since `since` (purged days from its UTC date on); a connection with none is left out. */
export async function connectionUsageSince(orgId: string, since: Date): Promise<Map<string, ConnectionUsage>> {
  const usage = await runWithOrg(orgId, () => connectionUsageByOrg([orgId], since));
  return usage.get(orgId) ?? new Map();
}

/**
 * connectionUsageSince for each of `orgIds`, keyed by org: an org with no usage
 * is left out. The caller sets the org context (runWithOrg for one org,
 * runCrossOrg for several, as the platform console does).
 */
export async function connectionUsageByOrg(orgIds: string[], since: Date): Promise<Map<string, Map<string, ConnectionUsage>>> {
  const usage = new Map<string, Map<string, ConnectionUsage>>();
  if (orgIds.length === 0) return usage;
  const day = since.toISOString().slice(0, 10);
  const [logged, purged] = await Promise.all([
    db
      .select({
        orgId: warehouseQueryLog.orgId,
        connectionId: warehouseQueryLog.connectionId,
        queries: sql<number>`count(*)::int`,
        failed: sql<number>`(count(*) FILTER (WHERE ${warehouseQueryLog.errorCode} IS NOT NULL))::int`,
        durationMs: sql<number>`coalesce(sum(${warehouseQueryLog.durationMs}), 0)::float8`,
        bytesProcessed: sql<number | null>`sum(${warehouseQueryLog.bytesProcessed})::float8`,
      })
      .from(warehouseQueryLog)
      .where(and(inArray(warehouseQueryLog.orgId, orgIds), gte(warehouseQueryLog.createdAt, since), isNotNull(warehouseQueryLog.connectionId), RAN))
      .groupBy(warehouseQueryLog.orgId, warehouseQueryLog.connectionId),
    db
      .select({
        orgId: warehouseQueryDailyUsage.orgId,
        connectionId: warehouseQueryDailyUsage.connectionId,
        queries: sql<number>`coalesce(sum(${warehouseQueryDailyUsage.queryCount}), 0)::int`,
        durationMs: sql<number>`coalesce(sum(${warehouseQueryDailyUsage.durationMs}), 0)::float8`,
        bytesProcessed: sql<number | null>`sum(${warehouseQueryDailyUsage.bytesProcessed})::float8`,
      })
      .from(warehouseQueryDailyUsage)
      .where(and(inArray(warehouseQueryDailyUsage.orgId, orgIds), gte(warehouseQueryDailyUsage.day, day)))
      .groupBy(warehouseQueryDailyUsage.orgId, warehouseQueryDailyUsage.connectionId),
  ]);
  const add = (orgId: string, id: string | null, more: { queries: unknown; failed?: unknown; durationMs: unknown; bytesProcessed: unknown }) => {
    if (!id) return;
    let org = usage.get(orgId);
    if (!org) usage.set(orgId, (org = new Map()));
    const was = org.get(id);
    const bytes = more.bytesProcessed === null || more.bytesProcessed === undefined ? null : Number(more.bytesProcessed);
    org.set(id, {
      queries: (was?.queries ?? 0) + Number(more.queries ?? 0),
      failed: (was?.failed ?? 0) + Number(more.failed ?? 0),
      durationMs: (was?.durationMs ?? 0) + Number(more.durationMs ?? 0),
      bytesProcessed: bytes === null ? (was?.bytesProcessed ?? null) : (was?.bytesProcessed ?? 0) + bytes,
    });
  };
  for (const r of logged) add(r.orgId, r.connectionId, r);
  for (const r of purged) add(r.orgId, r.connectionId, r);
  return usage;
}
