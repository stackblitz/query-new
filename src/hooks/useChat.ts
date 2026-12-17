'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import { ChatMessage, ChartConfig, ActiveDocument, ImageAttachment, FileAttachment, SessionMember, Artifact, MessageMetadata, QuerySource, StatementConnection } from '@/types';
import { useAuth } from '@/hooks/useAuth';
import { useModelMode } from '@/hooks/useModelMode';
import { applyToolEvent } from '@/lib/tool-activity';
import {
  addPendingNote,
  markNoteRead,
  reloadKeepingNewSend,
  removePendingNote,
  renamePendingNote,
  replaceWithHistory,
  withStreamingPlaceholder,
} from '@/lib/streaming-placeholder';
import { CERTIFICATION_REVIEW_MESSAGE } from '@/lib/dashboards/certification-types';
import type { PendingQuestions } from '@/lib/ask-user';
import type { SessionPlan } from '@/lib/plans/types';
import type { StoryBlock } from '@/lib/story/types';
import { readStoryBlocksSetting } from '@/hooks/useStoryBlocksSetting';
import { loadOrgConnections } from '@/hooks/useOrgConnections';
import { connectionIdsToSend } from '@/lib/chat/sources';

// Moved to lib so the server can build the same activity tree it persists.
export { toolActivityLabel, extractToolErrorMessage } from '@/lib/tool-activity';

interface StreamChunk {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'chart' | 'block' | 'steer' | 'questions' | 'plan' | 'error' | 'done';
  content?: string;
  plan?: SessionPlan; // plan
  artifactId?: string; // chart, block: the id its artifact is saved under
  block?: StoryBlock; // block
  replyId?: string; // done: the id the reply was saved under
  connectionId?: string | null; // done: the connection the reply's SQL ran on; null: several
  statementConnections?: StatementConnection[]; // done, with connectionId null: each shown statement's
  querySources?: QuerySource[]; // done, with connectionId null: each connection the SQL ran on, with its statement count
  questions?: PendingQuestions; // questions
  messageId?: string; // steer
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

export interface SessionMessageRow {
  id: string;
  role: string;
  content: string;
  metadata?: MessageMetadata | null;
  sender_email?: string;
  created_at: string;
}

// Every path that (re)loads messages from the DB goes through here, so a
// reloaded conversation shows the same steps (sub-agents nested) as the live run.
export function toChatMessage(m: SessionMessageRow): ChatMessage {
  return {
    id: m.id,
    role: m.role as 'user' | 'assistant',
    content: m.content,
    displayText: m.metadata?.display_text,
    images: m.metadata?.images,
    files: m.metadata?.files,
    toolActivities: m.metadata?.toolActivities,
    certificationReviewId: m.metadata?.certification_review_id,
    pendingQuestions: m.metadata?.pending_questions,
    connectionId: m.metadata?.connection_id,
    statementConnections: m.metadata?.statement_connections,
    querySources: m.metadata?.query_sources,
    steerStatus: m.metadata?.steer?.status,
    steerReason: m.metadata?.steer?.reason,
    senderEmail: m.sender_email,
    timestamp: new Date(m.created_at),
  };
}

export type SteerResult = 'sent' | 'queued' | 'fallback' | 'failed';

// Session-level stream events from /api/sessions/[id]/stream
interface SessionStreamEvent {
  type:
    | 'connected'
    | 'run_started'
    | 'run_event'
    | 'member_joined'
    | 'message_saved'
    | 'queue_updated'
    | 'plan_updated'
    | 'presence_updated';
  sessionId?: string;
  role?: string;
  runId?: string;
  seq?: number;
  event?: StreamChunk;
  message?: string;
  senderEmail?: string;
}

interface UseChatOptions {
  initialSessionId?: string;
  onDocument?: (doc: ActiveDocument) => void;
  onSessionChange?: (sessionId: string) => void;
  onArtifactsRefresh?: (artifacts: Artifact[]) => void;
  workflowId?: string;
  dashboardId?: string;
  /** A paper's side-panel chat: runs get the paper tools and the paper in their prompt. */
  paperId?: string;
  /** The agent wrote the session plan (a `plan` run event). */
  onPlan?: (plan: SessionPlan) => void;
  /** The plan may have changed elsewhere (a user's edit, or a stream reconnect): reload it. */
  onPlanStale?: () => void;
  /** Someone started or stopped viewing the session: re-read who (useSessionPresence). */
  onPresenceStale?: () => void;
}

function getRunState(sessionId: string): { runId: string; lastSeq: number } | null {
  try {
    const raw = sessionStorage.getItem(`run:${sessionId}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setRunState(sessionId: string, runId: string, lastSeq: number): void {
  try {
    sessionStorage.setItem(`run:${sessionId}`, JSON.stringify({ runId, lastSeq }));
  } catch {
    // sessionStorage may be unavailable
  }
}

function clearRunState(sessionId: string): void {
  try {
    sessionStorage.removeItem(`run:${sessionId}`);
  } catch {
    // sessionStorage may be unavailable
  }
}

const SESSION_STREAM_RECONNECT_MS = 2000;
/** Cap for the doubling delay between session stream reconnects that keep failing. */
const SESSION_STREAM_RECONNECT_MAX_MS = 30_000;

/** Delay before the next try after `failures` failed connects in a row: 2s, 4s, … up to 30s. */
function streamRetryDelay(failures: number): number {
  return Math.min(SESSION_STREAM_RECONNECT_MS * 2 ** (failures - 1), SESSION_STREAM_RECONNECT_MAX_MS);
}

/** Whether a message is one of a send numbered after `since` (`sends`: message id → send number). */
function sentAfter(sends: Map<string, number>, since: number): (m: ChatMessage) => boolean {
  return (m) => (sends.get(m.id) ?? 0) > since;
}

/** runs.status values a run never leaves. */
const FINISHED_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/** Resolves after `ms`, or rejects with an AbortError once `signal` aborts. */
function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'cancelled'];

/** The run's status and error, or null when it can't be read (an error, a non-OK answer). */
async function readRun(runId: string, signal: AbortSignal): Promise<{ status?: string; error?: string | null } | null> {
  try {
    const res = await fetch(`/api/runs/${runId}`, { signal });
    if (!res.ok) return null;
    return (await res.json()) as { status?: string; error?: string | null };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return null;
  }
}

/**
 * Ids of the session's runs still running or queued, or null when they can't be
 * read. Unlike GET /api/runs/:id, which answers only the run's own user, this
 * answers anyone who may view the session, so it covers a collaborator's run.
 */
async function readLiveRunIds(sessionId: string, signal: AbortSignal): Promise<Set<string> | null> {
  try {
    const res = await fetch(`/api/sessions/${sessionId}/queue`, { signal });
    if (!res.ok) return null;
    const data = (await res.json()) as { items?: { runId: string }[] };
    return new Set((data.items ?? []).map((item) => item.runId));
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return null;
  }
}

/** Whether the run has reached a terminal status. Unknown (an error, a non-OK answer) counts as not over. */
async function runIsOver(runId: string, signal: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(`/api/runs/${runId}`, { signal });
    if (!res.ok) return false;
    const run = (await res.json()) as { status?: string };
    return TERMINAL_RUN_STATUSES.includes(run.status ?? '');
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return false;
  }
}

export function useChat(options: UseChatOptions = {}) {
  const { user } = useAuth();
  const { model } = useModelMode();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // The last committed messages, for stream handlers that need to read them.
  // Reading through a setMessages updater is unreliable: React defers the
  // updater while other updates (streamed text) are pending, so the read
  // comes back empty.
  const messagesRef = useRef<ChatMessage[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  // The reply the current run streams into, set the moment its placeholder is
  // queued: the session stream replays `run_started` and the run's events in
  // one synchronous loop, before the placeholder commits, so charts and blocks
  // can't find their reply in messagesRef (that would be the previous answer).
  const streamingReplyIdRef = useRef<string | null>(null);
  /** Queue a streaming placeholder (after `before`) and note its id; `keepId` reuses the id of a run already followed. */
  const queueStreamingReply = useCallback(
    (before: (prev: ChatMessage[]) => ChatMessage[] = (prev) => prev, keepId?: string | null) => {
      // Publish the id the updater will settle on now, from the committed
      // thread: React may defer the updater past events handled in this tick.
      const committed = withStreamingPlaceholder(before(messagesRef.current), keepId || crypto.randomUUID());
      const replyId = committed[committed.length - 1].id;
      streamingReplyIdRef.current = replyId;
      setMessages((prev) => {
        const next = withStreamingPlaceholder(before(prev), replyId);
        // A thread that already ends in a streaming reply keeps it: follow
        // that one. Idempotent, so safe if React runs this updater twice.
        streamingReplyIdRef.current = next[next.length - 1].id;
        return next;
      });
    },
    [],
  );
  const [isLoading, setIsLoading] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(options.initialSessionId || null);
  const [error, setError] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  // Steering is for your own run only: its tools act as whoever started it
  // (see /api/runs/[runId]/steer). Watching someone else's run, you queue.
  const [isStartingRun, setIsStartingRun] = useState(false);
  const [ownRunSteerable, setOwnRunSteerable] = useState(true);
  const [isQueued, setIsQueued] = useState(false);
  const [queueVersion, setQueueVersion] = useState(0);
  const [members, setMembers] = useState<SessionMember[]>([]);
  const [canEdit, setCanEdit] = useState(true);
  // May run SQL through the session's SQL editor (GET /api/sessions canDownload).
  // A chat that starts empty creates its own session, so true. A chat opened on
  // an existing session waits for its load: the caller may render the header
  // before that, and the route refuses no-grant viewers. A failed load clears it.
  const [canDownload, setCanDownload] = useState(!options.initialSessionId);
  // The composer's Sources: the connection ids this session's
  // messages are limited to; none = every connection. Here rather than in the
  // composer because the session outlives it (the home page swaps its composer
  // for the conversation's on the first send). Each message carries them, so a
  // reload takes them back from the last one (loadSession).
  const [connectionIds, setConnectionIds] = useState<string[]>([]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const sessionStreamAbortRef = useRef<AbortController | null>(null);
  // Session stream connects in a row that got a 5xx or no answer; reset by an OK one.
  const sessionStreamFailuresRef = useRef(0);
  const lastSeqRef = useRef<number>(0);
  // A run this chat is watching but didn't start (a collaborator's, or a step
  // the certification loop started on the server), so Stop can cancel it too.
  const observedRunIdRef = useRef<string | null>(null);
  // Track the run ID that the current user triggered, so the session stream
  // can distinguish "my run" (already handled by per-run stream) from others'.
  const activeRunIdRef = useRef<string | null>(null);
  // Set while /api/chat is starting our run, resolving to its id. That POST can
  // take many seconds (connection setup), and a steer sent meanwhile has to wait
  // for the id rather than fall back to queueing.
  const startingRunRef = useRef<Promise<string | null> | null>(null);
  // Sends from this chat, numbered, and the send each optimistic message (user
  // message, reply placeholder) belongs to. A reload replaces the thread with
  // history that can't hold a send made after it was requested, so it keeps
  // that send's messages.
  const sendCountRef = useRef(0);
  const sendOfMessageRef = useRef(new Map<string, number>());
  // Steer events already applied. The session stream replays a run from the
  // start on every reconnect; a replayed steer must not re-open the reply to
  // text it has already shown.
  const appliedSteersRef = useRef<Set<string>>(new Set());
  const hasReceivedTextRef = useRef(false);
  const onSessionChangeRef = useRef(options.onSessionChange);
  const onDocumentRef = useRef(options.onDocument);
  const onArtifactsRefreshRef = useRef(options.onArtifactsRefresh);
  const onPlanRef = useRef(options.onPlan);
  const onPlanStaleRef = useRef(options.onPlanStale);
  const onPresenceStaleRef = useRef(options.onPresenceStale);
  // The session whose stream has connected once (see 'connected' below).
  const planStreamSidRef = useRef<string | null>(null);

  // Keep the callback refs updated
  useEffect(() => {
    onSessionChangeRef.current = options.onSessionChange;
    onDocumentRef.current = options.onDocument;
    onArtifactsRefreshRef.current = options.onArtifactsRefresh;
    onPlanRef.current = options.onPlan;
    onPlanStaleRef.current = options.onPlanStale;
    onPresenceStaleRef.current = options.onPresenceStale;
  }, [
    options.onSessionChange,
    options.onDocument,
    options.onArtifactsRefresh,
    options.onPlan,
    options.onPlanStale,
    options.onPresenceStale,
  ]);

  const processChunk = useCallback((chunk: StreamChunk, resolvedSessionId: string | null) => {
    /** The reply a chart or block event belongs to: the streaming one, never a saved answer. */
    const streamingReplyId = (): string | null => {
      if (streamingReplyIdRef.current) return streamingReplyIdRef.current;
      const last = messagesRef.current[messagesRef.current.length - 1];
      return last?.role === 'assistant' && last.isStreaming ? last.id : null;
    };
    switch (chunk.type) {
      case 'text':
        if (!hasReceivedTextRef.current) {
          hasReceivedTextRef.current = true;
          setMessages((prev) => {
            const updated = [...prev];
            const lastIdx = updated.length - 1;
            const lastMessage = updated[lastIdx];
            if (lastMessage && lastMessage.role === 'assistant') {
              updated[lastIdx] = { ...lastMessage, content: lastMessage.content + (chunk.content || '') };
            }
            return updated;
          });
        }
        break;

      case 'thinking':
        setMessages((prev) => {
          const updated = [...prev];
          const lastIdx = updated.length - 1;
          const lastMessage = updated[lastIdx];
          if (lastMessage && lastMessage.role === 'assistant') {
            const newThinking = chunk.content || '';
            const existingThinking = lastMessage.thinking || '';
            const thinking = existingThinking.includes(newThinking.trim())
              ? existingThinking
              : existingThinking + (existingThinking ? '\n\n' : '') + newThinking;
            updated[lastIdx] = { ...lastMessage, thinking };
          }
          return updated;
        });
        break;

      case 'tool_use':
      case 'tool_result':
        if (chunk.toolName) {
          setMessages((prev) => {
            const lastIdx = prev.length - 1;
            const lastMessage = prev[lastIdx];
            if (!lastMessage || lastMessage.role !== 'assistant') return prev;
            const current = lastMessage.toolActivities ?? [];
            const toolActivities = applyToolEvent(current, chunk);
            if (toolActivities === current) return prev;
            const updated = [...prev];
            updated[lastIdx] = { ...lastMessage, toolActivities };
            return updated;
          });
        }
        break;

      case 'chart':
        if (chunk.chart && onDocumentRef.current) {
          // Attach the streaming reply's id so inline chart rendering can
          // place the chart under the correct message.
          onDocumentRef.current({
            type: 'chart',
            data: chunk.chart,
            title: chunk.chart.title,
            artifactId: chunk.artifactId ?? crypto.randomUUID(),
            messageId: streamingReplyId(),
          });
        }
        break;

      case 'block':
        // A story block: drawn under the streaming reply, like an inline chart.
        if (chunk.block && onDocumentRef.current) {
          onDocumentRef.current({
            type: 'block',
            data: chunk.block,
            title: chunk.block.title,
            artifactId: chunk.artifactId ?? crypto.randomUUID(),
            messageId: streamingReplyId(),
          });
        }
        break;

      case 'steer':
        // The agent just read a message sent into this run: it moves from
        // "waiting" to its place among the reply's steps.
        if (chunk.messageId && !appliedSteersRef.current.has(chunk.messageId)) {
          appliedSteersRef.current.add(chunk.messageId);
          const note = { messageId: chunk.messageId, content: chunk.content ?? '', senderEmail: chunk.senderEmail };
          setMessages((prev) => markNoteRead(prev, note));
          // The model may answer again after a late steer; let that text through.
          hasReceivedTextRef.current = false;
        }
        break;
      case 'questions':
        // The agent stopped to ask; the card renders under this reply.
        if (chunk.questions) {
          const pendingQuestions = chunk.questions;
          setMessages((prev) => {
            const lastIdx = prev.length - 1;
            const lastMessage = prev[lastIdx];
            if (!lastMessage || lastMessage.role !== 'assistant') return prev;
            const updated = [...prev];
            updated[lastIdx] = { ...lastMessage, pendingQuestions };
            return updated;
          });
        }
        break;

      case 'plan':
        if (chunk.plan) onPlanRef.current?.(chunk.plan);
        break;

      case 'error':
        setError(chunk.error || 'An error occurred');
        break;

      case 'done':
        // The run's events are over: a later chart belongs to the next run's reply.
        streamingReplyIdRef.current = null;
        // The reply streamed under a client id. Its id stays (charts under the
        // answer are keyed by it); the saved one is noted beside it, so links
        // to it (the plan's "Go to answer") work before any refetch.
        if (chunk.replyId) {
          const savedId = chunk.replyId;
          const connectionId = chunk.connectionId;
          const statementConnections = chunk.statementConnections;
          const querySources = chunk.querySources;
          setMessages((prev) => {
            const lastIdx = prev.length - 1;
            const last = prev[lastIdx];
            if (!last || last.role !== 'assistant' || last.id === savedId || last.savedId === savedId) return prev;
            const updated = [...prev];
            updated[lastIdx] = { ...last, savedId, ...(connectionId !== undefined && { connectionId }), ...(statementConnections && { statementConnections }), ...(querySources && { querySources }) };
            return updated;
          });
        }
        if (chunk.content) {
          const newSessionId = chunk.content;
          const isNewSession = !resolvedSessionId || resolvedSessionId !== newSessionId;
          setSessionId(newSessionId);
          if (isNewSession && onSessionChangeRef.current) {
            onSessionChangeRef.current(newSessionId);
          }
        }
        break;
    }
  }, []);

  const connectToEventStream = useCallback(
    async (runId: string, afterSeq: number, resolvedSessionId: string | null) => {
      // A newer connect supersedes this one: stop its stream and retry loop
      // so a stale retry can't clear the newer run's refs below.
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      lastSeqRef.current = afterSeq;

      try {
        // Connect failures and streams that end before `done` share one
        // count, reset by the next event, so a stream that keeps dropping
        // without sending anything backs off like a failed connect.
        let failures = 0;
        let sawDone = false;
        // A stream that ends or fails to read before `done` (a proxy or
        // server closing it, a network drop) resumes after the last event we
        // handled; the run goes on server-side either way.
        while (!sawDone) {
          // A 5xx, 408 or 429, or a network error, retries with the session
          // stream's backoff; 401/403/404 mean signed out, access gone or not
          // our run, so asking again won't change the answer.
          let response: Response | null = null;
          for (;;) {
            // A newer connect took over (it aborts us, so waitForRetry already
            // rejects, but guard the loop too): stop without touching its refs.
            if (abortControllerRef.current !== controller) {
              throw Object.assign(new Error('Superseded'), { name: 'AbortError' });
            }
            try {
              response = await fetch(
                `/api/runs/${runId}/events?after=${lastSeqRef.current}`,
                { signal: controller.signal },
              );
            } catch (err) {
              if (err instanceof Error && err.name === 'AbortError') throw err;
              response = null;
            }
            if (response?.ok) break;
            if (response && response.status < 500 && response.status !== 408 && response.status !== 429) {
              throw new Error('Failed to connect to event stream');
            }
            console.warn('[useChat] Run stream connect failed', response ? response.status : 'network');
            // Release the failed response's socket before backing off.
            await response?.body?.cancel()?.catch(() => {});
            await waitForRetry(streamRetryDelay(++failures), controller.signal);
          }

          const reader = response.body?.getReader();
          if (!reader) {
            throw new Error('No response body');
          }

          const decoder = new TextDecoder();
          let buffer = '';
          let sawEvent = false;

          // Stop on the `done` chunk rather than waiting for the server to close
          // the socket — a proxy can hold a finished response open, and the run
          // is over either way.
          try {
            while (!sawDone) {
              const { done, value } = await reader.read();
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                if (sawDone) break;
                if (!line.trim()) continue;

                try {
                  const chunk: StreamChunk = JSON.parse(line);
                  lastSeqRef.current++;
                  sawEvent = true;
                  failures = 0;

                  // Persist reconnection state
                  if (resolvedSessionId) {
                    setRunState(resolvedSessionId, runId, lastSeqRef.current);
                  }

                  processChunk(chunk, resolvedSessionId);

                  if (chunk.type === 'done') {
                    if (resolvedSessionId) {
                      clearRunState(resolvedSessionId);
                    }
                    setIsQueued(false);
                    sawDone = true;
                  }
                } catch {
                  // Ignore JSON parse errors for incomplete chunks
                }
              }
            }
          } catch (err) {
            // Stop, unmount or a newer connect: not a drop, don't resume.
            if (controller.signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            console.warn('[useChat] Run stream read failed', err);
          }
          reader.cancel().catch(() => {});
          if (sawDone) break;

          // The route also closes, with nothing to send, a run that ended
          // without a `done` (its terminal events failed to write): resuming
          // that would spin forever, so an empty stream asks the run's status
          // and ends the reply as before if the run is over.
          if (!sawEvent && (await runIsOver(runId, controller.signal))) break;
          console.warn('[useChat] Run stream ended before done; resuming after', lastSeqRef.current);
          await waitForRetry(streamRetryDelay(++failures), controller.signal);
        }

        // Mark streaming as complete
        setMessages((prev) => {
          const updated = [...prev];
          const lastIdx = updated.length - 1;
          const lastMessage = updated[lastIdx];
          if (lastMessage && lastMessage.role === 'assistant') {
            updated[lastIdx] = { ...lastMessage, isStreaming: false };
          }
          return updated;
        });
        // The run is over — don't hold "Running" on the refetch below.
        setIsLoading(false);

        // Refetch session to get real DB message IDs and sender info
        const finalSessionId = resolvedSessionId;
        if (finalSessionId) {
          // With loading off, the next message can go out before this lands.
          const since = sendCountRef.current;
          try {
            const sessionRes = await fetch(`/api/sessions?id=${finalSessionId}`);
            const sessionData = await sessionRes.json();
            if (sessionRes.ok && sessionData.messages) {
              const history = (sessionData.messages as SessionMessageRow[]).map(toChatMessage);
              setMessages((prev) => reloadKeepingNewSend(prev, history, sentAfter(sendOfMessageRef.current, since)));
              if (sessionData.members) {
                setMembers(sessionData.members);
              }
              if (sessionData.artifacts && onArtifactsRefreshRef.current) {
                onArtifactsRefreshRef.current(sessionData.artifacts as Artifact[]);
              }
            }
          } catch {
            // Non-critical
          }
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        setError(err instanceof Error ? err.message : 'An error occurred');
        streamingReplyIdRef.current = null;
        setMessages((prev) => {
          const updated = [...prev];
          const lastIdx = updated.length - 1;
          const lastMessage = updated[lastIdx];
          if (lastMessage && lastMessage.role === 'assistant' && !lastMessage.content) {
            return prev.slice(0, -1);
          }
          if (lastMessage && lastMessage.role === 'assistant') {
            updated[lastIdx] = { ...lastMessage, isStreaming: false };
          }
          return updated;
        });
      } finally {
        // A newer connect may already own these refs; clearing them would stop
        // its run's spinner and drop its abort handle. Only reset our own.
        if (abortControllerRef.current === controller) {
          setIsLoading(false);
          // Re-read the queue banner: this run is no longer "Running".
          setQueueVersion((v) => v + 1);
          setActiveRunId(null);
          activeRunIdRef.current = null;
          abortControllerRef.current = null;
        }
      }
    },
    [processChunk],
  );

  // Refetch the full session from DB and update messages + members.
  // `keepStreamingReply`: keep a reply still streaming (another run's). A
  // message sent before it lands (callers clear loading first) is kept too.
  const refetchSession = useCallback(async (sid: string, keepStreamingReply = false) => {
    const since = sendCountRef.current;
    try {
      const res = await fetch(`/api/sessions?id=${sid}`);
      const data = await res.json();
      if (res.ok && data.messages) {
        const history = (data.messages as SessionMessageRow[]).map(toChatMessage);
        setMessages((prev) =>
          reloadKeepingNewSend(prev, history, sentAfter(sendOfMessageRef.current, since), keepStreamingReply),
        );
        if (data.members) setMembers(data.members);
        if (data.artifacts && onArtifactsRefreshRef.current) {
          onArtifactsRefreshRef.current(data.artifacts as Artifact[]);
        }
      }
    } catch {
      // Non-critical
    }
  }, []);

  // Persistent session-level stream — handles events from all participants.
  // For the current user's own queued run it also triggers the per-run stream.
  const connectToSessionStream = useCallback(
    (sid: string, queuedRunId?: string, queuedReplyId?: string) => {
      if (sessionStreamAbortRef.current) {
        sessionStreamAbortRef.current.abort();
      }
      const controller = new AbortController();
      sessionStreamAbortRef.current = controller;

      // Reopen after the server or a proxy drops the connection; a dead session
      // stream silently freezes the queue banner on "Running". After a failed
      // connect, back off so a DB blip doesn't get every open tab asking every 2s.
      const reconnect = (failed = false) => {
        if (controller.signal.aborted) return;
        const failures = failed ? ++sessionStreamFailuresRef.current : 0;
        const delay = failures ? streamRetryDelay(failures) : SESSION_STREAM_RECONNECT_MS;
        const timer = setTimeout(() => {
          if (sessionStreamAbortRef.current === controller && !controller.signal.aborted) {
            // Until our queued run has started, the next connect must still
            // know it's ours, or its run_started reads as someone else's run.
            connectToSessionStreamRef.current?.(
              sid,
              handedOff ? undefined : queuedRunId,
              handedOff ? undefined : queuedReplyId,
            );
          }
        }, delay);
        // Unmount or a newer connect aborts this one: drop the pending retry.
        controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      };

      let handedOff = false;
      // The watched run settleMissedRuns found over and reloaded.
      let settledRunId: string | null = null;

      // The catch-up only replays runs still going or moved since this connect,
      // so a run that ended while the stream was down sends nothing. Ask for
      // the status of the runs this chat was waiting on instead. Not awaited,
      // so a slow answer doesn't hold up the stream's events.
      // - Our queued run may have started and finished: nothing would hand off
      //   and the chat stays on Queued.
      // - The run we watched (observedRunIdRef, cleared only by its done or
      //   Stop) may have ended: left set, it reads as live, holding the loading
      //   state and keeping its unfinished reply after the reload. It's often a
      //   collaborator's, so ask the session which runs are live.
      const settleMissedRuns = async (queuedId: string | null, observedId: string | null) => {
        try {
          const [queued, liveRunIds] = await Promise.all([
            queuedId ? readRun(queuedId, controller.signal) : null,
            observedId ? readLiveRunIds(sid, controller.signal) : null,
          ]);
          if (controller.signal.aborted) return;
          // Handed off meanwhile (run_started came first), or this chat no
          // longer waits on the run (stopped, or a newer message took over).
          const queuedOver =
            !!queued && FINISHED_RUN_STATUSES.has(queued.status ?? '') && !handedOff && activeRunIdRef.current === queuedId;
          // Its done or a Stop came first, or the catch-up replayed a newer run.
          // Read after this connect opened: a run not live then is over.
          const observedOver =
            !!observedId && !!liveRunIds && !liveRunIds.has(observedId) && observedRunIdRef.current === observedId;
          if (!queuedOver && !observedOver) return;
          if (observedOver) {
            observedRunIdRef.current = null;
            settledRunId = observedId;
          }
          if (queuedOver) {
            handedOff = true;
            setIsQueued(false);
            activeRunIdRef.current = null;
            setActiveRunId(null);
            // failRun saves no assistant message, so the refetch can't show why.
            if (queued.status === 'failed') setError(queued.error || 'An error occurred');
          }
          // A run still going: a collaborator's the catch-up replayed, or our
          // own (being started, or followed by the per-run stream). It keeps the
          // loading state until its own done, and its reply through the reload.
          const liveRun =
            observedRunIdRef.current !== null || abortControllerRef.current !== null || startingRunRef.current !== null;
          // Stop the waiting indicators now: refetchSession swallows a failure,
          // which would leave them up for good.
          if (!liveRun) {
            setIsLoading(false);
            // Our queued run, if it still waits its turn, keeps its indicator
            // (the reload may drop it; its run_started adds a new one).
            const waitingReplyId = queuedId && !queuedOver ? queuedReplyId : undefined;
            if (streamingReplyIdRef.current !== waitingReplyId) streamingReplyIdRef.current = null;
            setMessages((prev) =>
              prev.some((m) => m.isStreaming && m.id !== waitingReplyId)
                ? prev.map((m) => (m.isStreaming && m.id !== waitingReplyId ? { ...m, isStreaming: false } : m))
                : prev,
            );
          } else if (queuedOver && queuedReplyId) {
            // Only ours, by id: the live run's reply is then the last message
            // and the one streamingReplyIdRef follows.
            if (streamingReplyIdRef.current === queuedReplyId) streamingReplyIdRef.current = null;
            setMessages((prev) =>
              prev.some((m) => m.id === queuedReplyId && m.isStreaming)
                ? prev.map((m) => (m.id === queuedReplyId ? { ...m, isStreaming: false } : m))
                : prev,
            );
          }
          // With our placeholder stopped, this keeps only the live run's reply,
          // which its later events still stream into.
          await refetchSession(sid, liveRun);
        } catch {
          // Non-critical: the run_started replay still hands off a run that's going.
        }
      };

      const run = async () => {
        // An OK that closes before any event (the access check or catch-up
        // read threw) is still a failed connect, so it keeps backing off.
        let established = false;
        try {
          const res = await fetch(`/api/sessions/${sid}/stream`, {
            signal: controller.signal,
          });
          if (!res.ok) {
            // A 5xx passes (a DB blip, which also ends quiet streams); 401/403/404
            // mean signed out or access gone, and asking again won't change that.
            if (res.status >= 500) reconnect(true);
            return;
          }

          const reader = res.body?.getReader();
          if (!reader) return;

          const decoder = new TextDecoder();
          let buffer = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const event: SessionStreamEvent = JSON.parse(line);
                if (!established) {
                  established = true;
                  sessionStreamFailuresRef.current = 0;
                }
                // Finished and reloaded by settleMissedRuns: a catch-up replay
                // of it (it ended after this connect opened) would show its
                // reply a second time.
                if (handedOff && queuedRunId && event.runId === queuedRunId) continue;
                if (settledRunId && event.runId === settledRunId) continue;
                const isMyRun = event.runId === activeRunIdRef.current;

                if (event.type === 'queue_updated') {
                  setQueueVersion((v) => v + 1);
                  continue;
                }

                if (event.type === 'connected') {
                  setQueueVersion((v) => v + 1);
                  // On a reconnect, edits made meanwhile sent no event this
                  // stream saw. The first connect follows the caller's own load.
                  if (planStreamSidRef.current === sid) onPlanStaleRef.current?.();
                  planStreamSidRef.current = sid;
                  const waitingOn = queuedRunId && !handedOff ? queuedRunId : null;
                  if (waitingOn || observedRunIdRef.current) void settleMissedRuns(waitingOn, observedRunIdRef.current);
                  continue;
                }

                if (event.type === 'plan_updated') {
                  onPlanStaleRef.current?.();
                  continue;
                }

                if (event.type === 'presence_updated') {
                  onPresenceStaleRef.current?.();
                  continue;
                }

                if (event.type === 'run_started') {
                  if (event.runId === queuedRunId && event.runId) {
                    // Queued run has started — hand off to per-run stream
                    setIsQueued(false);
                    setIsLoading(true);
                    activeRunIdRef.current = event.runId;
                    setActiveRunId(event.runId);
                    // The run before ours may have refetched our placeholder away.
                    queueStreamingReply();
                    handedOff = true;
                    await connectToEventStream(event.runId, 0, sid);
                    // This loop stops here, so reopen the session stream —
                    // otherwise queue updates and others' runs go unseen.
                    if (sessionStreamAbortRef.current === controller) {
                      reconnect();
                    }
                    return;
                  }
                  // A run we don't own: someone else's, a fix-loop round the server
                  // started, or one already going when we connected (every connect
                  // replays run_started first). Show its message and a reply to
                  // stream into; without the reply, chunks land on the last saved one.
                  if (!isMyRun) {
                    // A reconnect replays a run we already follow from the start;
                    // resetting then would append its text a second time.
                    const following = observedRunIdRef.current === event.runId;
                    if (!following) hasReceivedTextRef.current = false;
                    observedRunIdRef.current = event.runId ?? null;
                    setIsLoading(true);
                    queueStreamingReply((prev) => {
                      // Avoid duplicating a message we already have (e.g. loaded from
                      // the DB by loadSession) if this run_started event races with it.
                      // Steers sort after the run's own message, so skip them.
                      // (A requeued steer is the queued run's own message, so it counts.)
                      const lastUserMessage = [...prev]
                        .reverse()
                        .find((m) => m.role === 'user' && (!m.steerStatus || m.steerStatus === 'requeued'));
                      return event.message && lastUserMessage?.content !== event.message
                        ? [
                            ...prev,
                            {
                              id: crypto.randomUUID(),
                              role: 'user' as const,
                              content: event.message,
                              senderEmail: event.senderEmail,
                              timestamp: new Date(),
                            },
                          ]
                        : prev;
                    }, following ? streamingReplyIdRef.current : null);
                  }
                } else if (event.type === 'run_event' && event.event) {
                  if (isMyRun) {
                    // My run is already handled by the per-run stream — skip to avoid double-processing
                    continue;
                  }
                  // Another participant's run event — process it
                  processChunk(event.event, sid);

                  if (event.event.type === 'done') {
                    if (observedRunIdRef.current === event.runId) observedRunIdRef.current = null;
                    setIsLoading(false);
                    setIsQueued(false);
                    // Refetch to get the persisted messages with proper IDs and attribution
                    await refetchSession(sid);
                  }
                }
              } catch {
                // Ignore parse errors
              }
            }
          }
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') return;
          console.warn('[useChat] Session stream error:', err);
          reconnect(true);
          return;
        }
        reconnect(!established);
      };

      void run();
    },
    [connectToEventStream, processChunk, refetchSession, queueStreamingReply],
  );

  const connectToSessionStreamRef = useRef(connectToSessionStream);
  useEffect(() => {
    connectToSessionStreamRef.current = connectToSessionStream;
  }, [connectToSessionStream]);

  // Maintain a persistent session stream connection whenever sessionId is set.
  // This lets all participants see each other's messages in real-time.
  useEffect(() => {
    if (!sessionId) return;
    // Another session's failures say nothing about this one.
    sessionStreamFailuresRef.current = 0;
    connectToSessionStream(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Clean up session stream on unmount
  useEffect(() => {
    return () => {
      sessionStreamAbortRef.current?.abort();
      // Also drops a pending per-run stream retry.
      abortControllerRef.current?.abort();
    };
  }, []);

  // Shared by every way of starting a run from this chat: show the message
  // optimistically, POST, then follow the run (or wait in the queue).
  const startRun = useCallback(
    async (
      content: string,
      post: () => Promise<Response>,
      images?: ImageAttachment[],
      files?: FileAttachment[],
      runOptions?: { steerable?: boolean },
    ) => {
      setError(null);
      setIsLoading(true);
      setIsQueued(false);
      setOwnRunSteerable(runOptions?.steerable ?? true);
      hasReceivedTextRef.current = false;

      // Add user message with sender attribution
      const userMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content,
        images,
        files,
        senderEmail: user?.email || undefined,
        timestamp: new Date(),
      };
      setMessages((prev) => [...prev, userMessage]);

      // Create assistant message placeholder
      const assistantMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: new Date(),
        isStreaming: true,
      };
      setMessages((prev) => [...prev, assistantMessage]);
      streamingReplyIdRef.current = assistantMessage.id;
      const send = ++sendCountRef.current;
      sendOfMessageRef.current.set(userMessage.id, send).set(assistantMessage.id, send);

      let resolveStarting: (runId: string | null) => void = () => {};
      const starting = new Promise<string | null>((resolve) => { resolveStarting = resolve; });
      startingRunRef.current = starting;
      setIsStartingRun(true);
      const settleStarting = (runId: string | null) => {
        resolveStarting(runId);
        if (startingRunRef.current === starting) {
          startingRunRef.current = null;
          setIsStartingRun(false);
        }
      };

      try {
        // Phase 1: POST to start the run
        const response = await post().catch((err) => {
          settleStarting(null);
          throw err;
        });

        if (!response.ok) settleStarting(null);

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error((errData as { error?: string }).error || 'Failed to send message');
        }

        const { runId, sessionId: newSessionId, queued, senderEmail } = await response.json();
        setActiveRunId(runId);
        activeRunIdRef.current = runId;
        settleStarting(queued ? null : runId);

        // The optimistic message was built from the client auth session, which
        // is still loading on a cold page load when a prompt auto-sends. Fill
        // the attribution from the server so the avatar never shows "?".
        if (!userMessage.senderEmail && typeof senderEmail === 'string' && senderEmail) {
          setMessages((prev) =>
            prev.map((m) => (m.id === userMessage.id ? { ...m, senderEmail } : m)),
          );
        }

        const resolvedSessionId = newSessionId || sessionId;
        if (newSessionId && newSessionId !== sessionId) {
          setSessionId(newSessionId);
          if (onSessionChangeRef.current) {
            onSessionChangeRef.current(newSessionId);
          }
        }

        if (queued) {
          // Show queued state — connect to session stream to wait for our turn
          setIsQueued(true);
          setIsLoading(false);
          if (resolvedSessionId) {
            connectToSessionStream(resolvedSessionId, runId, assistantMessage.id);
          }
        } else {
          // Phase 2: Connect to event stream
          await connectToEventStream(runId, 0, resolvedSessionId);
        }
      } catch (err) {
        settleStarting(null); // No-op once settled
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        setError(err instanceof Error ? err.message : 'An error occurred');
        setMessages((prev) => prev.slice(0, -2)); // Remove placeholder user + assistant messages
        setIsLoading(false);
      }
    },
    [sessionId, user?.email, connectToEventStream, connectToSessionStream],
  );

  const sendMessage = useCallback(
    (
      content: string,
      images?: ImageAttachment[],
      files?: FileAttachment[],
      // connectionIds: this message's Sources instead of the session's (a handoff's first message).
      // mentionInvites: sent from the composer, whose @mentions may invite (POST /api/chat).
      sendOptions?: { notifyOnComplete?: boolean; connectionIds?: string[]; mentionInvites?: boolean },
    ) => {
      const picked = sendOptions?.connectionIds ?? connectionIds;
      return startRun(
        content,
        async () =>
          fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: content,
              sessionId,
              images,
              files,
              model,
              ...(options.workflowId ? { workflowId: options.workflowId } : {}),
              ...(options.dashboardId ? { dashboardId: options.dashboardId } : {}),
              ...(options.paperId ? { paperId: options.paperId } : {}),
              ...(sendOptions?.notifyOnComplete ? { notifyOnComplete: true } : {}),
              ...(sendOptions?.mentionInvites ? { mentionInvites: true } : {}),
              // The "Visual story" setting, read at send time; sent only when off (on is the default).
              ...(readStoryBlocksSetting() ? {} : { storyBlocks: false }),
              // As the Sources picker shows them; the list is the page's one cached request.
              ...withConnectionIds(picked.length > 0 ? connectionIdsToSend(picked, await loadOrgConnections()) : undefined),
            }),
          }),
        images,
        files,
      );
    },
    [startRun, sessionId, options.workflowId, options.dashboardId, options.paperId, model, connectionIds],
  );

  // Dashboard certification: the review runs as a turn of this dashboard's
  // chat, started by its own endpoint so the server controls the prompt.
  const requestCertificationReview = useCallback(() => {
    if (!options.dashboardId) return Promise.resolve();
    const dashboardId = options.dashboardId;
    // The reviewer judges the dashboard on its own; its run isn't steerable.
    return startRun(
      CERTIFICATION_REVIEW_MESSAGE,
      () => fetch(`/api/dashboards/${dashboardId}/certify`, { method: 'POST' }),
      undefined,
      undefined,
      { steerable: false },
    );
  }, [startRun, options.dashboardId]);

  // Send a message into our own run that's going, instead of queueing it
  // behind. 'fallback' means there was nothing to steer —
  // the caller should send it as a normal message; 'failed' has set `error`.
  const steerMessage = useCallback(
    async (content: string, steerOptions?: { mentionInvites?: boolean }): Promise<SteerResult> => {
      // Shown in the running reply straight away, even while we wait for its id.
      const noteId = crypto.randomUUID();
      setMessages((prev) => addPendingNote(prev, { id: noteId, content, senderEmail: user?.email || undefined }));
      const drop = () => setMessages((prev) => removePendingNote(prev, noteId));

      const runId = activeRunIdRef.current ?? (await startingRunRef.current) ?? null;
      if (!runId) {
        drop();
        return 'fallback';
      }

      try {
        const res = await fetch(`/api/runs/${runId}/steer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: content, ...(steerOptions?.mentionInvites ? { mentionInvites: true } : {}) }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          status?: 'sent' | 'queued';
          messageId?: string;
          fallback?: boolean;
          error?: string;
        };
        if (res.status === 409 && data.fallback) {
          drop();
          return 'fallback';
        }
        if (!res.ok) throw new Error(data.error || 'Failed to send message');
        if (data.status === 'queued') {
          // The run ended first and the server queued it; the refetch at run
          // end shows it as the next message.
          drop();
          setQueueVersion((v) => v + 1);
          return 'queued';
        }
        // A no-op if the agent already read it (matched by text in markNoteRead).
        if (data.messageId) {
          const messageId = data.messageId;
          setMessages((prev) => renamePendingNote(prev, noteId, messageId));
        }
        return 'sent';
      } catch (err) {
        drop();
        setError(err instanceof Error ? err.message : 'Failed to send message');
        return 'failed';
      }
    },
    [user?.email],
  );

  const stopGeneration = useCallback(async () => {
    // Abort the event stream connection
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    // Abort session stream
    if (sessionStreamAbortRef.current) {
      sessionStreamAbortRef.current.abort();
    }

    // Cancel the run on the server: ours, or the one we're watching (the
    // server lets the session owner cancel any run in it).
    const runToCancel = activeRunId ?? observedRunIdRef.current;
    if (runToCancel) {
      try {
        await fetch(`/api/runs/${runToCancel}/cancel`, { method: 'POST' });
      } catch {
        // Best effort
      }
    }
    if (!activeRunId && observedRunIdRef.current) {
      // Nothing else ends a watched run's spinner once the stream is closed.
      observedRunIdRef.current = null;
      setIsLoading(false);
    }

    setIsQueued(false);
  }, [activeRunId]);

  const deleteMessage = useCallback(async (messageId: string) => {
    const res = await fetch(`/api/messages?id=${messageId}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || 'Failed to delete message');
    }
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
  }, []);

  const clearMessages = useCallback(() => {
    setMessages([]);
    setSessionId(null);
    setError(null);
    setIsQueued(false);
    setMembers([]);
    setConnectionIds([]);
  }, []);

  const loadSession = useCallback(async (id: string) => {
    // Skip if already loaded
    if (id === sessionId && messages.length > 0) {
      return;
    }

    try {
      const response = await fetch(`/api/sessions?id=${id}`);
      const data = await response.json();

      if (response.ok && data.messages) {
        const history = (data.messages as SessionMessageRow[]).map(toChatMessage);
        // The session stream may already be streaming a run into this thread
        // (it connects as soon as sessionId is set); keep that reply. Never
        // carry one over from a different session.
        const sameSession = id === sessionId;
        setSessionId(id);
        setMessages((prev) => (sameSession ? replaceWithHistory(prev, history) : history));
        setConnectionIds(lastPickedConnectionIds(data.messages as SessionMessageRow[]));
        if (data.members) {
          setMembers(data.members);
        }
        setCanEdit(data.canEdit ?? true);
        setCanDownload(data.canDownload === true);
        setError(null);

        // Check for active runs and auto-reconnect
        const runState = getRunState(id);
        if (runState) {
          // Verify the run is still active
          try {
            const runsRes = await fetch(`/api/runs?sessionId=${id}&status=running`);
            const activeRuns = await runsRes.json();
            if (Array.isArray(activeRuns) && activeRuns.length > 0) {
              const activeRun = activeRuns[0];
              setIsLoading(true);
              activeRunIdRef.current = activeRun.id;
              setActiveRunId(activeRun.id);
              // Not known after a reload; the server refuses what it must (fallback).
              setOwnRunSteerable(true);
              hasReceivedTextRef.current = false;

              // The session stream may have added one already
              queueStreamingReply();

              // Reconnect to event stream. Not awaited: it resolves only when
              // the run ends, and callers wait on loadSession for the history.
              // The stored seq counts events of the stored run only; if the
              // active run is a different one (the stored run ended and a new
              // one started), replay it from the start.
              const after = runState.runId === activeRun.id ? runState.lastSeq : 0;
              void connectToEventStream(activeRun.id, after, id);
            } else {
              // Run finished while we were away — clear stale state
              clearRunState(id);
            }
          } catch {
            clearRunState(id);
          }
        }
      } else {
        setCanDownload(false);
        setError('Session not found');
      }
    } catch (err) {
      console.error('Failed to load session:', err);
      setCanDownload(false);
      setError('Failed to load conversation');
    }
  }, [sessionId, messages.length, connectToEventStream, queueStreamingReply]);

  return {
    messages,
    isLoading,
    isQueued,
    queueVersion,
    sessionId,
    error,
    activeRunId,
    canSteer: isLoading && !isQueued && ownRunSteerable && (activeRunId !== null || isStartingRun),
    members,
    canEdit,
    canDownload,
    sendMessage,
    steerMessage,
    requestCertificationReview,
    stopGeneration,
    clearMessages,
    deleteMessage,
    loadSession,
    setMembers,
    connectionIds,
    setConnectionIds,
  };
}

function withConnectionIds(ids: string[] | undefined): { connectionIds?: string[] } {
  return ids ? { connectionIds: ids } : {};
}

/** The Sources the session's last user message was sent with (`connection_ids`); none = every connection. */
function lastPickedConnectionIds(rows: SessionMessageRow[]): string[] {
  const last = rows.findLast((m) => m.role === 'user');
  const stored = last?.metadata?.connection_ids;
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
}
