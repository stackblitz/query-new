'use client';

import { useState } from 'react';
import { Avatar, AvatarFallback, AvatarGroup } from '@/components/ui/avatar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { PresenceViewer } from '@/hooks/useSessionPresence';

/** Avatars shown before the rest collapse into "+N"; one below sm, where the header is full. */
const MAX_AVATARS = 3;

/** "jane.doe@x.com" -> "JD", "jane@x.com" -> "JA". */
export function initialsOf(email: string): string {
  const local = email.split('@')[0] ?? '';
  const parts = local.split(/[._-]+/).filter(Boolean);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : local.slice(0, 2);
  return letters.toUpperCase() || '?';
}

interface PresenceIndicatorProps {
  /** Everyone else viewing the session; the current user is never in it. */
  viewers: PresenceViewer[];
  className?: string;
}

/**
 * Who else is viewing this session right now, for the session header:
 * initials, and the full list in a tooltip that a tap also opens (touch has no
 * hover). Nothing when nobody else is there.
 */
export function PresenceIndicator({ viewers, className }: PresenceIndicatorProps) {
  const [open, setOpen] = useState(false);
  if (viewers.length === 0) return null;

  const label = `Also viewing: ${viewers.map((v) => v.email).join(', ')}`;
  const shown = viewers.slice(0, MAX_AVATARS);
  const moreDesktop = viewers.length - shown.length;
  const moreMobile = viewers.length - 1;

  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          data-testid="presence-indicator"
          // Radix closes a tooltip on press; a tap toggles it instead.
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.preventDefault();
            setOpen((o) => !o);
          }}
          className={cn(
            'flex items-center rounded-full px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            className,
          )}
        >
          <AvatarGroup className="-space-x-1.5">
            {shown.map((viewer, i) => (
              <Avatar key={viewer.id} size="sm" className={cn(i > 0 && 'hidden sm:flex')}>
                <AvatarFallback className="text-[10px] font-medium">
                  {initialsOf(viewer.email)}
                </AvatarFallback>
              </Avatar>
            ))}
            {moreMobile > 0 && (
              <MoreCount count={moreMobile} className="sm:hidden" />
            )}
            {moreDesktop > 0 && (
              <MoreCount count={moreDesktop} className="hidden sm:flex" />
            )}
          </AvatarGroup>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}>
        <p className="font-medium">Also viewing</p>
        <ul>
          {viewers.map((viewer) => (
            <li key={viewer.id}>{viewer.email}</li>
          ))}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

function MoreCount({ count, className }: { count: number; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'ring-background relative flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] font-medium text-muted-foreground ring-2',
        className,
      )}
    >
      +{count}
    </span>
  );
}
