'use client';

import { useRef, useState } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/**
 * A tooltip a tap toggles, for hints that are the only explanation of what they sit on (a dashboard widget's header
 * flags, the chat composer's autocomplete info). Radix Tooltip opens on hover or focus and closes on press, so a tap
 * never showed it: a tap toggles it, as in PresenceIndicator. Hover and keyboard focus still open it.
 */
export function TapTooltip({ hint, children }: { hint: React.ReactNode; children: React.ReactElement }) {
  const [open, setOpen] = useState(false);
  // Whether it was open when the press began: the focus a tap can give the trigger opens it, and on a second press an
  // outside-pointer dismiss closes it, both before the click, so toggling the state at click time would undo the tap.
  const openAtPress = useRef<boolean | null>(null);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        asChild
        onPointerDown={(e) => {
          openAtPress.current = open;
          // Keeps Radix from closing on press.
          e.preventDefault();
        }}
        onClick={(e) => {
          e.preventDefault();
          const wasOpen = openAtPress.current ?? open;
          openAtPress.current = null;
          setOpen(!wasOpen);
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent sideOffset={4} className="max-w-64">
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}
