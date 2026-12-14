import { and, asc, desc, eq, gt, inArray, lt, lte, sql } from 'drizzle-orm';
import { historyBefore, isNotPlanRevision } from '@/lib/agent/run-steering';
import { db } from '@/lib/db';
import { messages, runEvents, runs, sessions } from '@/lib/db/schema';
import { getSessionAccess } from '@/lib/sessions/access';
import { canonicalToolName, RUN_SQL_TOOL } from '@/lib/agent/tool-names';
import { findKpiCandidates, type RunQuery } from './answer-kpis';
import type { ChatEvalDraft } from './case-draft';
import { EVAL_HISTORY_MAX_TURNS, EVAL_HISTORY_TURN_MAX_CHARS, type EvalHistoryTurn } from './case-schema';

// The server half of "Save as eval": what an answer in chat can
// become as an evals.yaml case. Everything is read through the org: the
// answer's session must be the org's and viewable by the admin, and the run
// must be the org's, before any of its events are read.

export type ChatEvalDraftResult = { kind: 'ok'; draft: ChatEvalDraft } | { kind: 'not-found' } | { kind: 'no-run' };

// The SQL block the agent appends to an answer (MessageBubble's extractSQLQueries reads the same).
const SQL_BLOCK = /<summary>View SQL Query<\/summary>/i;

// A message's created_at, read in SQL: it has microseconds, and the JS Date
// drizzle hands back keeps only milliseconds, so bounding by that Date can
// leave the message itself (or one in the same millisecond) on the wrong side.
const createdAtOf = (id: string) => sql`(select m.created_at from app.messages m where m.id = ${id})`;

interface ToolEvent {
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
  callId?: string;
}

/** The run's run_sql calls (query_snowflake before the rename) that returned rows, in the order they were made. */
export function runQueries(events: { type: string; data: unknown }[]): { queries: RunQuery[]; tools: Set<string> } {
  const calls: { name: string; callId?: string; sql?: string; result?: unknown; done: boolean }[] = [];
  for (const ev of events) {
    const data = (ev.data ?? {}) as ToolEvent;
    if (ev.type === 'tool_use') {
      const input = data.toolInput as { sql?: unknown } | undefined;
      calls.push({ name: canonicalToolName(data.toolName ?? 'unknown'), callId: data.callId, sql: typeof input?.sql === 'string' ? input.sql : undefined, done: false });
    } else if (ev.type === 'tool_result') {
      // By callId: parallel calls finish out of order. Without one, the latest open call of that tool.
      const target = data.callId
        ? calls.find((c) => c.callId === data.callId && !c.done)
        : calls.findLast((c) => c.name === canonicalToolName(data.toolName ?? 'unknown') && !c.done);
      if (target) Object.assign(target, { result: data.toolResult, done: true });
    }
  }
  const queries = calls.flatMap((c): RunQuery[] => {
    if (c.name !== RUN_SQL_TOOL || !c.sql) return [];
    const r = c.result as { columns?: unknown; rows?: unknown; connection?: unknown } | null | undefined;
    if (!r || typeof r !== 'object' || !Array.isArray(r.columns) || !Array.isArray(r.rows)) return [];
    // A run with two or more connections tags each result with the one it ran on (connectors/snowflake.ts tagged).
    const connection = typeof r.connection === 'string' ? { connection: r.connection } : {};
    return [{ sql: c.sql, columns: r.columns.map(String), rows: r.rows as Record<string, unknown>[], ...connection }];
  });
  return { queries, tools: new Set(calls.map((c) => c.name)) };
}

function historyTurn(row: { role: string; content: string }): EvalHistoryTurn[] {
  if (row.role !== 'user' && row.role !== 'assistant') return [];
  const content = row.content.trim();
  if (!content) return [];
  return [{ role: row.role, content: content.length > EVAL_HISTORY_TURN_MAX_CHARS ? `${content.slice(0, EVAL_HISTORY_TURN_MAX_CHARS - 1)}…` : content }];
}

/**
 * The draft for the assistant message `messageId`, for `viewerId` acting in
 * `orgId`: not-found when the message isn't an answer in a session of the org
 * the viewer may view; no-run when no run of the org led to it.
 */
export async function loadChatEvalDraft(orgId: string, viewerId: string, messageId: string): Promise<ChatEvalDraftResult> {
  const [reply] = await db
    .select({ sessionId: messages.sessionId, role: messages.role, content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(eq(messages.id, messageId), eq(sessions.orgId, orgId)));
  if (!reply || reply.role !== 'assistant') return { kind: 'not-found' };
  const access = await getSessionAccess(reply.sessionId, viewerId, orgId);
  if (!access?.canView) return { kind: 'not-found' };

  // The run whose `done` event names this reply. Its events are pruned after a
  // week (run-cleanup.ts), and older builds didn't name it: then the latest run
  // started before the reply was saved (a queued run starts only after it).
  const [byEvent] = await db
    .select({ id: runs.id, messageId: runs.messageId })
    .from(runs)
    .innerJoin(runEvents, eq(runEvents.runId, runs.id))
    .where(and(eq(runs.orgId, orgId), eq(runs.sessionId, reply.sessionId), eq(runEvents.type, 'done'), sql`${runEvents.data}->>'replyId' = ${messageId}`))
    .limit(1);
  const [byTime] = byEvent
    ? []
    : reply.createdAt
      ? await db
          .select({ id: runs.id, messageId: runs.messageId })
          .from(runs)
          .where(and(eq(runs.orgId, orgId), eq(runs.sessionId, reply.sessionId), lte(runs.startedAt, reply.createdAt)))
          .orderBy(desc(runs.startedAt))
          .limit(1)
      : [];
  const run = byEvent ?? byTime;
  if (!run?.messageId) return { kind: 'no-run' };

  const [asked] = await db
    .select({ content: messages.content, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.id, run.messageId), eq(messages.sessionId, reply.sessionId), eq(messages.role, 'user')));
  if (!asked) return { kind: 'no-run' };

  // A reply found by time must be that run's own: some answers are written
  // without a run (dashboard widget chat, Slack), and an earlier run of the
  // session would hand them its question and results. So the reply has to be
  // the first answer after the run's question.
  if (!byEvent) {
    const [between] =
      asked.createdAt && reply.createdAt
        ? await db
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.sessionId, reply.sessionId),
                eq(messages.role, 'assistant'),
                gt(messages.createdAt, createdAtOf(run.messageId)),
                lt(messages.createdAt, createdAtOf(messageId)),
              ),
            )
            .limit(1)
        : [{ id: null }];
    if (between) return { kind: 'no-run' };
  }

  // The history the run itself started with (historyBefore, as run.ts builds
  // it): steers the agent never got are left out before the limit is applied.
  const upToQuestion = asked.createdAt
    ? await db
        .select({ id: messages.id, role: messages.role, content: messages.content, metadata: messages.metadata })
        .from(messages)
        .where(and(eq(messages.sessionId, reply.sessionId), lte(messages.createdAt, createdAtOf(run.messageId))))
        .orderBy(asc(messages.createdAt))
    : [];
  const history = historyBefore(upToQuestion, run.messageId).slice(-EVAL_HISTORY_MAX_TURNS).flatMap(historyTurn);

  // Messages the agent took in mid-run (run-steering.ts) shaped the answer and
  // its figures, so the case asks them too: as the end of its one question,
  // since an eval run can't steer. Only those the agent received ('injected'),
  // and not plan edits: an eval run has no plan to revise.
  const steers = (
    await db
      .select({ content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, reply.sessionId),
          eq(messages.role, 'user'),
          sql`${messages.metadata}->'steer'->>'runId' = ${run.id}`,
          sql`${messages.metadata}->'steer'->>'status' = 'injected'`,
          isNotPlanRevision,
        ),
      )
      .orderBy(asc(messages.createdAt))
  ).flatMap((m) => (m.content.trim() ? [m.content.trim()] : []));

  // run_events has no org_id: read only for a run already known to be the org's.
  const events = await db
    .select({ type: runEvents.type, data: runEvents.data })
    .from(runEvents)
    .where(and(eq(runEvents.runId, run.id), inArray(runEvents.type, ['tool_use', 'tool_result', 'done'])))
    .orderBy(asc(runEvents.seq));
  // A run found by time whose `done` names another reply isn't this answer's.
  if (!byEvent && events.some((e) => e.type === 'done' && typeof (e.data as { replyId?: unknown }).replyId === 'string')) return { kind: 'no-run' };
  const resultsKept = events.length > 0;
  const { queries, tools } = runQueries(events);

  return {
    kind: 'ok',
    draft: {
      messageId,
      question: [asked.content.trim(), ...steers].join('\n\n'),
      steers: steers.length,
      history,
      kpis: findKpiCandidates(reply.content, queries),
      sqlRan: resultsKept ? tools.has(RUN_SQL_TOOL) : SQL_BLOCK.test(reply.content),
      resultsKept,
    },
  };
}
