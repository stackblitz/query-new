import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'rebind@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));

/**
 * GET / PUT /api/dashboards/[id]/widgets/[widgetId]/connection against a real, migrated Postgres and config
 * store: an editor rebinds an unbound widget to one of the org's enabled connections, which its refresh then runs on
 * (widgetSqlSource); a viewer can't, and another org's connection id, or a disabled one, is refused. Runs only with
 * DASHBOARD_WIDGET_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.DASHBOARD_WIDGET_DB_TESTS === '1')('rebinding an unbound widget against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { auditEvents, dashboards, dashboardWidgets, orgConfigVersions, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { widgetSqlSource } = await import('@/lib/dashboards/data-sources');
  const { GET, PUT } = await import('./route');

  const ACTOR = 'widget-rebind-db-test@example.test';
  const entry = (id: string, extra = '') =>
    `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} data.\n${extra}    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: secret:REBIND_PAT }\n`;
  const position = { x: 0, y: 0, w: 1, h: 1 };
  const orgs: string[] = [];
  const users: string[] = [];
  let orgA = '';
  let owner = '';
  let viewer = '';
  let dashboardId = '';
  const widget: Record<'column' | 'own' | 'bound', string> = { column: '', own: '', bound: '' };

  async function org(orgYaml: string): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `rebind-${crypto.randomUUID()}`, name: 'Widget rebind test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    await seedOrgConfigIfEmpty(o.id, { orgYaml, actor: ACTOR });
    return o.id;
  }
  async function user(): Promise<string> {
    const [p] = await db.insert(profiles).values({ email: `rebind-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    users.push(p.id);
    return p.id;
  }

  beforeAll(async () => {
    owner = await user();
    viewer = await user();
    orgA = await org(`connections:\n${entry('a_main', '    default: true\n')}${entry('a_other')}${entry('a_off', '    enabled: false\n')}`);
    await org(`connections:\n${entry('b_only', '    default: true\n')}`);
    const [s] = await db.insert(sessions).values({ orgId: orgA, userId: owner }).returning({ id: sessions.id });
    // Viewable by the org, editable by its owner only.
    const [d] = await db.insert(dashboards).values({ orgId: orgA, userId: owner, sessionId: s.id, title: 'Rebind', viewAccess: 'org' }).returning({ id: dashboards.id });
    dashboardId = d.id;
    const rows = await db.insert(dashboardWidgets).values([
      { dashboardId, type: 'kpi', title: 'Column', config: {} as never, position, query: 'SELECT 1', connectionId: 'unbound:snowflake:finance', sortOrder: 0 },
      { dashboardId, type: 'kpi', title: 'Own', config: {} as never, position, dataSource: { kind: 'sql', connectionId: 'unbound:b_only', query: 'SELECT 2' }, sortOrder: 1 },
      { dashboardId, type: 'kpi', title: 'Bound', config: {} as never, position, query: 'SELECT 3', connectionId: 'a_main', sortOrder: 2 },
    ]).returning({ id: dashboardWidgets.id, title: dashboardWidgets.title });
    widget.column = rows.find((r) => r.title === 'Column')!.id;
    widget.own = rows.find((r) => r.title === 'Own')!.id;
    widget.bound = rows.find((r) => r.title === 'Bound')!.id;
    scope.orgId = orgA;
  });

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(dashboards).where(inArray(dashboards.orgId, orgs));
      await db.delete(sessions).where(inArray(sessions.orgId, orgs));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (users.length) await db.delete(profiles).where(inArray(profiles.id, users));
    await getPool().end();
    await getLockPool().end();
  });

  const url = (widgetId: string) => `http://localhost/api/dashboards/${dashboardId}/widgets/${widgetId}/connection`;
  const ctx = (widgetId: string) => ({ params: Promise.resolve({ id: dashboardId, widgetId }) });
  const choices = (as: string, widgetId = widget.column) => {
    scope.userId = as;
    return GET(new NextRequest(url(widgetId)), ctx(widgetId));
  };
  const rebind = (as: string, widgetId: string, connectionId: unknown) => {
    scope.userId = as;
    return PUT(new NextRequest(url(widgetId), { method: 'PUT', body: JSON.stringify({ connection_id: connectionId }) }), ctx(widgetId));
  };
  const stored = async (widgetId: string) => {
    const [row] = await db
      .select({ query: dashboardWidgets.query, queryParams: dashboardWidgets.queryParams, connectionId: dashboardWidgets.connectionId, dataSource: dashboardWidgets.dataSource })
      .from(dashboardWidgets)
      .where(eq(dashboardWidgets.id, widgetId));
    return row;
  };

  it("lists an editor the org's enabled connections, default first, and a viewer none", async () => {
    const res = await choices(owner);
    expect(res.status).toBe(200);
    expect((await res.json()).connections.map((c: { id: string }) => c.id)).toEqual(['a_main', 'a_other']);
    expect((await choices(viewer)).status).toBe(403);
  });

  it("refuses a viewer, another org's connection id and a disabled connection, changing nothing", async () => {
    const before = await stored(widget.column);
    expect((await rebind(viewer, widget.column, 'a_other')).status).toBe(403);
    for (const id of ['b_only', 'a_off', 'unbound:snowflake:a_other', 5]) {
      const res = await rebind(owner, widget.column, id);
      expect(res.status, String(id)).toBe(400);
      expect((await res.json()).error).toBe(`${JSON.stringify(id)} is not an enabled connection of this org.`);
    }
    expect(await stored(widget.column)).toEqual(before);
  });

  it('rebinds an editor\'s unbound widget, so its refresh runs on the picked connection', async () => {
    const res = await rebind(owner, widget.column, 'a_other');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: widget.column, connection_id: 'a_other' });
    const row = await stored(widget.column);
    expect(row.connectionId).toBe('a_other');
    expect(widgetSqlSource(row)).toMatchObject({ connectionId: 'a_other', query: 'SELECT 1' });
  });

  it("drops a 'sql' source's own unbound id, which shadows the column, and keeps its other keys", async () => {
    expect((await rebind(owner, widget.own, 'a_main')).status).toBe(200);
    const row = await stored(widget.own);
    expect(row).toMatchObject({ connectionId: 'a_main', dataSource: { kind: 'sql', query: 'SELECT 2' } });
    expect(row.dataSource).not.toHaveProperty('connectionId');
    expect(widgetSqlSource(row)).toMatchObject({ connectionId: 'a_main' });
  });

  it("refuses a widget that isn't unbound, leaving it on its connection", async () => {
    expect((await rebind(owner, widget.bound, 'a_other')).status).toBe(409);
    expect((await stored(widget.bound)).connectionId).toBe('a_main');
  });
});
