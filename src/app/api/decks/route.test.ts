import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DECK_TITLE_MAX } from '@/lib/deck/validation';

/**
 * POST /api/decks: sourceSessionId is stored only when it is the
 * uuid of a session in the caller's org they may read. Anything else is a 400
 * before the transaction: a non-uuid would otherwise fail the uuid cast as a
 * raw Postgres 500. The org scoping itself is checked against Postgres in
 * source-session.db.test.ts.
 */

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const SOURCE_ID = '33333333-3333-4333-8333-333333333333';

const inserted = vi.hoisted(() => ({ decks: [] as Record<string, unknown>[], sessions: [] as Record<string, unknown>[] }));
const transaction = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ db: { transaction } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG_ID }));
vi.mock('@/lib/deck/version-manager', () => ({
  buildDeckSnapshot: async () => ({ slides: [] }),
  createDeckVersion: async () => 'version-1',
}));
const getSessionAccess = vi.hoisted(() => vi.fn());
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));

const { POST } = await import('./route');

function post(body: unknown) {
  return postRaw(JSON.stringify(body));
}

function postRaw(body?: string) {
  return POST(new NextRequest('http://localhost/api/decks', { method: 'POST', body }));
}

beforeEach(() => {
  inserted.decks = [];
  inserted.sessions = [];
  getSessionAccess.mockReset();
  transaction.mockReset();
  transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
    let table = 0;
    const tx = {
      insert: () => {
        const isDeck = table++ === 1;
        return {
          values: (v: Record<string, unknown>) => {
            (isDeck ? inserted.decks : inserted.sessions).push(v);
            return { returning: async () => [isDeck ? { id: 'deck-1', title: v.title, sessionId: v.sessionId } : { id: 'session-1' }] };
          },
        };
      },
    };
    return fn(tx);
  });
});

describe('POST /api/decks sourceSessionId', () => {
  it('stores null without a lookup when none is given', async () => {
    const res = await post({ title: 'd' });
    expect(res.status).toBe(201);
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(inserted.decks).toEqual([expect.objectContaining({ sourceSessionId: null })]);
  });

  it('stores a session the caller can view in their org', async () => {
    getSessionAccess.mockResolvedValue({ canView: true, role: null });
    const res = await post({ title: 'd', sourceSessionId: SOURCE_ID });
    expect(res.status).toBe(201);
    expect(getSessionAccess).toHaveBeenCalledWith(SOURCE_ID, USER_ID, ORG_ID);
    expect(inserted.decks).toEqual([expect.objectContaining({ sourceSessionId: SOURCE_ID })]);
  });

  it.each([['a non-uuid', 'not-a-uuid'], ['a number', 42], ['an object', { id: SOURCE_ID }], ['a uuid with a suffix', `${SOURCE_ID}x`]])(
    'refuses %s with a 400 before any query',
    async (_what, sourceSessionId) => {
      const res = await post({ title: 'd', sourceSessionId });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'sourceSessionId must be a session you can read' });
      expect(getSessionAccess).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['missing or in another org', null],
    ['in the org but not viewable', { canView: false, role: null }],
  ])('refuses a session %s with the same 400', async (_what, access) => {
    getSessionAccess.mockResolvedValue(access);
    const res = await post({ title: 'd', sourceSessionId: SOURCE_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'sourceSessionId must be a session you can read' });
    expect(transaction).not.toHaveBeenCalled();
  });
});

/**
 * POST /api/decks: the body must be a JSON object and a given title
 * a non-empty string. A JSON null body threw in the destructuring and a null
 * title failed decks.title NOT NULL, both as 500s; a non-string title was
 * stored as whatever text the driver made of it.
 */
describe('POST /api/decks body', () => {
  it.each([['null', 'null'], ['an array', '[]'], ['a string', '"deck"'], ['a number', '42']])(
    'refuses %s as the body with a 400 before any query',
    async (_what, raw) => {
      const res = await postRaw(raw);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Body must be a JSON object' });
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it.each([['null', null], ['a number', 42], ['an object', { text: 'd' }], ['an array', ['d']], ['a boolean', true], ['empty', ''], ['blank', '   ']])(
    'refuses a title that is %s with a 400 before any query',
    async (_what, title) => {
      const res = await post({ title, sourceSessionId: SOURCE_ID });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'title must be a non-empty string' });
      expect(getSessionAccess).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it.each([['an empty object', '{}'], ['no body', undefined], ['unparseable JSON', '{']])(
    "creates an 'Untitled deck' from %s",
    async (_what, raw) => {
      const res = await postRaw(raw);
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: 'deck-1', title: 'Untitled deck', session_id: 'session-1' });
      expect(inserted.sessions).toEqual([expect.objectContaining({ title: 'Untitled deck' })]);
      expect(inserted.decks).toEqual([expect.objectContaining({ title: 'Untitled deck', sourceSessionId: null })]);
    },
  );

  // decks.title and sessions.title had no limit.
  it('refuses a title over DECK_TITLE_MAX with a 400 before any query', async () => {
    const res = await post({ title: 'x'.repeat(DECK_TITLE_MAX + 1), sourceSessionId: SOURCE_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `title must be at most ${DECK_TITLE_MAX} characters` });
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('stores a title of exactly DECK_TITLE_MAX', async () => {
    const title = 'x'.repeat(DECK_TITLE_MAX);
    const res = await post({ title });
    expect(res.status).toBe(201);
    expect(inserted.sessions).toEqual([expect.objectContaining({ title })]);
    expect(inserted.decks).toEqual([expect.objectContaining({ title })]);
  });

  it('stores a given title as sent', async () => {
    const res = await post({ title: ' Q3 review ' });
    expect(res.status).toBe(201);
    expect(inserted.sessions).toEqual([expect.objectContaining({ title: ' Q3 review ' })]);
    expect(inserted.decks).toEqual([expect.objectContaining({ title: ' Q3 review ' })]);
  });
});
