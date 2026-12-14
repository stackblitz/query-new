import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// No org config is saved; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));

/**
 * A drill-down's paper against a real, migrated Postgres: the seed
 * the widget-chat route writes (its message, with the drill-down source in
 * metadata, and its chart artifact at QUERY_MAX_LIMIT) is read with raw SQL
 * (the metadata's source, the chart's row count) that the unit tests mock.
 * The paper opens with a line naming the chart and its dashboard, not the
 * seed's SQL and raw JSON, then the chart: with its SQL when a re-run at
 * Refresh's limit returns the same rows, else as a snapshot.
 * Runs only with PAPER_DRILLDOWN_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.PAPER_DRILLDOWN_DB_TESTS === '1')("a drill-down chat's paper against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { artifacts, dashboards, dashboardWidgets, messages, organizations, papers, profiles, runs, sessions } = await import('@/lib/db/schema');
  const { buildDrilldownMetadata, buildDrilldownSeedMessage, buildSeedArtifact } = await import('@/lib/dashboard/drilldown');
  const { createPaperFromSession } = await import('./from-session');

  const scope = { orgId: '', userId: '' };
  const SQL = 'SELECT plan, mrr FROM revenue';

  /** A drill-down from a chart widget with `rows` rows, as the widget-chat route opens it, and one finished follow-up. */
  async function drilldown(rows: number): Promise<string> {
    const [dashSession] = await db.insert(sessions).values({ orgId: scope.orgId, userId: scope.userId, title: 'Revenue' }).returning({ id: sessions.id });
    const [dash] = await db.insert(dashboards).values({ orgId: scope.orgId, userId: scope.userId, sessionId: dashSession.id, title: 'Revenue' }).returning();
    const config = { type: 'bar', title: 'MRR by plan', xAxis: 'plan', yAxis: 'mrr', data: Array.from({ length: rows }, (_, i) => ({ plan: `p${i}`, mrr: i })) };
    const [widget] = await db
      .insert(dashboardWidgets)
      .values({ dashboardId: dash.id, type: 'chart', title: 'MRR by plan', config: config as never, position: { x: 0, y: 0, w: 1, h: 1 }, query: SQL, sortOrder: 0 })
      .returning();

    const start = Date.now() - 3_600_000;
    const [session] = await db.insert(sessions).values({ orgId: scope.orgId, userId: scope.userId, title: 'Drilldown on MRR by plan' }).returning({ id: sessions.id });
    const [seed] = await db
      .insert(messages)
      .values({ sessionId: session.id, role: 'assistant', content: buildDrilldownSeedMessage(dash, widget, SQL, new Date(start)), metadata: buildDrilldownMetadata(dash, widget), createdAt: new Date(start) })
      .returning({ id: messages.id });
    await db.insert(artifacts).values(buildSeedArtifact(widget, session.id, seed.id, SQL)!);

    const startedAt = new Date(start + 2000);
    await db.insert(runs).values({ orgId: scope.orgId, sessionId: session.id, userId: scope.userId, surface: 'drilldown', status: 'completed', startedAt, completedAt: startedAt });
    await db.insert(messages).values([
      { sessionId: session.id, role: 'user', content: 'Why did Pro dip?', createdByUserId: scope.userId, createdAt: new Date(start + 1000) },
      { sessionId: session.id, role: 'assistant', content: 'Churn in October.', createdAt: new Date(start + 3000) },
    ]);
    return session.id;
  }

  beforeAll(async () => {
    const [me] = await db.insert(profiles).values({ email: `paper-drilldown-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = me.id;
    const [org] = await db.insert(organizations).values({ slug: `paper-drilldown-${crypto.randomUUID()}`, name: 'Drill-down paper org' }).returning({ id: organizations.id });
    scope.orgId = org.id;
  });

  afterAll(async () => {
    if (scope.orgId) {
      // Papers and dashboards first, then the sessions (their messages, artifacts and runs cascade).
      await db.delete(papers).where(eq(papers.orgId, scope.orgId));
      await db.delete(dashboards).where(eq(dashboards.orgId, scope.orgId));
      await db.delete(sessions).where(eq(sessions.orgId, scope.orgId));
      await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    }
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    await getPool().end();
    await getLockPool().end();
  });

  it("opens with the chart's source in place of the seed's SQL and raw JSON, then the chart with its SQL", async () => {
    const made = await createPaperFromSession({ sessionId: await drilldown(3), userId: scope.userId, orgId: scope.orgId, email: 'u@example.test', appUrl: 'https://q.example' });
    if (!made.ok) throw new Error(made.error);
    const text = made.paper.contentText;
    expect(text).toMatch(/^From MRR by plan on the Revenue dashboard\./);
    expect(text).not.toContain('Loaded dashboard context');
    expect(text).not.toContain(SQL);
    expect(made).toMatchObject({ blocks: 1, refreshable: 1, snapshotOnly: [], warnings: [] });
  });

  it('puts a seed chart with as many rows as Refresh returns in as a snapshot, saying why', async () => {
    const made = await createPaperFromSession({ sessionId: await drilldown(500), userId: scope.userId, orgId: scope.orgId, email: 'u@example.test' });
    if (!made.ok) throw new Error(made.error);
    expect(made).toMatchObject({ blocks: 1, refreshable: 0, snapshotOnly: ['MRR by plan'] });
    expect(made.warnings).toEqual([expect.stringMatching(/^"MRR by plan" is a snapshot: its SQL ran with a 1000-row limit/)]);
  });
});
