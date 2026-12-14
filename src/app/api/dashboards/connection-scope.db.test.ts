import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'scope@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// Set to make the next connection reads fail as a DB or secret-store outage would.
const outage = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/connections')>();
  return {
    ...actual,
    listPortableConnections: async (orgId: string) => {
      if (outage.on) throw new Error('connection terminated unexpectedly');
      return actual.listPortableConnections(orgId);
    },
  };
});

/**
 * Every path that writes a widget's connection from a client, a manifest, the
 * model or a stored copy, through the real routes and tools against
 * a real, migrated Postgres and config store: org B's connection id, or a
 * connection org A has disabled, is never stored bound on org A's widget. An
 * import, duplicate or restore leaves it unbound with a warning per widget;
 * the widget APIs refuse it with a 400; the agent tools' schema takes no
 * connection from the model, so none is stored. Runs only
 * with DASHBOARD_PORTABLE_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DASHBOARD_PORTABLE_DB_TESTS === '1')('widget connections are scoped to the caller\'s org', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, asc, eq, inArray } = await import('drizzle-orm');
  const { auditEvents, dashboardCertificationReviews, dashboardVersions, dashboards, dashboardWidgets, dataSteps, orgConfigVersions, organizations, profiles, sessions, warehouseQueryLog } = await import('@/lib/db/schema');
  const { PIN_OFF_SNOWFLAKE_DEFAULTS_STEP, resetPinOffSnowflakeDefaultsForTests } = await import('@/lib/warehouse/pin-off-snowflake-defaults');
  const { getLatestOrgConfigVersion, saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { createDashboardVersion } = await import('@/lib/dashboard/version-manager');
  const { computeCertificationContentHash, loadCertificationStaleness, revokeCertificationIfChanged } = await import('@/lib/dashboards/certification');
  const { dashboardConnector } = await import('@/lib/agent/connectors/dashboard');
  const { POST: importDashboard } = await import('./import/route');
  const { POST: duplicateDashboard } = await import('./[id]/duplicate/route');
  const { POST: restoreVersion } = await import('./[id]/versions/[versionId]/restore/route');
  const { POST: createWidget } = await import('./[id]/widgets/route');
  const { PATCH: updateWidget } = await import('./[id]/widgets/[widgetId]/route');

  const ACTOR = 'connection-scope-db-test@example.test';
  const entry = (id: string, extra = '') =>
    `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} data.\n${extra}    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: secret:SCOPE_PAT }\n`;
  const pgEntry = (id: string, extra = '') =>
    `  ${id}:\n    type: postgres\n    label: ${id}\n    description: The ${id} data.\n${extra}    host: db.example.com\n    database: app\n    user: qn_reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:SCOPE_PG }\n`;
  const position = { x: 0, y: 0, w: 1, h: 1 };
  const orgs: string[] = [];
  let orgA = '';
  let userId = '';

  async function org(orgYaml: string): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `scope-${crypto.randomUUID()}`, name: 'Connection scope test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    await seedOrgConfigIfEmpty(o.id, { orgYaml, actor: ACTOR });
    return o.id;
  }

  /** A dashboard of org A whose widgets were stored naming org B's connection and A's disabled one, as before W.8's checks. */
  async function foreignDashboard(): Promise<string> {
    const [session] = await db.insert(sessions).values({ userId, orgId: orgA, title: 'scope' }).returning();
    const [dash] = await db.insert(dashboards).values({ userId, orgId: orgA, sessionId: session.id, title: 'Scope' }).returning();
    await db.insert(dashboardWidgets).values([
      { dashboardId: dash.id, type: 'kpi', title: 'Foreign', config: {} as never, position, dataSource: { kind: 'sql', connectionId: 'b_only', query: 'SELECT 1' }, sortOrder: 0 },
      { dashboardId: dash.id, type: 'kpi', title: 'Disabled', config: {} as never, position, query: 'SELECT 2', connectionId: 'a_off', sortOrder: 1 },
      { dashboardId: dash.id, type: 'kpi', title: 'Own', config: {} as never, position, query: 'SELECT 3', connectionId: 'a_main', sortOrder: 2 },
    ]);
    return dash.id;
  }

  const stored = async (dashboardId: string) =>
    Object.fromEntries((await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dashboardId)).orderBy(asc(dashboardWidgets.sortOrder)))
      .map((w) => [w.title, [w.connectionId, w.dataSource]]));
  /**
   * Fail every dashboard_widgets insert, as a dropped connection would, until restored. A
   * widget id another dashboard holds no longer gets that far: the restore refuses it first.
   * insert() lives on PgDatabase.prototype, shared by the transaction handle.
   */
  function failWidgetInserts() {
    let proto: { insert: (table: unknown) => unknown } = Object.getPrototypeOf(db);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, 'insert')) proto = Object.getPrototypeOf(proto);
    const realInsert = proto.insert;
    return vi.spyOn(proto, 'insert').mockImplementation(function (this: unknown, table: unknown) {
      if (table === dashboardWidgets) throw new Error('simulated widget insert failure');
      return realInsert.call(this, table);
    });
  }
  const unbound = (warnings: { widget: string; kind: string }[]) => warnings.filter((w) => w.kind === 'connection-unbound').map((w) => w.widget);

  // Each path's stored result for the rows foreignDashboard writes.
  const SCOPED = {
    Foreign: ['unbound:b_only', { kind: 'sql', query: 'SELECT 1' }],
    Disabled: ['unbound:snowflake:a_off', null],
    Own: ['a_main', null],
  };

  beforeAll(async () => {
    const [user] = await db.insert(profiles).values({ email: `scope-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = scope.userId = user.id;
    orgA = await org(`connections:\n${entry('a_main', '    default: true\n')}${entry('a_off', '    enabled: false\n')}`);
    await org(`connections:\n${entry('b_only', '    default: true\n')}`);
    scope.orgId = orgA;
  });

  afterAll(async () => {
    if (orgs.length) {
      // add_dashboard_widget's test run is in the org's history.
      await db.delete(warehouseQueryLog).where(inArray(warehouseQueryLog.orgId, orgs));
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

  it("import leaves org B's connection and a disabled one unbound, with a warning each", async () => {
    const manifest = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Foreign manifest' },
      widgets: [
        { type: 'kpi', title: 'Foreign', config: {}, position, dataSource: { kind: 'sql', connectionId: 'b_only', query: 'SELECT 1' }, sortOrder: 0 },
        { type: 'kpi', title: 'Disabled', config: {}, position, query: 'SELECT 2', connection: { id: 'a_off', label: 'a_off', type: 'snowflake' }, sortOrder: 1 },
        { type: 'kpi', title: 'Own', config: {}, position, query: 'SELECT 3', connection: { id: 'a_main', label: 'a_main', type: 'snowflake' }, sortOrder: 2 },
      ],
    });
    const res = await importDashboard(new NextRequest('http://localhost/api/dashboards/import', { method: 'POST', body: manifest }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { id: string; warnings: { widget: string; kind: string }[] };
    expect(await stored(json.id)).toEqual(SCOPED);
    expect(unbound(json.warnings)).toEqual(['Foreign', 'Disabled']);
  });

  it("duplicate stores a copy's foreign or disabled connection unbound, with a warning each", async () => {
    const id = await foreignDashboard();
    const res = await duplicateDashboard(new NextRequest(`http://localhost/api/dashboards/${id}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { id: string; warnings: { widget: string; kind: string; detail: string }[] };
    expect(await stored(json.id)).toEqual(SCOPED);
    expect(unbound(json.warnings)).toEqual(['Foreign', 'Disabled']);
    // Duplicating again makes another copy, so the hint says to drop this one.
    for (const w of json.warnings) expect(w.detail).toContain('delete this copy and duplicate the dashboard again');
  });

  it("restoring a version stores its foreign or disabled connection unbound, with a warning each", async () => {
    const id = await foreignDashboard();
    const versionId = await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' });
    expect(versionId).not.toBeNull();
    const res = await restoreVersion(
      new NextRequest(`http://localhost/api/dashboards/${id}/versions/${versionId}/restore`, { method: 'POST' }),
      { params: Promise.resolve({ id, versionId: versionId! }) },
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { warnings: { widget: string; kind: string; detail: string }[] };
    expect(await stored(id)).toEqual(SCOPED);
    expect(unbound(json.warnings)).toEqual(['Foreign', 'Disabled']);
    for (const w of json.warnings) expect(w.detail).toContain('restore another version and then this one again');
    // The snapshot keeps what it recorded, so restoring it once the connection is usable again rebinds it.
    const [version] = await db.select().from(dashboardVersions).where(eq(dashboardVersions.id, versionId!));
    expect((version.snapshot as { widgets: { connection_id: string | null }[] }).widgets.map((w) => w.connection_id)).toEqual([null, 'a_off', 'a_main']);
  });

  it("restoring a certified version that leaves a widget unbound revokes its certification and doesn't re-certify it", async () => {
    const [session] = await db.insert(sessions).values({ userId, orgId: orgA, title: 'scope' }).returning();
    const [dash] = await db.insert(dashboards).values({ userId, orgId: orgA, sessionId: session.id, title: 'Certified' }).returning();
    await db.insert(dashboardWidgets).values({ dashboardId: dash.id, type: 'kpi', title: 'Disabled', config: {} as never, position, query: 'SELECT 2', connectionId: 'a_off', sortOrder: 0 });
    const contentHash = (await computeCertificationContentHash(dash.id, orgA))!;
    const [review] = await db.insert(dashboardCertificationReviews)
      .values({ dashboardId: dash.id, requestedBy: userId, status: 'passed', contentHash, completedAt: new Date() })
      .returning();
    const versionId = (await createDashboardVersion({ dashboardId: dash.id, orgId: orgA, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' }))!;
    await db.update(dashboardVersions).set({ certifiedReviewId: review.id }).where(eq(dashboardVersions.id, versionId));
    await db.update(dashboards)
      .set({ certifiedBy: userId, certifiedAt: new Date(), certifiedReviewId: review.id, certifiedContentHash: contentHash, certifiedVersionId: versionId })
      .where(eq(dashboards.id, dash.id));

    const res = await restoreVersion(
      new NextRequest(`http://localhost/api/dashboards/${dash.id}/versions/${versionId}/restore`, { method: 'POST' }),
      { params: Promise.resolve({ id: dash.id, versionId }) },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { recertified: boolean }).recertified).toBe(false);
    expect(await stored(dash.id)).toEqual({ Disabled: ['unbound:snowflake:a_off', null] });
    const [after] = await db.select({ certifiedBy: dashboards.certifiedBy }).from(dashboards).where(eq(dashboards.id, dash.id));
    expect(after.certifiedBy).toBeNull();
  });

  it('import, duplicate and restore answer a connection read outage with a 503, writing nothing', async () => {
    const id = await foreignDashboard();
    const versionId = (await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' }))!;
    const before = await stored(id);
    const dashboardCount = async () => (await db.select({ id: dashboards.id }).from(dashboards).where(eq(dashboards.orgId, orgA))).length;
    const versionCount = async () => (await db.select({ id: dashboardVersions.id }).from(dashboardVersions).where(eq(dashboardVersions.dashboardId, id))).length;
    const dashboardsBefore = await dashboardCount();
    const versionsBefore = await versionCount();
    const manifest = JSON.stringify({
      formatVersion: 1,
      dashboard: { title: 'Outage manifest' },
      widgets: [{ type: 'kpi', title: 'Own', config: {}, position, query: 'SELECT 3', connection: { id: 'a_main', label: 'a_main', type: 'snowflake' }, sortOrder: 0 }],
    });
    outage.on = true;
    try {
      const imported = await importDashboard(new NextRequest('http://localhost/api/dashboards/import', { method: 'POST', body: manifest }));
      const duplicated = await duplicateDashboard(new NextRequest(`http://localhost/api/dashboards/${id}/duplicate`, { method: 'POST' }), { params: Promise.resolve({ id }) });
      const restored = await restoreVersion(
        new NextRequest(`http://localhost/api/dashboards/${id}/versions/${versionId}/restore`, { method: 'POST' }),
        { params: Promise.resolve({ id, versionId }) },
      );
      expect([imported.status, duplicated.status, restored.status]).toEqual([503, 503, 503]);
    } finally {
      outage.on = false;
    }
    expect(await stored(id)).toEqual(before);
    expect(await dashboardCount()).toBe(dashboardsBefore);
    expect(await versionCount()).toBe(versionsBefore);
  });

  // The restore's delete, insert and dashboard update run in one transaction.
  it('a restore whose widget insert fails leaves the live widgets and the active version as they were', async () => {
    const id = await foreignDashboard();
    const target = (await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' }))!;
    await db.delete(dashboardWidgets).where(and(eq(dashboardWidgets.dashboardId, id), eq(dashboardWidgets.title, 'Own')));
    const active = (await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'user', authorUserId: userId, changeSummary: 'removed' }))!;
    const before = await stored(id);
    expect(Object.keys(before)).toEqual(['Foreign', 'Disabled']);

    const spy = failWidgetInserts();
    let failure: Error | null;
    try {
      failure = await restoreVersion(
        new NextRequest(`http://localhost/api/dashboards/${id}/versions/${target}/restore`, { method: 'POST' }),
        { params: Promise.resolve({ id, versionId: target }) },
      ).then(() => null, (e: unknown) => e as Error);
    } finally {
      spy.mockRestore();
    }
    // The widget insert's failure, not an earlier one that would skip the transaction.
    expect(failure?.message).toContain('simulated widget insert failure');

    expect(await stored(id)).toEqual(before);
    const [row] = await db.select({ activeVersionId: dashboards.activeVersionId }).from(dashboards).where(eq(dashboards.id, id));
    expect(row.activeVersionId).toBe(active);
  });

  // A retry finds the hand edit already saved, and the capture at the version cap never prunes the target.
  it('two failed restores in a row at the version cap leave one safety version and the target intact', async () => {
    const id = await foreignDashboard();
    await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' });
    // The oldest version a prune may delete: version 1 is always kept.
    const target = (await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'user', authorUserId: userId, changeSummary: 'target' }))!;
    // One version short of a prune: 49 prunable ones besides version 1 and the active one, the last.
    for (let n = 3; n <= 51; n++) {
      await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'user', authorUserId: userId, changeSummary: `edit ${n}` });
    }
    // A hand edit since the active version, which each restore captures first.
    await db.update(dashboardWidgets).set({ title: 'Foreign (edited)' }).where(and(eq(dashboardWidgets.dashboardId, id), eq(dashboardWidgets.title, 'Foreign')));

    // As in the one-transaction restore test above, the restore's widget insert fails, after the capture.
    const spy = failWidgetInserts();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const failure = await restoreVersion(
          new NextRequest(`http://localhost/api/dashboards/${id}/versions/${target}/restore`, { method: 'POST' }),
          { params: Promise.resolve({ id, versionId: target }) },
        ).then(() => null, (e: unknown) => e as Error);
        expect(failure?.message).toContain('simulated widget insert failure');
      }
    } finally {
      spy.mockRestore();
    }

    const versions = await db.select({ id: dashboardVersions.id, changeSummary: dashboardVersions.changeSummary })
      .from(dashboardVersions).where(eq(dashboardVersions.dashboardId, id));
    expect(versions.filter((v) => v.changeSummary === 'Unsaved manual edits (captured before restore)')).toHaveLength(1);
    expect(versions.map((v) => v.id)).toContain(target);
  });

  // A widget id another dashboard holds made the restore fail on dashboard_widgets_pkey on every try.
  it('restoring a version whose widget id another dashboard holds answers 409 naming the widget, writing nothing', async () => {
    const id = await foreignDashboard();
    await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' });
    const [targetRow] = await db.select({ id: dashboardVersions.id, versionNumber: dashboardVersions.versionNumber }).from(dashboardVersions).where(eq(dashboardVersions.dashboardId, id));
    const target = targetRow.id;
    // Another dashboard now holds one of the target snapshot's widget ids.
    const [session] = await db.insert(sessions).values({ userId, orgId: orgA, title: 'scope' }).returning();
    const [other] = await db.insert(dashboards).values({ userId, orgId: orgA, sessionId: session.id, title: 'Other' }).returning();
    const [own] = await db.select({ id: dashboardWidgets.id }).from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, id)).orderBy(asc(dashboardWidgets.sortOrder)).offset(2);
    await db.update(dashboardWidgets).set({ dashboardId: other.id }).where(eq(dashboardWidgets.id, own.id));
    const active = (await createDashboardVersion({ dashboardId: id, orgId: orgA, authorKind: 'user', authorUserId: userId, changeSummary: 'moved' }))!;
    // A hand edit since the active version, which a restore that goes ahead captures first.
    await db.update(dashboardWidgets).set({ title: 'Foreign (edited)' }).where(and(eq(dashboardWidgets.dashboardId, id), eq(dashboardWidgets.title, 'Foreign')));
    const before = await stored(id);
    const versionCount = async () => (await db.select({ id: dashboardVersions.id }).from(dashboardVersions).where(eq(dashboardVersions.dashboardId, id))).length;
    const versionsBefore = await versionCount();

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await restoreVersion(
        new NextRequest(`http://localhost/api/dashboards/${id}/versions/${target}/restore`, { method: 'POST' }),
        { params: Promise.resolve({ id, versionId: target }) },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: `Version ${targetRow.versionNumber} can't be restored: its widget "Own" is now on another dashboard. Restore a different version.`,
      });
    }

    expect(await stored(id)).toEqual(before);
    expect(await versionCount()).toBe(versionsBefore);
    const [row] = await db.select({ activeVersionId: dashboards.activeVersionId }).from(dashboards).where(eq(dashboards.id, id));
    expect(row.activeVersionId).toBe(active);
    const [held] = await db.select({ dashboardId: dashboardWidgets.dashboardId }).from(dashboardWidgets).where(eq(dashboardWidgets.id, own.id));
    expect(held.dashboardId).toBe(other.id);
  });

  // A save that moves the default pins live rows with no connection, not snapshots.
  describe('restoring a SQL widget whose snapshot stores no connection', () => {
    type Restored = { warnings: { widget: string; kind: string; detail: string }[]; active_version_id: string; safety_version_id: string | null };
    /**
     * An org seeded with `orgYaml`, moved to `thenYaml` when given, with a dashboard whose SQL widget "Unset"
     * stores no connection, and a version of it.
     */
    async function unsetVersion(orgYaml: string, thenYaml?: string) {
      const orgId = await org(orgYaml);
      const moveDefault = async (next: string) => {
        const latest = (await getLatestOrgConfigVersion(orgId))!;
        expect(await saveOrgConfigIfLatest(orgId, { orgYaml: next, actor: ACTOR }, latest.version)).not.toBeNull();
      };
      if (thenYaml) await moveDefault(thenYaml);
      const [session] = await db.insert(sessions).values({ userId, orgId, title: 'scope' }).returning();
      const [dash] = await db.insert(dashboards).values({ userId, orgId, sessionId: session.id, title: 'Unset' }).returning();
      await db.insert(dashboardWidgets).values({ dashboardId: dash.id, type: 'kpi', title: 'Unset', config: {} as never, position, query: 'SELECT 1', connectionId: null, sortOrder: 0 });
      const versionId = (await createDashboardVersion({ dashboardId: dash.id, orgId, authorKind: 'baseline', authorUserId: userId, changeSummary: 'baseline' }))!;
      const restore = async (): Promise<Restored> => {
        scope.orgId = orgId;
        try {
          const res = await restoreVersion(
            new NextRequest(`http://localhost/api/dashboards/${dash.id}/versions/${versionId}/restore`, { method: 'POST' }),
            { params: Promise.resolve({ id: dash.id, versionId }) },
          );
          expect(res.status).toBe(200);
          return (await res.json()) as Restored;
        } finally {
          scope.orgId = orgA;
        }
      };
      // No live SQL on a connection a later save drops or retypes, or the save would be refused.
      const dropLive = () => db.delete(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dash.id));
      return { orgId, dashboardId: dash.id, versionId, moveDefault, restore, dropLive };
    }
    const finance = (isDefault: boolean) => `connections:\n${entry('finance', isDefault ? '    default: true\n' : '')}${pgEntry('app_db', isDefault ? '' : '    default: true\n')}`;

    it('keeps it on the default while that is the default of then, and pins it there once the default moved', async () => {
      const { dashboardId, moveDefault, restore } = await unsetVersion(finance(true));
      expect((await restore()).warnings).toEqual([]);
      expect(await stored(dashboardId)).toEqual({ Unset: [null, null] });

      await moveDefault(finance(false));
      expect((await restore()).warnings).toEqual([]);
      expect(await stored(dashboardId)).toEqual({ Unset: ['finance', null] });
      // The pinned state is a version of its own: restoring again captures no "unsaved manual edits".
      expect((await restore()).safety_version_id).toBeNull();
    });

    // The pin binds the live row where it ran, which is no move for its certification.
    it('keeps a certification of it once a save that moves the default pins the live row where it ran', async () => {
      const { orgId, dashboardId, versionId, moveDefault } = await unsetVersion(finance(true));
      const certifiedContentHash = await computeCertificationContentHash(dashboardId, orgId);
      await db.update(dashboards).set({ certifiedBy: userId, certifiedAt: new Date(), certifiedContentHash, certifiedVersionId: versionId }).where(eq(dashboards.id, dashboardId));

      await moveDefault(finance(false));
      expect(await stored(dashboardId)).toEqual({ Unset: ['finance', null] });
      expect(await computeCertificationContentHash(dashboardId, orgId)).not.toBe(certifiedContentHash);
      expect(await revokeCertificationIfChanged(dashboardId, orgId)).toBe(false);
      const [dash] = await db.select().from(dashboards).where(eq(dashboards.id, dashboardId));
      expect(dash.certifiedBy).toBe(userId);
      const widgets = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dashboardId));
      expect((await loadCertificationStaleness(dash, widgets))?.edited).toBeNull();

      // Bound anywhere else, it moved.
      await db.update(dashboardWidgets).set({ connectionId: 'app_db' }).where(eq(dashboardWidgets.dashboardId, dashboardId));
      expect(await revokeCertificationIfChanged(dashboardId, orgId)).toBe(true);
    });

    // Review on #881: next to a widget bound elsewhere, the certified hash names that connection.
    it('keeps a certification of it next to a widget bound to another connection once the pin binds it where it ran', async () => {
      const { orgId, dashboardId, moveDefault } = await unsetVersion(finance(true));
      await db.insert(dashboardWidgets).values({ dashboardId, type: 'kpi', title: 'Bound', config: {} as never, position, query: 'SELECT 2', connectionId: 'app_db', sortOrder: 1 });
      const versionId = (await createDashboardVersion({ dashboardId, orgId, authorKind: 'user', authorUserId: userId, changeSummary: 'bound' }))!;
      const certifiedContentHash = await computeCertificationContentHash(dashboardId, orgId);
      await db.update(dashboards).set({ certifiedBy: userId, certifiedAt: new Date(), certifiedContentHash, certifiedVersionId: versionId }).where(eq(dashboards.id, dashboardId));

      await moveDefault(finance(false));
      expect(await stored(dashboardId)).toEqual({ Unset: ['finance', null], Bound: ['app_db', null] });
      expect(await revokeCertificationIfChanged(dashboardId, orgId)).toBe(false);
      const [dash] = await db.select().from(dashboards).where(eq(dashboards.id, dashboardId));
      expect(dash.certifiedBy).toBe(userId);
      const widgets = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, dashboardId));
      expect((await loadCertificationStaleness(dash, widgets))?.edited).toBeNull();

      // The bound widget moved.
      await db.update(dashboardWidgets).set({ connectionId: 'finance' }).where(and(eq(dashboardWidgets.dashboardId, dashboardId), eq(dashboardWidgets.title, 'Bound')));
      expect(await revokeCertificationIfChanged(dashboardId, orgId)).toBe(true);
    });

    it('leaves it unbound with a warning when the default of then is now another engine under the same id', async () => {
      const { dashboardId, moveDefault, restore, dropLive } = await unsetVersion(`connections:\n${entry('app_db', '    default: true\n')}`);
      await dropLive();
      await moveDefault(`connections:\n${pgEntry('app_db', '    default: true\n')}`);
      const { warnings } = await restore();
      expect(await stored(dashboardId)).toEqual({ Unset: ['unbound:snowflake:app_db', null] });
      expect(unbound(warnings)).toEqual(['Unset']);
      expect(warnings[0].detail).toContain('which is now postgres');
    });

    // Unset SQL used to be Snowflake SQL: main refused it on another engine's default, and the
    // one-time pin sets it to the newest Snowflake default, not to the default of then.
    it('taken on a Postgres default before the one-time pin: on the Snowflake default before it', async () => {
      const { dashboardId, moveDefault, restore, dropLive } = await unsetVersion(finance(true), finance(false));
      await dropLive();
      await moveDefault(finance(true));
      expect((await restore()).warnings).toEqual([]);
      expect(await stored(dashboardId)).toEqual({ Unset: [null, null] });
    });

    it('pinned there while the default is still that Postgres one, recording the pinned state as the active version', async () => {
      const { dashboardId, versionId, restore } = await unsetVersion(finance(true), finance(false));
      const first = await restore();
      expect(first.warnings).toEqual([]);
      expect(await stored(dashboardId)).toEqual({ Unset: ['finance', null] });
      expect(first.active_version_id).not.toBe(versionId);
      const [active] = await db.select().from(dashboardVersions).where(eq(dashboardVersions.id, first.active_version_id));
      expect(active.restoredFromVersionId).toBe(versionId);
      const [dash] = await db.select({ activeVersionId: dashboards.activeVersionId }).from(dashboards).where(eq(dashboards.id, dashboardId));
      expect(dash.activeVersionId).toBe(first.active_version_id);

      // The live state is that version's: restoring again captures no "unsaved manual edits".
      const again = await restore();
      expect(again.safety_version_id).toBeNull();
      expect(await stored(dashboardId)).toEqual({ Unset: ['finance', null] });
    });

    it('unbound with a warning when no Snowflake default it ran on is known', async () => {
      const { dashboardId, restore } = await unsetVersion(`connections:\n${pgEntry('app_db', '    default: true\n')}`);
      const { warnings } = await restore();
      expect(await stored(dashboardId)).toEqual({ Unset: ['unbound:snowflake:warehouse', null] });
      expect(unbound(warnings)).toEqual(['Unset']);
    });

    it('taken on a Postgres default after the one-time pin: on that default, which it was written for', async () => {
      await db.insert(dataSteps).values({ name: PIN_OFF_SNOWFLAKE_DEFAULTS_STEP, result: {}, completedAt: new Date(Date.now() - 3_600_000) });
      try {
        const { dashboardId, moveDefault, restore, dropLive } = await unsetVersion(finance(true), finance(false));
        await dropLive();
        await moveDefault(finance(true));
        expect((await restore()).warnings).toEqual([]);
        expect(await stored(dashboardId)).toEqual({ Unset: ['app_db', null] });
      } finally {
        await db.delete(dataSteps).where(eq(dataSteps.name, PIN_OFF_SNOWFLAKE_DEFAULTS_STEP));
        resetPinOffSnowflakeDefaultsForTests();
      }
    });
  });

  it("the widget create and update APIs refuse org B's connection and a disabled one with a 400, storing nothing", async () => {
    const [session] = await db.insert(sessions).values({ userId, orgId: orgA, title: 'scope' }).returning();
    const [dash] = await db.insert(dashboards).values({ userId, orgId: orgA, sessionId: session.id, title: 'Scope' }).returning();
    const params = { params: Promise.resolve({ id: dash.id }) };
    const create = (body: object) => createWidget(new NextRequest(`http://localhost/api/dashboards/${dash.id}/widgets`, { method: 'POST', body: JSON.stringify(body) }), params);
    const base = { type: 'kpi', config: {}, position, query: 'SELECT 1' };

    const own = await create({ ...base, title: 'Own', connection_id: 'a_main' });
    expect(own.status).toBe(201);
    const { id: widgetId } = (await own.json()) as { id: string };
    const patch = (body: object) => updateWidget(
      new NextRequest(`http://localhost/api/dashboards/${dash.id}/widgets/${widgetId}`, { method: 'PATCH', body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: dash.id, widgetId }) },
    );

    for (const named of ['b_only', 'a_off']) {
      for (const naming of [{ connection_id: named }, { data_source: { kind: 'sql', connectionId: named, query: 'SELECT 1' } }]) {
        const created = await create({ ...base, title: named, ...naming });
        expect(created.status).toBe(400);
        expect(((await created.json()) as { error: string }).error).toContain(`"${named}"`);
        const patched = await patch({ query: 'SELECT 2', ...naming });
        expect(patched.status).toBe(400);
      }
    }
    // Only the own-connection widget exists, its SQL as created, on the org's default (W.8).
    expect(await stored(dash.id)).toEqual({ Own: ['a_main', null] });
    const [row] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    expect(row.query).toBe('SELECT 1');
  });

  it("the agent's add and update widget tools never store a connection the model names", async () => {
    const [session] = await db.insert(sessions).values({ userId, orgId: orgA, title: 'scope' }).returning();
    const [dash] = await db.insert(dashboards).values({ userId, orgId: orgA, sessionId: session.id, title: 'Scope' }).returning();
    // The run's client, which add_dashboard_widget test-runs the widget's SQL on.
    const snowflakeConnection = { runQuery: async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } }) };
    const ctx = { dashboardId: dash.id, orgId: orgA, userId, snowflakeConnection } as unknown as Parameters<typeof dashboardConnector.execute>[2];
    const named = { kind: 'snowflake', query: 'SELECT 1', connectionId: 'b_only' };
    const added = await dashboardConnector.execute('add_dashboard_widget', { type: 'kpi', title: 'Agent', config: {}, data_source: named }, ctx);
    const { widget_id } = (added as { data: { widget_id: string } }).data;
    await dashboardConnector.execute('update_dashboard_widget', { widget_id, data_source: { ...named, connectionId: 'a_off', query: 'SELECT 2' } }, ctx);
    expect(await stored(dash.id)).toEqual({ Agent: [null, { kind: 'snowflake', query: 'SELECT 2' }] });
    // A source naming its own connection is no source the tools take.
    await expect(dashboardConnector.execute('add_dashboard_widget', { type: 'kpi', title: 'Sql', config: {}, data_source: { kind: 'sql', query: 'SELECT 1', connectionId: 'b_only' } }, ctx))
      .rejects.toThrow();
  });
});
