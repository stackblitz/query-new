'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';
import { mentionsAsText } from '@/lib/comments/mentions';
import { userNotes } from '@/lib/tool-activity';
import type { PendingNote, ToolActivity } from '@/types';
import { NoteIcon } from './ToolActivityTree';

/**
 * Messages sent into a running reply (src/lib/agent/run-steering.ts), shown
 * inside that reply rather than as conversation turns: they shape the answer
 * the agent is already writing. Sits under the reply's activity line, always
 * visible — the step list where each note is also marked starts collapsed.
 *
 * A note waits (dashed) until the agent reaches its next step boundary, then
 * says how far along the run was when it was read.
 */
export function ReplyNotes({
  activities,
  pending,
  viewerEmail,
}: {
  activities?: ToolActivity[];
  pending?: PendingNote[];
  viewerEmail?: string | null;
}) {
  const read = userNotes(activities ?? []);
  if (read.length === 0 && !pending?.length) return null;

  const who = (email?: string) =>
    email && email === viewerEmail ? 'You' : email ? email.split('@')[0] : 'Someone';

  return (
    // Polite live region: "Waiting…" turning into "Read after step N" is the
    // only sign the agent picked the message up.
    <div className="w-full mb-2 px-1 space-y-1.5" aria-live="polite">
      {read.map(({ note, afterStep }) => (
        <NoteRow
          key={note.id}
          sender={who(note.senderEmail)}
          content={note.label}
          status={afterStep === 0 ? 'Read before the first step' : `Read after step ${afterStep}`}
        />
      ))}
      {pending?.map((note) => (
        <NoteRow
          key={note.id}
          sender={who(note.senderEmail)}
          content={mentionsAsText(note.content)}
          status="Waiting for the next step…"
          waiting
        />
      ))}
    </div>
  );
}

function NoteRow({
  sender,
  content,
  status,
  waiting = false,
}: {
  sender: string;
  content: string;
  status: string;
  waiting?: boolean;
}) {
  // A steer can be up to 50k chars and, once read, this is the only place it
  // shows — so a clamped note has to open up.
  const [expanded, setExpanded] = useState(false);
  const long = content.length > 280 || content.split('\n').length > 4;
  return (
    <div
      className={cn(
        'flex gap-2 rounded-field border px-2.5 py-1.5 text-xs min-w-0',
        waiting
          ? 'border-dashed border-input'
          : 'border-input bg-muted',
      )}
    >
      <NoteIcon className="h-3.5 w-3.5 mt-0.5 shrink-0 text-placeholder" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium text-foreground">
            {sender}
          </span>
          <span className="flex items-center gap-1 text-[11px] text-placeholder">
            {waiting && (
              <span className="h-1.5 w-1.5 rounded-full bg-placeholder animate-pulse" aria-hidden />
            )}
            {status}
          </span>
        </div>
        <p
          className={cn(
            'whitespace-pre-wrap break-words text-foreground',
            !expanded && 'line-clamp-4',
          )}
        >
          {content}
        </p>
        {long && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            // Padding is the touch target; steps down at `md` like button.tsx.
            className="mt-0.5 -ml-1 px-1 py-1.5 md:py-0 text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            {expanded ? 'Show less' : 'Show more'}
          </button>
        )}
      </div>
    </div>
  );
}
