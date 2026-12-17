// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { parseHashFragment, readPendingPrompt } from '@/lib/pending-prompt';

/**
 * Home renders the conversation once the first message is sent. Its ChatPanel
 * must get the members setter, or a Share/invite from the modal succeeds
 * server-side but never shows up until a reload.
 */

const setMembers = vi.fn();
const chatPanelProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
// What useChat reports: a conversation by default; the landing cases clear it.
const chat = vi.hoisted(() => ({
  messages: [{ id: 'm1', role: 'user', content: 'hi' }] as unknown[],
  error: null as string | null,
  // A run still going when the page mounts.
  isLoading: false,
  // The session each send posted into.
  sentTo: [] as (string | null)[],
  // The mounted hook's state, for a test to end a run as useChat does.
  hook: null as null | {
    setMessages: (m: unknown[]) => void;
    setIsLoading: (v: boolean) => void;
    setSessionId: (id: string | null) => void;
  },
  // Runs right after clearMessages, in the same batch.
  onClear: null as null | (() => void),
  // The composer's Sources picks.
  connectionIds: [] as string[],
}));

const nav = vi.hoisted(() => ({ pathname: '/chat/s1' }));
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => ({ push }) }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/components/chat/ChatPanel', () => ({
  ChatPanel: (props: Record<string, unknown>) => {
    chatPanelProps.current = props;
    return null;
  },
}));
vi.mock('@/components/document/DocumentPanel', () => ({ DocumentPanel: () => null }));
vi.mock('@/components/landing/LandingSearchBox', () => ({ LandingSearchBox: () => null }));
vi.mock('@/components/landing/LandingExplore', () => ({ LandingExplore: () => null }));
vi.mock('@/components/landing/ConnectWarehouseNotice', () => ({ ConnectWarehouseNotice: () => null }));
vi.mock('@/components/landing/LandingStarters', () => ({ LandingStarters: () => null }));
vi.mock('@/components/routing/RoutingConfirmDialog', () => ({ RoutingConfirmDialog: () => null }));
vi.mock('@/components/layout/AppShell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }));
const sidebar = vi.hoisted(() => ({ askedPrompt: null as { prompt: string } | null, clearAskedPrompt: (() => {}) as () => void }));
vi.mock('@/hooks/useSidebar', () => ({
  useSidebar: () => ({ notifySessionsChanged: vi.fn(), notifySessionStatusChanged: vi.fn(), ...sidebar }),
}));
const sendMessage = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useRoutingMode', () => ({ useRoutingMode: () => ({ mode: 'chat' }) }));
vi.mock('@/hooks/useChartRenderMode', () => ({ useChartRenderMode: () => ({ mode: 'inline', setMode: vi.fn() }) }));
vi.mock('@/hooks/useDocument', () => ({
  useDocument: () => ({ activeDocument: null, showDocument: vi.fn(), closeDocument: vi.fn(), resetDismissed: vi.fn() }),
}));
// Like the real hook, sending adds the user's message and starts loading in
// the same task (useChat.ts startRun), so the page leaves its landing at once.
// Clearing empties the messages and session but, like useChat.ts
// clearMessages, leaves a run that is still going loading.
vi.mock('@/hooks/useChat', async () => {
  const { useCallback, useState } = await import('react');
  return {
    useChat: () => {
      const [messages, setMessages] = useState(chat.messages);
      const [isLoading, setIsLoading] = useState(chat.isLoading);
      const [sessionId, setSessionId] = useState<string | null>(chat.messages.length > 0 ? 's1' : null);
      chat.hook = { setMessages, setIsLoading, setSessionId };
      const send = useCallback((prompt: string, ...rest: unknown[]) => {
        sendMessage(prompt, ...rest);
        chat.sentTo.push(sessionId);
        setIsLoading(true);
        setMessages((prev) => [...prev, { id: `u${prev.length}`, role: 'user', content: prompt }]);
        setSessionId((prev) => prev ?? 's-new');
      }, [sessionId]);
      const clearMessages = useCallback(() => {
        setMessages([]);
        setSessionId(null);
        chat.onClear?.();
      }, []);
      return {
        messages,
        isLoading,
        isQueued: false,
        queueVersion: 0,
        error: chat.error,
        sendMessage: send,
        stopGeneration: vi.fn(),
        steerMessage: vi.fn(),
        canSteer: false,
        sessionId,
        members: [],
        setMembers,
        canEdit: true,
        deleteMessage: vi.fn(),
        clearMessages,
        connectionIds: chat.connectionIds,
        setConnectionIds: vi.fn(),
      };
    },
  };
});

const { default: Home } = await import('./page');

afterEach(() => {
  cleanup();
  chat.messages = [{ id: 'm1', role: 'user', content: 'hi' }];
  chat.error = null;
  chat.isLoading = false;
  chat.sentTo = [];
  chat.hook = null;
  chat.onClear = null;
  chat.connectionIds = [];
  push.mockClear();
  localStorage.clear();
  nav.pathname = '/chat/s1';
  sidebar.askedPrompt = null;
  sidebar.clearAskedPrompt = () => {};
  sendMessage.mockClear();
  toast.info.mockClear();
  vi.unstubAllGlobals();
});

describe('Home', () => {
  it('shows the exact accuracy disclaimer in the landing footer', () => {
    chat.messages = [];
    nav.pathname = '/';
    render(<Home />);
    expect(screen.getByRole('contentinfo').textContent?.trim()).toBe('Query can make mistakes.');
  });

  it('lets the chat panel update members after an invite', () => {
    render(<Home />);
    expect(chatPanelProps.current).not.toBeNull();
    expect(chatPanelProps.current?.onMembersChange).toBe(setMembers);
  });

  // Home stays mounted after its first message: the @ list must not wait for a reload.
  it('offers @mention invites once its conversation has a session', () => {
    render(<Home />);
    expect(chatPanelProps.current?.mentionInvites).toBe(true);
    act(() => chat.hook!.setSessionId(null));
    expect(chatPanelProps.current?.mentionInvites).toBe(false);
  });

  // A refused first message (an org with no LLM set up; an org limit)
  // drops back to the landing page, which must say why.
  it('shows why a first message was refused on the landing page', () => {
    chat.messages = [];
    chat.error = 'No LLM is set up for this organization. An admin can set one up in Settings → Admin → LLM.';
    render(<Home />);
    expect(screen.getByRole('alert').textContent).toContain('Settings → Admin → LLM');
    cleanup();
    chat.error = null;
    render(<Home />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // The history search's "Ask … about" hands its text here to start a conversation.
  it('sends a prompt asked from the history search, once', async () => {
    chat.messages = [];
    nav.pathname = '/';
    const clear = vi.fn();
    sidebar.askedPrompt = { prompt: 'churn by plan' };
    sidebar.clearAskedPrompt = clear;
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ mode: 'chat' }) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<Home />);
    view.rerender(<Home />);
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0][0]).toBe('churn by plan');
    expect(clear).toHaveBeenCalled();
    // Routed like a prompt typed in the landing composer.
    const routed = fetchMock.mock.calls.filter(([url]) => url === '/api/route-prompt');
    expect(routed).toHaveLength(1);
    expect(JSON.parse(String(routed[0][1]?.body))).toEqual({ prompt: 'churn by plan' });
  });

  // handleRouteAndSend drops a prompt while another is routed, and once the
  // first one's conversation starts nothing brings the landing back, so a
  // prompt asked then is turned down with a notice, never sent later unasked.
  it('turns down a prompt asked while an earlier one is still being routed', async () => {
    chat.messages = [];
    nav.pathname = '/';
    const clear = vi.fn();
    sidebar.askedPrompt = { prompt: 'first' };
    sidebar.clearAskedPrompt = clear;
    let routeFirst!: () => void;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const ok = { ok: true, json: async () => ({ mode: 'chat' }) } as Response;
      if (url !== '/api/route-prompt' || JSON.parse(String(init?.body)).prompt !== 'first') return Promise.resolve(ok);
      return new Promise<Response>((resolve) => {
        routeFirst = () => resolve(ok);
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const routed = () => fetchMock.mock.calls.filter(([url]) => url === '/api/route-prompt').length;
    const view = render(<Home />);
    await waitFor(() => expect(routed()).toBe(1));
    sidebar.askedPrompt = { prompt: 'second' };
    view.rerender(<Home />);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(toast.info).toHaveBeenCalledOnce();
    await act(async () => routeFirst());
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0][0]).toBe('first');
    // The first conversation moves to /chat/<id>; a later New chat is empty.
    sidebar.askedPrompt = null;
    nav.pathname = '/chat/s1';
    view.rerender(<Home />);
    nav.pathname = '/';
    view.rerender(<Home />);
    await act(async () => {});
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(routed()).toBe(1);
  });

  // Between sending and the URL moving to /chat/<id>, the conversation is on "/".
  it('turns down a prompt asked while a conversation started here is still on "/"', async () => {
    chat.messages = [];
    nav.pathname = '/';
    const clear = vi.fn();
    sidebar.clearAskedPrompt = clear;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ mode: 'chat' }) }) as Response));
    const view = render(<Home />);
    sidebar.askedPrompt = { prompt: 'first' };
    view.rerender(<Home />);
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    sidebar.askedPrompt = { prompt: 'second' };
    view.rerender(<Home />);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(toast.info).toHaveBeenCalledOnce();
    sidebar.askedPrompt = null;
    nav.pathname = '/chat/s1';
    view.rerender(<Home />);
    nav.pathname = '/';
    view.rerender(<Home />);
    await act(async () => {});
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  // Asked from a conversation this page hosts, the Ask navigates to "/": it
  // waits for the reset to the empty landing instead of being turned down.
  it('sends a prompt asked from a conversation here once it is back on the landing', async () => {
    nav.pathname = '/chat/s1';
    const clear = vi.fn();
    sidebar.clearAskedPrompt = clear;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ mode: 'chat' }) }) as Response));
    const view = render(<Home />);
    sidebar.askedPrompt = { prompt: 'churn by plan' };
    view.rerender(<Home />);
    expect(clear).not.toHaveBeenCalled();
    nav.pathname = '/';
    view.rerender(<Home />);
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage.mock.calls[0][0]).toBe('churn by plan');
    expect(chat.sentTo).toEqual([null]);
    expect(clear).toHaveBeenCalledOnce();
    expect(toast.info).not.toHaveBeenCalled();
  });

  // Back on "/" the old run is still loading, and when it ends its `done` sets
  // its session id again (useChat.ts processChunk), before the refetch puts its
  // messages back: sending then would post into the conversation just left.
  it('turns down a prompt asked from a conversation here that is still running', async () => {
    chat.isLoading = true;
    nav.pathname = '/chat/s1';
    const clear = vi.fn(() => {
      sidebar.askedPrompt = null;
    });
    sidebar.clearAskedPrompt = clear;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ mode: 'chat' }) }) as Response));
    const view = render(<Home />);
    sidebar.askedPrompt = { prompt: 'second' };
    view.rerender(<Home />);
    nav.pathname = '/';
    view.rerender(<Home />);
    await act(async () => {});
    expect(clear).toHaveBeenCalledOnce();
    expect(toast.info).toHaveBeenCalledWith('Your last question is still running. Ask again once it finishes.');
    // The old run ends: loading stops with its session id set, then its messages return.
    await act(async () => {
      chat.hook!.setSessionId('s1');
      chat.hook!.setIsLoading(false);
    });
    await act(async () => chat.hook!.setMessages([{ id: 'm1', role: 'user', content: 'hi' }]));
    expect(sendMessage).not.toHaveBeenCalled();
    // Nothing is left armed for a later New chat.
    view.unmount();
    chat.messages = [];
    chat.isLoading = false;
    render(<Home />);
    await act(async () => {});
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("doesn't send a prompt into the old session when its run ends as the landing resets", async () => {
    chat.isLoading = true;
    nav.pathname = '/chat/s1';
    // The old run's `done` lands in the reset's batch.
    chat.onClear = () => {
      chat.hook!.setSessionId('s1');
      chat.hook!.setIsLoading(false);
    };
    const clear = vi.fn();
    sidebar.clearAskedPrompt = clear;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ mode: 'chat' }) }) as Response));
    const view = render(<Home />);
    sidebar.askedPrompt = { prompt: 'second' };
    view.rerender(<Home />);
    nav.pathname = '/';
    view.rerender(<Home />);
    await act(async () => {});
    expect(clear).toHaveBeenCalledOnce();
    expect(toast.info).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  // The dashboard's chat is its own useChat, so the picks go with the handoff.
  describe('a question routed to a new dashboard', () => {
    async function routeToDashboard() {
      chat.messages = [];
      nav.pathname = '/';
      sidebar.askedPrompt = { prompt: 'churn dashboard' };
      vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
        ok: true,
        json: async () => (url === '/api/dashboards' ? { id: 'd1' } : { mode: 'dashboard', title: 'Churn' }),
      }) as Response));
      render(<Home />);
      await waitFor(() => expect(push).toHaveBeenCalledOnce());
      const nonce = parseHashFragment(String(push.mock.calls[0][0]).replace('/dashboard/d1', ''));
      expect(sendMessage).not.toHaveBeenCalled();
      return readPendingPrompt(nonce!);
    }

    it('carries the Sources picks', async () => {
      chat.connectionIds = ['finance'];
      expect(await routeToDashboard()).toMatchObject({ prompt: 'churn dashboard', mode: 'dashboard', connectionIds: ['finance'] });
    });

    it('carries none without picks', async () => {
      expect(await routeToDashboard()).not.toHaveProperty('connectionIds');
    });
  });
});
