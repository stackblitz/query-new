import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * update/remove_dashboard_widget against a real, migrated Postgres: they reach a widget through the
 * run's dashboard, in the run's org. dashboard_widgets has no org_id, so a widget id of another org's dashboard
 * changes nothing, even when the call names that dashboard. Runs only with DASHBOARD_WIDGET_DB_TESTS=1 and
 * DATABASE_URL.
 */
describe.runIf(process.env.DASHBOARD_WIDGET_DB_TESTS === '1')("an agent widget edit against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { dashboards, dashboardWidgets, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { executeRemoveDashboardWidget, executeUpdateDashboardWidget } = await import('./dashboard');

  const position = { x: 0, y: 0, w: 1, h: 1 };
  const orgs: string[] = [];
  let userId = '';
  let orgA = '';
  let orgB = '';

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `widget-scope-${crypto.randomUUID()}`, name: 'Widget scope test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  /** A dashboard of `orgId` with one widget. */
  async function widgetOf(orgId: string) {
    const [session] = await db.insert(sessions).values({ userId, orgId, title: 'Revenue' }).returning({ id: sessions.id });
    const [dash] = await db.insert(dashboards).values({ userId, orgId, sessionId: session.id, title: 'Revenue' }).returning({ id: dashboards.id });
    const [widget] = await db
      .insert(dashboardWidgets)
      .values({ dashboardId: dash.id, type: 'kpi', title: 'ARR', config: { value: 1 } as never, position, sortOrder: 0 })
      .returning({ id: dashboardWidgets.id });
    return { dashboardId: dash.id, widgetId: widget.id };
  }

  async function titleOf(widgetId: string): Promise<string | null | undefined> {
    const [row] = await db.select({ title: dashboardWidgets.title }).from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    return row?.title;
  }

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `widget-scope-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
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

  it("edits and removes the run's own widget", async () => {
    const own = await widgetOf(orgA);
    await executeUpdateDashboardWidget({ widget_id: own.widgetId, title: 'MRR' }, own.dashboardId, orgA);
    expect(await titleOf(own.widgetId)).toBe('MRR');
    await executeRemoveDashboardWidget({ widget_id: own.widgetId }, own.dashboardId, orgA);
    expect(await titleOf(own.widgetId)).toBeUndefined();
  });

  it("changes no widget of another org's dashboard", async () => {
    const run = await widgetOf(orgA);
    const foreign = await widgetOf(orgB);
    for (const dashboardId of [run.dashboardId, foreign.dashboardId]) {
      // Naming the other org's dashboard doesn't reach it either: the run's org filters it out.
      await expect(executeUpdateDashboardWidget({ widget_id: foreign.widgetId, title: 'MRR' }, dashboardId, orgA)).rejects.toThrow(/not found on this dashboard/);
      await expect(executeRemoveDashboardWidget({ widget_id: foreign.widgetId }, dashboardId, orgA)).rejects.toThrow(/not found on this dashboard/);
    }
    expect(await titleOf(foreign.widgetId)).toBe('ARR');
    expect(await titleOf(run.widgetId)).toBe('ARR');
    // In org B's own run it writes: only the scoping kept it out above.
    await executeUpdateDashboardWidget({ widget_id: foreign.widgetId, title: 'MRR' }, foreign.dashboardId, orgB);
    expect(await titleOf(foreign.widgetId)).toBe('MRR');
  });
});
