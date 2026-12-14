import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BRANDING } from '@/lib/org-config/branding';

// The User-Agent names the org's product; keep the DB out of these tests.
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding: async () => DEFAULT_BRANDING }));
const page = vi.hoisted(() => ({ body: '' }));
vi.mock('./safe-fetch', () => ({ safeFetchText: async () => ({ status: 200, contentType: 'text/html; charset=utf-8', body: page.body }) }));

const { executeFetchUrl } = await import('./web');

/** The readable text fetch_url gives the model for a page. */
async function textOf(html: string): Promise<string> {
  page.body = html;
  const result = await executeFetchUrl({ url: 'https://example.com/', extract: 'text' }, 'org-a');
  if (result.type !== 'data') throw new Error(result.error);
  return (result.data as { text: string }).text;
}

describe('executeFetchUrl text', () => {
  it('drops scripts and styles, whatever their end tag holds', async () => {
    expect(await textOf('<p>Before</p><script>var leaked = 1;</script ><style>p { color: red }</style foo="x"><p>After</p>')).toBe('Before After');
    expect(await textOf('<SCRIPT type="module">a()</SCRIPT><p>Kept</p><script>b()</script>')).toBe('Kept');
  });

  // "&amp;lt;" is the text "&lt;": decoding &amp; before &lt; made it "<".
  it('decodes entities once, so the text reads as the page shows it', async () => {
    expect(await textOf('<p>Write &amp;lt;div&amp;gt; for &lt;div&gt; &amp; &quot;q&quot; it&#39;s&nbsp;x</p>')).toBe('Write &lt;div&gt; for <div> & "q" it\'s x');
  });
});
