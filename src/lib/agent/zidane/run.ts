import { createAgent, createSession, createMemoryStore, createSpawnTool, AgentAbortedError } from 'zidane';
import { accountInterruptedUsage, withSubagentUsage } from './interrupted-usage';
import type { AgentBehavior } from 'zidane';
import { db, getPool } from '@/lib/db';
import { bindOrg, runCrossOrg } from '@/lib/db/org-context';
import { runs, runEvents, messages as messagesTable, artifacts as artifactsTable, sessions, sessionMembers, profiles, workflows, dashboardCertificationReviews } from '@/lib/db/schema';
import { eq, and, asc, inArray, notInArray, or, sql } from 'drizzle-orm';
import { isOrgActive, orgActiveCondition } from '@/lib/orgs/status';
import {
  getAllTools,
  getBuilderTools,
  getDashboardTools,
  getCertificationFixTools,
  getCertificationReviewTools,
  getMonitorTools,
  getPaperTools,
} from '../mcp-server';
import { analyticsSystemPrompt, chatConfigProposalSection, greenfieldSection, mcpPapersSection } from '../prompts/chat';
import { connectionsSection } from '../prompts/connections';
import { warehouseLabel } from '../prompts/dialect';
import { connectorForTool } from '../connectors/registry';
import { runGetsConfigProposalTool } from '../tools/config-proposal';
import { updateReviewOnRunDashboard } from '../tools/certification';
import { certificationReviewSystemPrompt, buildCertificationBrief } from '../certification-prompt';
import {
  buildCertificationPreAudit,
  computeCertificationContentHash,
  currentDashboardTitle,
  loadPriorReviews,
  markReviewIncompleteIfRunning,
  revokeCertificationIfChangedSafe,
} from '@/lib/dashboards/certification';
import { continueCertificationLoop, stopCertificationLoopForRun } from '@/lib/dashboards/certification-loop';
import { builderSystemPrompt } from '../builder-prompt';
import { buildBuilderWorkflowContext } from '@/lib/workflow-app/builder-context';
import {
  dashboardDrilldownSystemPrompt,
  dashboardSystemPrompt,
  loadDashboardState,
  loadDrilldownConnectionId,
  loadWidgetEditContext,
} from '../dashboard-prompt';
import { DIALECTS } from '@/lib/warehouse/dialects';
import { extractSessionMemory } from '../memory-extractor';
import { retrieveSessionMemory } from '../memory-retriever';
import type { ChartConfig, ImageAttachment, FileAttachment, DashboardSnapshot, MessageMetadata, QuerySource, StatementConnection } from '@/types';
import { isWarehouseConfigured } from '@/lib/warehouse/adapters/snowflake/resolve';
import { resolveRunClient } from '@/lib/warehouse/adapters/snowflake';
import { withoutWarehouseTools } from '../warehouse-tools';
import { withConnectionTools } from '../tools/connections';
import { loadRunConnections, pickedConnectionIdsFromMetadata, withPickedConnections, type RunConnections } from '@/lib/warehouse/run-connections';
import { allowedToolSet, canonicalToolName } from '../tool-names';
import { CANCELLED_RUN_ERROR, endRunStream, runStreamEnded } from '../run-stream-end';
import { getSessionAccess } from '@/lib/sessions/access';
import { getOrgAccess } from '@/lib/admin';
import { checkRunTargetAccess } from '../run-target-access';
import { getPromptConfig } from '@/lib/org-config/current';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { withMetricsDocsDescription } from '../tools/github';
import { McpRunSessions } from '../tools/mcp';
import { loadConnectorSetup, loadRuntimeTools } from '../connectors/setup';
import {
  buildDashboardSnapshot,
  computeDashboardFingerprint,
  createDashboardVersion,
  fingerprintsEqual,
  DashboardFingerprint,
} from '@/lib/dashboard/version-manager';
import { getDrilldownSourceFromMetadata } from '@/lib/dashboard/drilldown';
import {
  AskUserSuspend,
  buildZidaneToolMap,
  isAskUserSuspend,
  currentSpawnCallId,
  subagentPreset,
  toolAliasHooks,
  wrapSpawnTool,
  SUBAGENT_SPAWN_OPTIONS,
  type ToolSideEffect,
} from './tools';
import { applyToolEvent, applyUserNote, finalizeToolActivities } from '@/lib/tool-activity';
import type { ToolActivity } from '@/types';
import { buildPromptParts, buildHistoryTurns } from './prompt';
import { createRunEventWriter } from './run-events';
import { recoverEmptyAnswer } from './final-answer';
import { deduplicateAskIntro, deduplicateText } from './dedupe-text';
import { surfaceAllowsAskUser, surfaceAllowsPlanTools, surfaceEditsPapers, surfaceSavesChatAsPaper, surfaceWritesMemories } from '../run-surface';
import { CHAT_ONLY_PAPER_TOOLS } from '../tools/paper';
import { composeAskUserContent, resolveAutoAcceptMs, type PendingQuestions } from '@/lib/ask-user';
import { composeSystemPrompt } from './system-prompt';
import { codemodeBehavior, resolveCodemodeMode, withCodemodeSection } from './codemode';
import {
  contextUpdateText,
  frozenSystemFor,
  reusableSnapshot,
  snapshotDigests,
  type PromptComposition,
  type PromptSection,
} from './prompt-freeze';
import { loadPromptSnapshot, savePromptSnapshot } from './prompt-snapshot-store';
import type { RunContext } from '../run-manager';
import { recordClaudeCall } from '@/lib/db/usage-recorder';
import { notifyRunComplete } from '@/lib/slack/notify-run';
import { postQueuedSlackReply } from '@/lib/slack/queued-reply';
import { agentRunModel, buildAgentProviders, getLlmProviderConfig } from '../provider-config';
import { inferenceErrorHooks } from './inference-error-hooks';
import { createRunQueryLog, toMessageArtifact } from '@/lib/artifacts/sql';
import { extractSQLQueries } from '@/lib/chat/answer-text';
import { createRunOutputs } from './run-outputs';
import { modelFromMetadata } from '../models';
import { MAX_RUNTIME_MS, RUN_HEARTBEAT_MS } from '../run-limits';
import { captureTranscript } from './run-transcript';
import {
  claimPendingSteers,
  createSteerTracker,
  formatSteerText,
  historyBefore,
  setSteerStatus,
  settlePendingSteers,
} from '../run-steering';
import { clearRunLinks, getPlan } from '@/lib/plans/store';
import { planVersionInSteer } from '@/lib/plans/steer';
import { planPromptSection } from '@/lib/plans/prompt-section';
import type { SessionPlan } from '@/lib/plans/types';
import type { StoryBlock } from '@/lib/story/types';
import { monitorSystemPrompt } from '../prompts/monitor';
import { resolveStoryBlocks, STORY_PROMPT_SECTION, storyBlocksFromMetadata, withStoryChartTool } from '../prompts/story';
import { PAPER_PROMPT_SECTION, paperStateText } from '@/lib/paper/prompt';
import { takePapersEditedBy } from '@/lib/paper/edit';
import { dropUnplacedFigures } from '@/lib/paper/run-figures';
import { saveVersion } from '@/lib/paper/sync';

interface StreamChunk {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'chart' | 'block' | 'steer' | 'questions' | 'plan' | 'error' | 'done';
  content?: string;
  plan?: SessionPlan; // plan: the session plan after a plan tool wrote it
  artifactId?: string; // chart, block: the id its artifact row will be saved under
  block?: StoryBlock; // block: a story block for the reply (render_block)
  replyId?: string; // done: the id the reply was saved under
  connectionId?: string | null; // done: the connection the reply's SQL ran on (its Download CSV posts it, W.8); null: several
  statementConnections?: StatementConnection[]; // done, with connectionId null: the connection each shown statement ran on
  querySources?: QuerySource[]; // done, with connectionId null: each connection the SQL ran on and its statement count
  questions?: PendingQuestions; // questions: the agent stopped to ask (ask_user)
  messageId?: string; // steer: the user message the agent just received
  senderEmail?: string; // steer
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: unknown;
  toolIsError?: boolean;
  callId?: string;
  parentCallId?: string;
  chart?: ChartConfig;
  error?: string;
}

/** Why a run of a suspended or deleted org is refused at its claim, or stopped while it runs. */
export const ORG_INACTIVE_RUN_ERROR = 'Stopped: this organization is suspended or deleted.';

/** Why a run whose conversation was deleted while it ran is stopped. */
export const DELETED_RUN_ERROR = 'Stopped: this conversation was deleted.';

/**
 * Why a run the stale-run sweep failed while its process still ran is stopped:
 * its beats were held up (a saturated pool, a failover) past the sweep's cutoff.
 * The sweep has ended its stream and started the run queued behind it, so it
 * must not go on beside that run or save its answer after the sweep's error.
 */
export const SWEPT_RUN_ERROR = 'Stopped: the run was taken for dead and failed.';

/** Why a run admitted before its sender deleted their account is refused at its claim. */
export const DELETED_ACCOUNT_RUN_ERROR = 'Stopped: the account that sent this was deleted.';

/**
 * The run's sender still has an account. Locked FOR KEY SHARE, as drizzle/0096's
 * trigger does for a new run: a claim racing the account's deletion waits for
 * it, then sees deleted_at.
 */
const senderLiveCondition = (lock: boolean) =>
  sql`exists (select 1 from ${profiles} where ${profiles.id} = ${runs.userId} and ${profiles.deletedAt} is null${lock ? sql` for key share` : sql``})`;

/**
 * The run's checkpoint, polled while it runs: whether it was cancelled, its
 * row is gone (its conversation was deleted, cascading it away), the
 * stale-run sweep failed it (its heartbeat looked dead), or its org stopped
 * being active, so it should stop. The run's own org scope.
 */
export async function runStopReason(runId: string, orgId: string): Promise<'cancelled' | 'deleted' | 'swept' | 'org_inactive' | null> {
  // A missing row stops the run, so it must be missing, not hidden by the
  // caller's scope (DB_RLS=enforce): read across orgs, still filtered by the run's.
  const [row] = await runCrossOrg('a missing run row must mean deleted, not out of scope', () => db
    .select({ status: runs.status, orgActive: sql<boolean>`${orgActiveCondition(runs.orgId)}` })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId))));
  if (!row) return 'deleted';
  if (row.status === 'cancelled') return 'cancelled';
  // Only the sweep fails a run while its process holds it; the process's own failure ends the poll first.
  if (row.status === 'failed') return 'swept';
  if (!row.orgActive) return 'org_inactive';
  return null;
}

export async function executeRunZidane(ctx: RunContext): Promise<void> {
  const startTime = Date.now();
  const pool = getPool();

  let preRunDashboardFingerprint: DashboardFingerprint | null = null;
  let preRunDashboardSnapshot: DashboardSnapshot | null = null;

  // The same activity tree the client builds from the stream, persisted on the
  // assistant message so reloaded history shows identical (nested) steps.
  // Folded synchronously here, in seq order, so it can't diverge from the stream.
  let toolActivities: ToolActivity[] = [];

  // Set once the stream has its `done`, written here or by another consumer: a
  // cancel that took this process for dead, or the stale-run sweep. Anything
  // written after it would replay past the end, at a seq that may already be
  // taken.
  let streamEnded = false;
  const writeEvent = createRunEventWriter<StreamChunk>(async (seq, chunk) => {
    if (!streamEnded) streamEnded = await runStreamEnded(ctx.runId);
    if (streamEnded) return;
    await db.insert(runEvents).values({
      runId: ctx.runId,
      seq,
      type: chunk.type,
      data: chunk as unknown as Record<string, unknown>,
    });
    const client = await pool.connect();
    try {
      await client.query(`SELECT pg_notify('run_events', $1)`, [`${ctx.runId}:${seq}`]);
      await client.query(`SELECT pg_notify('session_events', $1)`, [`${ctx.sessionId}:${ctx.runId}:${seq}`]);
    } finally {
      client.release();
    }
  });

  function emit(chunk: StreamChunk): Promise<void> {
    if (chunk.type === 'tool_use' || chunk.type === 'tool_result') {
      toolActivities = applyToolEvent(toolActivities, chunk);
    } else if (chunk.type === 'steer' && chunk.messageId) {
      // Saved among the steps, so history shows where in the run it landed.
      toolActivities = applyUserNote(toolActivities, {
        messageId: chunk.messageId,
        content: chunk.content ?? '',
        senderEmail: chunk.senderEmail,
      });
    }
    return writeEvent(chunk);
  }

  // Move the run out of 'running' on any failure, emit a terminal event, and
  // hand off the queue. Once a run is claimed, EVERY exit path has to reach a
  // terminal status — otherwise the row sticks in 'running' forever: no `done`
  // event closes the SSE stream (so the UI shows "Running" indefinitely) and
  // startNextQueuedRun is never called (so the session's queue wedges too).
  // Each step is independently guarded so a failure emitting events can't stop
  // the status update — freeing the run is the part that must not be skipped.
  // Set once the plan tools are built: drops the links this run's plan steps
  // got to a reply and charts that will now never be saved.
  let releasePlanLinks: (() => Promise<void>) | null = null;
  async function releasePlanLinksSafe(): Promise<void> {
    try {
      await releasePlanLinks?.();
    } catch (err) {
      console.error(`[zidane-run] Failed to clear plan links for run ${ctx.runId}:`, err);
    }
  }

  // A paper the run suggested edits to gets a version, so its history shows
  // where zidane's suggestions came in. Any paper: chat runs edit papers too.
  // A failed or stopped run's edits stay in the paper, so they get one as well.
  async function savePaperVersions(orgId: string): Promise<void> {
    for (const paperId of takePapersEditedBy(ctx.runId)) {
      await saveVersion({ paperId, orgId, authorKind: 'agent', authorUserId: ctx.userId, runId: ctx.runId }).catch((err) =>
        console.error('[zidane-run] Failed to write paper version:', err),
      );
    }
    // Every figure execute_python drew was saved; the ones the run didn't place would only fill the paper's image limit.
    await dropUnplacedFigures(ctx.runId, orgId).catch((err) => console.error('[zidane-run] Failed to drop unplaced figures:', err));
  }

  async function failRun(message: string, orgId: string): Promise<void> {
    await releasePlanLinksSafe();
    await savePaperVersions(orgId);
    try {
      // A cancel that took this run's process for dead (a stale heartbeat) has
      // already ended the stream at the next seqs; a second pair would replay.
      if (!(await runStreamEnded(ctx.runId))) {
        await emit({ type: 'error', error: message });
        await emit({ type: 'done', content: ctx.sessionId });
      }
    } catch (emitErr) {
      console.error(`[zidane-run] Failed to emit failure events for run ${ctx.runId}:`, emitErr);
    }
    try {
      // Never from 'failed': the stale-run sweep's failure (and its error) stands.
      const failed = await db
        .update(runs)
        .set({ status: 'failed', error: message, completedAt: new Date() })
        .where(and(eq(runs.id, ctx.runId), eq(runs.orgId, orgId), inArray(runs.status, ['running', 'pending', 'queued'])))
        .returning({ id: runs.id });
      void notifyRunComplete(ctx.runId);
      void postQueuedSlackReply(ctx.runId, orgId, { error: message });
      await settleSteersAfterRun(ctx.runId, ctx.sessionId, orgId);
      if (ctx.isCertificationReview) {
        await markReviewIncompleteIfRunning(ctx.runId, `The review run failed: ${message}`);
      }
      if (ctx.isCertificationReview || ctx.isCertificationFix) {
        await stopCertificationLoopForRun(ctx.runId, 'failed');
      }
      await emitQueueUpdate(ctx.sessionId);
      if (failed.length > 0 || !(await sweptBeforeHandOff(ctx.runId, orgId))) await startNextQueuedRun(ctx.sessionId, orgId);
    } catch (finalizeErr) {
      console.error(`[zidane-run] Failed to finalize failed run ${ctx.runId}:`, finalizeErr);
    }
  }

  // Claim the run: only pending/queued may transition to running (a failed
  // claim usually means a cancel landed in the pending window — but a
  // double-dequeue race can also get here with the run already claimed by a
  // concurrent executeRun, hence the cancelled-only terminal handling below).
  // Every caller (chat, MCP, Slack, the queue, evals) has already created the
  // row, so the run's org comes from it here rather than from the caller.
  // Only an active org's run is claimed: work admitted before its org was
  // suspended or deleted (queued behind a long run, say) is refused below.
  // A queued run is claimed only while its session has no running run (one
  // run at a time, admitRun): the queue has more than one consumer (a run's
  // end, a Stop of a run whose heartbeat went stale, the stale-run sweep), and
  // two of them must not start two different runs. A pending run was admitted
  // into the free slot already. Nor is the run of a sender whose account was
  // deleted since: it would run as the deleted profile.
  // org-scope: the run's org is read from this row, so it can't filter by it.
  const claimed = await runCrossOrg('a run\'s org is read from its row', () => db
    .update(runs)
    .set({ status: 'running', startedAt: new Date(), heartbeatAt: sql`now()` })
    .where(and(
      eq(runs.id, ctx.runId),
      or(
        eq(runs.status, 'pending'),
        // org-scope: the run's own session, which is in the run's org.
        and(eq(runs.status, 'queued'), sql`NOT EXISTS (SELECT 1 FROM ${runs} active WHERE active.session_id = ${ctx.sessionId} AND active.status = 'running')`),
      ),
      orgActiveCondition(runs.orgId),
      senderLiveCondition(true),
    ))
    .returning({ id: runs.id, surface: runs.surface, orgId: runs.orgId, actingUserId: runs.actingUserId, monitorId: runs.monitorId }));
  if (claimed.length === 0) {
    // org-scope: the run's org is read from this row, so it can't filter by it.
    const [row] = await runCrossOrg('a run\'s org is read from its row', () => db
      .select({ status: runs.status, orgId: runs.orgId, orgActive: sql<boolean>`${orgActiveCondition(runs.orgId)}`, senderLive: sql<boolean>`${senderLiveCondition(false)}` })
      .from(runs)
      .where(eq(runs.id, ctx.runId)));
    // The rest of the run acts in its row's org (the scope executeRun opened).
    if (row) bindOrg(row.orgId);
    if (row?.status === 'cancelled') {
      await emit({ type: 'done', content: ctx.sessionId });
      await settleSteersAfterRun(ctx.runId, ctx.sessionId, row.orgId);
      await emitQueueUpdate(ctx.sessionId);
      await startNextQueuedRun(ctx.sessionId, row.orgId);
    } else if (row?.status === 'queued' && row.orgActive && row.senderLive) {
      // Refused because another consumer started a run of this session first.
      // This one stays queued and that run's end starts it, unless it has
      // ended since the claim: then its hand-off may have come and gone, so
      // the queue is tried once more (the claim still holds one run at a time).
      if (await sessionHasRunningRun(ctx.sessionId, row.orgId)) {
        console.warn(`[zidane-run] Run ${ctx.runId} stays queued: its session already has a running run`);
      } else {
        await startNextQueuedRun(ctx.sessionId, row.orgId);
      }
    } else if (row?.status === 'pending' || row?.status === 'queued') {
      // Still claimable, so the claim failed on its org's status or its
      // sender's account (a pending run's only conditions). Failed like any run
      // (the stream ends, steers settle, a review is marked incomplete), and the
      // queue moves on: its next run is refused the same way, or started.
      await failRun(row.senderLive ? ORG_INACTIVE_RUN_ERROR : DELETED_ACCOUNT_RUN_ERROR, row.orgId);
    } else {
      console.error(`[zidane-run] Run ${ctx.runId} claim failed with status=${row?.status ?? 'missing'}; skipping duplicate execution`);
    }
    return;
  }
  const orgId = claimed[0].orgId;
  bindOrg(orgId);
  // The row's surface, its monitor_id and the monitor the caller passed must agree:
  // a monitor row run without its monitor would run its marker text as a chat
  // question, and a monitor passed for another row would act on the wrong chat.
  if ((claimed[0].surface === 'monitor') !== Boolean(ctx.monitor) || (ctx.monitor?.monitorId ?? null) !== (claimed[0].monitorId ?? null)) {
    await failRun('A scheduled update must be started by its monitor.', orgId);
    return;
  }

  // Tells a cancel this process is alive and will end the run's stream itself
  // (run-cancel.ts); the claim set the first beat. Started right after the
  // claim, before any slow pre-run work, and beats until the run's terminal
  // events are written. Whatever the run's status: a cancelled run's process
  // may still be unwinding (in a long tool call, say), and the stale-run sweep
  // ends the stream of a cancelled run only once its beats stop.
  const heartbeat = setInterval(() => {
    db.update(runs)
      .set({ heartbeatAt: sql`now()` })
      .where(and(eq(runs.id, ctx.runId), eq(runs.orgId, orgId)))
      .catch((err: unknown) => console.error(`[zidane-run] Heartbeat failed for run ${ctx.runId}:`, err));
  }, RUN_HEARTBEAT_MS);

  // Captured once the run's org is known (from the claim) and before any tool
  // runs. Neither this nor the queue update throws, so the heartbeat's
  // clearInterval (the finally below) is always reached.
  if (ctx.dashboardId) {
    try {
      preRunDashboardFingerprint = await computeDashboardFingerprint(ctx.dashboardId, orgId);
      preRunDashboardSnapshot = await buildDashboardSnapshot(ctx.dashboardId, orgId);
    } catch (err) {
      console.error('[zidane-run] Failed to capture pre-run dashboard state:', err);
    }
  }
  await emitQueueUpdate(ctx.sessionId);
  // Set once the org config is read (below); closed in the finally.
  let runConnections: RunConnections | undefined;
  // The MCP server sessions the run's tool calls open; closed in the finally, however the run ends.
  const mcpSessions = new McpRunSessions();

  // Everything past the claim is guarded: the setup below (memory retrieval,
  // provider build, tool/prompt wiring) and the post-run persistence both make
  // network/DB calls that can throw transiently, and a throw here used to escape
  // to the caller's bare `.catch()` and strand the run in 'running'. failRun in
  // the catch guarantees a terminal status no matter where the failure lands.
  try {
    // Provider (org config llm section, else env for the deployment's org)
    // resolved once per run, first and inside the try: a bad stored config or
    // an org with no LLM set up fails the run cleanly (failRun: a message the
    // chat shows, and the session's queue moves on) before any other setup.
    const llm = await getLlmProviderConfig(orgId);
    // Mode prompts render from the org config resolved for this run, not at
    // import, so a saved config applies without a restart. It renders into the
    // mode prompt (the frozen base), not a per-run section: the same config gives
    // the same base digest, so frozen sessions keep their snapshot, and a config
    // change is a new base, recaptured like a deploy.
    const orgConfig = await getPromptConfig(orgId);
    // The connections picked in the composer's Sources limit chat, paper, dashboard and builder runs
    // (the mode branches below): widgets and app queries test-run on the picked connection's client.
    // Certification reviews (their pre-audit runs on the run's default Snowflake client), drill-downs and saved
    // workflows keep every connection.
    const picked = !(ctx.isCertificationReview && ctx.dashboardId) && (ctx.isBuilder || (!ctx.isDashboardDrilldown && (ctx.dashboardId || ctx.paperId || !ctx.workflowId)))
      ? ctx.connectionIds
      : undefined;
    // Stops the run (Stop, MAX_RUNTIME_MS, below); before the connections, so a login they wait on stops with it.
    const abortController = new AbortController();
    // The connections the SQL tools reach, from the same config as the prompt and tool text (W.9).
    // Queries run as the service user (warehouse.runAs), so the run's user stands in for the owner.
    runConnections = loadRunConnections({ purpose: 'agent-run', orgId, requesterId: ctx.userId, ownerId: ctx.userId }, orgConfig?.org, ctx.snowflakeConn, { picked, signal: abortController.signal });
    // Whether the prompt's catalog defaults may come from the deployment's env,
    // as getCatalogScope(orgId) decides for the tools that run its SQL.
    const deploymentEnv = usesDeploymentSettings(orgId);
    // The connectors this run gets, and their settings. The enabled ones'
    // tools and prompt text go in, so turning one on or off is a new base
    // digest too.
    const connectors = await loadConnectorSetup(orgId);
    // Tool / system prompt selection
    // The prompt of the runs picks limit: the org as a limited conversation sees it, so it names only the picked connections.
    const chatConfig = withPickedConnections(orgConfig, picked);
    let activeSystemPrompt: string = analyticsSystemPrompt(chatConfig, connectors.enabled, deploymentEnv);
    // Per-run text (dashboard state, review brief, open workflow, participants),
    // kept apart from the mode prompt so the mode prompt stays cached.
    const sections: PromptSection[] = [];
    // Which prompt this session's runs freeze (prompt-freeze.ts), or null for
    // runs that start without history: freezing their prompt saves nothing.
    let freezeMode: string | null = 'analytics';
    let anthropicTools = await getAllTools(connectors.enabled);
    let includeMemoryTool = false;
    // Sub-agents wherever the prompt carries subagentsSection (chat, drill-down,
    // dashboard builder). Children only get read-only tools (buildSubagentToolMap),
    // so a dashboard child can explore but never write a widget. The workflow
    // builder has no analysis to delegate.
    let includeSpawnTool = false;
    // ask_user (stop and ask with a clickable card) in the modes whose prompt
    // carries the requirements check: chat, drill-down, dashboard and builder.
    // Off for reviews, loop fixes and saved workflows (their own prompts), and
    // on surfaces with no one to click (MCP, Slack).
    let includeAskUserTool = false;
    // create_scheduled_query (offer an alert on a drop-off) in plain chat only,
    // and only where ask_user is too: its confirmation is an ask_user answer.
    let includeScheduledQueryTool = false;
    // propose_config_edit (an org knowledge edit for an admin to review) in
    // plain web chat only, and only for an admin of the run's org: never MCP,
    // Slack, evals, saved workflows, certification or sub-agents.
    let includeConfigProposalTool = false;
    // Plain chat, before the surface and flag checks (resolveStoryBlocks).
    let plainChat = false;
    // A saved workflow's own prompt: the connections its SQL tools reach aren't in it.
    let savedWorkflowPrompt = false;
    // Set in certification review mode; the reviewer's reply carries it so the
    // chat renders the review card under it.
    let certificationReviewId: string | null = null;

    // The connection the run's SQL tools run on, as selected with its client: the SQL the run saves records it (W.8).
    // A limited run's is its own default (the first picked when the org's isn't), not the org's client.
    const runConnectionId = (runConnections.limited ? runConnections.defaultConnection?.id : undefined) ?? ctx.snowflakeConn?.connectionId ?? runConnections.defaultConnection?.id;

    // The monitor and review branches go first so no other mode flag on the
    // session can route them to a prompt with memory or the full tool set.
    // A monitor run has nobody to answer: every include flag stays
    // false, plainChat too (no runtime connector tools), and nothing is frozen.
    if (ctx.monitor) {
      activeSystemPrompt = monitorSystemPrompt(chatConfig, connectors.enabled, deploymentEnv);
      anthropicTools = getMonitorTools(connectors.enabled);
      freezeMode = null;
    } else if (ctx.isCertificationReview && ctx.dashboardId) {
      // The review row is created with the run (POST /api/dashboards/[id]/certify).
      const [review] = await db
        .select({ id: dashboardCertificationReviews.id })
        .from(dashboardCertificationReviews)
        .where(and(eq(dashboardCertificationReviews.runId, ctx.runId), eq(dashboardCertificationReviews.dashboardId, ctx.dashboardId)));
      if (!review) throw new Error('No certification review is open for this run.');
      certificationReviewId = review.id;
      // The hash is pinned here, not when Certify was clicked: a review queued
      // behind a fix run must vouch for the dashboard as the fix left it, or
      // every queued review would come back "changed while it was reviewed".
      // Taken before the pre-audit so an edit during it still counts as a change.
      const contentHash = await computeCertificationContentHash(ctx.dashboardId, orgId);
      const preAudit = await buildCertificationPreAudit(ctx.dashboardId, ctx.snowflakeConn, orgId, { userId: ctx.userId, runId: ctx.runId, connectionId: runConnectionId }, runConnections);
      // Through the run's dashboard, in the run's org: the review has no org_id of its own.
      const saved = await updateReviewOnRunDashboard(review.id, ctx.dashboardId, orgId, {
        preAudit,
        dashboardTitle: await currentDashboardTitle(ctx.dashboardId, orgId),
        ...(contentHash ? { contentHash } : {}),
      });
      if (!saved) throw new Error('No certification review is open for this run.');
      activeSystemPrompt = certificationReviewSystemPrompt(orgConfig, connectors.enabled, deploymentEnv);
      sections.push({
        kind: 'certification_brief',
        label: 'Certification brief',
        text: await buildCertificationBrief(ctx.dashboardId, orgId, preAudit, await loadPriorReviews(ctx.dashboardId)),
      });
      freezeMode = null;
      anthropicTools = getCertificationReviewTools(connectors.enabled);
      includeSpawnTool = true;
    } else if (ctx.isBuilder) {
      activeSystemPrompt = builderSystemPrompt(chatConfig);
      anthropicTools = getBuilderTools(connectors.enabled);
      freezeMode = 'builder';
      includeAskUserTool = true;
      // The workbench has an existing workflow open: tell the builder which
      // one it is editing, since chat history only carries text.
      if (ctx.workflowId) {
        sections.push({
          kind: 'workflow_context',
          label: 'Workflow being edited',
          text: await buildBuilderWorkflowContext(ctx.workflowId, orgId),
        });
      }
    } else if (ctx.isDashboardDrilldown) {
      // Follow-up SQL is in the engine of the connection the drill-down's seed recorded (else its widget's); none: the default's.
      const sourceConnectionId = await loadDrilldownConnectionId(ctx.sessionId, orgId);
      const source = runConnections.list.find((c) => c.id === sourceConnectionId);
      const sourceEngine = source && DIALECTS[source.dialect].label;
      activeSystemPrompt = dashboardDrilldownSystemPrompt(orgConfig, connectors.enabled, deploymentEnv, sourceEngine);
      freezeMode = 'drilldown';
      includeMemoryTool = true;
      includeSpawnTool = true;
      includeAskUserTool = true;
    } else if (ctx.dashboardId) {
      const dashboardState = await loadDashboardState(ctx.dashboardId, orgId);
      // The edited widget's engine: its connection's, else (none recorded, or one the run doesn't have) the default's (a pick's, when the chat is limited to picks).
      const { list } = runConnections;
      const engineOf = (connectionId: string | null) => {
        const connection = list.find((c) => c.id === connectionId);
        return connection ? DIALECTS[connection.dialect].label : warehouseLabel(chatConfig);
      };
      const widgetContext = ctx.widgetId ? await loadWidgetEditContext(ctx.dashboardId, ctx.widgetId, orgId, engineOf) : '';
      activeSystemPrompt = dashboardSystemPrompt(chatConfig, connectors.enabled, deploymentEnv);
      sections.push(
        { kind: 'dashboard_state', label: 'Dashboard state', text: dashboardState },
        { kind: 'widget_context', label: 'Widget being edited', text: widgetContext },
      );
      freezeMode = ctx.isCertificationFix ? null : 'dashboard';
      anthropicTools = ctx.isCertificationFix ? getCertificationFixTools(connectors.enabled) : getDashboardTools(connectors.enabled);
      includeMemoryTool = true;
      includeSpawnTool = true;
      includeAskUserTool = !ctx.isCertificationFix;
    } else if (ctx.paperId) {
      // A paper's side panel: everything plain chat has, plus every paper tool
      // (chat has only read_paper and edit_paper) acting on this paper, and the paper itself in the prompt.
      activeSystemPrompt = `${activeSystemPrompt}\n\n${PAPER_PROMPT_SECTION}`;
      anthropicTools = getPaperTools(connectors.enabled);
      sections.push({ kind: 'paper_state', label: 'Paper', text: await paperStateText(ctx.paperId, orgId) });
      freezeMode = 'paper';
      includeMemoryTool = true;
      includeSpawnTool = true;
      includeAskUserTool = true;
      plainChat = true;
    } else if (ctx.workflowId) {
      const [workflow] = await db
        .select({ systemPrompt: workflows.systemPrompt, allowedTools: workflows.allowedTools })
        .from(workflows)
        .where(and(eq(workflows.id, ctx.workflowId), eq(workflows.orgId, orgId)));
      freezeMode = `workflow:${ctx.workflowId}`;
      if (workflow) {
        activeSystemPrompt = workflow.systemPrompt;
        savedWorkflowPrompt = true;
        const allowedSet = allowedToolSet(workflow.allowedTools);
        anthropicTools = (await getAllTools(connectors.enabled)).filter((t) => allowedSet.has(t.name));
        includeSpawnTool = allowedSet.has('spawn');
        includeMemoryTool = allowedSet.has('memory');
      }
    } else {
      includeMemoryTool = true;
      includeSpawnTool = true;
      includeAskUserTool = true;
      includeScheduledQueryTool = true;
      includeConfigProposalTool = true;
      plainChat = true;
    }
    // Tools a connector lists from its service at run time (Bolt's tools/list): plain chat and a paper's chat, never evals.
    // The connector narrows them by surface (Bolt: read-only, web chat, unless its config allows more).
    if (plainChat && !ctx.dryRunLinear) anthropicTools = [...anthropicTools, ...(await loadRuntimeTools(connectors, orgId, { surface: claimed[0]?.surface }))];
    if (!surfaceAllowsAskUser(claimed[0]?.surface)) includeAskUserTool = false;
    if (!includeAskUserTool) includeScheduledQueryTool = false;
    // Web chat by an admin of the run's org; checked again on every call (tools/config-proposal.ts).
    // dryRunLinear: the eval harness, whatever surface its run row names.
    includeConfigProposalTool = await runGetsConfigProposalTool({
      surface: claimed[0]?.surface,
      plainChat: includeConfigProposalTool,
      evalRun: Boolean(ctx.dryRunLinear),
      userId: ctx.userId,
      orgId,
    });
    // Per run, not in the mode prompt: only the runs with the tool are told about it.
    sections.push({
      kind: 'config_proposals',
      label: 'Proposing org knowledge edits',
      text: includeConfigProposalTool ? chatConfigProposalSection() : '',
    });
    // MCP runs make no paper: the client does, from this session.
    sections.push({ kind: 'mcp_papers', label: 'Papers', text: claimed[0]?.surface === 'mcp' ? mcpPapersSection() : '' });
    // Greenfield: the /memories tool is the only way the user's earlier conversations reach a run
    // (session memory is per session, and a greenfield run's session is new). Sub-agents inherit its absence.
    if (ctx.greenfield) includeMemoryTool = false;
    sections.push({ kind: 'greenfield', label: 'Greenfield', text: ctx.greenfield ? greenfieldSection() : '' });
    // The plan tools go where ask_user goes: top-level interactive runs in chat,
    // drill-down, dashboard and builder, never MCP, Slack, evals or certification.
    const includePlanTools = includeAskUserTool && surfaceAllowsPlanTools(claimed[0]?.surface) && Boolean(ctx.sessionId);
    // The plan rides along on every run, so its purpose and progress survive the
    // history window. A per-run section: once the prompt is frozen it arrives
    // as a context update in the user turn, so the cached prefix is untouched.
    const planAtStart = includePlanTools ? await getPlan(ctx.sessionId, orgId) : null;
    if (includePlanTools) sections.push(planPromptSection(planAtStart));
    // No warehouse configured: no SQL tools, in every mode (sub-agents inherit this list).
    if (!(await isWarehouseConfigured(orgId))) anthropicTools = withoutWarehouseTools(anthropicTools);
    if (!surfaceEditsPapers(claimed[0]?.surface)) anthropicTools = anthropicTools.filter((t) => t.name !== 'edit_paper');
    if (!surfaceSavesChatAsPaper(claimed[0]?.surface)) anthropicTools = anthropicTools.filter((t) => !CHAT_ONLY_PAPER_TOOLS.includes(t.name));
    // With two or more connections the SQL tools take `connection`; one of another engine is named instead of Snowflake.
    // check_data_availability's text says it refuses in a limited run that left the org's default out, unless
    // it checks the first pick, whose own catalog stands in for the default's.
    anthropicTools = withConnectionTools(anthropicTools, runConnections.list, { orgDefaultRefusal: runConnections.orgDefaultRefusal, pickedDefaultCatalog: runConnections.pickedDefaultCatalog });
    // The mode prompts carry the Connections section; a saved workflow's gets it per run, when it has SQL tools.
    if (savedWorkflowPrompt) {
      const sqlTools = anthropicTools.some((t) => connectorForTool(t.name)?.type === 'snowflake');
      sections.push({ kind: 'connections', label: 'Connections', text: sqlTools ? connectionsSection(orgConfig) : '' });
    }
    // Story blocks (KPI tiles, slides, tables, callouts under the reply): only
    // where generate_chart is, since they share its rules and its place in the UI.
    const includeStoryBlocks =
      // A monitor run's report draws them as plain chat does.
      resolveStoryBlocks({ setting: ctx.storyBlocks, plainChat: plainChat || Boolean(ctx.monitor), surface: claimed[0]?.surface }) &&
      anthropicTools.some((t) => t.name === 'generate_chart');
    if (includeStoryBlocks) anthropicTools = withStoryChartTool(anthropicTools);
    // Tool text that names org facts renders from the same config as the prompt.
    anthropicTools = withMetricsDocsDescription(anthropicTools, orgConfig);

    // Multi-player context goes after the mode prompt, never before it: the
    // cache is a prefix match. It's per-session text, so it's a dynamic section.
    // Never in a monitor run: it acts as the owner alone, whatever the caller passes.
    if (!ctx.monitor && ctx.sessionParticipants && ctx.sessionParticipants.length > 1) {
      const participantList = ctx.sessionParticipants
        .map((p) => `- ${p.email} (${p.role.charAt(0).toUpperCase() + p.role.slice(1)})`)
        .join('\n');
      sections.push({
        kind: 'participants',
        label: 'Session participants',
        text: `---\n\nThis is a collaborative analysis session with multiple participants:\n${participantList}\n\nAddress responses to all participants. When individual attribution matters, use their name.`,
      });
    }

    const codemode = resolveCodemodeMode({ env: process.env.AGENT_CODEMODE });
    const codemodeBase = withCodemodeSection(activeSystemPrompt, codemode, ctx.monitor ? 'analysis' : ctx.isBuilder ? 'builder' : 'default');
    const composition: PromptComposition = {
      base: includeStoryBlocks ? `${codemodeBase}\n\n${STORY_PROMPT_SECTION}` : codemodeBase,
      sections,
    };
    const systemPrompt = composeSystemPrompt(composition.base, sections.map((s) => s.text));

    // One frozen prompt per mode, codemode and story blocks, so flipping
    // AGENT_CODEMODE or the user's story setting back keeps the earlier prompt
    // (and its cache) rather than recapturing.
    const freezeKey = freezeMode && ctx.sessionId
      ? `${freezeMode}${codemode === 'only' ? '+codemode' : ''}${includeStoryBlocks ? '+story' : ''}`
      : null;
    const frozen = freezeKey
      ? reusableSnapshot(await loadPromptSnapshot(ctx.sessionId, freezeKey), composition)
      : undefined;

    // ASMR session memory + history
    // A review starts clean: it judges the dashboard's widgets, SQL and titles
    // only, never the session's chat history or memory.
    // A loop fix run is driven by its self-contained instruction, built from
    // the review, not by the conversation around it.
    // A monitor run's message carries the baseline and reports; it acts as the
    // owner on a timer, so other participants' messages stay out.
    const history = ctx.isCertificationReview || ctx.isCertificationFix || ctx.monitor ? [] : ctx.history;
    let memoryContext = '';
    // A paper draft replays its whole history: no older turns to recall.
    if (history.length > 8 && !ctx.isPaperDraft) {
      memoryContext = await retrieveSessionMemory(ctx.sessionId, orgId, ctx.message, {
        userId: ctx.userId,
        runId: ctx.runId,
      });
    }
    // A paper draft's history is the conversation it drafts from: the window would drop its first turns.
    const historyTurns = buildHistoryTurns(history, { whole: Boolean(ctx.paperId && ctx.isPaperDraft) });

    const isMultiPlayer = !ctx.monitor && ctx.sessionParticipants && ctx.sessionParticipants.length > 1;
    const senderName = isMultiPlayer && ctx.senderEmail ? ctx.senderEmail.split('@')[0] : undefined;
    const promptInput = buildPromptParts(
      ctx.message,
      ctx.images,
      ctx.files,
      senderName,
      memoryContext,
      frozen ? contextUpdateText(frozen, composition) : '',
    );

    // Run-level state
    let fullResponse = '';
    // Ids chosen up front so plan steps can link the reply and its charts
    // while the run is still going.
    const outputs = createRunOutputs();
    const { artifacts } = outputs;
    // The newest plan the model has read (see PlanToolsCtx.seen).
    const planSeen: { version?: number } = { version: planAtStart?.version };
    if (includePlanTools) {
      releasePlanLinks = async () => {
        // Only what wasn't saved: a save that broke partway keeps the rest.
        const unsaved = outputs.unsavedLinks();
        if (!unsaved) return;
        const plan = await clearRunLinks(ctx.sessionId, orgId, unsaved);
        if (plan) await emit({ type: 'plan', plan });
      };
    }
    const queryLog = createRunQueryLog();

    const textBufferByTurn: Record<string, string> = {};
    const thinkingBufferByTurn: Record<string, string> = {};
    // Text from the latest turn that also called a tool, kept in case the run
    // ends without an answer turn (see recoverEmptyAnswer).
    let lastToolTurnText: string | null = null;

    let runFailed = false;
    let runErrorMessage = '';
    // Set when the agent called ask_user: the run ends here, successfully,
    // and the reply carries the questions for the card.
    let askedQuestions: PendingQuestions | null = null;

    // parentCallId is read from the spawn scope of whoever calls this: set
    // inside a sub-agent's loop, unset in the main agent's (see tools.ts).
    const onSideEffect = async (effect: ToolSideEffect): Promise<void> => {
      const parentCallId = currentSpawnCallId();
      // Events carry the current tool name, also for a call made by an old one (resolveAliasedToolCall).
      if (effect.type === 'tool_use') {
        await emit({
          type: 'tool_use',
          toolName: canonicalToolName(effect.toolName),
          toolInput: effect.toolInput,
          callId: effect.callId,
          parentCallId,
        });
      } else if (effect.type === 'chart') {
        await emit(outputs.addChart(effect.chart, effect.query ?? null));
      } else if (effect.type === 'block') {
        await emit(outputs.addBlock(effect.block));
      } else if (effect.type === 'tool_result') {
        await emit({
          type: 'tool_result',
          toolName: canonicalToolName(effect.toolName),
          toolResult: effect.toolResult,
          toolIsError: effect.isError,
          callId: effect.callId,
          parentCallId,
        });
      } else if (effect.type === 'plan') {
        await emit({ type: 'plan', plan: effect.plan });
      }
    };

    const toolMap = buildZidaneToolMap(anthropicTools, {
      userId: ctx.userId,
      // From the row, so a queued run started later keeps who started it.
      actingUserId: claimed[0]?.actingUserId ?? undefined,
      runId: ctx.runId,
      orgId,
      connectors,
      dashboardId: ctx.dashboardId,
      paperId: ctx.paperId,
      sessionId: ctx.sessionId,
      appUrl: ctx.appUrl,
      snowflakeConn: ctx.snowflakeConn,
      connectionId: runConnectionId,
      connections: runConnections,
      retiredTables: orgConfig?.semantic?.retiredTables,
      surface: claimed[0]?.surface,
      mcpSessions,
      includeMemoryTool,
      memoryReadOnly: !surfaceWritesMemories(claimed[0]?.surface),
      includeAskUserTool,
      includeScheduledQueryTool,
      includeConfigProposalTool,
      includeRenderBlockTool: includeStoryBlocks,
      ...(includePlanTools && {
        plan: {
          sessionId: ctx.sessionId,
          replyMessageId: outputs.replyMessageId,
          // Charts only: a step's link opens the side panel, which can't draw story blocks.
          artifactIds: () => artifacts.filter((a) => a.type === 'chart').map((a) => a.id),
          seen: planSeen,
        },
      }),
      onSideEffect,
      dryRunLinear: ctx.dryRunLinear,
      queryLog,
    });
    // A sub-agent's alias hooks take the run's signal (abortController, above).
    if (includeSpawnTool) {
      const spawnTool = createSpawnTool({
        ...SUBAGENT_SPAWN_OPTIONS,
        preset: subagentPreset(toolMap, abortController.signal),
      });
      toolMap['spawn'] = wrapSpawnTool({
        ...spawnTool,
        runTask: (input, toolCtx) => withSubagentUsage(() => spawnTool.runTask(input, toolCtx)),
      }, onSideEffect);
    }

    // Session for history resumption (in-memory only — Postgres remains source of truth)
    const session = await createSession({ store: createMemoryStore() });
    if (historyTurns.length > 0) session.setTurns(historyTurns);

    // Resolved per-run (not at module scope) so the eval harness can A/B models
    // across runs in one process. AGENT_MODEL is unset in production, where
    // ctx.model carries the per-run selection (already authorized by
    // /api/chat), rechecked against this run's catalog by runModel.
    // buildAgentProviders sends it to the provider that serves it, as the id
    // that provider takes (the Bedrock id on Bedrock), with its workspace
    // header, and lines up its llm.models[].fallbacks for zidane to fail over to.
    const requestedModel = agentRunModel(ctx.model, llm);
    const { provider, model: runModels, targets } = await buildAgentProviders(llm, requestedModel, { capOpenAi: process.env.AGENT_MAX_TOKENS !== undefined });
    const MODEL = targets[0].model;
    // The model serving the run now: the primary until zidane falls back.
    let servedModel = MODEL;

    const behavior: AgentBehavior = {
      // AGENT_MAX_TOKENS lets the eval harness run cheaper models with lower
      // output caps (e.g. Haiku 4.5 tops out at 64000). Unset in production; 128000
      // is the ceiling for both Opus 5 and Fable 5. On Chat Completions targets
      // (openai, openrouter) the cap is left to the endpoint (buildAgentProviders
      // sends none), per target, so the rest of the chain keeps it.
      maxTokens: Number(process.env.AGENT_MAX_TOKENS ?? 128000),
      // Deliberately no `thinking`: zidane's default level ('off') sends no
      // `thinking` field at all, which is the only shape Fable 5 accepts — an
      // explicit `thinking: {type:'disabled'}` is a 400 there. Both Opus 5 and
      // Fable 5 think adaptively by default, so omitting it loses nothing.
      // Setting a level here would break Fable runs.
      maxTurns: 200,
      cache: true,
      // zidane's default (3 attempts, ≤1s/≤2s full-jitter backoff) gives up on a
      // 529 overloaded_error within seconds — too short to ride out a capacity
      // event, which surfaced as runs failing with "Overloaded". This waits
      // ~30s expected (≤60s) across attempts, on top of the SDK's own 2
      // pre-stream retries. Retries only fire while nothing (text or thinking)
      // has streamed in the turn, so they can't duplicate output — an overload
      // after partial output still fails the run.
      retry: { maxAttempts: 6, initialDelayMs: 2000, maxDelayMs: 30000 },
      codemode: codemodeBehavior(codemode),
      // ask_user ends the run by throwing; let it out of the loop (to the
      // catch below) instead of becoming a model-visible tool error.
      shouldRethrowToolError: (err) => isAskUserSuspend(err),
    };

    const transcript = captureTranscript(ctx.onTranscript, ctx.runId);

    const usageBase = { userId: ctx.userId, runId: ctx.runId, orgId };
    const agent = createAgent({
      provider: Array.isArray(provider)
        ? provider.map((p) => accountInterruptedUsage(p, usageBase))
        : accountInterruptedUsage(provider, usageBase),
      system: systemPrompt,
      tools: toolMap,
      behavior,
      session,
    });

    const runtimeTimer = setTimeout(() => {
      runErrorMessage = 'Run exceeded maximum runtime of 1 hour';
      abortController.abort();
    }, MAX_RUNTIME_MS);

    // Poll for cancellation from the DB (the cancel endpoint sets runs.status = 'cancelled'),
    // and stop the same way when the org is suspended or deleted, the
    // conversation deleted (its run row with it), or the stale-run sweep
    // failed the run, mid-run: the
    // abort lands at the agent's next step and the run is failed (failRun), so
    // its partial answer is not saved.
    const cancelPoll = setInterval(async () => {
      try {
        const reason = await runStopReason(ctx.runId, orgId);
        if (reason === 'org_inactive') runErrorMessage = ORG_INACTIVE_RUN_ERROR;
        if (reason === 'deleted') runErrorMessage = DELETED_RUN_ERROR;
        if (reason === 'swept') runErrorMessage = SWEPT_RUN_ERROR;
        if (reason) abortController.abort();
      } catch {
        // ignore
      }
    }, 2000);

    // Steering: messages sent into this run while it executes (see
    // run-steering.ts). Claimed from the DB on the same 2s cadence as cancel and
    // handed to agent.steer(), which injects them at the next turn boundary.
    // Certification runs judge the dashboard on their own and aren't steerable;
    // nor are monitor runs, which nobody is watching.
    const steerable = !ctx.isCertificationReview && !ctx.isCertificationFix && !ctx.monitor;
    const steerTracker = createSteerTracker();
    const steersById = new Map<string, { content: string; senderEmail?: string }>();
    let steerPollInFlight: Promise<void> = Promise.resolve();
    // Steers the agent was never handed (steer() refused: the run is ending)
    // or that aren't the starter's. Released to 'pending' in `finally`, never
    // here, so a failed write can't strand one in 'delivered'.
    const steersToRelease: string[] = [];
    const runActingUserId = claimed[0]?.actingUserId ?? null;
    const pollSteers = async (): Promise<void> => {
      const claimed = await claimPendingSteers(ctx.runId, ctx.sessionId);
      for (const steer of claimed) {
        // Only the run's starter may steer it (the steer route enforces this):
        // its tools act as them, and its audit events name its acting user, so
        // the real sender must match too. Anything else is settled
        // at run end as a queued run of its sender's own.
        if (steer.createdByUserId !== ctx.userId || steer.actingUserId !== runActingUserId) {
          steersToRelease.push(steer.id);
          continue;
        }
        const text = formatSteerText(steer.content, ctx.senderEmail?.split('@')[0]);
        steersById.set(steer.id, { content: steer.content, senderEmail: ctx.senderEmail });
        steerTracker.add(steer.id, text);
        if (!agent.steer(text)) {
          steerTracker.markInjected(text);
          steersToRelease.push(steer.id);
        }
      }
    };
    const steerPoll = steerable
      ? setInterval(() => {
          steerPollInFlight = steerPollInFlight
            .then(pollSteers)
            .catch((err) => console.error(`[zidane-run] Steer poll failed for run ${ctx.runId}:`, err));
        }, 2000)
      : null;

    try {
      await agent.run({
        prompt: promptInput,
        model: runModels,
        signal: abortController.signal,
        systemFreeze: freezeKey
          ? {
              ...(frozen && { system: (_fresh, sdkSections) => frozenSystemFor(frozen, sdkSections) }),
              onCapture: async (fresh, sdkSections) => {
                // Bookkeeping: without it the next run captures again.
                try {
                  await savePromptSnapshot(ctx.sessionId, freezeKey, {
                    system: fresh,
                    digests: snapshotDigests(composition, sdkSections),
                  });
                } catch (err) {
                  console.error(`[zidane-run] Failed to save the prompt snapshot for run ${ctx.runId}:`, err);
                }
              },
            }
          : undefined,
        hooks: {
          // Records provider errors for /usage. Keep it first, and don't add inline
          // stream:retry / stream:error / context:overflow / child:stream:* keys below:
          // a later key with the same name silently replaces it.
          ...inferenceErrorHooks({ runId: ctx.runId, model: MODEL }),
          // A turn failed terminally on its provider and zidane moved to the next
          // llm.models[].fallbacks target, where the run stays.
          'model:fallback': (hctx) => {
            servedModel = hctx.to.model;
            console.warn(`[zidane-run] Run ${ctx.runId} fell back from ${hctx.from.provider} ${hctx.from.model} to ${hctx.to.provider} ${hctx.to.model}: ${hctx.err.message}`);
          },
          'turn:before': (hctx) => {
            transcript?.request(hctx.options);
          },
          // 'tool:unknown' and 'tool:gate': calls by an old tool name. Don't add either key inline below.
          ...toolAliasHooks(toolMap, abortController.signal),
          'tool:before': async (hctx) => {
            // A script is not a step of its own: the calls it makes are, and
            // they fire this hook too (hctx.parentToolCallId set).
            if (hctx.name === 'codemode') return;
            await onSideEffect({
              type: 'tool_use',
              toolName: hctx.displayName,
              toolInput: hctx.input,
              callId: hctx.callId,
            });
          },
          // Sub-agent events bubble up as child:*. The parent's tool:before
          // doesn't fire for a child's calls, but their tool_result events do
          // (the executors are shared), so announce the call here to keep the
          // UI's use/result pairs intact.
          'child:tool:before': async (hctx) => {
            if (hctx.name === 'codemode') return;
            await onSideEffect({
              type: 'tool_use',
              toolName: hctx.displayName,
              toolInput: hctx.input,
              callId: hctx.callId,
            });
          },
          'child:turn:after': async (hctx) => {
            // Before the await: zidane fires child:* hooks without awaiting them, so a turn recorded after
            // it could miss the transcript handed over on cancel, or land out of order with a sibling's.
            transcript?.childTurn(hctx.childId, hctx.depth, hctx.message);
            await recordClaudeCall({
              userId: ctx.userId,
              runId: ctx.runId,
              orgId,
              source: 'subagent',
              model: servedModel,
              usage: {
                input_tokens: hctx.usage.input ?? 0,
                output_tokens: hctx.usage.output ?? 0,
                cache_creation_input_tokens: hctx.usage.cacheCreation ?? 0,
                cache_read_input_tokens: hctx.usage.cacheRead ?? 0,
              },
            });
          },
          'spawn:error': (hctx) => {
            console.error(`[zidane-run] Sub-agent ${hctx.id} failed in run ${ctx.runId}:`, hctx.error);
          },
          'steer:inject': async (hctx) => {
            const messageId = steerTracker.markInjected(hctx.message);
            if (!messageId) return; // zidane's own nudges (max-turns warning etc.)
            const steer = steersById.get(messageId);
            // A user's plan edit carries the plan it made: the model has now read it.
            const steeredPlan = steer ? planVersionInSteer(steer.content) : null;
            if (steeredPlan !== null) planSeen.version = Math.max(planSeen.version ?? 0, steeredPlan);
            // zidane awaits this hook inside its loop: a throw here would fail
            // the whole analysis over bookkeeping. The agent already has the text.
            try {
              await setSteerStatus([messageId], ctx.sessionId, 'injected');
              await emit({ type: 'steer', messageId, content: steer?.content, senderEmail: steer?.senderEmail });
            } catch (err) {
              console.error(`[zidane-run] Failed to record steer ${messageId} for run ${ctx.runId}:`, err);
            }
          },
          'stream:text': (hctx) => {
            textBufferByTurn[hctx.turnId] = (textBufferByTurn[hctx.turnId] ?? '') + hctx.delta;
          },
          'stream:thinking': (hctx) => {
            thinkingBufferByTurn[hctx.turnId] = (thinkingBufferByTurn[hctx.turnId] ?? '') + hctx.delta;
          },
          'turn:after': async (hctx) => {
            // Persist this turn's usage atomically. Awaited (not voided) so the
            // recorder transaction commits before agent.run() resolves and the
            // run is marked status='completed' downstream. See run-manager.ts for
            // the matching SDK-loop pattern. Zidane's hctx.usage uses normalized
            // camelCase names, so we remap them to the Anthropic-shaped object
            // the recorder accepts.
            await recordClaudeCall({
              userId: ctx.userId,
              runId: ctx.runId,
              orgId,
              source: 'main',
              model: servedModel,
              usage: {
                input_tokens: hctx.usage.input ?? 0,
                output_tokens: hctx.usage.output ?? 0,
                cache_creation_input_tokens: hctx.usage.cacheCreation ?? 0,
                cache_read_input_tokens: hctx.usage.cacheRead ?? 0,
              },
            });

            const thinkingText = thinkingBufferByTurn[hctx.turnId];
            if (thinkingText) {
              await emit({ type: 'thinking', content: thinkingText });
              delete thinkingBufferByTurn[hctx.turnId];
            }

            const text = textBufferByTurn[hctx.turnId];
            if (text) {
              if (hctx.usage.finishReason === 'stop') {
                // A steer can arrive after the model's final answer, which makes
                // the run continue and answer again — keep both, separated.
                const deduped = deduplicateText(text);
                const piece = fullResponse ? `\n\n${deduped}` : deduped;
                fullResponse += piece;
                await emit({ type: 'text', content: piece });
              } else {
                await emit({ type: 'thinking', content: text });
                lastToolTurnText = text;
              }
              delete textBufferByTurn[hctx.turnId];
            }

            // A safety classifier declined the request (Anthropic returns HTTP 200
            // with stop_reason 'refusal', which zidane maps to 'content-filter').
            // Fable 5 runs stricter cyber/bio classifiers than Opus and can trip
            // on benign adjacent work, and a refusal carries no text — without
            // this the run would complete with an empty assistant message.
            if (hctx.usage.finishReason === 'content-filter' && !text) {
              // A model other than the default can be switched back to it.
              const declinedBy = requestedModel === llm.defaultModel ? undefined : llm.models.find((m) => m.id === requestedModel);
              const defaultLabel = llm.models.find((m) => m.id === llm.defaultModel)?.label ?? llm.defaultModel;
              await emit({
                type: 'error',
                error:
                  `${declinedBy ? declinedBy.label : 'The model'} declined this ` +
                  `request (safety classifier).` +
                  (declinedBy
                    ? ` Switch the model to ${defaultLabel} and try again.`
                    : ' Try rephrasing it.'),
              });
            }
          },
        },
      });
    } catch (err) {
      if (err instanceof AskUserSuspend) {
        askedQuestions = { id: err.callId, asked_at: new Date().toISOString(), auto_accept_ms: resolveAutoAcceptMs(), ...err.questions };
      } else if (err instanceof AgentAbortedError) {
        // Cancellation or timeout — runErrorMessage may already be set
        if (!runErrorMessage) {
          runErrorMessage = CANCELLED_RUN_ERROR;
        }
        runFailed = true;
      } else {
        runFailed = true;
        runErrorMessage = err instanceof Error ? err.message : 'An error occurred';
      }
    } finally {
      clearTimeout(runtimeTimer);
      clearInterval(cancelPoll);
      if (steerPoll) clearInterval(steerPoll);
      // Let a claim in progress finish, then hand back anything the agent never
      // received (it raced the run's last boundary) for end-of-run settling.
      try {
        await steerPollInFlight;
        await setSteerStatus([...steerTracker.drainOutstanding(), ...steersToRelease], ctx.sessionId, 'pending');
      } catch (steerErr) {
        console.error(`[zidane-run] Failed to release unseen steers for run ${ctx.runId}:`, steerErr);
      }
      transcript?.handOver({ turns: session.turns, requestedModel, provider: targets[0].provider });
      // Guard teardown: a throw from destroy() here would propagate to the outer
      // catch and mask the inner catch's decision — reporting destroy()'s error
      // instead of the real failure reason, or discarding an already-generated
      // successful response before it's persisted below.
      try {
        await agent.destroy();
      } catch (destroyErr) {
        console.error(`[zidane-run] Failed to destroy agent for run ${ctx.runId}:`, destroyErr);
      }
    }

    if (runFailed) {
      await failRun(runErrorMessage, orgId);
      return;
    }

    if (askedQuestions) {
      // The agent's words before the call (emitted as thinking, since that turn
      // called a tool), then a plain-text copy of the questions the next run
      // reads back. Unanswered text from an earlier turn of this run is kept.
      const intro = [fullResponse, Object.values(textBufferByTurn).join(''), lastToolTurnText ?? '']
        .map((t) => t.trim())
        .find(Boolean);
      // Dedupe only the agent's words: option lists legitimately repeat lines.
      fullResponse = composeAskUserContent(intro ? deduplicateAskIntro(intro) : intro, askedQuestions);
      await emit({ type: 'questions', questions: askedQuestions });
      await emit({ type: 'text', content: fullResponse });
    }

    const recovered = askedQuestions ? null : recoverEmptyAnswer(fullResponse, lastToolTurnText);
    if (recovered) {
      fullResponse = deduplicateText(recovered);
      await emit({ type: 'text', content: fullResponse });
    }

    // Persist assistant message + artifacts
    let savedMessageId: string | null = null;
    // What the reply's Download CSV posts: the connection its SQL ran on, from run_sql's results.
    // null (several) is recorded too: absent, the download takes it for a reply from before #657.
    const replyConnectionId = queryLog.connection(runConnectionId);
    if (certificationReviewId) {
      await markReviewIncompleteIfRunning(ctx.runId, 'The review ended without submitting a result. Run it again.');
      // The card is the review's output, so the reply is saved even when the
      // model wrote no text around it.
      if (!fullResponse) fullResponse = 'Certification review finished.';
    }
    // Ran on several: each statement the reply shows names its own, so its Download CSV posts where it ran.
    const statementConnections = replyConnectionId === null ? queryLog.statementConnections(runConnectionId, extractSQLQueries(fullResponse)) : [];
    // And the answer's Sources line: every connection it ran SQL on, with how many statements. Two or more only.
    const querySources = replyConnectionId === null ? queryLog.sources(runConnectionId) : [];
    const hasSources = querySources.length > 1;
    if (ctx.sessionId && fullResponse) {
      const metadata: Record<string, unknown> = {};
      if (certificationReviewId) metadata.certification_review_id = certificationReviewId;
      if (askedQuestions) metadata.pending_questions = askedQuestions;
      if (artifacts.length > 0) metadata.artifacts = artifacts.map(toMessageArtifact);
      if (toolActivities.length > 0) metadata.toolActivities = finalizeToolActivities(toolActivities);
      if (replyConnectionId !== undefined) metadata.connection_id = replyConnectionId;
      if (statementConnections.length > 0) metadata.statement_connections = statementConnections;
      if (hasSources) metadata.query_sources = querySources;
      savedMessageId = await outputs.save(ctx.sessionId, fullResponse, Object.keys(metadata).length > 0 ? metadata : null, {
        reply: (row) => db.insert(messagesTable).values(row),
        artifact: (row) => db.insert(artifactsTable).values(row),
      });

      // A monitor run never extracts, whatever surface its row was claimed under.
      if (surfaceWritesMemories(claimed[0]?.surface) && !ctx.monitor) {
        void extractSessionMemory(ctx.sessionId, orgId, savedMessageId, ctx.message, fullResponse, {
          userId: ctx.userId,
          runId: ctx.runId,
        });
      }
    } else {
      // No answer, so no reply or charts saved: steps must not link to them.
      await releasePlanLinksSafe();
    }

    if (ctx.sessionId) {
      await db
        .update(sessions)
        .set({ updatedAt: new Date() })
        .where(and(eq(sessions.id, ctx.sessionId), eq(sessions.orgId, orgId)));
    }

    // Dashboard version-control snapshot diff
    if (ctx.dashboardId) {
      try {
        const postFingerprint = await computeDashboardFingerprint(ctx.dashboardId, orgId);
        if (!fingerprintsEqual(preRunDashboardFingerprint, postFingerprint)) {
          await createDashboardVersion({
            dashboardId: ctx.dashboardId,
            orgId,
            authorKind: 'agent',
            authorUserId: ctx.userId,
            runId: ctx.runId,
            triggerMessageId: savedMessageId,
            previousSnapshot: preRunDashboardSnapshot,
          });
          await revokeCertificationIfChangedSafe(ctx.dashboardId, orgId);
        }
      } catch (err) {
        console.error('[zidane-run] Failed to write dashboard version:', err);
      }
    }

    await savePaperVersions(orgId);

    // As in failRun: a cancel may have ended the stream already.
    if (!(await runStreamEnded(ctx.runId))) {
      await emit({
        type: 'done',
        content: ctx.sessionId,
        ...(savedMessageId && {
          replyId: savedMessageId,
          ...(replyConnectionId !== undefined && { connectionId: replyConnectionId }),
          ...(statementConnections.length > 0 && { statementConnections }),
          ...(hasSources && { querySources }),
        }),
      });
    }

    // Token fields are NOT written here — recordClaudeCall() in the turn:after
    // hook already incremented them atomically per turn, as did any auxiliary
    // calls (memory_retriever, review_analysis, etc.). Writing tokens here
    // would overwrite those contributions.
    const completed = await db
      .update(runs)
      .set({ status: 'completed', completedAt: new Date() })
      .where(and(eq(runs.id, ctx.runId), eq(runs.orgId, orgId), notInArray(runs.status, ['cancelled', 'failed'])))
      .returning({ id: runs.id });
    const swept = completed.length === 0 && (await sweptBeforeHandOff(ctx.runId, orgId));
    void notifyRunComplete(ctx.runId);
    void postQueuedSlackReply(ctx.runId, orgId, { replyId: savedMessageId });
    await settleSteersAfterRun(ctx.runId, ctx.sessionId, orgId);
    await emitQueueUpdate(ctx.sessionId);
    // Before the queue moves on: the loop's next step must see a message the
    // owner queued meanwhile (which ends the loop) rather than race it.
    const loopStepStarted = ctx.isCertificationReview || ctx.isCertificationFix
      ? await continueCertificationLoop(ctx.runId, ctx.sessionId, orgId)
      : false;
    // A step the loop just started holds the slot; anything queued meanwhile
    // starts when that step completes.
    if (!loopStepStarted && !swept) await startNextQueuedRun(ctx.sessionId, orgId);

    void startTime; // kept for parity with run-manager; could trace later
  } catch (err) {
    // Any throw after the run was claimed lands here — setup, persistence, or
    // the final status write. Without this the run would stay 'running' forever.
    const message = err instanceof Error ? err.message : 'An error occurred';
    console.error(`[zidane-run] Run ${ctx.runId} failed after claim:`, err);
    await failRun(message, orgId);
  } finally {
    clearInterval(heartbeat);
    // The clients this run opened on other engines; Snowflake's pooled logins stay.
    void runConnections?.close();
    void mcpSessions.close();
  }
}

// After the terminal status write, before the queue moves on: steers the agent
// never received become queued runs, unless the run was cancelled or its org is
// no longer active (they would only be refused at their claim). Ordered after
// the status write so the steer endpoint's own re-check covers anything that
// lands later. Self-guarding: must not flip a completed run to failed.
async function settleSteersAfterRun(runId: string, sessionId: string, orgId: string): Promise<void> {
  try {
    const [row] = await db
      .select({ status: runs.status, orgActive: sql<boolean>`${orgActiveCondition(runs.orgId)}` })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
    const discard = row?.status === 'cancelled' || (row !== undefined && !row.orgActive);
    await settlePendingSteers(runId, sessionId, discard ? 'discard' : 'requeue', orgId);
  } catch (err) {
    console.error(`[zidane-run] Failed to settle steers for run ${runId}:`, err);
  }
}

// Whether a run its own process is ending was already 'failed': only the
// stale-run sweep fails a run behind its process's back, and it has started the
// session's next queued run itself (run-cleanup.ts), so a second start here
// would run alongside it. A cancelled run still hands off: the cancel route
// leaves a live run's queue to its process.
async function sweptBeforeHandOff(runId: string, orgId: string): Promise<boolean> {
  const [row] = await db.select({ status: runs.status }).from(runs).where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  return row?.status === 'failed';
}

// Fire-and-forget queue nudge over SSE. Self-guarding on purpose: this runs at
// points that are past the run's claim but outside (or after) the main try —
// e.g. right after the claim and right after status='completed' commits. A
// transient connect/notify failure here must never escape to strand the run in
// 'running', nor bubble into the outer catch and flip an already-completed run
// to 'failed'. The notification is cosmetic; losing one is harmless.
async function emitQueueUpdate(sessionId: string): Promise<void> {
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query(`SELECT pg_notify('session_events', $1)`, [`${sessionId}:__queue__:0`]);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[zidane-run] Failed to emit queue update for session %s:', sessionId, err);
  }
}

// Holding the session's slot, as admitRun counts it.
async function sessionHasRunningRun(sessionId: string, orgId: string): Promise<boolean> {
  const [running] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.sessionId, sessionId), eq(runs.orgId, orgId), eq(runs.status, 'running')))
    .limit(1);
  return Boolean(running);
}

// `orgId` is the org of the run that just ended: the session's, so its queue's too.
export async function startNextQueuedRun(sessionId: string, orgId: string): Promise<void> {
  try {
    // Another consumer may have started the next run already (a Stop that took
    // this run's runner for dead, say); the queue then waits for that run.
    // The claim enforces it too; this skips the history and warehouse work.
    if (await sessionHasRunningRun(sessionId, orgId)) return;
    const [queuedRun] = await db
      .select({
        id: runs.id,
        userId: runs.userId,
        messageId: runs.messageId,
        dashboardId: runs.dashboardId,
        workflowId: runs.workflowId,
        paperId: runs.paperId,
        surface: runs.surface,
      })
      .from(runs)
      .where(and(eq(runs.sessionId, sessionId), eq(runs.orgId, orgId), eq(runs.status, 'queued')))
      .orderBy(asc(runs.createdAt))
      .limit(1);
    if (!queuedRun || !queuedRun.messageId) return;

    // Admission grants may have been revoked while another run held the slot.
    // Check before reading history or connecting to the warehouse as the sender.
    // Slack replies never get a session_members row; Slack admission (workspace/domain checks) was enforced
    // when the reply was accepted, so the session role is not required, as on an idle thread.
    const access = queuedRun.surface === 'slack' ? null : await getSessionAccess(sessionId, queuedRun.userId, orgId);
    const targetDenial = await checkRunTargetAccess({
      sessionId,
      dashboardId: queuedRun.dashboardId ?? undefined,
      workflowId: queuedRun.workflowId ?? undefined,
      paperId: queuedRun.paperId ?? undefined,
    }, queuedRun.userId, orgId);
    // Session grants outlive disabling and org removal, so the sender must still be an enabled member.
    const [sender] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, queuedRun.userId));
    const orgAccess = sender?.email ? await getOrgAccess(sender.email, orgId, { fresh: true }) : null;
    if ((queuedRun.surface !== 'slack' && (!access?.role || access.role === 'viewer')) || targetDenial || !orgAccess || orgAccess.disabled) {
      const error = 'Run access was revoked while queued';
      const failed = await db.update(runs)
        .set({ status: 'failed', error, completedAt: new Date() })
        .where(and(eq(runs.id, queuedRun.id), eq(runs.orgId, orgId), eq(runs.status, 'queued')))
        .returning({ id: runs.id });
      // A concurrent consumer may have claimed or cancelled it since the read.
      if (failed.length === 0) return;
      try {
        await endRunStream(queuedRun.id, sessionId, error);
      } finally {
        try {
          await settlePendingSteers(queuedRun.id, sessionId, 'discard', orgId);
        } finally {
          await emitQueueUpdate(sessionId);
          await startNextQueuedRun(sessionId, orgId);
        }
      }
      return;
    }

    const [msg] = await db
      .select({ content: messagesTable.content, metadata: messagesTable.metadata, createdByUserId: messagesTable.createdByUserId })
      .from(messagesTable)
      .where(eq(messagesTable.id, queuedRun.messageId));
    if (!msg) return;

    const [session] = await db
      .select({ userId: sessions.userId, isBuilder: sessions.isBuilder })
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));
    if (!session) return;

    const historyMessages = await db
      .select({ id: messagesTable.id, role: messagesTable.role, content: messagesTable.content, metadata: messagesTable.metadata })
      .from(messagesTable)
      .where(eq(messagesTable.sessionId, sessionId))
      .orderBy(asc(messagesTable.createdAt));

    const isDashboardDrilldown = Boolean(getDrilldownSourceFromMetadata(historyMessages[0]?.metadata));

    // By id: a short message ("yes") can repeat earlier text, and matching on
    // content would cut the history off at the earlier copy.
    const history = historyBefore(historyMessages, queuedRun.messageId);

    // A suspended or deleted org's run is refused at its claim; no warehouse connection for it.
    const snowflakeConn = (await isOrgActive(orgId))
      ? await resolveRunClient({ purpose: 'agent-run', orgId, requesterId: queuedRun.userId, ownerId: session.userId })
      : null;

    let senderEmail: string | undefined;
    if (queuedRun.userId) {
      const [senderProfile] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, queuedRun.userId));
      senderEmail = senderProfile?.email ?? undefined;
    }

    const members = await db
      .select({ email: profiles.email, role: sessionMembers.role })
      .from(sessionMembers)
      .innerJoin(profiles, eq(sessionMembers.userId, profiles.id))
      .where(eq(sessionMembers.sessionId, sessionId));

    await emitQueueUpdate(sessionId);

    // Route the queued run back through executeRun (the single public entry).
    const { executeRun } = await import('../run-manager');
    // Honor the model the sender picked when the message was queued, not the
    // default — otherwise a queued Fable message silently runs on Opus.
    const queuedModel = modelFromMetadata(msg.metadata);
    void executeRun({
      runId: queuedRun.id,
      sessionId,
      userId: queuedRun.userId,
      message: msg.content,
      history,
      snowflakeConn,
      images: (msg.metadata as { images?: ImageAttachment[] } | null)?.images,
      files: (msg.metadata as { files?: FileAttachment[] } | null)?.files,
      senderEmail,
      sessionParticipants: members.map((m) => ({ email: m.email ?? '', role: m.role })),
      isDashboardDrilldown,
      isCertificationReview: (msg.metadata as MessageMetadata | null)?.certification_review === true || undefined,
      isCertificationFix: (msg.metadata as MessageMetadata | null)?.certification_loop?.kind === 'fix' || undefined,
      isPaperDraft: (queuedRun.paperId && (msg.metadata as MessageMetadata | null)?.paper_draft === true) || undefined,
      dashboardId: queuedRun.dashboardId ?? undefined,
      workflowId: queuedRun.workflowId ?? undefined,
      paperId: queuedRun.paperId ?? undefined,
      isBuilder: session.isBuilder || undefined,
      model: queuedModel,
      storyBlocks: storyBlocksFromMetadata(msg.metadata),
      connectionIds: pickedConnectionIdsFromMetadata(msg.metadata),
    }).catch((err) => {
      console.error(`[zidane-run] Unhandled error in queued run ${queuedRun.id}:`, err);
    });
  } catch (err) {
    console.error('[zidane-run] Error starting next queued run:', err);
  }
}
