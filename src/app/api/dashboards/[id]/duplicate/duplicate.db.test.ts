import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// No warehouse or tool behind the refresh: each stands in with one row.
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
    if (chosen) chosen.id = id ?? 'warehouse';
    return { id: id ?? 'default' };
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
// SnowflakeClient.runQuery (the adapter's) on the connection resolveWarehouse returned.
const runQuery = vi.hoisted(() =>
  vi.fn(async (_conn: { id: string }, _sql: string) => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } })),
);
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: { id: string } | null) => conn && { runQuery: (sql: string) => runQuery(conn, sql) },
}));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({
  checkWarehouseLimits: async () => null,
  admitWarehouseQuery: async () => {},
  noteWarehouseQueryDuration: () => {},
}));
const fetchToolWidgetData = vi.hoisted(() => vi.fn(async () => ({ columns: ['N'], rows: [{ N: 2 }] })));
vi.mock('@/lib/dashboards/data-sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboards/data-sources')>()),
  fetchToolWidgetData,
}));

/**
 * POST /api/dashboards/[id]/duplicate against a real, migrated
 * Postgres: the copy's widgets keep their data_source, so the copied tool
 * widget and stored 'sql' widget refresh from the rows as stored. Runs only
 * with SAVED_SQL_CONNECTION_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.SAVED_SQL_CONNECTION_DB_TESTS === '1')('duplicating a dashboard against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { asc, eq } = await import('drizzle-orm');
  const { auditEvents, dashboards, dashboardWidgets, orgConfigVersions, organizations, profiles, sessions, warehouseQueryLog } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { refreshDashboardWidgets } = await import('@/lib/dashboards/refresh');
  const { POST } = await import('./route');

  const TOOL = { kind: 'tool' as const, tool: 'get_cloud_spend', args: { days: 30 } };
  const SQL_SOURCE = { kind: 'sql' as const, connectionId: 'finance', query: 'SELECT 6' };
  let sourceId: string;

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `dashboard-duplicate-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = p.id;
    const [o] = await db.insert(organizations).values({ slug: `dashboard-duplicate-${crypto.randomUUID()}`, name: 'Dashboard duplicate test org' }).returning({ id: organizations.id });
    scope.orgId = o.id;
    // The copy stays bound only to an enabled connection of the org.
    await seedOrgConfigIfEmpty(o.id, {
      orgYaml: 'connections:\n  finance:\n    type: snowflake\n    label: Finance\n    description: The finance data.\n    default: true\n    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: secret:DUPLICATE_PAT }\n',
      actor: 'dashboard-duplicate-db-test@example.test',
    });
    const [s] = await db.insert(sessions).values({ orgId: o.id, userId: p.id }).returning({ id: sessions.id });
    const [d] = await db.insert(dashboards).values({ orgId: o.id, userId: p.id, sessionId: s.id, title: 'Spend' }).returning({ id: dashboards.id });
    sourceId = d.id;
    const widget = { dashboardId: d.id, type: 'table', config: { columns: ['N'], rows: [{ N: 0 }] }, position: { x: 0, y: 0, w: 6, h: 4 } };
    await db.insert(dashboardWidgets).values([
      { ...widget, title: 'tool', dataSource: TOOL, sortOrder: 0 },
      { ...widget, title: 'sql', dataSource: SQL_SOURCE, sortOrder: 1 },
    ]);
  });

  afterAll(async () => {
    if (scope.orgId) await db.delete(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, scope.orgId));
    // Cascades to the sessions, dashboards, widgets and versions.
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    if (scope.orgId) {
      await db.delete(auditEvents).where(eq(auditEvents.orgId, scope.orgId));
      await db.delete(orgConfigVersions).where(eq(orgConfigVersions.orgId, scope.orgId));
      await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    }
    await getPool().end();
    await getLockPool().end();
  });

  it("copies each widget's data_source, and the copy's tool and 'sql' widgets refresh", async () => {
    const res = await POST(new NextRequest(`http://localhost/api/dashboards/${sourceId}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id: sourceId }) });
    expect(res.status).toBe(201);
    const copyId = ((await res.json()) as { id: string }).id;

    const copies = () => db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, copyId)).orderBy(asc(dashboardWidgets.sortOrder));
    const stored = await copies();
    expect(stored.map((w) => w.dataSource)).toEqual([TOOL, SQL_SOURCE]);

    const { results } = await refreshDashboardWidgets({
      dashboard: { id: copyId, orgId: scope.orgId, userId: scope.userId },
      requesterId: scope.userId, filterDefs: [], filterValues: {}, persist: true, clientErrors: { showInputError: true },
    });
    expect(results.filter((r) => 'error' in r)).toEqual([]);
    expect(results.map((r) => r.widget_id).sort()).toEqual(stored.map((w) => w.id).sort());
    expect(fetchToolWidgetData).toHaveBeenCalledWith(scope.orgId, TOOL, [], {});
    expect(runQuery.mock.calls.map(([conn, sql]) => [conn.id, sql])).toEqual([['finance', 'SELECT 6']]);
    expect((await copies()).map((w) => (w.config as { rows: unknown[] }).rows)).toEqual([[{ N: 2 }], [{ N: 1 }]]);
  });
});
