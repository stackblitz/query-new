'use client';

import { useId, useState } from 'react';
import { Check, ChevronDown, Database, X } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useOrgConnections } from '@/hooks/useOrgConnections';
import { shownPicks, sourcesPickable } from '@/lib/chat/sources';
import { cn } from '@/lib/utils';

export interface SourcesValue {
  /** The picked connection ids; none = Auto, every connection. */
  value: string[];
  onChange: (ids: string[]) => void;
}

/**
 * The composer's Sources: which databases the conversation's runs
 * may use. "Auto, all databases" by default; picked ones show as chips. Renders
 * nothing unless the org has two or more enabled connections. Picks that are no
 * longer enabled connections are neither shown nor sent (lib/chat/sources).
 */
export function SourcesPicker({
  value,
  onChange,
  disabled,
  lockedReason,
}: SourcesValue & {
  disabled?: boolean;
  /** Shown picks can't change now, and why (tooltip and aria description); e.g. while a run is going. */
  lockedReason?: string;
}) {
  const connections = useOrgConnections();
  const reasonId = useId();
  const [open, setOpen] = useState(false);
  if (!sourcesPickable(connections)) return null;

  const off = disabled || !!lockedReason;
  // A run can start with the menu open: close it, and keep it closed once unlocked.
  if (off && open) setOpen(false);

  const picked = shownPicks(value, connections);
  const toggle = (id: string, on: boolean) => {
    if (off) return;
    onChange(on ? [...picked, id] : picked.filter((p) => p !== id));
  };

  return (
    // The title is on the row too: not every browser shows a disabled button's.
    <div className="flex min-w-0 items-center gap-1" title={lockedReason}>
      {lockedReason && <span id={reasonId} hidden>{lockedReason}</span>}
      <DropdownMenu open={off ? false : open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={off}
            title={lockedReason ?? 'Sources: the databases this conversation may use'}
            aria-label={picked.length === 0 ? 'Sources: Auto, all databases' : `Sources: ${picked.length} picked`}
            aria-describedby={lockedReason ? reasonId : undefined}
            className={cn(
              'flex shrink-0 items-center gap-1 rounded-field px-1.5 py-0.5 text-[11px] transition-colors disabled:opacity-50',
              picked.length === 0
                ? 'text-placeholder hover:text-muted-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Database className="h-3 w-3" />
            {picked.length === 0 && <span>Auto</span>}
            <ChevronDown className="h-3 w-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="w-72">
          <DropdownMenuItem onSelect={() => !off && onChange([])} className="flex items-start gap-2">
            <Check className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', picked.length === 0 ? 'opacity-100' : 'opacity-0')} />
            <span className="flex flex-col gap-0.5">
              <span className="text-sm">Auto, all databases</span>
              <span className="text-xs text-muted-foreground">The agent picks from every database.</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {connections.map((c) => (
            <DropdownMenuCheckboxItem
              key={c.id}
              checked={picked.includes(c.id)}
              onCheckedChange={(on) => toggle(c.id, on === true)}
              // Picking several in a row shouldn't reopen the menu each time.
              onSelect={(e) => e.preventDefault()}
              className="items-start"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm">
                  {c.label} <span className="text-xs text-muted-foreground">({c.engine})</span>
                </span>
                {c.description && <span className="text-xs text-muted-foreground">{c.description}</span>}
              </span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {picked.length > 0 && (
        <ul aria-label="Picked sources" className="flex min-w-0 items-center gap-1 overflow-hidden">
          {picked.map((id) => {
            const label = connections.find((c) => c.id === id)?.label ?? id;
            return (
              <li
                key={id}
                className="flex min-w-0 items-center gap-0.5 rounded-full bg-muted py-0.5 pl-2 pr-0.5 text-[11px] text-foreground"
              >
                <span className="truncate max-w-[9rem]" title={label}>{label}</span>
                <button
                  type="button"
                  onClick={() => toggle(id, false)}
                  disabled={off}
                  aria-label={`Remove ${label}`}
                  // Thumb-sized below `md`, like the attachment chips' remove buttons.
                  className="flex size-6 md:size-4 shrink-0 items-center justify-center rounded-full text-placeholder hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
