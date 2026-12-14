import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_BRANDING } from '@/lib/org-config/branding';
import { expectLinearTime } from '@/test-utils/timing';

// The User-Agent names the org's product; keep the DB out of these tests.
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding: async () => DEFAULT_BRANDING }));
const page = vi.hoisted(() => ({ body: '', contentType: 'text/html; charset=utf-8' }));
vi.mock('./safe-fetch', () => ({ safeFetchText: async () => ({ status: 200, contentType: page.contentType, body: page.body }) }));

const { executeFetchUrl, pageText } = await import('./web');

/** The readable text fetch_url gives the model for a page. */
async function textOf(html: string, contentType = 'text/html; charset=utf-8'): Promise<string> {
  page.body = html;
  page.contentType = contentType;
  const result = await executeFetchUrl({ url: 'https://example.com/', extract: 'text' }, 'org-a');
  if (result.type !== 'data') throw new Error(result.error);
  return (result.data as { text: string }).text;
}

describe('executeFetchUrl text', () => {
  it('drops scripts and styles, whatever their end tag holds', async () => {
    expect(await textOf('<p>Before</p><script>var leaked = 1;</script ><style>p { color: red }</style foo="x"><p>After</p>')).toBe('Before After');
    expect(await textOf('<SCRIPT type="module">a()</SCRIPT><p>Kept</p><script>b()</script>')).toBe('Kept');
    expect(await textOf('<script>a()</script\n>x <script>b()</SCRIPT  >y <script>c()</script/>z <script>d()</script data-x="1">w')).toBe('x y z w');
  });

  // The end tag's name ends at whitespace, "/" or ">", as in HTML: "</script-template>" in a string doesn't close it.
  it('keeps script and style text out when it mentions a longer end tag', async () => {
    expect(await textOf('<script>const e = "</script-template>"; doStuff();</script><p>Visible</p>')).toBe('Visible');
    expect(await textOf('<style>/* </style-example> */ p { color: red }</style><p>Visible</p>')).toBe('Visible');
  });

  // A block's content is raw text: "<script>" inside CSS doesn't open a script that runs to the end.
  it('reads blocks in document order, each closed only by its own end tag', async () => {
    expect(await textOf('<style>/* <script> */</style><p>Visible</p>')).toBe('Visible');
    expect(await textOf('<script>const css = "<style>";</script><p>Visible</p>')).toBe('Visible');
  });

  it('keeps a plain-text page whole, tag-like words included', async () => {
    expect(await textOf('Put overrides in a <style> block.\n\nSection 2: pricing is $10.', 'text/plain; charset=utf-8')).toBe(
      'Put overrides in a <style> block. Section 2: pricing is $10.',
    );
  });

  it('drops an unclosed script to the end of the page, as a browser does', async () => {
    expect(await textOf('<p>Shown</p><script>never(); "closed"')).toBe('Shown');
  });

  it('keeps tags that only start like script or style', async () => {
    expect(pageText('<scripting>a</scripting><styles>b</styles>')).toBe('a b');
  });

  // Each "<script" used to rescan to the end of the page: 16 KB of these took seconds.
  it.each([
    ['unclosed end tags', (n: number) => '<script</script '.repeat(n)],
    ['unclosed scripts', (n: number) => '<script>'.repeat(n)],
    ['many short scripts', (n: number) => '<script>x</script>'.repeat(n)],
  ])('extracts text in linear time from %s', (_name, input) => {
    expectLinearTime((n) => {
      const html = input(n);
      return () => pageText(html);
    }, 200);
  });

  // "&amp;lt;" is the text "&lt;": decoding &amp; before &lt; made it "<".
  it('decodes entities once, so the text reads as the page shows it', async () => {
    expect(await textOf('<p>Write &amp;lt;div&amp;gt; for &lt;div&gt; &amp; &quot;q&quot; it&#39;s&nbsp;x</p>')).toBe('Write &lt;div&gt; for <div> & "q" it\'s x');
  });
});
