import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { messages, runs } from '@/lib/db/schema';
import { PLAN_REVISION_STEER, withdrawPendingSteer } from '@/lib/agent/run-steering';
import type { MessageMetadata } from '@/types';
import { describeChanges } from './ops';
import { renderPlan, type SessionPlan } from './types';

const STEERABLE = ['pending', 'running'];
const REVISION_PREFIX = 'The user revised the plan';

export function planRevisionText(before: SessionPlan, after: SessionPlan): string {
  const changes = describeChanges(before, after);
  return [
    `${REVISION_PREFIX}${changes.length ? `: ${changes.join('; ')}` : ''}.`,
    'Work from this version:',
    renderPlan(after),
  ].join('\n');
}

/** The plan version a plan-edit steer (planRevisionText) shows the agent; null for any other steer. */
export function planVersionInSteer(content: string): number | null {
  if (!content.startsWith(REVISION_PREFIX)) return null;
  const match = /\nProgress: \d+\/\d+ \(v(\d+);/.exec(content);
  return match ? Number(match[1]) : null;
}

/**
 * Tell the session's running agent that a user edited the plan, through the
 * ordinary steering path (src/lib/agent/run-steering.ts), so it reads the edit
 * at its next turn boundary. Same rules as POST /api/runs/[runId]/steer: only
 * the run's starter may steer it, with the same real sender (actingUserId, the
 * admin impersonating userId, else null), and certification runs
 * can't be steered.
 * Anyone else's edit, or one with no run going, reaches the agent through the
 * plan section of the next run's prompt instead.
 *
 * Returns the steer message's id, or null when nothing was sent.
 */
export async function steerPlanRevision(
  sessionId: string,
  orgId: string,
  userId: string,
  actingUserId: string | null,
  text: string,
): Promise<string | null> {
  const [run] = await db
    .select({ id: runs.id, userId: runs.userId, actingUserId: runs.actingUserId, messageId: runs.messageId })
    .from(runs)
    .where(and(eq(runs.sessionId, sessionId), eq(runs.orgId, orgId), inArray(runs.status, STEERABLE)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  if (!run || run.userId !== userId || (run.actingUserId ?? null) !== actingUserId) return null;

  const [trigger] = run.messageId
    ? await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, run.messageId))
    : [];
  const triggerMeta = trigger?.metadata as MessageMetadata | null | undefined;
  if (triggerMeta?.certification_review || triggerMeta?.certification_loop) return null;

  const [saved] = await db
    .insert(messages)
    .values({
      sessionId,
      role: 'user',
      content: text,
      // Marked so a run that ends before taking it withdraws it instead of
      // requeueing it (settlePendingSteers).
      metadata: { steer: { runId: run.id, status: 'pending', kind: PLAN_REVISION_STEER } },
      createdByUserId: userId,
      actingUserId,
    })
    .returning({ id: messages.id });

  // As the steer route does: the run may have ended between the check and the
  // insert. Take a still-pending steer back (the next run reads the plan
  // anyway); if end-of-run settling got it first, it runs as a queued message.
  const [stillActive] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, run.id), eq(runs.orgId, orgId), inArray(runs.status, STEERABLE)));
  if (!stillActive && (await withdrawPendingSteer(saved.id, run.id, sessionId))) return null;
  return saved.id;
}
