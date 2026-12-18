'use client';

import { useState, useMemo, useRef, useEffect, useLayoutEffect, useContext, lazy, Suspense } from 'react';
import { cn } from '@/lib/utils';
import { countToolActivities, summarizeToolActivities, type ToolActivitySummary } from '@/lib/tool-activity';
import { extractSQLBlocks, extractSQLQueries, shownMarkdown, shownText } from '@/lib/chat/answer-text';
import { ReplyNotes } from './ReplyNotes';
import { ToolActivityTree, StepStatusIcon as StepIcon } from './ToolActivityTree';
import { AnswerSources } from './AnswerSources';
import { ChatMessage, ImageAttachment, FileAttachment, Artifact, ChartConfig, ToolActivity } from '@/types';
import { useAuth } from '@/hooks/useAuth';
import { ChartView } from '@/components/document/ChartView';
import { ReactionBar } from '@/components/document/ReactionBar';
import { CommentsPanel } from '@/components/document/CommentsPanel';
import { LinkedCommentContext } from '@/hooks/useLinkedComment';
import { ArtifactSqlPanel } from '@/components/document/ArtifactSqlPanel';
import { MessageCommentButton } from './MessageCommentButton';
import { AskDataTeamButton } from './AskDataTeamButton';
import { SqlQueryChip } from './SqlQueryChip';
import { MessageFeedback } from './MessageFeedback';
import { CopyablePre } from './CopyablePre';
import { AnswerTable, AnswerTableCell, AnswerTableHeader, AnswerTableRow } from './AnswerTable';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import ReactMarkdown, { type Components } from 'react-markdown';
import { answerRehypePlugins, hastText, messageRemarkPlugins, type HastNode } from '@/lib/markdown/message-markdown';
import { Copy, Check, ChevronDown, FlaskConical } from 'lucide-react';
import { toast } from 'sonner';
import { TRUNCATED_DOWNLOAD_NOTICE } from '@/lib/download/csv';
import { statementConnection } from '@/lib/artifacts/sql';
import type { StoryBlock } from '@/lib/story/types';
import { StoryBlockView } from '@/components/story/StoryBlockView';
import { splitMentions } from '@/lib/comments/mentions';

// Admins only, and only once opened: it brings the eval case schema and its SQL parser.
const SaveAsEvalDialog = lazy(() => import('./SaveAsEvalDialog').then((m) => ({ default: m.SaveAsEvalDialog })));

interface MessageBubbleProps {
  message: ChatMessage;
  sessionId?: string | null;
  enableCollaboration?: boolean;
  /** The /share link the page was opened from; passed on to the comment and reaction calls. */
  shareId?: string;
  canEdit?: boolean;
  onDelete?: (messageId: string) => Promise<void>;
  /** The reply's charts and story blocks, drawn under it in the order the run made them. */
  inlineArtifacts?: Artifact[];
  onArtifactChange?: (artifact: Artifact) => void;
  isOwner?: boolean;
  feedbackRating?: 'positive' | 'negative';
  onFeedbackSubmit?: (messageId: string, rating: 'positive' | 'negative', comment?: string) => void;
  onFeedbackRemove?: (messageId: string) => void;
  /** The viewer is an org admin: an answer's menu offers "Save as eval". */
  canSaveAsEval?: boolean;
  /** Which of the chat's answers this is (1, 2, 3…): the contents and their jumps find it by `data-answer`. */
  answerNumber?: number;
}

export function MessageBubble({ message, sessionId, enableCollaboration = false, shareId, canEdit = false, onDelete, inlineArtifacts, onArtifactChange, isOwner, feedbackRating, onFeedbackSubmit, onFeedbackRemove, canSaveAsEval = false, answerNumber }: MessageBubbleProps) {
  const isUser = message.role === 'user';
  const [showThinking, setShowThinking] = useState(false);
  // A notification's link to a comment on this message opens its comments,
  // also when it is followed while the chat is open (the page stays mounted).
  const linked = useContext(LinkedCommentContext);
  const linkedCommentId = linked.messageId === message.id ? linked.commentId : null;
  const [showComments, setShowComments] = useState(linkedCommentId !== null);
  const [openedFor, setOpenedFor] = useState(linkedCommentId);
  if (openedFor !== linkedCommentId) {
    setOpenedFor(linkedCommentId);
    if (linkedCommentId) setShowComments(true);
  }
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const { user } = useAuth();

  const [isDownloading, setIsDownloading] = useState(false);
  const [isCopied, setIsCopied] = useState(false);

  // While the agent is still working and has produced no text, the bordered
  // bubble with a blinking cursor reads as a stalled response. The thinking
  // block and the tool-step line carry the progress; the bubble and its
  // timestamp appear with the first text.
  const awaitingText = !isUser && Boolean(message.isStreaming) && message.content.trim() === '';

  const sqlQueries = useMemo(() => {
    if (isUser || message.isStreaming) return [];
    return extractSQLQueries(message.content);
  }, [message.content, isUser, message.isStreaming]);
  // The finished answer's queries are pills in its action row rather than
  // blocks in its text; without the row (no session) they stay inline.
  const sqlBlocks = useMemo(() => {
    if (isUser || message.isStreaming || !sessionId) return [];
    return extractSQLBlocks(message.content);
  }, [message.content, isUser, message.isStreaming, sessionId]);

  const showDelete = Boolean(canEdit && onDelete) && !message.isStreaming;
  // A streamed reply is known by its saved id once its run ended.
  const savedReplyId = !isUser && !message.isStreaming ? (message.savedId ?? message.id) : null;
  const showSaveAsEval = canSaveAsEval && Boolean(sessionId) && savedReplyId !== null;
  const showActions = showDelete || showSaveAsEval;
  const [savingAsEval, setSavingAsEval] = useState(false);

  // Only the sender's actual email — don't fall back to the viewer's email,
  // which would incorrectly attribute old messages to whoever is viewing.
  const senderEmail = message.senderEmail;

  // Show sender label for user messages when someone else sent it
  const showSenderLabel = isUser && !!senderEmail && senderEmail !== user?.email;

  // What the message shows, and Copy copies; and what its markdown draws, with
  // a finished answer's SQL left to the action row's pills. Shared with the
  // conversation's contents (answer-text), so its sections are the ones drawn.
  const displayContent = useMemo(() => shownText(message), [message]);
  const markdownSource = useMemo(() => shownMarkdown(message, { sqlAsPills: Boolean(sessionId) }), [message, sessionId]);

  // Track which <details> elements are open across re-renders (by index)
  const proseRef = useRef<HTMLDivElement>(null);
  const openDetailsIndices = useRef<Set<number>>(new Set());

  // One open state for the steps line, which moves into the answer when the
  // first text arrives: an open step list stays open.
  const [stepsOpen, setStepsOpen] = useState(false);

  // An answer is one markdown tree: the `h1` it opens with draws as its title
  // (answerRehypePlugins marks it), then its lead and its sections, so links,
  // reference definitions and footnotes resolve across all of it. Users'
  // messages are plain text. Memoized so scroll-induced parent re-renders don't
  // recreate the DOM and collapse open <details> elements.
  const answerContent = useMemo(() => (
    !isUser && markdownSource ? (
      <ReactMarkdown remarkPlugins={messageRemarkPlugins} rehypePlugins={answerRehypePlugins} components={MARKDOWN_COMPONENTS}>
        {markdownSource}
      </ReactMarkdown>
    ) : null
  ), [isUser, markdownSource]);

  // Restore open state on <details> elements after ReactMarkdown re-renders.
  useEffect(() => {
    const el = proseRef.current;
    if (!el) return;
    const detailsElements = el.querySelectorAll('details');
    const cleanups: (() => void)[] = [];
    detailsElements.forEach((details, index) => {
      if (openDetailsIndices.current.has(index)) {
        details.open = true;
      }
      const handler = () => {
        if (details.open) {
          openDetailsIndices.current.add(index);
        } else {
          openDetailsIndices.current.delete(index);
        }
      };
      details.addEventListener('toggle', handler);
      cleanups.push(() => details.removeEventListener('toggle', handler));
    });
    return () => cleanups.forEach(fn => fn());
  }, [markdownSource]);

  const time = message.timestamp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const activitySummary = !isUser && message.toolActivities && countToolActivities(message.toolActivities) > 0
    ? summarizeToolActivities(message.toolActivities)
    : null;

  const actionsMenu = showActions ? (
    // Always visible below md — on touch there is no hover, so deleting
    // a message was undiscoverable while its hit box stayed live.
    <div className="absolute top-2 right-2 opacity-100 md:opacity-0 md:group-hover/message:opacity-100 md:focus-within:opacity-100 md:has-[[data-state=open]]:opacity-100 transition-opacity z-10">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="toolbar"
            size="icon-xs"
            className={isUser ? 'text-background/70 hover:bg-background/15 hover:text-background' : 'hover:bg-border'}
            aria-label="Message actions"
          >
            <EllipsisIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[140px]">
          {showSaveAsEval && (
            <DropdownMenuItem onClick={() => setSavingAsEval(true)}>
              <FlaskConical className="h-4 w-4 mr-2" />
              Save as eval
            </DropdownMenuItem>
          )}
          {showDelete && (
            <DropdownMenuItem
              className="text-destructive focus:text-destructive focus:bg-destructive/10"
              onClick={() => setShowDeleteConfirm(true)}
            >
              <TrashIcon className="h-4 w-4 mr-2" />
              Delete
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  ) : null;

  const collaboration = enableCollaboration && !message.isStreaming ? (
    <>
      <div className={cn('group/collab flex items-center gap-2 mt-0.5 max-w-full min-w-0 flex-wrap', isUser ? 'justify-end' : 'justify-start')}>
        <ReactionBar messageId={message.id} shareId={shareId} compact />
        <MessageCommentButton messageId={message.id} shareId={shareId} expanded={showComments} onToggle={() => setShowComments(!showComments)} />
      </div>
      {showComments && (
        <div className="w-md max-w-full min-w-0 mt-1 rounded-surface border border-input bg-card">
          <CommentsPanel
            messageId={message.id}
            shareId={shareId}
            focusCommentId={linkedCommentId}
            initialCollapsed={false}
            className="border-t-0"
          />
        </div>
      )}
    </>
  ) : null;

  return (
    <div
      id={`message-${message.id}`}
      // Every message, for the conversation's previous and next jumps.
      data-message
      data-answer={!isUser && answerNumber ? answerNumber : undefined}
      className={cn('@container px-4 sm:px-6', isUser ? 'py-3' : 'py-4')}
    >
      {isUser ? (
        // Your prompt: a dark bubble at the right, no wider than two thirds.
        <div className="ml-auto flex w-fit max-w-full min-w-0 flex-col items-end gap-1 @xl:max-w-2/3">
          <div className={cn('group/message relative max-w-full min-w-0 rounded-2xl bg-foreground px-4 py-3 text-sm leading-relaxed text-background', showActions && 'pr-11 md:pr-10')}>
            {actionsMenu}
            <MessageImages message={message} />
            <MessageFiles message={message} />
            <ClampedPrompt>
              {/* A person @mentioned from the composer's list reads as "@Jane Doe", not the stored "@[Jane Doe](jane@acme.com)". */}
              {splitMentions(displayContent).map((part, i) =>
                part.mention ? <span key={i} className="font-semibold" title={part.mention}>{part.text}</span> : part.text,
              )}
            </ClampedPrompt>
          </div>
          <div className="flex flex-row-reverse items-center gap-1.5 px-1">
            {showSenderLabel && (
              <span className="text-[11px] font-medium text-muted-foreground">
                {senderEmail?.split('@')[0]}
              </span>
            )}
            {message.steerStatus && message.steerStatus !== 'requeued' && (
              <span className="text-[11px] text-placeholder">
                {message.steerStatus === 'discarded'
                  ? message.steerReason
                    ? `Not delivered — ${message.steerReason}`
                    : 'Not delivered — the run stopped before reading it'
                  : message.steerStatus === 'injected'
                    ? 'Added while running'
                    : 'Picked up at the next step…'}
              </span>
            )}
            <span className="text-[11px] text-placeholder">{time}</span>
          </div>
          {collaboration}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col">
          {/* Thinking dropdown - only for assistant messages with thinking content */}
          {message.thinking && (
            <div className="w-full mb-2">
              <button
                onClick={() => setShowThinking(!showThinking)}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <ChevronIcon className={cn('h-3 w-3 transition-transform', showThinking && 'rotate-90')} />
                <span>Thinking</span>
              </button>
              {showThinking && (
                <div className="mt-2 p-3 rounded-field bg-muted/50 border border-input text-xs text-muted-foreground max-h-64 overflow-auto">
                  {/* `pre-wrap` only wraps at soft-wrap opportunities, so without
                      `break-words` a long token escapes the bubble entirely. */}
                  <pre className="whitespace-pre-wrap break-words font-mono">{message.thinking}</pre>
                </div>
              )}
            </div>
          )}

          {awaitingText ? (
            // While the agent works with no text yet, the steps line carries the progress.
            activitySummary && <StepsLine time={null} summary={activitySummary} activities={message.toolActivities!} open={stepsOpen} onOpenChange={setStepsOpen} />
          ) : (
            <div ref={proseRef} className="group/message relative min-w-0 @xl:px-8">
              {actionsMenu}
              {/* When it was answered and how, then the answer itself: its title
                  (when it opens with one), its lead and its sections. */}
              {activitySummary ? (
                <StepsLine time={time} summary={activitySummary} activities={message.toolActivities!} open={stepsOpen} onOpenChange={setStepsOpen} />
              ) : (
                <p className="text-xs text-muted-foreground">{time}</p>
              )}
              <div className={cn(ANSWER_PROSE, 'mt-3')}>
                {answerContent}
                {message.isStreaming && <StreamingCursor />}
              </div>
              {!message.isStreaming && <AnswerSources sources={message.querySources} className="mt-4" />}
            </div>
          )}

          <ReplyNotes
            activities={message.toolActivities}
            pending={message.pendingNotes}
            viewerEmail={user?.email}
          />

          {inlineArtifacts && inlineArtifacts.length > 0 && (
            <div className="w-full mt-8 space-y-6">
              {inlineArtifacts.map((artifact) => artifact.type === 'block' ? (
                <StoryBlockView key={artifact.id} block={artifact.data as StoryBlock} />
              ) : (
                <div
                  key={artifact.id}
                  className="rounded-xl border border-border bg-card p-4 @xl:p-6"
                >
                  <ChartView config={artifact.data as ChartConfig} inline />
                  {sessionId && (
                    <ArtifactSqlPanel
                      sessionId={sessionId}
                      artifact={artifact}
                      canEdit={canEdit}
                      onArtifactChange={onArtifactChange}
                    />
                  )}
                </div>
              ))}
            </div>
          )}

          {sessionId && !message.isStreaming && (
            <div className="w-full mt-5 flex flex-wrap items-start gap-2 @xl:px-8">
              <Button
                variant="chip"
                size="chip"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(displayContent);
                    setIsCopied(true);
                    setTimeout(() => setIsCopied(false), 2000);
                  } catch (err) {
                    console.error('[MessageBubble] Copy failed:', err);
                    toast.error('Failed to copy to clipboard');
                  }
                }}
              >
                {isCopied ? (
                  <Check className="size-3.5 text-green-500 dark:text-green-400" />
                ) : (
                  <Copy className="size-3.5" />
                )}
                {isCopied ? 'Copied' : 'Copy'}
              </Button>
              {sqlQueries.length === 1 && sqlQueries.map((sql, i) => (
                <Button
                  key={i}
                  variant="chip"
                  size="chip"
                  disabled={isDownloading}
                  onClick={async () => {
                    setIsDownloading(true);
                    try {
                      // The connection this statement ran on, else the answer's.
                      const connectionId = statementConnection(message.statementConnections, sql) ?? message.connectionId;
                      const res = await fetch('/api/download/query', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        // Ran on several (null) and the statement names none: the default, as one id can't say which.
                        // Recorded none (before #657): the route picks where such SQL runs.
                        body: JSON.stringify({
                          sql,
                          sessionId,
                          ...(connectionId ? { connectionId } : connectionId === null ? { useDefault: true } : {}),
                        }),
                      });
                      if (!res.ok) {
                        const err = await res.json().catch(() => ({}));
                        throw new Error((err as { error?: string }).error || 'Download failed');
                      }
                      const blob = await res.blob();
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = 'query-results.csv';
                      a.click();
                      URL.revokeObjectURL(url);
                      if (res.headers.get('X-Truncated') === 'true') toast.info(TRUNCATED_DOWNLOAD_NOTICE);
                    } catch (err) {
                      console.error('[MessageBubble] CSV download failed:', err);
                      // The server's reason, e.g. the answer's connection was removed or disabled.
                      toast.error(err instanceof Error ? err.message : 'Download failed');
                    } finally {
                      setIsDownloading(false);
                    }
                  }}
                >
                  <DownloadIcon className="size-3.5" />
                  {isDownloading ? 'Downloading...' : sqlQueries.length > 1 ? `Download CSV (${i + 1})` : 'Download CSV'}
                </Button>
              ))}
              <AskDataTeamButton sessionId={sessionId} messageId={message.id} />
              {sqlBlocks.map((sql, i) => (
                <SqlQueryChip key={i} sql={sql} label={sqlBlocks.length > 1 ? `SQL query ${i + 1}` : 'View SQL query'} />
              ))}
              {isOwner && onFeedbackSubmit && onFeedbackRemove && (
                <MessageFeedback
                  messageId={message.id}
                  currentRating={feedbackRating}
                  onSubmit={onFeedbackSubmit}
                  onRemove={onFeedbackRemove}
                />
              )}
            </div>
          )}

          {collaboration && <div className="mt-1 @xl:px-8">{collaboration}</div>}
        </div>
      )}

      {savingAsEval && savedReplyId && (
        <Suspense fallback={null}>
          <SaveAsEvalDialog messageId={savedReplyId} onClose={() => setSavingAsEval(false)} />
        </Suspense>
      )}

      {/* Delete confirmation dialog */}
      <Dialog open={showDeleteConfirm} onOpenChange={setShowDeleteConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete message</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>If you continue, this message and its comments will be permanently deleted. Its charts and tables will also be unlinked. This can&apos;t be undone.</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDeleteConfirm(false)} disabled={isDeleting}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={isDeleting}
              onClick={async () => {
                setIsDeleting(true);
                try {
                  await onDelete?.(message.id);
                  setShowDeleteConfirm(false);
                } catch {
                  // Keep dialog open on error
                } finally {
                  setIsDeleting(false);
                }
              }}
            >
              {isDeleting ? 'Deleting...' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// The reading measure of an answer: text stays within two thirds of the
// column, while tables and charts take its full width. Sized by the answer's
// own width (`@xl`, 36rem), not the viewport: the same answer sits in the
// chat page and in narrow panes (dashboard chat, the app builder).
const ANSWER_PROSE =
  'prose prose-sm prose-neutral dark:prose-invert max-w-none min-w-0 break-words text-sm leading-[1.5] [&>:first-child]:mt-0 [&>:last-child]:mb-0 @xl:[&>p]:max-w-2/3 @xl:[&>ul]:max-w-2/3 @xl:[&>ol]:max-w-2/3 @xl:[&>blockquote]:max-w-2/3 @xl:[&>h2]:max-w-2/3 @xl:[&>h3]:max-w-2/3';

// How answers render. Module-level so they are never rebuilt. `node`
// (react-markdown's hast) never reaches the DOM.
const MARKDOWN_COMPONENTS: Components = {
  details({ children, node: _node, ...props }) {
    return (
      <details className="my-3 border border-input rounded-field overflow-hidden" {...props}>
        {children}
      </details>
    );
  },
  summary({ children, node: _node, ...props }) {
    return (
      <summary className="cursor-pointer bg-muted px-3 py-2 text-sm font-medium hover:bg-border transition-colors" {...props}>
        {children}
      </summary>
    );
  },
  code({ className, children, node: _node, ...props }) {
    const isInline = !className;
    if (isInline) {
      return (
        // Inline code is where fully-qualified Snowflake identifiers live, and
        // those are single unbreakable tokens far wider than a phone's column.
        <code className="bg-muted px-1.5 py-0.5 rounded text-sm font-mono break-all" {...props}>
          {children}
        </code>
      );
    }
    return (
      <code className={cn('text-sm', className)} {...props}>
        {children}
      </code>
    );
  },
  pre({ children, node: _node, ...props }) {
    return (
      <CopyablePre
        // Code keeps horizontal scroll rather than wrapping — reflowing SQL
        // destroys the indentation that makes it readable.
        // `overscroll-x-contain` stops swiping past the end of a block from
        // triggering the browser's back gesture.
        className="bg-muted/50 border border-input rounded-field p-2.5 sm:p-3 overflow-x-auto overscroll-x-contain text-xs sm:text-sm"
        {...props}
      >
        {children}
      </CopyablePre>
    );
  },
  // Full width with rules to the answer's edges; the outer cells keep their
  // text on the prose's line (the body is inset 32px from `@xl` up).
  table({ children, node: _node, ...props }) {
    return <AnswerTable className="@xl:[&_td:first-child]:pl-8 @xl:[&_td:last-child]:pr-8 @xl:[&_th:first-child]:pl-8 @xl:[&_th:last-child]:pr-8" wrapperClassName="@xl:-mx-8" {...props}>{children}</AnswerTable>;
  },
  tr({ node: _node, ...props }) {
    return <AnswerTableRow {...props} />;
  },
  th({ node: _node, ...props }) {
    return <AnswerTableHeader {...props} />;
  },
  td({ node: _node, ...props }) {
    return <AnswerTableCell {...props} />;
  },
  a({ children, href, node: _node, ...props }) {
    return (
      <a
        href={href}
        className="text-foreground underline underline-offset-4 hover:text-muted-foreground"
        target="_blank"
        rel="noopener noreferrer"
        {...props}
      >
        {children}
      </a>
    );
  },
  ul({ children, node: _node, ...props }) {
    return (
      <ul className="list-disc pl-6 my-3 space-y-1.5 marker:text-muted-foreground" {...props}>
        {children}
      </ul>
    );
  },
  ol({ children, node: _node, ...props }) {
    return (
      <ol className="list-decimal pl-6 my-3 space-y-1.5 marker:text-muted-foreground" {...props}>
        {children}
      </ol>
    );
  },
  // A paragraph that opens with a bold label ("**How to read the numbers:**")
  // puts the label on its own line.
  p({ children, node, ...props }) {
    const first = (node as HastNode | undefined)?.children?.[0];
    const labelled = first?.tagName === 'strong' && /:\s*$/.test(hastText(first));
    return (
      <p className={cn('my-3 leading-[1.5]', labelled && '[&>strong:first-child]:block')} {...props}>
        {children}
      </p>
    );
  },
  strong({ children, node: _node, ...props }) {
    return (
      <strong className="font-semibold" {...props}>
        {children}
      </strong>
    );
  },
  // The `h1` an answer opens with is its title (answerRehypePlugins marks it);
  // any later one is an ordinary heading.
  h1({ children, node, ...props }) {
    const title = (node as HastNode | undefined)?.properties?.dataAnswerTitle !== undefined;
    return (
      <h1
        className={title
          ? 'mt-0 mb-4 text-[26px] leading-tight font-semibold tracking-[-0.02em] text-pretty text-foreground @xl:max-w-2/3 @xl:text-3xl'
          : 'text-lg font-semibold mt-4 mb-2 first:mt-0'}
        {...props}
      >
        {children}
      </h1>
    );
  },
  // Section titles: a step up from the body, well apart from the section
  // before and close to the line they introduce. The conversation's contents
  // scroll to them through `data-answer-section`.
  h2({ children, node: _node, ...props }) {
    return (
      <h2 data-answer-section className="text-2xl leading-tight font-semibold tracking-[-0.02em] text-pretty mt-14 mb-2 first:mt-0" {...props}>
        {children}
      </h2>
    );
  },
  h3({ children, node: _node, ...props }) {
    return (
      <h3 className="text-sm font-semibold text-pretty mt-4 mb-1 first:mt-0" {...props}>
        {children}
      </h3>
    );
  },
  blockquote({ children, node: _node, ...props }) {
    return (
      <blockquote className="border-l-2 border-input pl-3 my-3 italic text-muted-foreground" {...props}>
        {children}
      </blockquote>
    );
  },
  // No rules: the space above each section title already separates them.
  hr() {
    return null;
  },
};

function StreamingCursor() {
  return <span className="inline-block w-1.5 h-4 ml-1 bg-placeholder animate-pulse rounded-full" />;
}

/**
 * "10:12 AM · Completed 39 steps ⌄": when the answer came and how it got
 * there, opening the grouped step list. The side panel keeps the full timeline.
 */
function StepsLine({
  time,
  summary,
  activities,
  open,
  onOpenChange,
}: {
  time: string | null;
  summary: ToolActivitySummary;
  activities: ToolActivity[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <details open={open} onToggle={(e) => onOpenChange(e.currentTarget.open)} className="group/steps relative w-full">
      <summary
        className={cn(
          'flex w-fit max-w-full items-center gap-1.5 text-xs list-none cursor-pointer select-none rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden',
          summary.status === 'error' ? 'text-status-error' : 'text-muted-foreground hover:text-foreground',
        )}
      >
        {summary.status !== 'done' && <StepIcon status={summary.status} />}
        {time && (
          <>
            <span className="shrink-0">{time}</span>
            <span aria-hidden className="shrink-0">·</span>
          </>
        )}
        <span className="truncate min-w-0" title={summary.headline}>{summary.headline}</span>
        <ChevronDown aria-hidden className="size-3 shrink-0 stroke-[1.5] transition-transform group-open/steps:rotate-180" />
      </summary>
      <div className="mt-2 space-y-1.5">
        <ToolActivityTree activities={activities} rowClassName="text-muted-foreground" />
      </div>
    </details>
  );
}

/** A long prompt stops at five lines, with "Show more" to read the rest. */
function ClampedPrompt({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [children, expanded]);
  return (
    <>
      {/* `break-words` wraps a long token; the bubble's `max-w-full min-w-0`
          keeps it from out-growing the column. */}
      <div ref={ref} className={cn('whitespace-pre-wrap break-words', !expanded && 'line-clamp-5')}>
        {children}
      </div>
      {(overflows || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="mt-1.5 inline-flex items-center gap-1 rounded-sm text-xs font-medium text-background/70 outline-none hover:text-background focus-visible:ring-2 focus-visible:ring-background/50"
        >
          {expanded ? 'Show less' : 'Show more'}
          <ChevronDown aria-hidden className={cn('size-3 transition-transform', expanded && 'rotate-180')} />
        </button>
      )}
    </>
  );
}

function MessageImages({ message }: { message: ChatMessage }) {
  const images: ImageAttachment[] = message.images || message.metadata?.images || [];
  if (images.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2 mb-2">
      {images.map((img) => (
        <a
          key={img.id}
          href={`data:${img.mediaType};base64,${img.base64}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <img
            src={`data:${img.mediaType};base64,${img.base64}`}
            alt={img.name || 'Attached image'}
            className="max-w-[240px] max-h-[240px] rounded-field object-contain cursor-pointer hover:opacity-90 transition-opacity"
          />
        </a>
      ))}
    </div>
  );
}

function MessageFiles({ message }: { message: ChatMessage }) {
  const files: FileAttachment[] = message.files || message.metadata?.files || [];
  if (files.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2 mb-2">
      {files.map((file) => {
        const isPdf = file.mediaType === 'application/pdf';
        const chip = (
          <div
            key={file.id}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-field bg-muted border border-input text-sm"
          >
            <FileDocIcon className="h-4 w-4 text-muted-foreground shrink-0" />
            <span className="text-foreground truncate max-w-[200px]">
              {file.name}
            </span>
          </div>
        );

        if (isPdf) {
          return (
            <a
              key={file.id}
              href={`data:application/pdf;base64,${file.content}`}
              target="_blank"
              rel="noopener noreferrer"
              className="hover:opacity-80 transition-opacity"
            >
              {chip}
            </a>
          );
        }

        return chip;
      })}
    </div>
  );
}

function FileDocIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </svg>
  );
}

function EllipsisIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
    >
      <circle cx="12" cy="5" r="1.5" />
      <circle cx="12" cy="12" r="1.5" />
      <circle cx="12" cy="19" r="1.5" />
    </svg>
  );
}

function TrashIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </svg>
  );
}

function ChevronIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

function DownloadIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}
