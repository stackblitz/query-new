import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// No org config is saved, so sessionsDefaultVisibility reads as 'private'; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));

/**
 * POST /api/decks against a real, migrated Postgres: sourceSessionId
 * is stored only for a session of the caller's org they may read. Another
 * org's session, a private session of someone else's and a non-uuid are each
 * a 400 with no driver text, and no deck is written. A null title
 * and a null body are a 400 too, not the NOT NULL / destructuring 500, and a
 * body without a title still creates 'Untitled deck'. PATCH
 * /api/decks/[id] refuses a blank or non-string title and a non-object body
 * the same way, leaving the stored title as it was. A title over
 * DECK_TITLE_MAX is a 400 on both, with nothing written. Runs only with
 * DECK_SOURCE_SESSION_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.DECK_SOURCE_SESSION_DB_TESTS === '1')('POST and PATCH /api/decks body and title against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq } = await import('drizzle-orm');
  const { decks, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { POST } = await import('./route');
  const { PATCH } = await import('./[id]/route');
  const { DECK_TITLE_MAX } = await import('@/lib/deck/validation');

  const profileIds: string[] = [];
  const orgIds: string[] = [];
  let ownSession: string, othersSession: string, otherOrgSession: string;

  const post = (body: unknown) => POST(new NextRequest('http://localhost/api/decks', { method: 'POST', body: JSON.stringify(body) }));
  const decksInOrg = () => db.select({ id: decks.id }).from(decks).where(eq(decks.orgId, scope.orgId));
  const patch = (id: string, body: unknown) =>
    PATCH(new NextRequest(`http://localhost/api/decks/${id}`, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const decksTitled = (title: string) => db.select().from(decks).where(and(eq(decks.orgId, scope.orgId), eq(decks.title, title)));

  beforeAll(async () => {
    const [me, other] = await db
      .insert(profiles)
      .values([{ email: `deck-source-${crypto.randomUUID()}@example.test` }, { email: `deck-source-${crypto.randomUUID()}@example.test` }])
      .returning({ id: profiles.id });
    profileIds.push(me.id, other.id);
    scope.userId = me.id;
    const [orgA, orgB] = await db
      .insert(organizations)
      .values([
        { slug: `deck-source-${crypto.randomUUID()}`, name: 'Deck source org A' },
        { slug: `deck-source-${crypto.randomUUID()}`, name: 'Deck source org B' },
      ])
      .returning({ id: organizations.id });
    orgIds.push(orgA.id, orgB.id);
    scope.orgId = orgA.id;
    [{ id: ownSession }, { id: othersSession }, { id: otherOrgSession }] = await db
      .insert(sessions)
      .values([
        { orgId: orgA.id, userId: me.id },
        { orgId: orgA.id, userId: other.id },
        { orgId: orgB.id, userId: me.id },
      ])
      .returning({ id: sessions.id });
  });

  afterAll(async () => {
    // Cascades to the sessions, decks and versions.
    for (const id of profileIds) await db.delete(profiles).where(eq(profiles.id, id));
    for (const id of orgIds) await db.delete(organizations).where(eq(organizations.id, id));
    await getPool().end();
    await getLockPool().end();
  });

  it('stores a session of the caller in their org', async () => {
    const res = await post({ title: 'own', sourceSessionId: ownSession });
    expect(res.status).toBe(201);
    expect((await decksTitled('own')).map((d) => d.sourceSessionId)).toEqual([ownSession]);
  });

  it.each([
    ['a non-uuid', () => 'not-a-uuid', 'bad'],
    ["the caller's own session in another org", () => otherOrgSession, 'other-org'],
    ["another member's private session", () => othersSession, 'private'],
    ['a session that does not exist', () => crypto.randomUUID(), 'missing'],
  ])('refuses %s with a 400 and writes no deck', async (_what, id, title) => {
    const res = await post({ title, sourceSessionId: id() });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'sourceSessionId must be a session you can read' });
    expect(await decksTitled(title)).toEqual([]);
  });

  it.each([
    ['a null title', { title: null }, 'title must be a non-empty string'],
    ['a numeric title', { title: 42 }, 'title must be a non-empty string'],
    ['a null body', null, 'Body must be a JSON object'],
  ])('refuses %s with a 400 and writes no deck', async (_what, body, error) => {
    const before = (await decksInOrg()).length;
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(await decksInOrg()).toHaveLength(before);
  });

  it('refuses a title over DECK_TITLE_MAX with a 400 and writes no deck or session', async () => {
    const title = 'x'.repeat(DECK_TITLE_MAX + 1);
    const res = await post({ title });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `title must be at most ${DECK_TITLE_MAX} characters` });
    expect(await decksTitled(title)).toEqual([]);
    expect(await db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.orgId, scope.orgId), eq(sessions.title, title)))).toEqual([]);
  });

  it("creates 'Untitled deck' for a body without a title", async () => {
    const res = await post({});
    expect(res.status).toBe(201);
    const { id, title } = await res.json();
    expect(title).toBe('Untitled deck');
    const [row] = await db.select().from(decks).where(eq(decks.id, id));
    expect(row).toMatchObject({ title: 'Untitled deck', orgId: scope.orgId, sourceSessionId: null });
  });

  it.each([
    ['an empty title', { title: '' }, 'title must be a non-empty string'],
    ['a blank title', { title: '  ' }, 'title must be a non-empty string'],
    ['a numeric title', { title: 1 }, 'title must be a non-empty string'],
    ['a null body', null, 'Body must be a JSON object'],
    ['a title over DECK_TITLE_MAX', { title: 'x'.repeat(DECK_TITLE_MAX + 1) }, `title must be at most ${DECK_TITLE_MAX} characters`],
  ])('PATCH refuses %s with a 400 and keeps the title', async (_what, body, error) => {
    const { id } = await (await post({ title: 'kept' })).json();
    const res = await patch(id, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    const [row] = await db.select().from(decks).where(eq(decks.id, id));
    expect(row.title).toBe('kept');
  });

  it('PATCH saves a valid title', async () => {
    const { id } = await (await post({ title: 'before' })).json();
    const res = await patch(id, { title: 'after' });
    expect(res.status).toBe(200);
    const [row] = await db.select().from(decks).where(eq(decks.id, id));
    expect(row.title).toBe('after');
  });
});
