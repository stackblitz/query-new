// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { resetOrgConnectionsCache, type OrgConnectionInfo } from '@/hooks/useOrgConnections';

/**
 * useChat's Sources over a fake /api/chat, /api/connections and
 * /api/sessions?id=: the session's picks go with each message as
 * `connectionIds`, as the picker shows them, and a loaded session takes them
 * back from its last user message. Streams stay pending until unmount.
 */

vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useModelMode', () => ({ useModelMode: () => ({ model: 'default' }) }));

const { useChat } = await import('./useChat');

const FINANCE: OrgConnectionInfo = { id: 'finance', label: 'Finance', type: 'snowflake', engine: 'Snowflake' };
const APP_DB: OrgConnectionInfo = { id: 'app_db', label: 'App database', type: 'postgres', engine: 'PostgreSQL' };

let connections: OrgConnectionInfo[];
let sessionMessages: object[];
const chatBodies: Record<string, unknown>[] = [];

function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  if (url === '/api/connections') return Promise.resolve(Response.json({ connections }));
  if (url === '/api/sessions?id=s1') return Promise.resolve(Response.json({ messages: sessionMessages, members: [] }));
  if (url === '/api/chat') {
    chatBodies.push(JSON.parse(String(init?.body)));
    // Queued: the hook doesn't wait on the run's event stream.
    return Promise.resolve(Response.json({ runId: 'r1', sessionId: 's1', queued: true }));
  }
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
}

const fetchMock = vi.fn(fakeFetch);

beforeEach(() => {
  resetOrgConnectionsCache();
  connections = [FINANCE, APP_DB];
  sessionMessages = [];
  chatBodies.length = 0;
  sessionStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function sendWith(picked: string[]) {
  const { result } = renderHook(() => useChat());
  act(() => result.current.setConnectionIds(picked));
  await act(() => result.current.sendMessage('Who churned?'));
  return chatBodies.at(-1)!;
}

describe('useChat Sources', () => {
  it('sends no connectionIds with none picked, without reading the connections', async () => {
    const body = await sendWith([]);
    expect(body).not.toHaveProperty('connectionIds');
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/connections')).toBe(false);
  });

  it('sends the picked connections with the message', async () => {
    expect((await sendWith(['app_db'])).connectionIds).toEqual(['app_db']);
  });

  it('sends them with every message of the session', async () => {
    const { result } = renderHook(() => useChat());
    act(() => result.current.setConnectionIds(['finance']));
    await act(() => result.current.sendMessage('First'));
    await act(() => result.current.sendMessage('Second'));
    expect(chatBodies.map((b) => b.connectionIds)).toEqual([['finance'], ['finance']]);
  });

  // A dashboard chat's first message, handed off from the home page.
  it("sends a message's own connectionIds over the session's picks", async () => {
    const { result } = renderHook(() => useChat({ dashboardId: 'd1' }));
    await act(() => result.current.sendMessage('Build a churn dashboard', undefined, undefined, { connectionIds: ['finance'] }));
    expect(chatBodies.at(-1)).toMatchObject({ dashboardId: 'd1', connectionIds: ['finance'] });
  });

  it('leaves out picks that are no longer enabled connections', async () => {
    expect((await sendWith(['gone', 'finance'])).connectionIds).toEqual(['finance']);
    expect(await sendWith(['gone'])).not.toHaveProperty('connectionIds');
  });

  it('sends nothing in an org with one connection', async () => {
    connections = [FINANCE];
    expect(await sendWith(['finance'])).not.toHaveProperty('connectionIds');
  });

  it("takes a loaded session's picks from its last user message", async () => {
    sessionMessages = [
      { id: 'u1', role: 'user', content: 'a', created_at: '2026-12-01T10:00:00Z', metadata: { connection_ids: ['finance'] } },
      { id: 'a1', role: 'assistant', content: 'b', created_at: '2026-12-01T10:01:00Z', metadata: null },
      { id: 'u2', role: 'user', content: 'c', created_at: '2026-12-01T10:02:00Z', metadata: { connection_ids: ['app_db'] } },
      { id: 'a2', role: 'assistant', content: 'd', created_at: '2026-12-01T10:03:00Z', metadata: null },
    ];
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    await act(() => result.current.loadSession('s1'));
    expect(result.current.connectionIds).toEqual(['app_db']);
  });

  it('is Auto for a loaded session whose last user message picked none', async () => {
    sessionMessages = [
      { id: 'u1', role: 'user', content: 'a', created_at: '2026-12-01T10:00:00Z', metadata: { connection_ids: ['finance'] } },
      { id: 'u2', role: 'user', content: 'c', created_at: '2026-12-01T10:02:00Z', metadata: null },
    ];
    const { result } = renderHook(() => useChat({ initialSessionId: 's1' }));
    act(() => result.current.setConnectionIds(['app_db']));
    await act(() => result.current.loadSession('s1'));
    expect(result.current.connectionIds).toEqual([]);
  });

  it('goes back to Auto for a new chat', () => {
    const { result } = renderHook(() => useChat());
    act(() => result.current.setConnectionIds(['finance']));
    act(() => result.current.clearMessages());
    expect(result.current.connectionIds).toEqual([]);
  });
});
