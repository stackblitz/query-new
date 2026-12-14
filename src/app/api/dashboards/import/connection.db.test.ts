import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'portable@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// Set to run once right after the next read of an org's connections, before the caller writes anything.
const interleave = vi.hoisted(() => ({ afterRead: undefined as undefined | (() => Promise<void>) }));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/connections')>();
  return {
    ...actual,
    listPortableConnections: async (orgId: string) => {
      const read = await actual.listPortableConnections(orgId);
      const hook = interleave.afterRead;
      interleave.afterRead = undefined;
      await hook?.();
      return read;
    },
  };
});

/**
 * A dashboard's connections through the real export and import routes
 * (W.8) against a real, migrated Postgres and config store: a round
 * trip into the same org keeps each widget's connection; an import into
 * another org binds only to its own enabled connections (by id and type, else
 * type and label), and leaves the rest unbound with a warning each, never on
 * its default. Runs only with DASHBOARD_PORTABLE_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DASHBOARD_PORTABLE_DB_TESTS === '1')('portable dashboard connections against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray, sql } = await import('drizzle-orm');
  const { auditEvents, dashboards, dashboardWidgets, orgConfigVersions, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { listPortableConnections } = await import('@/lib/warehouse/connections');
  const { resolveConnectionId } = await import('@/lib/warehouse/adapters/snowflake/resolve');
  const { GET: exportDashboard } = await import('../[id]/export/route');
  const { POST: importDashboard } = await import('./route');
  const { POST: duplicateDashboard } = await import('../[id]/duplicate/route');

  const orgs: string[] = [];
  let userId = '';
  const ACTOR = 'portable-db-test@example.test';
  const entry = (id: string, type: 'snowflake' | 'postgres', label: string, extra = '') =>
    type === 'snowflake'
      ? `  ${id}:\n    type: snowflake\n    label: ${label}\n    description: The ${label} data.\n${extra}    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: secret:PORTABLE_PAT }\n`
      : `  ${id}:\n    type: postgres\n    label: ${label}\n    description: The ${label} data.\n${extra}    host: db.example.com\n    database: app\n    user: qn_reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:PORTABLE_PG }\n`;

  async function org(orgYaml: string): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `portable-${crypto.randomUUID()}`, name: 'Portable dashboards test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    await seedOrgConfigIfEmpty(o.id, { orgYaml, actor: ACTOR });
    return o.id;
  }

  let source: string;
  let target: string;
  let manifest: string;

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `portable-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = scope.userId = user.id;
    source = await org(`connections:\n${entry('finance', 'snowflake', 'Finance', '    default: true\n')}${entry('app_db', 'postgres', 'Product database')}${entry('archive', 'snowflake', 'Archive')}`);
    // Another org: its Finance under another id, app_db of another engine, archive disabled, and a default that must take nothing.
    target = await org(`connections:\n${entry('main', 'snowflake', 'Main', '    default: true\n')}${entry('fin_wh', 'snowflake', 'Finance')}${entry('app_db', 'snowflake', 'Product database')}${entry('archive', 'snowflake', 'Archive', '    enabled: false\n')}`);

    const [session] = await db.insert(sessions).values({ userId, orgId: source, title: 'portable' }).returning();
    const [dash] = await db.insert(dashboards).values({ userId, orgId: source, sessionId: session.id, title: 'Portable' }).returning();
    const position = { x: 0, y: 0, w: 1, h: 1 };
    await db.insert(dashboardWidgets).values([
      { dashboardId: dash.id, type: 'kpi', title: 'Revenue', config: {} as never, position, query: 'SELECT 1', connectionId: 'finance', sortOrder: 0 },
      { dashboardId: dash.id, type: 'kpi', title: 'Users', config: {} as never, position, query: 'SELECT 2', connectionId: 'app_db', sortOrder: 1 },
      { dashboardId: dash.id, type: 'kpi', title: 'Old', config: {} as never, position, query: 'SELECT 3', connectionId: 'archive', sortOrder: 2 },
      { dashboardId: dash.id, type: 'kpi', title: 'Default', config: {} as never, position, query: 'SELECT 4', connectionId: null, sortOrder: 3 },
    ]);
    scope.orgId = source;
    const res = await exportDashboard(new NextRequest(`http://localhost/api/dashboards/${dash.id}/export`), { params: Promise.resolve({ id: dash.id }) });
    expect(res.status).toBe(200);
    manifest = await res.text();
  });

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(dashboards).where(inArray(dashboards.orgId, orgs));
      await db.delete(sessions).where(inArray(sessions.orgId, orgs));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (userId) await db.delete(profiles).where(eq(profiles.id, userId));
    await getPool().end();
    await getLockPool().end();
  });

  async function importInto(orgId: string, body = manifest) {
    scope.orgId = orgId;
    const res = await importDashboard(new NextRequest('http://localhost/api/dashboards/import', { method: 'POST', body }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { id: string; warnings: { widget: string; kind: string; detail: string }[] };
    const rows = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, json.id));
    const [created] = await db.select().from(dashboards).where(eq(dashboards.id, json.id));
    expect(created.orgId).toBe(orgId);
    return {
      id: json.id,
      bound: Object.fromEntries(rows.map((r) => [r.title, r.connectionId])),
      unbound: json.warnings.filter((w) => w.kind === 'connection-unbound').map((w) => w.widget),
      warnings: json.warnings,
    };
  }

  it("exports each widget's connection id, label and type", () => {
    expect(JSON.parse(manifest).widgets.map((w: { connection: unknown }) => w.connection)).toEqual([
      { id: 'finance', label: 'Finance', type: 'snowflake' },
      { id: 'app_db', label: 'Product database', type: 'postgres' },
      { id: 'archive', label: 'Archive', type: 'snowflake' },
      null,
    ]);
  });

  it('round-trips into the same org on the same connections', async () => {
    expect(await importInto(source)).toMatchObject({
      bound: { Revenue: 'finance', Users: 'app_db', Old: 'archive', Default: 'finance' },
      unbound: [],
    });
  });

  it("binds into another org only to its own enabled connections, never its default or a disabled one", async () => {
    const { bound, unbound, warnings } = await importInto(target);
    // Default names no connection: it takes this org's Snowflake default, by id.
    expect(bound).toEqual({ Revenue: 'fin_wh', Users: 'unbound:postgres:app_db', Old: 'unbound:snowflake:archive', Default: 'main' });
    expect(unbound).toEqual(['Users', 'Old']);
    expect(warnings.find((w) => w.widget === 'Old')!.detail).toContain('"Archive" (snowflake, id "archive")');
    // An unbound widget's connection never resolves, so its SQL can't run on the org's default.
    await expect(resolveConnectionId(target, 'unbound:snowflake:archive')).rejects.toThrow('no connection "unbound:snowflake:archive"');
  });

  it("re-exports an unbound widget with its original type, so it never binds to the connection it was refused", async () => {
    const { id } = await importInto(target);
    scope.orgId = target;
    const res = await exportDashboard(new NextRequest(`http://localhost/api/dashboards/${id}/export`), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    const again = await res.text();
    // Users ran on the source's Postgres app_db; the target's app_db is Snowflake.
    expect(JSON.parse(again).widgets.find((w: { title: string }) => w.title === 'Users').connection).toEqual({ id: 'app_db', type: 'postgres' });
    expect((await importInto(target, again)).bound).toMatchObject({ Users: 'unbound:postgres:app_db', Old: 'unbound:snowflake:archive' });
    expect((await importInto(source, again)).bound).toMatchObject({ Users: 'app_db', Old: 'archive' });
  });

  it("imports into an org whose stored connections don't validate, binding none of them", async () => {
    const [o] = await db.insert(organizations).values({ slug: `portable-${crypto.randomUUID()}`, name: 'Portable dashboards test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    // Saving validates, so the stored version is written directly, under saveOrgConfig's lock (SAVE_LOCK_KEY in store.ts).
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('query-new:org-config-versions'))`);
      await tx.execute(sql`
        INSERT INTO app.org_config_versions (org_id, version, org_yaml)
        VALUES (${o.id}, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions), 'connections:\n  finance:\n    type: snowflake\n')`);
    });
    const { bound, unbound } = await importInto(o.id);
    // Default names no connection, and this org's default can't be read, so may not be Snowflake.
    expect(bound).toEqual({ Revenue: 'unbound:snowflake:finance', Users: 'unbound:postgres:app_db', Old: 'unbound:snowflake:archive', Default: 'unbound:snowflake:(default)' });
    expect(unbound).toEqual(['Revenue', 'Users', 'Old', 'Default']);
  });

  it('stores SQL from a manifest of before W.8 unbound in an org whose default is Postgres, and on the default when it is Snowflake', async () => {
    const preW8 = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Before W.8' },
      widgets: [
        { type: 'kpi', title: 'Legacy', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, query: 'SELECT 1' },
        { type: 'kpi', title: 'Source', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, dataSource: { kind: 'snowflake', query: 'SELECT 2' } },
        { type: 'kpi', title: 'Inline', config: { value: 3 }, position: { x: 0, y: 0, w: 1, h: 1 } },
        // A config widgetHasSql can't read counts as SQL.
        { type: 'chart', title: 'Odd', config: { granularity: { options: [null] } }, position: { x: 0, y: 0, w: 1, h: 1 } },
      ],
    });
    const pgDefault = await org(`connections:\n${entry('app_db', 'postgres', 'Product database', '    default: true\n')}${entry('finance', 'snowflake', 'Finance')}`);
    const intoPg = await importInto(pgDefault, preW8);
    expect(intoPg.bound).toEqual({ Legacy: 'unbound:snowflake:(default)', Source: 'unbound:snowflake:(default)', Inline: null, Odd: 'unbound:snowflake:(default)' });
    expect(intoPg.unbound).toEqual(['Legacy', 'Source', 'Odd']);
    expect(intoPg.warnings.find((w) => w.widget === 'Legacy')!.detail).toContain('"Product database" (postgres, id "app_db")');
    await expect(resolveConnectionId(pgDefault, 'unbound:snowflake:(default)')).rejects.toThrow('no connection "unbound:snowflake:(default)"');
    // So is a widget on the exporting org's default, which exports with no connection.
    expect((await importInto(pgDefault)).bound).toMatchObject({ Revenue: 'finance', Default: 'unbound:snowflake:(default)' });

    const intoSnowflake = await importInto(target, preW8);
    expect(intoSnowflake.bound).toEqual({ Legacy: 'main', Source: 'main', Inline: null, Odd: 'main' });
    expect(intoSnowflake.unbound).toEqual([]);

    // Re-exported and imported back, it stays unbound, even beside a non-default Snowflake `warehouse`.
    const withWarehouse = await org(`connections:\n${entry('app_db', 'postgres', 'Product database', '    default: true\n')}${entry('warehouse', 'snowflake', 'Warehouse')}`);
    const first = await importInto(withWarehouse, preW8);
    scope.orgId = withWarehouse;
    const res = await exportDashboard(new NextRequest(`http://localhost/api/dashboards/${first.id}/export`), { params: Promise.resolve({ id: first.id }) });
    expect(res.status).toBe(200);
    const again = await res.text();
    const back = await importInto(withWarehouse, again);
    expect(back.bound).toEqual({ Legacy: 'unbound:snowflake:(default)', Source: 'unbound:snowflake:(default)', Inline: null, Odd: 'unbound:snowflake:(default)' });
    expect(back.unbound).toEqual(['Legacy', 'Source', 'Odd']);
    expect(back.warnings.find((w) => w.widget === 'Legacy')!.detail).toContain('"Product database" (postgres, id "app_db")');
    expect((await importInto(target, again)).bound).toEqual({ Legacy: 'main', Source: 'main', Inline: null, Odd: 'main' });
  });

  // The save pins only the unset SQL already stored, so SQL stored unset after it would run on the new default.
  it('keeps SQL that names no connection on the Snowflake default it read, when a save moves the default off Snowflake meanwhile', async () => {
    const o = await org(`connections:\n${entry('main', 'snowflake', 'Main', '    default: true\n')}${entry('app_db', 'postgres', 'Product database')}`);
    const preW8 = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Default moved meanwhile' },
      widgets: [
        { type: 'kpi', title: 'Legacy', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, query: 'SELECT 1' },
        { type: 'kpi', title: 'Source', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, dataSource: { kind: 'snowflake', query: 'SELECT 2' } },
        { type: 'kpi', title: 'Inline', config: { value: 3 }, position: { x: 0, y: 0, w: 1, h: 1 } },
      ],
    });
    let moved = false;
    interleave.afterRead = async () => {
      const latest = await getLatestOrgConfigVersion(o);
      const orgYaml = `connections:\n${entry('main', 'snowflake', 'Main')}${entry('app_db', 'postgres', 'Product database', '    default: true\n')}`;
      moved = (await saveOrgConfigIfLatest(o, { orgYaml, actor: ACTOR }, latest!.version)) !== null;
    };
    const { bound, unbound } = await importInto(o, preW8);
    expect(moved).toBe(true);
    expect((await listPortableConnections(o)).find((c) => c.default)).toMatchObject({ id: 'app_db', type: 'postgres' });
    // On Snowflake main, where the import read the default, never unset on Postgres app_db.
    expect(bound).toEqual({ Legacy: 'main', Source: 'main', Inline: null });
    expect(unbound).toEqual([]);
  });

  // The session, dashboard and widget inserts run in one transaction.
  it('an import whose widget insert fails leaves no dashboard or session', async () => {
    const o = await org(`connections:\n${entry('main', 'snowflake', 'Main', '    default: true\n')}`);
    const body = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Half imported' },
      widgets: [{ type: 'kpi', title: 'Fine', config: {}, position: { x: 0, y: 0, w: 1, h: 1 } }],
    });
    scope.orgId = o;
    // Fail the widget insert itself, independent of any column value: the sortOrder check may start
    // rejecting an out-of-range sort_order with a 400 before the row is ever inserted, which
    // would write nothing and no longer exercise the transaction. The session and dashboard
    // inserts run first and succeed; only the transaction keeps them from being left behind.
    // insert() lives on PgDatabase.prototype, shared by the transaction handle the route uses.
    let proto: { insert: (table: unknown) => unknown } = Object.getPrototypeOf(db);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, 'insert')) proto = Object.getPrototypeOf(proto);
    const realInsert = proto.insert;
    const spy = vi.spyOn(proto, 'insert').mockImplementation(function (this: unknown, table: unknown) {
      if (table === dashboardWidgets) throw new Error('simulated widget insert failure');
      return realInsert.call(this, table);
    });
    try {
      const failure = await importDashboard(new NextRequest('http://localhost/api/dashboards/import', { method: 'POST', body }))
        .then(() => null, (e: unknown) => e as Error | null);
      expect(failure).toBeInstanceOf(Error);
      expect(failure?.message).toContain('simulated widget insert failure');
    } finally {
      spy.mockRestore();
    }
    expect(await db.select({ id: dashboards.id }).from(dashboards).where(eq(dashboards.orgId, o))).toEqual([]);
    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, o))).toEqual([]);
  });

  // sort_order is int4, and a manifest without sortOrders keeps its order.
  it('refuses an out-of-range sortOrder with a 400 and writes nothing', async () => {
    const o = await org(`connections:\n${entry('main', 'snowflake', 'Main', '    default: true\n')}`);
    const body = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Too far' },
      widgets: [
        { type: 'kpi', title: 'Fine', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, sortOrder: 0 },
        { type: 'kpi', title: 'Off the end', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, sortOrder: 2147483648 },
      ],
    });
    scope.orgId = o;
    const res = await importDashboard(new NextRequest('http://localhost/api/dashboards/import', { method: 'POST', body }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('Not a valid dashboard manifest');
    expect(await db.select({ id: dashboards.id }).from(dashboards).where(eq(dashboards.orgId, o))).toEqual([]);
    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, o))).toEqual([]);
  });

  it('imports widgets without sortOrders in manifest order, 0..n-1', async () => {
    const titles = ['First', 'Second', 'Third'];
    const body = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Hand-written' },
      widgets: titles.map((title) => ({ type: 'kpi', title, config: {}, position: { x: 0, y: 0, w: 1, h: 1 } })),
    });
    const { id } = await importInto(target, body);
    const rows = await db.select({ title: dashboardWidgets.title, sortOrder: dashboardWidgets.sortOrder }).from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, id));
    expect(Object.fromEntries(rows.map((r) => [r.title, r.sortOrder]))).toEqual({ First: 0, Second: 1, Third: 2 });
  });

  it("drops a data source's own connectionId: an older export binds by id, a disabled one stays unbound", async () => {
    const old = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Older export' },
      widgets: [
        { type: 'kpi', title: 'Legacy', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, query: 'SELECT 1' },
        { type: 'kpi', title: 'Main', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, dataSource: { kind: 'sql', connectionId: 'main', query: 'SELECT 2' } },
        { type: 'kpi', title: 'Archived', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, dataSource: { kind: 'sql', connectionId: 'archive', query: 'SELECT 3' } },
      ],
    });
    const { id, bound, unbound } = await importInto(target, old);
    expect(bound).toEqual({ Legacy: 'main', Main: 'main', Archived: 'unbound:archive' });
    expect(unbound).toEqual(['Archived']);
    const rows = await db.select({ title: dashboardWidgets.title, dataSource: dashboardWidgets.dataSource }).from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, id));
    expect(Object.fromEntries(rows.map((r) => [r.title, r.dataSource]))).toEqual({
      Legacy: null,
      Main: { kind: 'sql', query: 'SELECT 2' },
      Archived: { kind: 'sql', query: 'SELECT 3' },
    });
  });

  it("a duplicate of an imported dashboard keeps each widget's data source and binding, and exports the same connections", async () => {
    const old = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'To duplicate' },
      widgets: [
        { type: 'kpi', title: 'Main', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, dataSource: { kind: 'sql', connectionId: 'main', query: 'SELECT 2' } },
        { type: 'kpi', title: 'Archived', config: {}, position: { x: 0, y: 0, w: 1, h: 1 }, dataSource: { kind: 'sql', connectionId: 'archive', query: 'SELECT 3' } },
      ],
    });
    const imported = await importInto(target, old);
    scope.orgId = target;
    const dup = await duplicateDashboard(new NextRequest(`http://localhost/api/dashboards/${imported.id}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id: imported.id }) });
    expect(dup.status).toBe(201);
    const copyId = ((await dup.json()) as { id: string }).id;
    const rows = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, copyId));
    expect(Object.fromEntries(rows.map((r) => [r.title, [r.connectionId, r.dataSource]]))).toEqual({
      Main: ['main', { kind: 'sql', query: 'SELECT 2' }],
      Archived: ['unbound:archive', { kind: 'sql', query: 'SELECT 3' }],
    });

    const exported = async (id: string) => {
      scope.orgId = target;
      const res = await exportDashboard(new NextRequest(`http://localhost/api/dashboards/${id}/export`), { params: Promise.resolve({ id }) });
      expect(res.status).toBe(200);
      return res.text();
    };
    const copyManifest = await exported(copyId);
    const refs = (m: string) => Object.fromEntries(JSON.parse(m).widgets.map((w: { title: string; connection: unknown }) => [w.title, w.connection]));
    expect(refs(copyManifest)).toEqual({ Main: { id: 'main', label: 'Main', type: 'snowflake' }, Archived: { id: 'archive' } });
    expect(refs(copyManifest)).toEqual(refs(await exported(imported.id)));
    expect((await importInto(target, copyManifest)).bound).toEqual({ Main: 'main', Archived: 'unbound:archive' });
  });
});
