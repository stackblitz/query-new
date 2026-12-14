// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

/**
 * The session stream reconnects when it ends: after a 5xx or a
 * network error with a doubling delay (2s, 4s, … up to 30s), reset once a
 * connect delivers its first event (an OK that closes empty still counts as a
 * failure); after a 401/403/404 it stops, since asking again won't help.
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

type Answer = number | 'network' | 'open' | 'ends' | 'empty' | 'connected';
/** Answers the session stream's connects in order; the last answer repeats. */
function stubStream(answers: Answer[]) {
  const connects: number[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (url !== '/api/sessions/s1/stream') return new Promise(() => {});
      connects.push(Date.now());
      const answer = answers[Math.min(connects.length - 1, answers.length - 1)];
      if (answer === 'network') return Promise.reject(new TypeError('Failed to fetch'));
      if (answer === 'open' || answer === 'ends') {
        return Promise.resolve(stream([{ type: 'connected', sessionId: 's1', role: 'owner' }, { type: 'queue_updated' }], init?.signal, answer === 'ends'));
      }
      // OK, then closes: with no events, or after just `connected`.
      if (answer === 'empty') return Promise.resolve(stream([], null, true));
      if (answer === 'connected') return Promise.resolve(stream([{ type: 'connected', sessionId: 's1', role: 'owner' }], null, true));
      return Promise.resolve(Response.json({ error: 'x' }, { status: answer }));
    }),
  );
  return connects;
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useChat session stream reconnect', () => {
  it('reconnects after a 503 and resumes live updates', async () => {
    const connects = stubStream([503, 'open']);
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    expect(connects).toHaveLength(1);
    const before = result.current.queueVersion;

    await advance(1999);
    expect(connects).toHaveLength(1);
    await advance(1);
    expect(connects).toHaveLength(2);
    // `connected` and `queue_updated` from the reopened stream.
    expect(result.current.queueVersion).toBe(before + 2);
  });

  it('doubles the delay while connects keep failing, up to 30s, on a 5xx or a network error', async () => {
    const connects = stubStream([503, 'network', 500, 502, 503, 503, 503]);
    renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    await advance(120_000);
    const gaps = connects.slice(1).map((t, i) => t - connects[i]);
    expect(gaps.slice(0, 6)).toEqual([2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('starts from 2s again once a connect succeeds', async () => {
    const connects = stubStream([503, 503, 'ends', 503, 'open']);
    renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    await advance(60_000);
    const gaps = connects.slice(1).map((t, i) => t - connects[i]);
    // 503 → 2s → 503 → 4s → OK, ends → 2s → 503 → 2s → open.
    expect(gaps).toEqual([2000, 4000, 2000, 2000]);
  });

  it('keeps backing off when an OK connect closes before any event', async () => {
    const connects = stubStream(['empty']);
    renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    await advance(120_000);
    const gaps = connects.slice(1).map((t, i) => t - connects[i]);
    expect(gaps.slice(0, 6)).toEqual([2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('starts from 2s again once a stream delivers `connected`', async () => {
    const connects = stubStream([503, 'empty', 'empty', 'connected', 503, 'open']);
    renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    await advance(60_000);
    const gaps = connects.slice(1).map((t, i) => t - connects[i]);
    // 503 → 2s → empty → 4s → empty → 8s → connected, ends → 2s → 503 → 2s → open.
    expect(gaps).toEqual([2000, 4000, 8000, 2000, 2000]);
  });

  it.each([401, 403, 404])('stops after a %i', async (status) => {
    const connects = stubStream([status, 'open']);
    renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    await advance(120_000);
    expect(connects).toHaveLength(1);
  });

  it('drops the pending retry on unmount', async () => {
    const connects = stubStream([503, 'open']);
    const { unmount } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await advance(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(60_000);
    expect(connects).toHaveLength(1);
  });
});
