import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DECK_SUBTITLE_MAX, DECK_TITLE_MAX } from '@/lib/deck/validation';
import type { DeckRole } from '@/lib/deck/access';
import { queries } from '@/test-utils/query-recorder';

/**
 * PATCH /api/decks/[id]: the body must be a JSON object and a given
 * title a non-empty string, as on POST /api/decks. A JSON null body threw on
 * body.title as a 500, a blank title was saved and a non-string one silently
 * dropped. Checked against Postgres in ../source-session.db.test.ts.
 */

const DECK_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

const updates = vi.hoisted(() => [] as Record<string, unknown>[]);
const update = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', async () => ({ db: { update, select: (await import('@/test-utils/query-recorder')).recordingDb.select } }));
const actingAs = vi.hoisted(() => ({ fields: {} as Record<string, unknown> }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'u@example.test', ...actingAs.fields }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG_ID }));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent: async () => {} }));
// Who gets which role is tested in src/lib/deck/access.test.ts; here each test sets it.
const access = vi.hoisted(() => ({ role: 'owner' as DeckRole }));
vi.mock('@/lib/deck/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/deck/access')>()),
  resolveDeckAccess: async () => access.role,
}));

const { GET, PATCH } = await import('./route');

function patchRaw(body?: string) {
  return PATCH(new NextRequest(`http://localhost/api/decks/${DECK_ID}`, { method: 'PATCH', body }), { params: Promise.resolve({ id: DECK_ID }) });
}

beforeEach(() => {
  access.role = 'owner';
  actingAs.fields = {};
  queries.reset();
  updates.length = 0;
  update.mockReset();
  update.mockImplementation(() => ({ set: (v: Record<string, unknown>) => (updates.push(v), { where: async () => {} }) }));
});

describe('PATCH /api/decks/[id] body', () => {
  it.each([['null', 'null'], ['an array', '[]'], ['a string', '"deck"'], ['a number', '42']])(
    'refuses %s as the body with a 400 and writes nothing',
    async (_what, raw) => {
      const res = await patchRaw(raw);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Body must be a JSON object' });
      expect(update).not.toHaveBeenCalled();
    },
  );

  it.each([['empty', ''], ['blank', '   '], ['a number', 1], ['null', null], ['an object', { text: 'd' }], ['a boolean', true]])(
    'refuses a title that is %s with a 400 and writes nothing',
    async (_what, title) => {
      const res = await patchRaw(JSON.stringify({ title }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'title must be a non-empty string' });
      expect(update).not.toHaveBeenCalled();
    },
  );

  // decks.title had no limit.
  it('refuses a title over DECK_TITLE_MAX with a 400 and writes nothing', async () => {
    const res = await patchRaw(JSON.stringify({ title: 'x'.repeat(DECK_TITLE_MAX + 1) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `title must be at most ${DECK_TITLE_MAX} characters` });
    expect(update).not.toHaveBeenCalled();
  });

  it('saves a title of exactly DECK_TITLE_MAX', async () => {
    const title = 'x'.repeat(DECK_TITLE_MAX);
    const res = await patchRaw(JSON.stringify({ title }));
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ title })]);
  });

  it('saves a valid title as sent', async () => {
    const res = await patchRaw(JSON.stringify({ title: ' Q3 review ' }));
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ title: ' Q3 review ' })]);
  });

  it('leaves the title alone when none is given', async () => {
    const res = await patchRaw(JSON.stringify({ subtitle: 's' }));
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ subtitle: 's' })]);
    expect(updates[0]).not.toHaveProperty('title');
  });

  // decks.subtitle had no limit.
  it('refuses a subtitle over DECK_SUBTITLE_MAX with a 400 and writes nothing', async () => {
    const res = await patchRaw(JSON.stringify({ subtitle: 's'.repeat(DECK_SUBTITLE_MAX + 1) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `subtitle must be at most ${DECK_SUBTITLE_MAX} characters` });
    expect(update).not.toHaveBeenCalled();
  });

  it('saves a subtitle of exactly DECK_SUBTITLE_MAX', async () => {
    const subtitle = 's'.repeat(DECK_SUBTITLE_MAX);
    const res = await patchRaw(JSON.stringify({ subtitle }));
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ subtitle })]);
  });
});

/**
 * GET /api/decks/[id]: an editor gets each slide's query, connection
 * label and speaker notes; a viewer gets the public DTO, which has none of them,
 * not even a SQL key stored inside a slide's config. Checked against Postgres in
 * src/lib/deck/connection-label.db.test.ts, which CI doesn't run.
 */
describe('GET /api/decks/[id] by role', () => {
  const SQL = 'SELECT secret_revenue FROM finance.ledger';
  const deck = {
    id: DECK_ID, userId: USER_ID, orgId: ORG_ID, sessionId: '33333333-3333-4333-8333-333333333333', title: 'Revenue', subtitle: null,
    visibility: 'org', theme: null, thumbnail: null, activeVersionId: null, approvedOutline: null,
  };
  const slide = {
    id: '55555555-5555-4555-8555-555555555555', deckId: DECK_ID, sortOrder: 0, type: 'title',
    // Keys the slide schema doesn't know, as an older build or a bad write may have stored them.
    config: { schema_version: 1, type: 'title', headline: 'Revenue', sql: SQL, query: SQL },
    kicker: 'Q3', speakerNotes: 'private notes', sourceLabel: 'finance.ledger', query: SQL, connectionLabel: 'Finance warehouse', assetId: null,
  };

  async function get(role: DeckRole) {
    access.role = role;
    queries.queue([deck], [slide], []);
    const res = await GET(new NextRequest(`http://localhost/api/decks/${DECK_ID}`), { params: Promise.resolve({ id: DECK_ID }) });
    return { status: res.status, body: await res.json() };
  }

  it.each(['owner', 'editor'] as const)("gives an %s each slide's query, connection label and speaker notes", async (role) => {
    const { status, body } = await get(role);
    expect(status).toBe(200);
    expect(body.role).toBe(role);
    expect(body.slides).toEqual([expect.objectContaining({ query: SQL, connection_label: 'Finance warehouse', speaker_notes: 'private notes' })]);
  });

  it('gives a viewer the slides without query, connection label or speaker notes, anywhere in the body', async () => {
    const { status, body } = await get('viewer');
    expect(status).toBe(200);
    expect(Object.keys(body.slides[0]).sort()).toEqual(['config', 'kicker', 'sort_order', 'source_label', 'type']);
    expect(body.slides[0].config).toEqual({ schema_version: 1, type: 'title', headline: 'Revenue' });
    const raw = JSON.stringify(body);
    for (const secret of [SQL, 'Finance warehouse', 'private notes']) expect(raw).not.toContain(secret);
  });

  it('refuses a caller with no role, before reading the deck', async () => {
    const { status } = await get('none');
    expect(status).toBe(403);
    expect(queries.recorded).toEqual([]);
  });
});

// Sharing with the org while acting as someone would outlive the impersonation.
describe('PATCH /api/decks/[id] visibility acting as another user', () => {
  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('refuses sharing with the org for %j, writing nothing', async (fields) => {
    actingAs.fields = fields;
    const res = await patchRaw(JSON.stringify({ title: 'Q3', visibility: 'org' }));
    expect([res.status, await res.json()]).toEqual([403, { error: 'Decks cannot be shared while acting as another user' }]);
    expect(update).not.toHaveBeenCalled();
  });

  it('still lets an acting-as owner make it private', async () => {
    actingAs.fields = { isImpersonating: true };
    const res = await patchRaw(JSON.stringify({ visibility: 'private' }));
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ visibility: 'private' })]);
  });

  it('the real owner still shares it with the org', async () => {
    const res = await patchRaw(JSON.stringify({ visibility: 'org' }));
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ visibility: 'org' })]);
  });
});
