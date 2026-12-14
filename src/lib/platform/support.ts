import { and, asc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { auditEvents, notifications, organizations, orgMemberships, profiles, SINGLE_ORG_ID, type ProfileRole } from '@/lib/db/schema';
import { insertAuditEvents, recordAuditEvents } from '@/lib/audit';
import { normalizeEmail } from '@/lib/auth/validation';
import type { SupportToken } from '@/lib/impersonation-token';
import { SUPPORT_SESSION_MAX_MINUTES } from './support-cookie';

// Platform support sessions: a platform admin acting as one member
// of another org, for at most an hour, from the platform console. There is no
// table for them: a session is its rows in that org's audit log, so one can't
// exist without the trail its owners read.
//   - support.start: who, as whom, why, until when (metadata.sessionId,
//     reason, expiresAt). Its owners get a notification in the same transaction.
//   - support.request: every mutating request made under it (method, path).
//     Reads aren't recorded one by one: the start row says who could read
//     what and for how long, and a page polls too often for a row per GET.
//   - support.end: ended by the admin, replaced by their next session, or
//     ended by one of the org's owners (metadata.how 'ended-by-org').
// getAuthenticatedUser (src/lib/db/helpers.ts) honours the signed cookie only
// while supportSessionActive finds the start row and no end row, so ending is
// server-side: a copied cookie stops working too. One stopped server-side while
// its cookie is still good (SupportStop) refuses its requests instead,
// for good once a STOP_ACTIONS row follows its start.

export const SUPPORT_ACTIONS = { start: 'support.start', request: 'support.request', end: 'support.end' } as const;

/** Where an owner's notification opens: the audit log, filtered to session starts. */
export const SUPPORT_AUDIT_LINK = `/settings/admin/audit?action=${SUPPORT_ACTIONS.start}`;

export type StartSupportResult = 'started' | 'deployment' | 'not-found' | 'inactive' | 'not-member';

/**
 * Records the start of a support session in `orgId` and notifies its owners,
 * in one transaction; `replacing`, the admin's previous session (verified from
 * their cookie), is ended in the same one, in its own org. Nothing is written
 * unless it starts: never in the deployment's own org (its admins impersonate
 * there, POST /api/admin/impersonate), nor one that isn't active, nor as
 * anyone but a member, nor a disabled one.
 */
export async function startSupportSession(session: {
  sessionId: string;
  orgId: string;
  adminEmail: string;
  targetEmail: string;
  reason: string;
  expiresAt: Date;
  replacing: SupportToken | null;
}): Promise<StartSupportResult> {
  const { sessionId, orgId, adminEmail, reason, expiresAt, replacing } = session;
  if (orgId === SINGLE_ORG_ID) return 'deployment';
  const targetEmail = normalizeEmail(session.targetEmail);
  return runWithOrg(orgId, () =>
    db.transaction(async (tx) => {
      const [org] = await tx.select({ name: organizations.name, status: organizations.status }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
      if (!org) return 'not-found';
      if (org.status !== 'active') return 'inactive';
      const [member] = await tx
        .select({ profileId: orgMemberships.profileId, disabledAt: profiles.disabledAt })
        .from(orgMemberships)
        .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
        .where(and(eq(orgMemberships.orgId, orgId), eq(profiles.email, targetEmail)))
        .limit(1);
      // Disabled is refused as a non-member is: disabling keeps the account's memberships.
      if (!member || member.disabledAt !== null) return 'not-member';

      if (replacing) {
        await runWithOrg(replacing.orgId, () => insertAuditEvents(tx, [endEvent(replacing, adminEmail, 'replaced')]));
      }
      await insertAuditEvents(tx, [
        {
          orgId,
          actorEmail: adminEmail,
          action: SUPPORT_ACTIONS.start,
          target: targetEmail,
          // targetProfileId: the session is this account's, not its email's (supportSessionStatus).
          metadata: { platformAdmin: true, sessionId, reason, expiresAt: expiresAt.toISOString(), targetProfileId: member.profileId },
        },
      ]);
      const owners = await tx
        .select({ profileId: orgMemberships.profileId })
        .from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner')));
      if (owners.length > 0) {
        await tx.insert(notifications).values(
          owners.map(({ profileId }) => ({
            orgId,
            userId: profileId,
            type: 'support_access',
            title: 'Platform support is acting in your organization',
            body: `${adminEmail} started support access as ${targetEmail} until ${expiresAt.toISOString().slice(11, 16)} UTC. Reason: ${reason}`,
            link: SUPPORT_AUDIT_LINK,
          })),
        );
      }
      return 'started';
    }),
  );
}

function endEvent(token: SupportToken, actorEmail: string, how: 'ended' | 'replaced') {
  return {
    orgId: token.orgId,
    actorEmail,
    action: SUPPORT_ACTIONS.end,
    target: token.target,
    metadata: { platformAdmin: true, sessionId: token.sessionId, how },
  };
}

/** Ends the session server-side: from now on supportSessionActive is false for it. Throws on failure. */
export async function endSupportSession(token: SupportToken, actorEmail: string): Promise<void> {
  await runWithOrg(token.orgId, () => recordAuditEvents([endEvent(token, actorEmail, 'ended')]));
}

/**
 * Why an unexpired session stopped server-side, other than by its admin: one
 * of the org's owners ended it (who, and why), the org was suspended
 * or deleted, or its target is no longer a member or was disabled (for good). Its requests are
 * refused until the admin leaves it, rather than run as the admin in their own org.
 */
export type SupportStop =
  | { why: 'ended-by-org'; by: string; reason: string | null }
  | { why: 'org-suspended' }
  | { why: 'org-deleted' }
  | { why: 'member-removed' }
  | { why: 'account-deleted' }
  | { why: 'account-disabled' };

// Only the last hour of an org's support rows can matter (idx_audit_events_org_action_created).
const supportRowsSince = (now: Date) => new Date(now.getTime() - (SUPPORT_SESSION_MAX_MINUTES + 5) * 60_000);

/**
 * The org's audit rows that stop its live sessions. Read rather than
 * its current state alone, so a session stays stopped when the org is
 * reactivated or restored, or its member re-added, within its hour.
 */
const STOP_ACTIONS = ['org.suspend', 'org.delete', 'user.remove', 'user.delete_account'];

/**
 * Disabling is per account, so its row is in the deployment's own org, not the
 * session's (changeUserAccess): read there, so a session stays stopped when its
 * target is re-enabled within its hour.
 */
const DISABLE_ACTION = 'user.disable';

/** The deployment org's disable rows for `targets` since `since`. */
async function disableRows(targets: string[], since: Date): Promise<SupportRow[]> {
  if (targets.length === 0) return [];
  return runWithOrg(SINGLE_ORG_ID, () =>
    db
      .select(supportRowColumns)
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, SINGLE_ORG_ID), eq(auditEvents.action, DISABLE_ACTION), gte(auditEvents.createdAt, since), inArray(auditEvents.target, targets))),
  );
}

type SupportRow = { action: string; actorEmail: string; target: string | null; metadata: Record<string, unknown> | null; createdAt: Date };

const supportRowColumns = {
  action: auditEvents.action,
  actorEmail: auditEvents.actorEmail,
  target: auditEvents.target,
  metadata: auditEvents.metadata,
  createdAt: auditEvents.createdAt,
};

/** Why the session `start` began is stopped, from the org's status and its STOP_ACTIONS rows since; null if it isn't. */
function stoppedSince(start: SupportRow, rows: SupportRow[], orgStatus: string | undefined): SupportStop | null {
  // >=: createdAt is to the millisecond, and nothing that stops a session can precede its start in the same one.
  const after = rows.filter((row) => (STOP_ACTIONS.includes(row.action) || row.action === DISABLE_ACTION) && row.createdAt.getTime() >= start.createdAt.getTime());
  if ((orgStatus !== 'active' && orgStatus !== 'suspended') || after.some((row) => row.action === 'org.delete')) return { why: 'org-deleted' };
  if (orgStatus === 'suspended' || after.some((row) => row.action === 'org.suspend')) return { why: 'org-suspended' };
  // Account deletion rewrites the start row's target to the same pseudonym as its own row's (rewriteAuditLog).
  const asTarget = (row: SupportRow) => row.target !== null && start.target !== null && normalizeEmail(row.target) === start.target;
  if (after.some((row) => row.action === 'user.delete_account' && asTarget(row))) return { why: 'account-deleted' };
  if (after.some((row) => row.action === 'user.remove' && asTarget(row))) return { why: 'member-removed' };
  if (after.some((row) => row.action === DISABLE_ACTION && asTarget(row))) return { why: 'account-disabled' };
  return null;
}

function endedByOrg(row: { action: string; actorEmail: string; metadata: Record<string, unknown> | null }): SupportStop | null {
  if (row.action !== SUPPORT_ACTIONS.end || row.metadata?.how !== 'ended-by-org') return null;
  return { why: 'ended-by-org', by: row.actorEmail, reason: typeof row.metadata.reason === 'string' ? row.metadata.reason : null };
}

/** Whether the token's session is on (supportSessionStatus). */
export async function supportSessionActive(token: SupportToken, now: Date = new Date()): Promise<boolean> {
  return (await supportSessionStatus(token, now)).active;
}

/**
 * Whether the token's session is on: its start row is in the token's org, by
 * the token's admin, as its target, and unexpired; no end row; the org still
 * active and nothing since that stops it (stoppedSince). When an unexpired one
 * isn't because one of the org's owners ended it, the org was suspended or
 * deleted, or its target removed, their account deleted or disabled since its
 * start, `stopped` says so (its target disabled now, whenever, is
 * checkSupportSession's).
 * Matched by session id and admin, not target: account deletion rewrites the
 * target, and a deleted target must stop the session, not turn it off; so does
 * a start row whose target profile (metadata.targetProfileId) no longer holds
 * the token's email, as before that rewrite runs, or once the email signs up
 * again (sessions started before it was recorded go by the email). Ended by its admin
 * (ended, replaced) or expired, it is just off: their own leaving clears their
 * cookie, and expiry is when the browser drops it.
 */
export async function supportSessionStatus(
  token: SupportToken,
  now: Date = new Date(),
): Promise<{ active: boolean; stopped: SupportStop | null }> {
  return runWithOrg(token.orgId, async () => {
    const since = supportRowsSince(now);
    const [sessionRows, [org], disables] = await Promise.all([
      db
        .select(supportRowColumns)
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.orgId, token.orgId),
            gte(auditEvents.createdAt, since),
            or(
              and(inArray(auditEvents.action, [SUPPORT_ACTIONS.start, SUPPORT_ACTIONS.end]), sql`${auditEvents.metadata}->>'sessionId' = ${token.sessionId}`),
              inArray(auditEvents.action, STOP_ACTIONS),
            ),
          ),
        ),
      db.select({ status: organizations.status }).from(organizations).where(eq(organizations.id, token.orgId)).limit(1),
      disableRows([normalizeEmail(token.target)], since),
    ]);
    const rows = [...sessionRows, ...disables];
    const start = rows.find(
      (row) =>
        row.action === SUPPORT_ACTIONS.start &&
        row.actorEmail.toLowerCase() === token.actor &&
        typeof row.metadata?.expiresAt === 'string' &&
        new Date(row.metadata.expiresAt).getTime() > now.getTime(),
    );
    if (!start) return { active: false, stopped: null };
    const stopped = stoppedSince(start, rows, org?.status);
    const targetEmail = normalizeEmail(token.target);
    // Only the deletion rewrite renames the start row's target: whatever else stopped it
    // (or nothing left to say what), the session is stopped, never off.
    if (start.target !== targetEmail) {
      return { active: false, stopped: rows.map(endedByOrg).find(Boolean) ?? stopped ?? { why: 'account-deleted' } };
    }
    if (rows.some((row) => row.action === SUPPORT_ACTIONS.end)) return { active: false, stopped: rows.map(endedByOrg).find(Boolean) ?? null };
    if (stopped) return { active: false, stopped };
    const targetProfileId = start.metadata?.targetProfileId;
    if (typeof targetProfileId === 'string') {
      const [current] = await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.email, targetEmail)).limit(1);
      if (current?.id !== targetProfileId) return { active: false, stopped: { why: 'account-deleted' } };
    }
    return { active: true, stopped: null };
  });
}

export const SUPPORT_OWNER_ONLY = 'Only an owner of the organization can see or end support sessions';

/** A live support session in an org, as its owners see it. */
export interface LiveSupportSession {
  sessionId: string;
  adminEmail: string;
  target: string;
  reason: string | null;
  startedAt: string;
  expiresAt: string;
}

/**
 * The org's support sessions still on: started in the last hour, unexpired,
 * with no end row, not stopped (stoppedSince) and their target still a member
 * and not disabled. Oldest first.
 */
export async function listLiveSupportSessions(orgId: string, now: Date = new Date()): Promise<LiveSupportSession[]> {
  return runWithOrg(orgId, async () => {
    const since = supportRowsSince(now);
    const [orgRows, [org]] = await Promise.all([
      db
        .select(supportRowColumns)
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.orgId, orgId),
            inArray(auditEvents.action, [SUPPORT_ACTIONS.start, SUPPORT_ACTIONS.end, ...STOP_ACTIONS]),
            gte(auditEvents.createdAt, since),
          ),
        )
        .orderBy(asc(auditEvents.createdAt)),
      db.select({ status: organizations.status }).from(organizations).where(eq(organizations.id, orgId)).limit(1),
    ]);
    const targets = [...new Set(orgRows.flatMap((row) => (row.action === SUPPORT_ACTIONS.start && row.target ? [row.target] : [])))];
    const rows = [...orgRows, ...(await disableRows(targets, since))];
    // Each target member's profile id, by email; a disabled one isn't listed.
    const members =
      targets.length === 0
        ? new Map<string, string>()
        : new Map(
            (
              await db
                .select({ email: profiles.email, id: profiles.id })
                .from(orgMemberships)
                .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
                .where(and(eq(orgMemberships.orgId, orgId), inArray(profiles.email, targets), isNull(profiles.disabledAt)))
            ).flatMap((m) => (m.email ? [[m.email, m.id] as const] : [])),
          );
    const ended = new Set(rows.flatMap((row) => (row.action === SUPPORT_ACTIONS.end && typeof row.metadata?.sessionId === 'string' ? [row.metadata.sessionId] : [])));
    return rows.flatMap((row) => {
      const { sessionId, expiresAt, reason, targetProfileId } = row.metadata ?? {};
      if (row.action !== SUPPORT_ACTIONS.start || typeof sessionId !== 'string' || ended.has(sessionId)) return [];
      if (typeof expiresAt !== 'string' || !(new Date(expiresAt).getTime() > now.getTime())) return [];
      if (!row.target || !members.has(row.target) || stoppedSince(row, rows, org?.status)) return [];
      if (typeof targetProfileId === 'string' && members.get(row.target) !== targetProfileId) return [];
      return [
        {
          sessionId,
          adminEmail: row.actorEmail,
          target: row.target ?? '',
          reason: typeof reason === 'string' ? reason : null,
          startedAt: row.createdAt.toISOString(),
          expiresAt,
        },
      ];
    });
  });
}

/**
 * One of the org's owners ends a live support session in it: its
 * end row, with the owner as actor, so supportSessionActive refuses it from the
 * next request on. 'not-found' unless the session is live in that org, so an
 * owner can't end (or write rows for) another org's session. Throws on failure.
 */
export async function endSupportSessionAsOrg(end: {
  orgId: string;
  sessionId: string;
  ownerEmail: string;
  reason: string | null;
  now?: Date;
}): Promise<'ended' | 'not-found'> {
  const session = (await listLiveSupportSessions(end.orgId, end.now)).find((live) => live.sessionId === end.sessionId);
  if (!session) return 'not-found';
  await runWithOrg(end.orgId, () =>
    recordAuditEvents([
      {
        orgId: end.orgId,
        actorEmail: end.ownerEmail,
        action: SUPPORT_ACTIONS.end,
        target: session.target,
        metadata: { sessionId: session.sessionId, how: 'ended-by-org', reason: end.reason, supportAdmin: session.adminEmail },
      },
    ]),
  );
  return 'ended';
}

/** Records one mutating request made under the session, in its org. Throws on failure. */
export async function recordSupportRequest(token: SupportToken, method: string, path: string): Promise<void> {
  await runWithOrg(token.orgId, () =>
    recordAuditEvents([
      {
        orgId: token.orgId,
        actorEmail: token.actor,
        action: SUPPORT_ACTIONS.request,
        target: normalizeEmail(token.target),
        metadata: { platformAdmin: true, sessionId: token.sessionId, method, path },
      },
    ]),
  );
}

/** The most members the console offers to act as. */
export const SUPPORT_MEMBER_LIST_LIMIT = 500;

/**
 * An org's members to pick from, owners first, or null when there is no such
 * org. A disabled one is listed as such: startSupportSession refuses them.
 */
export async function listSupportMembers(orgId: string): Promise<Array<{ email: string; role: ProfileRole; disabled: boolean }> | null> {
  return runWithOrg(orgId, async () => {
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!org) return null;
    const rows = await db
      .select({ email: profiles.email, role: orgMemberships.role, disabledAt: profiles.disabledAt })
      .from(orgMemberships)
      .innerJoin(profiles, eq(orgMemberships.profileId, profiles.id))
      .where(eq(orgMemberships.orgId, orgId))
      .orderBy(sql`${orgMemberships.role} = 'owner' DESC`, asc(profiles.email))
      .limit(SUPPORT_MEMBER_LIST_LIMIT);
    return rows.flatMap((row) => (row.email ? [{ email: row.email, role: row.role, disabled: row.disabledAt !== null }] : []));
  });
}
