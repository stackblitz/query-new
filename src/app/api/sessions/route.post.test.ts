import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DECK_TITLE_MAX } from '@/lib/deck/validation';

/**
 * POST /api/sessions (create and fork): the body must be a JSON
 * object and a given title a non-empty string of at most DECK_TITLE_MAX
 * characters, as for PATCH. Unparseable JSON threw as a 500, any title was
 * stored as sent, and a fork's " (forked)" could push it past the cap.
 */

const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

const inserts = vi.hoisted(() => [] as Record<string, unknown>[]);
const insert = vi.hoisted(() => vi.fn());
const source = vi.hoisted(() => ({ title: null as string | null }));
const getSessionAccess = vi.hoisted(() => vi.fn());
const select = () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) });
vi.mock('@/lib/db', () => ({ db: { insert, select } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG_ID }));
vi.mock('@/lib/sessions/access', () => ({
  getSessionAccess,
  canDownloadQueries: () => false,
}));

const { POST } = await import('./route');

function postRaw(body?: string) {
  return POST(new NextRequest('http://localhost/api/sessions', { method: 'POST', body }));
}
const post = (body: Record<string, unknown>) => postRaw(JSON.stringify(body));

beforeEach(() => {
  inserts.length = 0;
  source.title = null;
  insert.mockReset();
  getSessionAccess.mockReset();
  getSessionAccess.mockImplementation(async () => ({ canView: true, title: source.title }));
  insert.mockImplementation(() => ({
    values: (v: Record<string, unknown>) => (inserts.push(v), {
      returning: async () => [{ id: SESSION_ID, userId: USER_ID, title: v.title, createdAt: new Date(), updatedAt: new Date() }],
    }),
  }));
});

describe('POST /api/sessions body', () => {
  it.each([['unparseable JSON', '{'], ['no body', undefined], ['null', 'null'], ['an array', '[]'], ['a string', '"s"']])(
    'refuses %s as the body with a 400 and stores nothing',
    async (_what, raw) => {
      const res = await postRaw(raw);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Body must be a JSON object' });
      expect(insert).not.toHaveBeenCalled();
    },
  );

  it.each([['empty', ''], ['blank', '   '], ['a number', 1], ['null', null], ['an object', { text: 't' }], ['a boolean', true]])(
    'refuses a title that is %s with a 400 and stores nothing',
    async (_what, title) => {
      const res = await post({ title });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'title must be a non-empty string' });
      expect(insert).not.toHaveBeenCalled();
    },
  );

  it('refuses a title over DECK_TITLE_MAX with a 400 and stores nothing', async () => {
    const res = await post({ title: 'x'.repeat(DECK_TITLE_MAX + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `title must be at most ${DECK_TITLE_MAX} characters` });
    expect(insert).not.toHaveBeenCalled();
  });

  it('stores a title of exactly DECK_TITLE_MAX', async () => {
    const title = 'x'.repeat(DECK_TITLE_MAX);
    const res = await post({ title });
    expect(res.status).toBe(201);
    expect(inserts).toEqual([expect.objectContaining({ title })]);
  });

  it('stores a valid title as sent', async () => {
    const res = await post({ title: ' Q3 review ' });
    expect(res.status).toBe(201);
    expect(inserts).toEqual([expect.objectContaining({ title: ' Q3 review ' })]);
  });

  it("names it 'New Conversation' when no title is given", async () => {
    const res = await post({});
    expect(res.status).toBe(201);
    expect(inserts).toEqual([expect.objectContaining({ title: 'New Conversation' })]);
  });
});

describe('POST /api/sessions fork', () => {
  it.each([['a number', 1], ['an object', { id: SOURCE_ID }], ['null', null], ['empty', ''], ['not a UUID', 'abc'], ['a UUID with a suffix', `${SOURCE_ID}x`]])(
    'answers 404 for a forkFromSessionId that is %s, like an unknown session, without a lookup',
    async (_what, forkFromSessionId) => {
      const res = await post({ forkFromSessionId });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Original session not found' });
      expect(getSessionAccess).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    },
  );

  it('answers the same 404 for a UUID the user cannot view', async () => {
    getSessionAccess.mockResolvedValue(null);
    const res = await post({ forkFromSessionId: SOURCE_ID });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Original session not found' });
    expect(insert).not.toHaveBeenCalled();
  });

  // A fork ignores `title`, but the body is checked before the branch, so a bad one is
  // refused here too: strict at the boundary, one rule for create and fork.
  it('refuses an invalid title on a fork request with a 400 although a fork ignores it', async () => {
    const res = await post({ forkFromSessionId: SOURCE_ID, title: '' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'title must be a non-empty string' });
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
});

describe('POST /api/sessions fork title', () => {
  it("appends ' (forked)' to a short title", async () => {
    source.title = 'Q3 review';
    const res = await post({ forkFromSessionId: SOURCE_ID });
    expect(res.status).toBe(201);
    expect(inserts[0].title).toBe('Q3 review (forked)');
  });

  it("names an untitled source's fork 'Conversation (forked)'", async () => {
    await post({ forkFromSessionId: SOURCE_ID });
    expect(inserts[0].title).toBe('Conversation (forked)');
  });

  it("cuts a long source title so the fork's stays within DECK_TITLE_MAX and keeps ' (forked)'", async () => {
    source.title = 'x'.repeat(DECK_TITLE_MAX);
    const res = await post({ forkFromSessionId: SOURCE_ID });
    expect(res.status).toBe(201);
    const title = inserts[0].title as string;
    expect(title).toHaveLength(DECK_TITLE_MAX);
    expect(title.endsWith(' (forked)')).toBe(true);
  });

  it("leaves a source title of DECK_TITLE_MAX minus ' (forked)' unchanged, so the fork is exactly DECK_TITLE_MAX", async () => {
    const keep = DECK_TITLE_MAX - ' (forked)'.length;
    source.title = 'x'.repeat(keep);
    const res = await post({ forkFromSessionId: SOURCE_ID });
    expect(res.status).toBe(201);
    expect(inserts[0].title).toBe(`${source.title} (forked)`);
    expect((inserts[0].title as string)).toHaveLength(DECK_TITLE_MAX);
  });

  it('does not split a surrogate pair at the cut', async () => {
    const keep = DECK_TITLE_MAX - ' (forked)'.length;
    source.title = 'a'.repeat(keep - 1) + '😀';
    await post({ forkFromSessionId: SOURCE_ID });
    expect(inserts[0].title).toBe('a'.repeat(keep - 1) + ' (forked)');
  });
});
