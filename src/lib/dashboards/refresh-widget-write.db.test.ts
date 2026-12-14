import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * A refresh's widget write (saveRefreshedWidget) against a real, migrated Postgres: it writes a widget
 * through its dashboard, in the dashboard's org. dashboard_widgets has no org_id, so a write by the widget's id alone
 * would change a widget of any dashboard, in any org. A widget id of another dashboard of the same org, or of another
 * org's, changes nothing. Runs only with DASHBOARD_REFRESH_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.DASHBOARD_REFRESH_DB_TESTS === '1')("a refresh's widget write against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { dashboards, dashboardWidgets, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { saveRefreshedWidget } = await import('./refresh');

  const orgs: string[] = [];
  let userId = '';
  let orgA = '';
  let orgB = '';

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `refresh-widget-write-${crypto.randomUUID()}`, name: 'Refresh widget write test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  /** A dashboard of `orgId` with one KPI widget showing `value`. */
  async function widgetOf(orgId: string, value: number) {
    const [session] = await db.insert(sessions).values({ userId, orgId, title: 'Revenue' }).returning({ id: sessions.id });
    const [dash] = await db.insert(dashboards).values({ userId, orgId, sessionId: session.id, title: 'Revenue' }).returning({ id: dashboards.id });
    const [widget] = await db
      .insert(dashboardWidgets)
      .values({ dashboardId: dash.id, type: 'kpi', title: 'ARR', config: { value } as never, position: { x: 0, y: 0, w: 1, h: 1 }, sortOrder: 0 })
      .returning({ id: dashboardWidgets.id });
    return { dashboard: { id: dash.id, orgId }, widgetId: widget.id };
  }

  async function valueOf(widgetId: string): Promise<unknown> {
    const [row] = await db.select({ config: dashboardWidgets.config }).from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    return (row.config as { value?: unknown }).value;
  }

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `refresh-widget-write-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = user.id;
    orgA = await org();
    orgB = await org();
  });

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(dashboards).where(inArray(dashboards.orgId, orgs));
      await db.delete(sessions).where(inArray(sessions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (userId) await db.delete(profiles).where(eq(profiles.id, userId));
    await getPool().end();
    await getLockPool().end();
  });

  it("writes the dashboard's own widget", async () => {
    const own = await widgetOf(orgA, 1);
    await saveRefreshedWidget(own.dashboard, own.widgetId, { config: { value: 2 } as never });
    expect(await valueOf(own.widgetId)).toBe(2);
  });

  it('changes no widget of another dashboard of the same org', async () => {
    const refreshed = await widgetOf(orgA, 1);
    const other = await widgetOf(orgA, 7);
    await saveRefreshedWidget(refreshed.dashboard, other.widgetId, { config: { value: 2 } as never });
    expect(await valueOf(other.widgetId)).toBe(7);
  });

  it("changes no widget of another org's dashboard", async () => {
    const foreign = await widgetOf(orgB, 7);
    // Naming the other org's dashboard with this org doesn't reach it: the org filters it out.
    await saveRefreshedWidget({ id: foreign.dashboard.id, orgId: orgA }, foreign.widgetId, { config: { value: 2 } as never });
    expect(await valueOf(foreign.widgetId)).toBe(7);
    // In its own org it writes: only the scoping kept it out above.
    await saveRefreshedWidget(foreign.dashboard, foreign.widgetId, { config: { value: 3 } as never });
    expect(await valueOf(foreign.widgetId)).toBe(3);
  });
});
