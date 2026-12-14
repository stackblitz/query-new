import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import type { Options as MarkdownOptions } from 'react-markdown';

// How chat messages render, shared by the browser (MessageBubble's
// ReactMarkdown) and the server (renderMessageHast), so the server can check
// what a user was actually shown.

export interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  /** Text and comment nodes. */
  value?: string;
}

/**
 * The sanitizer prefixes every id and name so message markup can't clobber
 * page globals, but leaves hrefs alone, so in-page links (GFM footnotes, raw
 * `#anchor` links) would point at ids that no longer exist. Prefix them to
 * match, as GitHub does. Runs after the sanitizer: the href stays a fragment.
 * Every fragment href is prefixed, even when no element has that id: such a
 * link was already dead, and it must not reach ids on the host page either.
 */
function prefixFragmentLinks() {
  const prefix = defaultSchema.clobberPrefix ?? '';
  const visit = (node: HastNode): void => {
    const href = node.properties?.href;
    if (node.properties && node.tagName === 'a' && typeof href === 'string' && href.length > 1 && href.startsWith('#')) {
      node.properties.href = `#${prefix}${href.slice(1)}`;
    }
    node.children?.forEach(visit);
  };
  return visit;
}

/**
 * Only resolve a relative URL: the app serves its own images (brand icon,
 * assets) from paths. Two, one per scheme, because `https:host/p.png` is a
 * path on an https page but another host on an http one (local dev), so a
 * src is the app's own only when it resolves to each base's origin.
 */
const OWN_ORIGINS = ['http://own-origin-http.invalid', 'https://own-origin-https.invalid'];

/** The URL `src` loads when it names another host, read as the browser reads it; 'own' for a path; null when it doesn't parse. */
function remoteImageUrl(src: string): URL | 'own' | null {
  try {
    const urls = OWN_ORIGINS.map((origin) => new URL(src, `${origin}/`));
    return urls.find((url, i) => url.origin !== OWN_ORIGINS[i]) ?? 'own';
  } catch {
    return null;
  }
}

/**
 * An image from another host would make every viewer's browser contact it,
 * public share links included, and nothing the agent makes is one:
 * charts and story blocks are artifacts. So it reads as a link (its alt text
 * and host), fetched only if the viewer follows it; inside a link, as text.
 * Paths stay images. Hosts are read with the URL parser, as the browser reads
 * them, so `//host`, `/\host` and `https:host` count as remote. The
 * sanitizer passes `<source srcset>` unchecked, and a <picture> falls back
 * to its <img>, so sources go. A src that doesn't parse keeps only its alt text. Runs after
 * the sanitizer, which keeps only http(s) and relative srcs.
 */
export function linkRemoteImages() {
  const visit = (node: HastNode, inLink: boolean): void => {
    if (!node.children) return;
    node.children = node.children.flatMap((child): HastNode[] => {
      if (child.type !== 'element') return [child];
      if (child.tagName === 'source') return [];
      const src = child.properties?.src;
      const url = child.tagName === 'img' && typeof src === 'string' ? remoteImageUrl(src) : 'own';
      if (url !== 'own') {
        const alt = (typeof child.properties?.alt === 'string' ? child.properties.alt.trim() : '') || 'Image';
        if (!url) return [{ type: 'text', value: alt }];
        const text: HastNode = { type: 'text', value: `${alt} (${url.host})` };
        return [inLink ? text : { type: 'element', tagName: 'a', properties: { href: url.href }, children: [text] }];
      }
      visit(child, inLink || child.tagName === 'a');
      return [child];
    });
  };
  return (root: HastNode) => visit(root, false);
}

/**
 * Raw HTML in assistant messages is for the <details>/<summary> blocks the
 * prompts ask for. Message text is not only the model's: the dashboard
 * drilldown and Slack seeds paste titles other users wrote, and a co-member or
 * text the model read can steer what it writes. Unsanitised, <iframe srcdoc>
 * or <style> from any of them runs or restyles the page for whoever opens the
 * session, its share link included. GitHub's default schema already allows
 * <details open> and <summary>.
 */
export const messageRehypePlugins: NonNullable<MarkdownOptions['rehypePlugins']> = [
  rehypeRaw,
  rehypeSanitize,
  linkRemoteImages,
  prefixFragmentLinks,
];

/** A node's text as it reads rendered. */
export function hastText(node: HastNode | undefined): string {
  if (!node) return '';
  return node.value ?? (node.children ?? []).map(hastText).join('');
}

/** An answer's title: the `h1` it opens with, if any (whitespace between blocks skipped). */
export function answerTitleNode(root: HastNode): HastNode | undefined {
  const first = root.children?.find((child) => child.type !== 'text' || (child.value ?? '').trim() !== '');
  return first?.type === 'element' && first.tagName === 'h1' ? first : undefined;
}

/**
 * Marks the `h1` an answer opens with as its title (`data-answer-title`), so
 * one markdown tree draws the title, its lead and its sections. After the
 * sanitizer, which would drop the attribute.
 */
function markAnswerTitle() {
  return (root: HastNode) => {
    const title = answerTitleNode(root);
    if (title) title.properties = { ...title.properties, dataAnswerTitle: '' };
  };
}

/** The rehype plugins an answer renders with: a message's, and its title marked. */
export const answerRehypePlugins: NonNullable<MarkdownOptions['rehypePlugins']> = [...messageRehypePlugins, markAnswerTitle];

/** The remark plugins MessageBubble renders messages with. */
export const messageRemarkPlugins: NonNullable<MarkdownOptions['remarkPlugins']> = [remarkGfm];

/**
 * The HTML tree a message renders to in the chat: react-markdown's own
 * pipeline (remark-parse, then remark-rehype with raw HTML kept) with the
 * plugins above. React-markdown builds the same tree, then turns it into elements.
 */
export function renderMessageHast(markdown: string): HastNode {
  const processor = unified()
    .use(remarkParse)
    .use(messageRemarkPlugins)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(messageRehypePlugins);
  return processor.runSync(processor.parse(markdown)) as unknown as HastNode;
}
