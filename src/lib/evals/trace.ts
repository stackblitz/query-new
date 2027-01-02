import { db } from '@/lib/db';
import { claudeCalls, runEvents, runs } from '@/lib/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import type { EvalTrace } from './types';
import { ToolCallPairer } from './tool-pairing';

/** Shape of the StreamChunk objects stored verbatim in run_events.data. */
interface EventData {
  type: string;
  content?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
  toolIsError?: boolean;
  callId?: string;
  chart?: unknown;
  block?: unknown;
  error?: string;
}

/**
 * Rebuild an EvalTrace from the persisted event stream of a finished run of
 * `orgId`. Reads the final runs row for status/tokens, run_events ordered by
 * seq, and the run's claude_calls for per-call usage. A run that isn't the
 * org's reads as a failed run with no events. Call it after memory extraction
 * has settled (see evals/harness/driver.ts), or its claude_calls row can be missing.
 */
export async function reconstructTrace(orgId: string, runId: string, durationMs: number): Promise<EvalTrace> {
  const [runRow] = await db
    .select({
      sessionId: runs.sessionId,
      status: runs.status,
      error: runs.error,
      inputTokens: runs.inputTokens,
      outputTokens: runs.outputTokens,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));

  // run_events has no org_id: it is read only once the run is known to be the org's.
  const events = runRow
    ? await db
        .select({ type: runEvents.type, data: runEvents.data })
        .from(runEvents)
        .where(eq(runEvents.runId, runId))
        .orderBy(asc(runEvents.seq))
    : [];

  const pairer = new ToolCallPairer();
  const artifacts: { type: string; data: unknown }[] = [];
  const textParts: string[] = [];
  let error: string | undefined;

  for (const ev of events) {
    const data = (ev.data ?? {}) as EventData;
    switch (ev.type) {
      case 'tool_use':
        pairer.use(data);
        break;
      case 'tool_result':
        pairer.result(data);
        break;
      case 'text':
        if (data.content) textParts.push(data.content);
        break;
      case 'chart':
        artifacts.push({ type: 'chart', data: data.chart });
        break;
      case 'block':
        artifacts.push({ type: 'block', data: data.block });
        break;
      case 'error':
        error = data.error;
        break;
    }
  }

  const calls = await db
    .select({
      model: claudeCalls.model,
      source: claudeCalls.source,
      input: claudeCalls.inputTokens,
      output: claudeCalls.outputTokens,
      cacheWrite: claudeCalls.cacheCreationTokens,
      cacheRead: claudeCalls.cacheReadTokens,
    })
    .from(claudeCalls)
    .where(and(eq(claudeCalls.runId, runId), eq(claudeCalls.orgId, orgId)))
    .orderBy(asc(claudeCalls.createdAt));

  const status = runRow?.status === 'completed' ? 'completed' : 'failed';

  return {
    runId,
    sessionId: runRow?.sessionId ?? '',
    status,
    toolCalls: pairer.calls,
    finalText: textParts.join('\n\n'),
    artifacts,
    tokens: {
      input: runRow?.inputTokens ?? 0,
      output: runRow?.outputTokens ?? 0,
    },
    modelCalls: calls,
    error: error ?? runRow?.error ?? (runRow ? undefined : 'run not found'),
    durationMs,
  };
}
