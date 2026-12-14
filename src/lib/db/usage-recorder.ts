import { db } from '@/lib/db';
import { runCrossOrg } from './org-context';
import { claudeCalls, inferenceErrors, runs } from '@/lib/db/schema';
import { eq, sql } from 'drizzle-orm';
import type { InferenceErrorMeta } from './inference-error-meta';

/**
 * Shape we accept from any Anthropic SDK response.usage object — uses the SDK's
 * canonical snake_case field names. Cache fields are optional because not every
 * model/request returns them.
 */
export interface AnthropicUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/**
 * Source labels for Claude calls. Free-text on the column, but we centralize the
 * known values here so dashboards and queries can rely on a stable set.
 */
export type ClaudeCallSource =
  | 'main' // primary agent turn (either SDK loop or Zidane)
  | 'subagent' // Zidane sub-agent turn spawned by the main agent
  | 'review_analysis' // research.ts review_analysis tool
  | 'deep_research' // research.ts deep_research tool
  | 'memory_retriever' // memory-retriever specialist agents
  | 'memory_extractor' // post-turn memory fact extraction
  | 'route_prompt' // /api/route-prompt classifier (pre-run)
  | 'slack_notification' // scheduled-query Slack summary
  | 'notify_on_complete' // "notify me when done" run-completion DM summary
  | 'time_saved_judge' // nightly conversation scorer for the /usage hours-saved metric
  | 'onboarding_drafter' // admin-started org config draft from warehouse metadata
  | 'eval_judge'; // the LLM judge grading an in-app eval case (src/lib/evals/runner.ts)

export interface RecordClaudeCallParams {
  userId?: string | null;
  runId?: string | null;
  /**
   * The caller's org. A run's own org wins when the run still exists; this one
   * is used for a call without a run, or one whose run was deleted mid-call.
   */
  orgId?: string | null;
  source: ClaudeCallSource;
  model: string;
  usage: AnthropicUsageLike | null | undefined;
}

/**
 * Record a single Anthropic API call against `claude_calls`, and atomically
 * fold its tokens into the parent `runs` row when `runId` is provided. The two
 * writes share a transaction so per-source breakdowns will always sum to the
 * `runs.{input,output,cache_creation,cache_read}_tokens` totals. The call is
 * recorded in the run's org. One without a run (route-prompt, the time-saved
 * judge, Slack summaries, onboarding) is recorded in `orgId`, which those
 * callers pass; without either it lands in the column's default org. If the
 * run was deleted mid-run (its conversation deleted), the call is still
 * recorded, with no run and in `orgId`, so it counts toward the org's budgets.
 * The call keeps its run's surface, which outlives the run.
 *
 * Token tracking must never break the parent operation, so all errors are
 * caught and logged. The caller does not need to handle exceptions.
 */
export async function recordClaudeCall(
  params: RecordClaudeCallParams,
): Promise<void> {
  const input = params.usage?.input_tokens ?? 0;
  const output = params.usage?.output_tokens ?? 0;
  const cacheCreate = params.usage?.cache_creation_input_tokens ?? 0;
  const cacheRead = params.usage?.cache_read_input_tokens ?? 0;

  // Skip totally-empty usage payloads (e.g. classifier short-circuits) to keep
  // the table tight. We still write rows for calls with any non-zero token
  // count because they represent real spend.
  if (input === 0 && output === 0 && cacheCreate === 0 && cacheRead === 0) {
    return;
  }

  try {
    await db.transaction(async (tx) => {
      // The run first: its row says which org the call belongs to.
      const runId = params.runId;
      const [run] = runId
        ? await runCrossOrg('a run\'s org is read from its row', () => tx
            // org-scope: the run's org is read from this row, so it can't filter by it.
            .update(runs)
            .set({
              inputTokens: sql`${runs.inputTokens} + ${input}`,
              outputTokens: sql`${runs.outputTokens} + ${output}`,
              cacheCreationTokens: sql`${runs.cacheCreationTokens} + ${cacheCreate}`,
              cacheReadTokens: sql`${runs.cacheReadTokens} + ${cacheRead}`,
            })
            .where(eq(runs.id, runId))
            .returning({ orgId: runs.orgId, surface: runs.surface }))
        : [];

      await tx.insert(claudeCalls).values({
        orgId: run?.orgId ?? params.orgId ?? undefined,
        userId: params.userId ?? null,
        // The update found no run: it was deleted, and its id would fail the FK.
        runId: run ? runId : null,
        surface: run?.surface ?? null,
        source: params.source,
        model: params.model,
        inputTokens: input,
        outputTokens: output,
        cacheCreationTokens: cacheCreate,
        cacheReadTokens: cacheRead,
      });
    });
  } catch (err) {
    console.error(
      `[usage-recorder] Failed to record Claude call (source=${params.source}, model=${params.model}):`,
      err instanceof Error ? err.message : err,
    );
  }
}

export interface RecordInferenceErrorParams {
  runId: string;
  source: 'main' | 'subagent';
  model: string;
  /** Extracted when the hook fires, so queued rows hold plain fields, not SDK error objects. */
  meta: InferenceErrorMeta;
  attempt: number | null;
  final: boolean;
  /** When the error happened; a backed-up insert queue would otherwise shift it later. */
  createdAt: Date;
}

/**
 * Record one provider error against `inference_errors`. Like recordClaudeCall,
 * logging must never break the run, so failures are only logged.
 */
export async function recordInferenceError(params: RecordInferenceErrorParams): Promise<void> {
  try {
    await db.insert(inferenceErrors).values({
      runId: params.runId,
      source: params.source,
      model: params.model,
      statusCode: params.meta.statusCode,
      errorType: params.meta.errorType,
      message: params.meta.message,
      requestId: params.meta.requestId,
      attempt: params.attempt,
      final: params.final,
      createdAt: params.createdAt,
    });
  } catch (err) {
    console.error(
      `[usage-recorder] Failed to record inference error (source=${params.source}, model=${params.model}):`,
      err instanceof Error ? err.message : err,
    );
  }
}
