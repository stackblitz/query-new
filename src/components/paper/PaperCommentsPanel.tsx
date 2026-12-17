'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, MessageSquare, RotateCcw, Sparkles, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { MentionField } from '@/components/document/MentionField';
import { splitMentions } from '@/lib/comments/mentions';
import { formatDate } from '@/lib/format-date';
import { colorOf, initialsOf, AGENT_COLOR } from '@/lib/paper/colors';
import { ASSISTANT_NAME, ASSISTANT_MENTION_SPLIT_RE } from '@/lib/paper/assistant';
import type { PaperThreadComment } from '@/lib/paper/types';
import type { ThreadAnchor } from '@/lib/paper/comment-anchor';
import { cn } from '@/lib/utils';

interface Props {
  paperId: string;
  comments: PaperThreadComment[];
  currentUserId: string | null;
  canComment: boolean;
  canEdit: boolean;
  activeThreadId: string | null;
  /** A thread being started on a selection: its composer opens at the top. */
  draft: ThreadAnchor | null;
  /** Thread ids in document order; threads whose text is gone come last. */
  order?: string[];
  /** The new thread's id once posted; null when cancelled. */
  onDraftDone: (threadId: string | null) => void;
  onSelectThread: (threadId: string) => void;
  onChanged: () => void;
  onClose: () => void;
}

function Avatar({ comment }: { comment: PaperThreadComment }) {
  const agent = comment.author_kind === 'agent';
  const color = agent ? AGENT_COLOR : colorOf(comment.user_id);
  return (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white" style={{ backgroundColor: color }} aria-hidden>
      {agent ? <Sparkles className="h-3 w-3" /> : initialsOf(comment.user_email ?? '?')}
    </span>
  );
}

function Body({ content }: { content: string }) {
  return (
    <p className="whitespace-pre-wrap break-words text-sm">
      {splitMentions(content).map((part, i) =>
        part.mention ? (
          <span key={i} className="rounded bg-primary/10 px-0.5 text-primary-text" title={part.mention}>{part.text}</span>
        ) : (
          <span key={i}>
            {part.text.split(ASSISTANT_MENTION_SPLIT_RE).map((t, j) => (j % 2 === 1 ? <span key={j} className="rounded bg-violet-500/10 px-0.5 text-violet-700 dark:text-violet-300">{t}</span> : t))}
          </span>
        ),
      )}
    </p>
  );
}

function Composer({ paperId, placeholder, onSubmit, onCancel, autoFocus }: { paperId: string; placeholder: string; onSubmit: (text: string) => Promise<boolean>; onCancel?: () => void; autoFocus?: boolean }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    if (await onSubmit(text)) setText('');
    setBusy(false);
  };
  return (
    <div className="space-y-2">
      <MentionField
        target={{ paperId }}
        assistant={ASSISTANT_NAME}
        value={text}
        autoFocus={autoFocus}
        onValueChange={setText}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void submit();
          }
          if (e.key === 'Escape' && onCancel) onCancel();
        }}
        placeholder={placeholder}
        rows={2}
        className="min-h-16 text-sm"
      />
      <div className="flex items-center justify-end gap-2">
        {onCancel && <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>}
        <Button size="sm" onClick={submit} disabled={!text.trim() || busy}>Comment</Button>
      </div>
    </div>
  );
}

export function PaperCommentsPanel({ paperId, comments, currentUserId, canComment, canEdit, activeThreadId, draft, order, onDraftDone, onSelectThread, onChanged, onClose }: Props) {
  const [showResolved, setShowResolved] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const threads = useMemo(() => {
    const rank = new Map((order ?? []).map((id, i) => [id, i]));
    return comments
      .filter((c) => !c.parent_id)
      .map((c, i) => ({ c, i }))
      .sort((a, b) => (rank.get(a.c.id) ?? Infinity) - (rank.get(b.c.id) ?? Infinity) || a.i - b.i)
      .map(({ c }) => c);
  }, [comments, order]);
  const visible = threads.filter((t) => (showResolved ? t.resolved_at : !t.resolved_at));
  const repliesOf = (id: string) => comments.filter((c) => c.parent_id === id);

  // Again once the threads load, for a thread the page was opened on (a notification's link).
  useEffect(() => {
    if (!activeThreadId) return;
    listRef.current?.querySelector(`[data-thread="${CSS.escape(activeThreadId)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [activeThreadId, threads.length]);

  /** The posted comment, or null (after a toast) when it wasn't. */
  const post = async (body: Record<string, unknown>): Promise<PaperThreadComment | null> => {
    const res = await fetch(`/api/papers/${paperId}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(data.error ?? 'Could not post the comment');
      return null;
    }
    if (data.agent?.runId) toast.success('Query is working on it. Watch the chat.');
    else if (data.agent?.error) toast.error(data.agent.error);
    onChanged();
    return data.comment as PaperThreadComment;
  };

  const act = async (url: string, method: string) => {
    const res = await fetch(url, { method });
    if (!res.ok) toast.error('Something went wrong. Try again.');
    onChanged();
  };

  return (
    <div className="flex h-full flex-col border-l bg-background">
      <div className="flex items-center justify-between border-b px-3 py-2">
        <div className="flex items-center gap-2">
          <MessageSquare className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-medium">Comments</h2>
        </div>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setShowResolved((v) => !v)}>
            {showResolved ? 'Open' : 'Resolved'}
          </Button>
          <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onClose} aria-label="Close comments"><X className="h-4 w-4" /></Button>
        </div>
      </div>
      <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-3">
        {draft && canComment && (
          <div className="rounded-lg border border-primary/40 bg-card p-3 shadow-sm">
            <p className="mb-2 border-l-2 border-amber-400 pl-2 text-xs text-muted-foreground line-clamp-3">{draft.quote}</p>
            <Composer
              paperId={paperId}
              autoFocus
              placeholder="Comment, @ to mention someone, or @query to ask Query"
              onSubmit={async (text) => {
                const comment = await post({ content: text, quoted_text: draft.quote, block_id: draft.blockId, occurrence: draft.occurrence, context: draft.context });
                if (comment) onDraftDone(comment.id);
                return !!comment;
              }}
              onCancel={() => onDraftDone(null)}
            />
          </div>
        )}
        {visible.length === 0 && (!draft || !canComment) && (
          <div className="px-2 py-10 text-center text-sm text-muted-foreground">
            {showResolved ? 'No resolved threads' : canComment ? 'Select text and choose Comment to start a thread. Mention @query to bring in query.' : 'No comments'}
          </div>
        )}
        {visible.map((thread) => {
          const replies = repliesOf(thread.id);
          const mine = thread.user_id === currentUserId && thread.author_kind !== 'agent';
          return (
            <div
              key={thread.id}
              data-thread={thread.id}
              onClick={() => onSelectThread(thread.id)}
              className={cn('cursor-pointer rounded-lg border bg-card p-3 transition-shadow', activeThreadId === thread.id && 'border-primary/50 shadow-sm ring-1 ring-primary/20')}
            >
              {thread.quoted_text && <p className="mb-2 border-l-2 border-amber-400 pl-2 text-xs text-muted-foreground line-clamp-2">{thread.quoted_text}</p>}
              {[thread, ...replies].map((c) => (
                <div key={c.id} className="group/comment mb-2 flex gap-2 last:mb-0">
                  <Avatar comment={c} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-medium">{c.author_kind === 'agent' ? ASSISTANT_NAME : (c.user_email?.split('@')[0] ?? 'someone')}</span>
                      <span className="text-muted-foreground">{formatDate(c.created_at)}</span>
                      {((c.user_id === currentUserId && c.author_kind !== 'agent') || canEdit) && (
                        <button
                          type="button"
                          className="ml-auto opacity-0 transition-opacity group-hover/comment:opacity-100 focus:opacity-100"
                          title="Delete"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (confirm(c.parent_id ? 'Delete this reply?' : 'Delete this thread?')) void act(`/api/papers/${paperId}/comments/${c.id}`, 'DELETE');
                          }}
                        >
                          <Trash2 className="h-3 w-3 text-muted-foreground" />
                        </button>
                      )}
                    </div>
                    <Body content={c.content} />
                  </div>
                </div>
              ))}
              <div className="mt-2 flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                {(mine || canEdit) && (
                  thread.resolved_at ? (
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => act(`/api/papers/${paperId}/comments/${thread.id}/resolve`, 'DELETE')}>
                      <RotateCcw className="h-3 w-3" /> Reopen
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => act(`/api/papers/${paperId}/comments/${thread.id}/resolve`, 'POST')}>
                      <Check className="h-3 w-3" /> Resolve
                    </Button>
                  )
                )}
              </div>
              {canComment && !thread.resolved_at && activeThreadId === thread.id && (
                <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                  <Composer paperId={paperId} placeholder="Reply… (@ to mention, @query to ask Query)" onSubmit={async (text) => !!(await post({ content: text, parent_id: thread.id }))} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
