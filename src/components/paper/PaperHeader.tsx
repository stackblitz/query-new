'use client';

import Link from 'next/link';
import { Check, ChevronRight, Cloud, CloudOff, Copy, Download, FileText, History, Loader2, MessageSquare, MoreHorizontal, MoveHorizontal, Share2, Sparkles, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { PaperSyncStatus } from '@/lib/paper/provider';
import type { PaperAwarenessUser, PaperDetail } from '@/lib/paper/types';
import { cn } from '@/lib/utils';
import { PaperPresence } from './PaperPresence';
import { SharingBadge } from './PaperCard';
import { LabelPicker } from '@/components/labels/LabelPicker';
import type { Label } from '@/types';

interface Props {
  paper: PaperDetail;
  status: PaperSyncStatus;
  /** Document or title changes not saved yet. */
  pending: boolean;
  /** The title's last save was refused or lost; the draft is kept. */
  titleFailed: boolean;
  onRetryTitle: () => void;
  people: PaperAwarenessUser[];
  suggestionCount: number;
  openThreads: number;
  panel: 'chat' | 'comments' | null;
  agentBusy: boolean;
  onPanel: (panel: 'chat' | 'comments' | null) => void;
  onReview: () => void;
  onAcceptAll: () => void;
  onRejectAll: () => void;
  onShare: () => void;
  onHistory: () => void;
  onExport: (format: 'md' | 'pdf') => void;
  onDuplicate: () => void;
  onDelete: () => void;
  /** Notion's "Full width": the page uses the window instead of a reading column. */
  fullWidth: boolean;
  onToggleWidth: () => void;
  onLabelsChange: (labels: Label[]) => void;
}

function SyncStatus({ status, pending, canEdit, titleFailed, onRetryTitle }: { status: PaperSyncStatus; pending: boolean; canEdit: boolean; titleFailed: boolean; onRetryTitle: () => void }) {
  // After the document's refusals (they need a reload), before the rest: the title alone can be retried.
  if (titleFailed && status !== 'readonly' && status !== 'failed') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-destructive" title="The new title wasn't saved. It stays here; retry, or edit it again.">
        <CloudOff className="h-3.5 w-3.5" /> Title not saved
        <button type="button" onClick={onRetryTitle} className="underline underline-offset-2 hover:no-underline">Retry</button>
      </span>
    );
  }
  if (status === 'offline') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400" title="Your edits are kept and sent when the connection is back">
        <CloudOff className="h-3.5 w-3.5" /> Offline{pending ? ', changes kept' : ''}
      </span>
    );
  }
  if (status === 'readonly') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-destructive" title="Your edit access was removed before your latest changes were saved. Copy what you just wrote, then reload.">
        <CloudOff className="h-3.5 w-3.5" /> You can no longer edit: copy your changes and reload
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-destructive" title="The server refused your latest changes (too large, not a valid edit, or you were signed out). Copy what you just wrote, then reload.">
        <CloudOff className="h-3.5 w-3.5" /> Not saved: copy your changes and reload
      </span>
    );
  }
  if (status === 'connecting') {
    return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Connecting</span>;
  }
  if (!canEdit) return <span className="text-xs text-muted-foreground">View only</span>;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" aria-live="polite">
      {pending ? <Cloud className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />} {pending ? 'Saving' : 'Saved'}
    </span>
  );
}

export function PaperHeader(props: Props) {
  const { paper, status, pending, people, suggestionCount, openThreads, panel, agentBusy } = props;
  return (
    <div className="flex flex-col border-b bg-background">
      <div className="flex min-h-12 flex-wrap items-center gap-2 px-3 py-1.5 sm:px-4">
        <nav className="flex min-w-0 flex-1 items-center gap-1 text-sm" aria-label="Breadcrumb">
          <Link href="/papers" className="flex items-center gap-1 text-muted-foreground hover:text-foreground">
            <FileText className="h-4 w-4" /> <span className="hidden sm:inline">Papers</span>
          </Link>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium">{paper.icon ? `${paper.icon} ` : ''}{paper.title}</span>
          <span className="ml-2 hidden md:inline"><SharingBadge viewAccess={paper.view_access} editAccess={paper.edit_access} /></span>
          {(paper.can_edit || paper.labels.length > 0) && (
            <LabelPicker target="paper" targetId={paper.id} labels={paper.labels} onChange={props.onLabelsChange} canEdit={paper.can_edit} className="ml-2 hidden md:flex" />
          )}
        </nav>
        <SyncStatus status={status} pending={pending} canEdit={paper.can_edit} titleFailed={props.titleFailed} onRetryTitle={props.onRetryTitle} />
        {agentBusy && (
          <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/10 px-2 py-0.5 text-xs text-violet-700 dark:text-violet-300">
            <Sparkles className="h-3 w-3 animate-pulse" /> Query is writing
          </span>
        )}
        <PaperPresence people={people} />
        <div className="flex items-center gap-1">
          {paper.can_run && (
            <Button size="sm" variant="ghost" onClick={props.onReview} disabled={agentBusy} title="Query reads the paper, checks the numbers and leaves comments">
              <Sparkles className="h-4 w-4 text-violet-600 dark:text-violet-300" /> <span className="hidden sm:inline">Review</span>
            </Button>
          )}
          {paper.can_comment && (
            <Button size="sm" variant={panel === 'comments' ? 'secondary' : 'ghost'} onClick={() => props.onPanel(panel === 'comments' ? null : 'comments')} aria-pressed={panel === 'comments'} title="Comments">
              <MessageSquare className="h-4 w-4" />
              {openThreads > 0 && <span className="text-xs tabular-nums">{openThreads}</span>}
            </Button>
          )}
          {paper.can_run && (
            <Button size="sm" variant={panel === 'chat' ? 'secondary' : 'ghost'} onClick={() => props.onPanel(panel === 'chat' ? null : 'chat')} aria-pressed={panel === 'chat'} title="Ask Query">
              <Sparkles className="h-4 w-4" /> <span className="hidden lg:inline">Ask Query</span>
            </Button>
          )}
          {!paper.can_comment && !paper.can_edit ? null : (
            <Button size="sm" variant="outline" onClick={props.onShare}>
              <Share2 className="h-4 w-4" /> <span className="hidden sm:inline">Share</span>
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="More"><MoreHorizontal className="h-4 w-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {paper.can_edit && <DropdownMenuItem onSelect={props.onHistory}><History className="h-4 w-4" /> Version history</DropdownMenuItem>}
              {paper.can_edit && (
                <DropdownMenuItem onSelect={props.onToggleWidth}>
                  <MoveHorizontal className="h-4 w-4" /> Full width
                  {props.fullWidth && <Check className="ml-auto h-4 w-4" />}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => props.onExport('md')}><Download className="h-4 w-4" /> Export Markdown</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => props.onExport('pdf')}><Download className="h-4 w-4" /> Export PDF</DropdownMenuItem>
              {paper.can_comment && <DropdownMenuItem onSelect={props.onDuplicate}><Copy className="h-4 w-4" /> Duplicate</DropdownMenuItem>}
              {paper.is_owner && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={props.onDelete} className="text-destructive focus:text-destructive"><Trash2 className="h-4 w-4" /> Delete</DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {suggestionCount > 0 && (
        <div className={cn('flex items-center gap-2 border-t bg-violet-50 px-4 py-1.5 text-sm text-violet-900 dark:bg-violet-500/10 dark:text-violet-200')}>
          <Sparkles className="h-4 w-4" />
          <span className="flex-1">
            {suggestionCount} suggestion{suggestionCount === 1 ? '' : 's'}. Select one to accept or reject it.
          </span>
          {paper.can_edit && (
            <>
              <Button size="sm" variant="ghost" className="h-7" onClick={props.onRejectAll}><X className="h-3.5 w-3.5" /> Reject all</Button>
              <Button size="sm" className="h-7" onClick={props.onAcceptAll}><Check className="h-3.5 w-3.5" /> Accept all</Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
