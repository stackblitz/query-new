import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * loadDrilldownConnectionId against a real, migrated Postgres: the
 * drill-down prompt names the engine of the connection the seed artifact
 * recorded, else of the widget the seed message names. Only an artifact of a
 * session of the run's org, and a widget of its org, is read; a seed naming
 * another org's dashboard and widget reads as none (the default's engine).
 * Runs only with DRILLDOWN_CONNECTION_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DRILLDOWN_CONNECTION_DB_TESTS === '1')("a drill-down's source connection against Postgres", async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { artifacts, dashboards, dashboardWidgets, messages, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { buildDrilldownMetadata } = await import('@/lib/dashboard/drilldown');
  const { loadDrilldownConnectionId } = await import('./dashboard-prompt');

  const position = { x: 0, y: 0, w: 1, h: 1 };
  const orgs: string[] = [];
  let userId = '';
  let orgA = '';
  let orgB = '';

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `drilldown-${crypto.randomUUID()}`, name: 'Drill-down test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  /** A dashboard of `orgId` with one SQL widget stored on `connectionId`. */
  async function widgetOf(orgId: string, connectionId: string | null) {
    const [session] = await db.insert(sessions).values({ userId, orgId, title: 'Revenue' }).returning({ id: sessions.id });
    const [dash] = await db.insert(dashboards).values({ userId, orgId, sessionId: session.id, title: 'Revenue' }).returning();
    const [widget] = await db
      .insert(dashboardWidgets)
      .values({ dashboardId: dash.id, type: 'kpi', title: 'ARR', config: { value: 1 } as never, position, query: 'SELECT 1', connectionId, sortOrder: 0 })
      .returning();
    return { dash, widget };
  }

  /**
   * A drill-down session of `orgId` whose seed message names the widget, with a seed artifact when `seed` is
   * given: re-runnable (with a query) on `seed.connectionId`, or not.
   */
  async function drilldownSession(
    orgId: string,
    source: Awaited<ReturnType<typeof widgetOf>>,
    seed?: { connectionId: string | null; rerunnable: boolean },
  ): Promise<string> {
    const [session] = await db.insert(sessions).values({ userId, orgId, title: 'Drilldown on ARR' }).returning({ id: sessions.id });
    const [message] = await db
      .insert(messages)
      .values({ sessionId: session.id, role: 'assistant', content: 'seed', metadata: buildDrilldownMetadata(source.dash, source.widget) })
      .returning({ id: messages.id });
    if (seed) {
      await db.insert(artifacts).values({
        sessionId: session.id,
        messageId: message.id,
        type: 'table',
        title: 'ARR',
        data: { columns: [], rows: [] } as never,
        ...(seed.rerunnable && { query: 'SELECT 1', queryParams: { limit: 1000 }, connectionId: seed.connectionId }),
      });
    }
    return session.id;
  }

  /** A later reply in `sessionId` with a re-runnable artifact on `connectionId`, as a follow-up run saves it. */
  async function laterReplyArtifact(sessionId: string, connectionId: string): Promise<void> {
    const [reply] = await db
      .insert(messages)
      .values({ sessionId, role: 'assistant', content: 'reply', createdAt: new Date(Date.now() + 60_000) })
      .returning({ id: messages.id });
    await db.insert(artifacts).values({
      sessionId,
      messageId: reply.id,
      type: 'table',
      title: 'ARR by region',
      data: { columns: [], rows: [] } as never,
      query: 'SELECT 2',
      queryParams: { limit: 1000 },
      connectionId,
    });
  }

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `drilldown-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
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

  it("is the org's own widget's connection, or none when it records none", async () => {
    expect(await loadDrilldownConnectionId(await drilldownSession(orgA, await widgetOf(orgA, 'finance')), orgA)).toBe('finance');
    expect(await loadDrilldownConnectionId(await drilldownSession(orgA, await widgetOf(orgA, null)), orgA)).toBeUndefined();
  });

  it("reads no widget of another org, whatever the seed names", async () => {
    const foreign = await widgetOf(orgB, 'finance');
    expect(await loadDrilldownConnectionId(await drilldownSession(orgA, foreign), orgA)).toBeUndefined();
    // The same seed in org B's own session reads it: only the org filter kept it out above.
    expect(await loadDrilldownConnectionId(await drilldownSession(orgB, foreign), orgB)).toBe('finance');
  });

  it("is the seed artifact's connection after the widget moves to another connection or is deleted", async () => {
    const source = await widgetOf(orgA, 'finance');
    const session = await drilldownSession(orgA, source, { connectionId: 'finance', rerunnable: true });
    await db.update(dashboardWidgets).set({ connectionId: 'app_db' }).where(eq(dashboardWidgets.id, source.widget.id));
    expect(await loadDrilldownConnectionId(session, orgA)).toBe('finance');
    await db.delete(dashboardWidgets).where(eq(dashboardWidgets.id, source.widget.id));
    expect(await loadDrilldownConnectionId(session, orgA)).toBe('finance');
  });

  it("is none when the seed artifact re-runs on the default, and the live widget's when it isn't re-runnable", async () => {
    expect(await loadDrilldownConnectionId(await drilldownSession(orgA, await widgetOf(orgA, 'finance'), { connectionId: null, rerunnable: true }), orgA)).toBeUndefined();
    expect(await loadDrilldownConnectionId(await drilldownSession(orgA, await widgetOf(orgA, 'finance'), { connectionId: null, rerunnable: false }), orgA)).toBe('finance');
  });

  it("reads the seed message's artifact, not a later reply's on another connection", async () => {
    const onDefault = await drilldownSession(orgA, await widgetOf(orgA, 'finance'), { connectionId: null, rerunnable: true });
    await laterReplyArtifact(onDefault, 'app_db');
    expect(await loadDrilldownConnectionId(onDefault, orgA)).toBeUndefined();
    // A seed with no re-runnable artifact falls back to the widget, not to the reply's artifact.
    const granular = await drilldownSession(orgA, await widgetOf(orgA, 'finance'), { connectionId: null, rerunnable: false });
    await laterReplyArtifact(granular, 'app_db');
    expect(await loadDrilldownConnectionId(granular, orgA)).toBe('finance');
  });

  it("reads no seed artifact of another org's session", async () => {
    const source = await widgetOf(orgB, 'finance');
    const session = await drilldownSession(orgB, source, { connectionId: 'finance', rerunnable: true });
    expect(await loadDrilldownConnectionId(session, orgA)).toBeUndefined();
    expect(await loadDrilldownConnectionId(session, orgB)).toBe('finance');
  });

  it('reads none for a session with no drill-down seed', async () => {
    const [session] = await db.insert(sessions).values({ userId, orgId: orgA, title: 'Chat' }).returning({ id: sessions.id });
    await db.insert(messages).values({ sessionId: session.id, role: 'user', content: 'hi' });
    expect(await loadDrilldownConnectionId(session.id, orgA)).toBeUndefined();
  });
});
