import { describe, expect, it, vi } from 'vitest';
import { currentOrg } from '@/lib/db/org-context';
import { EXPORT_PAGE_SIZE, MAX_CONCURRENT_EXPORTS, orgExportRecords, orgExportStream, paperContent, tryLockOrgExport, type OrgExportFileLimits, type OrgExportRecord } from './export';

const pool = vi.hoisted(() => ({ locked: true, released: 0 }));
/**
 * A db whose queries answer by table: `rows` for a page (one page, whatever
 * the filter), `files` in turn for a file's read (a select of size and
 * bytes; undefined is a row gone). `fileReads` lists the tables read for files.
 */
const fake = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>[]>,
  files: {} as Record<string, ({ size: number | null; bytes: string | Buffer | null } | undefined)[]>,
  fileReads: [] as string[],
}));
vi.mock('@/lib/db', async () => {
  const { getTableName } = await import('drizzle-orm');
  type Table = Parameters<typeof getTableName>[0];
  return {
    db: {
      select: (columns?: Record<string, unknown>) => {
        let table = '';
        const query = {
          from: (t: Table) => ((table = getTableName(t)), query),
          innerJoin: () => query,
          where: () => query,
          orderBy: () => query,
          limit: async () => {
            // Only the columns asked for, as a select of them returns.
            if (!columns) return fake.rows[table] ?? [];
            if (!('bytes' in columns && 'size' in columns)) return (fake.rows[table] ?? []).map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key in columns)));
            fake.fileReads.push(table);
            const file = fake.files[table]?.shift();
            return file ? [file] : [];
          },
        };
        return query;
      },
    },
    getLockPool: () => ({
    connect: async () => ({
      query: async (text: string) => ({ rows: [{ locked: text.includes('pg_try_advisory_lock') ? pool.locked : true }] }),
      release: () => void pool.released++,
    }),
  }),
  };
});
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: async () => null }));
vi.mock('@/lib/org-config/secrets', () => ({ listOrgSecretNames: async () => [] }));
vi.mock('@/lib/warehouse/connections', () => ({ listPortableConnections: async () => [] }));

const readPaperJSON = vi.hoisted(() => vi.fn());
vi.mock('@/lib/paper/sync', () => ({ readPaperJSON }));

const ORG = '11111111-1111-1111-1111-111111111111';

describe('paperContent', () => {
  it("exports a paper it can't read without its content, rather than failing the whole export", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    readPaperJSON.mockRejectedValueOnce(new Error('Method unimplemented'));
    expect(await paperContent('p1', ORG)).toEqual({ content: null, markdown: '' });
    readPaperJSON.mockResolvedValueOnce({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Revenue' }] }] });
    expect(await paperContent('p2', ORG)).toMatchObject({ markdown: 'Revenue' });
    warn.mockRestore();
  });
});

async function* recordsOf(list: OrgExportRecord[], scopes: unknown[] = []): AsyncGenerator<OrgExportRecord> {
  for (const record of list) {
    scopes.push(currentOrg());
    yield record;
  }
}

const manifest: OrgExportRecord = { type: 'manifest', data: { format: 'query-new-org-export' } };
const sessions = (n: number): OrgExportRecord[] => Array.from({ length: n }, (_, i) => ({ type: 'session', data: { id: `s${i}` } }));

async function readLines(stream: ReadableStream<Uint8Array>): Promise<OrgExportRecord[]> {
  const text = await new Response(stream).text();
  expect(text.endsWith('\n')).toBe(true);
  return text.trimEnd().split('\n').map((line) => JSON.parse(line));
}

describe('orgExportStream', () => {
  it('writes one JSON record per line, manifest first, then an end record with the counts', async () => {
    const onClose = vi.fn();
    const lines = await readLines(orgExportStream({ orgId: ORG, records: recordsOf([manifest, ...sessions(2), { type: 'message', data: { id: 'm1' } }]), onClose }));
    expect(lines.map((l) => l.type)).toEqual(['manifest', 'session', 'session', 'message', 'end']);
    expect(lines.at(-1)).toEqual({ type: 'end', data: { counts: { manifest: 1, session: 2, message: 1 }, truncated: false } });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ summary: { counts: { manifest: 1, session: 2, message: 1 }, truncated: false } });
  });

  it('reads every record in the org scope, though the stream is read outside it', async () => {
    const scopes: unknown[] = [];
    await readLines(orgExportStream({ orgId: ORG, records: recordsOf([manifest, ...sessions(EXPORT_PAGE_SIZE + 3)], scopes), onClose: () => {} }));
    expect(scopes).toHaveLength(EXPORT_PAGE_SIZE + 4);
    expect(new Set(scopes.map((s) => JSON.stringify(s)))).toEqual(new Set([JSON.stringify({ orgId: ORG })]));
  });

  it('stops at the cap with truncated: true, and stops reading the records', async () => {
    const records = recordsOf([manifest, ...sessions(5)]);
    const lines = await readLines(orgExportStream({ orgId: ORG, records, cap: 3, onClose: () => {} }));
    expect(lines.map((l) => l.type)).toEqual(['manifest', 'session', 'session', 'session', 'end']);
    expect(lines.at(-1)?.data).toEqual({ counts: { manifest: 1, session: 3 }, truncated: true });
    expect(await records.next()).toEqual({ done: true, value: undefined });
  });

  it('is not truncated when the records end exactly at the cap', async () => {
    const lines = await readLines(orgExportStream({ orgId: ORG, records: recordsOf([manifest, ...sessions(3)]), cap: 3, onClose: () => {} }));
    expect(lines.at(-1)?.data).toEqual({ counts: { manifest: 1, session: 3 }, truncated: false });
  });

  it('fails the stream when a read fails, without an end record, and reports the error once', async () => {
    const onClose = vi.fn();
    async function* failing(): AsyncGenerator<OrgExportRecord> {
      yield manifest;
      throw new Error('db down');
    }
    await expect(new Response(orgExportStream({ orgId: ORG, records: failing(), onClose })).text()).rejects.toThrow('db down');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose.mock.calls[0][0].error).toEqual(new Error('db down'));
  });

  it('reports a reader that cancels, and closes the records', async () => {
    const onClose = vi.fn();
    const records = recordsOf([manifest, ...sessions(EXPORT_PAGE_SIZE * 3)]);
    const reader = orgExportStream({ orgId: ORG, records, onClose }).getReader();
    await reader.read();
    await reader.cancel('gone');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose.mock.calls[0][0].error).toBe('gone');
    expect(await records.next()).toEqual({ done: true, value: undefined });
  });

  it('fails a pull past the deadline', async () => {
    const onClose = vi.fn();
    let t = 0;
    const reader = orgExportStream({ orgId: ORG, records: recordsOf([manifest, ...sessions(EXPORT_PAGE_SIZE * 3)]), onClose, maxMs: 1000, now: () => t }).getReader();
    await reader.read();
    t = 1001;
    await expect(reader.read()).rejects.toThrow('still running after 1000 ms');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ends a stream nobody reads at the deadline, so its lock is released', async () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      // The stream fills its queue with one pull on its own; nothing reads it after.
      orgExportStream({ orgId: ORG, records: recordsOf([manifest, ...sessions(EXPORT_PAGE_SIZE * 3)]), onClose, maxMs: 1000 });
      await vi.advanceTimersByTimeAsync(1001);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(String(onClose.mock.calls[0][0].error)).toContain('still running after 1000 ms');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('orgExportStream with files', () => {
  const withFiles: OrgExportRecord[] = [
    manifest,
    { type: 'custom_font', data: { id: 'f1', data: 'Rk9OVA==' }, file: { bytes: 4 } },
    { type: 'brand_asset', data: { id: 'b1', fileSkipped: 'too_large' }, file: { skipped: 'too_large' } },
    { type: 'deck_asset', data: { id: 'a1', data: 'SU1H' }, file: { bytes: 3 } },
  ];

  it("counts the records' files in end, and writes only their type and data", async () => {
    const onClose = vi.fn();
    const lines = await readLines(orgExportStream({ orgId: ORG, records: recordsOf(withFiles), files: true, onClose }));
    for (const line of lines) expect(Object.keys(line)).toEqual(['type', 'data']);
    const files = { included: 2, bytes: 7, skipped: { too_large: 1 } };
    expect(lines.at(-1)?.data).toEqual({ counts: { manifest: 1, custom_font: 1, brand_asset: 1, deck_asset: 1 }, truncated: false, files });
    expect(onClose.mock.calls[0][0].summary.files).toEqual(files);
  });

  it('counts only the files written before the cap', async () => {
    const lines = await readLines(orgExportStream({ orgId: ORG, records: recordsOf(withFiles), files: true, cap: 2, onClose: () => {} }));
    expect(lines.at(-1)?.data).toEqual({ counts: { manifest: 1, custom_font: 1, brand_asset: 1 }, truncated: true, files: { included: 1, bytes: 4, skipped: { too_large: 1 } } });
  });

  it('has no files count without the option', async () => {
    const lines = await readLines(orgExportStream({ orgId: ORG, records: recordsOf(withFiles), onClose: () => {} }));
    expect(lines.at(-1)?.data).toEqual({ counts: { manifest: 1, custom_font: 1, brand_asset: 1, deck_asset: 1 }, truncated: false });
  });
});

describe("orgExportRecords: uploaded files' bytes", () => {
  const COLORS = { ink: '#000', muted: '#111', faint: '#222', accent: '#333', warm: '#444', rule: '#555', background: '#fff' };
  const described = { mediaType: 'image/png' };
  // As the page queries return them: without the bytes.
  const seed = () => {
    fake.fileReads = [];
    fake.rows = {
      organizations: [{ id: ORG, slug: 'acme', name: 'Acme', createdAt: '2026-01-01T00:00:00.000Z' }],
      decks: [{ id: 'd1', title: 'Deck', theme: { colors: COLORS, fontStack: 'sans', logo: described } }],
      deck_slides: [{ id: 's1', deckId: 'd1', type: 'image', assetId: 'a1' }],
      deck_assets: [{ id: 'a1', deckId: 'd1', mediaType: 'image/png', caption: 'Revenue' }],
      deck_themes: [{ id: 't1', name: 'Brand', theme: { colors: COLORS, fontStack: 'sans', logo: described } }],
      custom_fonts: [{ id: 'f1', family: 'Faustina', mediaType: 'font/woff2', byteSize: 4 }],
      brand_assets: [{ id: 'b1', kind: 'logo', contentType: 'image/png', sha256: 'abc' }],
    };
  };
  const exportOf = async (files?: OrgExportFileLimits) => {
    const records = files ? orgExportRecords(ORG, new Date('2026-12-02T00:00:00Z'), { files }) : orgExportRecords(ORG, new Date('2026-12-02T00:00:00Z'));
    const lines = await readLines(orgExportStream({ orgId: ORG, records, onClose: () => {}, ...(files ? { files: true } : {}) }));
    return { lines, one: (type: string) => lines.find((l) => l.type === type)!.data as Record<string, unknown> };
  };

  it('reads no file without the option, and writes what it always has', async () => {
    seed();
    const { lines } = await exportOf();
    expect(fake.fileReads).toEqual([]);
    expect(lines).toEqual([
      {
        type: 'manifest',
        data: {
          format: 'query-new-org-export',
          version: 1,
          exportedAt: '2026-12-02T00:00:00.000Z',
          org: fake.rows.organizations[0],
          notes: "Secret values are never exported: `secret` records list names only. Thumbnails and paper images are left out (a paper's `content` names its images by `assetId`), and so are the bytes of deck images, deck theme logos, custom fonts and brand assets: their records describe them. Files uploaded in chat (images and PDFs in a message's `metadata`) are included as stored.",
        },
      },
      { type: 'deck', data: fake.rows.decks[0] },
      { type: 'deck_slide', data: fake.rows.deck_slides[0] },
      { type: 'deck_asset', data: fake.rows.deck_assets[0] },
      { type: 'deck_theme', data: fake.rows.deck_themes[0] },
      { type: 'custom_font', data: fake.rows.custom_fonts[0] },
      { type: 'brand_asset', data: fake.rows.brand_assets[0] },
      { type: 'end', data: { counts: { manifest: 1, deck: 1, deck_slide: 1, deck_asset: 1, deck_theme: 1, custom_font: 1, brand_asset: 1 }, truncated: false } },
    ]);
  });

  it("puts each file's bytes in its record as base64, so an image slide renders from the export alone", async () => {
    seed();
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H' }],
      deck_assets: [{ size: 3, bytes: 'SU1H' }],
      deck_themes: [{ size: 3, bytes: 'VEhN' }],
      custom_fonts: [{ size: 4, bytes: Buffer.from('FONT') }],
      brand_assets: [undefined],
    };
    const { one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(one('manifest').files).toEqual({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(one('manifest').notes).toContain('included as base64');
    const asset = one('deck_asset');
    expect(one('deck_slide').assetId).toBe(asset.id);
    expect(`data:${asset.mediaType};base64,${asset.data}`).toBe('data:image/png;base64,SU1H');
    expect(one('deck').theme).toEqual({ colors: COLORS, fontStack: 'sans', logo: { mediaType: 'image/png', base64: 'TE9H' } });
    expect(one('deck_theme').theme).toEqual({ colors: COLORS, fontStack: 'sans', logo: { mediaType: 'image/png', base64: 'VEhN' } });
    expect(one('custom_font')).toEqual({ ...fake.rows.custom_fonts[0], data: 'Rk9OVA==' });
    // Deleted while the export ran.
    expect(one('brand_asset')).toEqual({ ...fake.rows.brand_assets[0], fileSkipped: 'missing' });
    expect(one('end').files).toEqual({ included: 4, bytes: 13, skipped: { missing: 1 } });
  });

  it('marks a logo removed while the export ran as missing, not as a logo without bytes', async () => {
    seed();
    fake.files = {
      decks: [{ size: null, bytes: null }],
      deck_assets: [{ size: 3, bytes: 'SU1H' }],
      deck_themes: [{ size: 3, bytes: 'VEhN' }],
      custom_fonts: [{ size: 4, bytes: Buffer.from('FONT') }],
      brand_assets: [{ size: 3, bytes: Buffer.from('BRD') }],
    };
    const { one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(one('deck')).toEqual({ ...fake.rows.decks[0], fileSkipped: 'missing' });
    expect(one('end').files).toEqual({ included: 4, bytes: 13, skipped: { missing: 1 } });
  });

  it('leaves out a file over the per-file limit or past the total, and reads no logo a theme lacks', async () => {
    seed();
    fake.rows.deck_themes = [{ id: 't1', name: 'Plain', theme: { colors: COLORS, fontStack: 'sans' } }];
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H' }],
      // Over maxFileBytes: the query withholds the bytes.
      deck_assets: [{ size: 5, bytes: null }],
      // 3 + 4 is past maxTotalBytes; left out even had the bytes come back.
      custom_fonts: [{ size: 4, bytes: Buffer.from('FONT') }],
      brand_assets: [{ size: 3, bytes: Buffer.from('BRD') }],
    };
    const { one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 6 });
    expect(fake.fileReads).toEqual(['decks', 'deck_assets', 'custom_fonts', 'brand_assets']);
    expect(one('deck_asset')).toEqual({ ...fake.rows.deck_assets[0], fileSkipped: 'too_large' });
    expect(one('deck_theme')).toEqual(fake.rows.deck_themes[0]);
    expect(one('custom_font')).toEqual({ ...fake.rows.custom_fonts[0], fileSkipped: 'total_limit' });
    expect(one('brand_asset')).toEqual({ ...fake.rows.brand_assets[0], content: 'QlJE' });
    expect(one('end').files).toEqual({ included: 2, bytes: 6, skipped: { too_large: 1, total_limit: 1 } });
  });

  // A paper's images, and a deck version's images and logo the export doesn't already hold.
  const PAPER = { id: 'p1', orgId: ORG, title: 'Paper' };
  const paperAsset = (id: string) => ({ id, paperId: 'p1', orgId: ORG, contentType: 'image/png', sha256: 'abc', bytes: 3, source: 'upload' });
  const snapAsset = (id: string) => ({ id, media_type: 'image/png', caption: null, alt_text: null, source_note: null });
  const snapshotOf = (assets: string[], logo = described) => ({
    schema_version: 1,
    deck: { title: 'snap', subtitle: null, theme: { colors: COLORS, fontStack: 'sans', logo }, approvedOutline: null, visibility: 'private' },
    slides: assets.map((id) => ({ id: `s-${id}`, type: 'image', config: { schema_version: 1, type: 'image', assetId: id }, asset_id: id })),
    assets: assets.map(snapAsset),
  });
  const seedVersions = () => {
    seed();
    fake.rows.papers = [PAPER];
    fake.rows.paper_assets = [paperAsset('i1'), paperAsset('i2')];
    // v1 has the deck's current image a1 and a0, since replaced, under the deck's logo; v2 has a0 again,
    // a9 and an older logo.
    fake.rows.deck_versions = [
      { id: 'v1', deckId: 'd1', versionNumber: 1, snapshot: snapshotOf(['a1', 'a0']), logoMd5: 'md5-current' },
      { id: 'v2', deckId: 'd1', versionNumber: 2, snapshot: snapshotOf(['a0', 'a9']), logoMd5: 'md5-old' },
    ];
  };

  it("adds no paper images and leaves a version's snapshot as it was without the option", async () => {
    seedVersions();
    const { lines, one } = await exportOf();
    expect(fake.fileReads).toEqual([]);
    expect(lines.some((l) => l.type === 'paper_asset' || l.type === 'deck_version_asset')).toBe(false);
    expect(lines.filter((l) => l.type === 'deck_version').map((l) => l.data)).toEqual(fake.rows.deck_versions.map(({ logoMd5: _, ...v }) => v));
    expect(one('end')).not.toHaveProperty('files');
  });

  it("includes a paper's images, so an image its content names renders from the export alone", async () => {
    seedVersions();
    readPaperJSON.mockResolvedValueOnce({ type: 'doc', content: [{ type: 'image', attrs: { assetId: 'i1' } }] });
    fake.files = { paper_assets: [{ size: 3, bytes: Buffer.from('IMG') }, { size: 5, bytes: null }], decks: [{ size: 3, bytes: 'TE9H', md5: 'md5-current' } as never] };
    const { lines, one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(lines.map((l) => l.type).slice(0, 4)).toEqual(['manifest', 'paper', 'paper_asset', 'paper_asset']);
    const { content } = one('paper') as { content: { content: { attrs: { assetId: string } }[] } };
    const image = lines.find((l) => l.type === 'paper_asset' && (l.data as { id: string }).id === content.content[0].attrs.assetId)!.data as Record<string, unknown>;
    expect(image).toEqual({ ...paperAsset('i1'), content: Buffer.from('IMG').toString('base64') });
    expect(lines[3].data).toEqual({ ...paperAsset('i2'), fileSkipped: 'too_large' });
    expect(one('manifest').notes).toContain("paper images (a `paper_asset`'s `content`");
  });

  const versionAssets = (lines: OrgExportRecord[]) => lines.filter((l) => l.type === 'deck_version_asset').map((l) => l.data as Record<string, unknown>);
  const snapshots = (lines: OrgExportRecord[]) => lines.filter((l) => l.type === 'deck_version').map((l) => (l.data as { snapshot: ReturnType<typeof snapshotOf> }).snapshot);

  it("writes a version's images the export doesn't hold as their own records, each once, and its logo in its snapshot, so it can be restored", async () => {
    seedVersions();
    fake.rows.papers = [];
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H', md5: 'md5-current' } as never],
      deck_assets: [{ size: 3, bytes: 'QTE=' }],
      // v1's a0; v2's logo and a9 (too large).
      deck_versions: [{ size: 3, bytes: 'QTA=' }, { size: 3, bytes: 'T0xE' }, { size: 9, bytes: null }],
    };
    const { lines, one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(fake.fileReads).toEqual(['decks', 'deck_assets', 'deck_versions', 'deck_versions', 'deck_versions', 'deck_themes', 'custom_fonts', 'brand_assets']);
    // Each version, then the images only it holds.
    expect(lines.filter((l) => l.type.startsWith('deck_version')).map((l) => l.type)).toEqual(['deck_version', 'deck_version_asset', 'deck_version', 'deck_version_asset']);
    const [v1, v2] = snapshots(lines);
    // No image bytes in a snapshot; the deck's current image and logo are in its deck and deck_asset records, not repeated.
    expect(v1).toEqual(snapshotOf(['a1', 'a0']));
    expect(v2.assets).toEqual([snapAsset('a0'), snapAsset('a9')]);
    expect(v2.deck.theme.logo).toEqual({ ...described, base64: 'T0xE' });
    expect(versionAssets(lines)).toEqual([
      { id: 'a0', deckId: 'd1', deckVersionId: 'v1', data: 'QTA=' },
      { id: 'a9', deckId: 'd1', deckVersionId: 'v2', fileSkipped: 'too_large' },
    ]);
    // Every image v1's slides name has its bytes in the export.
    const bytesOf = (id: string) => (one('deck_asset').id === id ? one('deck_asset').data : versionAssets(lines).find((a) => a.id === id)?.data);
    expect(v1.slides.map((s) => bytesOf(s.asset_id))).toEqual(['QTE=', 'QTA=']);
    expect(lines.filter((l) => l.type === 'deck_version').every((l) => !('logoMd5' in (l.data as object)))).toBe(true);
    // The saved theme's logo, the font and the brand asset have no file queued here: missing.
    expect(one('end').files).toEqual({ included: 4, bytes: 12, skipped: { too_large: 1, missing: 3 } });
  });

  it('reads and counts an image too large once per deck, not again in each version that has it', async () => {
    seedVersions();
    fake.rows.papers = [];
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H', md5: 'md5-current' } as never],
      // a1, v1's own image, is too large in the deck_asset: v1 doesn't try it.
      deck_assets: [{ size: 9, bytes: null }],
      // v1's a0 (too large: v2 doesn't try it), v2's logo and a9.
      deck_versions: [{ size: 9, bytes: null }, { size: 3, bytes: 'T0xE' }, { size: 3, bytes: 'QTk=' }],
    };
    const { lines, one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(fake.fileReads.filter((t) => t.startsWith('deck_'))).toEqual(['deck_assets', 'deck_versions', 'deck_versions', 'deck_versions', 'deck_themes']);
    expect(one('deck_asset')).toEqual({ ...fake.rows.deck_assets[0], fileSkipped: 'too_large' });
    expect(versionAssets(lines)).toEqual([
      { id: 'a0', deckId: 'd1', deckVersionId: 'v1', fileSkipped: 'too_large' },
      { id: 'a9', deckId: 'd1', deckVersionId: 'v2', data: 'QTk=' },
    ]);
    expect(one('end').files).toEqual({ included: 3, bytes: 9, skipped: { too_large: 2, missing: 3 } });
  });

  it("tries a version's logo when the deck's was left out, but not an image past the total in the deck's own record", async () => {
    seedVersions();
    fake.rows.papers = [];
    fake.rows.deck_versions = [fake.rows.deck_versions[0]];
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H', md5: 'md5-current' } as never],
      deck_assets: [{ size: 3, bytes: 'QTE=' }],
      // v1's logo, then a0.
      deck_versions: [{ size: 3, bytes: 'TE9H' }, { size: 3, bytes: 'QTA=' }],
      custom_fonts: [{ size: 1, bytes: Buffer.from('F') }],
      brand_assets: [{ size: 1, bytes: Buffer.from('B') }],
    };
    // The total leaves the deck's logo and image out (3 + 3 > 2): the version tries its logo; a1's copy would not fit either.
    const { lines, one } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 2 });
    expect(fake.fileReads).toEqual(['decks', 'deck_assets', 'deck_versions', 'deck_versions', 'deck_themes', 'custom_fonts', 'brand_assets']);
    const [v1] = snapshots(lines);
    expect(v1.deck.theme.logo).toEqual({ ...described, fileSkipped: 'total_limit' });
    expect(versionAssets(lines)).toEqual([{ id: 'a0', deckId: 'd1', deckVersionId: 'v1', fileSkipped: 'total_limit' }]);
    expect(one('end').files).toEqual({ included: 2, bytes: 2, skipped: { total_limit: 4, missing: 1 } });
  });

  it("tries a version's copy of an image whose deck_asset went missing", async () => {
    seedVersions();
    fake.rows.papers = [];
    fake.rows.deck_versions = [fake.rows.deck_versions[0]];
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H', md5: 'md5-current' } as never],
      deck_assets: [undefined],
      deck_versions: [{ size: 3, bytes: 'QTE=' }, { size: 3, bytes: 'QTA=' }],
    };
    const { lines } = await exportOf({ maxFileBytes: 4, maxTotalBytes: 100 });
    expect(versionAssets(lines)).toEqual([
      { id: 'a1', deckId: 'd1', deckVersionId: 'v1', data: 'QTE=' },
      { id: 'a0', deckId: 'd1', deckVersionId: 'v1', data: 'QTA=' },
    ]);
  });

  it("holds one of a version's files at a time: each image is read only after the record before it is out", async () => {
    seedVersions();
    fake.rows.papers = [];
    fake.rows.deck_versions = [{ id: 'v1', deckId: 'd1', versionNumber: 1, snapshot: snapshotOf(['a2', 'a3', 'a4']), logoMd5: 'md5-current' }];
    fake.files = {
      decks: [{ size: 3, bytes: 'TE9H', md5: 'md5-current' } as never],
      deck_assets: [{ size: 3, bytes: 'QTE=' }],
      deck_versions: [{ size: 3, bytes: 'QTI=' }, { size: 3, bytes: 'QTM=' }, { size: 3, bytes: 'QTQ=' }],
    };
    const seen: [string, number, number][] = [];
    for await (const record of orgExportRecords(ORG, new Date('2026-12-02T00:00:00Z'), { files: { maxFileBytes: 4, maxTotalBytes: 100 } })) {
      if (!record.type.startsWith('deck_version')) continue;
      const files = JSON.stringify(record.data).match(/"Q[A-Za-z0-9]{2}="/g)?.length ?? 0;
      seen.push([record.type, fake.fileReads.filter((t) => t === 'deck_versions').length, files]);
    }
    // [type, version reads so far, files in the record]
    expect(seen).toEqual([
      ['deck_version', 0, 0],
      ['deck_version_asset', 1, 1],
      ['deck_version_asset', 2, 1],
      ['deck_version_asset', 3, 1],
    ]);
  });
});

describe('tryLockOrgExport', () => {
  it(`streams at most ${MAX_CONCURRENT_EXPORTS} exports per process, whatever the org, and frees a slot on release`, async () => {
    const locks = [];
    for (let i = 0; i < MAX_CONCURRENT_EXPORTS; i++) locks.push(await tryLockOrgExport(`org-${i}`));
    expect(locks.every((l) => typeof l === 'object')).toBe(true);
    expect(await tryLockOrgExport('org-x')).toBe('server');
    await (locks[0] as { release: () => Promise<void> }).release();
    await (locks[0] as { release: () => Promise<void> }).release();
    const again = await tryLockOrgExport('org-x');
    expect(typeof again).toBe('object');
    expect(await tryLockOrgExport('org-y')).toBe('server');
    for (const l of [...locks.slice(1), again]) await (l as { release: () => Promise<void> }).release();
  });

  it("answers 'org' when another export holds the org, without holding a slot or the connection", async () => {
    pool.locked = false;
    const released = pool.released;
    try {
      for (let i = 0; i <= MAX_CONCURRENT_EXPORTS; i++) expect(await tryLockOrgExport('org-a')).toBe('org');
      expect(pool.released - released).toBe(MAX_CONCURRENT_EXPORTS + 1);
    } finally {
      pool.locked = true;
    }
    const lock = await tryLockOrgExport('org-a');
    expect(typeof lock).toBe('object');
    await (lock as { release: () => Promise<void> }).release();
  });
});
