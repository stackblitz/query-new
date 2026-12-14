import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DECK_TITLE_MAX } from '@/lib/deck/validation';

/**
 * PATCH /api/sessions (rename): the body must be a JSON object and a
 * given title a non-empty string of at most DECK_TITLE_MAX characters, as for
 * deck titles. Unparseable JSON threw as a 500, and any title (blank,
 * non-string, unbounded) was written as sent.
 */

const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

const updates = vi.hoisted(() => [] as Record<string, unknown>[]);
const update = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ db: { update } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG_ID }));

const { PATCH } = await import('./route');

function patchRaw(body?: string) {
  return PATCH(new NextRequest('http://localhost/api/sessions', { method: 'PATCH', body }));
}
const patch = (body: Record<string, unknown>) => patchRaw(JSON.stringify(body));

beforeEach(() => {
  updates.length = 0;
  update.mockReset();
  update.mockImplementation(() => ({
    set: (v: Record<string, unknown>) => (updates.push(v), {
      where: () => ({ returning: async () => [{ id: SESSION_ID, userId: USER_ID, title: v.title ?? 'kept', createdAt: new Date(), updatedAt: new Date() }] }),
    }),
  }));
});

describe('PATCH /api/sessions body', () => {
  it.each([['unparseable JSON', '{'], ['no body', undefined], ['null', 'null'], ['an array', '[]'], ['a string', '"s"']])(
    'refuses %s as the body with a 400 and writes nothing',
    async (_what, raw) => {
      const res = await patchRaw(raw);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Body must be a JSON object' });
      expect(update).not.toHaveBeenCalled();
    },
  );

  it.each([['missing', {}], ['a number', { id: 1 }]])('refuses an id that is %s with a 400', async (_what, body) => {
    const res = await patch({ ...body, title: 't' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Session ID is required' });
    expect(update).not.toHaveBeenCalled();
  });

  it.each([['empty', ''], ['blank', '   '], ['a number', 1], ['null', null], ['an object', { text: 't' }], ['a boolean', true]])(
    'refuses a title that is %s with a 400 and writes nothing',
    async (_what, title) => {
      const res = await patch({ id: SESSION_ID, title });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'title must be a non-empty string' });
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('refuses a title over DECK_TITLE_MAX with a 400 and writes nothing', async () => {
    const res = await patch({ id: SESSION_ID, title: 'x'.repeat(DECK_TITLE_MAX + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `title must be at most ${DECK_TITLE_MAX} characters` });
    expect(update).not.toHaveBeenCalled();
  });

  it('saves a title of exactly DECK_TITLE_MAX', async () => {
    const title = 'x'.repeat(DECK_TITLE_MAX);
    const res = await patch({ id: SESSION_ID, title });
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ title })]);
  });

  it('saves a valid title as sent', async () => {
    const res = await patch({ id: SESSION_ID, title: ' Q3 review ' });
    expect(res.status).toBe(200);
    expect(updates).toEqual([expect.objectContaining({ title: ' Q3 review ' })]);
    expect((await res.json()).session.title).toBe(' Q3 review ');
  });

  it('leaves the title alone when none is given', async () => {
    const res = await patch({ id: SESSION_ID });
    expect(res.status).toBe(200);
    expect(updates[0].title).toBeUndefined();
  });
});
