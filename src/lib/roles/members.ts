import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql, type AnyColumn } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import {
  apiTokens,
  auditEvents,
  dashboards,
  decks,
  deckShares,
  papers,
  sessionMembers,
  labels,
  orgInvites,
  orgMemberships,
  profiles,
  scheduledQueries,
  sessionMonitors,
  sessions,
  shareLinks,
  SINGLE_ORG_ID,
  workflowMembers,
  workflows,
  type ProfileRole,
} from '@/lib/db/schema';
import { invalidateProfileAccessCache, isAdminRole } from '@/lib/admin';
import { getAllowedEmailDomains } from '@/lib/auth/config';
import { getEmailDomainError, isAllowedEmailDomain, isEmailAddress, normalizeEmail } from '@/lib/auth/validation';
import { isDeploymentMember } from '@/lib/orgs/membership';
import { isMultiTenant } from '@/lib/orgs/platform';
import { ROLE_LOCK_KEY } from './bootstrap';
import { INVITE_EXPIRY_DAYS } from './invite-expiry';
import { inviteIssuerIsAdmin } from './invite-authority';
import { AccessChangeError } from './manage';
import { acceptOrgInvites, orgActor, preAddOrgMember, removeOrgMember } from './org-members';
import { orgsWithOwnedContent, soleOwnedOrgs } from './other-orgs';
import { revokeIssuedAdds } from './revoke-issued-adds';

// Server-only: adding people before they sign in, and removing them.
//
// Pre-add: an org_invites row without a token. The role applies at the
// person's first sign-in (acceptPendingMember, from the signIn callback); the
// sign-in policy still decides whether they can sign in at all.
//
// Remove: the profile is kept (its history keeps an author) but disabled,
// which ends their sessions at the next auth() (src/lib/auth/session-access.ts)
// and is why no separate session revocation exists. Their MCP tokens are
// revoked, the things they own move to a successor the admin picks, and they
// drop out of the user list. Same rules as role changes (./manage.ts): only an
// owner can touch an owner, nobody removes themselves, and an active owner
// always remains. Every write takes ROLE_LOCK_KEY and is audited in its
// transaction.
//
// This file is the deployment's own org (roles on profiles.role); any other
// org is ./org-members.ts, by the same rules, and removal there is from the
// org only.

export interface PendingMember {
  id: string;
  email: string;
  role: ProfileRole;
  createdAt: string;
  /** Null: an add from before expiry existed (0069), which never expires. */
  expiresAt: string | null;
  /** Expired adds stay listed so an admin can resend or cancel them. */
  status: 'pending' | 'expired';
  /** Email of the admin who added them; null once that profile is gone. */
  invitedBy: string | null;
}

/** What a removal moved to the successor, per owning table. */
export interface Reassigned {
  sessions: number;
  dashboards: number;
  workflows: number;
  decks: number;
  papers: number;
  scheduledQueries: number;
  labels: number;
}

export interface RemovalResult {
  reassigned: Reassigned;
  revokedTokens: number;
}

interface Party {
  id: string;
  role: ProfileRole;
  disabled: boolean;
}

/** Open = pending and not past its expiry (pre-adds never expire). */
const openInvite = () =>
  and(eq(orgInvites.status, 'pending'), or(isNull(orgInvites.expiresAt), gt(orgInvites.expiresAt, sql`now()`)));

const lockRoles = sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`;

/** A new expiry, on the database's clock like the column default. */
export const freshInviteExpiry = () => sql`now() + make_interval(days => ${INVITE_EXPIRY_DAYS})`;

/** Whether a pending add is past its expiry; a null expiry (an add from before 0069) never is. */
export const isInviteExpired = sql<boolean>`coalesce(${orgInvites.expiresAt} <= now(), false)`;

/** Columns toPending needs; join profiles on invited_by for the adder's email. */
export const pendingColumns = {
  id: orgInvites.id,
  email: orgInvites.email,
  role: orgInvites.role,
  createdAt: orgInvites.createdAt,
  expiresAt: orgInvites.expiresAt,
  expired: isInviteExpired,
};

export const toPending = (
  row: { id: string; email: string; role: ProfileRole; createdAt: Date | string; expiresAt: Date | string | null; expired?: boolean },
  invitedBy: string | null,
): PendingMember => ({
  id: row.id,
  email: row.email,
  role: row.role,
  createdAt: new Date(row.createdAt).toISOString(),
  expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
  status: row.expired ? 'expired' : 'pending',
  invitedBy,
});

/** The refusal for a second add while one is pending, expired or not (the unique index allows one). */
export const alreadyWaiting = (email: string, expired: boolean) =>
  new AccessChangeError(
    expired ? `${email}'s add has expired. Resend it from the list.` : `${email} is already added and waiting to sign in`,
    409,
  );

const partyColumns = {
  id: profiles.id,
  email: profiles.email,
  role: profiles.role,
  disabledAt: profiles.disabledAt,
  removedAt: profiles.removedAt,
};

const asParty = (row: { id: string; role: ProfileRole; disabledAt: Date | null }): Party => ({
  id: row.id,
  role: row.role,
  disabled: row.disabledAt !== null,
});

/** Who may add (or cancel adding) someone with `role`. Returns the error to send, or null if allowed. */
export function checkPreAdd(actor: Party, role: ProfileRole): AccessChangeError | null {
  if (actor.disabled || !isAdminRole(actor.role)) return new AccessChangeError('Forbidden', 403);
  if (role === 'owner' && actor.role !== 'owner') return new AccessChangeError('Only an owner can grant owner', 403);
  return null;
}

/** Who may remove whom, and who may take over. Returns the error to send, or null if allowed. */
export function checkRemoval(actor: Party, target: Party, successor: Party): AccessChangeError | null {
  if (actor.disabled || !isAdminRole(actor.role)) return new AccessChangeError('Forbidden', 403);
  if (actor.id === target.id) {
    return new AccessChangeError("You can't remove yourself. Ask another owner or admin.", 403);
  }
  if (target.role === 'owner' && actor.role !== 'owner') {
    return new AccessChangeError('Only an owner can remove an owner', 403);
  }
  if (successor.id === target.id) {
    return new AccessChangeError('Pick someone else to take over their content', 400);
  }
  if (successor.disabled) return new AccessChangeError('Their content must go to an active user', 400);
  return null;
}

export async function listPendingMembers(orgId: string): Promise<PendingMember[]> {
  const rows = await db
    .select({ ...pendingColumns, invitedBy: profiles.email })
    .from(orgInvites)
    .leftJoin(profiles, eq(profiles.id, orgInvites.invitedBy))
    .where(and(eq(orgInvites.orgId, orgId), eq(orgInvites.status, 'pending')))
    .orderBy(asc(orgInvites.email));
  return rows.map((row) => toPending(row, row.invitedBy));
}

/**
 * Adds `email` with `role` ahead of their first sign-in. Refused for an email
 * the sign-in policy would never let in, for someone already in the user list
 * (change their role there), and for an email already waiting. A removed
 * person can be added again: they come back at their next sign-in.
 */
export async function preAddMember(actorEmail: string, input: { email: string; role: ProfileRole }, orgId: string): Promise<PendingMember> {
  const email = normalizeEmail(input.email);
  // Whether they could sign in at all: the sign-in org's policy, whichever org
  // adds them, until the org is known before sign-in. Multi-tenant,
  // anyone can create an account, so it only binds the deployment's org.
  const allowedDomains = await getAllowedEmailDomains(SINGLE_ORG_ID);
  const anyAddress = isMultiTenant() && orgId !== SINGLE_ORG_ID;
  if (anyAddress ? !isEmailAddress(email) : !isAllowedEmailDomain(email, allowedDomains)) {
    throw new AccessChangeError(anyAddress ? `${email} is not an email address` : `${email} could never sign in: ${getEmailDomainError(allowedDomains)}`, 400);
  }
  // Email-link sign-in never sends a link to one (src/lib/auth/email-link.ts).
  if (email.split('@')[0].includes('+')) {
    throw new AccessChangeError(`${email} could never sign in: addresses with a "+" before the @ aren't allowed`, 400);
  }
  if (orgId !== SINGLE_ORG_ID) return preAddOrgMember(actorEmail, email, input.role, orgId);
  const actorKey = normalizeEmail(actorEmail);

  return db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const [actor] = await tx.select(partyColumns).from(profiles).where(eq(profiles.email, actorKey)).limit(1);
    if (!actor || actor.removedAt) throw new AccessChangeError('Forbidden', 403);
    const denied = checkPreAdd(asParty(actor), input.role);
    if (denied) throw denied;

    const [existing] = await tx.select(partyColumns).from(profiles).where(eq(profiles.email, email)).limit(1);
    if (existing && !existing.removedAt) {
      throw new AccessChangeError(
        existing.disabledAt
          ? `${email} is disabled. Enable them in the list instead.`
          : `${email} is already a user. Change their role in the list.`,
        409,
      );
    }
    // Any pending row, expired or not: the unique index allows one per email.
    const [waiting] = await tx
      .select({ id: orgInvites.id, expired: isInviteExpired })
      .from(orgInvites)
      .where(and(eq(orgInvites.orgId, SINGLE_ORG_ID), eq(orgInvites.email, email), eq(orgInvites.status, 'pending')))
      .limit(1);
    if (waiting) throw alreadyWaiting(email, waiting.expired);

    // expires_at: the column default (INVITE_EXPIRY_DAYS).
    const [invite] = await tx
      .insert(orgInvites)
      .values({ orgId: SINGLE_ORG_ID, email, role: input.role, invitedBy: actor.id })
      .returning({ id: orgInvites.id, email: orgInvites.email, role: orgInvites.role, createdAt: orgInvites.createdAt, expiresAt: orgInvites.expiresAt });
    await tx.insert(auditEvents).values({ orgId: SINGLE_ORG_ID, actorEmail: actorKey, action: 'user.add', target: email, metadata: { role: input.role } });
    return toPending(invite, actor.email);
  });
}

/** Cancels a pending add. Only an owner can cancel adding an owner. */
export async function revokePendingMember(actorEmail: string, inviteId: string, orgId: string): Promise<void> {
  const actorKey = normalizeEmail(actorEmail);
  await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const actor = await deploymentOrOrgActor(tx, orgId, actorKey);
    if (!actor) throw new AccessChangeError('Forbidden', 403);
    const [invite] = await tx
      .select({ id: orgInvites.id, email: orgInvites.email, role: orgInvites.role })
      .from(orgInvites)
      .where(and(eq(orgInvites.id, inviteId), eq(orgInvites.orgId, orgId), eq(orgInvites.status, 'pending')))
      .limit(1);
    // Checked before the lookup's result so a non-admin learns nothing about invites.
    const denied = checkPreAdd(actor, invite?.role ?? 'member');
    if (denied) throw denied;
    if (!invite) throw new AccessChangeError('Not found', 404);

    // Only while still pending: a backstop to the lock against a racing accept or decline.
    const revoked = await tx
      .update(orgInvites)
      .set({ status: 'revoked' })
      .where(and(eq(orgInvites.id, invite.id), eq(orgInvites.orgId, orgId), eq(orgInvites.status, 'pending')))
      .returning({ id: orgInvites.id });
    if (revoked.length === 0) throw new AccessChangeError('Not found', 404);
    await tx.insert(auditEvents).values({ orgId, actorEmail: actorKey, action: 'user.add_revoke', target: invite.email, metadata: { role: invite.role } });
  });
}

/**
 * Restarts a pending add's expiry, expired or not, in the deployment's org or
 * another. Same rule as cancelling it. Adds send no email (the person signs in
 * as usual), so there is nothing to send again.
 */
export async function resendPendingMember(actorEmail: string, inviteId: string, orgId: string): Promise<PendingMember> {
  const actorKey = normalizeEmail(actorEmail);
  return db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const actor = await deploymentOrOrgActor(tx, orgId, actorKey);
    if (!actor) throw new AccessChangeError('Forbidden', 403);
    const [invite] = await tx
      .select({ id: orgInvites.id, email: orgInvites.email, role: orgInvites.role, invitedBy: profiles.email })
      .from(orgInvites)
      .leftJoin(profiles, eq(profiles.id, orgInvites.invitedBy))
      .where(and(eq(orgInvites.id, inviteId), eq(orgInvites.orgId, orgId), eq(orgInvites.status, 'pending')))
      .limit(1);
    // Checked before the lookup's result so a non-admin learns nothing about invites.
    const denied = checkPreAdd(actor, invite?.role ?? 'member');
    if (denied) throw denied;
    if (!invite) throw new AccessChangeError('Not found', 404);

    const [renewed] = await tx
      .update(orgInvites)
      .set({ expiresAt: freshInviteExpiry() })
      .where(and(eq(orgInvites.id, invite.id), eq(orgInvites.orgId, orgId), eq(orgInvites.status, 'pending')))
      .returning({ id: orgInvites.id, email: orgInvites.email, role: orgInvites.role, createdAt: orgInvites.createdAt, expiresAt: orgInvites.expiresAt });
    if (!renewed) throw new AccessChangeError('Not found', 404);
    const pending = toPending(renewed, invite.invitedBy);
    await tx.insert(auditEvents).values({
      orgId,
      actorEmail: actorKey,
      action: 'user.add_resend',
      target: invite.email,
      metadata: { role: invite.role, expiresAt: pending.expiresAt },
    });
    return pending;
  });
}

/**
 * Whether `email` is a removed profile with an open pending add. Email-link
 * sign-in sends such a person a link though they are disabled, since signing in
 * (acceptPendingMember) is how they come back. A disabled, not removed, profile
 * stays refused.
 */
export async function canReturnViaPendingAdd(signedInEmail: string): Promise<boolean> {
  const email = normalizeEmail(signedInEmail);
  const [open] = await db
    .select({ id: orgInvites.id })
    .from(orgInvites)
    .innerJoin(profiles, eq(profiles.email, orgInvites.email))
    .where(and(eq(orgInvites.orgId, SINGLE_ORG_ID), eq(orgInvites.email, email), openInvite(), isNotNull(profiles.removedAt)))
    .limit(1);
  return open !== undefined;
}

/**
 * Signing in as a pre-added email: applies their role and marks the add
 * accepted, then, single-tenant only, joins any other org that added them
 * (./org-members.ts). Brings back a removed profile, but not a disabled one (that stays
 * refused, and the add stays pending). Never demotes an owner. Returns the role
 * applied, or null when nothing was pending. Called before the disabled check
 * at sign-in, so a re-added person isn't turned away.
 */
export async function acceptPendingMember(signedInEmail: string): Promise<ProfileRole | null> {
  const email = normalizeEmail(signedInEmail);
  const role = await acceptDeploymentAdd(email);
  // Multi-tenant, anyone can create an org and add any address, so
  // another org's add waits for its invitee to accept it in the app
  // (acceptOrgInvite) rather than joining them at their next sign-in.
  if (isMultiTenant()) return role;
  // Joining another org never gates signing in here: on failure their adds
  // stay pending for the next sign-in.
  try {
    await acceptOrgInvites(email);
  } catch (err) {
    console.error('[roles] Joining other orgs at sign-in failed:', err);
  }
  return role;
}

async function acceptDeploymentAdd(email: string): Promise<ProfileRole | null> {
  // Unlocked first: nearly every sign-in has nothing pending.
  const [open] = await db
    .select({ id: orgInvites.id })
    .from(orgInvites)
    .where(and(eq(orgInvites.orgId, SINGLE_ORG_ID), eq(orgInvites.email, email), openInvite()))
    .limit(1);
  if (!open) return null;

  const applied = await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const [invite] = await tx
      .select({ id: orgInvites.id, role: orgInvites.role })
      .from(orgInvites)
      .where(and(eq(orgInvites.id, open.id), eq(orgInvites.orgId, SINGLE_ORG_ID), openInvite(), inviteIssuerIsAdmin))
      .limit(1);
    if (!invite) return null;
    const [profile] = await tx.select(partyColumns).from(profiles).where(eq(profiles.email, email)).limit(1);
    if (profile?.disabledAt && !profile.removedAt) return null;

    const role: ProfileRole = profile?.role === 'owner' ? 'owner' : invite.role;
    const now = new Date();
    await tx
      .insert(profiles)
      .values({ email, role })
      .onConflictDoUpdate({ target: profiles.email, set: { role, disabledAt: null, removedAt: null, updatedAt: now } });
    await tx.update(orgInvites).set({ status: 'accepted', acceptedAt: now }).where(and(eq(orgInvites.id, invite.id), eq(orgInvites.orgId, SINGLE_ORG_ID)));
    // At sign-in, before any org is known (DB_RLS): the add's own org.
    await runWithOrg(SINGLE_ORG_ID, () =>
      tx.insert(auditEvents).values({ orgId: SINGLE_ORG_ID, actorEmail: email, action: 'user.add_accept', target: email, metadata: { role } }),
    );
    await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    return role;
  });
  if (applied) invalidateProfileAccessCache();
  return applied;
}

/**
 * Removes `targetId`, moving what they own to `successorId`. Ownership is the
 * owning user column of sessions, dashboards, workflows (plus its owner
 * membership row, which is what workflow routes check), decks, scheduled
 * queries and labels. Everything else that names them is history (authorship,
 * reactions, audit) or personal (memories, bookmarks, drafts) and stays.
 */
export async function removeMember(actorEmail: string, targetId: string, successorId: string, orgId: string): Promise<RemovalResult> {
  if (orgId !== SINGLE_ORG_ID) return removeOrgMember(actorEmail, targetId, successorId, orgId);
  const actorKey = normalizeEmail(actorEmail);
  const result = await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const [actor] = await tx.select(partyColumns).from(profiles).where(eq(profiles.email, actorKey)).limit(1);
    if (!actor || actor.removedAt) throw new AccessChangeError('Forbidden', 403);
    const [target] = await tx.select(partyColumns).from(profiles).where(eq(profiles.id, targetId)).limit(1);
    // Multi-tenant, an account isn't in this org merely by existing:
    // removal ends it everywhere, and the successor gets this org's content.
    if (!target || target.removedAt || !(await isDeploymentMember(target))) throw new AccessChangeError('User not found', 404);
    const [successor] = await tx.select(partyColumns).from(profiles).where(eq(profiles.id, successorId)).limit(1);
    if (!successor || successor.removedAt || !(await isDeploymentMember(successor))) {
      throw new AccessChangeError('Pick an active user to take over their content', 400);
    }
    const denied = checkRemoval(asParty(actor), asParty(target), asParty(successor));
    if (denied) throw denied;

    // Removal ends their memberships everywhere (below), so it would leave an
    // org whose only active owner they are with nobody to manage it.
    const soleOwnerOf = await soleOwnedOrgs(tx, target.id);
    if (soleOwnerOf.length > 0) {
      throw new AccessChangeError(`${target.email ?? 'They'} is the only owner of ${soleOwnerOf.join(', ')}. Make someone else owner there first.`, 409);
    }
    // Only this org's content moves to the successor (below); once the
    // memberships go, another org can no longer hand theirs over.
    const ownsContentIn = await orgsWithOwnedContent(tx, target.id);
    if (ownsContentIn.length > 0) {
      throw new AccessChangeError(
        `${target.email ?? 'This account'} still owns content in ${ownsContentIn.join(', ')}. Remove them from there first, picking who takes it over.`,
        409,
      );
    }

    const now = new Date();
    // This org's content: the successor is a member here, maybe not elsewhere.
    const reassigned = await reassignOwnedContent(tx, SINGLE_ORG_ID, target.id, successor.id);

    const revoked = await tx
      .update(apiTokens)
      .set({ revokedAt: now })
      .where(and(eq(apiTokens.userId, target.id), isNull(apiTokens.revokedAt)))
      .returning({ id: apiTokens.id });
    await runCrossOrg('account removal: revoke share links in every org', () =>
      // org-scope: account-wide revocation of this creator’s links, including sessions already reassigned.
      tx.update(shareLinks).set({ isActive: false }).where(eq(shareLinks.createdBy, target.id)),
    );
    // Demoted too: a later re-add applies its own role, and acceptPendingMember
    // never demotes an owner.
    await tx
      .update(profiles)
      .set({ role: 'member', disabledAt: target.disabledAt ?? now, removedAt: now, updatedAt: now })
      .where(eq(profiles.id, target.id));
    // org-scope: removal disables the account everywhere; re-adding must not restore any org's grants.
    await tx.delete(deckShares).where(eq(deckShares.userId, target.id));
    // org-scope: removal ends every org membership, not just this org's.
    await tx.delete(workflowMembers).where(eq(workflowMembers.userId, target.id));
    // org-scope: chat and paper invitations in every org, for the same reason.
    await tx.delete(sessionMembers).where(eq(sessionMembers.userId, target.id));
    // The account is gone everywhere, so its other orgs' memberships go too:
    // otherwise a later re-add would quietly bring back its role there.
    // org-scope: every org the removed account belongs to.
    const leftOrgs = await tx
      .delete(orgMemberships)
      .where(eq(orgMemberships.profileId, target.id))
      .returning({ orgId: orgMemberships.orgId, role: orgMemberships.role });
    if (target.email) {
      await tx
        .update(orgInvites)
        .set({ status: 'revoked' })
        .where(and(eq(orgInvites.orgId, SINGLE_ORG_ID), eq(orgInvites.email, target.email), eq(orgInvites.status, 'pending')));
    }

    await revokeIssuedAdds(tx, target.id, null, actorKey, 'issuer_removed');

    // Unreachable through checkRemoval today (an owner can't remove
    // themselves, so the acting owner remains); kept as the invariant's last line.
    const [{ activeOwners }] = await tx
      .select({ activeOwners: sql<number>`count(*)::int` })
      .from(profiles)
      .where(and(eq(profiles.role, 'owner'), isNull(profiles.disabledAt)));
    if (activeOwners === 0) {
      throw new AccessChangeError("The last owner can't be removed. Make someone else owner first.", 409);
    }

    await tx.insert(auditEvents).values({
      orgId: SINGLE_ORG_ID,
      actorEmail: actorKey,
      action: 'user.remove',
      target: target.email,
      metadata: { role: target.role, reassignedTo: successor.email, reassigned, revokedTokens: revoked.length, leftOrgs: leftOrgs.length },
    });
    // And in each other org it leaves, in that org (DB_RLS): its support sessions as them stay
    // stopped if they're re-added there within the hour.
    for (const left of leftOrgs) {
      if (left.orgId === SINGLE_ORG_ID) continue;
      await runWithOrg(left.orgId, () =>
        tx.insert(auditEvents).values({ orgId: left.orgId, actorEmail: actorKey, action: 'user.remove', target: target.email, metadata: { role: left.role, deploymentWide: true } }),
      );
    }
    await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    return { reassigned, revokedTokens: revoked.length };
  });
  invalidateProfileAccessCache();
  return result;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The acting admin: their profile in the deployment's own org, their membership in any other. */
async function deploymentOrOrgActor(tx: Tx, orgId: string, actorKey: string): Promise<Party | null> {
  if (orgId !== SINGLE_ORG_ID) return orgActor(tx, orgId, actorKey);
  const [actor] = await tx.select(partyColumns).from(profiles).where(eq(profiles.email, actorKey)).limit(1);
  return actor && !actor.removedAt ? asParty(actor) : null;
}

/**
 * Moves what `targetId` owns in the org to `successorId`. Ownership is the
 * owning user column of sessions, dashboards, workflows (plus its owner
 * membership row, which is what workflow routes check), decks, scheduled
 * queries and labels.
 */
export async function reassignOwnedContent(tx: Tx, orgId: string, targetId: string, successorId: string): Promise<Reassigned> {
  // Before workflows.user_id moves: both statements find the workflows by it.
  await tx.execute(sql`
    INSERT INTO ${workflowMembers} (workflow_id, user_id, role)
    SELECT ${workflows.id}, ${successorId}::uuid, 'owner' FROM ${workflows}
    WHERE ${workflows.userId} = ${targetId} AND ${workflows.orgId} = ${orgId}
    ON CONFLICT (workflow_id, user_id) DO UPDATE SET role = 'owner'`);
  await tx.execute(sql`
    DELETE FROM ${workflowMembers} WHERE ${workflowMembers.userId} = ${targetId}
    AND ${workflowMembers.workflowId} IN (SELECT ${workflows.id} FROM ${workflows} WHERE ${workflows.userId} = ${targetId} AND ${workflows.orgId} = ${orgId})`);

  const owned = <T extends { orgId: AnyColumn }>(table: T, owner: AnyColumn) => and(eq(owner, targetId), eq(table.orgId, orgId));
  // A monitor runs as its owner, so it ends rather than moving: the successor
  // never agreed to it. Its slot records stay with the chat.
  const now = new Date();
  await tx
    .update(sessionMonitors)
    .set({ status: 'ended', statusReason: 'access_lost', endedAt: now, nextRunAt: null, updatedAt: now })
    .where(and(eq(sessionMonitors.userId, targetId), eq(sessionMonitors.orgId, orgId), inArray(sessionMonitors.status, ['active', 'paused'])));
  return {
    workflows: (await tx.update(workflows).set({ userId: successorId }).where(owned(workflows, workflows.userId)).returning({ id: workflows.id })).length,
    sessions: (await tx.update(sessions).set({ userId: successorId }).where(owned(sessions, sessions.userId)).returning({ id: sessions.id })).length,
    dashboards: (await tx.update(dashboards).set({ userId: successorId }).where(owned(dashboards, dashboards.userId)).returning({ id: dashboards.id })).length,
    decks: (await tx.update(decks).set({ userId: successorId }).where(owned(decks, decks.userId)).returning({ id: decks.id })).length,
    // With their sessions (above): a paper's owner and its session's owner stay the same person.
    papers: (await tx.update(papers).set({ userId: successorId }).where(and(eq(papers.userId, targetId), eq(papers.orgId, orgId))).returning({ id: papers.id })).length,
    scheduledQueries: (
      await tx.update(scheduledQueries).set({ userId: successorId }).where(owned(scheduledQueries, scheduledQueries.userId)).returning({ id: scheduledQueries.id })
    ).length,
    labels: (await tx.update(labels).set({ ownerUserId: successorId }).where(owned(labels, labels.ownerUserId)).returning({ id: labels.id })).length,
  };
}
