import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * POST /api/dashboards/[id]/widgets/[widgetId]/chat: open a drilldown chat
 * seeded with the widget's SQL as run. The DB and auth are mocked; access,
 * range binding and the seed builders are the real ones.
 */

let currentUser: { id: string; email: string } | null = { id: 'u', email: 'u@example.com' };
const selects: unknown[][] = [];
const inserts: Array<{ values: Record<string, unknown> }> = [];

vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      const c: Record<string, unknown> = {
        from: () => c,
        where: () => c,
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(selects.shift() ?? []).then(resolve),
      };
      return c;
    },
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ values });
        const id = `row${inserts.length}`;
        return {
          returning: async () => [{ id }],
          then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
        };
      },
    }),
  },
}));
const getAuthenticatedUser = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser }));
// The org's enabled connections: 'finance', its default, and 'ops'.
const resolveConnectionId = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake/resolve')>();
  resolveConnectionId.mockImplementation(async (_orgId: string, id?: string) => {
    if (id === undefined) return 'finance';
    if (id !== 'finance' && id !== 'ops') throw new actual.WarehouseConnectionError(`Warehouse connection: connection "${id}" is disabled`);
    return id;
  });
  return { ...actual, resolveConnectionId };
});

// After the one-time pin of unset saved SQL: a widget with no connection records the default.
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => true }));

const { GET, POST } = await import('./route');

const DASHBOARD = {
  id: 'd1',
  title: 'Revenue',
  userId: 'u',
  viewAccess: 'private',
  editAccess: 'private',
  filterValues: { range_preset: 'custom', range_start: '2026-08-01', range_end: '2026-10-31' },
  filterDefinitions: [],
};
const PINNED = { preset: 'custom', start: '2025-01-01', end: '2025-12-31' };
const SQL = 'SELECT month, arr FROM t WHERE d BETWEEN :range_start AND :range_end';
const chart = (config: Record<string, unknown> = {}) => ({
  id: 'w1',
  dashboardId: 'd1',
  type: 'chart',
  title: 'ARR',
  query: SQL,
  queryParams: null,
  config: { type: 'bar', data: [{ MONTH: 'Aug', ARR: 1 }], xAxis: 'MONTH', yAxis: 'ARR', ...config },
});

function open(headers?: Record<string, string>) {
  return POST(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1/chat', { method: 'POST', headers }), {
    params: Promise.resolve({ id: 'd1', widgetId: 'w1' }),
  });
}

const seedArtifact = () => inserts.find((i) => 'type' in i.values && 'data' in i.values)?.values;
const seedMessage = () => inserts.find((i) => i.values.role === 'assistant')?.values.content as string;

beforeEach(() => {
  resolveConnectionId.mockClear();
  getAuthenticatedUser.mockReset().mockImplementation(async () => currentUser);
  currentUser = { id: 'u', email: 'u@example.com' };
  selects.length = 0;
  inserts.length = 0;
});

// A prefetch or a cross-site link must not start a chat as the viewer.
describe('GET /api/dashboards/[id]/widgets/[widgetId]/chat', () => {
  it('writes nothing, reads no user, and lands on the dashboard', async () => {
    const res = await GET(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1/chat'), {
      params: Promise.resolve({ id: 'd1', widgetId: 'w1' }),
    });
    expect(inserts).toEqual([]);
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/dashboard/d1');
  });
});

describe('POST /api/dashboards/[id]/widgets/[widgetId]/chat', () => {
  it('redirects a signed-out user to login, back to the dashboard (a callback is a GET)', async () => {
    currentUser = null;
    const res = await open();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/login?callbackUrl=%2Fdashboard%2Fd1');
  });

  it('returns 404 for a missing dashboard', async () => {
    selects.push([]);
    const res = await open();
    expect(res.status).toBe(404);
  });

  it("returns 403 for a private dashboard the user doesn't own", async () => {
    selects.push([{ ...DASHBOARD, userId: 'someone-else' }]);
    const res = await open();
    expect(res.status).toBe(403);
  });

  it('returns 404 for a widget not on the dashboard', async () => {
    selects.push([DASHBOARD], []);
    const res = await open();
    expect(res.status).toBe(404);
  });

  it('writes nothing when access is denied', async () => {
    selects.push([{ ...DASHBOARD, userId: 'someone-else' }]);
    await open();
    expect(inserts).toEqual([]);
  });

  it('redirects to the new drilldown chat, as a GET', async () => {
    selects.push([DASHBOARD], [chart()]);
    const res = await open();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/chat/row1');
  });

  it("seeds the artifact with the dashboard's range bound into the SQL", async () => {
    selects.push([DASHBOARD], [chart()]);
    await open();
    expect(seedArtifact()).toMatchObject({
      query: "SELECT month, arr FROM t WHERE d BETWEEN '2026-08-01' AND '2026-10-31'",
    });
  });

  it("binds a chart's pinned window over the dashboard's range in the artifact SQL", async () => {
    selects.push([DASHBOARD], [chart({ timeRange: PINNED })]);
    await open();
    expect(seedArtifact()).toMatchObject({
      query: "SELECT month, arr FROM t WHERE d BETWEEN '2025-01-01' AND '2025-12-31'",
    });
  });

  it("shows the pinned window in the seed message's SQL as run", async () => {
    selects.push([DASHBOARD], [chart({ timeRange: PINNED })]);
    await open();
    expect(seedMessage()).toContain("WHERE d BETWEEN '2025-01-01' AND '2025-12-31'");
  });
});

// The host headers are client-supplied; a forged one must not send the viewer to another site.
describe('redirects ignore forged host headers', () => {
  const FORGED = { 'x-forwarded-host': 'evil.example', host: 'evil.example', 'x-forwarded-proto': 'http' };

  it('GET lands on the dashboard on the same host', async () => {
    const res = await GET(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1/chat', { headers: FORGED }), {
      params: Promise.resolve({ id: 'd1', widgetId: 'w1' }),
    });
    expect(res.headers.get('location')).toBe('/dashboard/d1');
  });

  it('POST signed out goes to login on the same host', async () => {
    currentUser = null;
    expect((await open(FORGED)).headers.get('location')).toBe('/login?callbackUrl=%2Fdashboard%2Fd1');
  });

  it('POST opens the chat on the same host', async () => {
    selects.push([DASHBOARD], [chart()]);
    expect((await open(FORGED)).headers.get('location')).toBe('/chat/row1');
  });
});

describe("the widget's SQL and connection, read as refresh reads them", () => {
  const RANGE_SQL = "SELECT month, arr FROM t WHERE d BETWEEN '2026-08-01' AND '2026-10-31'";

  it.each([
    ['sql', { kind: 'sql', query: SQL }],
    ['snowflake', { kind: 'snowflake', query: SQL }],
  ])("opens a widget whose SQL lives only in a '%s' data_source", async (_kind, dataSource) => {
    selects.push([DASHBOARD], [{ ...chart(), query: null, dataSource, connectionId: null }]);
    const res = await open();
    expect(res.status).toBe(303);
    expect(seedArtifact()).toMatchObject({ query: RANGE_SQL, connectionId: 'finance' });
    expect(seedMessage()).toContain(SQL);
  });

  it("seeds the artifact with a 'sql' source's own connection over the column's", async () => {
    selects.push([DASHBOARD], [{ ...chart(), query: null, dataSource: { kind: 'sql', connectionId: 'finance', query: SQL }, connectionId: 'ops' }]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: RANGE_SQL, connectionId: 'finance' });
    expect(resolveConnectionId).toHaveBeenCalledWith(expect.any(String), 'finance');
  });

  it("seeds the artifact with the column's connection for a 'sql' source that names none", async () => {
    selects.push([DASHBOARD], [{ ...chart(), query: null, dataSource: { kind: 'sql', query: SQL }, connectionId: 'ops' }]);
    await open();
    expect(seedArtifact()).toMatchObject({ connectionId: 'ops' });
  });

  it('binds the data source\'s query params, not the stale column\'s', async () => {
    const sql = 'SELECT n FROM t WHERE region = :region';
    const dashboard = { ...DASHBOARD, filterValues: { ...DASHBOARD.filterValues, region: 'EU' } };
    selects.push([dashboard], [{ ...chart(), query: 'SELECT stale', queryParams: null, dataSource: { kind: 'sql', query: sql, queryParams: { region: 'region' } }, connectionId: null }]);
    await open();
    expect(seedArtifact()).toMatchObject({ query: "SELECT n FROM t WHERE region = 'EU'" });
    expect(seedMessage()).not.toContain('SELECT stale');
  });

  it("refuses a tool-backed widget's stale query column, as refresh never runs it", async () => {
    selects.push([DASHBOARD], [{ ...chart(), query: SQL, dataSource: { kind: 'tool', tool: 'get_cloud_spend', args: {} }, connectionId: null }]);
    const res = await open();
    expect(res.status).toBe(400);
    expect(inserts).toEqual([]);
  });

  it('refuses a data source with empty SQL, as the empty column was', async () => {
    selects.push([DASHBOARD], [{ ...chart(), query: null, dataSource: { kind: 'sql', query: '' }, connectionId: null }]);
    const res = await open();
    expect(res.status).toBe(400);
    expect(inserts).toEqual([]);
  });

  it("refuses a connection that isn't an enabled connection of the org, rather than the default", async () => {
    selects.push([DASHBOARD], [{ ...chart(), query: null, dataSource: { kind: 'sql', connectionId: 'gone', query: SQL }, connectionId: null }]);
    const res = await open();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Warehouse connection: connection "gone" is disabled' });
    expect(inserts).toEqual([]);
  });

  it("checks the column's connection too", async () => {
    selects.push([DASHBOARD], [{ ...chart(), connectionId: 'gone' }]);
    const res = await open();
    expect(res.status).toBe(400);
    expect(inserts).toEqual([]);
  });
});
