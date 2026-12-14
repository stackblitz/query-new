import { and, asc, eq, gt, gte, lte, sql } from 'drizzle-orm';
import { DIALECTS } from '@/lib/warehouse/dialects';
import type { RunConnection } from '@/lib/warehouse/run-connections';
import { connectedTo } from '../connected-to';
import { trustedAppUrl } from '@/lib/request-url';
import { db } from '@/lib/db';
import { dashboards, messages as messagesTable, papers, runs, sessions } from '@/lib/db/schema';
import { executeRun } from '@/lib/agent/run-manager';
import { admitRun, checkOrgRunLimits, notifyQueueChanged } from '@/lib/agent/run-admission';
import { loadHistoryBefore } from '@/lib/agent/run-steering';
import { llmSetupRefusal } from '@/lib/agent/provider-config';
import { resolveRunClient } from '@/lib/warehouse/adapters/snowflake';
import { ResolvedToken } from '../tokens';
import { MCP_SOURCE } from '../source';
import { linkInvocationRun } from '../audit';
import { analysisTimeoutMs } from '../env';
import { analysisUrl, errorExcerpt, formatResult, resultFooter } from './format';
import { resolveRunSurface } from '@/lib/agent/run-surface';

export { MCP_SOURCE };

/**
 * How long we hold the HTTP request open waiting for an analysis.
 *
 * The point of this deadline is the *recoverable* timeout below: give up in
 * time to hand Claude a session id and a deep link, so a long analysis is
 * still reachable. That only works if we time out before the client does —
 * whichever client-side limit bites first wins, and ours has to be shorter.
 *
 * It is deliberately far shorter than those client limits. 30 seconds is a
 * grace wait for the analyses that finish fast, not a bid to outlast the slow
 * ones: past that the run is almost certainly a multi-minute analysis, and
 * holding the connection open only spends a held-open request and a blocked
 * tool slot to learn what `get_analysis_result` reports in one row read. The
 * run finishes server-side and lands in history either way.
 *
 * Being this short is also what keeps setup simple. Claude Code applies a 60s
 * timer to the *first response byte* unless the server entry sets `timeout`,
 * and our transport is JSON rather than SSE (see src/app/mcp/route.ts) so the
 * first byte is the finished answer — at 30 seconds we return inside that
 * timer, so the setup command is a plain `claude mcp add` with no `timeout` to
 * forget. The other client limit is the idle window (five minutes by default),
 * which progress notifications would reset if we sent any; we do not, and this
 * deadline sits far under it regardless.
 */
const ANALYSIS_TIMEOUT_MS = analysisTimeoutMs();

/** How often a queued run's status is re-read while waiting for its turn. */
const RUN_POLL_INTERVAL_MS = 3_000;

/** Run states that mean there is nothing left to wait for. */
const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'cancelled'];


export interface RunAnalysisInput {
  query: string;
  session_id?: string;
  greenfield?: boolean;
}

export interface RunAnalysisResult {
  text: string;
  isError: boolean;
  sessionId: string | null;
  runId: string | null;
  /**
   * We gave up waiting; the run continues server-side. Deliberately *not* an
   * error — the caller gets a usable answer (a link to the analysis) — which is
   * why the audit outcome needs its own flag rather than reading `isError`.
   */
  timedOut?: boolean;
}

/** LLM-facing tool description. This text is prompt engineering — see RFC §6. */
export function runAnalysisDescription(connections: readonly Pick<RunConnection, 'label' | 'dialect'>[] = []): string {
  return `Run a data analysis against ${connections.length > 1 ? connectedTo(connections) : `the company's data warehouse (${connections.length === 1 ? DIALECTS[connections[0].dialect].label : 'Snowflake'})`} and return the findings.

Use this whenever the user asks a question about company data — revenue, MRR, ARR, signups, churn, conversion, usage, cohorts, experiments, customers, or any metric trend over time. It runs a full analyst workflow: it finds the right tables, writes and executes SQL, checks the numbers, and writes up what it found.

Call it with the user's question in plain English, exactly as they'd ask a data analyst. Do NOT write SQL yourself and do NOT decompose the question into steps — the analysis engine handles that, and it works better with the original question than with a narrowed one.

Returns a written analysis with the numbers inline, plus a link to the full interactive report (charts and tables) on query.new.

Analyses take one to several minutes. Long results are truncated with a link to the full version.

Every result ends with a Session ID. To ask a follow-up about an analysis you just ran — a clarification, a breakdown, a different cut of the same question — call this tool again with that ID as session_id, so the follow-up keeps the earlier context instead of starting over.

query.new keeps memory per user across analyses. Set greenfield to true when this question must be answered on its own, without anything from the user's earlier analyses — e.g. evaluating a skill, or comparing answers across runs. A greenfield analysis always starts a new session, so it cannot take a session_id. A follow-up with a greenfield analysis's Session ID is not greenfield: it has the user's memory and can save findings from that answer into it, where later greenfield runs would otherwise be free of them. For independent runs, start each one greenfield; don't follow up.

This tool does not create papers. When the user wants an analysis as a paper (a doc or report to share), send only the analytical question here, then call create_paper with from_session_id set to the analysis's Session ID: it copies the charts and their SQL in seconds. To publish an analysis you already ran, call create_paper with its Session ID directly; asking this tool to write the paper runs the analysis again for minutes.`;
}

/** Resolves once the run reaches a terminal state, or rejects on timeout. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Shape of a session this tool is willing to continue.
 *
 * Mirrors what the history sidebar lists (`/api/sessions` excludes builder and
 * workflow sessions) plus dashboard-backed sessions, which the sidebar does
 * show but which belong to the dashboard UI.
 */
export function isPlainChatSession(session: {
  isBuilder: boolean;
  workflowId: string | null;
  backsDashboard: boolean;
}): boolean {
  return !session.isBuilder && session.workflowId === null && !session.backsDashboard;
}

/**
 * Executes one analysis on behalf of the token's owner.
 *
 * `auth.userId` is the sole source of identity — the tool schema has no user
 * parameter, so a prompt-injected conversation cannot make this run as anyone
 * else (RFC §6, §8).
 *
 * The run is awaited rather than fire-and-forget (unlike `/api/chat`, which
 * hands off to SSE) because an MCP tool call has to return the answer in its
 * result. On timeout the analysis keeps running server-side and the caller
 * gets the deep link, so the work is never lost.
 */
export async function runAnalysis(
  input: RunAnalysisInput,
  auth: ResolvedToken,
  baseUrl: string,
  /**
   * The reservation row this call was admitted on. The run id is attached to it
   * as soon as the run exists, so the concurrency cap counts the run instead of
   * the reservation rather than both. See admitMcpCall in ../rate-limit.ts.
   */
  auditId?: string,
): Promise<RunAnalysisResult> {
  const query = input.query.trim();

  // A continued session can be queued, and startNextQueuedRun rebuilds the
  // run's context from the database, where greenfield isn't stored: refusing
  // the pair is what keeps greenfield from being silently dropped.
  if (input.greenfield && input.session_id) {
    return {
      text: 'greenfield starts a new analysis, so it cannot be combined with session_id. Omit session_id to ask this question greenfield, or omit greenfield to continue that session.',
      isError: true,
      sessionId: null,
      runId: null,
    };
  }

  // Continue an existing conversation, or start a new one. Ownership is
  // re-checked here: session_id comes from the model, so it is untrusted.
  // Everything acts in the token's org; a session in another org is not found.
  let sessionId: string | null = null;

  if (input.session_id) {
    const [existing] = await db
      .select({
        id: sessions.id,
        userId: sessions.userId,
        isBuilder: sessions.isBuilder,
        workflowId: sessions.workflowId,
      })
      .from(sessions)
      .where(and(eq(sessions.id, input.session_id), eq(sessions.orgId, auth.orgId)));

    if (!existing || existing.userId !== auth.userId) {
      return {
        text: 'That session_id does not exist or belongs to someone else. Omit session_id to start a fresh analysis.',
        isError: true,
        sessionId: null,
        runId: null,
      };
    }

    // Only plain chat sessions can be continued from here. A dashboard,
    // workflow or builder session carries mode context — dashboardId,
    // workflowId, the drilldown source — that /api/chat threads into the run
    // and this path has no way to supply. Appending a plain analytics turn to
    // one writes a message its UI reads under different semantics, and for a
    // dashboard session the agent's edits would version a dashboard the caller
    // never mentioned. Refusing is the conservative half of that trade.
    // Separate query rather than a correlated subquery in the select above:
    // one extra round trip on a path that is about to spend minutes running an
    // analysis, in exchange for a check that reads exactly like what it means.
    const [backingDashboard] = await db
      .select({ id: dashboards.id })
      .from(dashboards)
      .where(and(eq(dashboards.sessionId, existing.id), eq(dashboards.orgId, auth.orgId)))
      .limit(1);

    // A paper's chat likewise runs with its paper's tools and outline (paperId).
    const [backingPaper] = await db
      .select({ id: papers.id })
      .from(papers)
      .where(and(eq(papers.sessionId, existing.id), eq(papers.orgId, auth.orgId)))
      .limit(1);

    if (!isPlainChatSession({ ...existing, backsDashboard: Boolean(backingDashboard) || Boolean(backingPaper) })) {
      return {
        text: 'That session is a dashboard, paper, workflow or builder conversation, which this tool cannot continue. Omit session_id to start a fresh analysis. To work on a paper, use read_paper and edit_paper.',
        isError: true,
        sessionId: null,
        runId: null,
      };
    }

    sessionId = existing.id;
  }

  // The org's limits, before a session or message is written or the warehouse
  // connected. The session slot is decided below, right before the run insert.
  const refusal = await checkOrgRunLimits(auth.orgId);
  if (refusal) return { text: refusal.message, isError: true, sessionId: null, runId: null };
  // An org with no LLM set up (src/lib/orgs/platform.ts): the setup message, not
  // a failed run whose text would suggest rephrasing the question.
  const noLlm = await llmSetupRefusal(auth.orgId);
  if (noLlm) return { text: noLlm, isError: true, sessionId: null, runId: null };

  if (!sessionId) {
    const [created] = await db
      .insert(sessions)
      .values({
        orgId: auth.orgId,
        userId: auth.userId,
        title: query.slice(0, 100),
      })
      .returning();

    sessionId = created.id;
  }

  // Continued sessions are the caller's own (checked above).
  const snowflakeConn = await resolveRunClient({ purpose: 'agent-run', orgId: auth.orgId, requesterId: auth.userId, ownerId: auth.userId });

  // `source` tags the message so the website history can badge these
  // conversations "MCP" (RFC §12, open question 4 — answered yes).
  const [savedMessage] = await db
    .insert(messagesTable)
    .values({
      sessionId,
      role: 'user',
      content: query,
      metadata: { source: MCP_SOURCE },
      createdByUserId: auth.userId,
    })
    .returning({ id: messagesTable.id });

  // Same admission rule as /api/chat: if a run already owns this session's
  // execution slot — another MCP call, or someone typing in the web UI — this
  // one is queued rather than executed. Without it two analyses interleave
  // their writes to one session's history, memory and connection.
  const admittedStatus = await admitRun(sessionId, auth.orgId);

  // A greenfield session is new, but it is listed in the user's history from
  // its insert above, so a web run can start in it before this one is admitted.
  // Queued, this run would start from startNextQueuedRun, which rebuilds its
  // context without greenfield (memory back) and with that run's turns in the
  // history. Refuse instead, and take back this question: the session stays,
  // it holds the run that got there first.
  if (input.greenfield && admittedStatus === 'queued') {
    await db.delete(messagesTable).where(and(eq(messagesTable.id, savedMessage.id), eq(messagesTable.sessionId, sessionId)));
    return {
      text: 'Another analysis started in the new session before this one could, so it can no longer run greenfield. Call run_analysis again with greenfield to start a fresh session.',
      isError: true,
      sessionId: null,
      runId: null,
    };
  }

  const [run] = await db
    .insert(runs)
    .values({
      orgId: auth.orgId,
      sessionId,
      userId: auth.userId,
      messageId: savedMessage.id,
      status: admittedStatus,
      surface: resolveRunSurface('mcp'),
    })
    .returning({ id: runs.id });

  if (auditId) await linkInvocationRun(auditId, auth.orgId, run.id);

  // Prior turns, so a follow-up in the same session has context: the ones
  // before the message we just wrote, without discarded steers, as a queued
  // run reads them.
  const history = await loadHistoryBefore(sessionId, savedMessage.id);

  // Queued runs are started by startNextQueuedRun when the current run reaches
  // a terminal state, so this call waits for its turn instead of executing —
  // the tool still has to return the answer either way.
  let outcome: void | 'timeout' | 'done';

  if (admittedStatus === 'queued') {
    await notifyQueueChanged(sessionId);
    outcome = await waitForRun(run.id, auth.orgId, ANALYSIS_TIMEOUT_MS);
  } else {
    outcome = await withTimeout(
      executeRun({
        runId: run.id,
        sessionId,
        userId: auth.userId,
        message: query,
        history,
        snowflakeConn,
        senderEmail: auth.email,
        greenfield: input.greenfield,
        // The host the MCP request came in on, when it is one we serve: links in the answer open there.
        // The answer lands in a session others can be shared into, so a forged Host gets the app's own URL.
        appUrl: trustedAppUrl(baseUrl),
      }),
      ANALYSIS_TIMEOUT_MS,
    );
  }

  if (outcome === 'timeout') {
    return {
      text: `The analysis is taking longer than ${Math.max(1, Math.round(ANALYSIS_TIMEOUT_MS / 60_000))} minutes and is still running. It will finish on its own and will be saved to the user's history.\n\n${resultFooter(sessionId, baseUrl)}\n\nTell the user the analysis is still in progress and give them that link.`,
      isError: false,
      timedOut: true,
      sessionId,
      runId: run.id,
    };
  }

  // The run writes its own terminal state; read it back rather than inferring
  // one from executeRun returning, which it also does on failure.
  const [finished] = await db
    .select({ status: runs.status, error: runs.error, startedAt: runs.startedAt })
    .from(runs)
    .where(and(eq(runs.id, run.id), eq(runs.orgId, auth.orgId)));

  if (finished?.status === 'failed') {
    return {
      text: `Analysis failed: ${errorExcerpt(finished.error)}. Rephrasing the question or narrowing the time range often helps. Session: ${analysisUrl(sessionId, baseUrl)}`,
      isError: true,
      sessionId,
      runId: run.id,
    };
  }

  if (finished?.status === 'cancelled') {
    return {
      text: `The analysis was cancelled before it finished. Session: ${analysisUrl(sessionId, baseUrl)}`,
      isError: true,
      sessionId,
      runId: run.id,
    };
  }

  // Anchored to when this run was claimed rather than to the question written
  // above: on the queued path the question predates the answer of the run we
  // waited behind, so the question is not a safe lower bound. See loadRunAnswer.
  const answer = finished?.startedAt
    ? await loadRunAnswer(sessionId, finished.startedAt, auth.orgId)
    : null;

  if (!answer) {
    return {
      text: `The analysis completed, but its answer could not be matched to this run (another run in the session may have started before it was saved). Read it in the session: ${analysisUrl(sessionId, baseUrl)}`,
      isError: true,
      sessionId,
      runId: run.id,
    };
  }

  return {
    text: formatResult(answer, sessionId, baseUrl),
    isError: false,
    sessionId,
    runId: run.id,
  };
}

/**
 * This call's own answer: the *first* assistant message written at or after the
 * moment its run was claimed.
 *
 * The anchor is `runs.startedAt` and not the question's own timestamp, and that
 * distinction is the whole of this function. Assistant rows carry no run
 * linkage — `messages` has no run_id — so a timestamp is the only association
 * available, and the question is stamped too early to be one. A queued call
 * writes its question *before* admission decides to queue it, and admission
 * only queues because the run ahead is still running, i.e. has not written its
 * answer yet. That answer therefore lands after our question, and reading
 * ascending from the question hands it back as ours.
 *
 * `startedAt` is stamped when executeRun claims the run, and a queued run is
 * only claimed by startNextQueuedRun once the run ahead has written its answer
 * and gone terminal — so no earlier run's answer can sit at or after it.
 *
 * Still the *first* match rather than the newest: startNextQueuedRun launches
 * the next queued run with `void` the moment ours finishes, so by the time we
 * read, a later run's answer can already exist.
 *
 * And only one written before the session's next run (anyone's) started: a run
 * that ended without a reply would otherwise take the next run's, perhaps a
 * collaborator's. The next run is claimed only once ours has written its
 * answer and gone terminal, so ours always sits before it.
 *
 * What this still cannot separate is two runs genuinely executing at once in
 * one session — the sub-second `pending` window admitRun deliberately leaves
 * open — because no ordering of timestamps distinguishes them; there the bound
 * answers the earlier run with no reply rather than a guess. Closing that
 * needs the run id persisted on the message row.
 */
export async function loadRunAnswer(
  sessionId: string,
  runStartedAt: Date,
  orgId: string,
): Promise<string | null> {
  return (await loadRunReply(sessionId, runStartedAt, orgId))?.content ?? null;
}

/** loadRunAnswer's message with its id, which the reply's artifacts hang off (artifacts.messageId). */
export async function loadRunReply(
  sessionId: string,
  runStartedAt: Date,
  orgId: string,
): Promise<{ id: string; content: string } | null> {
  const [answer] = await db
    .select({ id: messagesTable.id, content: messagesTable.content })
    .from(messagesTable)
    .where(
      and(
        eq(messagesTable.sessionId, sessionId),
        eq(messagesTable.role, 'assistant'),
        gte(messagesTable.createdAt, runStartedAt),
        // Compares two clocks: runs.startedAt is the claiming instance's new Date()
        // (zidane/run.ts), messages.createdAt Postgres now(). Assumes the app's clock
        // is not behind the database's by more than the gap from a reply to the
        // next claim (seconds: startNextQueuedRun connects to the warehouse first);
        // more skew than that excludes the previous run's reply.
        sql`not exists (select 1 from ${runs} where ${and(eq(runs.sessionId, sessionId), eq(runs.orgId, orgId), gt(runs.startedAt, runStartedAt), lte(runs.startedAt, messagesTable.createdAt))})`,
      ),
    )
    .orderBy(asc(messagesTable.createdAt))
    .limit(1);

  return answer ?? null;
}

/**
 * Wait for a run this call did not start to reach a terminal state. Polling
 * rather than LISTEN/NOTIFY: one row read every few seconds over a
 * minutes-long wait is cheaper than holding a dedicated pg connection open for
 * the duration, and a missed notification here would strand the tool call.
 */
async function waitForRun(runId: string, orgId: string, timeoutMs: number): Promise<'done' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, RUN_POLL_INTERVAL_MS));

    const [row] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));

    if (row && TERMINAL_RUN_STATUSES.includes(row.status)) return 'done';
  }

  return 'timeout';
}
