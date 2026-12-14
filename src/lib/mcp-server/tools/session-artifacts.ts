import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
import { db } from '@/lib/db';
import { artifacts, dashboards, messages as messagesTable, papers, runs, sessions } from '@/lib/db/schema';
import type { ArtifactQueryParams } from '@/types';
import { isPlainChatSession, loadRunReply } from './run-analysis';

/** A chart or story block a run_analysis reply saved, with the SQL behind it when known; its data is read apart (loadData). */
export interface SessionArtifact {
  id: string;
  /** The reply the artifact came with (artifacts.messageId). */
  messageId: string | null;
  type: string;
  title: string | null;
  query: string | null;
  queryParams: ArtifactQueryParams | null;
  connectionId: string | null;
}

/** The newest completed runs a call reads replies for: one query each, so a long-lived session's work per call stays bounded. */
export const MAX_SESSION_RUNS = 200;

/** Whose sessions are read: MCP's token owner, or the signed-in user. */
export interface SessionScope {
  userId: string;
  orgId: string;
}

const NOT_FOUND = 'that from_session_id does not exist or belongs to someone else. Use the Session ID printed at the end of a run_analysis result.';
const NO_RUNS = 'you have no completed analysis in that session yet. If run_analysis said it is still running, call get_analysis_result first.';

/** The refusals' texts, which name MCP's tools by default; the web app words its own. */
export interface SessionRefusals {
  notFound?: string;
  noRuns?: string;
}

/**
 * The charts and story blocks the caller's completed analyses saved in a
 * session, in reading order: by reply, then as the run made them. For MCP
 * create_paper's from_session_id, and the web app's chat to paper
 * (src/lib/paper/from-session.ts).
 *
 * Access is get_analysis_result's: the session must be the caller's own, in
 * the token's org, and a plain chat (a paper's chat is refused too, as
 * run_analysis refuses it), with the same text for every miss. Only replies
 * to the caller's own runs count: a collaborator's analysis in a shared
 * session is theirs to publish.
 *
 * Tables ('table' artifacts) are left out: a chat run saves only charts and
 * story blocks (run-outputs.ts); tables come from a dashboard drill-down's
 * seed or a fork's copy, neither of which is a run's reply, and the paper
 * insert path has no kind for them (a story table takes at most 25 rows).
 *
 * Bounded per call: replies of the newest MAX_SESSION_RUNS runs only
 * (olderRunsLeftOut says when there were more), and the artifacts without
 * their data, which loadData reads for just the ones a paper can still take.
 *
 * collaboratorReplies is the other side, read only when asked: the replies to
 * other users' completed runs that saved a chart or story block, so the web
 * app can say their text went into a paper without them.
 */
export async function loadSessionArtifacts(
  sessionId: string,
  auth: SessionScope,
  { notFound = NOT_FOUND, noRuns = NO_RUNS }: SessionRefusals = {},
): Promise<{ artifacts: SessionArtifact[]; olderRunsLeftOut: boolean; loadData: (ids: string[]) => Promise<Map<string, unknown>>; collaboratorReplies: () => Promise<Set<string>> } | { error: string }> {
  const [session] = await db
    .select({ id: sessions.id, userId: sessions.userId, isBuilder: sessions.isBuilder, workflowId: sessions.workflowId })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.orgId, auth.orgId)));
  if (!session || session.userId !== auth.userId) return { error: notFound };

  const [backingDashboard] = await db
    .select({ id: dashboards.id })
    .from(dashboards)
    .where(and(eq(dashboards.sessionId, session.id), eq(dashboards.orgId, auth.orgId)))
    .limit(1);
  const [backingPaper] = await db
    .select({ id: papers.id })
    .from(papers)
    .where(and(eq(papers.sessionId, session.id), eq(papers.orgId, auth.orgId)))
    .limit(1);
  if (!isPlainChatSession({ ...session, backsDashboard: Boolean(backingDashboard) || Boolean(backingPaper) })) return { error: notFound };

  // One past the cap, to know whether older runs were left out.
  const newest = await db
    .select({ startedAt: runs.startedAt })
    .from(runs)
    .where(and(eq(runs.sessionId, session.id), eq(runs.userId, auth.userId), eq(runs.orgId, auth.orgId), eq(runs.status, 'completed')))
    .orderBy(desc(runs.createdAt))
    .limit(MAX_SESSION_RUNS + 1);
  const completed = newest.slice(0, MAX_SESSION_RUNS).reverse();
  if (!completed.length) return { error: noRuns };

  // Each run's reply as run_analysis and get_analysis_result read it: messages
  // carry no run id, so it's the first assistant message at or after the run
  // was claimed, before the next run was. A run never claimed (no startedAt)
  // wrote nothing. Through loadRunReply rather than one query restating its
  // rule, 10 at a time so a long session doesn't take the whole pool.
  const repliesOf = async (claimed: { startedAt: Date | null }[]) => {
    const ids = new Set<string>();
    for (let i = 0; i < claimed.length; i += 10) {
      const replies = await Promise.all(claimed.slice(i, i + 10).map((run) => (run.startedAt ? loadRunReply(session.id, run.startedAt, auth.orgId) : null)));
      for (const reply of replies) if (reply) ids.add(reply.id);
    }
    return ids;
  };
  const replyIds = await repliesOf(completed);
  const olderRunsLeftOut = newest.length > MAX_SESSION_RUNS;
  // Only this session's rows, whatever ids are asked for.
  const loadData = async (ids: string[]) => {
    if (!ids.length) return new Map<string, unknown>();
    const found = await db.select({ id: artifacts.id, data: artifacts.data }).from(artifacts).where(and(eq(artifacts.sessionId, session.id), inArray(artifacts.id, ids)));
    return new Map<string, unknown>(found.map((r) => [r.id, r.data]));
  };
  // Bounded like the caller's own: the newest MAX_SESSION_RUNS runs.
  const collaboratorReplies = async () => {
    const others = await db
      .select({ startedAt: runs.startedAt })
      .from(runs)
      .where(and(eq(runs.sessionId, session.id), ne(runs.userId, auth.userId), eq(runs.orgId, auth.orgId), eq(runs.status, 'completed')))
      .orderBy(desc(runs.createdAt))
      .limit(MAX_SESSION_RUNS);
    const ids = await repliesOf(others);
    if (!ids.size) return ids;
    const withBlocks = await db
      .select({ messageId: artifacts.messageId })
      .from(artifacts)
      .where(and(eq(artifacts.sessionId, session.id), inArray(artifacts.messageId, [...ids]), inArray(artifacts.type, ['chart', 'block'])));
    return new Set(withBlocks.flatMap((r) => (r.messageId ? [r.messageId] : [])));
  };
  if (!replyIds.size) return { artifacts: [], olderRunsLeftOut, loadData, collaboratorReplies };

  const rows = await db
    .select({ id: artifacts.id, messageId: artifacts.messageId, type: artifacts.type, title: artifacts.title, query: artifacts.query, queryParams: artifacts.queryParams, connectionId: artifacts.connectionId })
    .from(artifacts)
    .innerJoin(messagesTable, eq(messagesTable.id, artifacts.messageId))
    .where(and(eq(artifacts.sessionId, session.id), inArray(artifacts.messageId, [...replyIds]), inArray(artifacts.type, ['chart', 'block'])))
    .orderBy(asc(messagesTable.createdAt), asc(artifacts.createdAt));
  return { artifacts: rows, olderRunsLeftOut, loadData, collaboratorReplies };
}
