// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

/**
 * Workflow chat has no Sources picker: a saved workflow's runs keep
 * every connection (zidane/run.ts, run.picked-connections.test.ts), so picks
 * shown there would do nothing. ChatPanel is stubbed to capture its props.
 */

const panel = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'w1', sessionId: 's1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/components/chat/ChatPanel', () => ({
  ChatPanel: (props: Record<string, unknown>) => {
    panel.props = props;
    return null;
  },
}));
vi.mock('@/components/document/DocumentPanel', () => ({ DocumentPanel: () => null }));
vi.mock('@/components/chat/AgentActivityPanel', () => ({ AgentActivityPanel: () => null }));
vi.mock('@/components/layout/AppShell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/layout/BackLink', () => ({ BackLink: () => null }));
vi.mock('@/components/workbench/WorkflowAppView', () => ({ WorkflowAppView: () => null }));
vi.mock('@/components/apps/WorkflowChatList', () => ({ WorkflowChatList: () => null }));
vi.mock('@/components/apps/AppBookmarkButton', () => ({ AppBookmarkButton: () => null }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@/hooks/useDocument', () => ({
  useDocument: () => ({ activeDocument: null, showDocument: vi.fn(), closeDocument: vi.fn(), resetDismissed: vi.fn() }),
}));
vi.mock('@/hooks/useChat', () => {
  const loadSession = vi.fn();
  return {
    useChat: () => ({
      messages: [],
      isLoading: false,
      isQueued: false,
      queueVersion: 0,
      error: null,
      sendMessage: vi.fn(),
      stopGeneration: vi.fn(),
      steerMessage: vi.fn(),
      canSteer: false,
      loadSession,
      canEdit: true,
      canDownload: true,
      deleteMessage: vi.fn(),
      members: [],
      connectionIds: [],
      setConnectionIds: vi.fn(),
    }),
  };
});

const { default: WorkflowChatSessionPage } = await import('./page');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  panel.props = null;
});

describe('workflow chat page', () => {
  it('gives its composer no Sources picker', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    render(<WorkflowChatSessionPage />);
    await act(async () => {});
    expect(panel.props).not.toBeNull();
    expect(panel.props).not.toHaveProperty('sources');
  });
});
