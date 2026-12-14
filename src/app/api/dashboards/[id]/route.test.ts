import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/dashboards/[id] tells the page whether the viewer can refresh it.
 * The refresh route only runs dashboards in the caller's own org, so a foreign
 * public viewer gets a snapshot (can_refresh false) while a same-org viewer who
 * cannot edit keeps refreshing. The DB is mocked as a chain: the first select
 * resolves to the queued dashboard row, the bookmark count to zero and the
 * rest (widgets, the viewer's bookmark) to nothing.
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

vi.mock('@/lib/db', () => ({
  db: { select: (fields?: unknown) => chain(() => (fields ? [{ count: 0 }] : (selectResults.shift() ?? []))) },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/labels/queries', () => ({ getDashboardLabels: vi.fn(async () => []) }));
vi.mock('@/lib/dashboards/certification', () => ({
  loadCertificationLapse: vi.fn(async () => null),
  revokeCertificationIfChangedSafe: vi.fn(async () => {}),
}));
// The real one (single-tenant: SINGLE_ORG_ID), but a test can make it throw NoOrgError.
vi.mock('@/lib/orgs/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orgs/context')>();
  return { ...actual, resolveOrgId: vi.fn(actual.resolveOrgId) };
});

const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
const { GET } = await import('./route');
const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');

const OWNER = { id: 'owner', email: 'owner@example.com' };
const VIEWER = { id: 'viewer', email: 'viewer@example.com' };
const FOREIGN_ORG_ID = '99999999-9999-4999-8999-999999999999';

const params = { params: Promise.resolve({ id: 'd1' }) };
const dashboardRow = (over: Record<string, unknown> = {}) => ({
  id: 'd1',
  orgId: SINGLE_ORG_ID,
  userId: OWNER.id,
  sessionId: 's1',
  title: 'T',
  viewAccess: 'public',
  editAccess: 'private',
  filterDefinitions: [],
  filterValues: {},
  ...over,
});

async function get() {
  return GET(new NextRequest('http://localhost/api/dashboards/d1'), params);
}

beforeEach(() => {
  selectResults.length = 0;
  currentUser = VIEWER;
});

describe('GET /api/dashboards/[id] can_refresh', () => {
  it('lets a same-org viewer of a public dashboard refresh without edit rights', async () => {
    selectResults.push([dashboardRow()]);
    const body = await (await get()).json();
    expect(body).toMatchObject({ can_edit: false, can_refresh: true });
  });

  it('lets the owner refresh', async () => {
    currentUser = OWNER;
    selectResults.push([dashboardRow({ viewAccess: 'private' })]);
    const body = await (await get()).json();
    expect(body).toMatchObject({ can_edit: true, can_refresh: true });
  });

  it("gives another org's public dashboard as a snapshot, even when its org_can_edit is on", async () => {
    selectResults.push([dashboardRow({ orgId: FOREIGN_ORG_ID, editAccess: 'org' })]);
    const body = await (await get()).json();
    expect(body).toMatchObject({ can_edit: false, can_refresh: false });
  });

  it('gives a signed-out viewer a snapshot, since the refresh route needs a user', async () => {
    currentUser = null;
    selectResults.push([dashboardRow()]);
    const body = await (await get()).json();
    expect(body.can_refresh).toBe(false);
  });

  it("hides another org's private dashboard", async () => {
    selectResults.push([dashboardRow({ orgId: FOREIGN_ORG_ID, viewAccess: 'private' })]);
    const res = await get();
    expect(res.status).toBe(404);
  });
});

// View 'org': members of the dashboard's org view it; anyone else gets what a
// private dashboard gives them.
describe("GET /api/dashboards/[id] on a view 'org' dashboard", () => {
  it('lets a signed-in member of its org view it, read-only', async () => {
    selectResults.push([dashboardRow({ viewAccess: 'org' })]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ is_public: false, view_access: 'org', can_edit: false, is_owner: false });
  });

  it.each([
    ['a signed-in user of another org', VIEWER, FOREIGN_ORG_ID, 404],
    ['a signed-out visitor', null, SINGLE_ORG_ID, 403],
  ] as const)('gives %s the private outcome', async (_who, user, orgId, status) => {
    currentUser = user;
    const statuses = [];
    for (const viewAccess of ['private', 'org']) {
      selectResults.push([dashboardRow({ orgId, viewAccess })]);
      statuses.push((await get()).status);
    }
    expect(statuses).toEqual([status, status]);
  });
});

// An account in no org was answered 403 (NoOrgError) here, so it
// couldn't open a public dashboard a signed-out visitor can.
describe('GET /api/dashboards/[id] for an account in no org', () => {
  const widgetRow = {
    id: 'w1', dashboardId: 'd1', type: 'kpi', title: 'Users', config: { label: 'Users', value: 3 }, position: { x: 0, y: 0, w: 3, h: 2 },
    datasetId: null, query: 'select secret from revenue', queryParams: null, dataSource: null, connectionId: 'finance', sortOrder: 0,
  };

  it("reads a public dashboard's public view, as signed out, even one its org may edit", async () => {
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    // As signed out: no bookmark of the viewer's is read, so the widgets come second.
    selectResults.push([dashboardRow({ editAccess: 'org' })], [widgetRow]);
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id: 'd1', is_owner: false, can_edit: false, can_refresh: false, is_bookmarked: false });
    expect(body).not.toHaveProperty('user_id');
    expect(body).not.toHaveProperty('session_id');
    expect(body.widgets).toEqual([expect.objectContaining({ id: 'w1', has_query: true })]);
    expect(JSON.stringify(body)).not.toContain('secret');
    expect('connection_id' in body.widgets[0]).toBe(false);
  });

  it.each([
    ['private', 'private'],
    ['private', 'org'],
    ['org', 'private'],
  ])("404s a view '%s', edit '%s' dashboard, as one of another org", async (viewAccess, editAccess) => {
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    selectResults.push([dashboardRow({ viewAccess, editAccess })]);
    expect((await get()).status).toBe(404);
  });

  it("404s a private dashboard it owned, since it is no longer in the dashboard's org", async () => {
    currentUser = OWNER;
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    selectResults.push([dashboardRow({ viewAccess: 'private' })]);
    expect((await get()).status).toBe(404);
  });

  it('still throws on any other error resolving the org', async () => {
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new Error('pool timeout'));
    selectResults.push([dashboardRow()]);
    await expect(get()).rejects.toThrow('pool timeout');
  });
});

// The page badges a widget a copy left unbound, so it needs the widget's connection id.
describe('GET /api/dashboards/[id] widget connection', () => {
  const widgetRow = {
    id: 'w1',
    dashboardId: 'd1',
    type: 'kpi',
    title: 'Users',
    config: { label: 'Users', value: 3 },
    position: { x: 0, y: 0, w: 3, h: 2 },
    datasetId: null,
    query: 'select 3 as value',
    queryParams: null,
    dataSource: null,
    connectionId: 'unbound:snowflake:finance',
    sortOrder: 0,
  };

  it("gives a signed-in viewer each widget's connection id", async () => {
    // The viewer's bookmark read is chained with .then before Promise.all awaits the widgets, so it reads first.
    selectResults.push([dashboardRow()], [], [widgetRow]);
    const body = await (await get()).json();
    expect(body.widgets).toEqual([expect.objectContaining({ id: 'w1', connection_id: 'unbound:snowflake:finance' })]);
  });

  it('gives a signed-out viewer none', async () => {
    currentUser = null;
    selectResults.push([dashboardRow()], [widgetRow]);
    const body = await (await get()).json();
    expect(body.widgets).toHaveLength(1);
    expect('connection_id' in body.widgets[0]).toBe(false);
  });

  const sqlSourceRow = {
    ...widgetRow,
    id: 'w2',
    connectionId: 'finance',
    dataSource: { kind: 'sql', connectionId: 'finance', query: 'select 3 as value' },
  };

  it("gives a signed-in viewer of another org neither the column's nor a data source's connection id, but keeps the SQL", async () => {
    selectResults.push([dashboardRow({ orgId: FOREIGN_ORG_ID })], [], [widgetRow, sqlSourceRow]);
    const body = await (await get()).json();
    expect(body.widgets).toHaveLength(2);
    for (const widget of body.widgets) expect('connection_id' in widget).toBe(false);
    expect(body.widgets[0]).toMatchObject({ query: 'select 3 as value', data_source: null });
    expect(body.widgets[1].data_source).toEqual({ kind: 'sql', query: 'select 3 as value' });
  });

  it.each([
    ['a viewer', VIEWER, 'private'],
    ['an editor', VIEWER, 'org'],
    ['the owner', OWNER, 'private'],
  ] as const)('gives %s of its own org both connection ids', async (_who, user, editAccess) => {
    currentUser = user;
    selectResults.push([dashboardRow({ editAccess })], [], [sqlSourceRow]);
    const body = await (await get()).json();
    expect(body.can_edit).toBe(editAccess === 'org' || user === OWNER);
    expect(body.widgets[0]).toMatchObject({
      connection_id: 'finance',
      data_source: { kind: 'sql', connectionId: 'finance', query: 'select 3 as value' },
    });
  });
});
