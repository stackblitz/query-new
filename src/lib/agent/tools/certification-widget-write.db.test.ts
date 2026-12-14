import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// submit_certification_review reads the org's config, which would subscribe to its changes.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));

/**
 * apply_certification_proposal's widget write against a real, migrated Postgres: it writes a widget
 * through the run's dashboard, in the run's org. dashboard_widgets has no org_id, so a write by the widget's id
 * alone would change a widget of any dashboard, in any org. A widget id of another dashboard of the same org, or
 * of another org's, changes nothing. submit_certification_review saves its review the same way, and so does a
 * review run's pre-audit (updateReviewOnRunDashboard).
 * Runs only with CERTIFICATION_WIDGET_WRITE_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.CERTIFICATION_WIDGET_WRITE_DB_TESTS === '1')("a certification fix run's widget write against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { dashboardCertificationReviews, dashboards, dashboardWidgets, organizations, profiles, runs, sessions } = await import('@/lib/db/schema');
  const { executeSubmitCertificationReview, submitCertificationReviewSchema, updateReviewOnRunDashboard, updateWidgetOnRunDashboard } = await import('./certification');

  const position = { x: 0, y: 0, w: 1, h: 1 };
  const orgs: string[] = [];
  let userId = '';
  let orgA = '';
  let orgB = '';

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `cert-widget-write-${crypto.randomUUID()}`, name: 'Certification widget write test org' }).returning({ id: organizations.id });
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
    return { sessionId: session.id, dashboardId: dash.id, widgetId: widget.id };
  }

  async function queryOf(widgetId: string): Promise<string | null> {
    const [row] = await db.select({ query: dashboardWidgets.query }).from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    return row.query;
  }

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `cert-widget-write-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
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

  it("writes the run's own widget", async () => {
    const own = await widgetOf(orgA, 'SELECT 1');
    await updateWidgetOnRunDashboard(own.widgetId, own.dashboardId, orgA, { query: 'SELECT 2', updatedAt: new Date() });
    expect(await queryOf(own.widgetId)).toBe('SELECT 2');
  });

  it('changes no widget of another dashboard of the same org', async () => {
    const run = await widgetOf(orgA, 'SELECT 1');
    const other = await widgetOf(orgA, 'SELECT other');
    await updateWidgetOnRunDashboard(other.widgetId, run.dashboardId, orgA, { query: 'SELECT 2', updatedAt: new Date() });
    expect(await queryOf(other.widgetId)).toBe('SELECT other');
    expect(await queryOf(run.widgetId)).toBe('SELECT 1');
  });

  it("changes no widget of another org's dashboard", async () => {
    const run = await widgetOf(orgA, 'SELECT 1');
    const foreign = await widgetOf(orgB, 'SELECT secret FROM org_b');
    await updateWidgetOnRunDashboard(foreign.widgetId, run.dashboardId, orgA, { query: 'SELECT 2', updatedAt: new Date() });
    expect(await queryOf(foreign.widgetId)).toBe('SELECT secret FROM org_b');
    // Naming the other org's dashboard too doesn't reach it: the run's org filters it out.
    await updateWidgetOnRunDashboard(foreign.widgetId, foreign.dashboardId, orgA, { query: 'SELECT 2', updatedAt: new Date() });
    expect(await queryOf(foreign.widgetId)).toBe('SELECT secret FROM org_b');
    // In org B's own run it writes: only the scoping kept it out above.
    await updateWidgetOnRunDashboard(foreign.widgetId, foreign.dashboardId, orgB, { query: 'SELECT 3', updatedAt: new Date() });
    expect(await queryOf(foreign.widgetId)).toBe('SELECT 3');
  });

  it("writes no pre-audit to a review of another dashboard, or of another org's", async () => {
    const reviewOf = async (d: { sessionId: string; dashboardId: string }, orgId: string) => {
      const [run] = await db.insert(runs).values({ sessionId: d.sessionId, userId, orgId, surface: 'chat' }).returning({ id: runs.id });
      const [review] = await db
        .insert(dashboardCertificationReviews)
        .values({ dashboardId: d.dashboardId, runId: run.id, requestedBy: userId, contentHash: 'h', dashboardTitle: 'Before' })
        .returning({ id: dashboardCertificationReviews.id });
      return review.id;
    };
    const titleOf = async (id: string) => (await db.select({ t: dashboardCertificationReviews.dashboardTitle }).from(dashboardCertificationReviews).where(eq(dashboardCertificationReviews.id, id)))[0].t;
    const run = await widgetOf(orgA, 'SELECT 1');
    const other = await widgetOf(orgA, 'SELECT 1');
    const foreign = await widgetOf(orgB, 'SELECT 1');
    const otherReview = await reviewOf(other, orgA);
    const foreignReview = await reviewOf(foreign, orgB);
    expect(await updateReviewOnRunDashboard(otherReview, run.dashboardId, orgA, { dashboardTitle: 'After' })).toBe(false);
    expect(await titleOf(otherReview)).toBe('Before');
    expect(await updateReviewOnRunDashboard(foreignReview, foreign.dashboardId, orgA, { dashboardTitle: 'After' })).toBe(false);
    expect(await titleOf(foreignReview)).toBe('Before');
    // On its own dashboard, in its org, it writes: only the scoping kept it out above.
    expect(await updateReviewOnRunDashboard(foreignReview, foreign.dashboardId, orgB, { dashboardTitle: 'After' })).toBe(true);
    expect(await titleOf(foreignReview)).toBe('After');
  });

  it("saves no review of another org's dashboard", async () => {
    const foreign = await widgetOf(orgB, 'SELECT 1');
    const [run] = await db.insert(runs).values({ sessionId: foreign.sessionId, userId, orgId: orgB, surface: 'chat' }).returning({ id: runs.id });
    const [review] = await db
      .insert(dashboardCertificationReviews)
      .values({ dashboardId: foreign.dashboardId, runId: run.id, requestedBy: userId, contentHash: 'h' })
      .returning({ id: dashboardCertificationReviews.id });
    const statusOf = async () => (await db.select({ status: dashboardCertificationReviews.status }).from(dashboardCertificationReviews).where(eq(dashboardCertificationReviews.id, review.id)))[0].status;
    const args = submitCertificationReviewSchema.parse({ summary: 'Every widget passes.', widgets: [], fix_plan: {} });
    await expect(executeSubmitCertificationReview(args, { runId: run.id, dashboardId: foreign.dashboardId, orgId: orgA }))
      .rejects.toThrow('This review was stopped before the result was saved.');
    expect(await statusOf()).toBe('running');
    // In org B's own run it saves: only the scoping kept it out above.
    await executeSubmitCertificationReview(args, { runId: run.id, dashboardId: foreign.dashboardId, orgId: orgB });
    expect(await statusOf()).not.toBe('running');
  });
});
