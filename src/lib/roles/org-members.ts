import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import {
  apiTokens,
  auditEvents,
  decks,
  deckShares,
  organizations,
  orgInvites,
  orgMemberships,
  pageViews,
  profiles,
  sessionMembers,
  sessions,
  shareLinks,
  SINGLE_ORG_ID,
  workflowMembers,
  workflows,
  type ProfileRole,
} from '@/lib/db/schema';
import { invalidateProfileAccessCache } from '@/lib/admin';
import { getAuthSettings } from '@/lib/auth/config';
import { SIGN_IN_ORG_ID } from '@/lib/auth/sign-in-org';
import { isAllowedSignInEmail, normalizeEmail } from '@/lib/auth/validation';
import { isMultiTenant } from '@/lib/orgs/platform';
import { ROLE_LOCK_KEY } from './bootstrap';
import { AccessChangeError, checkAccessChange, type AccessChange, type AdminUser } from './manage';
import type { MyInvite } from './my-invite';
import { inviteIssuerIsAdmin } from './invite-authority';
import { revokeIssuedAdds } from './revoke-issued-adds';
import {
  alreadyWaiting,
  checkPreAdd,
  checkRemoval,
  isInviteExpired,
  reassignOwnedContent,
  toPending,
  type PendingMember,
  type RemovalResult,
} from './members';

// Server-only: the people of an org other than the deployment's own
// (src/lib/orgs/membership.ts says why the two differ). Their roles live on
// org_memberships; the account itself (profiles: sign-in, disabled) is shared
// by every org they're in, so an org can add and remove people and change
// their role, but not disable the account. Same rules as ./manage.ts and
// ./members.ts, per org: only an owner can touch an owner, nobody changes or
// removes themselves, and the org always keeps an active owner. Every write
// takes ROLE_LOCK_KEY, is audited in its transaction, and NOTIFYs so every
// process drops its cached access.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const lockRoles = sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`;
const notifyAccess = sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`;

const memberColumns = {
  id: profiles.id,
  email: profiles.email,
  role: orgMemberships.role,
  disabledAt: profiles.disabledAt,
  createdAt: orgMemberships.createdAt,
};

async function memberOf(tx: Tx, orgId: string, who: SQL) {
  const [row] = await tx
    .select(memberColumns)
    .from(orgMemberships)
    .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
    .where(and(eq(orgMemberships.orgId, orgId), who))
    .limit(1);
  return row;
}

const asParty = (row: { id: string; role: ProfileRole; disabledAt: Date | null }) => ({
  id: row.id,
  role: row.role,
  disabled: row.disabledAt !== null,
});

// Checked only by a change that takes an owner away: an account disabled from
// the deployment's org can leave an org without an active owner, and that
// mustn't freeze every other change there.
async function assertActiveOwner(tx: Tx, orgId: string, message: string): Promise<void> {
  const [{ activeOwners }] = await tx
    .select({ activeOwners: sql<number>`count(*)::int` })
    .from(orgMemberships)
    .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
    .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner'), isNull(profiles.disabledAt)));
  if (activeOwners === 0) throw new AccessChangeError(message, 409);
}

const toIso = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

export async function listOrgMembers(orgId: string): Promise<AdminUser[]> {
  const lastPageView = sql`(SELECT max(${pageViews.createdAt}) FROM ${pageViews} WHERE ${pageViews.userId} = ${profiles.id} AND ${pageViews.orgId} = ${orgId})`;
  const lastTokenUse = sql`(SELECT max(${apiTokens.lastUsedAt}) FROM ${apiTokens} WHERE ${apiTokens.userId} = ${profiles.id} AND ${apiTokens.orgId} = ${orgId})`;
  const rows = await db
    .select({ ...memberColumns, lastActiveAt: sql<string | null>`GREATEST(${lastPageView}, ${lastTokenUse})` })
    .from(orgMemberships)
    .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
    .where(eq(orgMemberships.orgId, orgId))
    .orderBy(asc(profiles.email));
  return rows.map((row) => ({
    ...row,
    disabledAt: toIso(row.disabledAt),
    createdAt: toIso(row.createdAt),
    lastActiveAt: toIso(row.lastActiveAt),
  }));
}

/** A role change in the org. Disabling is refused: it would lock the account out of every org. */
export async function changeOrgMemberAccess(actorInput: string, targetId: string, change: AccessChange, orgId: string): Promise<AdminUser> {
  const actorEmail = normalizeEmail(actorInput);
  if (change.disabled !== undefined) {
    throw new AccessChangeError('Disabling applies to the whole account. Remove them from this organization instead.', 400);
  }
  const updated = await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const actor = await memberOf(tx, orgId, eq(profiles.email, actorEmail));
    if (!actor) throw new AccessChangeError('Forbidden', 403);
    const target = await memberOf(tx, orgId, eq(profiles.id, targetId));
    if (!target) throw new AccessChangeError('User not found', 404);
    const denied = checkAccessChange(asParty(actor), asParty(target), change);
    if (denied) throw denied;

    const roleChanged = change.role !== undefined && change.role !== target.role;
    if (roleChanged) {
      await tx
        .update(orgMemberships)
        .set({ role: change.role })
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.profileId, target.id)));
    }
    // As in ./manage.ts: an explicit role change supersedes this org's pending
    // add for them, if the actor could cancel it themselves.
    const [pending] =
      roleChanged && target.email
        ? await tx
            .select({ id: orgInvites.id, role: orgInvites.role })
            .from(orgInvites)
            .where(and(eq(orgInvites.orgId, orgId), eq(orgInvites.email, target.email), eq(orgInvites.status, 'pending')))
            .limit(1)
        : [];
    const closed = pending && (pending.role !== 'owner' || actor.role === 'owner') ? pending : null;
    if (closed) await tx.update(orgInvites).set({ status: 'revoked' }).where(and(eq(orgInvites.id, closed.id), eq(orgInvites.orgId, orgId)));

    if (roleChanged && change.role === 'member') await revokeIssuedAdds(tx, target.id, orgId, actorEmail, 'issuer_demoted');

    if (roleChanged && target.role === 'owner') {
      await assertActiveOwner(tx, orgId, 'There must be at least one active owner. Make someone else owner first.');
    }

    const audit = [
      ...(roleChanged ? [{ action: 'user.role_change', metadata: { from: target.role, to: change.role } }] : []),
      ...(closed ? [{ action: 'user.add_revoke', metadata: { role: closed.role } }] : []),
    ];
    if (audit.length > 0) {
      await tx.insert(auditEvents).values(audit.map((event) => ({ orgId, actorEmail, target: target.email, ...event })));
      await tx.execute(notifyAccess);
    }
    return { ...target, role: roleChanged ? change.role! : target.role };
  });
  invalidateProfileAccessCache();
  return { ...updated, disabledAt: toIso(updated.disabledAt), createdAt: toIso(updated.createdAt), lastActiveAt: null };
}

/** Adds `email` to the org ahead of their next sign-in. `email` is normalized and passed the sign-in checks. */
export async function preAddOrgMember(actorInput: string, email: string, role: ProfileRole, orgId: string): Promise<PendingMember> {
  const actorEmail = normalizeEmail(actorInput);
  return db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const actor = await memberOf(tx, orgId, eq(profiles.email, actorEmail));
    if (!actor) throw new AccessChangeError('Forbidden', 403);
    const denied = checkPreAdd(asParty(actor), role);
    if (denied) throw denied;

    if (await memberOf(tx, orgId, eq(profiles.email, email))) {
      throw new AccessChangeError(`${email} is already a member. Change their role in the list.`, 409);
    }
    const [waiting] = await tx
      .select({ id: orgInvites.id, expired: isInviteExpired })
      .from(orgInvites)
      .where(and(eq(orgInvites.orgId, orgId), eq(orgInvites.email, email), eq(orgInvites.status, 'pending')))
      .limit(1);
    if (waiting) throw alreadyWaiting(email, waiting.expired);

    // expires_at: the column default (INVITE_EXPIRY_DAYS).
    const [invite] = await tx
      .insert(orgInvites)
      .values({ orgId, email, role, invitedBy: actor.id })
      .returning({ id: orgInvites.id, email: orgInvites.email, role: orgInvites.role, createdAt: orgInvites.createdAt, expiresAt: orgInvites.expiresAt });
    await tx.insert(auditEvents).values({ orgId, actorEmail, action: 'user.add', target: email, metadata: { role } });
    return toPending(invite, actor.email);
  });
}

/** Whether `actorEmail` is a member of the org: who may cancel an add there (with the role rule). */
export async function orgActor(tx: Tx, orgId: string, actorEmail: string) {
  const actor = await memberOf(tx, orgId, eq(profiles.email, normalizeEmail(actorEmail)));
  return actor ? asParty(actor) : null;
}

/**
 * The adds `email` may act on in another org: pending, not expired (a null
 * expiry is an add from before 0069, which never expires), and the org active.
 */
const openOrgInvites = (email: string) =>
  and(
    eq(orgInvites.email, email),
    eq(orgInvites.status, 'pending'),
    sql`${orgInvites.orgId} <> ${SINGLE_ORG_ID}`,
    sql`(${orgInvites.expiresAt} IS NULL OR ${orgInvites.expiresAt} > now())`,
    sql`EXISTS (SELECT 1 FROM ${organizations} WHERE ${organizations.id} = ${orgInvites.orgId} AND ${organizations.status} = 'active')`,
  );

/**
 * The one way into another org, at sign-in single-tenant (acceptOrgInvites) and in the app
 * (acceptOrgInvite). Takes ROLE_LOCK_KEY itself, so no caller can skip it (a
 * caller that already holds it just takes it again), and serializes with
 * revoke and decline. Joins every open add for `email` that `which` also
 * matches, at its role (never lowering one they already have there), marks it
 * accepted and audits it in its org. The account is created if this is their
 * first sign-in. Null, with nothing joined, for a disabled account.
 */
async function joinInvitedOrgs(tx: Tx, email: string, which?: SQL): Promise<{ orgId: string; role: ProfileRole }[] | null> {
  await tx.execute(lockRoles);
  // org-scope: every org that added this email; each invite names its org.
  const invites = await tx.select({ id: orgInvites.id, orgId: orgInvites.orgId, role: orgInvites.role }).from(orgInvites).where(and(openOrgInvites(email), inviteIssuerIsAdmin, which));
  if (invites.length === 0) return [];
  await tx.insert(profiles).values({ email }).onConflictDoNothing({ target: profiles.email });
  const [profile] = await tx.select({ id: profiles.id, disabledAt: profiles.disabledAt }).from(profiles).where(eq(profiles.email, email)).limit(1);
  if (!profile || profile.disabledAt) return null;

  const now = new Date();
  const joined: typeof invites = [];
  for (const invite of invites) {
    // Only while still pending: a backstop to the lock against a racing revoke or decline.
    const accepted = await tx
      .update(orgInvites)
      .set({ status: 'accepted', acceptedAt: now })
      .where(and(eq(orgInvites.id, invite.id), eq(orgInvites.orgId, invite.orgId), eq(orgInvites.status, 'pending')))
      .returning({ id: orgInvites.id });
    if (accepted.length === 0) continue;
    await tx
      .insert(orgMemberships)
      .values({ orgId: invite.orgId, profileId: profile.id, role: invite.role })
      .onConflictDoUpdate({
        target: [orgMemberships.orgId, orgMemberships.profileId],
        set: {
          role: sql`CASE WHEN ${orgMemberships.role} = 'owner' OR (${orgMemberships.role} = 'admin' AND excluded.role = 'member') THEN ${orgMemberships.role} ELSE excluded.role END`,
        },
      });
    // In the org that added them (DB_RLS), not the one the caller acts in, if any.
    await runWithOrg(invite.orgId, () =>
      tx.insert(auditEvents).values({ orgId: invite.orgId, actorEmail: email, action: 'user.add_accept', target: email, metadata: { role: invite.role } }),
    );
    joined.push(invite);
  }
  if (joined.length > 0) await tx.execute(notifyAccess);
  return joined;
}

/**
 * Whether another org has an open add for `email`: with sign-up closed,
 * what lets an address without an account create one by signing
 * in, so it can accept (src/lib/auth/session-access.ts allowSignUp).
 */
export async function hasOpenOrgInvite(signedInEmail: string): Promise<boolean> {
  // org-scope: every org that added this email; each invite names its org.
  const [any] = await db.select({ id: orgInvites.id }).from(orgInvites).where(openOrgInvites(normalizeEmail(signedInEmail))).limit(1);
  return any !== undefined;
}

/**
 * Whether `email` may sign in with sign-up closed although the deployment's
 * sign-in policy doesn't admit it: it is a member of another active
 * org, or has an open add to one ({@link hasOpenOrgInvite}). A profile alone
 * is not enough: chat invites create one for any typed address, and a profile
 * in no org has nothing to sign in to (resolveOrgId throws NoOrgError).
 */
export async function hasOrgOrOpenInvite(signedInEmail: string): Promise<boolean> {
  const email = normalizeEmail(signedInEmail);
  const [member] = await db
    .select({ id: orgMemberships.id })
    // org-scope: the address's own memberships, across every org.
    .from(orgMemberships)
    .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
    .innerJoin(organizations, eq(organizations.id, orgMemberships.orgId))
    .where(and(eq(profiles.email, email), sql`${orgMemberships.orgId} <> ${SINGLE_ORG_ID}`, eq(organizations.status, 'active')))
    .limit(1);
  return member !== undefined || hasOpenOrgInvite(email);
}

/**
 * At sign-in, single-tenant only (./members.ts acceptPendingMember): joins
 * every other org with an open add for `email` (joinInvitedOrgs). The sign-in gate has already applied the domain policy.
 */
export async function acceptOrgInvites(signedInEmail: string): Promise<number> {
  const email = normalizeEmail(signedInEmail);
  // Unlocked first: nearly every sign-in has nothing pending.
  // org-scope: every org that added this email; each invite names its org.
  const [any] = await db.select({ id: orgInvites.id }).from(orgInvites).where(openOrgInvites(email)).limit(1);
  if (!any) return 0;

  const joined = await db.transaction(async (tx) => (await joinInvitedOrgs(tx, email))?.length ?? 0);
  if (joined > 0) invalidateProfileAccessCache();
  return joined;
}

/** The open adds for a signed-in `email`, by org name. */
export async function listMyInvites(signedInEmail: string): Promise<MyInvite[]> {
  const email = normalizeEmail(signedInEmail);
  const rows = await db
    .select({ id: orgInvites.id, orgId: orgInvites.orgId, orgName: organizations.name, role: orgInvites.role, expiresAt: orgInvites.expiresAt })
    // org-scope: the invitee's own adds, across the orgs that sent them.
    .from(orgInvites)
    .innerJoin(organizations, eq(organizations.id, orgInvites.orgId))
    .where(openOrgInvites(email))
    .orderBy(asc(organizations.name));
  return rows.map((row) => ({ ...row, expiresAt: toIso(row.expiresAt) }));
}

/**
 * A signed-in user accepting an add to another org, without signing in again:
 * the sign-in rules, then joinInvitedOrgs for that one add. Refusals name the
 * reason, since the add is theirs; another person's add is the same 404 as a
 * missing one.
 */
export async function acceptOrgInvite(signedInEmail: string, inviteId: string): Promise<{ orgId: string; role: ProfileRole }> {
  const email = normalizeEmail(signedInEmail);
  // The sign-in gate's domain policy (src/auth.ts): their session may predate a
  // change to it. Multi-tenant, any account may hold a session, and
  // the policy only decides who is in the deployment's org, never another.
  if (!isMultiTenant()) {
    const { allowedEmailDomains, allowedEmails } = await getAuthSettings(SIGN_IN_ORG_ID);
    if (!isAllowedSignInEmail(email, allowedEmailDomains, allowedEmails)) {
      throw new AccessChangeError("Your email isn't allowed to sign in here anymore, so you can't join", 403);
    }
  }

  const joined = await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    // org-scope: the invitee's own add, whichever org sent it.
    const [invite] = await tx
      .select({
        status: orgInvites.status,
        expired: isInviteExpired,
        orgStatus: organizations.status,
      })
      .from(orgInvites)
      .innerJoin(organizations, eq(organizations.id, orgInvites.orgId))
      .where(and(eq(orgInvites.id, inviteId), eq(orgInvites.email, email), sql`${orgInvites.orgId} <> ${SINGLE_ORG_ID}`))
      .limit(1);
    if (!invite || invite.status !== 'pending') throw new AccessChangeError('This invitation is no longer open', 404);
    if (invite.expired) throw new AccessChangeError('This invitation has expired. Ask an admin of the organization to resend it.', 410);
    if (invite.orgStatus !== 'active') throw new AccessChangeError("This organization isn't active", 403);

    const result = await joinInvitedOrgs(tx, email, eq(orgInvites.id, inviteId));
    if (result === null) throw new AccessChangeError('Your account is disabled', 403);
    if (result.length === 0) throw new AccessChangeError('This invitation is no longer open', 404);
    return { orgId: result[0].orgId, role: result[0].role };
  });
  invalidateProfileAccessCache();
  return joined;
}

/** A signed-in user turning down an add to another org, expired or not. */
export async function declineOrgInvite(signedInEmail: string, inviteId: string): Promise<void> {
  const email = normalizeEmail(signedInEmail);
  await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    // org-scope: the invitee's own add, whichever org sent it.
    const [invite] = await tx
      .select({ id: orgInvites.id, orgId: orgInvites.orgId, role: orgInvites.role })
      .from(orgInvites)
      .where(and(eq(orgInvites.id, inviteId), eq(orgInvites.email, email), eq(orgInvites.status, 'pending'), sql`${orgInvites.orgId} <> ${SINGLE_ORG_ID}`))
      .limit(1);
    if (!invite) throw new AccessChangeError('This invitation is no longer open', 404);
    const declined = await tx
      .update(orgInvites)
      .set({ status: 'declined' })
      .where(and(eq(orgInvites.id, invite.id), eq(orgInvites.orgId, invite.orgId), eq(orgInvites.status, 'pending')))
      .returning({ id: orgInvites.id });
    if (declined.length === 0) throw new AccessChangeError('This invitation is no longer open', 404);
    // In the org that added them (DB_RLS), not the one the caller acts in.
    await runWithOrg(invite.orgId, () =>
      tx.insert(auditEvents).values({ orgId: invite.orgId, actorEmail: email, action: 'user.add_decline', target: email, metadata: { role: invite.role } }),
    );
  });
}

/**
 * Removes `targetId` from the org, moving what they own in it to `successorId`
 * (a member). Their account stays, with any other orgs; their tokens for this
 * org and public links they created on its sessions are revoked.
 */
export async function removeOrgMember(actorInput: string, targetId: string, successorId: string, orgId: string): Promise<RemovalResult> {
  const actorEmail = normalizeEmail(actorInput);
  const result = await db.transaction(async (tx) => {
    await tx.execute(lockRoles);
    const actor = await memberOf(tx, orgId, eq(profiles.email, actorEmail));
    if (!actor) throw new AccessChangeError('Forbidden', 403);
    const target = await memberOf(tx, orgId, eq(profiles.id, targetId));
    if (!target) throw new AccessChangeError('User not found', 404);
    const successor = await memberOf(tx, orgId, eq(profiles.id, successorId));
    if (!successor) throw new AccessChangeError('Pick an active member to take over their content', 400);
    const denied = checkRemoval(asParty(actor), asParty(target), asParty(successor));
    if (denied) throw denied;

    const reassigned = await reassignOwnedContent(tx, orgId, target.id, successor.id);
    const revoked = await tx
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiTokens.userId, target.id), eq(apiTokens.orgId, orgId), isNull(apiTokens.revokedAt)))
      .returning({ id: apiTokens.id });
    await tx.update(shareLinks).set({ isActive: false }).where(and(
      eq(shareLinks.createdBy, target.id),
      sql`${shareLinks.sessionId} in (select ${sessions.id} from ${sessions} where ${sessions.orgId} = ${orgId})`,
    ));
    // Re-joining must not restore explicit grants; other orgs' grants stay.
    await tx.execute(sql`
      DELETE FROM ${deckShares} WHERE ${deckShares.userId} = ${target.id}
      AND ${deckShares.deckId} IN (SELECT ${decks.id} FROM ${decks} WHERE ${decks.orgId} = ${orgId})`);
    await tx.execute(sql`
      DELETE FROM ${workflowMembers} WHERE ${workflowMembers.userId} = ${target.id}
      AND ${workflowMembers.workflowId} IN (SELECT ${workflows.id} FROM ${workflows} WHERE ${workflows.orgId} = ${orgId})`);
    // Chat and paper invitations: the same rows paperMemberRole reads.
    await tx.execute(sql`
      DELETE FROM ${sessionMembers} WHERE ${sessionMembers.userId} = ${target.id}
      AND ${sessionMembers.sessionId} IN (SELECT ${sessions.id} FROM ${sessions} WHERE ${sessions.orgId} = ${orgId})`);
    await tx.delete(orgMemberships).where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.profileId, target.id)));
    if (target.email) {
      await tx
        .update(orgInvites)
        .set({ status: 'revoked' })
        .where(and(eq(orgInvites.orgId, orgId), eq(orgInvites.email, target.email), eq(orgInvites.status, 'pending')));
    }
    await revokeIssuedAdds(tx, target.id, orgId, actorEmail, 'issuer_removed');
    if (target.role === 'owner') await assertActiveOwner(tx, orgId, "The last owner can't be removed. Make someone else owner first.");

    await tx.insert(auditEvents).values({
      orgId,
      actorEmail,
      action: 'user.remove',
      target: target.email,
      metadata: { role: target.role, reassignedTo: successor.email, reassigned, revokedTokens: revoked.length },
    });
    await tx.execute(notifyAccess);
    return { reassigned, revokedTokens: revoked.length };
  });
  invalidateProfileAccessCache();
  return result;
}
