import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/dashboards/[id]/widgets on a view 'org' dashboard: members of its
 * org get the widgets; a user of another org and a signed-out visitor get what
 * a private dashboard gives them. The DB is mocked as a chain whose every
 * select resolves to the next queued rows (the dashboard, then its widgets).
 */

const selectResults: unknown[][] = [];
let currentUser: { id: string; email: string } | null = null;

function chain(result: () => unknown): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void) => resolve(result());
      }
      return () => proxy;
    },
  });
  return proxy;
}

const inserted: Record<string, unknown>[] = [];
vi.mock('@/lib/db', () => ({
  db: {
    select: () => chain(() => selectResults.shift() ?? []),
    insert: () => ({
      values: (row: Record<string, unknown>) => {
        inserted.push(row);
        return { returning: async () => [{ ...widget, ...row, id: 'w-new' }] };
      },
    }),
  },
}));
// The org's default connection when the widget is saved; undefined: one that can't be used.
const defaultConnection = vi.hoisted(() => ({ id: 'finance' as string | undefined }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ defaultConnectionIdForSave: vi.fn(async () => defaultConnection.id) }));
const orgConnections = vi.hoisted(() => ({ unreadable: false }));
vi.mock('@/lib/warehouse/connections', () => ({
  listPortableConnections: async () => {
    if (orgConnections.unreadable) throw new Error('org.yaml does not validate');
    return [
      { id: 'finance', type: 'snowflake', label: 'Finance', default: true, enabled: true },
      { id: 'sales', type: 'snowflake', label: 'Sales', default: false, enabled: true },
    ];
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/dashboards/certification', () => ({ revokeCertificationIfChangedSafe: vi.fn(async () => {}) }));
// The real one (single-tenant: SINGLE_ORG_ID), but a test can make it throw NoOrgError.
vi.mock('@/lib/orgs/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orgs/context')>();
  return { ...actual, resolveOrgId: vi.fn(actual.resolveOrgId) };
});

const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
const { GET, POST } = await import('./route');
const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');

const OWNER = 'owner';
const VIEWER = { id: 'viewer', email: 'viewer@example.com' };
const FOREIGN_ORG_ID = '99999999-9999-4999-8999-999999999999';

const params = { params: Promise.resolve({ id: 'd1' }) };
const dashboardRow = (over: Record<string, unknown> = {}) => ({
  userId: OWNER,
  viewAccess: 'org',
  editAccess: 'private',
  orgId: SINGLE_ORG_ID,
  ...over,
});
const widget = {
  id: 'w1',
  dashboardId: 'd1',
  type: 'table',
  title: 'W',
  config: {},
  position: { x: 0, y: 0, w: 4, h: 3 },
  datasetId: null,
  query: 'SELECT 1',
  queryParams: null,
  dataSource: null,
  sortOrder: 0,
  createdAt: null,
  updatedAt: null,
};

async function get() {
  return GET(new NextRequest('http://localhost/api/dashboards/d1/widgets'), params);
}

beforeEach(() => {
  selectResults.length = 0;
  inserted.length = 0;
  defaultConnection.id = 'finance';
  currentUser = VIEWER;
});

describe("GET /api/dashboards/[id]/widgets on a view 'org' dashboard", () => {
  it('gives a signed-in member of its org the widgets, SQL included', async () => {
    selectResults.push([dashboardRow()], [widget]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([expect.objectContaining({ id: 'w1', query: 'SELECT 1' })]);
  });

  it.each([
    ['a signed-in user of another org', VIEWER, FOREIGN_ORG_ID, 404],
    ['a signed-out visitor', null, SINGLE_ORG_ID, 403],
  ] as const)('gives %s the private outcome', async (_who, user, orgId, status) => {
    currentUser = user;
    const statuses = [];
    for (const viewAccess of ['private', 'org']) {
      selectResults.push([dashboardRow({ orgId, viewAccess })], [widget]);
      statuses.push((await get()).status);
      selectResults.length = 0;
    }
    expect(statuses).toEqual([status, status]);
  });
});

// As GET /api/dashboards/[id]: no longer a 403 (NoOrgError) for an account in no org.
describe('GET /api/dashboards/[id]/widgets for an account in no org', () => {
  it("gives a public dashboard's widgets without their SQL, as signed out", async () => {
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    selectResults.push([dashboardRow({ viewAccess: 'public', editAccess: 'org' })], [{ ...widget, connectionId: 'finance' }]);
    const res = await get();
    expect(res.status).toBe(200);
    const [body] = await res.json();
    expect(body).toMatchObject({ id: 'w1', has_query: true });
    expect(body).not.toHaveProperty('query');
    expect(body).not.toHaveProperty('connection_id');
  });

  it.each(['private', 'org'])("404s a view '%s' dashboard, as one of another org", async (viewAccess) => {
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    selectResults.push([dashboardRow({ viewAccess, editAccess: 'org' })], [widget]);
    expect((await get()).status).toBe(404);
  });
});

describe('GET /api/dashboards/[id]/widgets on a public dashboard', () => {
  const sqlWidget = { ...widget, connectionId: 'finance', dataSource: { kind: 'sql', connectionId: 'finance', query: 'SELECT 2' } };

  it("gives a signed-in user of another org the SQL, but none of the owning org's connection ids", async () => {
    selectResults.push([dashboardRow({ orgId: FOREIGN_ORG_ID, viewAccess: 'public' })], [sqlWidget]);
    const res = await get();
    expect(res.status).toBe(200);
    const [body] = await res.json();
    expect(body).toMatchObject({ id: 'w1', query: 'SELECT 1', data_source: { kind: 'sql', query: 'SELECT 2' } });
    expect(body).not.toHaveProperty('connection_id');
    expect(body.data_source).not.toHaveProperty('connectionId');
  });

  it("gives a signed-in member of its org the data source's connection id unchanged", async () => {
    selectResults.push([dashboardRow({ viewAccess: 'public' })], [sqlWidget]);
    const [body] = await (await get()).json();
    expect(body.data_source).toEqual({ kind: 'sql', connectionId: 'finance', query: 'SELECT 2' });
  });
});

describe('POST /api/dashboards/[id]/widgets', () => {
  async function post(body: Record<string, unknown>) {
    currentUser = { id: OWNER, email: 'owner@example.com' };
    selectResults.push([dashboardRow()]);
    const res = await POST(new NextRequest('http://localhost/api/dashboards/d1/widgets', { method: 'POST', body: JSON.stringify(body) }), params);
    return { status: res.status, row: inserted[0] };
  }
  const base = { type: 'chart', title: 'W', position: { x: 0, y: 0, w: 4, h: 3 } };

  it("records the default connection's id on a widget with SQL: its query, or a grain's or the aggregate's", async () => {
    const configs = [
      { query: 'SELECT 1', config: {} },
      { config: { granularity: { options: [{ key: 'week', label: 'Week', query: 'SELECT 2' }] } } },
      { config: { aggregate: { query: 'SELECT 3' } } },
    ];
    for (const fields of configs) {
      inserted.length = 0;
      const { status, row } = await post({ ...base, ...fields });
      expect(status).toBe(201);
      expect(row.connectionId).toBe('finance');
    }
  });

  it('records none on a widget without SQL, or when the default connection cannot be used', async () => {
    expect((await post({ ...base, config: { data: [{ a: 1 }] } })).row).not.toHaveProperty('connectionId');
    inserted.length = 0;
    defaultConnection.id = undefined;
    expect((await post({ ...base, query: 'SELECT 1', config: {} })).row).not.toHaveProperty('connectionId');
  });

  it("refuses a posted connection id that isn't an enabled one of the org, and runs on the default even when it is", async () => {
    expect((await post({ ...base, query: 'SELECT 1', config: {}, connection_id: 'other' })).status).toBe(400);
    expect((await post({ ...base, query: 'SELECT 1', config: {}, connectionId: 'other', connection_id: 'sales' })).row.connectionId).toBe('finance');
  });

  // A position off the grid was stored, and PATCH then refused every resize of the widget.
  it('refuses a position off the integer grid, or none, with a 400 and stores nothing', async () => {
    for (const position of [{ x: 0.5, y: 0, w: 4, h: 3 }, { x: 0, y: 0, w: 4, h: 2.5 }, { x: 0, y: 0, w: 4 }, null, undefined]) {
      inserted.length = 0;
      currentUser = { id: OWNER, email: 'owner@example.com' };
      selectResults.push([dashboardRow()]);
      const body = JSON.stringify({ ...base, config: {}, position });
      const res = await POST(new NextRequest('http://localhost/api/dashboards/d1/widgets', { method: 'POST', body }), params);
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/^position/);
      expect(inserted).toEqual([]);
    }
  });

  it('refuses a body that is not a JSON object with a 400, after the access check, and stores nothing', async () => {
    for (const body of ['{not json', 'null', '[]']) {
      currentUser = { id: OWNER, email: 'owner@example.com' };
      selectResults.push([dashboardRow()]);
      const res = await POST(new NextRequest('http://localhost/api/dashboards/d1/widgets', { method: 'POST', body }), params);
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('Body must be a JSON object');
    }
    currentUser = VIEWER;
    selectResults.push([dashboardRow()]);
    expect((await POST(new NextRequest('http://localhost/api/dashboards/d1/widgets', { method: 'POST', body: 'null' }), params)).status).toBe(403);
    expect(inserted).toEqual([]);
  });

  it('stores a grid position, without keys a position does not have', async () => {
    const { status, row } = await post({ ...base, config: {}, position: { x: 0, y: 2, w: 6, h: 4, z: 9 } });
    expect(status).toBe(201);
    expect(row.position).toEqual({ x: 0, y: 2, w: 6, h: 4 });
  });

  it("refuses a posted connection id with a 503, storing nothing, when the org's connections can't be read", async () => {
    orgConnections.unreadable = true;
    try {
      expect(await post({ ...base, query: 'SELECT 1', config: {}, connection_id: 'sales' })).toEqual({ status: 503, row: undefined });
    } finally {
      orgConnections.unreadable = false;
    }
  });
});
