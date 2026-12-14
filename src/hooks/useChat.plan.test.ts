// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { SessionPlan } from '@/lib/plans/types';

/**
 * useChat hands the plan's live updates to its caller (usePlan): a `plan` run
 * event from the session stream goes to onPlan, and a user's edit elsewhere
 * (`plan_updated`) or a reconnect asks for a reload through onPlanStale.
 */

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useModelMode', () => ({ useModelMode: () => ({ model: 'default' }) }));

const { useChat } = await import('./useChat');

const plan: SessionPlan = {
  id: 'p1',
  sessionId: 's1',
  purpose: 'Why did ARR dip?',
  steps: [{ id: 's1', title: 'Find tables', status: 'in_progress' }],
  version: 2,
  updatedBy: 'agent',
  updatedAt: '2026-11-13T00:00:00.000Z',
};

/** Like stream(), but one event at a time, as a live run sends them. */
function paced(events: unknown[], signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      signal?.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      for (const e of events) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(e) + '\n'));
        await new Promise((r) => setTimeout(r, 200));
      }
    },
  });
  return new Response(body);
}

function stream(events: unknown[], signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
      // Stay open until the hook aborts, so it doesn't reconnect.
      signal?.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    },
  });
  return new Response(body);
}

beforeEach(() => {
  sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/sessions?id=s1') return Promise.resolve(Response.json({ messages: [], members: [] }));
      if (url === '/api/sessions/s1/stream') {
        return Promise.resolve(
          stream(
            [
              { type: 'connected', sessionId: 's1', role: 'owner' },
              { type: 'run_event', runId: 'someone-elses-run', seq: 1, event: { type: 'plan', plan } },
              { type: 'plan_updated' },
            ],
            init?.signal,
          ),
        );
      }
      return new Promise(() => {});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useChat plan events', () => {
  it('passes plan events to onPlan and asks for a reload on a user edit, not on the first connect', async () => {
    const onPlan = vi.fn();
    const onPlanStale = vi.fn();
    const { result } = renderHook(() => useChat({ initialSessionId: 's1', onPlan, onPlanStale }));
    await act(() => result.current.loadSession('s1'));
    await waitFor(() => expect(onPlan).toHaveBeenCalledWith(plan));
    await waitFor(() => expect(onPlanStale).toHaveBeenCalledTimes(1));
  });
});

describe('useChat reply id', () => {
  const stubRun = (connectionId: string | null, statementConnections?: { sql: string; connection: string }[], querySources?: { connection: string; queries: number }[]) => {
    let sessionLoads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/sessions?id=s1') {
          return sessionLoads++ === 0 ? Promise.resolve(Response.json({ messages: [], members: [] })) : new Promise(() => {});
        }
        if (url === '/api/sessions/s1/stream') {
          return Promise.resolve(
            paced(
              [
                { type: 'connected', sessionId: 's1', role: 'owner' },
                { type: 'run_started', runId: 'r1', message: 'Why did ARR dip?' },
                { type: 'run_event', runId: 'r1', seq: 1, event: { type: 'text', content: 'Because.' } },
                { type: 'run_event', runId: 'r1', seq: 2, event: { type: 'done', content: 's1', replyId: 'reply-db-id', connectionId, statementConnections, querySources } },
              ],
              init?.signal,
            ),
          );
        }
        return new Promise(() => {});
      }),
    );
  };

  // Ran on several connections: its null is kept apart from a reply from before #657, which records none.
  it('keeps the null connection of a reply that ran on several connections, before any refetch', async () => {
    stubRun(null);
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    await waitFor(() => expect(result.current.messages.at(-1)?.savedId).toBe('reply-db-id'));
    expect(result.current.messages.at(-1)!.connectionId).toBeNull();
  });

  it('keeps the connection each statement ran on, before any refetch', async () => {
    const statements = [{ sql: 'SELECT 1', connection: 'sales' }];
    stubRun(null, statements);
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    await waitFor(() => expect(result.current.messages.at(-1)?.savedId).toBe('reply-db-id'));
    expect(result.current.messages.at(-1)!.statementConnections).toEqual(statements);
  });

  it('keeps the connections its SQL ran on, for its Sources line, before any refetch', async () => {
    const sources = [{ connection: 'finance', queries: 2 }, { connection: 'marketing', queries: 1 }];
    stubRun(null, undefined, sources);
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    await waitFor(() => expect(result.current.messages.at(-1)?.savedId).toBe('reply-db-id'));
    expect(result.current.messages.at(-1)!.querySources).toEqual(sources);
  });

  it("notes the saved id on done and keeps the reply's own id, so its charts stay under it", async () => {
    let sessionLoads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/sessions?id=s1') {
          // The post-run refetch never lands: nothing may depend on it.
          return sessionLoads++ === 0 ? Promise.resolve(Response.json({ messages: [], members: [] })) : new Promise(() => {});
        }
        if (url === '/api/sessions/s1/stream') {
          return Promise.resolve(
            paced(
              [
                { type: 'connected', sessionId: 's1', role: 'owner' },
                { type: 'run_started', runId: 'r1', message: 'Why did ARR dip?' },
                { type: 'run_event', runId: 'r1', seq: 1, event: { type: 'chart', chart: { type: 'bar', title: 'ARR', data: [] }, artifactId: 'a1' } },
                { type: 'run_event', runId: 'r1', seq: 2, event: { type: 'text', content: 'Because.' } },
                { type: 'run_event', runId: 'r1', seq: 3, event: { type: 'done', content: 's1', replyId: 'reply-db-id', connectionId: 'finance' } },
              ],
              init?.signal,
            ),
          );
        }
        return new Promise(() => {});
      }),
    );
    // Charts made during the run are grouped under the reply by its id
    // (MessageList: a.message_id === message.id), so that id must survive done.
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    await waitFor(() => expect(result.current.messages.at(-1)?.content).toBe('Because.'));
    const streamedId = result.current.messages.at(-1)!.id;
    await waitFor(() => expect(result.current.messages.at(-1)?.savedId).toBe('reply-db-id'));
    expect(result.current.messages.at(-1)!.id).toBe(streamedId);
    // Its Download CSV posts the connection it ran on before any refetch.
    expect(result.current.messages.at(-1)!.connectionId).toBe('finance');
  });
});

describe('toChatMessage', () => {
  it("reads a saved reply's connection from its metadata", async () => {
    const { toChatMessage } = await import('./useChat');
    const row = { id: 'm1', role: 'assistant', content: 'A', created_at: '2026-11-24T00:00:00.000Z' };
    expect(toChatMessage({ ...row, metadata: { connection_id: 'finance' } }).connectionId).toBe('finance');
    expect(toChatMessage({ ...row, metadata: null }).connectionId).toBeUndefined();
    // Ran on several: kept apart from a reply from before #657, which records none.
    expect(toChatMessage({ ...row, metadata: { connection_id: null } }).connectionId).toBeNull();
  });

  it("reads a saved reply's statements' connections from its metadata", async () => {
    const { toChatMessage } = await import('./useChat');
    const row = { id: 'm1', role: 'assistant', content: 'A', created_at: '2026-11-24T00:00:00.000Z' };
    const statements = [{ sql: 'SELECT 1', connection: 'sales' }];
    expect(toChatMessage({ ...row, metadata: { connection_id: null, statement_connections: statements } }).statementConnections).toEqual(statements);
    expect(toChatMessage({ ...row, metadata: { connection_id: 'finance' } }).statementConnections).toBeUndefined();
  });

  it("reads a saved reply's Sources from its metadata", async () => {
    const { toChatMessage } = await import('./useChat');
    const row = { id: 'm1', role: 'assistant', content: 'A', created_at: '2026-11-24T00:00:00.000Z' };
    const sources = [{ connection: 'finance', queries: 2 }, { connection: 'marketing', queries: 1 }];
    expect(toChatMessage({ ...row, metadata: { connection_id: null, query_sources: sources } }).querySources).toEqual(sources);
    expect(toChatMessage({ ...row, metadata: { connection_id: 'finance' } }).querySources).toBeUndefined();
  });

  it("shows a comment run's readable thread, keeping its model input as content", async () => {
    const { toChatMessage } = await import('./useChat');
    const { shownText } = await import('@/lib/chat/answer-text');
    const row = { id: 'm1', role: 'user', content: '<comment_thread>[]</comment_thread>', created_at: '2026-11-24T00:00:00.000Z' };
    const message = toChatMessage({ ...row, metadata: { display_text: 'a@acme.com: @query check it' } });
    expect(message.content).toBe('<comment_thread>[]</comment_thread>');
    expect(shownText(message)).toBe('a@acme.com: @query check it');
    expect(shownText(toChatMessage({ ...row, metadata: null }))).toBe('<comment_thread>[]</comment_thread>');
  });
});
