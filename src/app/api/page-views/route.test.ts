import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * POST /api/page-views: what a view stores, bounded per field, and the
 * per-user limit on how many it stores. The DB and auth are mocked.
 */

const DASHBOARD_ID = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({ user: { id: 'user-1', email: 'a@example.com' } as { id: string; email: string } | null, inserted: [] as Record<string, unknown>[] }));
const { resetLimits } = vi.hoisted(() => ({ resetLimits: [] as Array<() => void> }));
vi.mock('@/lib/auth/rate-window', async (importOriginal) => {
  const { windowLimiter } = await importOriginal<typeof import('@/lib/auth/rate-window')>();
  return { windowLimiter: (...args: Parameters<typeof windowLimiter>) => {
    const limiter = windowLimiter(...args);
    resetLimits.push(() => limiter.reset());
    return limiter;
  } };
});
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => h.user) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
vi.mock('@/lib/db', () => ({ db: { insert: () => ({ values: async (values: Record<string, unknown>) => void h.inserted.push(values) }) } }));

const { POST } = await import('./route');

const view = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/page-views', { method: 'POST', body: JSON.stringify(body), headers: { 'user-agent': 'test-agent' } }));

beforeEach(() => {
  h.user = { id: 'user-1', email: 'a@example.com' };
  h.inserted.length = 0;
  for (const reset of resetLimits) reset();
});

describe('POST /api/page-views', () => {
  it('stores a view as the tracker sends it', async () => {
    const res = await view({ path: `/dashboard/${DASHBOARD_ID}`, referrer: '/history', session_id: 'tab-1' });
    expect(res.status).toBe(204);
    expect(h.inserted).toEqual([{
      orgId: 'org-1', userId: 'user-1', visitedPath: `/dashboard/${DASHBOARD_ID}`, dashboardId: DASHBOARD_ID,
      sessionId: 'tab-1', referrer: '/history', userAgent: 'test-agent',
    }]);
  });

  it('cuts the path, referrer and tab id to 2,048 characters', async () => {
    const long = `/${'x'.repeat(100_000)}`;
    expect((await view({ path: long, referrer: long, session_id: long })).status).toBe(204);
    const [row] = h.inserted;
    expect(row.visitedPath).toBe(long.slice(0, 2048));
    expect(row.referrer).toBe(long.slice(0, 2048));
    expect(row.sessionId).toBe(long.slice(0, 2048));
  });

  it('stores no referrer or tab id that is not a string', async () => {
    await view({ path: '/history', referrer: { x: 1 }, session_id: ['a'] });
    expect(h.inserted[0]).toMatchObject({ referrer: null, sessionId: null });
  });

  it.each([[{}], [{ path: 42 }], [{ path: '' }], [null]])('stores nothing for %j', async (body) => {
    expect((await view(body)).status).toBe(204);
    expect(h.inserted).toEqual([]);
  });

  it('stores nothing signed out', async () => {
    h.user = null;
    expect((await view({ path: '/history' })).status).toBe(204);
    expect(h.inserted).toEqual([]);
  });

  it('refuses a user past 120 views a minute, and only that user', async () => {
    for (let i = 0; i < 120; i++) expect((await view({ path: `/p${i}` })).status).toBe(204);
    const refused = await view({ path: '/one-too-many' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe('60');
    expect(h.inserted).toHaveLength(120);

    h.user = { id: 'user-2', email: 'b@example.com' };
    expect((await view({ path: '/history' })).status).toBe(204);
    expect(h.inserted).toHaveLength(121);
  });
});
