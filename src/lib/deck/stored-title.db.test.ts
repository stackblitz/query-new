import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeckSnapshot } from './types';

const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
vi.mock('@/lib/deck/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access')>()),
  resolveDeckAccess: async () => 'owner',
}));

/**
 * Duplicate and version restore against a real, migrated Postgres:
 * both copy a stored title and subtitle, which a deck or snapshot saved before
 * the caps may hold blank or over-long. The copy stores 'Untitled deck' for a
 * blank title, truncates an over-long one (in the deck and its session) and
 * truncates the subtitle. Runs only with DECK_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DECK_DB_TESTS === '1')('deck title on duplicate and restore against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { decks, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { createDeckVersion, restoreDeckVersion } = await import('./version-manager');
  const { DECK_TITLE_MAX, DECK_SUBTITLE_MAX } = await import('./validation');
  const { POST: duplicate } = await import('@/app/api/decks/[id]/duplicate/route');

  const LONG_TITLE = 'x'.repeat(DECK_TITLE_MAX + 50);
  const LONG_SUBTITLE = 's'.repeat(DECK_SUBTITLE_MAX + 50);

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `deck-title-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = p.id;
    const [o] = await db.insert(organizations).values({ slug: `deck-title-${crypto.randomUUID()}`, name: 'Deck stored title test org' }).returning({ id: organizations.id });
    scope.orgId = o.id;
  });

  afterAll(async () => {
    // Cascades to the sessions, decks and versions, the copies' too.
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    if (scope.orgId) await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    await getPool().end();
    await getLockPool().end();
  });

  // As a row written before the caps: the title and subtitle go in unchecked.
  async function deckTitled(title: string, subtitle: string | null = null) {
    const [s] = await db.insert(sessions).values({ orgId: scope.orgId, userId: scope.userId }).returning({ id: sessions.id });
    const [d] = await db.insert(decks).values({ orgId: scope.orgId, userId: scope.userId, sessionId: s.id, title, subtitle }).returning({ id: decks.id });
    return d.id;
  }
  const post = (id: string) => duplicate(new NextRequest(`http://localhost/api/decks/${id}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id }) });
  async function copyOf(id: string) {
    const res = await post(id);
    expect(res.status).toBe(201);
    const { id: copyId, session_id } = (await res.json()) as { id: string; session_id: string };
    const [deck] = await db.select().from(decks).where(eq(decks.id, copyId));
    const [session] = await db.select().from(sessions).where(eq(sessions.id, session_id));
    return { deck, session };
  }

  it.each([['an empty', ''], ['a blank', '   ']])("duplicating a deck with %s title stores 'Untitled deck'", async (_what, title) => {
    const { deck, session } = await copyOf(await deckTitled(title));
    expect(deck.title).toBe('Untitled deck');
    expect(session.title).toBe('Untitled deck');
  });

  it('duplicating a deck with an over-long title and subtitle truncates them', async () => {
    const { deck, session } = await copyOf(await deckTitled(LONG_TITLE, LONG_SUBTITLE));
    expect(deck.title).toBe('x'.repeat(DECK_TITLE_MAX));
    expect(session.title).toBe('x'.repeat(DECK_TITLE_MAX));
    expect(deck.subtitle).toBe('s'.repeat(DECK_SUBTITLE_MAX));
  });

  it('duplicating keeps a valid title and subtitle as stored', async () => {
    const { deck, session } = await copyOf(await deckTitled(' Q3 review ', 'sub'));
    expect([deck.title, session.title, deck.subtitle]).toEqual([' Q3 review ', ' Q3 review ', 'sub']);
  });

  it.each([
    ['a blank title', '  ', null, 'Untitled deck', null],
    ['an over-long title and subtitle', LONG_TITLE, LONG_SUBTITLE, 'x'.repeat(DECK_TITLE_MAX), 's'.repeat(DECK_SUBTITLE_MAX)],
    ['a non-string title', 42, null, 'Untitled deck', null],
  ])('restoring a version with %s stores a valid one', async (_what, title, subtitle, wantTitle, wantSubtitle) => {
    const deckId = await deckTitled('live');
    const snapshot = {
      schema_version: 1 as const,
      deck: { title: title as string, subtitle, theme: null, approvedOutline: null, visibility: 'private' as const },
      slides: [], assets: [],
    };
    const versionId = await createDeckVersion({ deckId, orgId: scope.orgId, authorKind: 'user', authorUserId: scope.userId, snapshot });
    expect(await restoreDeckVersion(deckId, versionId!, scope.userId, scope.orgId)).not.toBeNull();
    const [row] = await db.select().from(decks).where(eq(decks.id, deckId));
    expect([row.title, row.subtitle]).toEqual([wantTitle, wantSubtitle]);
  });

  it('restoring a snapshot that omits the title and subtitle keys keeps the live values', async () => {
    const deckId = await deckTitled('live title', 'live subtitle');
    // A snapshot from before these keys existed: the deck object has neither title nor subtitle.
    const snapshot = {
      schema_version: 1,
      deck: { theme: null, approvedOutline: null, visibility: 'private' },
      slides: [], assets: [],
    } as unknown as DeckSnapshot;
    const versionId = await createDeckVersion({ deckId, orgId: scope.orgId, authorKind: 'user', authorUserId: scope.userId, snapshot });
    expect(await restoreDeckVersion(deckId, versionId!, scope.userId, scope.orgId)).not.toBeNull();
    const [row] = await db.select().from(decks).where(eq(decks.id, deckId));
    expect([row.title, row.subtitle]).toEqual(['live title', 'live subtitle']);
  });
});
