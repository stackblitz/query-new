import { buildAnthropicClient, getLlmProviderConfig, LlmNotConfiguredError, resolveModelId, thinkingOffFor } from '@/lib/agent/provider-config';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { notifications, profiles, scheduledQueryRuns, scheduledQueries } from '@/lib/db/schema';
import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { buildRunMessage, isTransientSlackError, SlackApiError, type SlackClient } from './client';
import { channelsNotIn, slackUserChannelIds } from './channel-access';
import { emailNotifications } from '@/lib/notifications/email';
import { getSlackClient, hasSlack } from './credentials';
import { generateCsv, sanitizeFilename } from './csv';
import { buildSummaryPrompt, reportFallbackSummary } from './summary-prompt';
import { isReportSkipped, wouldPost } from '@/lib/scheduler/report-mode';
import { actualValueText, rowCountText, storedTruncation, truncationNotes } from '@/lib/scheduler/truncated-run';
import { SAVED_SQL_MAX_ROWS } from '@/lib/warehouse/saved-sql';
import { runThresholdRule } from './thread-context';
import { recordClaudeCall } from '@/lib/db/usage-recorder';
import { checkOrgRunLimits } from '@/lib/agent/org-run-limits';
import { isOrgActive, orgActiveCondition } from '@/lib/orgs/status';
import { resolveCheckConfig } from '@/lib/scheduler/check-config';
import { countLiveChecks, loadCheckForRun } from '@/lib/scheduler/claim-check';

/** Appended to the fallback summary of a post made while the org's LLM budget is used up. */
export const LLM_BUDGET_NOTE = "_No AI summary: this organization has used its daily LLM token budget._";
export const LLM_MONTHLY_BUDGET_NOTE = "_No AI summary: this organization has used its monthly LLM token budget._";
export const LLM_NOT_CONFIGURED_NOTE = '_No AI summary: no LLM is set up for this organization. An admin can set one up in Settings → Admin → LLM._';

/** Appended to the summary of an alert whose report query was skipped over the org's warehouse limits. */
export const REPORT_SKIPPED_NOTE = "_Report skipped: this organization reached its warehouse query limit, so these are the check's rows._";

/** The owner's notice that a run skipped Slack channels they aren't in, or with no Slack account (channelsOwnerIsIn). */
export const SLACK_CHANNEL_SKIPPED_NOTIFICATION_TYPE = 'scheduled_slack_channel_skipped';

/** The owner's notice that a run skipped every Slack channel because Slack refused the membership check (channelsOwnerIsIn). */
export const SLACK_CHANNEL_UNCHECKED_NOTIFICATION_TYPE = 'scheduled_slack_channel_unchecked';

interface ScheduledQuerySlim {
  id: string;
  orgId: string;
  userId: string;
  name: string;
  sqlQuery: string;
  reportSqlQuery: string | null;
  slackChannels: string[];
  slackMentionUserIds: string[];
  slackNotifyAlways: boolean;
  slackNotifyOnThreshold: boolean;
  slackIncludeData: boolean;
  slackAttachCsv: boolean;
  slackThreadingEnabled: boolean;
  timezone: string;
  analysisInstructions: string | null;
  thresholdMetric: string;
  thresholdColumn: string | null;
  thresholdOperator: string;
  thresholdValue: string;
}

interface RunSlim {
  id: string;
  resultSnapshot: Record<string, unknown>[] | null;
  resultColumns: string[] | null;
  resultRowCount: number | null;
  reportSql: string | null;
  /** The check tripped but the report query was skipped over a warehouse limit (isReportSkipped). */
  reportSkipped?: boolean;
  /** The result (the report's, in report mode) was cut at SAVED_SQL_MAX_ROWS (RESULT_TRUNCATED_NOTE). */
  resultTruncated?: boolean;
  /** In report mode, the check's result was cut there (CHECK_RESULT_TRUNCATED_NOTE). */
  checkResultTruncated?: boolean;
  checkResultSnapshot: Record<string, unknown>[] | null;
  checkResultColumns: string[] | null;
  checkResultRowCount: number | null;
  checkSql: string | null;
  thresholdMetric: string | null;
  thresholdColumn: string | null;
  thresholdOperator: string | null;
  thresholdValue: string | null;
}

interface SendRunParams {
  thresholdTriggered: boolean;
  thresholdActualValue: number | null;
  allRows?: Record<string, unknown>[];
}

export async function sendRunToSlack(
  sq: ScheduledQuerySlim,
  run: RunSlim,
  params: SendRunParams,
): Promise<void> {
  try {
    console.log('[slack] sendRunToSlack called', {
      channels: sq.slackChannels,
      notifyAlways: sq.slackNotifyAlways,
      notifyOnThreshold: sq.slackNotifyOnThreshold,
      thresholdTriggered: params.thresholdTriggered,
    });
    // A report item's run without its report rows (the report query didn't run
    // for it, or the item changed since) has only check rows: never post them as
    // a plain alert. Checked here so every caller, direct or recovery, gets it.
    // A report skipped over a warehouse limit still posts, its check rows noted as such.
    if (sq.reportSqlQuery && !run.reportSql && !run.reportSkipped) {
      console.log('[slack] report item run without report rows, skipping');
      return;
    }
    // The org may have been suspended or deleted while the warehouse query ran:
    // no claim, no summary, no post, from either sender.
    if (!(await isOrgActive(sq.orgId))) {
      console.log(`[slack] org ${sq.orgId} is not active, skipping run ${run.id}`);
      return;
    }
    // The schedule's org's own Slack app; an org without one never posts.
    const slack = await getSlackClient(sq.orgId);
    if (!slack || !wouldPost(sq, params.thresholdTriggered, true)) {
      if (!slack) console.log('[slack] Slack not set up for the org, skipping');
      else if (sq.slackChannels.length === 0) console.log('[slack] no channels configured, skipping');
      else console.log('[slack] notify conditions not met, skipping');
      return;
    }

    // Atomic claim: only one sender (direct or recovery) wins per run
    const claimed = await db.execute(
      sql`UPDATE app.scheduled_query_runs SET slack_thread_ts = 'sending' WHERE id = ${run.id} AND scheduled_query_id = ${sq.id} AND (slack_thread_ts IS NULL OR slack_thread_ts = 'pending') RETURNING id`,
    );
    if ((claimed.rowCount ?? 0) === 0) {
      console.log(`[slack] run ${run.id} already claimed by another sender, skipping`);
      return;
    }

    // Only to channels the owner is still in. Before the summary, so a
    // run with none left makes no LLM call; marked 'skipped' so recovery leaves it.
    const channels = await channelsOwnerIsIn(slack, sq, run.id);
    if (channels.length === 0) {
      await db.execute(
        sql`UPDATE app.scheduled_query_runs SET slack_thread_ts = 'skipped' WHERE id = ${run.id} AND scheduled_query_id = ${sq.id} AND slack_thread_ts = 'sending'`,
      );
      return;
    }

    const snapshot = run.resultSnapshot ?? [];
    const columns = run.resultColumns ?? [];
    const rowCount = run.resultRowCount ?? 0;
    // Cut at SAVED_SQL_MAX_ROWS: rowCount is the kept rows', and every count below says more than it.
    const resultTruncated = !!run.resultTruncated;

    // Generate an analytical summary — use a stronger model when custom instructions are provided
    const reportMode = !!run.reportSql;
    // The run's stored rule, which a late recovery post may find edited on the item; runs stored before the rule was use the item's.
    const rule = runThresholdRule(sq, run);
    let summary = reportMode
      ? reportFallbackSummary({ itemName: sq.name, reportRowCount: rowCount, truncated: resultTruncated })
      : `Query "${sq.name}" completed with ${rowCountText(rowCount, resultTruncated)} row${rowCount !== 1 || resultTruncated ? 's' : ''}.`;
    // The summary is an LLM call, so none while the org's daily or monthly LLM token
    // budget is used up (src/lib/agent/org-run-limits.ts): the post still goes out, with
    // the fallback summary and a note, so the alert isn't lost.
    const budgetRefusal = await checkOrgRunLimits(sq.orgId, ['dailyLlmTokens', 'monthlyLlmTokens']).catch((err: unknown) => {
      console.error('[slack] could not read the org LLM budget, summarising anyway:', err);
      return null;
    });
    if (budgetRefusal) {
      console.warn(`[slack] AI summary skipped for run ${run.id}: org ${sq.orgId} reached its ${budgetRefusal.refused} limit`);
      summary = `${summary}\n\n${budgetRefusal.refused === 'monthlyLlmTokens' ? LLM_MONTHLY_BUDGET_NOTE : LLM_BUDGET_NOTE}`;
    } else {
      try {
        const llm = await getLlmProviderConfig(sq.orgId);
        const hasCustomInstructions = !!sq.analysisInstructions;
        const summaryModel = hasCustomInstructions ? llm.judgeModel : llm.fastModel;
        const client = await buildAnthropicClient(llm, {}, summaryModel);
        const dataForAI = hasCustomInstructions && params.allRows ? params.allRows : snapshot.slice(0, 50);
        const content = buildSummaryPrompt({
          name: sq.name,
          sql: run.reportSql || sq.sqlQuery,
          rowCount,
          truncated: resultTruncated,
          columns,
          rows: dataForAI,
          analysisInstructions: sq.analysisInstructions,
          threshold: {
            metric: rule.metric,
            triggered: params.thresholdTriggered,
            actual: params.thresholdActualValue,
            operator: rule.operator,
            value: rule.value,
          },
          trigger: reportMode
            ? {
                itemName: sq.name,
                metric: rule.metric,
                operator: rule.operator,
                value: rule.value,
                actual: params.thresholdActualValue,
                columns: run.checkResultColumns ?? [],
                rows: run.checkResultSnapshot ?? [],
                rowCount: run.checkResultRowCount,
                sql: run.checkSql,
                truncated: !!run.checkResultTruncated,
              }
            : undefined,
        });

        const model = resolveModelId(summaryModel, llm);
        const msg = await client.messages.create({
          model,
          max_tokens: hasCustomInstructions ? 4096 : 512,
          ...thinkingOffFor(model),
          messages: [
            { role: 'user', content },
          ],
        });

        // Attribute the summary call to the scheduled-query owner (no chat run).
        void recordClaudeCall({
          userId: sq.userId,
          runId: null,
          orgId: sq.orgId,
          source: 'slack_notification',
          model: msg.model || model,
          usage: msg.usage,
        });

        const textBlock = msg.content.find((b) => b.type === 'text');
        if (textBlock && textBlock.type === 'text') {
          summary = textBlock.text;
        }
      } catch (aiErr) {
        if (aiErr instanceof LlmNotConfiguredError) {
          console.warn(`[slack] AI summary skipped for run ${run.id}: org ${sq.orgId} has no LLM set up`);
          summary = `${summary}\n\n${LLM_NOT_CONFIGURED_NOTE}`;
        } else {
          console.error('[slack] AI summary failed, using fallback:', aiErr);
        }
      }
    }
    if (run.reportSkipped) summary = `${summary}\n\n${REPORT_SKIPPED_NOTE}`;
    for (const note of truncationNotes({ resultTruncated, checkResultTruncated: !!run.checkResultTruncated })) summary = `${summary}\n\n_${note}_`;

    const thresholdInfo =
      params.thresholdTriggered && params.thresholdActualValue !== null
        ? {
            metric: rule.metric,
            operator: rule.operator,
            // The value is the check's: a report run's check result is cut on its own.
            actual: actualValueText(rule.metric, params.thresholdActualValue, reportMode ? !!run.checkResultTruncated : resultTruncated),
            threshold: rule.value,
          }
        : undefined;

    const mentions =
      sq.slackMentionUserIds.length > 0
        ? sq.slackMentionUserIds.map((id) => `<@${id}>`).join(' ')
        : undefined;

    const { text, blocks } = buildRunMessage(
      summary,
      sq.name,
      columns,
      snapshot,
      params.thresholdTriggered,
      thresholdInfo,
      mentions,
      sq.slackIncludeData,
      reportMode,
    );

    // Post to all configured channels; track per-channel thread_ts for CSV threading
    const channelThreadMap = new Map<string, string>();
    let firstTs: string | undefined;
    for (const channel of channels) {
      const { ts } = await slack.postMessage({ channel, text, blocks });
      channelThreadMap.set(channel, ts);
      if (!firstTs) firstTs = ts;
    }

    if (firstTs) {
      // org-scope: the run this sender claimed above by its id (slack_thread_ts 'sending'), of the item it was handed.
      await db
        .update(scheduledQueryRuns)
        .set({ slackThreadTs: firstTs })
        .where(eq(scheduledQueryRuns.id, run.id));
    }

    // CSV file attachment
    if (sq.slackAttachCsv && params.allRows && params.allRows.length > 0) {
      const { buffer, truncated, totalRows } = generateCsv(columns, params.allRows);
      const filename = sanitizeFilename(sq.name, sq.timezone ?? 'UTC');
      const fileTitle = `${sq.name} — ${new Date().toISOString().slice(0, 10)}`;

      for (const [channel, threadTs] of channelThreadMap) {
        try {
          await slack.uploadFile({
            channelId: channel,
            threadTs: sq.slackThreadingEnabled ? threadTs : undefined,
            filename,
            content: buffer,
            title: fileTitle,
          });
          if (truncated) {
            await slack.postMessage({
              channel,
              // allRows stopped at the cap: the query's own result had more.
              text: `CSV truncated to 10,000 rows (full result: ${run.resultTruncated ? `more than ${SAVED_SQL_MAX_ROWS.toLocaleString('en-US')}` : totalRows} rows).`,
              thread_ts: sq.slackThreadingEnabled ? threadTs : undefined,
            });
          }
        } catch (csvErr) {
          console.error('[slack] CSV upload failed for channel', channel, csvErr);
          try {
            await slack.postMessage({
              channel,
              text: 'CSV attachment failed. The data table above is still available.',
              thread_ts: sq.slackThreadingEnabled ? threadTs : undefined,
            });
          } catch (notifyErr) {
            console.warn('[slack] CSV failure notification also failed', notifyErr);
          }
        }
      }
    }
  } catch (err) {
    // Slack/AI failures must never affect run status
    console.error('[slack] sendRunToSlack failed (non-fatal):', err);
    try {
      await db.execute(
        sql`UPDATE app.scheduled_query_runs SET slack_thread_ts = NULL WHERE id = ${run.id} AND scheduled_query_id = ${sq.id} AND slack_thread_ts = 'sending'`,
      );
    } catch (resetErr) {
      console.error('[slack] failed to reset sending claim for run', run.id, resetErr);
    }
  }
}

/**
 * The schedule's channels its owner is still in, the rule a save checks
 * (slackChannelRefusal), rechecked at each post for
 * schedules saved before that check and owners who left a channel since. A
 * channel they aren't in (all of them, with no Slack account for their email)
 * is skipped and they're told. One user lookup and one channel listing per
 * owner a minute from the first check, however many channels and schedules
 * (ownerChannelIds).
 *
 * Fails open only on a transient error (isTransientSlackError: a rate limit
 * past one retry, a 5xx, a timeout or network error): every channel is posted
 * to, with a warning, so an outage doesn't silently drop alerts. Each channel
 * passed the save-time check, or predates it. Any other Slack error
 * (`missing_scope`, `invalid_auth`, ...) would fail every run the same way,
 * so the check would never apply: every channel is skipped and the owner told.
 */
async function channelsOwnerIsIn(slack: SlackClient, sq: ScheduledQuerySlim, runId: string): Promise<string[]> {
  const [owner] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, sq.userId));
  let notIn: SkippedChannels;
  if (!owner?.email) {
    // No email, no Slack identity to be a member with: as with no Slack account.
    notIn = { noAccount: true, missing: [...new Set(sq.slackChannels)] };
  } else {
    try {
      notIn = channelsNotIn(await ownerChannelIds(slack, sq.orgId, owner.email), sq.slackChannels);
    } catch (err) {
      if (isTransientSlackError(err)) {
        console.warn(`[slack] could not recheck the owner's channels for run ${runId}, posting to all of them:`, err);
        return sq.slackChannels;
      }
      console.error(`[slack] run ${runId}: Slack refused the owner's channel check for scheduled query ${sq.id}, skipping every channel:`, err);
      notIn = { noAccount: false, uncheckable: err instanceof SlackApiError ? (err.code ?? 'unknown') : 'unknown', missing: [...new Set(sq.slackChannels)] };
    }
  }
  if (notIn.missing.length === 0) return sq.slackChannels;

  console.warn(`[slack] run ${runId}: the owner of scheduled query ${sq.id} is not in ${notIn.missing.join(', ')}, skipping`);
  await notifyChannelsSkipped(sq, runId, notIn).catch((err: unknown) => {
    console.error(`[slack] could not tell the owner of scheduled query ${sq.id} about skipped channels:`, err);
  });
  const skipped = new Set(notIn.missing);
  return sq.slackChannels.filter((c) => !skipped.has(c));
}

/** The channels a run skips: the owner isn't in them, has no Slack account, or Slack refused the check (`uncheckable`, its error code). */
interface SkippedChannels {
  noAccount: boolean;
  uncheckable?: string;
  missing: string[];
}

// About one scheduler tick (it runs every minute): the schedules of one owner
// that fire together share one lookup and one listing rather than each spending
// two calls of Slack's rate limit. The minute runs from the first
// check, made after that run's warehouse query, not from the tick, so a run of
// the next tick may reuse it: a membership change applies within a minute of
// the first check.
const OWNER_CHANNELS_TTL_MS = 60_000;

interface OwnerChannelsEntry {
  at: number;
  promise: Promise<ReadonlySet<string> | null>;
}

declare global {
  /** By org id and owner email. */
  var _slackOwnerChannelsCache: Map<string, OwnerChannelsEntry> | undefined;
}

/** Drops every owner's cached channels; the next post asks Slack again. */
export function clearOwnerChannelsCache(): void {
  globalThis._slackOwnerChannelsCache?.clear();
}

/**
 * slackUserChannelIds of the schedule owner with `email`, through the org's
 * bot, shared for OWNER_CHANNELS_TTL_MS. Runs that ask while the first
 * answer is on its way wait for it. A failed check isn't kept: the runs
 * waiting on it share its failure (posting to every channel on a transient
 * error, skipping every one on a refusal), and the next one asks again.
 */
function ownerChannelIds(slack: SlackClient, orgId: string, email: string): Promise<ReadonlySet<string> | null> {
  const cache = (globalThis._slackOwnerChannelsCache ??= new Map());
  const key = JSON.stringify([orgId, email]);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now - cached.at < OWNER_CHANNELS_TTL_MS) return cached.promise;
  for (const [k, e] of cache) if (now - e.at >= OWNER_CHANNELS_TTL_MS) cache.delete(k);
  const promise = slackUserChannelIds(slack, email);
  const entry: OwnerChannelsEntry = { at: now, promise };
  cache.set(key, entry);
  promise.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return promise;
}

/**
 * Tells the owner, in the app and by email if they turned it on, at most once
 * a day per schedule and reason (as a run skipped over warehouse limits is):
 * an hourly schedule would otherwise notify on every run until they rejoin.
 * The reason is the notice's type, so a "not in the channel" notice doesn't
 * hold back a "Slack refused to check" one that day, which an admin must fix.
 */
async function notifyChannelsSkipped(sq: ScheduledQuerySlim, runId: string, notIn: SkippedChannels): Promise<void> {
  const type = notIn.uncheckable ? SLACK_CHANNEL_UNCHECKED_NOTIFICATION_TYPE : SLACK_CHANNEL_SKIPPED_NOTIFICATION_TYPE;
  const [recent] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(
      eq(notifications.orgId, sq.orgId),
      eq(notifications.userId, sq.userId),
      eq(notifications.scheduledQueryId, sq.id),
      eq(notifications.type, type),
      gte(notifications.createdAt, sql`NOW() - INTERVAL '24 hours'`),
    ))
    .limit(1);
  if (recent) return;

  const one = notIn.missing.length === 1;
  const them = one ? 'it' : 'them';
  const reason = notIn.uncheckable
    ? `Slack refused to check that you are in ${them} (${notIn.uncheckable})`
    : notIn.noAccount ? 'no Slack account uses your email' : `you are not in ${them}`;
  const fix = notIn.uncheckable
    ? "Ask an admin to check the organization's Slack app (its token and permissions)"
    : notIn.noAccount ? `Remove ${them} from the schedule` : `Join ${them} or remove ${them} from the schedule`;
  const [notif] = await db
    .insert(notifications)
    .values({
      orgId: sq.orgId,
      userId: sq.userId,
      type,
      title: `Slack Post Skipped: ${sq.name}`,
      body: `Scheduled query "${sq.name}" did not post to Slack ${one ? 'channel' : 'channels'} ${notIn.missing.join(', ')}: ${reason}, and a schedule posts only to channels its owner is in. ${fix}; this is the only notice for the next 24 hours.`,
      scheduledQueryId: sq.id,
      scheduledQueryRunId: runId,
      isRead: false,
    })
    .returning({ id: notifications.id });
  if (!notif) return;
  // Same payload as the other notices: the bell's stream picks it up live.
  await db.execute(sql`SELECT pg_notify('user_notifications', ${`${sq.userId}:${notif.id}`})`).catch((err: unknown) => {
    console.error(`[slack] could not push notice ${notif.id}:`, err);
  });
  await emailNotifications(sq.orgId, [notif.id]);
}

/**
 * Called from the visible scheduler tick to pick up any completed runs
 * whose Slack notification hasn't been sent yet (e.g. executed by the
 * instrumentation worker process whose stdout we can't observe).
 *
 * State machine for slack_thread_ts:
 *   NULL → 'pending' (recovery claims here)
 *   NULL|'pending' → 'sending' (sendRunToSlack claims before AI/Slack work)
 *   'sending' → real Slack ts (success), 'skipped' (the owner is in none of
 *     its channels, or Slack refused the check, channelsOwnerIsIn) or NULL
 *     (failure reset)
 *
 * `only`, for tests sharing the database: just these orgs' runs.
 */
export async function sendPendingSlackNotifications(only?: string[]): Promise<void> {
  try {
    const twoMinutesAgo = new Date(Date.now() - 120_000);

    // A sweep of every org's runs; each is then sent in its own org.
    const pending = await runCrossOrg('pending Slack notifications of every org', () => db
      .select({ run: scheduledQueryRuns, sq: scheduledQueries })
      .from(scheduledQueryRuns)
      .innerJoin(scheduledQueries, eq(scheduledQueryRuns.scheduledQueryId, scheduledQueries.id))
      .where(
        and(
          eq(scheduledQueryRuns.status, 'completed'),
          isNull(scheduledQueryRuns.slackThreadTs),
          gte(scheduledQueryRuns.completedAt, twoMinutesAgo),
          sql`array_length(${scheduledQueries.slackChannels}, 1) > 0`,
          // A run that finished just before its org was suspended or deleted isn't posted.
          // sendRunToSlack checks too; filtered here as well so the sweep doesn't read the
          // org's Slack setup and claim each such run only to drop it.
          orgActiveCondition(scheduledQueries.orgId),
          only === undefined ? undefined : inArray(scheduledQueries.orgId, only),
        ),
      ));

    // One count per tick, for the names of the jobs that have more than one check.
    const checkCounts = await runCrossOrg('pending Slack notifications: check counts of every org', () => countLiveChecks(pending.map(({ sq }) => sq)));

    // Read once per org this tick, however many of its runs are pending.
    const orgsWithSlack = new Map<string, Promise<boolean>>();
    for (const { run, sq: job } of pending) {
      const sq = resolveCheckConfig(job, await runWithOrg(job.orgId, () => loadCheckForRun(job, run.checkId)), checkCounts.get(job.id) ?? 0);
      // An org whose Slack setup can't be read (a DB or decrypt error) posts
      // nothing this tick, and stops no other org's. Decided before the claim,
      // so its run stays unclaimed and the next tick tries it again.
      let orgHasSlackLookup = orgsWithSlack.get(sq.orgId);
      if (!orgHasSlackLookup) {
        orgHasSlackLookup = hasSlack(sq.orgId).catch((err: unknown) => {
          console.error('[slack] could not read the Slack setup of org', sq.orgId, err);
          return false;
        });
        orgsWithSlack.set(sq.orgId, orgHasSlackLookup);
      }
      const orgHasSlack = await orgHasSlackLookup;

      // Only honour threshold data if threshold is actually enabled on the query
      // A report run (or one whose report was skipped) was only produced because the check tripped, whatever the live setting says now
      const reportSkipped = isReportSkipped(run);
      const tripped = !!run.reportSql || reportSkipped;
      const thresholdTriggered = tripped ? true : sq.thresholdEnabled && (run.thresholdTriggered ?? false);
      const thresholdActualValue =
        (tripped || sq.thresholdEnabled) && run.thresholdActualValue !== null
          ? parseFloat(String(run.thresholdActualValue))
          : null;

      // The item now has a report query but this run didn't run it (config changed since the run, or no delivery was possible then): don't post check rows as a plain alert
      if (!wouldPost(sq, thresholdTriggered, orgHasSlack) || (sq.reportSqlQuery && !run.reportSql && !reportSkipped)) continue;

      // Atomic claim: only one process wins per run
      const claimed = await db.execute(
        sql`UPDATE app.scheduled_query_runs SET slack_thread_ts = 'pending' WHERE id = ${run.id} AND scheduled_query_id = ${job.id} AND slack_thread_ts IS NULL RETURNING id`,
      );
      if ((claimed.rowCount ?? 0) === 0) continue;

      // sendRunToSlack will overwrite 'pending' with the real Slack ts on success
      await runWithOrg(sq.orgId, () => sendRunToSlack(
        sq,
        {
          id: run.id,
          resultSnapshot: (run.resultSnapshot ?? []) as Record<string, unknown>[],
          resultColumns: run.resultColumns ?? [],
          resultRowCount: run.resultRowCount,
          reportSql: run.reportSql,
          reportSkipped,
          ...storedTruncation(run),
          checkResultSnapshot: run.checkResultSnapshot,
          checkResultColumns: run.checkResultColumns,
          checkResultRowCount: run.checkResultRowCount,
          checkSql: run.checkSql,
          thresholdMetric: run.thresholdMetric,
          thresholdColumn: run.thresholdColumn,
          thresholdOperator: run.thresholdOperator,
          thresholdValue: run.thresholdValue,
        },
        { thresholdTriggered, thresholdActualValue },
      ));
    }
  } catch (err) {
    console.error('[slack] sendPendingSlackNotifications error:', err);
  }
}
