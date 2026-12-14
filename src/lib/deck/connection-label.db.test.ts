import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeckRole } from './access';

const scope = vi.hoisted(() => ({ orgId: '', userId: '', role: 'owner' as DeckRole }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// Who may see a deck is tested in access.test.ts; here the caller's role is set per test.
vi.mock('@/lib/deck/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access')>()),
  resolveDeckAccess: async () => scope.role,
}));

/**
 * A deck slide's connection label against a real, migrated Postgres:
 * duplicate, version restore and GET /api/decks/[id] carry it with the slide's
 * query, a viewer's duplicate clears both, and a snapshot taken before the
 * column restores unchanged. Runs only with DECK_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DECK_DB_TESTS === '1')('deck slide connection labels against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { decks, deckSlides, deckVersions, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { buildDeckSnapshot, createDeckVersion, restoreDeckVersion } = await import('./version-manager');
  const { POST: duplicate } = await import('@/app/api/decks/[id]/duplicate/route');
  const { GET } = await import('@/app/api/decks/[id]/route');

  const CONFIG = { schema_version: 1 as const, type: 'title' as const, headline: 'Revenue' };
  let sourceId: string;
  let slideId: string;

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `deck-connection-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = p.id;
    const [o] = await db.insert(organizations).values({ slug: `deck-connection-${crypto.randomUUID()}`, name: 'Deck connection label test org' }).returning({ id: organizations.id });
    scope.orgId = o.id;
    const [s] = await db.insert(sessions).values({ orgId: o.id, userId: p.id }).returning({ id: sessions.id });
    const [d] = await db.insert(decks).values({ orgId: o.id, userId: p.id, sessionId: s.id, title: 'Revenue' }).returning({ id: decks.id });
    sourceId = d.id;
    const [slide] = await db.insert(deckSlides).values({
      deckId: d.id, sortOrder: 0, type: 'title', config: CONFIG, speakerNotes: 'notes', query: 'SELECT 1', connectionLabel: 'Finance',
    }).returning({ id: deckSlides.id });
    slideId = slide.id;
  });

  afterAll(async () => {
    // Cascades to the sessions, decks, slides and versions, the copies' too.
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    if (scope.orgId) await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    await getPool().end();
    await getLockPool().end();
  });

  const post = (id: string) => duplicate(new NextRequest(`http://localhost/api/decks/${id}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id }) });
  const get = async (id: string) => (await GET(new NextRequest(`http://localhost/api/decks/${id}`), { params: Promise.resolve({ id }) })).json();
  const slidesOf = (deckId: string) => db.select().from(deckSlides).where(eq(deckSlides.deckId, deckId));

  it("an editor's duplicate keeps each slide's connection label, in its slides and its baseline snapshot", async () => {
    scope.role = 'owner';
    const res = await post(sourceId);
    expect(res.status).toBe(201);
    const copyId = ((await res.json()) as { id: string }).id;
    expect((await slidesOf(copyId)).map((s) => [s.query, s.connectionLabel])).toEqual([['SELECT 1', 'Finance']]);
    const [baseline] = await db.select().from(deckVersions).where(eq(deckVersions.deckId, copyId));
    expect((baseline.snapshot as { slides: unknown[] }).slides).toEqual([expect.objectContaining({ query: 'SELECT 1', connection_label: 'Finance' })]);
  });

  it("a viewer's duplicate clears the connection label with the query", async () => {
    scope.role = 'viewer';
    const res = await post(sourceId);
    expect(res.status).toBe(201);
    const copyId = ((await res.json()) as { id: string }).id;
    expect((await slidesOf(copyId)).map((s) => [s.query, s.connectionLabel, s.speakerNotes])).toEqual([[null, null, '']]);
  });

  it('GET returns the label to an editor and leaves it out of the viewer DTO, as it does the query', async () => {
    scope.role = 'editor';
    expect((await get(sourceId)).slides).toEqual([expect.objectContaining({ query: 'SELECT 1', connection_label: 'Finance' })]);
    scope.role = 'viewer';
    const [slide] = (await get(sourceId)).slides;
    expect(slide).not.toHaveProperty('connection_label');
    expect(slide).not.toHaveProperty('query');
  });

  it('a restored slide gets back the label its version recorded', async () => {
    const snapshot = await buildDeckSnapshot(sourceId, scope.orgId);
    const versionId = await createDeckVersion({ deckId: sourceId, orgId: scope.orgId, authorKind: 'user', authorUserId: scope.userId, snapshot: snapshot! });
    await db.update(deckSlides).set({ connectionLabel: 'Sales' }).where(eq(deckSlides.id, slideId));
    const restored = await restoreDeckVersion(sourceId, versionId!, scope.userId, scope.orgId);
    expect(restored?.safetyVersionId).not.toBeNull(); // the 'Sales' edit, captured first
    expect((await slidesOf(sourceId)).map((s) => [s.id, s.query, s.connectionLabel])).toEqual([[slideId, 'SELECT 1', 'Finance']]);
  });

  it('a snapshot taken before the column restores unchanged, with no safety version for an unlabelled live deck', async () => {
    // As older builds wrote it: no connection_label key on the slide.
    const old = {
      schema_version: 1 as const,
      deck: { title: 'Revenue', subtitle: null, theme: null, approvedOutline: null, visibility: 'private' as const },
      slides: [{ id: slideId, sort_order: 0, type: 'title' as const, config: CONFIG, kicker: null, speaker_notes: 'notes', source_label: null, query: 'SELECT 1', asset_id: null }],
      assets: [],
    };
    const oldId = await createDeckVersion({ deckId: sourceId, orgId: scope.orgId, authorKind: 'user', authorUserId: scope.userId, snapshot: old });
    // Live matches it (an unlabelled slide), so restoring captures nothing.
    await db.update(deckSlides).set({ connectionLabel: null }).where(eq(deckSlides.id, slideId));
    const restored = await restoreDeckVersion(sourceId, oldId!, scope.userId, scope.orgId);
    expect(restored).toEqual({ activeVersionId: oldId, safetyVersionId: null });
    const [slide] = await slidesOf(sourceId);
    expect([slide.id, slide.query, slide.connectionLabel, slide.speakerNotes]).toEqual([slideId, 'SELECT 1', null, 'notes']);
    expect(await buildDeckSnapshot(sourceId, scope.orgId)).toEqual(old);
  });
});
