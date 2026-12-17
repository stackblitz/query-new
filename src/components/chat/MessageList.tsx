'use client';

import { useEffect, useState } from 'react';
import { MessageBubble } from './MessageBubble';
import { QuestionCard } from './QuestionCard';
import { ChatMessage, Artifact } from '@/types';
import { withoutNotesShownInReplies } from '@/lib/streaming-placeholder';
import { useAuth } from '@/hooks/useAuth';
import { useBranding } from '@/hooks/useBranding';
import { QueryWordmark } from '@/components/brand/QueryLogo';
import { cn } from '@/lib/utils';
import { CHAT_COLUMN } from './chat-column';

interface MessageListProps {
  messages: ChatMessage[];
  sessionId?: string | null;
  enableCollaboration?: boolean;
  canEdit?: boolean;
  onDeleteMessage?: (messageId: string) => Promise<void>;
  emptyState?: React.ReactNode;
  onSuggestionClick?: (text: string) => void;
  artifacts?: Artifact[];
  onArtifactChange?: (artifact: Artifact) => void;
  isOwner?: boolean;
  feedbackMap?: Map<string, 'positive' | 'negative'>;
  onFeedbackSubmit?: (messageId: string, rating: 'positive' | 'negative', comment?: string) => void;
  onFeedbackRemove?: (messageId: string) => void;
  renderMessageFooter?: (message: ChatMessage) => React.ReactNode;
  /** Sends a question card's answers as the next message; without it cards are read-only. */
  onAnswerQuestions?: (text: string) => void;
  /** A run is going (or the composer is off): cards can't be answered right now. */
  answeringDisabled?: boolean;
}

export function MessageList({ messages, sessionId, enableCollaboration, canEdit, onDeleteMessage, emptyState, onSuggestionClick, artifacts, onArtifactChange, isOwner, feedbackMap, onFeedbackSubmit, onFeedbackRemove, renderMessageFooter, onAnswerQuestions, answeringDisabled }: MessageListProps) {
  const { user } = useAuth();
  const { productName, logoUrl } = useBranding();
  const isAdmin = useIsOrgAdmin(Boolean(sessionId));
  if (messages.length === 0) {
    if (emptyState) {
      return <div className="min-h-full flex items-center justify-center py-8">{emptyState}</div>;
    }
    return (
      <div className="min-h-full flex items-center justify-center py-8">
        <div className="text-center space-y-4 px-4">
          <h2 className="text-2xl font-semibold text-foreground">
            {/* An org's own logo outranks the Query wordmark: the heading stays text, as before. */}
            {!logoUrl ? <QueryWordmark label={productName} className="mx-auto block h-10 w-auto" /> : productName}
          </h2>
          <p className="text-muted-foreground max-w-md mx-auto text-center">
            Ask a question about your data to get started
          </p>
          <div className="flex flex-wrap justify-center gap-2 pt-4">
            <SuggestionChip text="What is the current ARR?" onClick={onSuggestionClick} />
            <SuggestionChip text="Show me all the tables related to marketing data." onClick={onSuggestionClick} />
            <SuggestionChip text="Create a bar chart of users created by month." onClick={onSuggestionClick} />
          </div>
        </div>
      </div>
    );
  }

  const visible = withoutNotesShownInReplies(messages);
  // Only the newest reply's questions can be answered: once anything is sent
  // after it (a click on the card, or a typed message) the card is history.
  const lastIdx = visible.length - 1;
  // Each answer's place in the chat (1, 2, 3…), in order.
  let answers = 0;

  return (
    // The pane is a container so the column can hand its width down to
    // answer tables, which may grow past the column (see AnswerTable).
    <div className="@container">
      <div className={cn(CHAT_COLUMN, 'py-4 [--chat-pane-width:100cqw]')}>
        {visible.map((message, idx) => {
          const answerNumber = message.role === 'assistant' ? ++answers : undefined;
          const inlineArtifacts = artifacts?.filter(
            (a) => (a.type === 'chart' || a.type === 'block') && a.message_id === message.id,
          );
          // Auto-accept runs for whoever asked the question being answered, so
          // collaborators watching the same card don't each send the answers.
          const askedBy = message.pendingQuestions
            ? visible.slice(0, idx).reverse().find((m) => m.role === 'user')?.senderEmail
            : undefined;
          const questionCard = message.role === 'assistant' && message.pendingQuestions && !message.isStreaming ? (
            <QuestionCard
              key={message.pendingQuestions.id}
              questions={message.pendingQuestions}
              interactive={idx === lastIdx && !!onAnswerQuestions && !answeringDisabled}
              onSubmit={(text) => onAnswerQuestions?.(text)}
              autoAccept={!askedBy || !user?.email || askedBy === user.email}
            />
          ) : null;
          const extraFooter = renderMessageFooter?.(message);
          const footer = questionCard || extraFooter ? (
            <div className="space-y-3">
              {questionCard}
              {extraFooter}
            </div>
          ) : null;
          // A rule where the next question starts, so each exchange reads as one.
          const startsExchange = message.role === 'user' && visible[idx - 1]?.role === 'assistant';
          return (
            <div key={message.id}>
              {startsExchange && <div aria-hidden className="mx-4 mt-6 mb-4 border-t border-border sm:mx-6" />}
              <MessageBubble
                message={message}
                sessionId={sessionId}
                enableCollaboration={enableCollaboration}
                canEdit={canEdit}
                onDelete={onDeleteMessage}
                inlineArtifacts={inlineArtifacts}
                onArtifactChange={onArtifactChange}
                isOwner={isOwner}
                feedbackRating={feedbackMap?.get(message.id)}
                onFeedbackSubmit={onFeedbackSubmit}
                onFeedbackRemove={onFeedbackRemove}
                canSaveAsEval={isAdmin}
                answerNumber={answerNumber}
              />
              {footer && <div className="px-4 pb-4 sm:px-6">{footer}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Whether the viewer administers their org (the server's answer; false until it comes, or on any failure). */
function useIsOrgAdmin(enabled: boolean): boolean {
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    fetch('/api/admin/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => live && setIsAdmin(data?.isAdmin === true))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [enabled]);
  return enabled && isAdmin;
}

export function SuggestionChip({ text, onClick }: { text: string; onClick?: (text: string) => void }) {
  return (
    <button
      className="px-4 py-2.5 md:py-2 rounded-full bg-muted hover:bg-muted/80 text-sm transition-colors"
      onClick={() => onClick?.(text)}
    >
      {text}
    </button>
  );
}
