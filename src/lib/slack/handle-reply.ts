import { getAppUrl } from '@/lib/app-url';
import { db } from '@/lib/db';
import {
  slackThreadSessions,
  scheduledQueryRuns,
  scheduledQueries,
  sessions,
  messages as messagesTable,
  runs,
  SINGLE_ORG_ID,
} from '@/lib/db/schema';
import { eq, and, TransactionRollbackError } from 'drizzle-orm';
import { findOrgMemberByEmail } from '@/lib/orgs/invitee';
import { isOrgActive } from '@/lib/orgs/status';
import { isDisabled } from '@/lib/admin';
import { getSlackClient } from './credentials';
import type { SlackClient } from './client';
import { buildThreadContextMessage } from './thread-context';
import { resolveCheckConfig } from '@/lib/scheduler/check-config';
import { countLiveChecks, loadCheckForRun } from '@/lib/scheduler/claim-check';
import { executeRun } from '@/lib/agent/run-manager';
import { resolveRunClient, type SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { resolveRunSurface } from '@/lib/agent/run-surface';
import { checkOrgRunLimits } from '@/lib/agent/org-run-limits';
import { llmSetupRefusal } from '@/lib/agent/provider-config';
import { admitRun, notifyQueueChanged } from '@/lib/agent/run-admission';
import { loadHistoryBefore } from '@/lib/agent/run-steering';
import { QUEUED_REPLY_NOTICE } from './queued-reply';
import { getAuthSettings } from '@/lib/auth/config';
import { isAllowedSignInEmail } from '@/lib/auth/validation';

export interface SlackMessageEvent {
  type: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  user_team?: string;
  text: string;
  channel: string;
  thread_ts: string;
  ts: string;
}

export const ORG_SUSPENDED_REPLY = "This workspace's organization is suspended, so I can't answer here.";

/**
 * The sender's existing profile when they are one of the thread's org's
 * people, else null; never creates one. The deployment's org admits who its
 * sign-in policy does (single-tenant, findOrgMemberByEmail admits any account,
 * so the policy is checked here); any other org its members, whatever their
 * email's domain. An alert channel can hold Slack Connect and guest users, so
 * a reply must not give anyone an account.
 */
async function threadOrgMember(email: string, orgId: string): Promise<{ id: string } | null> {
  if (orgId === SINGLE_ORG_ID) {
    const { allowedEmailDomains, allowedEmails } = await getAuthSettings(SINGLE_ORG_ID);
    if (!isAllowedSignInEmail(email, allowedEmailDomains, allowedEmails)) return null;
  }
  return findOrgMemberByEmail(email, orgId);
}

/**
 * Whether the thread's org is suspended, telling the sender so in the thread
 * through the org's own Slack app. Only asked once the sender is known to be
 * one of its people.
 */
async function refusedAsSuspended(
  slack: SlackClient,
  orgId: string,
  channel: string,
  thread_ts: string,
): Promise<boolean> {
  if (await isOrgActive(orgId)) return false;
  console.warn('[slack] Reply in a thread of a suspended org; refused');
  await slack.postMessage({ channel, text: ORG_SUSPENDED_REPLY, thread_ts });
  return true;
}

/**
 * Whether an org limit refuses the run (src/lib/agent/org-run-limits.ts),
 * telling the sender why in the thread. Asked where the suspension is, so a
 * refused reply writes no session or message. The session's slot is decided
 * later, right before the run is inserted (run-admission.ts).
 */
async function refusedByOrgLimits(
  slack: SlackClient,
  orgId: string,
  channel: string,
  thread_ts: string,
): Promise<boolean> {
  const refusal = await checkOrgRunLimits(orgId);
  if (!refusal) return false;
  console.warn(`[slack] Reply refused by the org's ${refusal.refused} limit`);
  await slack.postMessage({ channel, text: refusal.message, thread_ts });
  return true;
}

/**
 * Whether the org has no LLM set up (src/lib/orgs/platform.ts), telling the
 * sender where an admin sets one up. Asked with the limits, so a refused reply
 * writes no session, message or run.
 */
async function refusedForNoLlm(
  slack: SlackClient,
  orgId: string,
  channel: string,
  thread_ts: string,
): Promise<boolean> {
  const refusal = await llmSetupRefusal(orgId);
  if (!refusal) return false;
  console.warn(`[slack] Reply refused: org ${orgId} has no LLM set up`);
  await slack.postMessage({ channel, text: refusal, thread_ts });
  return true;
}

/**
 * Answers a reply in a schedule's Slack thread, for `orgId`: the org whose
 * Slack app received it (src/lib/slack/webhook.ts). A thread is one message,
 * (channel, ts), posted by one org's bot; but a Slack Connect channel is
 * shared, so the same reply reaches every org's app in it, and a message ts
 * alone (as scheduled_query_runs stores it) can repeat across channels. So
 * every thread lookup is limited to that org's schedules, and the reply acts
 * in that org only.
 */
export async function handleReply(event: SlackMessageEvent, orgId: string, teamId: string): Promise<void> {
  return answerReply(event, orgId, teamId, false);
}

async function answerReply(event: SlackMessageEvent, orgId: string, teamId: string, retried: boolean): Promise<void> {
  // Filter out bot messages
  if (event.bot_id || event.subtype === 'bot_message') return;
  if (!event.user || !event.thread_ts) return;

  const { channel, thread_ts, text } = event;

  // The org's own Slack app answers; with none (turned off since), nothing does.
  const slack = await getSlackClient(orgId);
  if (!slack) {
    console.warn('[slack] Reply for an org without Slack; ignored');
    return;
  }

  // Look up existing session mapping, among the org's schedules' threads.
  const [existingMapping] = await db
    .select({ sessionId: slackThreadSessions.sessionId })
    .from(slackThreadSessions)
    .innerJoin(scheduledQueries, eq(slackThreadSessions.scheduledQueryId, scheduledQueries.id))
    .where(
      and(
        eq(slackThreadSessions.slackChannel, channel),
        eq(slackThreadSessions.slackThreadTs, thread_ts),
        eq(scheduledQueries.orgId, orgId),
      ),
    );

  let sessionId: string;
  let snowflakeConn: SnowflakeClient | null = null;
  let senderEmail: string | undefined;

  // Get sender email once (used for both profile lookup and attribution)
  try {
    const workspaceId = await slack.getTeamId();
    const sender = await slack.getSlackUserEmail(event.user);
    // A signing secret identifies an app, not its workspace installation. Bind
    // both event and sender to the org's bot before trusting a member email.
    if (teamId !== workspaceId || (event.user_team !== undefined && event.user_team !== workspaceId) ||
        sender.teamId !== workspaceId || sender.isStranger === true) {
      console.warn('[slack] Reply from outside the receiving Slack workspace; ignored');
      return;
    }
    senderEmail = sender.email;
  } catch (err) {
    console.error('[slack] Could not resolve Slack user email:', err);
  }

  // Only the thread's org's people act in its threads (threadOrgMember). An
  // external user's email is often hidden from the bot.
  if (!senderEmail) {
    console.error('[slack] Cannot answer a reply without the sender email');
    return;
  }
  // A disabled account can't use the app, Slack included.
  if (await isDisabled(senderEmail)) {
    console.warn('[slack] Reply from a disabled account; ignored');
    return;
  }
  // The run acts as the person who sent this reply, not as the thread's first
  // replier who owns the session: a run reads and writes its user's private
  // memories and acts as them in connectors, so running as the owner handed
  // those to anyone in the channel. The sender's memory tool results are
  // stored on the owner's session and visible to whoever canView it, as in a
  // shared web session.
  const member = await threadOrgMember(senderEmail, orgId);
  if (!member) {
    console.warn('[slack] Reply from someone outside the thread\'s org; ignored');
    return;
  }
  const userId = member.id;

  if (!existingMapping) {
    // First reply in thread — create a new session

    // Find the scheduled query run by slack_thread_ts, among the org's schedules'
    const [sqRun] = await db
      .select({
        id: scheduledQueryRuns.id,
        scheduledQueryId: scheduledQueryRuns.scheduledQueryId,
        checkId: scheduledQueryRuns.checkId,
        resultSnapshot: scheduledQueryRuns.resultSnapshot,
        resultColumns: scheduledQueryRuns.resultColumns,
        resultRowCount: scheduledQueryRuns.resultRowCount,
        reportSql: scheduledQueryRuns.reportSql,
        thresholdActualValue: scheduledQueryRuns.thresholdActualValue,
        checkSql: scheduledQueryRuns.checkSql,
        checkResultSnapshot: scheduledQueryRuns.checkResultSnapshot,
        checkResultColumns: scheduledQueryRuns.checkResultColumns,
        checkResultRowCount: scheduledQueryRuns.checkResultRowCount,
        thresholdMetric: scheduledQueryRuns.thresholdMetric,
        thresholdColumn: scheduledQueryRuns.thresholdColumn,
        thresholdOperator: scheduledQueryRuns.thresholdOperator,
        thresholdValue: scheduledQueryRuns.thresholdValue,
      })
      .from(scheduledQueryRuns)
      .innerJoin(scheduledQueries, eq(scheduledQueryRuns.scheduledQueryId, scheduledQueries.id))
      .where(and(eq(scheduledQueryRuns.slackThreadTs, thread_ts), eq(scheduledQueries.orgId, orgId)));

    if (!sqRun) {
      console.error('[slack] No scheduled query run found for thread_ts:', thread_ts);
      return;
    }

    const [job] = await db
      .select()
      .from(scheduledQueries)
      .where(and(eq(scheduledQueries.id, sqRun.scheduledQueryId), eq(scheduledQueries.orgId, orgId)));

    if (!job) {
      console.error('[slack] No scheduled query found:', sqRun.scheduledQueryId);
      return;
    }
    const checkCount = (await countLiveChecks([job])).get(job.id) ?? 0;
    const sq = resolveCheckConfig(job, await loadCheckForRun(job, sqRun.checkId), checkCount);

    if (await refusedAsSuspended(slack, orgId, channel, thread_ts)) return;
    if (await refusedByOrgLimits(slack, orgId, channel, thread_ts)) return;
    if (await refusedForNoLlm(slack, orgId, channel, thread_ts)) return;
    snowflakeConn = await resolveRunClient({ purpose: 'agent-run', orgId, requesterId: userId, ownerId: sq.userId });

    // Seed the session with context so Claude has the full picture from the start
    const contextMessage = buildThreadContextMessage(sq, sqRun);
    const firstReplier = userId;

    // The session, its seed messages and the thread's mapping go in together:
    // when another reply mapped the thread first (the unique (channel, ts)),
    // none of them is kept.
    const created = await db
      .transaction(async (tx) => {
        const [newSession] = await tx
          .insert(sessions)
          .values({
            orgId,
            userId: firstReplier,
            title: `Slack: ${sq.name}`,
            viewAccess: 'private',
          })
          .returning({ id: sessions.id });

        await tx.insert(messagesTable).values({
          sessionId: newSession.id,
          role: 'user',
          content: contextMessage,
          createdByUserId: firstReplier,
        });

        await tx.insert(messagesTable).values({
          sessionId: newSession.id,
          role: 'assistant',
          content: `I have the full context for the scheduled query "${sq.name}" including the SQL and result data. I'm ready to answer questions about this data.`,
        });

        const [mapped] = await tx
          .insert(slackThreadSessions)
          .values({
            scheduledQueryId: sq.id,
            slackChannel: channel,
            slackThreadTs: thread_ts,
            sessionId: newSession.id,
          })
          .onConflictDoNothing()
          .returning({ id: slackThreadSessions.id });
        if (!mapped) tx.rollback();
        return newSession.id;
      })
      .catch((err: unknown) => {
        if (err instanceof TransactionRollbackError) return null;
        throw err;
      });

    if (!created) {
      // A concurrent first reply mapped it: answer this one in that session, once.
      if (!retried) return answerReply(event, orgId, teamId, true);
      console.warn('[slack] Thread already mapped outside this org\'s schedules; ignored');
      return;
    }
    sessionId = created;
  } else {
    sessionId = existingMapping.sessionId;

    const [session] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));

    if (!session) return;
    if (await refusedAsSuspended(slack, orgId, channel, thread_ts)) return;
    if (await refusedByOrgLimits(slack, orgId, channel, thread_ts)) return;
    if (await refusedForNoLlm(slack, orgId, channel, thread_ts)) return;
    snowflakeConn = await resolveRunClient({ purpose: 'agent-run', orgId, requesterId: userId, ownerId: session.userId });
  }

  // One run at a time per session, as in /api/chat: after the warehouse
  // connect, right before the run is inserted. A reply sent while the thread's
  // run is going waits behind it, and startNextQueuedRun starts it later.
  const admitted = await admitRun(sessionId, orgId);

  // Save the Slack user's message, with the thread its run's answer goes to:
  // postQueuedSlackReply posts it where the run ends, whether it ran now or later.
  const [userMessage] = await db
    .insert(messagesTable)
    .values({
      sessionId,
      role: 'user',
      content: text,
      metadata: { slack_reply: { channel, thread_ts } },
      createdByUserId: userId,
    })
    .returning({ id: messagesTable.id });

  // Create a run record
  const [run] = await db
    .insert(runs)
    .values({
      orgId,
      sessionId,
      userId,
      messageId: userMessage.id,
      status: admitted,
      surface: resolveRunSurface('slack'),
    })
    .returning({ id: runs.id });

  if (admitted === 'queued') {
    await notifyQueueChanged(sessionId);
    await slack.postMessage({ channel, text: QUEUED_REPLY_NOTICE, thread_ts });
    return;
  }

  // The turns before this message, as a queued run reads them when it starts:
  // without steers its sender was told never reached the agent.
  const history = await loadHistoryBefore(sessionId, userMessage.id);

  await executeRun({
    runId: run.id,
    sessionId,
    userId,
    message: text,
    history,
    snowflakeConn,
    senderEmail,
    // Slack has no browser host: links go to the deployment's configured URL.
    appUrl: getAppUrl(),
  });
}
