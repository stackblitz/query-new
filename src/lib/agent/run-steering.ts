import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { messages, profiles, runs } from '@/lib/db/schema';
import type { MessageMetadata, SteerStatus } from '@/types';
import { notifyQueueChanged } from './run-admission';
import { checkWarehouseCaps, getOrgRunUsage, hasOrgRunLimits, orgRunHeadroom, resolveOrgRunLimits } from './org-run-limits';

/**
 * Steering: a message sent *into* a run that is already executing, rather than
 * queued behind it. The agent sees it as a user turn at its next turn boundary
 * (zidane's `agent.steer`).
 *
 * The run executes in whichever process started it, so delivery goes through
 * the DB the way cancellation does. A steer is an ordinary `messages` row (role
 * 'user', so it shows in the conversation and in later runs' history) carrying
 * `metadata.steer = { runId, status }`:
 *
 *   pending   — saved, not yet picked up by the run
 *   delivered — claimed by the run and handed to agent.steer()
 *   injected  — the agent actually received it (steer:inject fired)
 *   requeued  — the run ended before taking it; it became a normal queued run
 *   discarded — the run was cancelled before taking it, or its requeue was
 *               refused by an org limit or its sender's account was deleted
 *               (`steer.reason` says which)
 *
 * Every transition out of `pending` is a conditional UPDATE, so the run, the
 * steer endpoint and end-of-run settling can race without double-handling one.
 */

const steerField = (key: 'runId' | 'status' | 'kind') => sql`${messages.metadata}->'steer'->>${key}`;

/**
 * A steer posted for a user's plan edit (src/lib/plans/steer.ts), not typed by
 * anyone. Injected like any other while the run goes on; one the run never
 * took is withdrawn at its end, not requeued: the next run reads the plan from
 * its prompt anyway, and a run per edit would only answer the edit.
 */
export const PLAN_REVISION_STEER = 'plan_revision';
const isPlanRevision = sql`${steerField('kind')} = ${PLAN_REVISION_STEER}`;
/** WHERE condition on `messages`: any steer but a plan edit. */
export const isNotPlanRevision = sql`coalesce(${steerField('kind')}, '') <> ${PLAN_REVISION_STEER}`;

function withStatus(status: SteerStatus) {
  return sql`jsonb_set(${messages.metadata}, '{steer,status}', ${JSON.stringify(status)}::jsonb)`;
}

/** Why a steer is not requeued: its sender's account was deleted, so its run would be refused (drizzle/0096). */
export const DELETED_SENDER_STEER = 'Not sent: the account that sent this was deleted.';

function discardedBecause(reason: string) {
  const patch = JSON.stringify({ status: 'discarded' satisfies SteerStatus, reason });
  return sql`jsonb_set(${messages.metadata}, '{steer}', (${messages.metadata}->'steer') || ${patch}::jsonb)`;
}

// Scoped by session so the 2s poll uses idx_messages_session_id instead of
// scanning every message for the jsonb match.
function pendingFor(runId: string, sessionId: string) {
  return and(
    eq(messages.sessionId, sessionId),
    eq(messages.role, 'user'),
    sql`${steerField('runId')} = ${runId}`,
    sql`${steerField('status')} = 'pending'`,
  );
}

/** What the agent reads: says who sent it and that it arrived mid-run. */
export function formatSteerText(content: string, senderName?: string): string {
  const who = senderName ? `${senderName} (the user)` : 'The user';
  return (
    `[${who} sent this while you were working. Take it into account from here on — ` +
    `keep any work that is still valid rather than starting over.]\n${content}`
  );
}

/**
 * The history a queued run starts with: the session's messages before its own,
 * by id. Steers marked not delivered (their run was cancelled, or their
 * requeue was refused by an org limit or because the sender's account was
 * deleted) are left out: they keep their
 * createdAt, so they sort before the run's message, but the sender was told
 * they never reached the agent.
 */
export function historyBefore(
  rows: Array<{ id: string; role: string; content: string; metadata: MessageMetadata | null }>,
  messageId: string,
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const idx = rows.findIndex((m) => m.id === messageId);
  if (idx <= 0) return [];
  return rows
    .slice(0, idx)
    .filter((m) => m.metadata?.steer?.status !== 'discarded')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
}

/**
 * historyBefore, read from the session's stored messages: the earlier turns a
 * run started from /api/chat or the builder gets, never the
 * request's, so a sender cannot make the reply rest on turns nobody else sees.
 * Of the metadata, only the steer is read: a message's can carry its images.
 */
export async function loadHistoryBefore(
  sessionId: string,
  messageId: string,
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  const rows = await db
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      metadata: sql<MessageMetadata | null>`jsonb_build_object('steer', ${messages.metadata}->'steer')`,
    })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.createdAt));
  return historyBefore(rows, messageId);
}

export interface ClaimedSteer {
  id: string;
  content: string;
  createdByUserId: string | null;
  /** The admin who sent it while impersonating createdByUserId (messages.acting_user_id), else null. */
  actingUserId: string | null;
}

/**
 * Pairs steers handed to agent.steer() with the `steer:inject` hook that
 * confirms the agent received them. zidane injects in FIFO order and the hook
 * only carries the text, so match on the oldest outstanding entry with that
 * text. Anything still outstanding when the run ends was never seen.
 */
export function createSteerTracker() {
  const outstanding: Array<{ id: string; text: string }> = [];
  return {
    add(id: string, text: string) {
      outstanding.push({ id, text });
    },
    /** Returns the steer's message id, or null for zidane's own nudges. */
    markInjected(text: string): string | null {
      const idx = outstanding.findIndex((s) => s.text === text);
      if (idx === -1) return null;
      return outstanding.splice(idx, 1)[0].id;
    },
    drainOutstanding(): string[] {
      return outstanding.splice(0).map((s) => s.id);
    },
  };
}

/** Claim this run's pending steers (pending → delivered), oldest first. */
export async function claimPendingSteers(runId: string, sessionId: string): Promise<ClaimedSteer[]> {
  // org-scope: pendingFor names the run's session.
  const rows = await db
    .update(messages)
    .set({ metadata: withStatus('delivered') })
    .where(pendingFor(runId, sessionId))
    .returning({
      id: messages.id,
      content: messages.content,
      createdByUserId: messages.createdByUserId,
      actingUserId: messages.actingUserId,
      createdAt: messages.createdAt,
    });
  return rows
    .sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0))
    .map(({ id, content, createdByUserId, actingUserId }) => ({ id, content, createdByUserId, actingUserId }));
}

export async function setSteerStatus(ids: string[], sessionId: string, status: SteerStatus): Promise<void> {
  if (ids.length === 0) return;
  // A release back to 'pending' is only from 'delivered': the stale-run sweep may
  // have discarded the run's steers meanwhile, and its failed run won't hand off
  // a steer requeued from them (zidane/run.ts sweptBeforeHandOff).
  const releasable = status === 'pending' ? sql`${steerField('status')} = 'delivered'` : undefined;
  await db.update(messages).set({ metadata: withStatus(status) }).where(and(inArray(messages.id, ids), eq(messages.sessionId, sessionId), releasable));
}

/**
 * End of run: whatever the agent never received either becomes a normal queued
 * run (the run finished or failed — the message still deserves an answer) or is
 * discarded (the run was cancelled — Stop means stop). Call before
 * startNextQueuedRun so a requeued steer is picked up.
 *
 * One transaction: a message marked 'requeued' always has its queued run, or
 * the steer endpoint would tell the sender "queued" for a run that never comes.
 *
 * A requeued steer is a new run, so it is admitted like one (run-admission.ts):
 * the oldest steers that fit under the org's limits are requeued, and the rest
 * are marked not delivered with the limit's message; over a warehouse cap,
 * none of them is requeued. The limits are read
 * before the transaction, so it holds no second pooled connection; the counts
 * are read again on its own connection only if more steers arrived meanwhile.
 * The session slot needs no check of its own:
 * the run that held it has ended, and the queued run waits for
 * startNextQueuedRun (called next) to take it, as any queued run does.
 */
export async function settlePendingSteers(
  runId: string,
  sessionId: string,
  outcome: 'requeue' | 'discard',
  orgId: string,
): Promise<void> {
  // Withdrawn the way withdrawPendingSteer takes back one (the message is
  // deleted), whatever the outcome; the edit itself is saved on the plan.
  // org-scope: pendingFor names the run's session.
  await db.delete(messages).where(and(pendingFor(runId, sessionId), isPlanRevision));

  if (outcome === 'discard') {
    // org-scope: pendingFor names the run's session.
    await db
      .update(messages)
      .set({ metadata: withStatus('discarded') })
      .where(pendingFor(runId, sessionId));
    return;
  }

  const pending = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(pendingFor(runId, sessionId), isNotPlanRevision));
  if (pending.length === 0) return;
  const limits = await resolveOrgRunLimits(orgId);
  const month = { month: limits.monthlyLlmTokens !== null };
  const usage = hasOrgRunLimits(limits) ? await getOrgRunUsage(orgId, db, month) : null;
  const warehouseRefusal = await checkWarehouseCaps(orgId);

  const requeued = await db.transaction(async (tx) => {
    // org-scope: pendingFor names the run's session.
    const claimed = await tx
      .update(messages)
      .set({ metadata: withStatus('requeued') })
      // A plan edit posted after the withdrawal above takes itself back (steer.ts).
      .where(and(pendingFor(runId, sessionId), isNotPlanRevision))
      .returning({
        id: messages.id,
        createdByUserId: messages.createdByUserId,
        actingUserId: messages.actingUserId,
        createdAt: messages.createdAt,
      });
    if (claimed.length === 0) return 0;
    claimed.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));

    const [run] = await tx
      .select({
        userId: runs.userId,
        surface: runs.surface,
        dashboardId: runs.dashboardId,
        workflowId: runs.workflowId,
        paperId: runs.paperId,
        deckId: runs.deckId,
        slideId: runs.slideId,
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
    if (!run) throw new Error(`Run ${runId} not found while requeueing its steers`);

    // A steer of someone whose account was deleted since is not requeued: drizzle/0096 refuses
    // its run, which would roll back every steer here. Locked as that trigger locks it, so a
    // deletion racing this waits for it, or is waited for and seen.
    const senderOf = (m: (typeof claimed)[number]) => m.createdByUserId ?? run.userId;
    const live = new Set(
      (
        await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(and(inArray(profiles.id, [...new Set(claimed.map(senderOf))]), isNull(profiles.deletedAt)))
          .for('key share')
      ).map((p) => p.id),
    );
    const fromDeleted = claimed.filter((m) => !live.has(senderOf(m)));
    if (fromDeleted.length > 0) {
      await tx
        .update(messages)
        .set({ metadata: discardedBecause(DELETED_SENDER_STEER) })
        .where(and(inArray(messages.id, fromDeleted.map((m) => m.id)), eq(messages.sessionId, sessionId)));
    }
    const sendable = claimed.filter((m) => live.has(senderOf(m)));
    if (sendable.length === 0) return 0;

    const headroom = usage
      ? orgRunHeadroom(
          limits,
          claimed.length > pending.length ? await getOrgRunUsage(orgId, tx, month) : usage,
          sendable.length,
        )
      : { admit: sendable.length, refusal: null };
    // Run limits first, as checkOrgRunLimits orders them; the warehouse caps don't depend on how many start.
    const { admit, refusal } = warehouseRefusal && headroom.admit > 0 ? { admit: 0, refusal: warehouseRefusal } : headroom;
    const refused = sendable.slice(admit);
    if (refusal && refused.length > 0) {
      await tx
        .update(messages)
        .set({ metadata: discardedBecause(refusal.message) })
        .where(and(inArray(messages.id, refused.map((m) => m.id)), eq(messages.sessionId, sessionId)));
    }
    const admitted = sendable.slice(0, admit);
    if (admitted.length === 0) return 0;

    for (const [i, msg] of admitted.entries()) {
      // Now a follow-up to the reply this run just saved, so it sorts after it —
      // in the UI, and in the history startNextQueuedRun slices up to it. The
      // DB clock, not this process's: the reply's created_at came from it.
      await tx
        .update(messages)
        .set({ createdAt: sql`clock_timestamp() + ${i} * interval '1 millisecond'` })
        .where(and(eq(messages.id, msg.id), eq(messages.sessionId, sessionId)));
      await tx.insert(runs).values({
        orgId,
        sessionId,
        userId: senderOf(msg),
        // Who really sent it, as /api/chat records who really sent a message.
        actingUserId: msg.actingUserId ?? null,
        messageId: msg.id,
        status: 'queued',
        surface: run.surface,
        dashboardId: run.dashboardId,
        workflowId: run.workflowId,
        paperId: run.paperId,
        deckId: run.deckId,
        slideId: run.slideId,
        // Queued in the order it was sent, ahead of anything sent after it.
        ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
      });
    }
    return admitted.length;
  });
  if (requeued > 0) await notifyQueueChanged(sessionId);
}

/**
 * For runs whose process died (failed by run-cleanup.ts): nothing will read
 * their steers or settle them, and requeueing would only create a queued run
 * with nothing to start it. Mark them so the UI says "Not delivered" instead
 * of showing a message the sender thinks was read.
 */
export async function discardUnsettledSteers(
  failedRuns: Array<{ id: string; sessionId: string }>,
): Promise<void> {
  if (failedRuns.length === 0) return;
  await db
    .update(messages)
    .set({ metadata: withStatus('discarded') })
    .where(
      and(
        inArray(messages.sessionId, [...new Set(failedRuns.map((r) => r.sessionId))]),
        eq(messages.role, 'user'),
        inArray(steerField('runId'), failedRuns.map((r) => r.id)),
        inArray(steerField('status'), ['pending', 'delivered']),
      ),
    );
}

/**
 * The steer endpoint's way out when the run ended between its check and its
 * insert: take back a still-pending steer so the client can send it normally.
 * Returns false when the run already settled it (requeued, so it will run).
 */
export async function withdrawPendingSteer(
  messageId: string,
  runId: string,
  sessionId: string,
): Promise<boolean> {
  // org-scope: pendingFor names the run's session.
  const removed = await db
    .delete(messages)
    .where(and(eq(messages.id, messageId), pendingFor(runId, sessionId)))
    .returning({ id: messages.id });
  return removed.length > 0;
}
