// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

/**
 * The dashboard chat sidebar's session header: the SQL editor button follows
 * useChat's canDownload (GET /api/sessions), like the chat page; and the
 * homepage's handed-off first message. useChat and ChatPanel's children are
 * stubbed; ChatPanel itself is real.
 */

const chat = vi.hoisted(() => ({
  canDownload: false,
  sendMessage: vi.fn(),
  setConnectionIds: vi.fn(),
}));
vi.mock('@/hooks/useChat', () => ({
  useChat: () => ({
    messages: [],
    isLoading: false,
    isQueued: false,
    queueVersion: 0,
    error: null,
    sendMessage: chat.sendMessage,
    requestCertificationReview: async () => {},
    stopGeneration: () => {},
    steerMessage: async () => {},
    canSteer: false,
    members: [],
    canEdit: true,
    canDownload: chat.canDownload,
    deleteMessage: async () => {},
    loadSession: async () => {},
    connectionIds: [],
    setConnectionIds: chat.setConnectionIds,
  }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock('./CertificationReviewCard', () => ({ CertificationReviewCard: () => null }));
vi.mock('@/components/chat/MessageList', () => ({ MessageList: () => null }));
vi.mock('@/components/chat/InputArea', () => ({ InputArea: () => null }));
vi.mock('@/components/chat/ParticipantList', () => ({ ParticipantList: () => null }));
vi.mock('@/components/chat/InviteModal', () => ({ InviteModal: () => null }));
vi.mock('@/components/chat/QueueBanner', () => ({ QueueBanner: () => null }));
vi.mock('@/components/chat/ChatModeIndicator', () => ({ ChatModeIndicator: () => null }));
vi.mock('@/components/chat/SqlDownloadDialog', () => ({ SqlDownloadDialog: () => <button>SQL</button> }));
vi.mock('@/components/labels/LabelPicker', () => ({ LabelPicker: () => null }));
vi.mock('@/hooks/useAutoScroll', () => ({ useAutoScroll: () => ({ scrollToBottom: () => {}, isAtBottom: true }) }));
vi.mock('@/hooks/useSessionQueue', () => ({ useSessionQueue: () => ({ items: [], cancelRun: () => {} }) }));
vi.mock('@/hooks/useBranding', () => ({ useBranding: () => ({}) }));

const { DashboardChatSidebar } = await import('./DashboardChatSidebar');

beforeEach(() => {
  chat.canDownload = false;
  chat.sendMessage.mockClear();
  chat.setConnectionIds.mockClear();
});

afterEach(cleanup);

function renderSidebar() {
  render(<DashboardChatSidebar sessionId="s1" dashboardId="d1" widgetCount={0} />);
}

describe('DashboardChatSidebar SQL editor button', () => {
  it('shows when useChat reports the user may download', () => {
    chat.canDownload = true;
    renderSidebar();
    expect(screen.getByRole('button', { name: 'SQL' })).toBeTruthy();
  });

  it('is hidden when useChat reports the user may not download', () => {
    renderSidebar();
    expect(screen.queryByRole('button', { name: 'SQL' })).toBeNull();
  });
});

// A home-page question routed to a new dashboard keeps its Sources.
describe('DashboardChatSidebar initial prompt', () => {
  it('sends it limited to the databases picked on the home page, and keeps them as the Sources', async () => {
    render(<DashboardChatSidebar sessionId="s1" dashboardId="d1" widgetCount={0} initialPrompt="Churn by plan" initialConnectionIds={['finance']} />);
    await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledOnce());
    expect(chat.sendMessage).toHaveBeenCalledWith('Churn by plan', undefined, undefined, { notifyOnComplete: undefined, connectionIds: ['finance'] });
    expect(chat.setConnectionIds).toHaveBeenCalledWith(['finance']);
  });

  it('sends it as before with none picked', async () => {
    render(<DashboardChatSidebar sessionId="s1" dashboardId="d1" widgetCount={0} initialPrompt="Churn by plan" initialConnectionIds={[]} />);
    await waitFor(() => expect(chat.sendMessage).toHaveBeenCalledOnce());
    expect(chat.sendMessage).toHaveBeenCalledWith('Churn by plan', undefined, undefined, { notifyOnComplete: undefined });
    expect(chat.setConnectionIds).not.toHaveBeenCalled();
  });
});
