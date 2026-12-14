import { and, eq, or, sql, type AnyColumn } from 'drizzle-orm';
import type { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import {
  dashboards,
  decks,
  labels,
  orgMemberships,
  organizations,
  profiles,
  scheduledQueries,
  sessions,
  SINGLE_ORG_ID,
  workflows,
} from '@/lib/db/schema';

// Server-only: what ties an account to orgs other than the deployment's own,
// checked under ROLE_LOCK_KEY before a change to the whole account (removing or
// disabling it, ./members.ts and ./manage.ts). Returns org names; the caller
// decides whether to refuse removal or audit the recovery needed after disable.
// No imports from ./manage or ./members, so both can use it.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Other orgs whose only active owner is `profileId`: a disabled co-owner
 * doesn't count. `skipDeleted`: leave out orgs waiting for their purge,
 * which need no owner.
 */
export async function soleOwnedOrgs(tx: Tx, profileId: string, { skipDeleted = false }: { skipDeleted?: boolean } = {}): Promise<string[]> {
  // org-scope: every org the account owns, to keep each with an owner.
  const rows = await tx
    .select({ name: organizations.name })
    .from(orgMemberships)
    .innerJoin(organizations, eq(organizations.id, orgMemberships.orgId))
    .where(
      and(
        eq(orgMemberships.profileId, profileId),
        eq(orgMemberships.role, 'owner'),
        sql`${orgMemberships.orgId} <> ${SINGLE_ORG_ID}`,
        skipDeleted ? sql`${organizations.status} <> 'deleted'` : undefined,
        sql`NOT EXISTS (SELECT 1 FROM ${orgMemberships} other JOIN ${profiles} p ON p.id = other.profile_id WHERE other.org_id = ${orgMemberships.orgId} AND other.role = 'owner' AND other.profile_id <> ${profileId} AND p.disabled_at IS NULL)`,
      ),
    );
  return rows.map((row) => row.name);
}

/**
 * Other orgs where `profileId` owns sessions, dashboards, workflows, decks,
 * scheduled queries or labels: the owning user columns removal hands over
 * (reassignOwnedContent in ./members.ts). Membership isn't required, so an org
 * they already left still counts.
 */
export async function orgsWithOwnedContent(tx: Tx, profileId: string): Promise<string[]> {
  const owns = (table: { orgId: AnyColumn }, owner: AnyColumn) =>
    sql`EXISTS (SELECT 1 FROM ${table} WHERE ${owner} = ${profileId} AND ${table.orgId} = ${organizations.id})`;
  // org-scope: every org other than the deployment's, to find content the account owns there.
  const rows = await runCrossOrg('content the account owns in other orgs', () => tx
    .select({ name: organizations.name })
    .from(organizations)
    .where(
      and(
        sql`${organizations.id} <> ${SINGLE_ORG_ID}`,
        or(
          owns(sessions, sessions.userId),
          owns(dashboards, dashboards.userId),
          owns(workflows, workflows.userId),
          owns(decks, decks.userId),
          owns(scheduledQueries, scheduledQueries.userId),
          owns(labels, labels.ownerUserId),
        ),
      ),
    ));
  return rows.map((row) => row.name);
}
