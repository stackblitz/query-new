import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));

/**
 * Deck versions and the caller's org against a real, migrated
 * Postgres, with the real resolveDeckAccess: the owner of a deck in one org,
 * signed in to another, is refused its version list, a version and a restore,
 * and restoreDeckVersion called with the other org leaves the deck untouched.
 * It used to replace the deck's slides and report success. Runs only with
 * DECK_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DECK_DB_TESTS === '1')('deck versions across orgs against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { decks, deckSlides, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { createDeckVersion, restoreDeckVersion } = await import('./version-manager');
  const { GET: list } = await import('@/app/api/decks/[id]/versions/route');
  const { GET: read } = await import('@/app/api/decks/[id]/versions/[versionId]/route');
  const { POST: restore } = await import('@/app/api/decks/[id]/versions/[versionId]/restore/route');
  const { GET: getDeck } = await import('@/app/api/decks/[id]/route');

  const CONFIG = { schema_version: 1 as const, type: 'title' as const, headline: 'Revenue' };
  let userId: string;
  let deckOrgId: string;
  let otherOrgId: string;
  let deckId: string;
  let versionId: string;

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `deck-org-scope-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = p.id;
    const orgs = await db.insert(organizations).values([
      { slug: `deck-org-scope-a-${crypto.randomUUID()}`, name: 'Deck org scope test org A' },
      { slug: `deck-org-scope-b-${crypto.randomUUID()}`, name: 'Deck org scope test org B' },
    ]).returning({ id: organizations.id });
    [deckOrgId, otherOrgId] = orgs.map((o) => o.id);
    const [s] = await db.insert(sessions).values({ orgId: deckOrgId, userId }).returning({ id: sessions.id });
    const [d] = await db.insert(decks).values({ orgId: deckOrgId, userId, sessionId: s.id, title: 'Revenue' }).returning({ id: decks.id });
    deckId = d.id;
    await db.insert(deckSlides).values({ deckId, sortOrder: 0, type: 'title', config: CONFIG, query: 'SELECT 1' });
    // A version with no slides, so a restore that ran would empty the live deck.
    const snapshot = {
      schema_version: 1 as const,
      deck: { title: 'Revenue', subtitle: null, theme: null, approvedOutline: null, visibility: 'private' as const },
      slides: [], assets: [],
    };
    versionId = (await createDeckVersion({ deckId, orgId: deckOrgId, authorKind: 'user', authorUserId: userId, snapshot, setActive: false }))!;
  });

  afterAll(async () => {
    // Cascades to the session, deck, slides and versions.
    if (userId) await db.delete(profiles).where(eq(profiles.id, userId));
    for (const id of [deckOrgId, otherOrgId]) if (id) await db.delete(organizations).where(eq(organizations.id, id));
    await getPool().end();
    await getLockPool().end();
  });

  const url = () => `http://localhost/api/decks/${deckId}`;
  const slideCount = async () => (await db.select().from(deckSlides).where(eq(deckSlides.deckId, deckId))).length;

  it("refuses the deck's owner, signed in to another org, the version list, a version and a restore, as GET /api/decks/[id] does", async () => {
    scope.userId = userId;
    scope.orgId = otherOrgId;
    const versionParams = { params: Promise.resolve({ id: deckId, versionId }) };
    const responses = [
      await getDeck(new NextRequest(url()), { params: Promise.resolve({ id: deckId }) }),
      await list(new NextRequest(`${url()}/versions`), { params: Promise.resolve({ id: deckId }) }),
      await read(new NextRequest(`${url()}/versions/${versionId}`), versionParams),
      await restore(new NextRequest(`${url()}/versions/${versionId}/restore`, { method: 'POST' }), versionParams),
    ];
    for (const res of responses) expect({ status: res.status, body: await res.json() }).toEqual({ status: 403, body: { error: 'Forbidden' } });
    expect(await slideCount()).toBe(1);
  });

  it("restoreDeckVersion with another org's id finds no version and leaves the deck as it was", async () => {
    expect(await restoreDeckVersion(deckId, versionId, userId, otherOrgId)).toBeNull();
    expect(await slideCount()).toBe(1);
    const [deck] = await db.select({ activeVersionId: decks.activeVersionId }).from(decks).where(eq(decks.id, deckId));
    expect(deck.activeVersionId).not.toBe(versionId);
  });

  it("restoreDeckVersion with the deck's own org restores it", async () => {
    expect(await restoreDeckVersion(deckId, versionId, userId, deckOrgId)).toMatchObject({ activeVersionId: versionId });
    expect(await slideCount()).toBe(0);
  });
});
