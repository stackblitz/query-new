import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableName, type Table } from 'drizzle-orm';
import type { DeckRole } from '@/lib/deck/access';

/**
 * POST /api/decks/[id]/duplicate: a viewer's copy must not hold what
 * GET /api/decks/[id] withholds from them, or duplicating would hand it back:
 * each slide's query, connection label and speaker notes are cleared, keys
 * the slide schema doesn't know are dropped from its config, the approved
 * outline is cleared, and only assets a slide uses are copied, without their
 * source note. An editor's copy keeps them. Checked against Postgres in
 * src/lib/deck/connection-label.db.test.ts, which CI doesn't run.
 */

const DECK_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const SQL = 'SELECT secret_revenue FROM finance.ledger';

const source = vi.hoisted(() => ({ deck: {} as Record<string, unknown>, slides: [] as Record<string, unknown>[], assets: [] as Record<string, unknown>[] }));
// Rows the route inserted, by table name.
const inserted = vi.hoisted(() => new Map<string, Record<string, unknown>[]>());

vi.mock('@/lib/db', async () => {
  const { deckAssets, deckSlides } = await import('@/lib/db/schema');
  const tx = {
    select: () => ({ from: (t: unknown) => ({ where: async () => (t === deckSlides ? source.slides : t === deckAssets ? source.assets : []) }) }),
    insert: (t: Table) => ({
      values: (v: Record<string, unknown> | Record<string, unknown>[]) => {
        const rows = Array.isArray(v) ? v : [v];
        inserted.set(getTableName(t), [...(inserted.get(getTableName(t)) ?? []), ...rows]);
        return Object.assign(Promise.resolve(), { returning: async () => rows.map((r) => ({ id: crypto.randomUUID(), ...r })) });
      },
    }),
  };
  return {
    db: {
      select: () => ({ from: () => ({ where: async () => [source.deck] }) }),
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG_ID }));
// Who gets which role is tested in src/lib/deck/access.test.ts; here each test sets it.
const access = vi.hoisted(() => ({ role: 'owner' as DeckRole }));
vi.mock('@/lib/deck/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/deck/access')>()),
  resolveDeckAccess: async () => access.role,
}));
// The baseline version's snapshot is read back from the copy's rows (connection-label.db.test.ts).
vi.mock('@/lib/deck/version-manager', () => ({
  buildDeckSnapshot: async () => ({}),
  createDeckVersion: async () => '99999999-9999-4999-8999-999999999999',
}));

const { POST } = await import('./route');

const USED_ASSET_ID = '66666666-6666-4666-8666-666666666666';
const UNUSED_ASSET_ID = '77777777-7777-4777-8777-777777777777';
const OUTLINE = [{ type: 'title', keyMessage: 'Revenue fell in Q3' }];

async function duplicateAs(role: DeckRole) {
  access.role = role;
  const res = await POST(new NextRequest(`http://localhost/api/decks/${DECK_ID}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id: DECK_ID }) });
  return { status: res.status, decks: inserted.get('decks') ?? [], slides: inserted.get('deck_slides') ?? [], assets: inserted.get('deck_assets') ?? [] };
}

beforeEach(() => {
  inserted.clear();
  source.deck = { id: DECK_ID, userId: USER_ID, orgId: ORG_ID, title: 'Revenue', subtitle: null, theme: null, approvedOutline: OUTLINE };
  source.slides = [{
    id: '55555555-5555-4555-8555-555555555555', deckId: DECK_ID, sortOrder: 0, type: 'title',
    config: { schema_version: 1, type: 'title', headline: 'Revenue', sql: SQL },
    kicker: 'Q3', speakerNotes: 'private notes', sourceLabel: 'finance.ledger', query: SQL, connectionLabel: 'Finance warehouse', assetId: USED_ASSET_ID,
  }];
  source.assets = [USED_ASSET_ID, UNUSED_ASSET_ID].map((id) => ({
    id, deckId: DECK_ID, mediaType: 'image/png', data: 'iVBORw0KGgo=', caption: null, altText: null, sourceNote: 'from finance.ledger',
  }));
});

describe('POST /api/decks/[id]/duplicate by role', () => {
  it("clears a viewer's copy of slide queries, connection labels, speaker notes, unknown config keys, the outline and unused assets", async () => {
    const { status, decks, slides, assets } = await duplicateAs('viewer');
    expect(status).toBe(201);
    expect(slides).toEqual([expect.objectContaining({
      query: null, connectionLabel: null, speakerNotes: '',
      config: { schema_version: 1, type: 'title', headline: 'Revenue' },
      kicker: 'Q3', sourceLabel: 'finance.ledger',
    })]);
    expect(decks).toEqual([expect.objectContaining({ approvedOutline: null })]);
    // Only the asset the slide uses, without its source note.
    expect(assets).toEqual([expect.objectContaining({ id: slides[0].assetId, sourceNote: null })]);
    const raw = JSON.stringify([...inserted.values()]);
    for (const secret of [SQL, 'Finance warehouse', 'private notes', 'Revenue fell in Q3', 'from finance.ledger']) expect(raw).not.toContain(secret);
  });

  it.each(['owner', 'editor'] as const)("keeps an %s's copy of each slide as it was", async (role) => {
    const { status, decks, slides, assets } = await duplicateAs(role);
    expect(status).toBe(201);
    expect(slides).toEqual([expect.objectContaining({
      query: SQL, connectionLabel: 'Finance warehouse', speakerNotes: 'private notes', config: source.slides[0].config,
    })]);
    expect(decks).toEqual([expect.objectContaining({ approvedOutline: OUTLINE })]);
    expect(assets).toEqual(source.assets.map(() => expect.objectContaining({ sourceNote: 'from finance.ledger' })));
  });

  it('refuses a caller with no role and copies nothing', async () => {
    const { status } = await duplicateAs('none');
    expect(status).toBe(403);
    expect(inserted.size).toBe(0);
  });
});
