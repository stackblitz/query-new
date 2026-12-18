'use client';

import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type ComponentProps, type KeyboardEvent } from 'react';
import { Textarea } from '@/components/ui/textarea';
import type { MentionSuggestion } from '@/lib/comments/mentionable';
import { mentionLabel, mentionsForEditing, splitMentions, storedMentions } from '@/lib/comments/mentions';
import { cn } from '@/lib/utils';

/**
 * What the comment is on, as GET /api/comments/mentionable takes it; or, for a
 * chat message, the conversation (GET /api/sessions/[id]/mentionable).
 */
export interface MentionTarget {
  paperId?: string;
  artifactId?: string;
  messageId?: string;
  shareId?: string;
  sessionId?: string;
}

/** Where the @ list for `target` comes from. */
export function mentionableUrl({ sessionId, ...comment }: MentionTarget, query: string): string {
  const params = new URLSearchParams({ q: query });
  if (sessionId) return `/api/sessions/${encodeURIComponent(sessionId)}/mentionable?${params}`;
  for (const [key, v] of Object.entries(comment)) if (v) params.set(key, v);
  return `/api/comments/mentionable?${params}`;
}

// The @ starts a word, as in MENTION_RE (src/lib/comments/mentions.ts); what
// follows it so far may be a partial email, or a name in any script. An
// emoji's presentation selector (U+FE0E/U+FE0F) is a mark but ends a word.
const TOKEN_RE = /(^|[^\p{L}\p{M}\p{N}_.+-]|[\uFE0E\uFE0F])@([\p{L}\p{M}\p{N}_.%+@-]*)$/u;

/** The @ token the caret is at the end of: where its @ is and what follows it. */
export function activeMention(text: string, caret: number): { start: number; query: string } | null {
  const match = TOKEN_RE.exec(text.slice(0, caret));
  return match ? { start: match.index + match[1].length, query: match[2] } : null;
}

/** The text with the token at `start` (all of it, past the caret too) replaced by @insert and a space, and the caret after it. */
export function insertMention(text: string, start: number, caret: number, insert: string): { text: string; caret: number } {
  const rest = text.slice(caret).replace(/^[\p{L}\p{M}\p{N}_.%+@-]*/u, '').replace(/^ /, '');
  const before = `${text.slice(0, start)}@${insert} `;
  return { text: before + rest, caret: before.length };
}

interface Option {
  /** What follows the @ in the box. */
  insert: string;
  /** The email it stands for; null for the assistant. */
  email: string | null;
  label: string;
  detail: string | null;
}

// An @word in plain text: someone typed a name without picking it from the list.
const LOOSE_RE = /(^|[^\p{L}\p{M}\p{N}_.+-]|[\uFE0E\uFE0F])@([\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]*)/gu;

/** The @words in a stored comment that mention nobody (not a mention, not the assistant). */
export function unlinkedMentions(stored: string, assistant?: string): string[] {
  const loose = new Set<string>();
  for (const part of splitMentions(stored)) {
    if (part.mention) continue;
    for (const match of part.text.matchAll(LOOSE_RE)) {
      const word = match[2].replace(/[.-]+$/, '');
      if (word.toLowerCase() !== assistant?.toLowerCase()) loose.add(`@${word}`);
    }
  }
  return [...loose];
}

/** "A", "A and B", "A, B and C". */
const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

type MentionFieldProps = Omit<ComponentProps<'textarea'>, 'value' | 'onChange'> & {
  value: string;
  onValueChange: (value: string) => void;
  target: MentionTarget;
  /** The field to draw, e.g. ComposerField; a Textarea by default. */
  as?: ComponentType<ComponentProps<'textarea'>>;
  /** The paper agent's name, offered first as @name. */
  assistant?: string;
  /** The hint under the box for the people the text mentions; "Notifies A and B" by default. */
  notifyHint?: (names: string) => string;
};

/**
 * A comment box that suggests people as you type an @: members who can see
 * the page, by Slack name or email. Picking one shows "@Jane Doe" in the box;
 * `value` and `onValueChange` carry the stored comment, where it is a named
 * mention of her email (storedMentions), the one the server notifies. Under the
 * box, who will be notified, and any @name typed without picking it. Arrow
 * keys move, Enter or Tab picks, Escape closes. `maxLength` bounds the stored
 * comment, as the API does, not the shorter text the box shows.
 */
export function MentionField({ value, onValueChange, target, as: Field = Textarea, assistant, notifyHint = (names) => `Notifies ${names}`, maxLength, onKeyDown, onBlur, ref: outerRef, ...props }: MentionFieldProps) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  // The caller's ref (e.g. the composer's, which sizes the box) sees the same element.
  const setRef = useCallback((el: HTMLTextAreaElement | null) => {
    ref.current = el;
    if (typeof outerRef === 'function') outerRef(el);
    else if (outerRef) outerRef.current = el;
  }, [outerRef]);
  const listId = useId();
  const hintId = useId();
  // What the box shows for `value`; re-read when the value changes from outside (cleared after posting).
  const [editing, setEditing] = useState(() => ({ stored: value, ...mentionsForEditing(value) }));
  let view = editing;
  if (value !== editing.stored) {
    view = { stored: value, ...mentionsForEditing(value) };
    setEditing(view);
  }
  /**
   * Shows `text` and stores it; false, changing nothing, when that would make a
   * comment past maxLength longer. A typed edit that doesn't lengthen the box
   * always goes through: deleting the "s" of "@Janes" re-forms a mention and
   * lengthens the stored comment, but must not be refused.
   */
  const update = (text: string, labels: Record<string, string>, typed = false) => {
    const stored = storedMentions(text, labels);
    const shrinks = typed && text.length <= view.text.length;
    if (maxLength !== undefined && !shrinks && stored.length > maxLength && stored.length > view.stored.length) return false;
    setEditing({ stored, text, labels });
    onValueChange(stored);
    return true;
  };
  const [active, setActive] = useState<{ start: number; query: string } | null>(null);
  const [results, setResults] = useState<{ query: string; people: MentionSuggestion[] } | null>(null);
  const [highlight, setHighlight] = useState(0);

  const query = active?.query ?? null;
  const { paperId, artifactId, messageId, shareId, sessionId } = target;
  useEffect(() => {
    if (query === null) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(mentionableUrl({ paperId, artifactId, messageId, shareId, sessionId }, query), { signal: controller.signal });
        if (!res.ok) return;
        const { people } = (await res.json()) as { people: MentionSuggestion[] };
        setResults({ query, people });
      } catch {
        // Aborted by the next keystroke, or offline: no suggestions.
      }
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, paperId, artifactId, messageId, shareId, sessionId]);

  const options: Option[] = query === null ? [] : [
    ...(assistant && assistant.toLowerCase().startsWith(query.toLowerCase()) ? [{ insert: assistant, email: null, label: `@${assistant}`, detail: `Ask ${assistant} to act on this thread` }] : []),
    ...(results?.query === query
      ? results.people.map((p) => {
          const name = p.name ? mentionLabel(p.name) : '';
          // A name already standing for someone else in this comment: the email tells them apart.
          const insert = name && (view.labels[name] ?? p.email.toLowerCase()) === p.email.toLowerCase() ? name : p.email;
          const invites = p.hasAccess === false ? 'Invites them as a viewer' : null;
          return { insert, email: p.email.toLowerCase(), label: p.name ?? p.email, detail: [p.name ? p.email : null, invites].filter(Boolean).join(' · ') || null };
        })
      : []),
  ];
  const open = options.length > 0;
  const current = Math.min(highlight, options.length - 1);

  const track = (el: HTMLTextAreaElement) => {
    // Read-only (the composer while it records): nothing to pick into.
    if (el.readOnly) return setActive(null);
    setActive(activeMention(el.value, el.selectionStart ?? el.value.length));
    setHighlight(0);
  };

  const pick = (option: Option) => {
    const el = ref.current;
    if (!el || !active) return;
    const next = insertMention(view.text, active.start, el.selectionStart ?? view.text.length, option.insert);
    const named = option.email !== null && option.insert !== option.email;
    setActive(null);
    if (!update(next.text, named ? { ...view.labels, [option.insert]: option.email! } : view.labels)) return;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };

  // Who the comment notifies, or which @names it doesn't, once the list is closed.
  const notified = splitMentions(view.stored).flatMap((p) => (p.mention ? [p.label ?? p.mention] : []));
  const loose = active ? [] : unlinkedMentions(view.stored, assistant);
  const hint = loose.length > 0
    ? { warn: true, text: `${listOf(loose)} ${loose.length === 1 ? "isn't" : "aren't"} linked to anyone, so nobody is notified. Type @ and pick a name from the list.` }
    : notified.length > 0
      ? { warn: false, text: notifyHint(listOf([...new Set(notified)])) }
      : null;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // An IME's Enter commits its candidate, not a pick.
    if (open && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlight((current + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault();
        pick(options[current]);
        return;
      }
      if (e.key === 'Escape') {
        // Closes the list only, not what the box is in.
        e.preventDefault();
        e.stopPropagation();
        setActive(null);
        return;
      }
    }
    onKeyDown?.(e);
  };

  return (
    <div className="relative">
      <Field
        {...props}
        ref={setRef}
        // What the named mentions add to the stored comment leaves that much less room in the box.
        maxLength={maxLength === undefined ? undefined : Math.max(0, maxLength - (view.stored.length - view.text.length))}
        value={view.text}
        onChange={(e) => {
          update(e.target.value, view.labels, true);
          track(e.target);
        }}
        onSelect={(e) => track(e.currentTarget)}
        onKeyDown={handleKeyDown}
        onBlur={(e) => {
          setActive(null);
          onBlur?.(e);
        }}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${current}` : undefined}
        aria-describedby={hint ? hintId : undefined}
      />
      {hint && (
        <p id={hintId} className={cn('px-3 pb-1 text-xs', hint.warn ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground')}>
          {hint.text}
        </p>
      )}
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="People to mention"
          className="absolute bottom-full left-0 z-50 mb-1 max-h-60 w-72 max-w-full overflow-y-auto rounded-md border bg-popover p-1 text-sm text-popover-foreground shadow-md"
        >
          {options.map((option, i) => (
            <li
              key={option.email ?? option.insert}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === current}
              // mousedown, not click: the field keeps its focus and caret.
              onMouseDown={(e) => {
                e.preventDefault();
                pick(option);
              }}
              onMouseEnter={() => setHighlight(i)}
              className={cn('cursor-pointer rounded-sm px-2 py-1.5', i === current && 'bg-accent text-accent-foreground')}
            >
              <span className="block truncate">{option.label}</span>
              {option.detail && <span className="block truncate text-xs text-muted-foreground">{option.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
