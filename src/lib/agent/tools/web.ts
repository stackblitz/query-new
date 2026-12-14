import { z } from 'zod';
import { safeFetchText } from './safe-fetch';
import { userAgent } from '@/lib/org-config/branding';
import { getBranding } from '@/lib/org-config/get-branding';

export const fetchUrlSchema = z.object({
  url: z.string().describe('URL to fetch'),
  extract: z
    .enum(['text', 'links', 'emails'])
    .optional()
    .default('text')
    .describe(
      'What to extract: text (clean readable text), links (all hrefs), emails (email addresses found on page)',
    ),
});

export const webTools = [
  {
    name: 'fetch_url',
    description:
      'Fetch a webpage server-side and extract its content. Use extract="emails" to pull all email addresses and domains from the page. Use extract="text" for general content. Use extract="links" to get all links.',
    input_schema: {
      type: 'object' as const,
      properties: {
        url: {
          type: 'string',
          description: 'The URL to fetch',
        },
        extract: {
          type: 'string',
          enum: ['text', 'links', 'emails'],
          description: 'What to extract from the page (default: text)',
        },
      },
      required: ['url'],
    },
  },
];

const EMAIL_REGEX = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const MAX_TEXT_CHARS = 40_000;
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ', '&quot;': '"', '&#39;': "'" };

export async function executeFetchUrl(
  args: z.infer<typeof fetchUrlSchema>,
  orgId: string,
): Promise<{ type: 'data'; data: unknown } | { type: 'error'; error: string }> {
  let url = args.url.trim();
  // Default bare hosts to https, but keep an explicit scheme so a non-web one
  // (file:, gopher:) is refused rather than rewritten into an https URL.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    url = `https://${url}`;
  }

  let html: string;
  let isHtml: boolean;
  try {
    const page = await safeFetchText(url, {
      headers: {
        'User-Agent': userAgent(await getBranding(orgId)),
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      timeoutMs: 15_000,
    });

    if (page.status < 200 || page.status >= 300) {
      return { type: 'error', error: `HTTP ${page.status} fetching ${url}` };
    }

    const contentType = page.contentType;
    if (!contentType.includes('text') && !contentType.includes('html')) {
      return {
        type: 'error',
        error: `Non-text response (${contentType}) — only HTML/text pages are supported`,
      };
    }

    html = page.body;
    isHtml = contentType.includes('html');
  } catch (err) {
    return {
      type: 'error',
      error: `Failed to fetch ${url}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (args.extract === 'emails') {
    const allEmails = [...new Set(html.match(EMAIL_REGEX) ?? [])];
    // Filter out common false positives (image files, etc.)
    const filtered = allEmails.filter(
      (e) => !e.match(/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/i),
    );
    const domains = [...new Set(filtered.map((e) => e.split('@')[1].toLowerCase()))];
    return {
      type: 'data',
      data: {
        url,
        emails: filtered,
        domains,
        email_count: filtered.length,
        domain_count: domains.length,
      },
    };
  }

  if (args.extract === 'links') {
    const hrefMatches = html.matchAll(/href=["']([^"']+)["']/gi);
    const links: string[] = [];
    for (const match of hrefMatches) {
      const href = match[1];
      if (href.startsWith('http')) {
        links.push(href);
      } else if (href.startsWith('/')) {
        try {
          links.push(new URL(href, url).toString());
        } catch {
          // skip malformed
        }
      }
    }
    const unique = [...new Set(links)].slice(0, 200);
    return { type: 'data', data: { url, links: unique, count: unique.length } };
  }

  // Default: clean text. A text/plain page (a raw README) holds no tags: "<style>" there is prose.
  const text = isHtml ? pageText(html) : html.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS);
  return { type: 'data', data: { url, text, truncated: html.length > MAX_TEXT_CHARS } };
}

const BLOCK_OPEN = /<(script|style)(?=[\s/>])/gi;
const BLOCK_CLOSE: Record<string, RegExp> = {
  script: /<\/script(?=[\s/>])[^<>]*>/gi,
  style: /<\/style(?=[\s/>])[^<>]*>/gi,
};

/**
 * Drops every script and style block in one forward pass, in document order. A
 * regex such as /<script[\s\S]*?<\/script\b[^>]*>/ restarts its scan at each
 * "<script", so a hostile page full of unclosed ones takes cubic time. As in
 * HTML, a block's content is raw text closed only by its own end tag, whose name
 * must end at whitespace, "/" or ">": "<script>" inside CSS doesn't open a script,
 * and "</script-template>" inside a string doesn't close one. An unclosed block
 * runs to the end of the page.
 */
function dropBlocks(html: string): string {
  const open = new RegExp(BLOCK_OPEN);
  let out = '';
  let pos = 0;
  for (;;) {
    open.lastIndex = pos;
    const start = open.exec(html);
    if (!start) return out + html.slice(pos);
    out += html.slice(pos, start.index) + ' ';
    const close = new RegExp(BLOCK_CLOSE[start[1].toLowerCase()]);
    close.lastIndex = start.index + start[0].length;
    const end = close.exec(html);
    if (!end) return out;
    pos = end.index + end[0].length;
  }
}

/** The readable text of a page, as fetch_url gives it to the model. */
export function pageText(html: string): string {
  return dropBlocks(html)
    // Strip remaining tags. A tag holds no "<", so each match stops at the next one: with [^>]+ a page of
    // "<" and no ">" rescanned to its end from every "<".
    .replace(/<[^<>]+>/g, ' ')
    // Decode common HTML entities, in one pass: &amp; first would turn the text "&amp;lt;" into "<".
    .replace(/&(?:amp|lt|gt|nbsp|quot|#39);/g, (entity) => ENTITIES[entity])
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}
