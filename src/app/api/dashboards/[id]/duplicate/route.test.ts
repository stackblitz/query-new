import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableName, type Table } from 'drizzle-orm';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';

/**
 * POST /api/dashboards/[id]/duplicate: the copy keeps each widget's
 * data source, so a tool widget and a stored 'sql' widget still refresh. The
 * DB, the warehouse, the limit check and the tool fetch are mocked; the route
 * and refreshDashboardWidgets are real.
 */

const ORG = '66666666-6666-4666-8666-666666666666';
const state = vi.hoisted(() => ({
  selects: [] as unknown[][],
  inserted: {} as Record<string, unknown[]>,
}));
vi.mock('@/lib/db', () => {
  const query = () => {
    const c: Record<string, unknown> = {
      from: () => c,
      where: () => c,
      orderBy: () => c,
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(state.selects.shift() ?? []).then(resolve),
    };
    return c;
  };
  return {
    getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
    db: {
      select: query,
      insert: (table: Table) => ({
        values: (v: unknown) => {
          const rows = (Array.isArray(v) ? v : [v]).map((r, i) => ({ id: `${getTableName(table)}-${i + 1}`, ...(r as object) }));
          (state.inserted[getTableName(table)] ??= []).push(...rows);
          return { returning: async () => rows, then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve) };
        },
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      delete: () => ({ where: async () => undefined }),
    },
  };
});
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: 'owner', email: 'o@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => ORG }));
vi.mock('@/lib/dashboard/version-manager', () => ({ createDashboardVersion: async () => null }));
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
    if (chosen) chosen.id = id ?? 'warehouse';
    return { id: id ?? 'default' };
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
// The org's connections a copy may stay bound to.
vi.mock('@/lib/warehouse/connections', () => ({
  listPortableConnections: async () => [{ id: 'finance', type: 'snowflake', label: 'Finance', default: true, enabled: true }],
}));
// SnowflakeClient.runQuery (the adapter's) on the connection resolveWarehouse returned.
const runQuery = vi.hoisted(() =>
  vi.fn(async (_conn: { id: string }, _sql: string, _options: RunQueryOptions): Promise<QueryResult> => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } })),
);
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: { id: string } | null) => conn && { runQuery: (sql: string, options: RunQueryOptions) => runQuery(conn, sql, options) },
}));
// Connection health from query outcomes is query-health.test.ts's.
vi.mock('@/lib/warehouse/query-health', () => ({ trackQueryHealth: () => async () => {} }));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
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

const { POST } = await import('./route');
const { refreshDashboardWidgets } = await import('@/lib/dashboards/refresh');

const SOURCE = {
  id: 'd1', orgId: ORG, userId: 'owner', sessionId: 's1', title: 'Spend', description: null,
  layoutConfig: null, filterDefinitions: [], filterValues: {}, viewAccess: 'private', editAccess: 'private',
  thumbnail: null, activeVersionId: null, certifiedBy: null, certifiedAt: null, createdAt: null, updatedAt: null,
};
const TOOL = { kind: 'tool', tool: 'get_cloud_spend', args: { days: 30 } };
const SQL_SOURCE = { kind: 'sql', connectionId: 'finance', query: 'SELECT 6' };
const widget = (id: string, over: Record<string, unknown>) => ({
  id, dashboardId: 'd1', type: 'table', title: id, config: { columns: ['N'], rows: [{ N: 0 }] },
  position: { x: 0, y: 0, w: 6, h: 4 }, datasetId: null, query: null, queryParams: null, dataSource: null,
  connectionId: null, sortOrder: 0, ...over,
});

beforeEach(() => {
  state.selects = [];
  state.inserted = {};
  runQuery.mockClear();
  fetchToolWidgetData.mockClear();
});

describe('POST /api/dashboards/[id]/duplicate', () => {
  it("copies each widget's data source, so a tool widget and a stored 'sql' widget still refresh", async () => {
    state.selects.push([SOURCE], [widget('tool', { dataSource: TOOL }), widget('sql', { dataSource: SQL_SOURCE, sortOrder: 1 })]);
    const res = await POST(new NextRequest('http://localhost/api/dashboards/d1/duplicate', { method: 'POST' }), { params: Promise.resolve({ id: 'd1' }) });
    expect(res.status).toBe(201);

    const copies = state.inserted.dashboard_widgets as ReturnType<typeof widget>[];
    expect(copies.map((w) => w.dataSource)).toEqual([TOOL, SQL_SOURCE]);

    // Refresh the copy as stored.
    state.selects.push(copies);
    const { results } = await refreshDashboardWidgets({
      dashboard: { id: copies[0].dashboardId, orgId: ORG, userId: 'owner' },
      requesterId: 'owner', filterDefs: [], filterValues: {}, persist: true, clientErrors: { showInputError: true },
    });
    expect(results).toEqual([
      { widget_id: copies[0].id, config: expect.objectContaining({ rows: [{ N: 2 }] }) },
      { widget_id: copies[1].id, config: expect.objectContaining({ rows: [{ N: 1 }] }) },
    ]);
    expect(fetchToolWidgetData).toHaveBeenCalledWith(ORG, TOOL, [], {});
    expect(runQuery.mock.calls.map(([conn, sql]) => [conn.id, sql])).toEqual([['finance', 'SELECT 6']]);
  });
});
