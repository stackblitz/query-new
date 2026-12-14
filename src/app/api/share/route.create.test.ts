import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** POST /api/share over a mocked DB: expiresInDays is validated before a link is created. */

const USER = { id: 'u-1', email: 'ann@acme.com' };
const db = vi.hoisted(() => ({ inserted: [] as { expiresAt: Date | null }[] }));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [{ id: 's-1' }] }) }),
    insert: () => ({
      values: (v: { sessionId: string; createdBy: string; expiresAt: Date | null }) => ({
        returning: async () => {
          db.inserted.push(v);
          return [{ id: 'link-1', sessionId: v.sessionId, createdBy: v.createdBy, expiresAt: v.expiresAt, isActive: true, createdAt: new Date() }];
        },
      }),
    }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => USER) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-a') }));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent: vi.fn(async () => {}) }));

const { POST } = await import('./route');

const create = (body: Record<string, unknown>) =>
  POST(new NextRequest('http://localhost/api/share', { method: 'POST', body: JSON.stringify({ sessionId: 's-1', ...body }) }));
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  db.inserted = [];
});

describe('POST /api/share expiresInDays', () => {
  it.each([
    ['a string', '7'],
    ['a non-numeric string', 'soon'],
    ['a boolean', true],
    ['an object', { days: 7 }],
    ['zero', 0],
    ['a negative number', -3],
    ['a fraction', 1.5],
    ['more than a year', 366],
    ['an enormous number', 1e12],
  ])('refuses %s with a 400 and creates no link', async (_what, expiresInDays) => {
    const res = await create({ expiresInDays });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'expiresInDays must be a whole number of days from 1 to 365' });
    expect(db.inserted).toEqual([]);
  });

  it.each([1, 7, 365])('creates a link expiring in %i days', async (days) => {
    const before = Date.now();
    const res = await create({ expiresInDays: days });
    expect(res.status).toBe(201);
    const { expiresAt } = db.inserted[0];
    expect(expiresAt).toBeInstanceOf(Date);
    // setDate counts calendar days, so a DST change may shift it by an hour.
    expect(Math.abs(expiresAt!.getTime() - before - days * DAY_MS)).toBeLessThanOrEqual(60 * 60 * 1000 + 5000);
    expect(new Date((await res.json()).shareLink.expires_at).getTime()).toBe(expiresAt!.getTime());
  });

  it.each([
    ['omitted', {}],
    ['null', { expiresInDays: null }],
  ])('creates a link that never expires when %s', async (_what, body) => {
    const res = await create(body);
    expect(res.status).toBe(201);
    expect(db.inserted).toEqual([expect.objectContaining({ expiresAt: null })]);
    expect((await res.json()).shareLink.expires_at).toBeNull();
  });
});
