// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ChatMessage, SessionMember } from '@/types';

/**
 * ChatPanel's session header: the SQL editor button shows only to a user the
 * download route lets run SQL. The children and hooks are stubbed; the editor
 * itself is covered in SqlDownloadDialog.test.tsx.
 */

// The props each was last rendered with.
const rendered = vi.hoisted(() => ({ list: {} as Record<string, unknown>, input: {} as Record<string, unknown> }));
vi.mock('./MessageList', () => ({ MessageList: (props: Record<string, unknown>) => { rendered.list = props; return null; } }));
vi.mock('./InputArea', () => ({ InputArea: (props: Record<string, unknown>) => { rendered.input = props; return null; } }));
vi.mock('./ParticipantList', () => ({ ParticipantList: () => null }));
vi.mock('./InviteModal', () => ({ InviteModal: () => null }));
vi.mock('./QueueBanner', () => ({ QueueBanner: () => null }));
vi.mock('./ChatModeIndicator', () => ({ ChatModeIndicator: () => null }));
vi.mock('./SqlDownloadDialog', () => ({
  SqlDownloadDialog: ({ connectionId }: { connectionId?: string }) => <button data-connection={connectionId ?? ''}>SQL</button>,
}));
vi.mock('@/components/labels/LabelPicker', () => ({ LabelPicker: () => null }));
const scrollToBottom = vi.fn();
vi.mock('@/hooks/useAutoScroll', () => ({ useAutoScroll: () => ({ scrollToBottom, isAtBottom: true }) }));
vi.mock('@/hooks/useSessionQueue', () => ({ useSessionQueue: () => ({ items: [], cancelRun: () => {} }) }));
vi.mock('@/hooks/useBranding', () => ({ useBranding: () => ({}) }));
// jsdom lays nothing out: the conversation is taken to scroll, read at answer 1.
const [goTo, jumpTop, jumpPrev, jumpNext] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
vi.mock('@/hooks/useAnswerNavigation', () => ({
  useAnswerNavigation: () => ({
    position: { scrollable: true, atTop: false, atBottom: false, hasPrev: true, hasNext: true, answer: 1, section: null },
    goTo,
    jumpTop,
    jumpPrev,
    jumpNext,
  }),
}));

const { ChatPanel } = await import('./ChatPanel');

const members: SessionMember[] = [
  { id: 'm1', session_id: 's1', user_id: 'owner', email: 'owner@example.com', role: 'owner', invited_at: '', accepted_at: null },
  { id: 'm2', session_id: 's1', user_id: 'v', email: 'v@example.com', role: 'viewer', invited_at: '', accepted_at: null },
];

type PanelProps = Parameters<typeof ChatPanel>[0];

function renderPanel(props: Partial<PanelProps> & Pick<PanelProps, 'canDownload'>) {
  render(
    <ChatPanel
      messages={[]}
      isLoading={false}
      error={null}
      onSend={() => {}}
      onStop={() => {}}
      enableCollaboration
      sessionId="s1"
      members={members}
      {...props}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ChatPanel accuracy disclaimer', () => {
  it.each([true, false])('shows the exact footer text with canEdit=%s', (canEdit) => {
    renderPanel({ canEdit, canDownload: false });
    expect(screen.getByText('Query can make mistakes.').tagName).toBe('FOOTER');
  });
});

describe('ChatPanel SQL editor button', () => {
  it('is hidden from a viewer who may not download (sessionsDefaultVisibility org, no role)', () => {
    renderPanel({ isOwner: false, canEdit: false, canDownload: false });
    expect(screen.queryByRole('button', { name: 'SQL' })).toBeNull();
  });

  it('shows to a viewer who may download', () => {
    renderPanel({ isOwner: false, canEdit: false, canDownload: true });
    expect(screen.getByRole('button', { name: 'SQL' })).toBeTruthy();
  });

  it('is hidden from the owner when canDownload is false', () => {
    renderPanel({ isOwner: true, canDownload: false });
    expect(screen.queryByRole('button', { name: 'SQL' })).toBeNull();
  });

  it("gets the connection of the session's latest answer that names one", () => {
    const reply = (id: string, connectionId?: string): ChatMessage => ({ id, role: 'assistant', content: 'A', timestamp: new Date(0), ...(connectionId && { connectionId }) });
    renderPanel({ canDownload: true, messages: [reply('a1', 'finance'), reply('a2', 'sales'), reply('a3')] });
    expect(screen.getByRole('button', { name: 'SQL' }).getAttribute('data-connection')).toBe('sales');
    cleanup();
    renderPanel({ canDownload: true, messages: [reply('a1')] });
    expect(screen.getByRole('button', { name: 'SQL' }).getAttribute('data-connection')).toBe('');
  });
});

describe('ChatPanel contents', () => {
  const conversation: ChatMessage[] = [
    { id: 'u1', role: 'user', content: 'How is revenue?', timestamp: new Date(0) },
    { id: 'a1', role: 'assistant', content: '# Revenue up 4%\n\nLead\n\n## I. Summary\n\n## II. Drivers', timestamp: new Date(0) },
  ];
  it('floats the jumps and the contents over the composer once the conversation starts', () => {
    renderPanel({ isOwner: true, canDownload: false });
    expect(screen.queryByRole('group', { name: 'Move through the conversation' })).toBeNull();
    cleanup();
    renderPanel({ isOwner: true, canDownload: false, messages: conversation });
    expect(screen.getByRole('group', { name: 'Move through the conversation' })).toBeTruthy();
  });

  it('moves by message, to the top, and to the bottom with auto-scroll so a streaming answer is followed', () => {
    renderPanel({ isOwner: true, canDownload: false, messages: conversation });
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to top' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    expect([jumpTop, jumpPrev, jumpNext, scrollToBottom].map((f) => f.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it('goes to the title chosen in the contents', () => {
    renderPanel({ isOwner: true, canDownload: false, messages: conversation });
    fireEvent.click(screen.getByRole('button', { name: 'Contents' }));
    const list = screen.getByRole('navigation', { name: 'Conversation contents' });
    fireEvent.click(within(list).getByRole('button', { name: 'II. Drivers' }));
    expect(goTo).toHaveBeenCalledWith(1, 1);
  });
});

// A question card's answer quotes the agent's text: only the composer's sends may invite.
describe('ChatPanel @mention invites', () => {
  type Send = (message: string, images?: unknown, files?: unknown, opts?: { notifyOnComplete?: boolean }) => void;

  it("marks the owner's composer sends and steers as mentionInvites, never a question card's answer", async () => {
    const onSend = vi.fn();
    const onSteer = vi.fn(async () => 'sent' as const);
    renderPanel({ canDownload: false, isOwner: true, mentionInvites: true, onSend, onSteer });

    (rendered.input.onSend as Send)('hi @[Jane](jane@acme.com)', undefined, undefined, { notifyOnComplete: true });
    expect(onSend).toHaveBeenLastCalledWith('hi @[Jane](jane@acme.com)', undefined, undefined, { notifyOnComplete: true, mentionInvites: true });
    await (rendered.input.onSteer as (m: string) => Promise<unknown>)('and @[Jane](jane@acme.com)');
    expect(onSteer).toHaveBeenLastCalledWith('and @[Jane](jane@acme.com)', { mentionInvites: true });

    (rendered.list.onAnswerQuestions as (text: string) => void)('- Loop in @jane@acme.com? → Yes');
    expect(onSend).toHaveBeenLastCalledWith('- Loop in @jane@acme.com? → Yes', undefined, undefined, undefined);
  });

  it('marks nothing without mention invites, or for a non-owner', () => {
    const onSend = vi.fn();
    renderPanel({ canDownload: false, isOwner: true, onSend });
    (rendered.input.onSend as Send)('hi', undefined, undefined, { notifyOnComplete: false });
    expect(onSend).toHaveBeenLastCalledWith('hi', undefined, undefined, { notifyOnComplete: false });
    cleanup();

    renderPanel({ canDownload: false, isOwner: false, canEdit: true, mentionInvites: true, onSend });
    (rendered.input.onSend as Send)('hi', undefined, undefined, { notifyOnComplete: false });
    expect(onSend).toHaveBeenLastCalledWith('hi', undefined, undefined, { notifyOnComplete: false });
  });
});
