import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));

/**
 * PATCH /api/dashboards/[id]/widgets/[widgetId] against a real,
 * migrated Postgres: a body the int4 sort_order column or the title rule
 * would refuse gets a 400 and leaves the row as it was, where an out-of-range
 * sort_order used to reach the update and fail it as a 500. Runs only with
 * DASHBOARD_WIDGET_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.DASHBOARD_WIDGET_DB_TESTS === '1')('patching a dashboard widget against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { dashboards, dashboardWidgets, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { PATCH } = await import('./route');

  const POSITION = { x: 0, y: 0, w: 6, h: 4 };
  let dashboardId: string;
  let widgetId: string;

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `widget-patch-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = p.id;
    const [o] = await db.insert(organizations).values({ slug: `widget-patch-${crypto.randomUUID()}`, name: 'Widget patch test org' }).returning({ id: organizations.id });
    scope.orgId = o.id;
    const [s] = await db.insert(sessions).values({ orgId: o.id, userId: p.id }).returning({ id: sessions.id });
    const [d] = await db.insert(dashboards).values({ orgId: o.id, userId: p.id, sessionId: s.id, title: 'Widgets' }).returning({ id: dashboards.id });
    dashboardId = d.id;
    const [w] = await db.insert(dashboardWidgets).values({
      dashboardId: d.id, type: 'kpi', title: 'Revenue', config: { label: 'Revenue', value: 1 }, position: POSITION, sortOrder: 3,
    }).returning({ id: dashboardWidgets.id });
    widgetId = w.id;
  });

  afterAll(async () => {
    // Cascades to the session, dashboard and widget.
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    if (scope.orgId) await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    await getPool().end();
    await getLockPool().end();
  });

  const patch = (body: string) => PATCH(
    new NextRequest(`http://localhost/api/dashboards/${dashboardId}/widgets/${widgetId}`, { method: 'PATCH', body }),
    { params: Promise.resolve({ id: dashboardId, widgetId }) },
  );
  const stored = async () => {
    const [row] = await db
      .select({ title: dashboardWidgets.title, sortOrder: dashboardWidgets.sortOrder, position: dashboardWidgets.position, updatedAt: dashboardWidgets.updatedAt })
      .from(dashboardWidgets)
      .where(eq(dashboardWidgets.id, widgetId));
    return row;
  };

  it('refuses an out-of-range sort_order, a non-string or blank title, a fractional position and bad JSON with a 400, changing nothing', async () => {
    const before = await stored();
    for (const body of [
      { sort_order: 2147483648 },
      { sort_order: 1.5 },
      { title: 42 },
      { title: '  ' },
      { title: null },
      // A valid field alongside: the bad one still refuses the whole edit.
      { title: 'Renamed', sort_order: 2147483648 },
      { position: { x: 0.5, y: 0, w: 6, h: 4 } },
    ]) {
      const res = await patch(JSON.stringify(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await patch('{"title": ')).status).toBe(400);
    expect(await stored()).toEqual(before);
  });

  it('stores the int4 bounds and a valid title', async () => {
    const res = await patch(JSON.stringify({ sort_order: 2147483647, title: 'Renamed' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sort_order: 2147483647, title: 'Renamed' });
    expect((await patch(JSON.stringify({ sort_order: -2147483648 }))).status).toBe(200);
    expect(await stored()).toMatchObject({ title: 'Renamed', sortOrder: -2147483648, position: POSITION });
  });
});
