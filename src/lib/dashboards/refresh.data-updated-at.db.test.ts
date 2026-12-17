import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/context')>()), resolveOrgId: async () => scope.orgId }));
// The tool answers the same rows every time: a slow-moving metric.
vi.mock('@/lib/dashboards/data-sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboards/data-sources')>()),
  fetchToolWidgetData: async () => ({ columns: ['N'], rows: [{ N: 1 }] }),
}));

// The warehouse answers every statement but a chart's aggregate, which fails.
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: async (_ctx: unknown, id?: string, chosen?: { id?: string }) => (chosen && (chosen.id = id ?? 'warehouse'), { id: 'warehouse' }) }));
// SnowflakeClient.runQuery (the adapter's) on that connection.
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: object | null) =>
    conn && {
      runQuery: async (sql: string) => {
        if (sql.includes('aggregate')) throw new Error('boom');
        return { columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } };
      },
    },
}));
// Every query checks the org's tableAccess rules, which reads org config and subscribes to its changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({
  checkWarehouseLimits: async () => null,
  admitWarehouseQuery: async () => {},
  noteWarehouseQueryDuration: () => {},
}));

/**
 * A widget row's data_updated_at against a real, migrated Postgres:
 * every persisted refresh that fully succeeds bumps it, even one whose rows came
 * back the same; a partly failed one (a chart's aggregate failing) bumps only
 * updated_at, a private refresh leaves it, and so does a move or reorder (the
 * widget PATCH), which bumps only updated_at. The dashboard GET, which every tab polls,
 * returns it. Runs only with DASHBOARD_REFRESH_DB_TESTS=1 and
 * a database (DATABASE_URL).
 */
describe.runIf(process.env.DASHBOARD_REFRESH_DB_TESTS === '1')("a widget's data_updated_at against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { dashboards, dashboardWidgets, organizations, profiles, sessions, warehouseQueryLog } = await import('@/lib/db/schema');
  const { refreshDashboardWidgets } = await import('./refresh');
  const { PATCH } = await import('@/app/api/dashboards/[id]/widgets/[widgetId]/route');
  const { GET } = await import('@/app/api/dashboards/[id]/route');

  let dashboard: { id: string; userId: string; orgId: string };
  let widgetId: string;

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `data-updated-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = p.id;
    const [o] = await db.insert(organizations).values({ slug: `data-updated-${crypto.randomUUID()}`, name: 'Data updated test org' }).returning({ id: organizations.id });
    scope.orgId = o.id;
    const [s] = await db.insert(sessions).values({ orgId: o.id, userId: p.id }).returning({ id: sessions.id });
    const [d] = await db.insert(dashboards).values({ orgId: o.id, userId: p.id, sessionId: s.id, title: 'Slow metric' }).returning({ id: dashboards.id });
    dashboard = { id: d.id, userId: p.id, orgId: o.id };
    const [w] = await db.insert(dashboardWidgets).values({
      dashboardId: d.id, type: 'table', title: 'Spend', config: { columns: [], rows: [] }, position: { x: 0, y: 0, w: 6, h: 4 }, sortOrder: 0,
      dataSource: { kind: 'tool', tool: 'get_cloud_spend', args: {} },
    }).returning({ id: dashboardWidgets.id });
    widgetId = w.id;
  });

  afterAll(async () => {
    // Cascades to the session, dashboard and widget.
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    // The refresh's query log has no cascade from the org.
    if (scope.orgId) await db.delete(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, scope.orgId));
    if (scope.orgId) await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    await getPool().end();
    await getLockPool().end();
  });

  const refresh = (persist: boolean) =>
    refreshDashboardWidgets({ dashboard, requesterId: scope.userId, filterDefs: [], filterValues: {}, persist, clientErrors: { showInputError: true } });
  const stored = async () => {
    const [row] = await db
      .select({ config: dashboardWidgets.config, updatedAt: dashboardWidgets.updatedAt, dataUpdatedAt: dashboardWidgets.dataUpdatedAt })
      .from(dashboardWidgets)
      .where(eq(dashboardWidgets.id, widgetId));
    return row;
  };

  it('starts null, and every persisted refresh bumps it, the same rows included', async () => {
    expect((await stored()).dataUpdatedAt).toBeNull();
    const [first] = (await refresh(true)).results;
    expect(first).not.toHaveProperty('error');
    const once = await stored();
    expect(once.dataUpdatedAt).toBeInstanceOf(Date);
    expect(once.dataUpdatedAt).toEqual(once.updatedAt);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await refresh(true);
    const twice = await stored();
    expect(twice.config).toEqual(once.config);
    expect(twice.dataUpdatedAt!.getTime()).toBeGreaterThan(once.dataUpdatedAt!.getTime());
  });

  it("bumps only updated_at when a chart's aggregate fails, and bumps data_updated_at again once it doesn't", async () => {
    const chartConfig = (aggregateQuery: string) => ({ type: 'bar' as const, data: [], xAxis: 'd', yAxis: 'N', aggregate: { label: 'Spend', query: aggregateQuery, values: { N: 0 } } });
    const [chart] = await db.insert(dashboardWidgets).values({
      dashboardId: dashboard.id, type: 'chart', title: 'Spend by day', config: chartConfig('SELECT 1 /* aggregate */'),
      position: { x: 0, y: 4, w: 6, h: 4 }, sortOrder: 1, query: 'SELECT 1',
    }).returning({ id: dashboardWidgets.id });
    const storedChart = async () => {
      const [row] = await db.select({ updatedAt: dashboardWidgets.updatedAt, dataUpdatedAt: dashboardWidgets.dataUpdatedAt }).from(dashboardWidgets).where(eq(dashboardWidgets.id, chart.id));
      return row;
    };
    const refreshChart = () =>
      refreshDashboardWidgets({ dashboard, requesterId: scope.userId, filterDefs: [], filterValues: {}, persist: true, widgetIds: [chart.id], clientErrors: { showInputError: true } });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const [partial] = (await refreshChart()).results;
    expect(partial).toMatchObject({ widget_id: chart.id, partial_error: expect.stringMatching(/^aggregate:/) });
    const once = await storedChart();
    expect(once.updatedAt).toBeInstanceOf(Date);
    expect(once.dataUpdatedAt).toBeNull();

    await db.update(dashboardWidgets).set({ config: chartConfig('SELECT 1') }).where(eq(dashboardWidgets.id, chart.id));
    const [complete] = (await refreshChart()).results;
    expect(complete).not.toHaveProperty('partial_error');
    expect((await storedChart()).dataUpdatedAt).toBeInstanceOf(Date);
  });

  it("leaves it on a private refresh, and on a move or reorder, which bump only updated_at", async () => {
    const before = await stored();
    await refresh(false);
    expect(await stored()).toEqual(before);

    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const body of [{ sort_order: 2 }, { position: { x: 6, y: 0, w: 6, h: 4 } }]) {
      const res = await PATCH(
        new NextRequest(`http://localhost/api/dashboards/${dashboard.id}/widgets/${widgetId}`, { method: 'PATCH', body: JSON.stringify(body) }),
        { params: Promise.resolve({ id: dashboard.id, widgetId }) },
      );
      expect(res.status).toBe(200);
    }
    const moved = await stored();
    expect(moved.updatedAt!.getTime()).toBeGreaterThan(before.updatedAt!.getTime());
    expect(moved.dataUpdatedAt).toEqual(before.dataUpdatedAt);

    const res = await GET(new NextRequest(`http://localhost/api/dashboards/${dashboard.id}`), { params: Promise.resolve({ id: dashboard.id }) });
    const { widgets } = await res.json();
    expect(widgets.find((w: { id: string }) => w.id === widgetId)).toMatchObject({ updated_at: moved.updatedAt!.toISOString(), data_updated_at: moved.dataUpdatedAt!.toISOString() });
  });
});
