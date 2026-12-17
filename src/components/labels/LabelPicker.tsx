'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Pencil, Plus, Tag } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label, LabelSummary } from '@/types';
import { useLabelCatalog } from '@/hooks/useLabelCatalog';
import { LabelChip } from './LabelChip';
import { LabelColorDot, LabelColorPicker } from './LabelColorPicker';
import { LabelEditDialog } from './LabelEditDialog';
import { colorForName, LabelColor } from '@/lib/labels/colors';
import { MAX_LABEL_NAME_LENGTH, MAX_LABELS_PER_TARGET } from '@/lib/labels/limits';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

interface LabelPickerProps {
  /** Decides which attach endpoint is used. */
  target: 'session' | 'dashboard' | 'paper';
  targetId: string;
  labels: Label[];
  onChange: (labels: Label[]) => void;
  /** When false the picker renders read-only chips (no add/remove). */
  canEdit?: boolean;
  /** Compact icon-only trigger, for dense headers. */
  compact?: boolean;
  className?: string;
}

/**
 * Attach and detach labels on a conversation, dashboard or paper.
 *
 * Anyone can create a label from here — typing a name that doesn't exist offers
 * a "Create" row, which creates and attaches in a single request. The pencil is
 * only shown for labels the user owns (or when they're an admin); the API
 * enforces the same rule regardless.
 */
export function LabelPicker({
  target,
  targetId,
  labels,
  onChange,
  canEdit = true,
  compact = false,
  className,
}: LabelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<LabelSummary | null>(null);
  // Explicit color pick for the label about to be created. Reset whenever the
  // candidate name changes so a fresh name gets a fresh suggested default.
  const [createColor, setCreateColor] = useState<LabelColor | null>(null);
  useEffect(() => {
    setCreateColor(null);
  }, [query]);

  // Only pull the catalog once the popover has actually been opened.
  const { labels: catalog, refresh } = useLabelCatalog({ enabled: open });

  const basePath = target === 'session' ? '/api/sessions' : target === 'paper' ? '/api/papers' : '/api/dashboards';
  const endpoint = `${basePath}/${targetId}/labels`;

  const attachedIds = useMemo(() => new Set(labels.map((l) => l.id)), [labels]);
  const atLimit = labels.length >= MAX_LABELS_PER_TARGET;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return catalog;
    return catalog.filter(
      (l) =>
        l.name.toLowerCase().includes(q) ||
        (l.description ?? '').toLowerCase().includes(q),
    );
  }, [catalog, query]);

  const exactMatch = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return catalog.some((l) => l.name.toLowerCase() === q);
  }, [catalog, query]);

  // What the label will be created with — the user's explicit pick, or the
  // deterministic default derived from the name.
  const pendingColor = createColor ?? colorForName(query.trim());

  const attach = useCallback(
    async (body: { labelId: string } | { name: string; color?: LabelColor }) => {
      setBusy(true);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? 'Could not add label');
        onChange(data.labels as Label[]);
        setQuery('');
        refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not add label');
      } finally {
        setBusy(false);
      }
    },
    [endpoint, onChange, refresh],
  );

  const detach = useCallback(
    async (labelId: string) => {
      setBusy(true);
      try {
        const res = await fetch(`${endpoint}?labelId=${labelId}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? 'Could not remove label');
        onChange(data.labels as Label[]);
        refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not remove label');
      } finally {
        setBusy(false);
      }
    },
    [endpoint, onChange, refresh],
  );

  const toggle = useCallback(
    (labelId: string) => {
      if (attachedIds.has(labelId)) detach(labelId);
      else attach({ labelId });
    },
    [attachedIds, attach, detach],
  );

  if (!canEdit) {
    if (!labels.length) return null;
    return (
      <div className={cn('flex flex-wrap items-center gap-1', className)}>
        {labels.map((label) => (
          <LabelChip key={label.id} label={label} />
        ))}
      </div>
    );
  }

  return (
    <>
      <div className={cn('flex flex-wrap items-center gap-1', className)}>
        {labels.map((label) => (
          <LabelChip key={label.id} label={label} onRemove={detach} />
        ))}

        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            {compact ? (
              <Button variant="ghost" size="icon" className="h-8 w-8" title="Labels">
                <Tag className="h-4 w-4" />
              </Button>
            ) : (
              <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-xs">
                <Tag className="h-3 w-3" />
                {labels.length ? 'Edit labels' : 'Add label'}
              </Button>
            )}
          </PopoverTrigger>

          <PopoverContent align="start" className="w-72 p-0">
            <div className="border-b p-2">
              <Input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Find or create a label..."
                maxLength={MAX_LABEL_NAME_LENGTH}
                className="h-8 text-sm"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && query.trim() && !exactMatch && !busy && !atLimit) {
                    e.preventDefault();
                    attach({ name: query.trim(), color: pendingColor });
                  }
                }}
              />
              {atLimit && (
                <p className="px-1 pt-1.5 text-[11px] text-red-600 dark:text-red-400">
                  You&apos;ve reached the label limit. Remove one to add another.
                </p>
              )}
            </div>

            <div className="max-h-64 overflow-y-auto py-1">
              {filtered.length === 0 && exactMatch && (
                <p className="px-3 py-4 text-center text-xs text-muted-foreground">
                  No labels yet. Type a name to create one.
                </p>
              )}

              {filtered.map((label) => {
                const attached = attachedIds.has(label.id);
                const disabled = busy || (!attached && atLimit);
                return (
                  <div
                    key={label.id}
                    className="group flex items-start gap-2 px-2 py-1.5 hover:bg-accent"
                  >
                    <button
                      type="button"
                      disabled={disabled}
                      title={!attached && atLimit ? `Limit of ${MAX_LABELS_PER_TARGET} labels reached` : undefined}
                      onClick={() => toggle(label.id)}
                      className={cn(
                        'flex min-w-0 flex-1 items-start gap-2 text-left',
                        disabled && 'opacity-50',
                      )}
                    >
                      <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                        {attached ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <LabelColorDot color={label.color} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">{label.name}</span>
                        {label.description && (
                          <span className="block truncate text-xs text-muted-foreground">
                            {label.description}
                          </span>
                        )}
                      </span>
                    </button>
                    {label.can_manage && (
                      <button
                        type="button"
                        title="Edit label"
                        onClick={() => setEditing(label)}
                        aria-label={`Edit label ${label.name}`}
                        // Hover reveals don't exist on touch; below md this is
                        // always visible and gets a real hit box.
                        className="mt-0.5 shrink-0 flex size-9 items-center justify-center text-muted-foreground opacity-100 transition-opacity hover:text-foreground md:size-auto md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}

              {query.trim() && !exactMatch && !atLimit && (
                <div className="px-2 py-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => attach({ name: query.trim(), color: pendingColor })}
                    className="flex w-full items-center gap-2 rounded py-1 text-left text-sm hover:bg-accent"
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">
                      Create <span className="font-medium">{query.trim()}</span>
                    </span>
                    <LabelColorDot color={pendingColor} className="ml-auto" />
                  </button>
                  {/* Lets the creator override the name-derived default before saving. */}
                  <LabelColorPicker
                    value={pendingColor}
                    onChange={setCreateColor}
                    className="mt-1.5"
                  />
                </div>
              )}
            </div>

            <p className="border-t px-3 py-2 text-[11px] text-muted-foreground">
              Labels are shared with everyone. Only the owner or an admin can rename one.
            </p>
          </PopoverContent>
        </Popover>
      </div>

      <LabelEditDialog
        label={editing}
        open={!!editing}
        onOpenChange={(next) => !next && setEditing(null)}
        onSaved={async (saved) => {
          await refresh();
          // A rename or delete changes what's attached here too — re-pull.
          try {
            const res = await fetch(endpoint);
            if (res.ok) {
              const data = await res.json();
              onChange(data.labels as Label[]);
            }
          } catch {
            // Non-fatal: the catalog refresh above already reflects the change.
          }
          if (saved === null) setEditing(null);
        }}
      />
    </>
  );
}
