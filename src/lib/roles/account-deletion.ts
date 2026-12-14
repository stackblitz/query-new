import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { authenticatedActor } from '@/lib/auth/audit';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import {
  agentMemories,
  apiTokens,
  auditEvents,
  authVerificationTokens,
  brandAssets,
  dashboardBookmarks,
  dashboards,
  dataTeamRequestDrafts,
  deckShares,
  deckThemes,
  decks,
  papers,
  labels,
  notifications,
  orgConfigDrafts,
  orgConfigProposals,
  orgConfigVersions,
  orgDataKeys,
  organizations,
  orgInvites,
  orgMemberships,
  orgSecrets,
  pageViews,
  pendingAuditRewrites,
  profiles,
  scheduledQueries,
  sessionMembers,
  sessionPins,
  sessionReads,
  sessions,
  shareLinks,
  SINGLE_ORG_ID,
  workflowBookmarks,
  workflowMembers,
  workflows,
} from '@/lib/db/schema';
import { invalidateProfileAccessCache } from '@/lib/admin';
import { boltSecretName, forgetBoltAdmin, orgBoltStateStore } from '@/lib/agent/tools/bolt';
import { normalizeEmail } from '@/lib/auth/validation';
import { DATA_KEY_VERSION } from '@/lib/org-config/secret-crypto';
import { BOLT_OAUTH_SECRET_PREFIX } from '@/lib/org-config/secret-names';
import { DELETION_REAPPLY_ACTOR } from '@/lib/orgs/deletion';
import { ROLE_LOCK_KEY } from './bootstrap';
import { AccessChangeError } from './manage';
import { reassignOwnedContent, type Reassigned } from './members';
import { soleOwnedOrgs } from './other-orgs';

// A person deleting their own account (GDPR erasure). What happens
// to what, precisely (also in docs/DATA_DELETION.md):
//
// - Refused while they are the only active owner of any org, the deployment's
//   included, naming those orgs: an org must keep an owner.
// - Org content they own moves to an active owner of that org, in every org
//   (reassignOwnedContent: sessions, dashboards, workflows, decks, papers, scheduled
//   queries, labels), as when an admin removes someone. The org's work stays
//   the org's. Their chat monitors end instead of moving.
// - Their own data is deleted, in every org: agent memories, notifications,
//   API tokens, page views, read markers, deck themes, dashboard and app
//   bookmarks, data-team request drafts, share grants to them (sessions, workflows,
//   decks), memberships, invites to their email and pending sign-in links.
// - Public share links they created are revoked in every org.
// - What they wrote in an org stays, by a pseudonymous author: messages,
//   comments, reactions, feedback, runs, versions, query history. The profile
//   row is kept as that author with its email cleared (and removed, disabled,
//   deleted_at set): deleting it would cascade into the org's history.
// - Their email is replaced by `deleted-user:<profile id>` wherever the app
//   stored it as text: audit events (actor, target and metadata) and the
//   config, secret, branding and draft rows that name who saved them. The
//   audit log's after commit, recorded in pending_audit_rewrites until done,
//   and with it every org's Bolt connection, which holds it encrypted: who
//   connected it, and their authorizations in progress.
// - Signing in again with the same email starts a new, empty account.
// - A request of theirs still in flight can't grant the deleted profile access
//   or ownership afterwards: drizzle/0095's triggers refuse those rows, waiting
//   on this transaction's FOR UPDATE on the profile. Nor leave the
//   personal rows deleted above or start a run: drizzle/0096's refuse or skip
//   them, and a run admitted before is refused at its claim.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What an erased account is called where its email was. */
export function deletedUserPseudonym(profileId: string): string {
  return `deleted-user:${profileId}`;
}

export interface AccountDeletionResult {
  /** Per org the content moved in: who took it over, and how much. */
  reassigned: { orgId: string; to: string | null; counts: Reassigned }[];
}

/** The account's earliest active fellow owner of the org, other than itself. */
async function successorIn(tx: Tx, orgId: string, profileId: string): Promise<{ id: string; email: string | null } | undefined> {
  if (orgId === SINGLE_ORG_ID) {
    const [row] = await tx
      .select({ id: profiles.id, email: profiles.email })
      .from(profiles)
      .where(and(eq(profiles.role, 'owner'), isNull(profiles.disabledAt), isNull(profiles.removedAt), ne(profiles.id, profileId)))
      .orderBy(asc(profiles.createdAt))
      .limit(1);
    return row;
  }
  const [row] = await tx
    .select({ id: profiles.id, email: profiles.email })
    .from(orgMemberships)
    .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
    .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner'), isNull(profiles.disabledAt), ne(profiles.id, profileId)))
    .orderBy(asc(orgMemberships.createdAt))
    .limit(1);
  return row;
}

/**
 * Every org where the account owns content, membership or not (src/lib/roles/other-orgs.ts
 * lists the same tables), and whether it is waiting for its purge.
 */
async function orgsWithContent(tx: Tx, profileId: string): Promise<{ orgId: string; deleted: boolean }[]> {
  const res = await runCrossOrg("account deletion: the account's content in every org", () =>
    // org-scope: every org the account owns content in, to hand each org's over within it.
    tx.execute<{ org_id: string; deleted: boolean }>(sql`
      SELECT owned.org_id, o.status = 'deleted' AS deleted FROM (
        SELECT org_id FROM ${sessions} WHERE user_id = ${profileId}
        UNION SELECT org_id FROM ${dashboards} WHERE user_id = ${profileId}
        UNION SELECT org_id FROM ${workflows} WHERE user_id = ${profileId}
        UNION SELECT org_id FROM ${decks} WHERE user_id = ${profileId}
        UNION SELECT org_id FROM ${papers} WHERE user_id = ${profileId}
        UNION SELECT org_id FROM ${scheduledQueries} WHERE user_id = ${profileId}
        UNION SELECT org_id FROM ${labels} WHERE owner_user_id = ${profileId}
      ) owned JOIN ${organizations} o ON o.id = owned.org_id`),
  );
  return res.rows.map((r) => ({ orgId: r.org_id, deleted: r.deleted }));
}

/** Org names for messages, the deployment's included. */
async function orgNames(tx: Tx, orgIds: string[]): Promise<Map<string, string>> {
  if (orgIds.length === 0) return new Map();
  const rows = await tx.select({ id: organizations.id, name: organizations.name }).from(organizations).where(inArray(organizations.id, orgIds));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * Deletes the signed-in person's own account (see the header). `confirmEmail`
 * must be their email, typed by them. Throws AccessChangeError: 400 for a
 * wrong confirmation, 409 naming the orgs that block it.
 */
export async function deleteOwnAccount(input: { profileId: string; email: string; confirmEmail: string }): Promise<AccountDeletionResult> {
  const email = normalizeEmail(input.email);
  if (normalizeEmail(input.confirmEmail) !== email) throw new AccessChangeError('Type your email address to confirm', 400);
  return deleteAccount({ profileId: input.profileId, email }, null);
}

/**
 * Deletes an account again after a backup restore undid its deletion
 * (scripts/reapply-deletions.ts): deleteOwnAccount's steps, by profile id, as
 * DELETION_REAPPLY_ACTOR. Its email is read from the restored row. The same
 * refusals apply (409: the only owner of an org); 404 when there is no such
 * account or it is already deleted.
 */
export async function reapplyAccountDeletion(profileId: string): Promise<AccountDeletionResult> {
  return deleteAccount({ profileId }, DELETION_REAPPLY_ACTOR);
}

/** `operator`: who the audit events name instead of the person themselves; null for the person. */
async function deleteAccount(match: { profileId: string; email?: string }, operator: string | null): Promise<AccountDeletionResult> {
  const pseudonym = deletedUserPseudonym(match.profileId);

  const result = await db.transaction(async (tx) => {
    // Held to commit: the owner checks below are plain reads that rely on no role change committing meanwhile.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
    const [me] = await tx
      .select({ id: profiles.id, email: profiles.email, role: profiles.role, removedAt: profiles.removedAt, deletedAt: profiles.deletedAt })
      .from(profiles)
      .where(and(eq(profiles.id, match.profileId), match.email === undefined ? undefined : eq(profiles.email, match.email)))
      .for('update')
      .limit(1);
    if (!me || me.deletedAt || !me.email) throw new AccessChangeError('Account not found', 404);
    const email = normalizeEmail(me.email);

    // Every check before any write, so a refusal changes nothing.
    // An org waiting for its purge needs no owner: if they are its last, restoreOrg refuses it.
    const soleOwnerOf = await soleOwnedOrgs(tx, me.id, { skipDeleted: true });
    if (me.role === 'owner' && !me.removedAt && !(await successorIn(tx, SINGLE_ORG_ID, me.id))) {
      soleOwnerOf.unshift((await orgNames(tx, [SINGLE_ORG_ID])).get(SINGLE_ORG_ID) ?? 'this deployment');
    }
    if (soleOwnerOf.length > 0) {
      throw new AccessChangeError(
        `You're the only owner of ${soleOwnerOf.join(', ')}. Make someone else an owner there first, or delete the organization.`,
        409,
      );
    }
    const contentOrgs = await orgsWithContent(tx, me.id);
    const successors = new Map<string, { id: string; email: string | null }>();
    const orphaned: string[] = [];
    for (const { orgId, deleted } of contentOrgs) {
      const successor = await successorIn(tx, orgId, me.id);
      if (successor) successors.set(orgId, successor);
      // In an org waiting for its purge with no one to take it over, the content goes with the org.
      else if (!deleted) orphaned.push(orgId);
    }
    if (orphaned.length > 0) {
      const names = await orgNames(tx, orphaned);
      throw new AccessChangeError(
        `${orphaned.map((id) => names.get(id) ?? id).join(', ')} has no other active owner to take over your content. Ask an admin there to make someone owner first.`,
        409,
      );
    }

    // org-scope: the account's memberships in every org, for the audit trail below.
    const memberOf = (await tx.select({ orgId: orgMemberships.orgId }).from(orgMemberships).where(eq(orgMemberships.profileId, me.id))).map((m) => m.orgId);

    const reassigned: AccountDeletionResult['reassigned'] = [];
    for (const [orgId, successor] of successors) {
      const counts = await runWithOrg(orgId, () => reassignOwnedContent(tx, orgId, me.id, successor.id));
      reassigned.push({ orgId, to: successor.email, counts });
    }

    await runCrossOrg("account deletion: the account's own rows in every org", async () => {
      // org-scope: the account's personal rows, in every org.
      await tx.delete(agentMemories).where(eq(agentMemories.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(notifications).where(eq(notifications.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(apiTokens).where(eq(apiTokens.userId, me.id));
      // org-scope: account-wide revocation of this creator’s links, including sessions already reassigned.
      await tx.update(shareLinks).set({ isActive: false }).where(eq(shareLinks.createdBy, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(pageViews).where(eq(pageViews.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(sessionReads).where(eq(sessionReads.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(sessionPins).where(eq(sessionPins.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(deckThemes).where(eq(deckThemes.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(dashboardBookmarks).where(eq(dashboardBookmarks.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(workflowBookmarks).where(eq(workflowBookmarks.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(dataTeamRequestDrafts).where(eq(dataTeamRequestDrafts.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(sessionMembers).where(eq(sessionMembers.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(workflowMembers).where(eq(workflowMembers.userId, me.id));
      // org-scope: the account's personal rows, in every org.
      await tx.delete(deckShares).where(eq(deckShares.userId, me.id));
      // org-scope: the account's memberships in every org.
      await tx.delete(orgMemberships).where(eq(orgMemberships.profileId, me.id));
      // org-scope: invites to the account's email, from every org.
      await tx.delete(orgInvites).where(eq(orgInvites.email, email));
      await tx.delete(authVerificationTokens).where(eq(authVerificationTokens.identifier, email));

      // The email where it was stored as text: the pseudonym keeps one person's rows together.
      // The audit log's is rewritten after commit (rewriteAuditLog). In any case: rows written
      // before sign-in lowercased emails may spell it in mixed case.
      // org-scope: who saved each org's config versions, in every org.
      await tx.update(orgConfigVersions).set({ createdBy: pseudonym }).where(sql`lower(${orgConfigVersions.createdBy}) = ${email}`);
      // org-scope: who last set each org's secrets, in every org.
      await tx.update(orgSecrets).set({ updatedBy: pseudonym }).where(sql`lower(${orgSecrets.updatedBy}) = ${email}`);
      // org-scope: who uploaded each org's brand assets, in every org.
      await tx.update(brandAssets).set({ createdBy: pseudonym }).where(sql`lower(${brandAssets.createdBy}) = ${email}`);
      // org-scope: who started each org's config drafts, in every org.
      await tx.update(orgConfigDrafts).set({ createdBy: pseudonym }).where(sql`lower(${orgConfigDrafts.createdBy}) = ${email}`);
      // org-scope: who decided each org's config proposals, in every org.
      await tx.update(orgConfigProposals).set({ decidedBy: pseudonym }).where(sql`lower(${orgConfigProposals.decidedBy}) = ${email}`);
    });

    const now = new Date();
    await tx
      .update(profiles)
      .set({ email: null, role: 'member', disabledAt: now, removedAt: now, deletedAt: now, activeOrgId: null, agentSettings: {}, updatedAt: now })
      .where(eq(profiles.id, me.id));

    // In the deployment's org and each org they were in or held content in, in that org (DB_RLS).
    for (const orgId of new Set([SINGLE_ORG_ID, ...memberOf, ...successors.keys()])) {
      const moved = reassigned.find((r) => r.orgId === orgId);
      const metadata = { ...(moved && { reassignedTo: moved.to, reassigned: moved.counts }), ...(operator && { reapplied: true }) };
      await runWithOrg(orgId, () =>
        tx.insert(auditEvents).values({
          orgId,
          actorEmail: operator ?? pseudonym,
          action: 'user.delete_account',
          target: pseudonym,
          metadata: Object.keys(metadata).length > 0 ? metadata : null,
        }),
      );
    }
    await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
    // The audit rewrite, recorded with its bound as the tx's last statement: anything writing this
    // email's audit rows under the role lock (an invite) writes them after this commits, so their
    // created_at (clock_timestamp(), even if its tx began first) is later. Not due for the sweep
    // before the grace: the rewrite below runs first, and the sweep's run after it takes the
    // account's own requests that wrote after the cutoff (rewriteAuditLog's grace).
    // As text: a JS Date would drop the microseconds.
    const [{ cutoff }] = (
      await runCrossOrg('account deletion: records its audit log rewrite', () =>
        tx.execute<{ cutoff: string }>(sql`
          INSERT INTO ${pendingAuditRewrites} (profile_id, email, cutoff, next_attempt_at)
          VALUES (${me.id}, ${email}, clock_timestamp(), clock_timestamp() + ${`${AUDIT_REWRITE_GRACE_MS} milliseconds`}::interval)
          RETURNING cutoff::text AS cutoff`),
      )
    ).rows;
    // The email comes from the locked row (a reapply passes only the profile id).
    return { reassigned, cutoff, email };
  });
  invalidateProfileAccessCache();
  // The account is gone either way; the client signs out after a success. A failed rewrite is the
  // sweep's to retry, a re-apply's too: its step is done once the deletion commits.
  await finishAuditRewrite({ profileId: match.profileId, email: result.email, cutoff: result.cutoff, attempts: 0 }, new Date());
  return { reassigned: result.reassigned };
}

/**
 * Erases the email from every org's Bolt connection (withoutBoltAdmin), which
 * holds it encrypted, out of the SQL rewrites' reach. Every org that has one,
 * not just the account's: its memberships are gone by now, and an org it was
 * removed from may still name it. What a new account of the email did from
 * `supersededMs` (its record's superseded_at) on stays that account's. Through
 * the connection's compare-and-swap, so a run refreshing the token meanwhile
 * is never written over. Tries every org, then throws if any failed, for the
 * sweep to retry.
 */
async function forgetInBoltConnections(email: string, pseudonym: string, supersededMs: number | null): Promise<void> {
  // Not one whose org's data key is gone (a purge under way): no one can read it, and it would fail every pass.
  const connections = await runCrossOrg("account deletion: every org's Bolt connection", () =>
    // org-scope: every org's Bolt connection, each then rewritten within its own org.
    db.execute<{ org_id: string; name: string }>(sql`
      SELECT s.org_id, s.name FROM ${orgSecrets} s
      WHERE starts_with(s.name, ${BOLT_OAUTH_SECRET_PREFIX})
        AND (s.key_version <> ${DATA_KEY_VERSION} OR EXISTS (SELECT 1 FROM ${orgDataKeys} k WHERE k.org_id = s.org_id))`),
  );
  const theirs = (at: string | undefined) => {
    const t = at === undefined ? NaN : Date.parse(at);
    // Unrecorded or unreadable: erased, as theirs.
    return supersededMs === null || Number.isNaN(t) || t < supersededMs;
  };
  let failed = 0;
  for (const { org_id: orgId, name } of connections.rows) {
    if (name !== boltSecretName(orgId)) continue;
    try {
      await runWithOrg(orgId, () => forgetBoltAdmin(orgBoltStateStore(orgId, pseudonym), email, pseudonym, theirs));
    } catch (err) {
      failed++;
      console.error(`[account-deletion] Could not erase ${pseudonym} from the Bolt connection of org ${orgId}: ${failureReason(err)}`);
    }
  }
  if (failed > 0) throw new Error(`The Bolt connection of ${failed} org(s) still names the account`);
}

const AUDIT_REWRITE_BATCH = 5000;
/**
 * How long a recorded rewrite waits for the deletion's own attempt before the
 * sweep may take it, and how long after the cutoff the account's own requests
 * in flight (writers without the role lock) may still write audit rows as it.
 */
export const AUDIT_REWRITE_GRACE_MS = 15 * 60 * 1000;
/** Rewrites one sweep takes on, each a scan of the whole log. */
export const AUDIT_REWRITE_SWEEP_LIMIT = 20;
const AUDIT_REWRITE_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

/** The wait after a rewrite's `attempts`-th failure: 15 minutes, doubling, at most a day. Never given up. */
export function auditRewriteBackoffMs(attempts: number): number {
  return Math.min(AUDIT_REWRITE_GRACE_MS * 2 ** Math.max(attempts - 1, 0), AUDIT_REWRITE_MAX_BACKOFF_MS);
}

type PendingAuditRewrite = {
  profileId: string;
  email: string;
  /** A timestamptz, as text. */
  cutoff: string;
  /** Failed attempts before this one. */
  attempts: number;
};

/**
 * Why a query failed, without its params (the email): drizzle's error message
 * lists them, so only Postgres's own code and message, from the cause.
 */
function failureReason(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  if (!(cause instanceof Error) || cause.message.startsWith('Failed query')) return 'query failed';
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' ? `${code}: ${cause.message}` : cause.message;
}

/**
 * Runs a recorded rewrite (the audit log, then the Bolt connections): on
 * success, once its grace is over (`now`, as the rewrite began, past cutoff +
 * AUDIT_REWRITE_GRACE_MS), deletes its record, and with it the email; before
 * that the record stays for the sweep's run. On failure counts the attempt
 * and backs off. Never throws, and logs only the pseudonym. Returns whether it
 * finished.
 */
async function finishAuditRewrite(pending: PendingAuditRewrite, now: Date): Promise<boolean> {
  const pseudonym = deletedUserPseudonym(pending.profileId);
  const grace = `${AUDIT_REWRITE_GRACE_MS} milliseconds`;
  try {
    // An earlier deletion of the same email still pending owns the rows up to its own cutoff, and
    // its account's own requests in its grace, up to when this account took the email.
    const [{ since, actorSince, graceEnd, supersededMs }] = (
      await runCrossOrg('account deletion: the bounds of its audit log rewrite', () =>
        db.execute<{ since: string | null; actorSince: string | null; graceEnd: string; supersededMs: number | null }>(sql`
          SELECT (SELECT max(cutoff) FROM ${pendingAuditRewrites} WHERE email = ${pending.email} AND cutoff < ${pending.cutoff}::timestamptz)::text AS since,
            (SELECT coalesce(superseded_at, cutoff) FROM ${pendingAuditRewrites} WHERE email = ${pending.email} AND cutoff < ${pending.cutoff}::timestamptz
              ORDER BY cutoff DESC LIMIT 1)::text AS "actorSince",
            (${pending.cutoff}::timestamptz + ${grace}::interval)::text AS "graceEnd",
            (SELECT extract(epoch FROM superseded_at) * 1000 FROM ${pendingAuditRewrites} WHERE profile_id = ${pending.profileId})::float8 AS "supersededMs"`),
      )
    ).rows;
    await rewriteAuditLog(pending.email, pseudonym, pending.cutoff, { since, actorSince, grace: { profileId: pending.profileId, until: graceEnd } });
    await forgetInBoltConnections(pending.email, pseudonym, supersededMs ?? null);
    await runCrossOrg('account deletion: clears its finished audit log rewrite', () =>
      db.execute(sql`
        DELETE FROM ${pendingAuditRewrites}
        WHERE profile_id = ${pending.profileId} AND cutoff + ${grace}::interval <= ${now.toISOString()}::timestamptz`),
    );
    return true;
  } catch (err) {
    const attempts = pending.attempts + 1;
    const retryAt = new Date(now.getTime() + auditRewriteBackoffMs(attempts));
    console.error(`[account-deletion] Audit log rewrite failed for ${pseudonym} (attempt ${attempts}), retrying from ${retryAt.toISOString()}: ${failureReason(err)}`);
    try {
      await runCrossOrg('account deletion: backs off its failed audit log rewrite', () =>
        db.execute(sql`
          UPDATE ${pendingAuditRewrites} SET attempts = ${attempts}, next_attempt_at = ${retryAt.toISOString()}::timestamptz
          WHERE profile_id = ${pending.profileId}`),
      );
    } catch (backoffErr) {
      // The record stays due as it was, so the next sweep retries it anyway.
      console.error(`[account-deletion] Could not record the failed audit log rewrite for ${pseudonym}: ${failureReason(backoffErr)}`);
    }
    return false;
  }
}

/**
 * The hourly sweep (src/lib/scheduler/scheduler.ts): finishes the recorded
 * audit log rewrites that are due, oldest due first, at most
 * AUDIT_REWRITE_SWEEP_LIMIT. One failing backs off on its own and doesn't stop
 * the others or fail the pass. `only`, for tests sharing the table: just these
 * profiles' records.
 */
export async function runPendingAuditRewrites(now: Date = new Date(), only?: string[]): Promise<{ finished: number; failed: number }> {
  const due = await runCrossOrg('account deletion: due audit log rewrites', () =>
    db.execute<PendingAuditRewrite>(sql`
      SELECT profile_id AS "profileId", email, cutoff::text AS cutoff, attempts FROM ${pendingAuditRewrites}
      WHERE next_attempt_at <= ${now.toISOString()}::timestamptz${only === undefined ? sql`` : sql` AND profile_id IN ${only}`} ORDER BY next_attempt_at LIMIT ${AUDIT_REWRITE_SWEEP_LIMIT}`),
  );
  let finished = 0;
  for (const pending of due.rows) if (await finishAuditRewrite(pending, now)) finished++;
  const failed = due.rows.length - finished;
  if (due.rows.length > 0) console.log(`[account-deletion] Audit log rewrite sweep: ${finished} finished, ${failed} failed`);
  return { finished, failed };
}

/**
 * Audit actions whose metadata.member is an existing profile's email, looked up
 * by the share routes (sessions, decks, workflows) before they write, without
 * the role lock: one written after the cutoff, before a new profile took the
 * email, names the deleted account.
 */
const MEMBER_LOOKUP_ACTIONS = ['session.member_add', 'session.member_role_change', 'deck.member_add', 'deck.member_remove', 'workflow.member_add'];

/** A regex matching `text` literally: ASCII punctuation escaped, which Postgres's AREs read as itself. */
function literalPattern(text: string): string {
  return text.replace(/[!-/:-@[-\x60{-~]/g, (c) => `\\${c}`);
}

/**
 * Replaces the email with the pseudonym in the audit log (actor, target and
 * metadata), in any case (rows written before sign-in lowercased emails may spell it in mixed
 * case; `email` is normalized), walking audit_events in primary-key batches, each its own
 * statement. No index finds an email across orgs, so this is a full scan of the
 * log: it runs after the deletion's transaction, not under its role lock.
 * Only rows created by `cutoff` (a timestamptz, as text), the end of
 * the deletion's transaction: the same email invited or signed up again while
 * the scan runs is a new person, whose rows keep it. And only rows created after
 * `since`, an earlier deletion's cutoff for the same email whose rewrite is still
 * pending: those rows are its account's, for its own pseudonym; with the email
 * as actor, only from `actorSince`, when this account took the email (before
 * then they are the earlier account's requests in its grace). Plus, up to
 * `grace.until`, rows written after the cutoff with the email as their actor:
 * the account's own requests still in flight when it was deleted, from writers
 * that don't take the role lock (deleteOrgSecret waiting on the deletion's lock
 * on the secret's row, recordAuditEvent after a route's change); and with it as
 * metadata.member of a MEMBER_LOOKUP_ACTIONS share (one of those from before
 * `actorSince` is the earlier account's too, left to its grace). Only while
 * `grace.profileId`'s record exists and before its superseded_at, read in each
 * batch: a new profile of the email, created even while the scan runs, writes
 * the new account's rows after it. Not other rows naming it as target or in
 * metadata: an invite of the same email after the cutoff is a new person's. Idempotent.
 * Returns the rows rewritten. `afterBatch` is for tests.
 */
export async function rewriteAuditLog(
  email: string,
  pseudonym: string,
  cutoff: string,
  opts: {
    since?: string | null;
    actorSince?: string | null;
    grace?: { profileId: string; until: string } | null;
    batchSize?: number;
    afterBatch?: () => Promise<void>;
  } = {},
): Promise<number> {
  const { since = null, actorSince = null, grace = null, batchSize = AUDIT_REWRITE_BATCH, afterBatch } = opts;
  // Sign-ins record the email's hash as their actor.
  const actorIs = sql`(lower(a.actor_email) = ${email} OR a.actor_email = ${authenticatedActor(email)})`;
  const asActor = sql`${actorIs}${actorSince === null ? sql`` : sql` AND a.created_at >= ${actorSince}::timestamptz`}`;
  // Whole JSON strings only, quotes included: "joann@…" holds "ann@…" as a substring.
  // JSON-escaping leaves an email's letters as they are, so the quoted text matches it in any case.
  // Found with strpos (the email is normalized), about twice as fast as the regex on every row of the scan.
  const [quotedEmail, quotedPseudonym] = [JSON.stringify(email), JSON.stringify(pseudonym)];
  const anywhereInMetadata = sql`strpos(lower(a.metadata::text), ${quotedEmail}) > 0`;
  // A share naming the email before this account took it looked up the earlier account: its grace's row.
  const inMetadata =
    actorSince === null
      ? anywhereInMetadata
      : sql`${anywhereInMetadata} AND (a.created_at >= ${actorSince}::timestamptz OR a.action NOT IN ${MEMBER_LOOKUP_ACTIONS}
          OR lower(a.metadata->>'member') IS DISTINCT FROM ${email})`;
  let after: string | null = null;
  let rewritten = 0;
  for (;;) {
    const res = await runCrossOrg("account deletion: the account's email in every org's audit log", () =>
      // org-scope: the account's email in every org's audit log.
      db.execute<{ last: string | null; n: number }>(sql`
        WITH batch AS (
          SELECT id FROM ${auditEvents} WHERE ${after === null ? sql`true` : sql`id > ${after}`} ORDER BY id LIMIT ${batchSize}
        ), done AS (${
          // org-scope: the account's email in every org's audit log.
          sql`UPDATE ${auditEvents} a SET
            actor_email = CASE WHEN ${asActor} THEN ${pseudonym} ELSE a.actor_email END,
            target = CASE WHEN lower(a.target) = ${email} THEN ${pseudonym} ELSE a.target END,
            metadata = CASE WHEN ${inMetadata}
              THEN regexp_replace(a.metadata::text, ${literalPattern(quotedEmail)}, ${quotedPseudonym}, 'gi')::jsonb ELSE a.metadata END
          FROM batch WHERE a.id = batch.id AND ((a.created_at <= ${cutoff}::timestamptz${since === null ? sql`` : sql` AND a.created_at > ${since}::timestamptz`}
            AND ((${asActor}) OR lower(a.target) = ${email} OR (${inMetadata})))${
              grace === null
                ? sql``
                : sql`
            OR (a.created_at > ${cutoff}::timestamptz AND a.created_at <= ${grace.until}::timestamptz
              AND (${actorIs} OR (a.action IN ${MEMBER_LOOKUP_ACTIONS} AND lower(a.metadata->>'member') = ${email}))
              AND EXISTS (SELECT 1 FROM ${pendingAuditRewrites} p WHERE p.profile_id = ${grace.profileId}
                AND (p.superseded_at IS NULL OR a.created_at < p.superseded_at)))`
            })
          RETURNING 1`
        })
        SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last, (SELECT count(*)::int FROM done) AS n`),
    );
    const { last, n } = res.rows[0];
    rewritten += n;
    if (last === null) return rewritten;
    after = last;
    await afterBatch?.();
  }
}
