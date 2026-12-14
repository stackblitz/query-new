import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { messages, runEvents, runs } from '@/lib/db/schema';
import { SlackApiError } from './client';
import { getSlackClient } from './credentials';
import { orgActiveCondition } from '@/lib/orgs/status';

export const QUEUED_REPLY_NOTICE =
  "There's already an analysis running in this thread, so I've queued this one. I'll reply here when it's done.";
export const NO_ANSWER_REPLY = 'That analysis finished without an answer. Try asking again.';
export const FAILED_REPLY = "Sorry, that analysis couldn't finish. Try asking again, or open the conversation in the app.";

/** Posts of one reply's answer, counting the one that failed: a few, not one per terminal call forever. */
export const MAX_POST_ATTEMPTS = 3;

/** How far back recoverUnpostedSlackReplies looks: an answer a day late still helps; older threads have moved on. */
export const RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

const target = sql`${messages.metadata}->'slack_reply'`;

/**
 * What a failed run's thread is told. Run errors are written for logs (provider
 * responses, internal state), so only the ones written for the person who
 * asked, the ones that say what to fix in Settings, reach Slack as they are.
 */
export function slackFailureText(error: string): string {
  return /\bin Settings\b/.test(error) ? `That analysis couldn't run: ${error}` : FAILED_REPLY;
}

/**
 * Posts a Slack reply's answer to its thread, for a run started by a reply
 * (handle-reply.ts), whether it ran at once or was queued behind the session's
 * run and started later by startNextQueuedRun. The reply's message carries the
 * thread (`slack_reply`); this is called where its run ends (zidane/run.ts,
 * and run-cleanup.ts for runs whose process died).
 *
 * One post per reply: a call claims it (`state: 'posting'`, counting the
 * attempt) before posting and marks it `posted` after; a post Slack refused
 * releases the claim so a later call (recoverUnpostedSlackReplies) can retry,
 * up to MAX_POST_ATTEMPTS. A post that failed without Slack's answer keeps the
 * claim: Slack may have posted it. A call that finds it claimed or posted does
 * nothing.
 *
 * Never throws: a Slack outage must not affect run status.
 */
export async function postQueuedSlackReply(
  runId: string,
  orgId: string,
  outcome: { replyId: string | null } | { error: string },
): Promise<void> {
  try {
    const [run] = await db
      .select({ messageId: runs.messageId, sessionId: runs.sessionId, status: runs.status })
      .from(runs)
      // A suspended or deleted org's Slack hears nothing more from it.
      .where(and(eq(runs.id, runId), eq(runs.orgId, orgId), orgActiveCondition(runs.orgId)));
    // Stopped from the web: Stop means stop, as for steers.
    if (!run?.messageId || run.status === 'cancelled') return;
    // A failure after the completed write leaves the run completed; its answer is what counts.
    if ('error' in outcome && run.status === 'completed') return;

    const [claimed] = await db
      .update(messages)
      .set({
        metadata: sql`jsonb_set(${messages.metadata}, '{slack_reply}', (${target}) || jsonb_build_object(
          'state', 'posting',
          'attempts', coalesce((${target}->>'attempts')::int, 0) + 1
        ))`,
      })
      .where(
        and(
          eq(messages.id, run.messageId),
          eq(messages.sessionId, run.sessionId),
          sql`${target} ? 'channel'`,
          sql`${target}->>'state' IS NULL`,
          sql`coalesce((${target}->>'attempts')::int, 0) < ${MAX_POST_ATTEMPTS}`,
        ),
      )
      .returning({ channel: sql<string>`${target}->>'channel'`, threadTs: sql<string>`${target}->>'thread_ts'` });
    if (!claimed) return;

    // Pre-delivery: resolve text and client. Any failure here releases the
    // claim so a later call can retry. getSlackClient(null) is treated as a
    // recoverable condition (org has no Slack yet), not a permanent skip.
    let text: string;
    let slack: Awaited<ReturnType<typeof getSlackClient>>;
    try {
      if ('error' in outcome) {
        console.warn(`[slack] Reply run ${runId} failed: ${outcome.error}`);
        text = slackFailureText(outcome.error);
      } else {
        const [reply] = outcome.replyId
          ? await db.select({ content: messages.content }).from(messages).where(eq(messages.id, outcome.replyId))
          : [];
        text = reply?.content || NO_ANSWER_REPLY;
      }
      slack = await getSlackClient(orgId);
    } catch (err) {
      await setState(run.messageId, run.sessionId, null);
      throw err;
    }

    if (!slack) {
      console.warn('[slack] Reply run finished for an org without Slack; not posted');
      await setState(run.messageId, run.sessionId, null);
      return;
    }

    // Released only when Slack refused it, so a later call retries. A dropped
    // connection or an unreadable response may follow a post Slack accepted:
    // retrying that could answer the thread twice, so its claim stays.
    try {
      await slack.postMessage({ channel: claimed.channel, text, thread_ts: claimed.threadTs });
    } catch (err) {
      if (err instanceof SlackApiError) await setState(run.messageId, run.sessionId, null);
      throw err;
    }

    // Finalize: intentionally outside the recovery boundary. If marking posted
    // fails after a successful delivery, do NOT release — that would let a
    // future call post again (duplicate delivery).
    await setState(run.messageId, run.sessionId, 'posted');
  } catch (err) {
    console.error(`[slack] Failed to post the reply for run ${runId} (non-fatal):`, err);
  }
}

/**
 * Retries the Slack replies of runs that ended (completed or failed, not
 * cancelled) in the last RECOVERY_WINDOW_MS with their answer unposted: a
 * released claim under MAX_POST_ATTEMPTS, or a run whose process died before
 * its terminal call. Called by the stale run reaper (run-cleanup.ts).
 *
 * A claim left `posting` is not retried. Its process died, its release
 * failed, or its post failed without Slack's answer, somewhere between
 * claiming and marking `posted`, and nothing records whether postMessage had
 * succeeded by then, so a retry could answer the thread twice. That reply
 * stays unanswered: at most once, not twice.
 *
 * `only`, for tests sharing the database: just these orgs' replies.
 *
 * Never throws. A reply whose recovery fails is logged and the rest are still
 * tried: one bad reply must not hold up every other org's.
 */
export async function recoverUnpostedSlackReplies(now: Date = new Date(), only?: string[]): Promise<void> {
  try {
    // org-scope: the sweep finds unposted replies in every org; each is posted in its own run's org.
    const due = await runCrossOrg('Slack reply recovery: unposted replies of every org', () => db
      .select({ id: runs.id, orgId: runs.orgId, status: runs.status, error: runs.error })
      .from(runs)
      .innerJoin(messages, eq(messages.id, runs.messageId))
      .where(
        and(
          inArray(runs.status, ['completed', 'failed']),
          gt(runs.completedAt, new Date(now.getTime() - RECOVERY_WINDOW_MS)),
          sql`${target} ? 'channel'`,
          sql`${target}->>'state' IS NULL`,
          sql`coalesce((${target}->>'attempts')::int, 0) < ${MAX_POST_ATTEMPTS}`,
          only === undefined ? undefined : inArray(runs.orgId, only),
        ),
      ));
    // One at a time, as in run-cleanup.ts: each post holds a connection.
    for (const run of due) {
      try {
        await runWithOrg(run.orgId, async () => {
          if (run.status === 'failed') return postQueuedSlackReply(run.id, run.orgId, { error: run.error ?? '' });
          // The reply the run saved, from its `done` event (zidane/run.ts): runs don't record it.
          const [done] = await db
            .select({ replyId: sql<string | null>`${runEvents.data}->>'replyId'` })
            .from(runEvents)
            .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, 'done')))
            .orderBy(desc(runEvents.seq))
            .limit(1);
          return postQueuedSlackReply(run.id, run.orgId, { replyId: done?.replyId ?? null });
        });
      } catch (err) {
        console.error(`[slack] Slack reply recovery failed for run ${run.id} (non-fatal):`, err);
      }
    }
  } catch (err) {
    console.error('[slack] Slack reply recovery failed (non-fatal):', err);
  }
}

async function setState(messageId: string, sessionId: string, state: 'posted' | null): Promise<void> {
  await db
    .update(messages)
    .set({
      metadata: state
        ? sql`jsonb_set(${messages.metadata}, '{slack_reply,state}', ${JSON.stringify(state)}::jsonb)`
        : sql`jsonb_set(${messages.metadata}, '{slack_reply}', (${target}) - 'state')`,
    })
    .where(and(eq(messages.id, messageId), eq(messages.sessionId, sessionId)));
}
