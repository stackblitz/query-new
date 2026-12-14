import { and, count, desc, eq, gte, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import {
  claudeCalls,
  organizations,
  orgMemberships,
  platformOrgLimits,
  profiles,
  runs,
  SINGLE_ORG_ID,
  warehouseQueryDailyUsage,
  warehouseQueryLog,
  type OrgStatus,
} from '@/lib/db/schema';
import { insertAuditEvents } from '@/lib/audit';
import type { LimitsSection } from '@/lib/org-config/schema';
import { purgeAfter } from '@/lib/orgs/deletion';
import { deploymentMemberCondition } from '@/lib/orgs/membership';
import { connectionUsageByOrg, connectionUsageRows, type ConnectionUsageRow } from '@/lib/warehouse/connection-usage';
import { REFUSED_BY_LIMIT } from '@/lib/warehouse/query-errors';
import { parseStoredOverrides } from './limits';

// The platform console's reads and writes across orgs. Only for
// platform admins (./admins.ts); every route that calls these checks that first.

export interface OrgUsageWindow {
  runs: number;
  llmTokens: number;
  warehouseQueries: number;
}

export interface PlatformOrg {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  createdAt: string;
  /** Set when status is 'deleted': when, and when its purge runs. */
  deletedAt: string | null;
  purgeAfter: string | null;
  members: number;
  usage: { last24h: OrgUsageWindow; last30d: OrgUsageWindow };
  /** Warehouse queries, query time and bytes per connection over the last 30 days, most queries first. */
  warehouseConnections: ConnectionUsageRow[];
  overrides: LimitsSection;
  /** The deployment's own org: it can't be suspended from the console. */
  deployment: boolean;
}

/** The most orgs the console lists, newest first. */
export const PLATFORM_ORG_LIST_LIMIT = 200;

const EMPTY_WINDOW: OrgUsageWindow = { runs: 0, llmTokens: 0, warehouseQueries: 0 };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The newest orgs with their status, member count, usage over the last 24 hours
 * and 30 days and their limit overrides. Usage counts as the org limits do:
 * every run (org-run-limits.ts), claude_calls tokens of every kind, and
 * warehouse queries except refusals (warehouse-limits.ts). One query per
 * table, each a range scan of its (org_id, created_at) index for the listed orgs.
 * Warehouse queries over 30 days add the days the retention purge moved out of
 * query history: with a short retention, history alone undercounts.
 * Per connection, warehouse usage is counted as Settings → Databases and the
 * Usage page count it (connectionUsageByOrg): purged days included.
 */
export async function listPlatformOrgs(limit = PLATFORM_ORG_LIST_LIMIT): Promise<{ orgs: PlatformOrg[]; truncated: boolean }> {
  return runCrossOrg('platform console: every org with its members, usage and limit overrides', async () => {
    const rows = await db
      .select({
        id: organizations.id,
        slug: organizations.slug,
        name: organizations.name,
        status: organizations.status,
        createdAt: organizations.createdAt,
        deletedAt: organizations.deletedAt,
      })
      .from(organizations)
      .orderBy(desc(organizations.createdAt), desc(organizations.id))
      .limit(limit + 1);
    const listed = rows.slice(0, limit);
    const ids = listed.map((org) => org.id);
    if (ids.length === 0) return { orgs: [], truncated: false };

    const day = sql`NOW() - INTERVAL '24 hours'`;
    const month = sql`NOW() - INTERVAL '30 days'`;
    const tokens = sql`${claudeCalls.inputTokens} + ${claudeCalls.outputTokens} + ${claudeCalls.cacheCreationTokens} + ${claudeCalls.cacheReadTokens}`;
    // As connectionUsageByOrg reads it: purged days from the UTC date 30 days back, so the org total and its connections agree.
    const monthStart = new Date(Date.now() - 30 * DAY_MS);
    const [memberRows, deploymentMembers, runRows, tokenRows, warehouseRows, purgedRows, overrideRows, connectionUsage] = await Promise.all([
      db
        .select({ orgId: orgMemberships.orgId, members: count() })
        .from(orgMemberships)
        .where(inArray(orgMemberships.orgId, ids))
        .groupBy(orgMemberships.orgId),
      // The deployment's org holds every profile not removed that its sign-in policy admits (src/lib/orgs/membership.ts).
      ids.includes(SINGLE_ORG_ID)
        ? deploymentMemberCondition(profiles.email, profiles.role).then((admitted) =>
            db.select({ members: count() }).from(profiles).where(and(isNull(profiles.removedAt), admitted)),
          )
        : Promise.resolve([{ members: 0 }]),
      db
        .select({
          orgId: runs.orgId,
          day: sql<number>`COUNT(*) FILTER (WHERE ${runs.createdAt} >= ${day})::int`,
          month: sql<number>`COUNT(*)::int`,
        })
        .from(runs)
        .where(and(inArray(runs.orgId, ids), gte(runs.createdAt, month)))
        .groupBy(runs.orgId),
      db
        .select({
          orgId: claudeCalls.orgId,
          day: sql<string>`COALESCE(SUM(${tokens}) FILTER (WHERE ${claudeCalls.createdAt} >= ${day}), 0)::bigint`,
          month: sql<string>`COALESCE(SUM(${tokens}), 0)::bigint`,
        })
        .from(claudeCalls)
        .where(and(inArray(claudeCalls.orgId, ids), gte(claudeCalls.createdAt, month)))
        .groupBy(claudeCalls.orgId),
      db
        .select({
          orgId: warehouseQueryLog.orgId,
          day: sql<number>`COUNT(*) FILTER (WHERE ${warehouseQueryLog.createdAt} >= ${day})::int`,
          month: sql<number>`COUNT(*)::int`,
        })
        .from(warehouseQueryLog)
        .where(
          and(
            inArray(warehouseQueryLog.orgId, ids),
            gte(warehouseQueryLog.createdAt, month),
            or(isNull(warehouseQueryLog.errorCode), notInArray(warehouseQueryLog.errorCode, ['refused', REFUSED_BY_LIMIT])),
          ),
        )
        .groupBy(warehouseQueryLog.orgId),
      // Purged rows are never under 7 days old, so only the 30-day window gains any.
      db
        .select({ orgId: warehouseQueryDailyUsage.orgId, queries: sql<number>`COALESCE(SUM(${warehouseQueryDailyUsage.queryCount}), 0)::int` })
        .from(warehouseQueryDailyUsage)
        .where(and(inArray(warehouseQueryDailyUsage.orgId, ids), gte(warehouseQueryDailyUsage.day, monthStart.toISOString().slice(0, 10))))
        .groupBy(warehouseQueryDailyUsage.orgId),
      db.select({ orgId: platformOrgLimits.orgId, limits: platformOrgLimits.limits }).from(platformOrgLimits).where(inArray(platformOrgLimits.orgId, ids)),
      connectionUsageByOrg(ids, monthStart),
    ]);

    const members = new Map(memberRows.map((r) => [r.orgId, Number(r.members)]));
    members.set(SINGLE_ORG_ID, Number(deploymentMembers[0]?.members ?? 0));
    const usage = new Map<string, PlatformOrg['usage']>();
    const at = (orgId: string) => {
      let entry = usage.get(orgId);
      if (!entry) usage.set(orgId, (entry = { last24h: { ...EMPTY_WINDOW }, last30d: { ...EMPTY_WINDOW } }));
      return entry;
    };
    const add = (rows: Array<{ orgId: string; day: unknown; month: unknown }>, key: keyof OrgUsageWindow) => {
      for (const r of rows) {
        const entry = at(r.orgId);
        entry.last24h[key] = Number(r.day);
        entry.last30d[key] = Number(r.month);
      }
    };
    add(runRows, 'runs');
    add(tokenRows, 'llmTokens');
    add(warehouseRows, 'warehouseQueries');
    for (const r of purgedRows) at(r.orgId).last30d.warehouseQueries += Number(r.queries);
    const overrides = new Map(overrideRows.map((r) => [r.orgId, parseStoredOverrides(r.limits)]));

    return {
      orgs: listed.map((org) => ({
        ...org,
        createdAt: org.createdAt.toISOString(),
        deletedAt: org.deletedAt?.toISOString() ?? null,
        purgeAfter: org.deletedAt ? purgeAfter(org.deletedAt).toISOString() : null,
        members: members.get(org.id) ?? 0,
        usage: usage.get(org.id) ?? { last24h: { ...EMPTY_WINDOW }, last30d: { ...EMPTY_WINDOW } },
        warehouseConnections: connectionUsageRows(connectionUsage.get(org.id)),
        overrides: overrides.get(org.id) ?? {},
        deployment: org.id === SINGLE_ORG_ID,
      })),
      truncated: rows.length > limit,
    };
  });
}

/** One org's name and status, or null when there is none. */
export async function getPlatformOrg(orgId: string): Promise<{ id: string; name: string; status: OrgStatus } | null> {
  const [row] = await db
    .select({ id: organizations.id, name: organizations.name, status: organizations.status })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return row ?? null;
}

export type OrgStatusChange = 'changed' | 'unchanged' | 'not-found' | 'deployment' | 'deleted';

/**
 * Suspends or reactivates an org (a suspended one is stopped at every
 * entry point) and audits it in that org, where its owners read it, in one
 * transaction. The deployment's own org is never suspended from here: every
 * profile belongs to it, and suspending it would lock everyone out. A deleted
 * org is never touched: only restoreOrg brings one back, with its
 * window, purge lock and owner checks.
 */
export async function setOrgStatus(
  orgId: string,
  status: Exclude<OrgStatus, 'deleted'>,
  actorEmail: string,
  reason: string | null,
): Promise<OrgStatusChange> {
  if (orgId === SINGLE_ORG_ID) return 'deployment';
  return runWithOrg(orgId, () =>
    db.transaction(async (tx) => {
      // Conditional, so two admins acting at once record one change, not two.
      const [updated] = await tx
        .update(organizations)
        .set({ status })
        .where(and(eq(organizations.id, orgId), ne(organizations.status, status), ne(organizations.status, 'deleted')))
        .returning({ id: organizations.id });
      if (!updated) {
        const [org] = await tx.select({ status: organizations.status }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
        if (!org) return 'not-found';
        return org.status === 'deleted' ? 'deleted' : 'unchanged';
      }
      await insertAuditEvents(tx, [
        {
          orgId,
          actorEmail,
          action: status === 'suspended' ? 'org.suspend' : 'org.reactivate',
          target: orgId,
          metadata: { platformAdmin: true, ...(reason ? { reason } : {}) },
        },
      ]);
      return 'changed';
    }),
  );
}
