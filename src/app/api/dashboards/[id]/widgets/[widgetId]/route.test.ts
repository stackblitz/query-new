import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * PATCH /api/dashboards/[id]/widgets/[widgetId] records the org's default
 * connection on a widget it writes SQL to when the widget names none yet
 * (W.8), and never moves one that names a connection. The DB is
 * mocked: each select resolves to the next queued rows (the dashboard, then
 * the widget), and the update's values are recorded.
 */

const dialect = new PgDialect();
const selectResults: unknown[][] = [];
const updates: Record<string, unknown>[] = [];

function chain(result: () => unknown): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result());
      return () => proxy;
    },
  });
  return proxy;
}

const widgetRow = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  dashboardId: 'd1',
  type: 'chart',
  title: 'W',
  config: {},
  position: { x: 0, y: 0, w: 4, h: 3 },
  datasetId: null,
  query: null,
  queryParams: null,
  dataSource: null,
  connectionId: null,
  sortOrder: 0,
  createdAt: null,
  updatedAt: null,
  ...over,
});

vi.mock('@/lib/db', () => ({
  db: {
    select: () => chain(() => selectResults.shift() ?? []),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return chain(() => [widgetRow()]);
      },
    }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: 'owner', email: 'owner@example.com' })) }));
vi.mock('@/lib/dashboards/certification', () => ({ revokeCertificationIfChangedSafe: vi.fn(async () => {}) }));
// The org's default connection when the widget is saved; undefined: one that can't be used.
const defaultConnection = vi.hoisted(() => ({ id: 'finance' as string | undefined }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ defaultConnectionIdForSave: vi.fn(async () => defaultConnection.id) }));

const { PATCH } = await import('./route');

const dashboard = { userId: 'owner', viewAccess: 'private', editAccess: 'private' };
const params = { params: Promise.resolve({ id: 'd1', widgetId: 'w1' }) };

/** PATCHes `body` onto `current`; returns the connection the update writes, as SQL, or undefined. */
async function patch(body: Record<string, unknown>, current: Record<string, unknown> | null = widgetRow()) {
  selectResults.push([dashboard], current ? [current] : []);
  const res = await PATCH(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1', { method: 'PATCH', body: JSON.stringify(body) }), params);
  expect(res.status).toBe(200);
  const written = updates[0].connectionId as SQL | undefined;
  return written && dialect.sqlToQuery(written);
}

beforeEach(() => {
  selectResults.length = 0;
  updates.length = 0;
  defaultConnection.id = 'finance';
});

describe('PATCH /api/dashboards/[id]/widgets/[widgetId]', () => {
  it("records the default connection's id when it writes SQL to a widget that names none, keeping one written since", async () => {
    expect(await patch({ query: 'SELECT 1' })).toMatchObject({ sql: 'coalesce("app"."dashboard_widgets"."connection_id", $1)', params: ['finance'] });
  });

  it("records it for a grain's or the aggregate's SQL, and for new params on a stored query", async () => {
    for (const [body, current] of [
      [{ config: { granularity: { options: [{ key: 'week', label: 'Week', query: 'SELECT 2' }] } } }, widgetRow()],
      [{ config: { aggregate: { query: 'SELECT 3' } } }, widgetRow()],
      [{ query_params: { limit: '10' } }, widgetRow({ query: 'SELECT 1' })],
    ] as const) {
      updates.length = 0;
      expect((await patch(body, current))?.params).toEqual(['finance']);
    }
  });

  it('records none for a visual edit that leaves the SQL as it was, so the widget keeps following the default', async () => {
    const aggregate = { query: 'SELECT 3' };
    const current = widgetRow({ query: 'SELECT 1', queryParams: { limit: '10' }, config: { chartType: 'bar', aggregate } });
    expect(await patch({ config: { chartType: 'line', colors: ['#000'], aggregate }, query: 'SELECT 1', query_params: { limit: '10' } }, current)).toBeUndefined();
    updates.length = 0;
    // Changing the aggregate's SQL in the same edit does pin it.
    expect((await patch({ config: { chartType: 'line', aggregate: { query: 'SELECT 4' } } }, current))?.params).toEqual(['finance']);
  });

  it('never moves a widget that names a connection', async () => {
    expect(await patch({ query: 'SELECT 1' }, widgetRow({ query: 'SELECT 0', connectionId: 'sales' }))).toBeUndefined();
  });

  it("names no second connection on a widget whose 'sql' source names its own", async () => {
    const dataSource = { kind: 'sql', connectionId: 'sales', query: 'SELECT 0' };
    expect(await patch({ config: { aggregate: { query: 'SELECT 3' } } }, widgetRow({ dataSource }))).toBeUndefined();
  });

  it('records none for an edit that leaves the widget without SQL, or that writes none', async () => {
    expect(await patch({ query: null, config: { data: [{ a: 1 }] } }, widgetRow({ query: 'SELECT 0' }))).toBeUndefined();
    updates.length = 0;
    // A title or position edit doesn't read the widget.
    selectResults.push([dashboard]);
    await PATCH(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1', { method: 'PATCH', body: JSON.stringify({ title: 'T' }) }), params);
    expect(updates[0]).not.toHaveProperty('connectionId');
  });

  it("records none when the default connection can't be used: the widget runs on the default, as before", async () => {
    defaultConnection.id = undefined;
    expect(await patch({ query: 'SELECT 1' })).toBeUndefined();
  });
});

// The body was written as sent, so an out-of-range sort_order failed the int4 column as a 500.
describe('PATCH /api/dashboards/[id]/widgets/[widgetId] body', () => {
  /** PATCHes a raw body; returns the status and error, having checked nothing was written. */
  async function refused(body: string) {
    selectResults.push([dashboard]);
    const res = await PATCH(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1', { method: 'PATCH', body }), params);
    expect(updates).toEqual([]);
    return { status: res.status, error: ((await res.json()) as { error: string }).error };
  }

  it('refuses an out-of-range or fractional sort_order with a 400 and writes nothing', async () => {
    for (const sort_order of [2147483648, -2147483649, 1e20, 1.5, '1']) {
      expect(await refused(JSON.stringify({ sort_order }))).toMatchObject({ status: 400, error: expect.stringMatching(/^sort_order: /) });
    }
  });

  it('refuses a blank, non-string or over-200-character title, as create does', async () => {
    for (const title of ['', '   ', null, 5, ['T'], 'x'.repeat(201)]) {
      expect(await refused(JSON.stringify({ title }))).toMatchObject({ status: 400, error: expect.stringMatching(/^title: title must be/) });
    }
  });

  it('refuses a position off the integer grid, and a config, query or query_params of the wrong shape', async () => {
    for (const body of [
      { position: { x: 0.5, y: 0, w: 4, h: 3 } },
      { position: { x: 0, y: 0, w: 4 } },
      { position: null },
      { config: null },
      { config: [] },
      { query: 5 },
      { query_params: { limit: 10 } },
    ]) {
      expect((await refused(JSON.stringify(body))).status).toBe(400);
    }
  });

  it('answers bad JSON, or JSON that is not an object, with a 400', async () => {
    for (const body of ['{', '', '[]', 'null', '"title"']) {
      expect(await refused(body)).toEqual({ status: 400, error: 'Body must be a JSON object' });
    }
  });

  it('writes int4 bounds, a 200-character title and a grid position; drops keys a position does not have', async () => {
    // No SQL changes, so only the dashboard is read.
    const written = async (body: Record<string, unknown>) => {
      updates.length = 0;
      selectResults.push([dashboard]);
      const res = await PATCH(new NextRequest('http://localhost/api/dashboards/d1/widgets/w1', { method: 'PATCH', body: JSON.stringify(body) }), params);
      expect(res.status).toBe(200);
      return updates[0];
    };
    const title = 'x'.repeat(200);
    const update = await written({ sort_order: 2147483647, title, position: { x: 0, y: 2, w: 6, h: 4, moved: true } });
    expect(update).toMatchObject({ sortOrder: 2147483647, title, position: { x: 0, y: 2, w: 6, h: 4 } });
    expect(update.position).not.toHaveProperty('moved');
    expect(await written({ sort_order: -2147483648 })).toMatchObject({ sortOrder: -2147483648 });
  });
});
