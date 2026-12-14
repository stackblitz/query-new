import { buildAnthropicClient, getLlmProviderConfig, LlmNotConfiguredError, resolveModelId, thinkingOffFor } from '@/lib/agent/provider-config';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { runs, sessions, messages, profiles } from '@/lib/db/schema';
import { and, desc, eq } from 'drizzle-orm';
import { getSlackClient } from './credentials';
import { recordClaudeCall } from '@/lib/db/usage-recorder';
import { getAppUrl } from '@/lib/app-url';
import { getBranding } from '@/lib/org-config/get-branding';
import { escapeMrkdwn } from './mrkdwn';
import { orgActiveCondition } from '@/lib/orgs/status';
import { redactEmail } from '@/lib/redact-email';

/**
 * Sends the "notify me when done" Slack DM for a finished run.
 *
 * Reads its own state from `runs` rather than taking it as arguments so the four
 * terminal sites (completed/failed in both run-manager.ts and zidane/run.ts) stay
 * one-liners and can't drift out of sync. Claims the run with an atomic
 * notify_on_complete flip so a double call — or two processes — can't double-DM.
 *
 * Never throws: a Slack or Anthropic outage must not affect run status.
 */
export async function notifyRunComplete(runId: string): Promise<void> {
  try {
    // Atomic claim: flip the flag off and only proceed if this call won the race.
    // org-scope: the run's org is read from this row, so it can't filter by it.
    const claimed = await runCrossOrg('a run\'s org is read from its row', () => db
      .update(runs)
      .set({ notifyOnComplete: false })
      // No DM (nor its LLM summary) for a suspended or deleted org's run.
      .where(and(eq(runs.id, runId), eq(runs.notifyOnComplete, true), orgActiveCondition(runs.orgId)))
      .returning({
        id: runs.id,
        sessionId: runs.sessionId,
        orgId: runs.orgId,
        userId: runs.userId,
        status: runs.status,
        error: runs.error,
        startedAt: runs.startedAt,
        completedAt: runs.completedAt,
        dashboardId: runs.dashboardId,
        workflowId: runs.workflowId,
        paperId: runs.paperId,
      }));

    const run = claimed[0];
    if (!run) return; // not opted in, or already notified

    // Stopping the run yourself means you're at the keyboard — no DM. (The status
    // writes at the terminal sites are guarded with ne(status,'cancelled'), so a
    // cancelled run still reaches here with its cancelled status intact.)
    if (run.status === 'cancelled') return;

    // The run's org's own Slack app; an org without one gets no DM.
    const slack = await getSlackClient(run.orgId);
    if (!slack) {
      console.log('[notify-run] Slack not set up for the org, skipping DM');
      return;
    }

    // The logged-in app account is the identity — resolve the Slack user from the
    // same email, exactly as share-events does. No separate account linking.
    const [profile] = await db
      .select({ email: profiles.email })
      .from(profiles)
      .where(eq(profiles.id, run.userId));

    if (!profile?.email) {
      console.warn('[notify-run] no email on profile', run.userId);
      return;
    }

    const slackUserId = await slack.getSlackUserIdByEmail(profile.email);
    if (!slackUserId) {
      console.warn('[notify-run] no Slack user for profile', run.userId, redactEmail(profile.email));
      return;
    }

    const [session] = await db
      .select({ title: sessions.title })
      .from(sessions)
      .where(and(eq(sessions.id, run.sessionId), eq(sessions.orgId, run.orgId)));

    const sessionTitle = session?.title || 'Untitled conversation';
    const failed = run.status !== 'completed';
    const durationText = formatDuration(run.startedAt, run.completedAt);
    const appUrl = getAppUrl();
    // Land the reader where the work actually is. Dashboard, workflow and paper runs
    // own their own routes; /chat/[sessionId] does not redirect to either, so
    // linking there would drop you in a bare chat view of the same session.
    const sessionUrl = run.dashboardId
      ? `${appUrl}/dashboard/${run.dashboardId}`
      : run.workflowId
        ? `${appUrl}/workflows/${run.workflowId}/${run.sessionId}`
        : run.paperId
          ? `${appUrl}/paper/${run.paperId}`
          : `${appUrl}/chat/${run.sessionId}`;

    let body: string;
    if (failed) {
      body = `:x: *${sessionTitle}* failed${durationText ? ` after ${durationText}` : ''}.\n\`\`\`${(run.error || 'Unknown error').slice(0, 800)}\`\`\``;
    } else {
      const summary = await summarizeRun(run.sessionId, run.userId, runId, run.orgId);
      body = `:white_check_mark: *${sessionTitle}* finished${durationText ? ` in ${durationText}` : ''}.${summary ? `\n\n${summary}` : ''}`;
    }

    const { productName } = await getBranding(run.orgId);
    await slack.postMessage({
      channel: slackUserId, // a user ID as `channel` opens the bot DM (needs im:write)
      text: failed ? `Your query failed: ${sessionTitle}` : `Your query is done: ${sessionTitle}`,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: body } },
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `<${sessionUrl}|Open in ${escapeMrkdwn(productName)}>` }],
        },
      ],
    });
  } catch (err) {
    console.error('[notify-run] failed (non-fatal):', err);
  }
}

/**
 * Two-sentence summary of the run's final answer, so the DM is useful without
 * a click. Mirrors the summarization approach in send-run-result.ts, but reads
 * the assistant message instead of a SQL result set.
 */
async function summarizeRun(
  sessionId: string,
  userId: string,
  runId: string,
  orgId: string,
): Promise<string | null> {
  try {
    const [assistantMessage] = await db
      .select({ content: messages.content })
      .from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'assistant')))
      .orderBy(desc(messages.createdAt))
      .limit(1);

    const answer = assistantMessage?.content?.trim();
    if (!answer) return null;

    const llm = await getLlmProviderConfig(orgId);
    const client = await buildAnthropicClient(llm, {}, llm.fastModel);
    const model = resolveModelId(llm.fastModel, llm);
    const msg = await client.messages.create({
      model,
      max_tokens: 400,
      ...thinkingOffFor(model),
      messages: [
        {
          role: 'user',
          content: `Condense this analytics answer into 1-2 sentences for a Slack notification. Lead with the concrete finding and keep specific numbers. No preamble, no markdown headings, no bullet points.\n\n${answer.slice(0, 12000)}`,
        },
      ],
    });

    void recordClaudeCall({
      userId,
      runId,
      orgId,
      source: 'notify_on_complete',
      model: msg.model || model,
      usage: msg.usage,
    });

    const textBlock = msg.content.find((b) => b.type === 'text');
    return textBlock && textBlock.type === 'text' ? textBlock.text.trim() : null;
  } catch (err) {
    if (err instanceof LlmNotConfiguredError) console.warn(`[notify-run] no summary for run ${runId}: org ${orgId} has no LLM set up`);
    else console.error('[notify-run] summary failed, sending without it:', err);
    return null;
  }
}

function formatDuration(startedAt: Date | null, completedAt: Date | null): string | null {
  if (!startedAt || !completedAt) return null;
  const seconds = Math.round((completedAt.getTime() - startedAt.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
}
