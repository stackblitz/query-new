'use client';

import type { Ref } from 'react';
import Link from 'next/link';
import { CircleAlert, CircleDot, MessageCircleQuestion, MoreHorizontal, Pin, PinOff, SquarePen, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { LabelChipList } from '@/components/labels/LabelChip';
import { Label } from '@/types';
import { cn } from '@/lib/utils';
import type { SessionStatus } from '@/lib/sessions/status';

export interface HistorySession {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  is_owner?: boolean;
  labels?: Label[];
  /** Started through the remote MCP server rather than the web app. */
  via_mcp?: boolean;
  /** See src/lib/sessions/status.ts. */
  status?: SessionStatus | null;
  status_seen?: boolean;
  error_summary?: string | null;
  /** Pinned by this user, to the panel's Pinned section. */
  pinned?: boolean;
}

const STATUS_BAR: Record<SessionStatus, string> = {
  // The glow breathes around the bar, so the bar keeps its contrast.
  running: 'bg-status-running motion-safe:animate-status-pulse',
  waiting: 'bg-status-waiting',
  failed: 'bg-status-error',
  unread: 'bg-status-unread',
};

function statusLabel(session: HistorySession, status: SessionStatus): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'waiting':
      // Someone else's question may not be this user's to answer.
      return session.is_owner === false ? 'Waiting for an answer' : 'Waiting for your answer';
    case 'failed':
      return `Failed: ${session.error_summary || 'the run failed'}`;
    case 'unread':
      return 'New result';
  }
}

/**
 * The row's status as shown: the open session is being looked at, so it never
 * shows a new result, and a failure in it is already seen. Its run state
 * (running, waiting) still shows.
 */
function shownStatus(session: HistorySession, isCurrent: boolean): { status: SessionStatus | null; muted: boolean } {
  const status = session.status ?? null;
  if (isCurrent && status === 'unread') return { status: null, muted: false };
  return { status, muted: status === 'failed' && (session.status_seen === true || isCurrent) };
}

/** The row's resting and hover fill, shared by the link and the cover under its menu so they always match. */
const ROW_FILL = {
  current: 'bg-sidebar-accent',
  idle: 'bg-sidebar group-hover:bg-sidebar-accent',
} as const;

export interface SessionRowProps {
  session: HistorySession;
  isCurrent: boolean;
  /** Plain left click on the link (not a new-tab click). */
  onNavigate: () => void;
  onRenameStart: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
  /** Present while this row is being renamed. */
  rename?: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    onCancel: () => void;
  };
  /** The rename field, focused once it mounts. */
  renameInputRef?: Ref<HTMLInputElement>;
  /** The menu closed after starting a rename or pin; the caller moves focus. */
  onMenuCloseAutoFocus?: (e: Event) => void;
}

/**
 * One conversation in the history panel: its title, status bar and badges,
 * and a ⋯ menu (Edit name, Pin/Unpin, Delete). Shared sessions get Pin only.
 */
export function SessionRow({
  session,
  isCurrent,
  onNavigate,
  onRenameStart,
  onTogglePin,
  onDelete,
  rename,
  renameInputRef,
  onMenuCloseAutoFocus,
}: SessionRowProps) {
  const isShared = session.is_owner === false;
  const { status, muted } = shownStatus(session, isCurrent);
  const label = status ? statusLabel(session, status) : null;
  const fill = isCurrent ? ROW_FILL.current : ROW_FILL.idle;

  return (
    <div data-session-id={session.id} className="group relative mx-2">
      <Link
        href={`/chat/${session.id}`}
        aria-current={isCurrent ? 'page' : undefined}
        title={label ?? undefined}
        className={cn('relative block cursor-pointer rounded-lg transition-colors outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring', fill)}
        onClick={(e) => {
          if (!e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
            onNavigate();
          }
        }}
      >
        {/* A bar only for a status, shown over the selection too; the open
            session is marked by its fill alone. On the panel's edge, clear of
            the text, so a status coming or going never shifts it. */}
        {status && (
          <span
            aria-hidden
            data-testid="session-status-bar"
            data-status={status}
            className={cn(
              'absolute -left-2 top-1 bottom-1 w-[3px] rounded-r-full transition-opacity',
              STATUS_BAR[status],
              muted && 'opacity-40',
            )}
          />
        )}
        {/* A small dot on the menu's icon column, level with the first line;
            the title on its label column. */}
        <span aria-hidden className="absolute left-[18px] top-[18px] size-1 rounded-full bg-muted-foreground/50 md:top-3" />
        <div className="py-2.5 pl-[38px] pr-3 md:py-1">
          {rename ? (
            <Input
              ref={renameInputRef}
              value={rename.value}
              aria-label="Conversation name"
              // PATCH /api/sessions refuses longer titles.
              maxLength={200}
              onChange={(e) => rename.onChange(e.target.value)}
              onBlur={rename.onSubmit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  rename.onSubmit();
                } else if (e.key === 'Escape') {
                  // Don't let it reach the window listener, which would also close the
                  // whole panel on mobile while the user only meant to abandon the rename.
                  e.stopPropagation();
                  rename.onCancel();
                }
              }}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
              className="-ml-2 h-9 px-2 md:h-7"
            />
          ) : (
            <>
              <div className="flex items-center gap-1.5 flex-wrap">
                {/* `line-clamp` alone won't break a pasted URL used as a title. */}
                <p className={cn(
                  'text-sm font-medium leading-snug line-clamp-2 break-words min-w-0',
                  isCurrent ? 'text-foreground' : 'text-muted-foreground',
                )}>
                  {session.title || 'Untitled conversation'}
                </p>
                {/* A shape beside the colour for the states that want the
                    user; running has its pulse. Unread gets one too: with
                    reduced motion the pulse is gone, and green and blue
                    differ only by hue. */}
                {status === 'waiting' && (
                  <MessageCircleQuestion aria-hidden data-testid="session-status-icon" className="size-3 shrink-0 text-status-waiting" />
                )}
                {status === 'failed' && (
                  <CircleAlert
                    aria-hidden
                    data-testid="session-status-icon"
                    className={cn('size-3 shrink-0', muted ? 'opacity-60' : 'text-status-error')}
                  />
                )}
                {status === 'unread' && (
                  <CircleDot aria-hidden data-testid="session-status-icon" className="size-3 shrink-0 text-status-unread" />
                )}
                {label && <span className="sr-only">{label}</span>}
                {isShared && (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-200 dark:border-blue-700 flex-shrink-0">
                    Shared
                  </span>
                )}
                {session.via_mcp && (
                  <span
                    title="Started via MCP"
                    className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-50 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400 border border-violet-200 dark:border-violet-700 flex-shrink-0"
                  >
                    MCP
                  </span>
                )}
              </div>
              {session.labels && session.labels.length > 0 && (
                <LabelChipList
                  labels={session.labels}
                  max={3}
                  className="mt-1.5"
                />
              )}
            </>
          )}
        </div>
      </Link>
      {/* The row's menu, over the end of the title's first line: a cover in
          the row's own fill, faded in from the left, keeps the text from
          showing through.
          Outside the link, so nothing in the menu is a click on it.
          Reveal-on-hover is worse than useless on touch (an invisible control
          keeps its hit box), so below md it always shows. */}
      {!rename && (
        <div
          className={cn(
            'absolute inset-y-0 right-0 flex rounded-r-lg transition-opacity',
            'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 md:has-[[data-state=open]]:opacity-100',
          )}
        >
          <span
            aria-hidden
            className={cn(
              'w-8 bg-linear-to-r from-transparent',
              isCurrent ? 'to-sidebar-accent' : 'to-sidebar group-hover:to-sidebar-accent',
            )}
          />
          <span className={cn('flex items-start rounded-r-lg pt-0.5 pr-1.5', fill)}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Conversation options"
                  title="More"
                  data-row-menu-trigger
                  className="rounded-md text-muted-foreground hover:bg-sidebar-border hover:text-foreground data-[state=open]:bg-sidebar-border data-[state=open]:text-foreground dark:hover:bg-sidebar-border md:size-6"
                >
                  <MoreHorizontal aria-hidden className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              {/* To the right of the panel, so it never covers the list. */}
              <DropdownMenuContent side="right" align="start" sideOffset={8} className="w-44" onCloseAutoFocus={onMenuCloseAutoFocus}>
                {!isShared && (
                  <DropdownMenuItem onSelect={onRenameStart}>
                    <SquarePen />
                    Edit name
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={onTogglePin}>
                  {session.pinned ? <PinOff /> : <Pin />}
                  {session.pinned ? 'Unpin' : 'Pin'}
                </DropdownMenuItem>
                {!isShared && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                      <Trash2 />
                      Delete
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
      )}
    </div>
  );
}

// Varied, fixed widths, so the placeholder reads as a list of titles and
// renders the same on the server and the client.
const SKELETON_WIDTHS = ['w-3/4', 'w-1/2', 'w-5/6', 'w-2/3', 'w-3/5', 'w-4/5'];

/**
 * Placeholder rows on the real rows' box (padding, one 20px title line), so the
 * list doesn't shift when it lands. `groups` adds a date header above every
 * few rows, like the All section.
 */
export function SessionListSkeleton({ rows, groups = false, label }: { rows: number; groups?: boolean; label: string }) {
  return (
    <div role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden>
          {groups && i % 3 === 0 && (
            <div className="flex h-[26px] items-end pb-1 pl-5 pr-3">
              <Skeleton className="h-2.5 w-14 rounded-full" />
            </div>
          )}
          <div className="mx-2 py-2.5 pl-[38px] pr-3 md:py-1">
            <div className="flex h-5 items-center">
              <Skeleton className={cn('h-3 rounded-full', SKELETON_WIDTHS[i % SKELETON_WIDTHS.length])} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
