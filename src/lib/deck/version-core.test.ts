import { describe, it, expect } from 'vitest';
import { deckContentHash, selectVersionsToPrune, computeDeckChangeSummary, snapshotFromRows } from './version-core';
import type { DeckSnapshot } from './types';

const snap = (over: Partial<DeckSnapshot['deck']> = {}, slides: DeckSnapshot['slides'] = []): DeckSnapshot => ({
  schema_version: 1,
  deck: { title: 'T', subtitle: null, theme: null, approvedOutline: null, visibility: 'private', ...over },
  slides, assets: [],
});
const titleSlide = (notes: string): DeckSnapshot['slides'][number] => ({
  id: 's', sort_order: 0, type: 'title', config: { schema_version: 1, type: 'title', headline: 'H' },
  kicker: null, speaker_notes: notes, source_label: null, query: null, asset_id: null,
});

describe('deckContentHash', () => {
  it('is stable regardless of object key order (jsonb round-trip safe)', () => {
    const a = snap();
    const b: DeckSnapshot = { assets: [], slides: [], deck: { visibility: 'private', approvedOutline: null, theme: null, subtitle: null, title: 'T' }, schema_version: 1 };
    expect(deckContentHash(a)).toBe(deckContentHash(b));
  });
  it('changes when a slide speaker note changes', () => {
    expect(deckContentHash(snap({}, [titleSlide('one')]))).not.toBe(deckContentHash(snap({}, [titleSlide('two')])));
  });
  it('is unaffected by visibility (restoreDeckVersion never restores it)', () => {
    expect(deckContentHash(snap({ visibility: 'private' }))).toBe(deckContentHash(snap({ visibility: 'org' })));
  });
});

describe('snapshotFromRows: a slide\'s connection label', () => {
  const deck = { title: 'T', subtitle: null, theme: null, approvedOutline: null, visibility: 'private' };
  const row = (connectionLabel: string | null) => ({
    id: 's', sortOrder: 0, type: 'title', config: { schema_version: 1, type: 'title', headline: 'H' },
    kicker: null, speakerNotes: '', sourceLabel: null, query: 'SELECT 1', connectionLabel, assetId: null,
  });

  it('keeps the label beside the query', () => {
    expect(snapshotFromRows(deck, [row('Finance')], []).slides[0]).toMatchObject({ query: 'SELECT 1', connection_label: 'Finance' });
  });
  it('leaves an absent label out, so an unlabelled deck hashes as a snapshot from before the column', () => {
    const built = snapshotFromRows(deck, [row(null)], []);
    expect(built.slides[0]).not.toHaveProperty('connection_label');
    const before: DeckSnapshot = snap({}, [{ ...titleSlide(''), query: 'SELECT 1' }]);
    expect(deckContentHash(built)).toBe(deckContentHash(before));
  });
  it('changes the hash when the label changes', () => {
    expect(deckContentHash(snapshotFromRows(deck, [row('Finance')], []))).not.toBe(deckContentHash(snapshotFromRows(deck, [row('Sales')], [])));
    expect(deckContentHash(snapshotFromRows(deck, [row('Finance')], []))).not.toBe(deckContentHash(snapshotFromRows(deck, [row(null)], [])));
  });
});

describe('selectVersionsToPrune', () => {
  const rows = Array.from({ length: 52 }, (_, i) => ({ id: `v${i + 1}`, versionNumber: i + 1, createdAt: i }));
  it('protects baseline, active, and restore target, and keeps <= cap', () => {
    const del = selectVersionsToPrune(rows, { cap: 50, baselineNumber: 1, activeId: 'v40', protectedIds: ['v3'] });
    expect(del).not.toContain('v1');
    expect(del).not.toContain('v40');
    expect(del).not.toContain('v3');
    expect(rows.length - del.length).toBeLessThanOrEqual(50);
    expect(del.length).toBe(2);
  });
  it('no-restore case keeps exactly cap', () => {
    const r = Array.from({ length: 51 }, (_, i) => ({ id: `v${i + 1}`, versionNumber: i + 1, createdAt: i }));
    const del = selectVersionsToPrune(r, { cap: 50, baselineNumber: 1, activeId: 'v51', protectedIds: [] });
    expect(r.length - del.length).toBe(50);
  });
  it('never deletes a protected id even when protected count exceeds cap', () => {
    const r = Array.from({ length: 5 }, (_, i) => ({ id: `v${i + 1}`, versionNumber: i + 1, createdAt: i }));
    const del = selectVersionsToPrune(r, { cap: 2, baselineNumber: 1, activeId: 'v5', protectedIds: ['v2', 'v3', 'v4'] });
    for (const p of ['v1', 'v2', 'v3', 'v4', 'v5']) expect(del).not.toContain(p);
  });
});

describe('computeDeckChangeSummary', () => {
  it('reports slide additions', () => {
    expect(computeDeckChangeSummary(snap(), snap({}, [titleSlide('')]))).toMatch(/1 slide added/);
  });
});
