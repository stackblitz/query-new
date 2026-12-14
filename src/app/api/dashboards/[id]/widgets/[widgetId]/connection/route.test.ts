import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * GET / PUT /api/dashboards/[id]/widgets/[widgetId]/connection: only an editor lists or picks a connection
 * for an unbound widget, and only one of the org's enabled connections is stored. The DB is mocked: each select
 * resolves to the next queued rows (the dashboard, then the widget), and the update's values are recorded.
 * route.db.test.ts runs the same against Postgres.
 */

const dialect = new PgDialect();
const selectResults: unknown[][] = [];
const updates: Record<string, unknown>[] = [];
const updated = vi.hoisted(() => ({ rows: [{ id: 'w1', connectionId: 'finance' }] as unknown[] }));

function chain(result: () => unknown): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result());
      return () => proxy;
    },
  });
  return proxy;
}

vi.mock('@/lib/db', () => ({
  db: {
    select: () => chain(() => selectResults.shift() ?? []),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return chain(() => updated.rows);
      },
    }),
  },
}));
const auth = vi.hoisted(() => ({ user: { id: 'owner', email: 'owner@example.com' } as { id: string; email: string } | null }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => auth.user) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-a') }));
vi.mock('@/lib/dashboards/certification', () => ({ revokeCertificationIfChangedSafe: vi.fn(async () => {}) }));
// The caller's org's connections; null: they can't be read.
const org = vi.hoisted(() => ({ connections: null as unknown[] | null }));
vi.mock('@/lib/warehouse/connections', () => ({
  listPortableConnections: vi.fn(async () => {
    if (!org.connections) throw new Error('connection terminated unexpectedly');
    return org.connections;
  }),
}));

const { GET, PUT } = await import('./route');

const OWNED = { userId: 'owner', viewAccess: 'org', editAccess: 'private' };
const UNBOUND = { config: {}, query: 'SELECT 1', dataSource: null, connectionId: 'unbound:snowflake:finance' };
const params = { params: Promise.resolve({ id: 'd1', widgetId: 'w1' }) };
const URL = 'http://localhost/api/dashboards/d1/widgets/w1/connection';

const put = (body: unknown) => PUT(new NextRequest(URL, { method: 'PUT', body: JSON.stringify(body) }), params);

beforeEach(() => {
  selectResults.length = 0;
  updates.length = 0;
  auth.user = { id: 'owner', email: 'owner@example.com' };
  updated.rows = [{ id: 'w1', connectionId: 'finance' }];
  org.connections = [
    { id: 'warehouse', type: 'snowflake', label: 'Warehouse', enabled: true, default: true },
    { id: 'finance', type: 'snowflake', label: 'Finance', enabled: true },
    { id: 'archive', type: 'postgres', label: 'Archive', enabled: false },
  ];
});

describe('GET .../connection', () => {
  it("lists an editor the org's enabled connections, default first", async () => {
    selectResults.push([OWNED]);
    const res = await GET(new NextRequest(URL), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connections: [
        { id: 'warehouse', label: 'Warehouse', type: 'snowflake', default: true },
        { id: 'finance', label: 'Finance', type: 'snowflake', default: false },
      ],
    });
  });

  it('lists a viewer none', async () => {
    auth.user = { id: 'viewer', email: 'viewer@example.com' };
    selectResults.push([OWNED]);
    expect((await GET(new NextRequest(URL), params)).status).toBe(403);
  });
});

describe('PUT .../connection', () => {
  it('stores the picked connection on an unbound widget, dropping a sql source\'s own id in SQL', async () => {
    selectResults.push([OWNED], [UNBOUND]);
    const res = await put({ connection_id: 'finance' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'w1', connection_id: 'finance' });
    expect(updates[0].connectionId).toBe('finance');
    expect(dialect.sqlToQuery(updates[0].dataSource as SQL).sql).toBe(
      'case when "app"."dashboard_widgets"."data_source"->>\'kind\' = \'sql\' then "app"."dashboard_widgets"."data_source" - \'connectionId\' else "app"."dashboard_widgets"."data_source" end',
    );
  });

  it("refuses a viewer, writing nothing", async () => {
    auth.user = { id: 'viewer', email: 'viewer@example.com' };
    selectResults.push([OWNED], [UNBOUND]);
    expect((await put({ connection_id: 'finance' })).status).toBe(403);
    expect(updates).toEqual([]);
  });

  it("refuses an id that isn't one of the org's enabled connections (another org's, a disabled one, an unbound one)", async () => {
    for (const id of ['b_only', 'archive', 'unbound:snowflake:finance', 5, '']) {
      selectResults.push([OWNED], [UNBOUND]);
      const res = await put({ connection_id: id });
      expect(res.status, String(id)).toBe(400);
      expect((await res.json()).error).toBe(`${JSON.stringify(id)} is not an enabled connection of this org.`);
      selectResults.length = 0;
    }
    expect(updates).toEqual([]);
  });

  it('asks for a connection_id', async () => {
    for (const body of [{}, { connection_id: null }, 'finance']) {
      selectResults.push([OWNED]);
      expect((await put(body)).status).toBe(400);
    }
    expect(updates).toEqual([]);
  });

  it("answers 503 when the org's connections can't be read", async () => {
    org.connections = null;
    selectResults.push([OWNED], [UNBOUND]);
    expect((await put({ connection_id: 'finance' })).status).toBe(503);
    expect(updates).toEqual([]);
  });

  it("refuses a widget the dashboard doesn't badge as unbound", async () => {
    for (const current of [
      { ...UNBOUND, connectionId: 'warehouse' },
      { ...UNBOUND, connectionId: null },
      // A 'sql' source's own bound id shadows the unbound column, as refresh reads it.
      { ...UNBOUND, dataSource: { kind: 'sql', connectionId: 'warehouse', query: 'SELECT 1' } },
      // A tool source's refresh runs no SQL.
      { ...UNBOUND, query: null, dataSource: { kind: 'tool', tool: 'stripe_list_charges', args: {} } },
    ]) {
      selectResults.push([OWNED], [current]);
      expect((await put({ connection_id: 'finance' })).status).toBe(409);
    }
    expect(updates).toEqual([]);
  });

  it('answers 404 for a widget not on the dashboard, and 409 when it changed before the write', async () => {
    selectResults.push([OWNED], []);
    expect((await put({ connection_id: 'finance' })).status).toBe(404);
    updated.rows = [];
    selectResults.push([OWNED], [UNBOUND]);
    expect((await put({ connection_id: 'finance' })).status).toBe(409);
  });
});
