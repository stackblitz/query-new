import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { ChartConfig } from '@/types';
import type { StoryBlock } from '@/lib/story/types';
import { isUuid } from './ids';
import { isReadablePayload } from './payload';
import type { PaperTableResult, PMMark, PMNode, SuggestionAttr } from './types';

// Markdown in and out of a paper. Out: the agent's and MCP's view of a paper
// (with block ids), and the Markdown export. In: what the agent and MCP write.

// ---------------------------------------------------------------- serialize

export interface SerializeOptions {
  /** Prefix each top-level block with `[#id]`, so edits can name it. */
  blockIds?: boolean;
  /** Show suggestions as {+added+} / {-removed-}, and comment anchors as [[text]]^thread. */
  annotations?: boolean;
  /** Absolute URL of an image asset (export); default `asset:<id>`. */
  assetUrl?: (assetId: string) => string;
}

/**
 * A raw attribute or cell as text, '' for none. An editor's update can hold
 * any JSON there, `{ "toString": 1 }` included, which String() throws on.
 */
function str(value: unknown): string {
  if (value === null || value === undefined) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

/** A heading's level, as the editor draws it: one it doesn't know is level 1. */
function headingLevel(value: unknown): number {
  const level = Number(str(value));
  return Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
}

function escapeText(text: string): string {
  return text.replace(/([\\`*_[\]#|])/g, '\\$1');
}

function hasMark(marks: PMMark[] | undefined, type: string): PMMark | undefined {
  return marks?.find((m) => m.type === type);
}

function inline(nodes: PMNode[] | undefined, opts: SerializeOptions): string {
  return (nodes ?? [])
    .map((node) => {
      if (node.type === 'hardBreak') return '  \n';
      if (node.type === 'image') return imageMarkdown(node, opts);
      if (node.type !== 'text') return '';
      let text = hasMark(node.marks, 'code') ? `\`${node.text ?? ''}\`` : escapeText(node.text ?? '');
      if (hasMark(node.marks, 'bold')) text = `**${text}**`;
      if (hasMark(node.marks, 'italic')) text = `*${text}*`;
      if (hasMark(node.marks, 'strike')) text = `~~${text}~~`;
      const link = hasMark(node.marks, 'link');
      if (link) text = `[${text}](${str(link.attrs?.href)})`;
      if (opts.annotations) {
        const comment = hasMark(node.marks, 'comment');
        if (comment) text = `[[${text}]]^${str(comment.attrs?.threadId)}`;
        if (hasMark(node.marks, 'suggestionInsert')) text = `{+${text}+}`;
        if (hasMark(node.marks, 'suggestionDelete')) text = `{-${text}-}`;
      }
      return text;
    })
    .join('');
}

function imageMarkdown(node: PMNode, opts: SerializeOptions): string {
  const assetId = str(node.attrs?.assetId);
  const src = assetId ? (opts.assetUrl ? opts.assetUrl(assetId) : `asset:${assetId}`) : str(node.attrs?.src);
  const alt = str(node.attrs?.alt ?? node.attrs?.caption);
  const caption = node.attrs?.caption ? `\n*${escapeText(str(node.attrs.caption))}*` : '';
  return `![${alt}](${src})${caption}`;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return str(value).replace(/[\\|]/g, (c) => `\\${c}`).replace(/\n/g, ' ');
}

function rowsTable(columns: string[], rows: Record<string, unknown>[], cap = 25): string {
  if (columns.length === 0) return '';
  const head = `| ${columns.map(formatCell).join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.slice(0, cap).map((r) => `| ${columns.map((c) => formatCell(r[c])).join(' | ')} |`);
  const more = rows.length > cap ? `\n\n_…${rows.length - cap} more rows_` : '';
  return `${head}\n${body.join('\n')}${more}`;
}

/** A data block as Markdown: its title and the numbers behind it as a table. */
export function dataBlockMarkdown(attrs: Record<string, unknown>): string {
  const kind = attrs.kind as string;
  const sqlNote = attrs.sql ? '\n\n<details><summary>SQL</summary>\n\n```sql\n' + str(attrs.sql) + '\n```\n\n</details>' : '';
  if (attrs.unreadable || !isReadablePayload(kind, attrs.payload)) return `_[unreadable block]_${sqlNote}`;
  if (kind === 'chart') {
    const chart = attrs.payload as ChartConfig | null;
    if (!chart) return '_[empty chart]_';
    const columns = chart.data?.length ? Object.keys(chart.data[0]) : [];
    return `**${escapeText(chart.title || 'Chart')}** _(${chart.type} chart)_\n\n${rowsTable(columns, (chart.data ?? []) as Record<string, unknown>[])}${sqlNote}`;
  }
  if (kind === 'table') {
    const result = attrs.payload as PaperTableResult | null;
    const title = attrs.title ? `**${escapeText(str(attrs.title))}**\n\n` : '';
    if (!result) return `${title}_[SQL block not run yet]_${sqlNote}`;
    return `${title}${rowsTable(result.columns, result.rows)}${sqlNote}`;
  }
  const block = attrs.payload as StoryBlock | null;
  if (!block) return '_[empty block]_';
  const title = block.title ? `**${escapeText(block.title)}**\n\n` : '';
  switch (block.kind) {
    case 'kpis':
      return `${title}${block.tiles.map((t) => `- **${escapeText(t.label)}**: ${formatCell(t.value)}${t.delta ? ` (${t.delta.value > 0 ? '+' : ''}${t.delta.value}${t.delta.unit === 'percent' ? '%' : t.delta.unit === 'points' ? ' pts' : ''}${t.delta.label ? ` ${t.delta.label}` : ''})` : ''}`).join('\n')}`;
    case 'table':
      return `${title}${rowsTable(block.table.columns.map((c) => c.key), block.table.rows)}${block.caption ? `\n\n_${escapeText(block.caption)}_` : ''}`;
    case 'callout':
      return `> **${block.tone === 'caveat' ? 'Caveat' : block.tone === 'data_quality' ? 'Data quality' : 'Insight'}:** ${block.body}`;
    case 'slide':
      return `${block.kicker ? `_${escapeText(block.kicker)}_\n\n` : ''}### ${escapeText(block.headline)}\n\n${block.notes.map((n) => `- ${n}`).join('\n')}${block.source ? `\n\n_Source: ${escapeText(block.source)}_` : ''}`;
  }
}

/**
 * Inline Markdown made fit for a table cell, where a bare `|` ends the cell.
 * Text has escaped its own (escapeText); escaping those again would leave
 * `\\|`, an escaped backslash and then a cell break. So escape pairs are
 * kept as they are, and only bare pipes (in code, a URL, an alt) escaped.
 */
function escapeCellPipes(markdown: string): string {
  return markdown.replace(/\\[\s\S]|\|/g, (match) => (match === '|' ? '\\|' : match));
}

function blockMarkdown(node: PMNode, opts: SerializeOptions, depth = 0): string {
  const indent = '  '.repeat(depth);
  switch (node.type) {
    case 'paragraph':
      return inline(node.content, opts);
    case 'heading':
      return `${'#'.repeat(headingLevel(node.attrs?.level))} ${inline(node.content, opts)}`;
    case 'blockquote':
      return (node.content ?? []).map((c) => blockMarkdown(c, opts)).join('\n\n').split('\n').map((l) => `> ${l}`).join('\n');
    case 'callout':
      return (node.content ?? []).map((c) => blockMarkdown(c, opts)).join('\n\n').split('\n').map((l, i) => `> ${i === 0 ? `${str(node.attrs?.emoji ?? '💡')} ` : ''}${l}`).join('\n');
    case 'codeBlock':
      return `\`\`\`${str(node.attrs?.language)}\n${(node.content ?? []).map((c) => c.text ?? '').join('')}\n\`\`\``;
    case 'horizontalRule':
      return '---';
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return (node.content ?? [])
        .map((item, i) => {
          const start = node.attrs?.start;
          const bullet = node.type === 'orderedList' ? `${(typeof start === 'number' && Number.isSafeInteger(start) && start >= 0 ? start : 1) + i}.` : node.type === 'taskList' ? `- [${item.attrs?.checked ? 'x' : ' '}]` : '-';
          const [first, ...rest] = item.content ?? [];
          const head = first ? blockMarkdown(first, opts, depth + 1) : '';
          const tail = rest.map((c) => `\n${blockMarkdown(c, opts, depth + 1).split('\n').map((l) => `${indent}  ${l}`).join('\n')}`).join('');
          return `${indent}${bullet} ${head}${tail}`;
        })
        .join('\n');
    case 'table': {
      const rows = (node.content ?? []).map((row) => (row.content ?? []).map((cell) => escapeCellPipes((cell.content ?? []).map((c) => inline(c.content, opts)).join(' '))));
      if (rows.length === 0) return '';
      const width = Math.max(...rows.map((r) => r.length));
      const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')];
      const firstBody = node.content?.[1]?.content ?? node.content?.[0]?.content ?? [];
      const rule = Array.from({ length: width }, (_, c) => {
        const align = firstBody[c]?.attrs?.align;
        return align === 'right' ? '---:' : align === 'center' ? ':---:' : '---';
      });
      return [`| ${pad(rows[0]).join(' | ')} |`, `| ${rule.join(' | ')} |`, ...rows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`)].join('\n');
    }
    case 'details': {
      const [summary, content] = node.content ?? [];
      const body = (content?.content ?? []).map((c) => blockMarkdown(c, opts)).join('\n\n');
      return `<details>\n<summary>${inline(summary?.content, opts)}</summary>\n\n${body}\n\n</details>`;
    }
    case 'image':
      return imageMarkdown(node, opts);
    case 'dataBlock':
      return dataBlockMarkdown(node.attrs ?? {});
    default:
      return inline(node.content, opts);
  }
}

export function paperToMarkdown(doc: PMNode, opts: SerializeOptions = {}): string {
  return (doc.content ?? [])
    .map((node) => {
      let text = blockMarkdown(node, opts);
      const suggestion = node.attrs?.suggestion as SuggestionAttr | null | undefined;
      if (opts.annotations && suggestion) text = `${suggestion.kind === 'insert' ? '{+block+}' : '{-block-}'} ${text}`;
      if (opts.blockIds && node.attrs?.id) text = `[#${str(node.attrs.id)}] ${text}`;
      return text;
    })
    .filter((t) => t.trim() !== '' || opts.blockIds)
    .join('\n\n');
}

// -------------------------------------------------------------------- parse

interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
  lang?: string | null;
  url?: string;
  alt?: string | null;
  align?: (string | null)[];
}

function textNode(text: string, marks: PMMark[]): PMNode {
  return marks.length ? { type: 'text', text, marks } : { type: 'text', text };
}

function inlineFrom(nodes: MdNode[] | undefined, marks: PMMark[] = []): PMNode[] {
  const out: PMNode[] = [];
  for (const node of nodes ?? []) {
    switch (node.type) {
      case 'text':
        if (node.value) out.push(textNode(node.value, marks));
        break;
      case 'inlineCode':
        // Code takes no other mark (excludes '_'): **`x`** or [`x`](url) is code alone, which the schema's check() takes.
        if (node.value) out.push(textNode(node.value, [{ type: 'code' }]));
        break;
      case 'strong':
        out.push(...inlineFrom(node.children, [...marks, { type: 'bold' }]));
        break;
      case 'emphasis':
        out.push(...inlineFrom(node.children, [...marks, { type: 'italic' }]));
        break;
      case 'delete':
        out.push(...inlineFrom(node.children, [...marks, { type: 'strike' }]));
        break;
      case 'link':
        out.push(...inlineFrom(node.children, [...marks, { type: 'link', attrs: { href: node.url ?? '' } }]));
        break;
      case 'break':
        out.push({ type: 'hardBreak' });
        break;
      case 'image': {
        // The paper's own image is a block, placed after the text that holds it (blockImages); any other is its link.
        if (assetImage(node)) break;
        const shown = imageFrom(node).content ?? [];
        out.push(...shown.map((t) => textNode(t.text ?? '', t.marks?.length ? [...marks.filter((m) => m.type !== 'link'), ...t.marks] : marks)));
        break;
      }
      default:
        if (node.children) out.push(...inlineFrom(node.children, marks));
        else if (node.value) out.push(textNode(node.value, marks));
    }
  }
  return out;
}

function paragraph(content: PMNode[]): PMNode {
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
}

/**
 * An image block for one of the paper's own images (`asset:<uuid>`). Any other
 * URL becomes a link: every viewer's browser would fetch an image's URL as soon
 * as the block lands, before anyone accepts it.
 */
function imageFrom(node: MdNode): PMNode {
  const url = node.url ?? '';
  const alt = node.alt ?? null;
  if (url.startsWith('asset:')) {
    const assetId = url.slice('asset:'.length);
    if (isUuid(assetId)) return { type: 'image', attrs: { src: null, assetId, alt } };
    return paragraph(alt ? [{ type: 'text', text: alt }] : []);
  }
  return paragraph(url ? [textNode(alt || url, [{ type: 'link', attrs: { href: url } }])] : []);
}

/** An image naming one of the paper's own images by a valid `asset:<uuid>`. */
function assetImage(node: MdNode): boolean {
  return node.type === 'image' && !!node.url?.startsWith('asset:') && isUuid(node.url.slice('asset:'.length));
}

/**
 * The image blocks of the paper's own images inside inline Markdown (in a
 * line of text, a link, a table cell), which a text block can't hold: placed
 * after it, not dropped.
 */
function blockImages(nodes: MdNode[] | undefined): PMNode[] {
  return (nodes ?? []).flatMap((node) => (assetImage(node) ? [imageFrom(node)] : blockImages(node.children)));
}

/** Text with nothing but spaces left, once its images are out. */
const isBlank = (content: PMNode[]) => content.every((n) => n.type === 'text' && !n.text?.trim());

/** A cell's text, for telling number columns apart. */
function mdText(node: MdNode): string {
  return node.value ?? (node.children ?? []).map(mdText).join('');
}

/** "$1,234", "-12.5%", "2.1M", "(3,000)", "4,051*": a figure, which reads right-aligned. */
const FIGURE_RE = /^[-+−]?[$€£¥]?\(?[-+]?[$€£¥]?\d[\d,]*(\.\d+)?\s?(%|pp|pts?|[kKmMbB]n?|x|×)?\)?\*?$/;

/** Each column's alignment, one per header cell: Markdown's own, else right for a column of figures. */
function columnAlignments(node: MdNode): (string | null)[] {
  const rows = node.children ?? [];
  const width = node.align?.length ?? rows[0]?.children?.length ?? 0;
  return Array.from({ length: width }, (_, c) => {
    const declared = node.align?.[c];
    if (declared) return declared;
    const body = rows.slice(1).map((r) => mdText(r.children?.[c] ?? { type: 'text' }).trim()).filter(Boolean);
    return body.length > 0 && body.every((t) => FIGURE_RE.test(t)) ? 'right' : null;
  });
}

const DETAILS_OPEN_RE = /^\s*<details\b[^>]*>/i;
const DETAILS_CLOSE_RE = /<\/details>\s*$/i;
const SUMMARY_RE = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i;

const ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>' };

// Drops tags, then any run of "<" that would still start one, in one pass each: tag stripping leaves
// "<script>" of "<<b>script>", and a whole run goes so "<<scriptx" leaves no "<s". Each run is matched
// once, whatever follows it: a lookahead after "<+" backtracks through a long run, and a loop over
// passes is quadratic in nesting. A "<" before a space, "=" or ">" is text ("p < 0.05", "<=", "<>";
// escapeText writes "<" as is), so it stays. Entities in one pass: decoding &amp; before &lt; would turn
// "&amp;lt;" into "<".
function stripTags(html: string): string {
  return html
    .replace(/<[^<>]+>/g, '')
    .replace(/(<+)([A-Za-z/!?]?)/g, (_run, lt: string, next: string) => next || lt)
    .replace(/&(?:nbsp|amp|lt|gt);/g, (entity) => ENTITIES[entity])
    .trim();
}

const LEADING_EMOJI_RE = /^(\p{Extended_Pictographic}\uFE0F?)\s*/u;
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i;
const ALERT_EMOJI: Record<string, string> = { NOTE: 'ℹ️', TIP: '💡', IMPORTANT: '❗', WARNING: '⚠️', CAUTION: '⚠️' };

/**
 * A quote that opens with an emoji ("> 💡 …", what a callout exports as) or a
 * GitHub alert ("> [!NOTE]") is a callout. Callouts hold paragraphs only.
 */
function calloutFrom(inner: PMNode[]): PMNode | null {
  const first = inner[0];
  const lead = first?.type === 'paragraph' ? first.content?.[0] : undefined;
  if (lead?.type !== 'text' || !lead.text) return null;
  let emoji: string | null = null;
  let rest = lead.text;
  const alert = ALERT_RE.exec(rest);
  if (alert) {
    emoji = ALERT_EMOJI[alert[1].toUpperCase()];
    rest = rest.slice(alert[0].length);
  } else {
    const m = LEADING_EMOJI_RE.exec(rest);
    if (!m) return null;
    emoji = m[1];
    rest = rest.slice(m[0].length);
  }
  const firstContent = [...(rest ? [{ ...lead, text: rest }] : []), ...(first.content ?? []).slice(1)];
  // An alert's label line ends in a hard break before the body.
  while (firstContent[0]?.type === 'hardBreak') firstContent.shift();
  const paragraphs = [paragraph(firstContent), ...inner.slice(1)].flatMap((b) => (b.type === 'paragraph' ? [b] : b.type === 'heading' ? [paragraph(b.content ?? [])] : []));
  const content = paragraphs.filter((p, i) => i > 0 || (p.content?.length ?? 0) > 0 || paragraphs.length === 1);
  return { type: 'callout', attrs: { emoji }, content: content.length ? content : [paragraph([])] };
}

function toggle(summary: string, content: PMNode[]): PMNode {
  return {
    type: 'details',
    content: [
      { type: 'detailsSummary', content: summary ? [{ type: 'text', text: summary }] : [] },
      { type: 'detailsContent', content: content.length ? content : [{ type: 'paragraph' }] },
    ],
  };
}

function blocksFrom(nodes: MdNode[] | undefined): PMNode[] {
  const out: PMNode[] = [];
  const list = nodes ?? [];
  for (let i = 0; i < list.length; i++) {
    const node = list[i];
    // <details><summary>…</summary> … </details>, the way a chat answer folds
    // its SQL: a toggle block, whose body is the Markdown between the tags.
    if (node.type === 'html' && DETAILS_OPEN_RE.test(node.value ?? '')) {
      const open = node.value ?? '';
      let summary = stripTags(SUMMARY_RE.exec(open)?.[1] ?? '');
      const inner: MdNode[] = [];
      const rest = open.replace(DETAILS_OPEN_RE, '').replace(SUMMARY_RE, '');
      if (DETAILS_CLOSE_RE.test(open)) {
        // All on one line: <details><summary>x</summary>text</details>.
        const text = stripTags(rest.replace(DETAILS_CLOSE_RE, ''));
        out.push(toggle(summary, text ? [paragraph([{ type: 'text', text }])] : []));
        continue;
      }
      if (stripTags(rest)) inner.push({ type: 'paragraph', children: [{ type: 'text', value: stripTags(rest) }] });
      let depth = 1;
      for (i = i + 1; i < list.length; i++) {
        const next = list[i];
        if (next.type === 'html') {
          const value = next.value ?? '';
          if (!summary && SUMMARY_RE.test(value)) summary = stripTags(SUMMARY_RE.exec(value)![1]);
          if (DETAILS_OPEN_RE.test(value)) depth++;
          if (DETAILS_CLOSE_RE.test(value) && --depth === 0) break;
        }
        inner.push(next);
      }
      out.push(toggle(summary || 'Details', blocksFrom(inner)));
      continue;
    }
    switch (node.type) {
      case 'heading': {
        // As a paragraph: one that held only images isn't left behind empty above them.
        const content = inlineFrom(node.children);
        const images = blockImages(node.children);
        if (!images.length || !isBlank(content)) out.push({ type: 'heading', attrs: { level: Math.min(3, Math.max(1, node.depth ?? 1)) }, content });
        out.push(...images);
        break;
      }
      case 'paragraph': {
        // A paragraph holding only an image is an image block.
        const only = node.children?.length === 1 ? node.children[0] : null;
        if (only?.type === 'image') {
          out.push(imageFrom(only));
          break;
        }
        const content = inlineFrom(node.children);
        const images = blockImages(node.children);
        if (!images.length || !isBlank(content)) out.push(paragraph(content));
        out.push(...images);
        break;
      }
      case 'blockquote': {
        const inner = blocksFrom(node.children);
        const callout = calloutFrom(inner);
        // A quote takes any blocks (block+), code, tables and quotes included. A
        // callout holds paragraphs only: its other blocks follow it, not dropped.
        if (callout) out.push(callout, ...inner.slice(1).filter((b) => b.type !== 'paragraph' && b.type !== 'heading'));
        else out.push({ type: 'blockquote', content: inner.length ? inner : [paragraph([])] });
        break;
      }
      case 'code':
        out.push({ type: 'codeBlock', attrs: { language: node.lang ?? null }, content: node.value ? [{ type: 'text', text: node.value }] : [] });
        break;
      case 'thematicBreak':
        out.push({ type: 'horizontalRule' });
        break;
      case 'list': {
        const isTask = (node.children ?? []).some((item) => typeof item.checked === 'boolean');
        const items = (node.children ?? []).map((item) => {
          const content = blocksFrom(item.children);
          const body = content.length && content[0].type === 'paragraph' ? content : [paragraph([]), ...content];
          return isTask ? { type: 'taskItem', attrs: { checked: item.checked === true }, content: body } : { type: 'listItem', content: body };
        });
        out.push(
          isTask
            ? { type: 'taskList', content: items }
            : node.ordered
              ? { type: 'orderedList', attrs: { start: node.start ?? 1 }, content: items }
              : { type: 'bulletList', content: items },
        );
        break;
      }
      case 'table': {
        const aligns = columnAlignments(node);
        out.push({
          type: 'table',
          content: (node.children ?? []).map((row, r) => ({
            type: 'tableRow',
            // Keep rows rectangular, or every editor pads them and Yjs keeps every tab's cells.
            content: aligns.map((align, c) => {
              const cell = row.children?.[c];
              const text = inlineFrom(cell?.children);
              const images = blockImages(cell?.children);
              return {
                type: r === 0 ? 'tableHeader' : 'tableCell',
                ...(align && { attrs: { align } }),
                content: images.length && isBlank(text) ? images : [paragraph(text), ...images],
              };
            }),
          })),
        });
        break;
      }
      case 'image':
        out.push(imageFrom(node));
        break;
      case 'html': {
        // Other HTML: its text, never the tags (a paper is not rendered HTML).
        const text = stripTags(node.value ?? '');
        if (text) out.push(paragraph([{ type: 'text', text }]));
        break;
      }
      default:
        if (node.children) out.push(...blocksFrom(node.children));
    }
  }
  return out;
}

/** Markdown (GFM) as paper blocks. `asset:<id>` image URLs name the paper's own images. */
export function markdownToBlocks(markdown: string): PMNode[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown) as unknown as MdNode;
  return blocksFrom(tree.children);
}

/** Inline Markdown (one line of text with emphasis, code, links) as text nodes. */
export function markdownToInline(markdown: string): PMNode[] {
  const blocks = markdownToBlocks(markdown);
  return blocks.flatMap((b, i) => [...(i > 0 ? [{ type: 'text', text: ' ' }] : []), ...(b.content ?? []).filter((c) => c.type === 'text' || c.type === 'hardBreak')]);
}
