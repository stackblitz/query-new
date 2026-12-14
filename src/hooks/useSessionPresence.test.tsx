// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

/**
 * A tab's part in session presence: heartbeats while visible, leaves
 * when hidden, closed or unmounted, stops for good once denied, and re-reads
 * on a nudge. fetch is stubbed.
 */

const { useSessionPresence, PRESENCE_BEAT_MS, PRESENCE_REFRESH_DEBOUNCE_MS } = await import('./useSessionPresence');

let visibility: DocumentVisibilityState = 'visible';
let status = 200;
const others = [{ id: 'u2', email: 'u2@example.com' }];
const fetchMock = vi.fn(
  async (_url: string, _init?: RequestInit) =>
    ({ ok: status < 400, status, json: async () => ({ viewers: others }) }) as Response,
);
const calls = (method: string) => fetchMock.mock.calls.filter(([, init]) => init?.method === method);
const setVisibility = (v: DocumentVisibilityState) =>
  act(async () => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  status = 200;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useSessionPresence', () => {
  it('beats at once and every 15s, with one client id, and shows who else is there', async () => {
    const { result } = renderHook(() => useSessionPresence('s1'));
    await advance(0);
    expect(calls('POST')).toHaveLength(1);
    expect(result.current.viewers).toEqual(others);

    await advance(PRESENCE_BEAT_MS);
    expect(calls('POST')).toHaveLength(2);
    const urls = new Set(calls('POST').map(([u]) => u));
    expect(urls.size).toBe(1);
    expect([...urls][0]).toMatch(/^\/api\/sessions\/s1\/presence\?clientId=[0-9a-f-]{36}$/);
  });

  it('leaves when hidden, and rejoins when visible again', async () => {
    const { result } = renderHook(() => useSessionPresence('s1'));
    await advance(0);
    await setVisibility('hidden');
    expect(calls('DELETE')).toHaveLength(1);
    expect(calls('DELETE')[0][1]).toMatchObject({ keepalive: true });
    expect(result.current.viewers).toEqual([]);

    await advance(PRESENCE_BEAT_MS * 2);
    expect(calls('POST')).toHaveLength(1);

    await setVisibility('visible');
    await advance(0);
    expect(calls('POST')).toHaveLength(2);
    expect(result.current.viewers).toEqual(others);
  });

  it('leaves on unmount and when the page is unloaded', async () => {
    const { unmount } = renderHook(() => useSessionPresence('s1'));
    await advance(0);
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    expect(calls('DELETE')).toHaveLength(1);
    unmount();
    // Already left: no second leave.
    expect(calls('DELETE')).toHaveLength(1);
  });

  it('leaves again when a beat in flight at leave time answers after it', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    renderHook(() => useSessionPresence('s1'));
    await advance(0);
    await setVisibility('hidden');
    expect(calls('DELETE')).toHaveLength(1);

    await act(async () => answer({ ok: true, status: 200, json: async () => ({ viewers: others }) } as Response));
    expect(calls('DELETE')).toHaveLength(2);
  });

  it('does not leave again when the tab came back before the stale beat answered', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    renderHook(() => useSessionPresence('s1'));
    await advance(0);
    await setVisibility('hidden');
    await setVisibility('visible');
    await advance(0);

    await act(async () => answer({ ok: true, status: 200, json: async () => ({ viewers: others }) } as Response));
    expect(calls('DELETE')).toHaveLength(1);
  });

  it('does nothing in a tab that opens hidden', async () => {
    visibility = 'hidden';
    const { unmount } = renderHook(() => useSessionPresence('s1'));
    await advance(PRESENCE_BEAT_MS);
    unmount();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops beating once the server says no (signed out or no access)', async () => {
    status = 404;
    const { result } = renderHook(() => useSessionPresence('s1'));
    await advance(0);
    await advance(PRESENCE_BEAT_MS * 3);
    act(() => result.current.refresh());
    await advance(PRESENCE_REFRESH_DEBOUNCE_MS);
    expect(calls('POST')).toHaveLength(1);
    expect(result.current.viewers).toEqual([]);
  });

  it('keeps the list empty when an earlier beat answers after a later one was denied', async () => {
    const { result } = renderHook(() => useSessionPresence('s1'));
    await advance(0);
    expect(result.current.viewers).toEqual(others);

    let answerFirst!: (r: Response) => void;
    let answerSecond!: (r: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((r) => (answerFirst = r)))
      .mockImplementationOnce(() => new Promise<Response>((r) => (answerSecond = r)));
    act(() => result.current.refresh());
    await advance(PRESENCE_REFRESH_DEBOUNCE_MS);
    await advance(PRESENCE_BEAT_MS - PRESENCE_REFRESH_DEBOUNCE_MS);
    expect(calls('POST')).toHaveLength(3);

    await act(async () => answerSecond({ ok: false, status: 404, json: async () => ({}) } as Response));
    expect(result.current.viewers).toEqual([]);
    await act(async () => answerFirst({ ok: true, status: 200, json: async () => ({ viewers: others }) } as Response));
    expect(result.current.viewers).toEqual([]);
  });

  it('coalesces nudges into one re-read', async () => {
    const { result } = renderHook(() => useSessionPresence('s1'));
    await advance(0);
    act(() => {
      result.current.refresh();
      result.current.refresh();
      result.current.refresh();
    });
    await advance(PRESENCE_REFRESH_DEBOUNCE_MS);
    expect(calls('POST')).toHaveLength(2);
  });
});
