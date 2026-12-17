'use client';

import { useState } from 'react';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Bot, ChevronDown, ChevronRight, RotateCcw, ShieldCheck, Sparkles, User } from 'lucide-react';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { DashboardVersionSummary } from '@/types';
import { useDashboardVersions } from '@/hooks/useDashboardVersions';
import { versionAuthorLabel } from '@/lib/dashboard/version-author';
import { DashboardVersionChanges } from './DashboardVersionChanges';
import { toastWidgetWarnings } from './widget-warnings';
import { formatDate } from '@/lib/format-date';

interface DashboardVersionHistoryProps {
  dashboardId: string;
  activeVersionId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRestored: () => void;
}

function formatRelativeTime(iso: string): string {
  const t = new Date(iso).getTime();
  const diff = Date.now() - t;
  const secs = Math.round(diff / 1000);
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days}d ago`;
  return formatDate(iso);
}

function authorIcon(kind: DashboardVersionSummary['author_kind']) {
  if (kind === 'agent') return <Bot className="h-3.5 w-3.5" />;
  if (kind === 'baseline') return <Sparkles className="h-3.5 w-3.5" />;
  return <User className="h-3.5 w-3.5" />;
}

export function DashboardVersionHistory({
  dashboardId,
  activeVersionId,
  open,
  onOpenChange,
  onRestored,
}: DashboardVersionHistoryProps) {
  const { versions, loading, error, restore } = useDashboardVersions(dashboardId, open);
  const [confirmTarget, setConfirmTarget] = useState<DashboardVersionSummary | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const handleConfirmRestore = async () => {
    if (!confirmTarget) return;
    setRestoring(true);
    const warnings = await restore(confirmTarget.id);
    setRestoring(false);
    if (Array.isArray(warnings)) {
      const restored = `Restored to version ${confirmTarget.version_number}`;
      if (!toastWidgetWarnings(restored, warnings)) toast.success(restored);
      setConfirmTarget(null);
      onOpenChange(false);
      onRestored();
    } else {
      toast.error(warnings.error);
    }
  };

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="w-full sm:max-w-xl flex flex-col">
          <SheetHeader>
            <SheetTitle>Version history</SheetTitle>
            <SheetDescription>
              Each change the agent makes saves a new version. If you restore one, your current dashboard is saved first.
            </SheetDescription>
          </SheetHeader>

          <div className="flex-1 overflow-y-auto px-4 pb-4">
            {loading && versions.length === 0 && (
              <p className="text-sm text-muted-foreground py-4">Loading…</p>
            )}
            {error && (
              <p className="text-sm text-destructive py-4">{error}</p>
            )}
            {!loading && !error && versions.length === 0 && (
              <p className="text-sm text-muted-foreground py-4">No versions yet.</p>
            )}
            <ul className="space-y-2">
              {versions.map((v) => {
                const isActive = v.id === activeVersionId;
                const expanded = v.id === expandedId;
                return (
                  <li
                    key={v.id}
                    className={cn(
                      'rounded-md border p-3 bg-card transition-colors',
                      isActive && 'border-primary/40 bg-primary/5',
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          <span>Version {v.version_number}</span>
                          {isActive && (
                            <span className="rounded-sm bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary-text">
                              Active
                            </span>
                          )}
                          {v.certified && (
                            <span
                              className="inline-flex items-center gap-0.5 text-[11px] font-medium text-blue-600 dark:text-blue-400"
                              title="This version was certified. Restoring it restores the certification."
                            >
                              <ShieldCheck className="h-3 w-3" />
                              Certified
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                          {authorIcon(v.author_kind)}
                          <span>{versionAuthorLabel(v)}</span>
                          <span>·</span>
                          <span>{formatRelativeTime(v.created_at)}</span>
                        </div>
                        {v.change_summary && (
                          <p className="mt-1.5 text-sm text-muted-foreground line-clamp-2">
                            {v.change_summary}
                          </p>
                        )}
                        <button
                          type="button"
                          className="mt-1.5 inline-flex items-center gap-0.5 text-xs font-medium text-primary-text hover:underline"
                          aria-expanded={expanded}
                          onClick={() => setExpandedId(expanded ? null : v.id)}
                        >
                          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                          {expanded ? 'Hide changes' : 'Show changes'}
                        </button>
                      </div>
                      {!isActive && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 text-xs"
                          onClick={() => setConfirmTarget(v)}
                        >
                          <RotateCcw className="h-3 w-3" />
                          Restore
                        </Button>
                      )}
                    </div>
                    {expanded && (
                      <DashboardVersionChanges
                        dashboardId={dashboardId}
                        versionId={v.id}
                        versionNumber={v.version_number}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        </SheetContent>
      </Sheet>

      <AlertDialog open={!!confirmTarget} onOpenChange={(o) => !o && setConfirmTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Restore to version {confirmTarget?.version_number}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              If you restore this version, your current dashboard will be saved as a new version, so nothing is lost.
              {confirmTarget?.certified && ' This version was certified, so restoring it also restores the certification.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoring}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmRestore} disabled={restoring}>
              {restoring ? 'Restoring…' : 'Restore'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
