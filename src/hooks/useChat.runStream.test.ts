// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

/**
 * The per-run stream retries a failed connect like the session stream:
 * after a 5xx or a network error with a doubling delay, from the same seq; after
 * a 401/403/404 it gives up. A session stream retry keeps the queued run's id, so
 * the run still hands off to its own stream when it starts.
 *
 * A stream that ends or fails to read before `done` resumes after the last
 * event with the same backoff, unless the run is already over.
 */

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useModelMode', () => ({ useModelMode: () => ({ model: 'default' }) }));

const { useChat } = await import('./useChat');

/** A stream that sends `events`, then stays open until the hook aborts it (or ends, with `end`). */
function stream(events: unknown[], signal?: AbortSignal | null, end = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (events.length) controller.enqueue(new TextEncoder().encode(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
      if (end) controller.close();
      else signal?.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    },
  });
  return new Response(body);
}

type Answer = number | 'network' | Response | ((signal?: AbortSignal | null) => Response | Promise<Response>);

/**
 * Answers each URL's requests in order (the last answer repeats) and records
 * when each was made. Unlisted URLs hang.
 */
function stubFetch(routes: Record<string, Answer[]>) {
  const calls: Record<string, number[]> = {};
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      urls.push(url);
      const key = Object.keys(routes).find((k) => url.startsWith(k));
      if (!key) return new Promise(() => {});
      const seen = (calls[key] ??= []);
      seen.push(Date.now());
      const answers = routes[key];
      const answer = answers[Math.min(seen.length - 1, answers.length - 1)];
      if (answer === 'network') return Promise.reject(new TypeError('Failed to fetch'));
      if (typeof answer === 'number') return Promise.resolve(Response.json({ error: 'x' }, { status: answer }));
      if (typeof answer === 'function') return Promise.resolve(answer(init?.signal));
      return Promise.resolve(answer.clone());
    }),
  );
  return { calls, urls };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const gaps = (times: number[] = []) => times.slice(1).map((t, i) => t - times[i]);

const done = () => stream([{ type: 'text', content: 'hi' }, { type: 'done' }], null, true);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useChat per-run stream retry', () => {
  it('retries a 5xx or network error with a doubling delay, from the same seq, and streams the run', async () => {
    const { calls, urls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [503, 'network', 502, done],
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
    });
    const { result } = renderHook(() => useChat());
    await act(async () => {
      void result.current.sendMessage('hello');
    });
    await advance(0);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);
    expect(result.current.isLoading).toBe(true);

    await advance(30_000);
    expect(gaps(calls['/api/runs/r1/events'])).toEqual([2000, 4000, 8000]);
    expect(urls.filter((u) => u.startsWith('/api/runs/r1/events')).every((u) => u.endsWith('?after=0'))).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.isLoading).toBe(false);
  });

  it.each([401, 403, 404])('gives up after a %i', async (status) => {
    const { calls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [status, done],
    });
    const { result } = renderHook(() => useChat());
    await act(async () => {
      void result.current.sendMessage('hello');
    });
    await advance(60_000);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);
    expect(result.current.error).toBe('Failed to connect to event stream');
    expect(result.current.isLoading).toBe(false);
  });

  it('drops the pending retry on stop and on unmount', async () => {
    const { calls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [503],
      '/api/runs/r1/cancel': [Response.json({ ok: true })],
    });
    const { result, unmount } = renderHook(() => useChat());
    await act(async () => {
      void result.current.sendMessage('hello');
    });
    await advance(0);
    await act(() => result.current.stopGeneration());
    await advance(60_000);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);

    await act(async () => {
      void result.current.sendMessage('again');
    });
    await advance(0);
    expect(calls['/api/runs/r1/events']).toHaveLength(2);
    unmount();
    await advance(60_000);
    expect(calls['/api/runs/r1/events']).toHaveLength(2);
  });

  it('hands a queued run off to its run stream after the session stream got a 503', async () => {
    const { calls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r2', sessionId: 's1', queued: true })],
      '/api/sessions/s1/stream': [
        // The stream the open session already had, then the queued run's own connect.
        (signal) => stream([{ type: 'connected', sessionId: 's1', role: 'owner' }], signal),
        503,
        (signal) =>
          stream(
            [
              { type: 'connected', sessionId: 's1', role: 'owner' },
              { type: 'run_started', runId: 'r2', message: 'hello' },
            ],
            signal,
          ),
      ],
      '/api/runs/r2/events': [done],
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    await act(async () => {
      void result.current.sendMessage('hello');
    });
    await advance(0);
    expect(result.current.isQueued).toBe(true);
    expect(calls['/api/sessions/s1/stream']).toHaveLength(2);

    await advance(1999);
    expect(calls['/api/runs/r2/events']).toBeUndefined();
    await advance(1);
    expect(calls['/api/sessions/s1/stream']).toHaveLength(3);
    expect(calls['/api/runs/r2/events']).toHaveLength(1);
    expect(result.current.isQueued).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('a stale connect retrying does not clear the refs of a newer run started while it waits', async () => {
    const { calls } = stubFetch({
      // Two sends: the first run's stream keeps 503-ing (stays in backoff),
      // the second connects and streams.
      '/api/chat': [
        Response.json({ runId: 'r1', sessionId: 's1', queued: false }),
        Response.json({ runId: 'r2', sessionId: 's1', queued: false }),
      ],
      '/api/runs/r1/events': [503],
      '/api/runs/r2/events': [(signal) => stream([{ type: 'text', content: 'hi' }], signal)],
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
    });
    const { result } = renderHook(() => useChat());
    await act(async () => {
      void result.current.sendMessage('a');
    });
    await advance(0);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      void result.current.sendMessage('b');
    });
    await advance(0);
    expect(calls['/api/runs/r2/events']).toHaveLength(1);
    expect(result.current.activeRunId).toBe('r2');
    expect(result.current.isLoading).toBe(true);

    // The stale r1 loop was aborted when r2 took over: no further r1 connects,
    // and r2's run (still open) keeps its refs and spinner.
    await advance(30_000);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);
    expect(result.current.activeRunId).toBe('r2');
    expect(result.current.isLoading).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('reconnects a loaded session from after=0 when the stored seq belongs to a run that ended', async () => {
    sessionStorage.setItem('run:s1', JSON.stringify({ runId: 'rOld', lastSeq: 5 }));
    const { urls } = stubFetch({
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
      '/api/runs?sessionId=s1&status=running': [Response.json([{ id: 'rNew' }])],
      '/api/runs/rNew/events': [(signal) => stream([], signal)],
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    await advance(0);
    expect(urls).toContain('/api/runs/rNew/events?after=0');
    expect(urls.some((u) => u.startsWith('/api/runs/rNew/events?after=5'))).toBe(false);
  });

  it('resumes from the stored seq when it belongs to the still-running run', async () => {
    sessionStorage.setItem('run:s1', JSON.stringify({ runId: 'rNew', lastSeq: 5 }));
    const { urls } = stubFetch({
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
      '/api/runs?sessionId=s1&status=running': [Response.json([{ id: 'rNew' }])],
      '/api/runs/rNew/events': [(signal) => stream([], signal)],
    });
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    await advance(0);
    expect(urls).toContain('/api/runs/rNew/events?after=5');
  });
});

describe('useChat per-run stream resume', () => {
  const reply = (result: { current: ReturnType<typeof useChat> }) => result.current.messages.at(-1);
  const send = async (result: { current: ReturnType<typeof useChat> }) => {
    await act(async () => {
      void result.current.sendMessage('hello');
    });
    await advance(0);
  };

  it('resumes with ?after=<seq> when the stream closes before done, keeping the reply streaming', async () => {
    const { calls, urls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [
        () => stream([{ type: 'text', content: 'a' }, { type: 'text', content: 'b' }], null, true),
        (signal) => stream([{ type: 'text', content: 'c' }], signal),
      ],
    });
    const { result } = renderHook(() => useChat());
    await send(result);
    expect(reply(result)).toMatchObject({ role: 'assistant', content: 'a', isStreaming: true });
    expect(result.current.isLoading).toBe(true);

    await advance(1999);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);
    await advance(1);
    expect(urls.filter((u) => u.startsWith('/api/runs/r1/events'))).toEqual([
      '/api/runs/r1/events?after=0',
      '/api/runs/r1/events?after=2',
    ]);
    expect(reply(result)).toMatchObject({ content: 'a', isStreaming: true });
    expect(result.current.isLoading).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('resumes after a read error mid-run instead of showing an error', async () => {
    // One event, then the next read fails (erroring at once would drop the queued event).
    const broken = () => {
      let pulls = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'text', content: 'a' }) + '\n'));
            else controller.error(new TypeError('network error'));
          },
        }),
      );
    };
    const { urls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [broken, done],
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
    });
    const { result } = renderHook(() => useChat());
    await send(result);
    expect(result.current.error).toBeNull();
    expect(result.current.isLoading).toBe(true);

    await advance(2000);
    expect(urls).toContain('/api/runs/r1/events?after=1');
    expect(result.current.error).toBeNull();
    expect(result.current.isLoading).toBe(false);
  });

  it('backs off while resumed streams close with nothing sent, and resets after an event', async () => {
    const { calls, urls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [
        () => stream([{ type: 'text', content: 'a' }], null, true),
        () => stream([], null, true),
        () => stream([], null, true),
        () => stream([{ type: 'text', content: 'b' }], null, true),
        (signal) => stream([], signal),
      ],
      '/api/runs/r1': [Response.json({ id: 'r1', status: 'running' })],
    });
    const { result } = renderHook(() => useChat());
    await send(result);
    await advance(30_000);
    expect(gaps(calls['/api/runs/r1/events'])).toEqual([2000, 4000, 8000, 2000]);
    expect(urls.filter((u) => u.startsWith('/api/runs/r1/events'))).toEqual([
      '/api/runs/r1/events?after=0',
      '/api/runs/r1/events?after=1',
      '/api/runs/r1/events?after=1',
      '/api/runs/r1/events?after=1',
      '/api/runs/r1/events?after=2',
    ]);
    expect(result.current.isLoading).toBe(true);
  });

  it('ends the reply as before when the stream closes empty and the run is already over', async () => {
    const { calls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [() => stream([{ type: 'text', content: 'a' }], null, true), () => stream([], null, true)],
      '/api/runs/r1': [Response.json({ id: 'r1', status: 'failed' })],
      '/api/sessions?id=s1': [Response.json({ messages: [] })],
    });
    const { result } = renderHook(() => useChat());
    await send(result);
    await advance(60_000);
    expect(calls['/api/runs/r1/events']).toHaveLength(2);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('does not resume after stop', async () => {
    const { calls } = stubFetch({
      '/api/chat': [Response.json({ runId: 'r1', sessionId: 's1', queued: false })],
      '/api/runs/r1/events': [() => stream([{ type: 'text', content: 'a' }], null, true)],
      '/api/runs/r1/cancel': [Response.json({ ok: true })],
    });
    const { result } = renderHook(() => useChat());
    await send(result);
    await act(() => result.current.stopGeneration());
    await advance(60_000);
    expect(calls['/api/runs/r1/events']).toHaveLength(1);
  });
});

describe('useChat message sent while a finished run reloads the thread', () => {
  it('keeps its placeholder through the reload and streams its reply into it', async () => {
    const rows = [
      { id: 'm1', role: 'user', content: 'hello', created_at: '2026-12-01T00:00:00Z' },
      { id: 'm2', role: 'assistant', content: 'hi', created_at: '2026-12-01T00:00:01Z' },
    ];
    const { calls } = stubFetch({
      '/api/chat': [
        Response.json({ runId: 'r1', sessionId: 's1', queued: false }),
        Response.json({ runId: 'r2', sessionId: 's1', queued: false }),
      ],
      '/api/runs/r1/events': [done],
      '/api/runs/r2/events': [(signal) => stream([{ type: 'text', content: 'second answer' }], signal)],
      // r1's reload, still in flight when the next message goes out.
      '/api/sessions?id=s1': [
        () => new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ messages: rows })), 200)),
      ],
    });
    const { result } = renderHook(() => useChat());
    await act(async () => {
      void result.current.sendMessage('hello');
    });
    await advance(0);
    expect(calls['/api/sessions?id=s1']).toHaveLength(1);
    expect(result.current.isLoading).toBe(false);

    await act(async () => {
      void result.current.sendMessage('next q');
    });
    await advance(200);

    expect(result.current.isLoading).toBe(true);
    expect(result.current.messages.map((m) => [m.role, m.content, m.isStreaming])).toEqual([
      ['user', 'hello', undefined],
      ['assistant', 'hi', undefined],
      ['user', 'next q', undefined],
      ['assistant', 'second answer', true],
    ]);
  });
});
