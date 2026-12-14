'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toolActivityLabel, extractToolErrorMessage, toChatMessage, type SessionMessageRow } from '@/hooks/useChat';
import { useAuth } from '@/hooks/useAuth';
import type { ChatMessage, ToolActivity } from '@/types';
import type { PendingQuestions } from '@/lib/ask-user';
import type { SessionPlan } from '@/lib/plans/types';

interface StreamChunk {
  type: string;
  content?: string;
  error?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: unknown;
  toolIsError?: boolean;
  questions?: PendingQuestions;
  plan?: SessionPlan;
  replyId?: string;
}

export interface BuilderToolEvent {
  toolName: string;
  result: unknown;
  isError: boolean;
}

interface Options {
  workflowId: string | null;
  onToolUse?: (e: { toolName: string; input?: Record<string, unknown> }) => void;
  onToolResult?: (e: BuilderToolEvent) => void;
  /** Fires when a run's stream attaches and when it ends (done, error, abort). */
  onRunStart?: () => void;
  onRunEnd?: () => void;
  /** The builder wrote the session plan. */
  onPlan?: (plan: SessionPlan) => void;
}

/**
 * Chat state for the double-agent builder: posts to /api/double-agent/chat and
 * follows the run's event stream. `onToolResult` fires as each builder tool
 * finishes, which is how the workbench live-syncs files the agent writes.
 *
 * Runs are fire-and-forget on the server, so a reload mid-build loses nothing
 * there — `resume(sessionId)` restores the transcript and re-attaches to the
 * active run, whose stream replays from the start (rebuilding the build view).
 */
export function useBuilderChat(opts: Options) {
  const { user } = useAuth();
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isQueued, setIsQueued] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const live = useRef(opts);
  useEffect(() => {
    live.current = opts;
  });

  const patchLast = (patch: Partial<ChatMessage>) =>
    setMessages((prev) => {
      const updated = [...prev];
      const last = updated[updated.length - 1];
      if (last?.role === 'assistant') updated[updated.length - 1] = { ...last, ...patch };
      return updated;
    });

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    live.current.onRunEnd?.();
    setIsLoading(false);
    patchLast({ isStreaming: false });
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  /** Stream a run's events into the last (assistant) message until it finishes. */
  const followRun = useCallback(async (runId: string) => {
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;

    const streamRes = await fetch(`/api/runs/${runId}/events?after=0`, { signal: abort.signal });
    if (!streamRes.ok || !streamRes.body) throw new Error('Failed to connect to event stream');

    live.current.onRunStart?.();
    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let thinking = '';
    const activities: ToolActivity[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(line);
        } catch {
          continue;
        }
        switch (chunk.type) {
          case 'text':
            if (chunk.content) {
              text += chunk.content;
              patchLast({ content: text });
            }
            break;
          case 'thinking':
            if (chunk.content && !thinking.includes(chunk.content.trim())) {
              thinking = thinking ? `${thinking}\n\n${chunk.content}` : chunk.content;
              patchLast({ thinking });
            }
            break;
          case 'tool_use':
            if (chunk.toolName) {
              activities.push({
                id: `${chunk.toolName}-${crypto.randomUUID()}`,
                toolName: chunk.toolName,
                label: toolActivityLabel(chunk.toolName, chunk.toolInput),
                status: 'running',
              });
              patchLast({ toolActivities: [...activities] });
              live.current.onToolUse?.({ toolName: chunk.toolName, input: chunk.toolInput });
            }
            break;
          case 'tool_result':
            if (chunk.toolName) {
              for (let i = activities.length - 1; i >= 0; i--) {
                if (activities[i].toolName === chunk.toolName && activities[i].status === 'running') {
                  activities[i] = {
                    ...activities[i],
                    status: chunk.toolIsError ? 'error' : 'done',
                    ...(chunk.toolIsError ? { errorMessage: extractToolErrorMessage(chunk.toolResult) } : {}),
                  };
                  break;
                }
              }
              patchLast({ toolActivities: [...activities] });
              live.current.onToolResult?.({ toolName: chunk.toolName, result: chunk.toolResult, isError: !!chunk.toolIsError });
            }
            break;
          case 'questions':
            if (chunk.questions) patchLast({ pendingQuestions: chunk.questions });
            break;
          case 'plan':
            if (chunk.plan) live.current.onPlan?.(chunk.plan);
            break;
          case 'error':
            setError(chunk.error ?? 'An error occurred');
            break;
          case 'done':
            live.current.onRunEnd?.();
            // The saved reply's id, so the plan can link to it.
            patchLast({ isStreaming: false, ...(chunk.replyId && { savedId: chunk.replyId }) });
            setIsLoading(false);
            setIsQueued(false);
            break;
        }
      }
    }
    live.current.onRunEnd?.();
    setIsLoading(false);
    patchLast({ isStreaming: false });
  }, []);

  const fail = useCallback((err: unknown) => {
    if (err instanceof Error && err.name === 'AbortError') return;
    live.current.onRunEnd?.();
    setError(err instanceof Error ? err.message : 'Failed to send message');
    setIsLoading(false);
    patchLast({ isStreaming: false });
  }, []);

  const sendMessage = useCallback(
    async (content: string) => {
      setError(null);
      setIsLoading(true);
      setIsQueued(false);
      setMessages((prev) => [
        ...prev,
        // Sender drives the message avatar (initials); without it the bubble shows "?".
        { id: crypto.randomUUID(), role: 'user', content, timestamp: new Date(), senderEmail: user?.email ?? undefined },
        { id: crypto.randomUUID(), role: 'assistant', content: '', timestamp: new Date(), isStreaming: true, toolActivities: [] },
      ]);

      try {
        const res = await fetch('/api/double-agent/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: content, sessionId, workflowId: live.current.workflowId ?? undefined }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error || 'Failed to send');
        }
        const { runId, sessionId: newSessionId, queued, senderEmail } = await res.json();
        // The auth session can still be loading on a cold page; the server knows.
        if (senderEmail && !user?.email) {
          setMessages((prev) => prev.map((m) => (m.role === 'user' && !m.senderEmail ? { ...m, senderEmail } : m)));
        }
        if (newSessionId && newSessionId !== sessionId) setSessionId(newSessionId);
        if (queued) setIsQueued(true);
        await followRun(runId);
      } catch (err) {
        fail(err);
      }
    },
    [sessionId, followRun, fail, user?.email],
  );

  /** Restore a builder session after a reload, re-attaching to a run still in flight. */
  const resume = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/sessions?id=${id}`);
        if (!res.ok) return;
        const data = (await res.json()) as { messages?: SessionMessageRow[] };
        const restored = (data.messages ?? []).map(toChatMessage);
        setSessionId(id);

        const runsRes = await fetch(`/api/runs?sessionId=${id}&status=running`);
        const active = runsRes.ok ? ((await runsRes.json()) as Array<{ id: string }>) : [];
        if (!Array.isArray(active) || active.length === 0) {
          setMessages(restored);
          return;
        }
        // The in-flight answer isn't persisted until the run ends; the replayed stream rebuilds it.
        setMessages([
          ...restored,
          { id: crypto.randomUUID(), role: 'assistant', content: '', timestamp: new Date(), isStreaming: true, toolActivities: [] },
        ]);
        setIsLoading(true);
        await followRun(active[0].id);
      } catch (err) {
        fail(err);
      }
    },
    [followRun, fail],
  );

  return { messages, isLoading, isQueued, error, sessionId, sendMessage, resume, stop };
}
