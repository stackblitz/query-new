import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { expectLinearTime } from '@/test-utils/timing';
import { markdownToBlocks, paperToMarkdown } from './markdown';
import type { PMNode } from './types';
import { docFromUpdate, docToJSON, fragmentOf, jsonToUpdate, paperSchema, plainText } from './ydoc';

const roundTrip = (markdown: string) => docToJSON(docFromUpdate(jsonToUpdate({ type: 'doc', content: markdownToBlocks(markdown) })));

describe('paper Markdown', () => {
  it('turns a chat answer\'s folded SQL into a toggle, not literal tags', () => {
    const blocks = markdownToBlocks('Intro.\n\n<details><summary>View SQL Query</summary>\n\n```sql\nselect 1\n```\n\n</details>\n\nAfter.');
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'details', 'paragraph']);
    const [summary, content] = blocks[1].content!;
    expect(summary.content?.[0].text).toBe('View SQL Query');
    expect(content.content?.map((b) => b.type)).toEqual(['codeBlock']);
    // It survives the Yjs round trip and exports back to the same shape.
    const md = paperToMarkdown(roundTrip('<details><summary>Method</summary>\n\nWe used **ARR**.\n\n</details>'));
    expect(md).toBe('<details>\n<summary>Method</summary>\n\nWe used **ARR**.\n\n</details>');
  });

  // One pass of tag stripping leaves "<script>" of "<<b>script>"; a literal "<" arrives as "&lt;".
  it('leaves no tag-like text in a toggle summary, and keeps an escaped "<"', () => {
    const summaryOf = (html: string) => markdownToBlocks(`<details><summary>${html}</summary>\n\nBody.\n\n</details>`)[0].content![0].content?.[0].text;
    expect(summaryOf('<<b>script>alert(1)<</b>/script>')).toBe('script>alert(1)/script>');
    expect(summaryOf('Rows &lt; 10 &amp; <i>fast</i>')).toBe('Rows < 10 & fast');
    expect(summaryOf('<<scriptx')).toBe('scriptx');
    expect(summaryOf('a < b <c> d > e')).toBe('a < b  d > e');
  });

  it.each([
    ['deeply nested', (n: number) => `${'<1'.repeat(n)}${'>'.repeat(n)}`],
    ['a long run of "<" before text', (n: number) => `${'<'.repeat(n)} x`],
    ['a long run of "<" before a tag start', (n: number) => `${'<'.repeat(n)}x`],
  ])('strips tags from a %s summary in linear time', (_name, summary) => {
    expectLinearTime((n) => {
      const md = `<details><summary>${summary(n)}</summary>\n\nBody.\n\n</details>`;
      return () => markdownToBlocks(md);
    }, 200);
  });

  // escapeText writes "<" as is, so a summary's comparison comes back through stripTags on every round trip.
  it('keeps a "<" that starts no tag in a toggle summary, through a round trip', () => {
    for (const summary of ['p < 0.05', 'amount <= 100', "status <> 'void'", 'Revenue < $1M']) {
      const md = paperToMarkdown(roundTrip(`<details><summary>${summary}</summary>\n\nBody.\n\n</details>`));
      expect(md).toBe(`<details>\n<summary>${summary}</summary>\n\nBody.\n\n</details>`);
      expect(markdownToBlocks(md)[0].content![0].content?.[0].text).toBe(summary);
    }
  });

  // Code takes no other mark: a paste of it with one failed check() and landed as raw Markdown, and the server stored it.
  it('gives inline code its code mark alone, inside bold or a link', () => {
    const marksOf = (md: string) => markdownToBlocks(md)[0].content!.find((t) => t.text === 'x')!.marks;
    expect(marksOf('**`x`**')).toEqual([{ type: 'code' }]);
    expect(marksOf('[`x`](https://example.com)')).toEqual([{ type: 'code' }]);
    expect(() => paperSchema().nodeFromJSON({ type: 'doc', content: markdownToBlocks('A **`x`** and [`x`](https://example.com).') }).check()).not.toThrow();
  });

  it('keeps the text of other HTML and drops the tags', () => {
    expect(markdownToBlocks('<div align="center"><b>Note</b></div>')).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'Note' }] }]);
  });

  // "&amp;lt;" is the text "&lt;": decoding &amp; before &lt; made it "<".
  it('decodes the entities in HTML text once', () => {
    expect(markdownToBlocks('<div>&amp;lt;b&amp;gt; is &lt;b&gt;, a&amp;b&nbsp;c</div>')).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: '&lt;b&gt; is <b>, a&b c' }] }]);
  });

  // Text escapes its own pipes; escaping them again wrote "a\\|b", which split the cell.
  it('keeps a table cell whole when its text or code holds a pipe or a backslash', () => {
    const cells: PMNode[][] = [[{ type: 'text', text: 'a|b' }], [{ type: 'text', text: 'a\\|b' }], [{ type: 'text', text: 'C:\\' }], [{ type: 'text', text: 'x|y', marks: [{ type: 'code' }] }], [{ type: 'text', text: 'plain' }]];
    const row = (content: PMNode[][]) => ({ type: 'tableRow', content: content.map((c) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: c }] })) });
    const doc = { type: 'doc', content: [{ type: 'table', content: [row(cells.map((_, i) => [{ type: 'text', text: `h${i}` }])), row(cells)] }] };
    const [table] = markdownToBlocks(paperToMarkdown(doc));
    expect(table.content![1].content!.map((cell) => cell.content![0].content)).toEqual(cells);
  });

  it('right-aligns figure columns and keeps declared alignment', () => {
    const [table] = markdownToBlocks('| Campaign | ARR | Share |\n| :---: | --- | --- |\n| Brand | $1,234 | 12.5% |\n| Search | $980.20 | (3%) |');
    const aligns = table.content![1].content!.map((c) => c.attrs?.align ?? null);
    expect(aligns).toEqual(['center', 'right', 'right']);
    expect(paperToMarkdown(roundTrip('| a | n |\n| --- | --- |\n| x | 2.1M |'))).toContain('| --- | ---: |');
  });

  it("pads a table's short rows to the header's width and cuts long ones, as GitHub draws them", () => {
    const head = '| Metric | Q1 | Q2 |\n| --- | :---: | --- |\n| Revenue | 10 | 12 |\n';
    const rows = (markdown: string) => markdownToBlocks(markdown)[0].content!.map((row) => row.content!.map((cell) => plainText(cell)));
    expect(rows(`${head}| Total |`)).toEqual([['Metric', 'Q1', 'Q2'], ['Revenue', '10', '12'], ['Total', '', '']]);
    // Two short rows at the end: each keeps its text in the first column.
    expect(rows(`${head}| Total |\n| Source: finance |`).slice(2)).toEqual([['Total', '', ''], ['Source: finance', '', '']]);
    // An unescaped | makes a cell too many: it is cut, and adds no column to the other rows.
    const ragged = rows(`${head}| Paid|Organic | 4 | 5 |\n| Total |`);
    expect(ragged).toEqual([['Metric', 'Q1', 'Q2'], ['Revenue', '10', '12'], ['Paid', 'Organic', '4'], ['Total', '', '']]);
    expect(ragged.every((row) => row.length === ragged[0].length)).toBe(true);
    // An added cell is what an empty Markdown cell is: its row's type, its column's alignment, one empty paragraph.
    expect(markdownToBlocks(`${head}| Total |`)[0].content![2].content).toEqual([
      { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Total' }] }] },
      { type: 'tableCell', attrs: { align: 'center' }, content: [{ type: 'paragraph' }] },
      { type: 'tableCell', attrs: { align: 'right' }, content: [{ type: 'paragraph' }] },
    ]);
    expect(paperToMarkdown(roundTrip(`${head}| Total |`))).toBe('| Metric | Q1 | Q2 |\n| --- | :---: | ---: |\n| Revenue | 10 | 12 |\n| Total |  |  |');
  });

  it('reads an emoji quote or a GitHub alert as a callout', () => {
    expect(markdownToBlocks('> 💡 ARR is net of refunds.')[0]).toMatchObject({ type: 'callout', attrs: { emoji: '💡' }, content: [{ type: 'paragraph', content: [{ text: 'ARR is net of refunds.' }] }] });
    expect(markdownToBlocks('> [!WARNING]\n> Data before May is partial.')[0]).toMatchObject({ type: 'callout', attrs: { emoji: '⚠️' }, content: [{ content: [{ text: 'Data before May is partial.' }] }] });
    expect(markdownToBlocks('> Just a quote.')[0].type).toBe('blockquote');
  });

  it('keeps the code, tables and quotes inside a quote, which the schema takes', () => {
    const types = (md: string) => roundTrip(md).content?.map((b) => [b.type, ...(b.content ?? []).map((c) => c.type)].join(':'));
    expect(types('> ```sql\n> SELECT 1\n> ```')).toEqual(['blockquote:codeBlock', 'paragraph']);
    expect(types('> > nested quote')).toEqual(['blockquote:blockquote', 'paragraph']);
    expect(types('> | a |\n> | --- |\n> | 1 |')).toEqual(['blockquote:table', 'paragraph']);
    expect(types('> Revenue rose.\n>\n> ```sql\n> SELECT 1\n> ```')).toEqual(['blockquote:paragraph:codeBlock', 'paragraph']);
    // A callout holds paragraphs: its code follows it.
    expect(types('> 💡 Revenue rose.\n>\n> ```sql\n> SELECT 1\n> ```')).toEqual(['callout:paragraph', 'codeBlock:text', 'paragraph']);
  });
});

describe('paper Markdown images and data blocks', () => {
  const ASSET = '3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d';

  it('keeps an asset:<uuid> image and turns any other image URL into a link', () => {
    expect(markdownToBlocks(`![chart](asset:${ASSET})`)).toEqual([{ type: 'image', attrs: { src: null, assetId: ASSET, alt: 'chart' } }]);
    expect(markdownToBlocks('![x](https://attacker.example/p.png?d=SECRET)')).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'https://attacker.example/p.png?d=SECRET' } }] }] },
    ]);
    expect(markdownToBlocks('![](https://attacker.example/p.png)')[0].content?.[0].text).toBe('https://attacker.example/p.png');
  });

  // An image a text block can't hold was dropped, and the insert reported ok.
  it('places an image inside a line of text, a link or a table cell after its text, not dropped', () => {
    const image = { type: 'image', attrs: { src: null, assetId: ASSET, alt: 'chart' } };
    expect(markdownToBlocks(`Here is the chart: ![chart](asset:${ASSET})`)).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'Here is the chart: ' }] }, image]);
    expect(markdownToBlocks(`[![chart](asset:${ASSET})](https://example.com) Q3`)).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: ' Q3' }] }, image]);
    expect(markdownToBlocks(`![chart](asset:${ASSET}) ![chart](asset:${ASSET})`)).toEqual([image, image]);
    // A heading that held only the image isn't left empty above it; one with text keeps it.
    expect(markdownToBlocks(`# ![chart](asset:${ASSET})`)).toEqual([image]);
    expect(markdownToBlocks(`## Q3 ![chart](asset:${ASSET})`)).toEqual([{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Q3 ' }] }, image]);
    const [table] = markdownToBlocks(`| Figure | Note |\n| --- | --- |\n| ![chart](asset:${ASSET}) | ARR |`);
    expect(table.content![1].content![0].content).toEqual([image]);
    // Any other image URL stays a link, in the text.
    expect(markdownToBlocks('See ![x](https://example.com/p.png).')[0].content).toEqual([
      { type: 'text', text: 'See ' },
      { type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'https://example.com/p.png' } }] },
      { type: 'text', text: '.' },
    ]);
  });

  it('refuses an asset: id that is not a uuid', () => {
    const blocks = markdownToBlocks('![x](asset:../../../auth/signout?x=1)');
    expect(blocks).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }]);
    expect(JSON.stringify(blocks)).not.toContain('signout');
  });

  it('serializes malformed data block payloads without throwing', () => {
    const payloads: Array<[unknown, unknown]> = [
      ['story', { kind: 'kpis' }],
      ['story', { kind: 'table', table: { columns: 'a' } }],
      ['story', { kind: 'slide', headline: 'h', visual: { type: 'kpis' }, notes: null }],
      ['story', 'text'],
      ['chart', { type: 'bar', data: 'rows' }],
      ['chart', 7],
      ['table', { columns: null, rows: [] }],
      ['table', []],
      ['nonsense', { anything: true }],
    ];
    for (const [kind, payload] of payloads) {
      const doc = { type: 'doc', content: [{ type: 'dataBlock', attrs: { kind, payload, sql: 'select 1' } }] };
      expect(paperToMarkdown(doc)).toContain('_[unreadable block]_');
    }
  });

  // Only the pipe was escaped, so a value's own "\\|" became "\\\\|": an escaped backslash, then a cell break.
  it('escapes the backslashes in a data cell so its pipes stay in it', () => {
    const values = ['a\\|b', 'C:\\temp\\', 'x|y', 'plain'];
    const columns = values.map((_, i) => `c${i}`);
    const payload = { columns, rows: [Object.fromEntries(columns.map((c, i) => [c, values[i]]))], rowCount: 1 };
    const [table] = markdownToBlocks(paperToMarkdown({ type: 'doc', content: [{ type: 'dataBlock', attrs: { kind: 'table', payload } }] }));
    expect(table.content![1].content!.map((cell) => cell.content![0].content![0].text)).toEqual(values);
  });

  it('still serializes a well-formed story block', () => {
    const doc = { type: 'doc', content: [{ type: 'dataBlock', attrs: { kind: 'story', payload: { kind: 'kpis', tiles: [{ label: 'ARR', value: 12 }] } } }] };
    expect(paperToMarkdown(doc)).toBe('- **ARR**: 12');
  });
});

describe('paper Markdown from raw Yjs attributes', () => {
  /** A one-block document written straight into Yjs, as an editor's /sync update could: any attribute, unchecked. */
  function rawDoc(type: string, attrs: Record<string, unknown>, child: () => Y.XmlElement | Y.XmlText = () => new Y.XmlText('Revenue')): Y.Doc {
    const src = new Y.Doc();
    const el = new Y.XmlElement(type);
    fragmentOf(src).insert(0, [el]);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as string);
    el.insert(0, [child()]);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(src));
    return doc;
  }
  const listItem = () => {
    const item = new Y.XmlElement('listItem');
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('Revenue')]);
    item.insert(0, [p]);
    return item;
  };

  it.each([-1, 0, 2.5, 1e9, '2', null, { toString: 1 }])('reads a heading of level %j as the editor draws it', (level) => {
    const json = docToJSON(rawDoc('heading', { level }));
    expect(json.content?.[0].attrs?.level).toBe(1);
    expect(paperToMarkdown(json)).toBe('# Revenue');
  });

  it('keeps a heading level the editor has', () => {
    expect(paperToMarkdown(docToJSON(rawDoc('heading', { level: 3 })))).toBe('### Revenue');
  });

  it.each([-3, 1.5, 'abc', 1e300, { valueOf: 1, toString: 1 }])('numbers an ordered list starting at %j from 1', (start) => {
    const json = docToJSON(rawDoc('orderedList', { start }, listItem));
    expect(json.content?.[0].attrs?.start).toBe(1);
    expect(paperToMarkdown(json)).toBe('1. Revenue');
  });

  it("serializes raw attributes String() throws on, and a heading level docToJSON didn't see", () => {
    const evil = { toString: 1, valueOf: 1 };
    expect(paperToMarkdown(docToJSON(rawDoc('codeBlock', { language: evil }, () => new Y.XmlText('select 1'))))).toBe('```\nselect 1\n```');
    // JSON stored or built elsewhere, not read through docToJSON.
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { id: evil, level: -1 }, content: [{ type: 'text', text: 'A' }] },
        { type: 'heading', attrs: { level: 1e9 }, content: [{ type: 'text', text: 'B' }] },
        { type: 'orderedList', attrs: { start: evil }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'C' }] }] }] },
        { type: 'callout', attrs: { emoji: evil }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'D', marks: [{ type: 'link', attrs: { href: evil } }, { type: 'comment', attrs: { threadId: evil } }] }] }] },
        { type: 'image', attrs: { assetId: evil, src: evil, alt: evil, caption: evil } },
        { type: 'dataBlock', attrs: { kind: 'table', title: evil, sql: evil, payload: { columns: ['a'], rows: [{ a: evil }], rowCount: 1 } } },
      ],
    };
    const md = paperToMarkdown(doc, { blockIds: true, annotations: true, assetUrl: (id) => `/a/${id}` });
    expect(md.split('\n\n').slice(0, 3)).toEqual(['[#] # A', '# B', '1. C']);
    expect(md).toContain('[[[D]()]]^');
    expect(md).toContain('| a |\n| --- |\n|  |');
  });
});
