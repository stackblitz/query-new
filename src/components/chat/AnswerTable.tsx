'use client';

import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/**
 * A markdown table in an answer: full width, square, no vertical rules or
 * stripes, the same room above and below wherever it sits. Hovering tints the
 * row and the column, and the cell under the pointer a step darker; the text
 * never changes. The column tint is a `<col>` background, which paints under
 * the (translucent) row and cell tints, so the three stack.
 *
 * A table wider than the reading column grows past it, centred, up to the
 * chat pane's width (`--chat-pane-width`, set by MessageList), and only
 * scrolls beyond that: widening the window shows the whole table, which is
 * how people screenshot answers for reports. Without the variable
 * (other panes) it stays within the column as before.
 */
export function AnswerTable({
  children,
  className,
  wrapperClassName,
  ...props
}: ComponentProps<'table'> & { wrapperClassName?: string }) {
  const ref = useRef<HTMLTableElement>(null);
  const [columns, setColumns] = useState(0);
  const [hoverCol, setHoverCol] = useState<number | null>(null);

  useLayoutEffect(() => {
    setColumns(ref.current?.rows[0]?.cells.length ?? 0);
  }, [children]);

  return (
    // A flex item wider than a centring flex container overflows it equally
    // on both sides; `w-max` sizes the scroller to the table, at least the
    // column, at most the pane less the column's 24px gutters.
    <div className={cn('mt-6 mb-7 flex justify-center', wrapperClassName)}>
      <div className="w-max min-w-full max-w-[max(100%,calc(var(--chat-pane-width)_-_3rem))] shrink-0 overflow-x-auto overscroll-x-contain">
        <table
          ref={ref}
          className={cn('w-full border-collapse text-sm', className)}
          onMouseOver={(e) => {
            const cell = (e.target as HTMLElement).closest('td');
            setHoverCol(cell ? cell.cellIndex : null);
          }}
          onMouseLeave={() => setHoverCol(null)}
          {...props}
        >
          {columns > 0 && (
            <colgroup>
              {Array.from({ length: columns }, (_, i) => (
                <col key={i} className={cn(hoverCol === i && 'bg-foreground/[0.04]')} />
              ))}
            </colgroup>
          )}
          {children}
        </table>
      </div>
    </div>
  );
}

export function AnswerTableRow({ className, ...props }: ComponentProps<'tr'>) {
  return <tr className={cn('[tbody_&]:hover:bg-foreground/[0.04]', className)} {...props} />;
}

export function AnswerTableHeader({ className, ...props }: ComponentProps<'th'>) {
  return (
    <th
      className={cn(
        'border-b border-border bg-muted px-2 py-1.5 text-left align-bottom text-xs font-medium whitespace-nowrap sm:px-3 sm:py-2 sm:text-sm',
        className,
      )}
      {...props}
    />
  );
}

export function AnswerTableCell({ className, ...props }: ComponentProps<'td'>) {
  return (
    <td
      className={cn(
        'border-b border-border px-2 py-1.5 align-top text-xs hover:bg-foreground/[0.06] sm:px-3 sm:py-2 sm:text-sm',
        className,
      )}
      {...props}
    />
  );
}
