'use client';

import { useState, useRef, useCallback, useMemo } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { MessageList } from './MessageList';
import { InputArea } from './InputArea';
import { ParticipantAvatars } from './ParticipantAvatars';
import { ConversationNav } from './ConversationNav';
import { useAnswerNavigation } from '@/hooks/useAnswerNavigation';
import { conversationContents } from '@/lib/chat/answer-outline';
import { InviteModal } from './InviteModal';
import { ORG_MEMBER_ID } from '@/lib/access/org-edit';
import { QueueBanner } from './QueueBanner';
import { LabelPicker } from '@/components/labels/LabelPicker';
import { useAutoScroll } from '@/hooks/useAutoScroll';
import { useSessionQueue } from '@/hooks/useSessionQueue';
import { ChatMessage, ImageAttachment, FileAttachment, SessionMember, Artifact, Label } from '@/types';
import { ChatModeIndicator } from './ChatModeIndicator';
import { SqlDownloadDialog } from './SqlDownloadDialog';
import type { SteerResult } from '@/hooks/useChat';
import type { SourcesValue } from './SourcesPicker';
import { mentionsAsText } from '@/lib/comments/mentions';

interface ChatPanelProps {
  messages: ChatMessage[];
  isLoading: boolean;
  isQueued?: boolean;
  error: string | null;
  onSend: (
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean; mentionInvites?: boolean },
  ) => void;
  onStop: () => void;
  /** Send into the running analysis instead of queueing (useChat's steerMessage). */
  onSteer?: (message: string, steerOptions?: { mentionInvites?: boolean }) => Promise<SteerResult>;
  /** Our own run is going and takes steers (useChat's canSteer). */
  canSteer?: boolean;
  className?: string;
  disabled?: boolean;
  enableCollaboration?: boolean;
  // Multi-player props
  sessionId?: string | null;
  members?: SessionMember[];
  isOwner?: boolean;
  canEdit?: boolean;
  /** May run SQL through the session's SQL editor (GET /api/sessions canDownload, kept by useChat). */
  canDownload: boolean;
  onDeleteMessage?: (messageId: string) => Promise<void>;
  onMembersChange?: (members: SessionMember[]) => void;
  queueVersion?: number;
  // Labels — shown alongside participants/invite in the collapsible header bar
  labels?: Label[];
  onLabelsChange?: (labels: Label[]) => void;
  // Custom empty state
  emptyState?: React.ReactNode;
  inputPlaceholder?: string;
  /** Put text in the composer without sending it (see InputArea). */
  inputDraft?: { text: string; nonce: number };
  /** The composer's Sources picker (see InputArea). */
  sources?: SourcesValue;
  /** Extra content rendered under a message, e.g. a certification review card. */
  renderMessageFooter?: (message: ChatMessage) => React.ReactNode;
  // Optional: artifacts to render inline inside messages (when the user has
  // opted into inline chart placement).
  artifacts?: Artifact[];
  /** An inline artifact saved with edited SQL. */
  onArtifactChange?: (artifact: Artifact) => void;
  feedbackMap?: Map<string, 'positive' | 'negative'>;
  /** The conversation's title, shown at the head of the header row; the opening question stands in until there is one. */
  title?: string | null;
  onFeedbackSubmit?: (messageId: string, rating: 'positive' | 'negative', comment?: string) => void;
  onFeedbackRemove?: (messageId: string) => void;
  /** The page's own actions (export, share…), at the end of the chat's bar. */
  headerActions?: React.ReactNode;
  /** The owner may @mention people in the composer, inviting them as viewers (a conversation's own page). */
  mentionInvites?: boolean;
}

export function ChatPanel({
  messages,
  isLoading,
  isQueued = false,
  onSteer,
  canSteer = false,
  error,
  onSend,
  onStop,
  className,
  disabled = false,
  enableCollaboration,
  sessionId,
  members = [],
  isOwner = false,
  canEdit = true,
  canDownload,
  onDeleteMessage,
  onMembersChange,
  queueVersion = 0,
  labels = [],
  onLabelsChange,
  emptyState,
  inputPlaceholder,
  inputDraft,
  sources,
  renderMessageFooter,
  artifacts,
  onArtifactChange,
  feedbackMap,
  title,
  onFeedbackSubmit,
  onFeedbackRemove,
  headerActions,
  mentionInvites = false,
}: ChatPanelProps) {
  // Grounds the viewer in what the conversation is about.
  const headline = title?.trim() || mentionsAsText(messages.find((m) => m.role === 'user')?.content ?? '').trim().split('\n', 1)[0] || '';
  const latestConnectionId = messages.findLast((m) => m.role === 'assistant' && m.connectionId)?.connectionId ?? undefined;
  const [showInviteModal, setShowInviteModal] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const { scrollToBottom, stopFollowing } = useAutoScroll(scrollContainerRef, messages);
  // The conversation's table of contents, where the reader is in it, and the jumps.
  // Read as each MessageBubble draws it (SQL as pills only in a session), so the sections match.
  const contents = useMemo(() => conversationContents(messages, { sqlAsPills: Boolean(sessionId) }), [messages, sessionId]);
  const { position, goTo, jumpTop, jumpPrev, jumpNext } = useAnswerNavigation(scrollContainerRef, messages.length, stopFollowing);
  const { items: queueItems, cancelRun } = useSessionQueue(sessionId ?? null, queueVersion);
  const isInputDisabled = disabled || !canEdit;

  const handleSend = useCallback((
    message: string,
    images?: ImageAttachment[],
    files?: FileAttachment[],
    sendOptions?: { notifyOnComplete?: boolean; mentionInvites?: boolean },
  ) => {
    scrollToBottom();
    onSend(message, images, files, sendOptions);
  }, [scrollToBottom, onSend]);

  const hasMultipleParticipants = members.length > 1;
  const mentionTarget = mentionInvites && isOwner && sessionId ? { sessionId } : undefined;

  return (
    <div className={cn('flex flex-col h-full overflow-hidden', className)}>
      {/* Error banner */}
      {error && (
        <div className="bg-destructive/10 border-b border-destructive/20 px-4 py-2 text-sm text-destructive flex-shrink-0">
          {error}
        </div>
      )}

      {/* Mode indicator for router-initiated sessions */}
      <ChatModeIndicator
        sessionId={sessionId ?? null}
        firstUserMessage={messages.find((m) => m.role === 'user')?.content}
        onStopGeneration={onStop}
        connectionIds={sources?.value}
      />

      {/* Viewer banner */}
      {!canEdit && !disabled && (
        <div className="bg-muted border-b border-border px-4 py-2 text-sm text-muted-foreground flex-shrink-0">
          You can only view this conversation.
        </div>
      )}

      {/* The chat's bar: its opening question (or title) at the left, at most
          half the width; who is in it, labels, SQL, Invite and the page's own
          actions at the right. Also carries labels, since both are per-session
          metadata editable from the same spot. */}
      {sessionId && (hasMultipleParticipants || isOwner || canEdit || labels.length > 0 || headerActions) && (
        <div className="flex-shrink-0 border-b border-border">
          {/* On a phone the question takes its own line above the buttons. */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 sm:flex-nowrap sm:px-6">
            <p className="w-full min-w-0 truncate text-sm leading-5 font-medium text-foreground sm:w-auto sm:max-w-1/2" title={headline || undefined}>
              {headline}
            </p>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <ParticipantAvatars sessionId={sessionId} members={members} isOwner={isOwner} onMembersChange={onMembersChange} />
              <LabelPicker
                target="session"
                targetId={sessionId}
                labels={labels}
                onChange={onLabelsChange ?? (() => {})}
                canEdit={isOwner || canEdit}
              />
              {canDownload && <SqlDownloadDialog sessionId={sessionId} connectionId={latestConnectionId} />}
              {isOwner && (
                <Button variant="outline" size="xs" onClick={() => setShowInviteModal(true)}>
                  <PlusIcon className="size-3" />
                  Invite
                </Button>
              )}
              {headerActions}
            </div>
          </div>
        </div>
      )}

      {/* Queue banner — visible to all participants when runs are active/queued */}
      <QueueBanner items={queueItems} onCancel={cancelRun} />

      {/* Messages - scrollable area */}
      <div className="flex-1 min-h-0 relative">
        <div ref={scrollContainerRef} className="h-full overflow-y-auto overflow-x-hidden overscroll-contain">
          <MessageList messages={messages} sessionId={sessionId} enableCollaboration={enableCollaboration} canEdit={canEdit} onDeleteMessage={onDeleteMessage} emptyState={emptyState} artifacts={artifacts} onArtifactChange={onArtifactChange} isOwner={isOwner} renderMessageFooter={renderMessageFooter} onAnswerQuestions={(text) => handleSend(text)} answeringDisabled={isInputDisabled || isLoading || isQueued} feedbackMap={feedbackMap} onFeedbackSubmit={onFeedbackSubmit} onFeedbackRemove={onFeedbackRemove} />
        </div>
        {/* Content fades into the composer instead of meeting a hard edge. */}
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-16 bg-linear-to-t from-background to-transparent" />
        {/* Always there once the conversation has started, just above the composer. */}
        {messages.length > 0 && (
          <ConversationNav
            position={position}
            contents={contents}
            onTop={jumpTop}
            onPrev={jumpPrev}
            onNext={jumpNext}
            // useAutoScroll's: it re-engages following a streaming answer.
            onBottom={scrollToBottom}
            onSelect={goTo}
            className="absolute bottom-2 left-1/2 z-20 -translate-x-1/2"
          />
        )}
      </div>

      {/* Input - fixed at bottom */}
      <div className="flex-shrink-0">
        <InputArea
          variant="chat"
          // Only what the owner sends from this composer may invite: a question card's
          // answer (handleSend above) quotes the agent's text, which mustn't grant access.
          onSend={mentionTarget ? (message, images, files, sendOptions) => handleSend(message, images, files, { ...sendOptions, mentionInvites: true }) : handleSend}
          onStop={onStop}
          onSteer={onSteer && mentionTarget ? (message) => onSteer(message, { mentionInvites: true }) : onSteer}
          canSteer={!!onSteer && canSteer}
          isLoading={isLoading || isQueued}
          disabled={isInputDisabled}
          draft={inputDraft}
          sources={sources}
          mentionTarget={mentionTarget}
          placeholder={
            disabled
              ? (inputPlaceholder ?? 'Fork this conversation to continue...')
              : !canEdit
                ? 'You have view-only access'
                : isQueued
                  ? 'Message queued...'
                  : isLoading && onSteer && canSteer
                    ? 'Add to the running analysis...'
                    : inputPlaceholder
          }
        />
        <footer className="px-4 pb-3 text-center text-xs text-muted-foreground">
          Query can make mistakes.
        </footer>
      </div>

      {/* Invite modal */}
      {showInviteModal && sessionId && (
        <InviteModal
          sessionId={sessionId}
          everyoneCanEdit={members.some((m) => m.user_id === ORG_MEMBER_ID)}
          onClose={() => setShowInviteModal(false)}
          onInvited={(member) => {
            if (onMembersChange) {
              onMembersChange([...members.filter((m) => m.user_id !== member.user_id), member]);
            }
          }}
        />
      )}
    </div>
  );
}

function PlusIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}


