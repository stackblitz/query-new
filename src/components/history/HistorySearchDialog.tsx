'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ListFilter, Loader2, Search } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useBranding } from '@/hooks/useBranding';
import { cn } from '@/lib/utils';

interface SearchResult {
  id: string;
  title: string | null;
  updated_at: string;
}

/** Recent conversations shown before anything is typed: few enough to need no scrolling. */
export const RECENT_LIMIT = 5;

/** Placeholder rows on the result rows' box, with titles of varied length. */
const SKELETON_WIDTHS = ['w-2/3', 'w-1/2', 'w-3/4', 'w-2/5', 'w-3/5'];

/** Keystrokes are debounced before the server search runs. */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * The history panel's Search: a large field over the page, with the matching
 * conversations under it. The query is the dialog's own, so typing never
 * filters the panel's list behind it. The panel's label filter does narrow
 * these results, which is why the dialog says so while one is set.
 */
export function HistorySearchDialog({
  open,
  onOpenChange,
  formatDate,
  labelIds = [],
  onClearLabelFilter,
  onNavigate,
  onAsk,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  formatDate: (date: string) => string;
  /** Labels selected in the panel's All filter, which narrow these results too. */
  labelIds?: string[];
  onClearLabelFilter?: () => void;
  onNavigate: () => void;
  /** Starts a new conversation with the search text, from the no-match state. */
  onAsk: (prompt: string) => void;
}) {
  const { productName } = useBranding();
  const [query, setQuery] = useState('');
  // The last results, with the query and label filter they answer: null
  // until the first answer since the dialog opened.
  // `failed`: the request for `query` failed, and `sessions` are the last ones that loaded.
  const [answer, setAnswer] = useState<{ query: string; labels: string; sessions: SearchResult[]; failed?: boolean } | null>(null);
  // Each search starts empty, however the dialog was closed (Escape, a row,
  // Ask): reset while rendering the close, as React suggests over an effect.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) {
      setQuery('');
      setAnswer(null);
    }
  }
  const labelKey = labelIds.join(',');
  const trimmed = query.trim();

  useEffect(() => {
    if (!open) return;
    // Set by the cleanup, so a slow answer to an earlier keystroke, or one
    // landing after the dialog closed, never writes.
    let stale = false;
    const run = async () => {
      try {
        const params = new URLSearchParams();
        if (trimmed) params.set('search', trimmed);
        if (labelKey) params.set('labels', labelKey);
        // The recents show a few rows; only a search needs every match.
        if (!trimmed) params.set('limit', String(RECENT_LIMIT));
        const qs = params.toString();
        const response = await fetch(`/api/sessions${qs ? `?${qs}` : ''}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!stale) setAnswer({ query: trimmed, labels: labelKey, sessions: data.sessions || [] });
      } catch (error) {
        console.error('Failed to search sessions:', error);
        // Not "no matches": the search never answered, so the last results stay up.
        if (!stale) setAnswer((prev) => ({ query: trimmed, labels: labelKey, sessions: prev?.sessions ?? [], failed: true }));
      }
    };
    const timer = setTimeout(() => void run(), trimmed ? SEARCH_DEBOUNCE_MS : 0);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [open, trimmed, labelKey]);

  const loading = answer === null;
  // Until the typed text, under the current label filter, has its own answer,
  // the last results stay up.
  const answered = answer?.query === trimmed && answer.labels === labelKey;
  const searching = !loading && !answered && trimmed.length > 0;
  const failed = answered && Boolean(answer?.failed);
  const results = answer?.sessions ?? [];
  const shown = trimmed ? results : results.slice(0, RECENT_LIMIT);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        // No outline on the light page; dark mode keeps it, or the dialog's edge is lost against the overlay.
        className="top-[18vh] translate-y-0 gap-0 overflow-hidden border-0 p-0 dark:border sm:max-w-[760px] sm:p-0"
      >
        <DialogTitle className="sr-only">Search conversations</DialogTitle>
        <DialogDescription className="sr-only">Searches titles, messages, and labels</DialogDescription>
        <div className="relative border-b">
          <Search aria-hidden className="pointer-events-none absolute left-5 top-1/2 size-5 -translate-y-1/2 text-muted-foreground" />
          {/* No focus ring: it would draw over the divider and darken it while typing. */}
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search conversations..."
            aria-label="Search conversations"
            className="h-16 w-full bg-transparent pl-[52px] pr-12 text-lg outline-none placeholder:text-placeholder focus-visible:ring-0 focus-visible:ring-offset-0"
          />
          {searching && (
            <Loader2 aria-label="Searching" className="absolute right-5 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
          )}
        </div>
        {labelIds.length > 0 && (
          <div className="flex items-center gap-2 border-b px-4 py-2 text-xs text-muted-foreground">
            <ListFilter aria-hidden className="size-3.5 shrink-0" />
            <span className="flex-1">
              Only conversations with {labelIds.length === 1 ? 'the selected label' : `all ${labelIds.length} selected labels`}
            </span>
            {onClearLabelFilter && (
              <button
                type="button"
                onClick={onClearLabelFilter}
                className="rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                Clear filter
              </button>
            )}
          </div>
        )}
        {/* Plain rows with a dot, like the panel's list. */}
        <div className="flex max-h-[min(480px,55dvh)] flex-col gap-0.5 overflow-y-auto bg-muted/40 p-3">
          {/* Above any rows kept from the last answer, which don't answer this query. */}
          {failed && (
            <p role="alert" className={cn('px-2 text-center text-sm text-muted-foreground', shown.length === 0 ? 'py-8' : 'pb-2 pt-0.5')}>
              Couldn&apos;t load conversations. Try again.
            </p>
          )}
          {!trimmed && answered && !failed && shown.length > 0 && (
            <p className="px-1 pb-1 pt-0.5 text-xs text-muted-foreground">Recent</p>
          )}
          {loading ? (
            <div role="status" aria-label="Loading conversations" className="flex flex-col gap-0.5">
              {SKELETON_WIDTHS.map((width, i) => (
                <div key={i} aria-hidden className="flex items-center gap-3 px-3 py-2">
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    <span className="size-1 rounded-full bg-muted-foreground/50" />
                  </span>
                  <div className="flex h-5 min-w-0 flex-1 items-center">
                    <Skeleton className={`h-3 rounded-full ${width}`} />
                  </div>
                  <Skeleton className="h-2.5 w-10 shrink-0 rounded-full" />
                </div>
              ))}
            </div>
          ) : shown.length === 0 ? (
            !answered || failed ? null : trimmed ? (
              <button
                type="button"
                onClick={() => onAsk(trimmed)}
                className="mx-auto my-6 max-w-full rounded-sm px-2 py-2 text-center text-sm break-words text-primary-text underline decoration-primary-text/40 underline-offset-[3px] outline-none transition-colors hover:decoration-primary-text focus-visible:ring-2 focus-visible:ring-ring"
              >
                No matches. Ask {productName} about “{trimmed}” →
              </button>
            ) : (
              <p className="px-2 py-8 text-center text-sm text-muted-foreground">No conversations yet</p>
            )
          ) : (
            shown.map((session) => (
              <Link
                key={session.id}
                href={`/chat/${session.id}`}
                onClick={onNavigate}
                className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm outline-none transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
                  <span className="size-1 rounded-full bg-muted-foreground" />
                </span>
                <span className="min-w-0 flex-1 truncate">{session.title || 'Untitled conversation'}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatDate(session.updated_at)}</span>
              </Link>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
