/**
 * An @mention in a comment names a person by their sign-in email: the email is
 * the one identity the app and Slack share (notify-run.ts finds the Slack user
 * the same way). Picked from the comment box's @ list, it is stored as
 * "@[Jane Doe](jane@acme.com)" and read as "@Jane Doe"; typed out, it is
 * "@jane@acme.com". Client-safe: the comment list and comment box use the same
 * patterns the server notifies from.
 */

/** More than this in one comment is a broadcast, not a mention; the rest are ignored. */
export const MAX_MENTIONS_PER_COMMENT = 10;

// The domain ends in letters, so a sentence's closing period is left out.
const EMAIL = String.raw`[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}`;
// The @ must start a word, so "x@y.com" in prose is not a mention.
const MENTION_RE = new RegExp(String.raw`(^|[^\w.+-])@(?:\[([^\[\]\n]{1,100})\]\((${EMAIL})\)|(${EMAIL}))`, 'g');

export interface ContentPart {
  /** As read: "@Jane Doe" for a named mention, else the text as typed. */
  text: string;
  /** Set on a mention: the lowercased email. */
  mention?: string;
  /** Set on a named mention: the name it reads as. */
  label?: string;
}

/** The comment split into plain text and mentions, in order. */
export function splitMentions(content: string): ContentPart[] {
  const parts: ContentPart[] = [];
  let last = 0;
  for (const match of content.matchAll(MENTION_RE)) {
    const start = match.index + match[1].length;
    if (start > last) parts.push({ text: content.slice(last, start) });
    const [whole, prefix, label, labelled, email] = match;
    parts.push(label !== undefined
      ? { text: `@${label}`, mention: labelled.toLowerCase(), label }
      : { text: whole.slice(prefix.length), mention: email.toLowerCase() });
    last = match.index + whole.length;
  }
  if (last < content.length) parts.push({ text: content.slice(last) });
  return parts;
}

/**
 * The distinct emails mentioned, lowercased, first `limit`. Pass Infinity to
 * see every mention, e.g. to tell which ones an edit added.
 */
export function parseMentions(content: string, limit = MAX_MENTIONS_PER_COMMENT): string[] {
  const emails = new Set<string>();
  for (const part of splitMentions(content)) {
    if (part.mention) emails.add(part.mention);
  }
  return [...emails].slice(0, limit);
}

/** The comment as people read it: named mentions as "@Jane Doe". For notifications and Slack. */
export function mentionsAsText(content: string): string {
  return splitMentions(content).map((part) => part.text).join('');
}

/**
 * The text for readers who shouldn't learn a mentioned person's address (a public
 * share's visitors, a session title): a named mention as "@Jane Doe", and one
 * stored as an email ("@jane@acme.com", a pick of someone without a name, or
 * typed) as "@jane".
 */
export function mentionsWithoutEmails(content: string): string {
  return splitMentions(content)
    .map((part) => (part.mention && part.label === undefined ? part.text.slice(0, part.text.lastIndexOf('@')) : part.text))
    .join('');
}

/** A name that fits in a named mention: no brackets or parentheses, on one line. */
export function mentionLabel(name: string): string {
  return name.replace(/[[\]()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

/** What a comment box shows for a stored comment, and the names in it with the email each stands for. */
export function mentionsForEditing(content: string): { text: string; labels: Record<string, string> } {
  const labels: Record<string, string> = {};
  for (const part of splitMentions(content)) if (part.label && part.mention) labels[part.label] = part.mention;
  return { text: mentionsAsText(content), labels };
}

/**
 * The comment to store for what a comment box shows: each "@Name" of a person
 * picked from the @ list (`labels`, name → email) becomes a named mention.
 * A name that was edited since is plain text again, and so is one that only
 * starts a longer word ("@Jane-Doe", "@Jane.Doe@acme.com"); a sentence's
 * closing period after it is left out. Names may be in any script.
 */
export function storedMentions(text: string, labels: Record<string, string>): string {
  const names = Object.keys(labels).filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length === 0) return text;
  const alternatives = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // U+FE0E/U+FE0F are marks but end an emoji ("❤️@Jane"), as for MENTION_RE.
  const re = new RegExp(String.raw`(^|[^\p{L}\p{M}\p{N}_.+-]|[\uFE0E\uFE0F])@(${alternatives})(?![\p{L}\p{M}\p{N}_@]|[.+-][\p{L}\p{M}\p{N}_])`, 'gu');
  return text.replace(re, (_m, prefix: string, name: string) => `${prefix}@[${name}](${labels[name]})`);
}
