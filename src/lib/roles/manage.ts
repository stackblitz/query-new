import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import { apiTokens, auditEvents, orgInvites, pageViews, profiles, shareLinks, SINGLE_ORG_ID, type ProfileRole } from '@/lib/db/schema';
import { invalidateProfileAccessCache, isAdminRole } from '@/lib/admin';
import { normalizeEmail } from '@/lib/auth/validation';
import { isDeploymentMember } from '@/lib/orgs/membership';
import { ROLE_LOCK_KEY } from './bootstrap';
import { changeOrgMemberAccess, listOrgMembers } from './org-members';
import { soleOwnedOrgs } from './other-orgs';
import { reachesRole } from './reach';
import { revokeIssuedAdds } from './revoke-issued-adds';

// Server-only: the admin user list and role / disabled changes.
//
// Who may do what:
//   owner  - everything: grant or remove any role, owner included; disable or
//            enable anyone.
//   admin  - members and admins only: switch between member and admin, disable
//            or enable them. Can't touch an owner or grant owner.
//            Impersonating someone follows the same reach (reachesRole).
//   member - nothing.
// Nobody changes their own access (no accidental self-lockout), and there is
// always at least one active owner.
//
// This file is the deployment's own org (roles on profiles.role); any other
// org is ./org-members.ts, by the same rules.

export interface AdminUser {
  id: string;
  email: string | null;
  role: ProfileRole;
  disabledAt: string | null;
  createdAt: string | null;
  /** Latest page view or MCP token use; null if neither was ever recorded. */
  lastActiveAt: string | null;
}

export interface AccessChange {
  role?: ProfileRole;
  disabled?: boolean;
}

export class AccessChangeError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 410,
  ) {
    super(message);
    this.name = 'AccessChangeError';
  }
}

const toIso = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

export async function listUsers(orgId: string): Promise<AdminUser[]> {
  if (orgId !== SINGLE_ORG_ID) return listOrgMembers(orgId);
  // Correlated max() per profile: each walks idx_page_views_user_created
  // rather than aggregating the whole page_views table. Activity in this org
  // only, as listOrgMembers.
  const lastPageView = sql`(SELECT max(${pageViews.createdAt}) FROM ${pageViews} WHERE ${pageViews.userId} = ${profiles.id} AND ${pageViews.orgId} = ${SINGLE_ORG_ID})`;
  const lastTokenUse = sql`(SELECT max(${apiTokens.lastUsedAt}) FROM ${apiTokens} WHERE ${apiTokens.userId} = ${profiles.id} AND ${apiTokens.orgId} = ${SINGLE_ORG_ID})`;
  const rows = await db
    .select({
      id: profiles.id,
      email: profiles.email,
      role: profiles.role,
      disabledAt: profiles.disabledAt,
      createdAt: profiles.createdAt,
      lastActiveAt: sql<string | null>`GREATEST(${lastPageView}, ${lastTokenUse})`,
    })
    .from(profiles)
    .where(isNull(profiles.removedAt))
    .orderBy(asc(profiles.email));
  // Multi-tenant, an account isn't in this org merely by existing.
  const inOrg = await Promise.all(rows.map((row) => isDeploymentMember(row)));
  return rows.filter((_, i) => inOrg[i]).map((row) => ({
    ...row,
    disabledAt: toIso(row.disabledAt),
    createdAt: toIso(row.createdAt),
    lastActiveAt: toIso(row.lastActiveAt),
  }));
}

interface Party {
  id: string;
  role: ProfileRole;
  disabled: boolean;
}

/** The permission rules above, as a pure check. Returns the error to send, or null if allowed. */
export function checkAccessChange(actor: Party, target: Party, change: AccessChange): AccessChangeError | null {
  if (actor.disabled || !isAdminRole(actor.role)) return new AccessChangeError('Forbidden', 403);
  if (change.role === undefined && change.disabled === undefined) {
    return new AccessChangeError('Nothing to change: send role and/or disabled', 400);
  }
  if (actor.id === target.id) {
    return new AccessChangeError("You can't change your own access. Ask another owner or admin.", 403);
  }
  if (!reachesRole(actor.role, target.role)) return new AccessChangeError('Only an owner can change an owner', 403);
  if (change.role !== undefined && !reachesRole(actor.role, change.role)) return new AccessChangeError('Only an owner can grant owner', 403);
  return null;
}

/**
 * Applies a role and/or disabled change made by `actorEmail` (the real session
 * email: impersonation never confers this). Disabling revokes every live MCP
 * token and public share link of the user in the same transaction; enabling
 * doesn't restore them.
 * Each change is audited in the same transaction, so none goes unrecorded.
 */
export async function changeUserAccess(actorEmail: string, targetId: string, change: AccessChange, orgId: string): Promise<AdminUser> {
  if (orgId !== SINGLE_ORG_ID) return changeOrgMemberAccess(actorEmail, targetId, change, orgId);
  const updated = await db.transaction(async (tx) => {
    // Every role write takes this lock and re-reads the actor under it, so two
    // owners demoting each other at once can't both succeed.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);

    const party = { id: profiles.id, email: profiles.email, role: profiles.role, disabledAt: profiles.disabledAt, removedAt: profiles.removedAt };
    const [actor] = await tx.select(party).from(profiles).where(eq(profiles.email, normalizeEmail(actorEmail))).limit(1);
    if (!actor) throw new AccessChangeError('Forbidden', 403);
    const [target] = await tx.select(party).from(profiles).where(eq(profiles.id, targetId)).limit(1);
    // A removed user comes back only by being added again (./members.ts).
    // Multi-tenant, an account isn't in this org merely by existing,
    // as listUsers; disabling is per account, so it would reach every org.
    if (!target || target.removedAt || !(await isDeploymentMember(target))) {
      throw new AccessChangeError('User not found', 404);
    }

    const denied = checkAccessChange(
      { id: actor.id, role: actor.role, disabled: actor.disabledAt !== null },
      { id: target.id, role: target.role, disabled: target.disabledAt !== null },
      change,
    );
    if (denied) throw denied;

    const now = new Date();
    const disabling = change.disabled === true && target.disabledAt === null;
    const enabling = change.disabled === false && target.disabledAt !== null;
    const roleChanged = change.role !== undefined && change.role !== target.role;

    // Disabling is a deployment-wide safety action, so it proceeds even when it
    // leaves another org with no active owner (./other-orgs.ts); those orgs go
    // in the audit so someone can recover them.
    const orgsNeedingOwner = disabling ? await soleOwnedOrgs(tx, target.id) : [];

    const [row] = await tx
      .update(profiles)
      .set({
        ...(roleChanged ? { role: change.role } : {}),
        ...(disabling ? { disabledAt: now } : enabling ? { disabledAt: null } : {}),
        updatedAt: now,
      })
      .where(eq(profiles.id, target.id))
      .returning({ id: profiles.id, email: profiles.email, role: profiles.role, disabledAt: profiles.disabledAt, createdAt: profiles.createdAt });

    // An explicit role change supersedes a pending add for this person (their
    // profile can exist before first sign-in, e.g. from a workflow invite), so
    // acceptPendingMember doesn't overwrite it at sign-in (./members.ts). Only
    // an add the actor could cancel themselves: an owner's add stays for an owner.
    const [pending] =
      roleChanged && target.email
        ? await tx
            .select({ id: orgInvites.id, role: orgInvites.role })
            .from(orgInvites)
            .where(and(eq(orgInvites.orgId, SINGLE_ORG_ID), eq(orgInvites.email, target.email), eq(orgInvites.status, 'pending')))
            .limit(1)
        : [];
    const closed = pending && (pending.role !== 'owner' || actor.role === 'owner') ? pending : null;
    if (closed) await tx.update(orgInvites).set({ status: 'revoked' }).where(and(eq(orgInvites.id, closed.id), eq(orgInvites.orgId, SINGLE_ORG_ID)));

    // Disabling the account ends its authority in every org; demotion, only here.
    if (disabling) await revokeIssuedAdds(tx, target.id, null, normalizeEmail(actorEmail), 'issuer_disabled');
    else if (roleChanged && change.role === 'member') await revokeIssuedAdds(tx, target.id, SINGLE_ORG_ID, normalizeEmail(actorEmail), 'issuer_demoted');

    const revoked = disabling
      ? await tx
          .update(apiTokens)
          .set({ revokedAt: now })
          .where(and(eq(apiTokens.userId, target.id), isNull(apiTokens.revokedAt)))
          .returning({ id: apiTokens.id })
      : [];

    if (disabling) {
      await runCrossOrg('account disabled: revoke share links in every org', () =>
        // org-scope: account-wide revocation of this creator’s links, including sessions already reassigned.
        tx.update(shareLinks).set({ isActive: false }).where(eq(shareLinks.createdBy, target.id)),
      );
    }

    // Unreachable through checkAccessChange today (an owner can't change
    // themselves, so another active owner always remains); kept as the
    // invariant's last line in case the rules above loosen.
    const [{ activeOwners }] = await tx
      .select({ activeOwners: sql<number>`count(*)::int` })
      .from(profiles)
      .where(and(eq(profiles.role, 'owner'), isNull(profiles.disabledAt)));
    if (activeOwners === 0) {
      throw new AccessChangeError('There must be at least one active owner. Make someone else owner first.', 409);
    }

    const audit = [
      ...(roleChanged ? [{ action: 'user.role_change', metadata: { from: target.role, to: change.role } }] : []),
      ...(closed ? [{ action: 'user.add_revoke', metadata: { role: closed.role } }] : []),
      ...(disabling ? [{ action: 'user.disable', metadata: { revokedTokens: revoked.length, ...(orgsNeedingOwner.length > 0 ? { orgsNeedingOwner } : {}) } }] : []),
      ...(enabling ? [{ action: 'user.enable', metadata: null }] : []),
    ];
    if (audit.length > 0) {
      await tx.insert(auditEvents).values(
        audit.map((event) => ({ orgId: SINGLE_ORG_ID, actorEmail: normalizeEmail(actorEmail), target: target.email, ...event })),
      );
      await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    }
    return row;
  });

  invalidateProfileAccessCache();
  return {
    ...updated,
    disabledAt: toIso(updated.disabledAt),
    createdAt: toIso(updated.createdAt),
    lastActiveAt: null,
  };
}
