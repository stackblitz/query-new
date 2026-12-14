import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * loadWidgetEditContext against a real, migrated Postgres: the
 * <editing_widget> block quotes a widget's SQL and config into the prompt, so
 * it reads only a widget of the run's dashboard in the run's org. A widget id
 * of another org's dashboard, or of another dashboard of the same org, reads
 * as none ('').
 * Runs only with WIDGET_EDIT_CONTEXT_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.WIDGET_EDIT_CONTEXT_DB_TESTS === '1')("a dashboard run's edited widget against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { dashboards, dashboardWidgets, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { loadWidgetEditContext } = await import('./dashboard-prompt');

  const position = { x: 0, y: 0, w: 1, h: 1 };
  const engineOf = () => 'Snowflake';
  const orgs: string[] = [];
  let userId = '';
  let orgA = '';
  let orgB = '';

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `widget-edit-${crypto.randomUUID()}`, name: 'Widget edit test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  /** A dashboard of `orgId` with one SQL widget. */
  async function widgetOf(orgId: string, query: string) {
    const [session] = await db.insert(sessions).values({ userId, orgId, title: 'Revenue' }).returning({ id: sessions.id });
    const [dash] = await db.insert(dashboards).values({ userId, orgId, sessionId: session.id, title: 'Revenue' }).returning({ id: dashboards.id });
    const [widget] = await db
      .insert(dashboardWidgets)
      .values({ dashboardId: dash.id, type: 'kpi', title: 'ARR', config: { value: 1 } as never, position, query, sortOrder: 0 })
      .returning({ id: dashboardWidgets.id });
    return { dashboardId: dash.id, widgetId: widget.id };
  }

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `widget-edit-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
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

  it("is the run's own widget: its SQL and config", async () => {
    const own = await widgetOf(orgA, 'SELECT 1 AS arr');
    const block = await loadWidgetEditContext(own.dashboardId, own.widgetId, orgA, engineOf);
    expect(block).toContain(`You are editing widget "ARR" (id: ${own.widgetId}).`);
    expect(block).toContain('Query: SELECT 1 AS arr');
    expect(block).toContain('Current config: {"value":1}');
  });

  it("reads no widget of another org's dashboard", async () => {
    const own = await widgetOf(orgA, 'SELECT 1');
    const foreign = await widgetOf(orgB, 'SELECT secret FROM org_b');
    expect(await loadWidgetEditContext(own.dashboardId, foreign.widgetId, orgA, engineOf)).toBe('');
    // Naming the other org's dashboard too doesn't reach it: the run's org filters it out.
    expect(await loadWidgetEditContext(foreign.dashboardId, foreign.widgetId, orgA, engineOf)).toBe('');
    // In org B's own run it reads: only the scoping kept it out above.
    expect(await loadWidgetEditContext(foreign.dashboardId, foreign.widgetId, orgB, engineOf)).toContain('Query: SELECT secret FROM org_b');
  });

  it("reads no widget of another dashboard of the same org", async () => {
    const run = await widgetOf(orgA, 'SELECT 1');
    const other = await widgetOf(orgA, 'SELECT 2');
    expect(await loadWidgetEditContext(run.dashboardId, other.widgetId, orgA, engineOf)).toBe('');
    expect(await loadWidgetEditContext(other.dashboardId, other.widgetId, orgA, engineOf)).toContain('Query: SELECT 2');
  });
});
