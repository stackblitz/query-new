// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

/**
 * When the open session is marked viewed: on load, when a run ends
 * while the tab is visible, when the tab returns after a run ended hidden, and
 * on leaving before a pending mark went out. fetch and the sidebar are stubbed.
 */

const notify = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useSidebar', () => ({ useSidebar: () => ({ notifySessionStatusChanged: notify }) }));

const { useSessionViewed, MARK_DEBOUNCE_MS, AFTER_RUN_MS } = await import('./useSessionViewed');

let visibility: DocumentVisibilityState = 'visible';
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ ok: true }) }) as Response);
const marks = () => fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/viewed') && init?.method === 'POST');
const setVisibility = (v: DocumentVisibilityState) =>
  act(async () => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  fetchMock.mockClear();
  notify.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useSessionViewed', () => {
  it('marks the session viewed on load, once, then has the list re-check', async () => {
    renderHook(() => useSessionViewed('s1', false));
    expect(marks()).toHaveLength(0);
    await advance(MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(1);
    expect(String(marks()[0][0])).toBe('/api/sessions/s1/viewed');
    expect(notify).toHaveBeenCalledTimes(1);
    await advance(60_000);
    expect(marks()).toHaveLength(1);
  });

  it('does nothing without a session', async () => {
    renderHook(() => useSessionViewed(null, false));
    await advance(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks again after a run ends while visible, once its status is written', async () => {
    const { rerender } = renderHook(({ running }) => useSessionViewed('s1', running), { initialProps: { running: true } });
    await advance(MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(1);
    rerender({ running: false });
    await advance(AFTER_RUN_MS - 1);
    expect(marks()).toHaveLength(1);
    await advance(1 + MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(2);
  });

  it('leaves a run that ended while hidden unseen until the tab returns', async () => {
    const { rerender } = renderHook(({ running }) => useSessionViewed('s1', running), { initialProps: { running: true } });
    await advance(MARK_DEBOUNCE_MS);
    await setVisibility('hidden');
    rerender({ running: false });
    await advance(AFTER_RUN_MS + MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(1);
    // The list still re-checks, so the bar turns from running to new result.
    expect(notify).toHaveBeenCalledTimes(2);
    await setVisibility('visible');
    await advance(MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(2);
  });

  it('does not mark on a hidden load until the tab is visible', async () => {
    visibility = 'hidden';
    renderHook(() => useSessionViewed('s1', false));
    await advance(MARK_DEBOUNCE_MS * 4);
    expect(marks()).toHaveLength(0);
    await setVisibility('visible');
    await advance(MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(1);
  });

  it('does not send a mark scheduled while visible if the tab hides before it fires', async () => {
    renderHook(() => useSessionViewed('s1', false));
    await advance(MARK_DEBOUNCE_MS / 2);
    await setVisibility('hidden');
    await advance(MARK_DEBOUNCE_MS * 4);
    expect(marks()).toHaveLength(0);
    await setVisibility('visible');
    await advance(MARK_DEBOUNCE_MS);
    expect(marks()).toHaveLength(1);
  });

  it('marks on leaving right after a run ended, before its own mark went out', async () => {
    const { rerender, unmount } = renderHook(({ running }) => useSessionViewed('s1', running), { initialProps: { running: true } });
    await advance(MARK_DEBOUNCE_MS);
    rerender({ running: false });
    await advance(200);
    unmount();
    expect(marks()).toHaveLength(2);
    expect((marks()[1][1] as RequestInit).keepalive).toBe(true);
  });

  it('sends nothing extra on leaving when nothing changed since the last mark', async () => {
    const { unmount } = renderHook(() => useSessionViewed('s1', false));
    await advance(MARK_DEBOUNCE_MS);
    unmount();
    expect(marks()).toHaveLength(1);
  });

  it('marks the next session when the user switches', async () => {
    const { rerender } = renderHook(({ id }) => useSessionViewed(id, false), { initialProps: { id: 's1' } });
    await advance(MARK_DEBOUNCE_MS);
    rerender({ id: 's2' });
    await advance(MARK_DEBOUNCE_MS);
    expect(marks().map(([u]) => String(u))).toEqual(['/api/sessions/s1/viewed', '/api/sessions/s2/viewed']);
  });
});
