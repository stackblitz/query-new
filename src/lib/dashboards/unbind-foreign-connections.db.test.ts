import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The one-time unbind of widgets off their org's enabled connections
 * against a real, migrated Postgres, across orgs: another org's id
 * is unbound as scopeWidgetConnection leaves it, the org's own (enabled or
 * disabled) and the app's own `warehouse` are untouched, the counts are logged
 * and audited per org, a dry run writes nothing (also before data_steps
 * exists), two replicas at once unbind once, and a rerun is a no-op. Each
 * unbound widget's previous reference is recorded, and the restore puts it back.
 * An org skipped for unreadable connections is revisited once they read, once,
 * also from a row written before the skipped ids were recorded;
 * the restore ends those revisits. A save that makes a listed org's
 * connections read revisits it without a start.
 * Each of these revokes the certification of a dashboard whose widgets it
 * changed, in its transaction, and audits it; one it left keeps it.
 * On a database of its own, created and migrated here and dropped after: the
 * step spans every org, and the other suites share DATABASE_URL in parallel.
 * Runs only with DASHBOARD_UNBIND_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.DASHBOARD_UNBIND_DB_TESTS === '1')('the one-time unbind of widgets off their org\'s enabled connections, against Postgres', () => {
  const baseUrl = process.env.DATABASE_URL ?? '';
  const dbName = `unbind_widgets_${process.pid}_${Date.now()}`;
  let admin: import('pg').Client;
  let mod: typeof import('./unbind-foreign-connections');
  let cert: typeof import('./certification');
  let lib: typeof import('@/lib/db');
  let SCHEMA_VERSION: number;

  const SNOWFLAKE = (id: string, extra = '') => `  ${id}:
    type: snowflake
    label: ${id}
    description: The ${id} marts.
${extra}    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
`;
  const HEAD = 'org:\n  allowedEmailDomains: [example.test]\nconnections:\n';
  const position = { x: 0, y: 0, w: 1, h: 1 };

  beforeAll(async () => {
    const url = new URL(baseUrl);
    url.pathname = `/${dbName}`;
    const { default: pg } = await import('pg');
    admin = new pg.Client({ connectionString: baseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    execFileSync('node', ['scripts/migrate.mjs'], { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'ignore' });
    // Read when @/lib/db first connects, below.
    process.env.DATABASE_URL = url.toString();
    lib = await import('@/lib/db');
    mod = await import('./unbind-foreign-connections');
    cert = await import('./certification');
    SCHEMA_VERSION = (await import('@/lib/org-config/schema')).ORG_CONFIG_SCHEMA_VERSION;
  }, 120_000);

  afterAll(async () => {
    await lib?.getPool().end();
    await lib?.getLockPool().end();
    process.env.DATABASE_URL = baseUrl;
    // The pools' backends can outlive end() briefly: FORCE would kill them mid-close, an uncaught FATAL in the closing client.
    for (let i = 0; i < 50; i++) {
      const { rows } = (await admin?.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [dbName])) ?? { rows: [{ n: 0 }] };
      if (rows[0].n === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await admin?.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin?.end();
  });

  const q = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) => (await lib.getPool().query<T>(text, params)).rows;
  const saveYaml = (orgId: string, orgYaml: string) =>
    q(
      `INSERT INTO app.org_config_versions (org_id, version, org_yaml, schema_version, created_by)
       VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions), $2, $3, 'older-build@example.test')`,
      [orgId, orgYaml, SCHEMA_VERSION],
    );
  let userId = '';
  async function org(name: string, ...versions: string[]): Promise<{ orgId: string; dashboardId: string }> {
    const [{ id: orgId }] = await q<{ id: string }>('INSERT INTO app.organizations (name, slug) VALUES ($1, $2) RETURNING id', [name, `${name}-${crypto.randomUUID()}`]);
    for (const yaml of versions) await saveYaml(orgId, yaml);
    return dashboardIn(orgId, name);
  }
  async function dashboardIn(orgId: string, name: string): Promise<{ orgId: string; dashboardId: string }> {
    const [{ id: sessionId }] = await q<{ id: string }>('INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, $3) RETURNING id', [orgId, userId, name]);
    const [{ id: dashboardId }] = await q<{ id: string }>(
      'INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES ($1, $2, $3, $4) RETURNING id',
      [orgId, userId, sessionId, name],
    );
    return { orgId, dashboardId };
  }
  type Widget = { title: string; connection_id?: string | null; data_source?: unknown; query?: string | null; config?: unknown; type?: string };
  async function widgets(dashboardId: string, list: Widget[]): Promise<void> {
    for (const [i, w] of list.entries()) {
      await q(
        `INSERT INTO app.dashboard_widgets (dashboard_id, type, title, config, position, query, data_source, connection_id, sort_order, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() - interval '30 days')`,
        [dashboardId, w.type ?? 'kpi', w.title, JSON.stringify(w.config ?? {}), JSON.stringify(position), w.query ?? null,
          w.data_source === undefined ? null : JSON.stringify(w.data_source), w.connection_id ?? null, i],
      );
    }
  }
  // Certified as it stands now, as a passing review pins it.
  const certify = async (orgId: string, dashboardId: string) => {
    const hash = await cert.computeCertificationContentHash(dashboardId, orgId);
    await q('UPDATE app.dashboards SET certified_by = $1, certified_at = now(), certified_content_hash = $2 WHERE id = $3', [userId, hash, dashboardId]);
  };
  const certified = async (dashboardId: string) =>
    (await q<{ certified: boolean }>('SELECT certified_by IS NOT NULL AS certified FROM app.dashboards WHERE id = $1', [dashboardId]))[0].certified;
  const stored = async () =>
    Object.fromEntries(
      (await q<{ title: string; connection_id: string | null; data_source: unknown; recent: boolean }>(
        `SELECT title, connection_id, data_source, updated_at > now() - interval '1 day' AS recent FROM app.dashboard_widgets ORDER BY title`,
      )).map((w) => [w.title, [w.connection_id, w.data_source, w.recent]]),
    );

  let A = '';
  let B = '';
  let C = '';
  let D = '';
  let E = '';
  let G = '';
  let K = '';
  // Dashboards certified before the step: B's and C's have a foreign widget, F's none.
  let BD = '';
  let CD = '';
  let FD = '';
  // What each widget holds once unbound; the third item: whether the step wrote it.
  const AFTER = {
    'A foreign source': ['unbound:b_only', { kind: 'sql', query: 'SELECT 1' }, true],
    'A foreign column': ['unbound:b_only', null, true],
    'A foreign aggregate': ['unbound:b_only', null, true],
    'A disabled': ['a_off', null, false],
    'A dropped': ['unbound:a_gone', null, true],
    'A shadowed column': ['a_main', { kind: 'sql', connectionId: 'a_main', query: 'SELECT 7' }, true],
    'A own': ['a_main', null, false],
    'A own source': [null, { kind: 'sql', connectionId: 'a_main', query: 'SELECT 9' }, false],
    'A already unbound': ['unbound:b_only', null, false],
    'B own': ['b_only', null, false],
    'B foreign': ['unbound:a_main', null, true],
    'B warehouse': ['warehouse', null, false],
    'C unreadable': ['c_main', null, false],
    'C foreign': ['b_only', null, false],
    'D unknown type': ['d_future', null, false],
    'D foreign': ['unbound:b_only', null, true],
    'Deployment warehouse': ['warehouse', null, false],
    'E warehouse': ['warehouse', null, false],
    'E foreign': ['unbound:b_only', null, true],
    'F warehouse': ['warehouse', null, false],
  };
  let before: Record<string, unknown[]> = {};

  beforeAll(async () => {
    [{ id: userId }] = await q<{ id: string }>('INSERT INTO app.profiles (email) VALUES ($1) RETURNING id', [`unbind-${crypto.randomUUID()}@example.test`]);
    const a = await org(
      'a',
      // An older version had a_gone; the latest doesn't.
      `${HEAD}${SNOWFLAKE('a_main', '    default: true\n')}${SNOWFLAKE('a_gone')}`,
      `${HEAD}${SNOWFLAKE('a_main', '    default: true\n')}${SNOWFLAKE('a_off', '    enabled: false\n')}`,
    );
    const b = await org('b', `${HEAD}${SNOWFLAKE('b_only', '    default: true\n')}`);
    // Its connections section doesn't validate: what it holds isn't known.
    const c = await org('c', `${HEAD}  c_main:\n    type: snowflake\n`);
    // d_future is of a type this build doesn't know, so its read leaves it out.
    const d = await org('d', `${HEAD}${SNOWFLAKE('d_main', '    default: true\n')}  d_future:\n    type: futuredb\n    label: Future\n    description: A newer build's engine.\n`);
    // Nothing stored: the deployment org runs on the env's `warehouse`, and a tenant's widgets store it too.
    const deployment = await dashboardIn((await import('@/lib/db/schema')).SINGLE_ORG_ID, 'deployment');
    const e = await org('e');
    // The legacy single-Snowflake section.
    const f = await org('f', 'org:\n  allowedEmailDomains: [example.test]\nwarehouse:\n  type: snowflake\n  account: acme-xy12345\n  username: SVC\n  warehouse: WH\n  database: D\n  schema: S\n  auth: { mode: pat, secretRef: secret:SF_TOKEN }\n');
    [A, B, C, D, E] = [a.orgId, b.orgId, c.orgId, d.orgId, e.orgId];
    await widgets(a.dashboardId, [
      { title: 'A foreign source', data_source: { kind: 'sql', connectionId: 'b_only', query: 'SELECT 1' } },
      { title: 'A foreign column', query: 'SELECT 2', connection_id: 'b_only' },
      { title: 'A foreign aggregate', type: 'kpi', config: { aggregate: { query: 'SELECT 3' } }, connection_id: 'b_only' },
      { title: 'A disabled', query: 'SELECT 4', connection_id: 'a_off' },
      { title: 'A dropped', query: 'SELECT 5', connection_id: 'a_gone' },
      { title: 'A shadowed column', data_source: { kind: 'sql', connectionId: 'a_main', query: 'SELECT 7' }, connection_id: 'b_only' },
      { title: 'A own', query: 'SELECT 8', connection_id: 'a_main' },
      { title: 'A own source', data_source: { kind: 'sql', connectionId: 'a_main', query: 'SELECT 9' } },
      { title: 'A already unbound', query: 'SELECT 10', connection_id: 'unbound:b_only' },
    ]);
    await widgets(b.dashboardId, [
      { title: 'B own', query: 'SELECT 11', connection_id: 'b_only' },
      { title: 'B foreign', query: 'SELECT 12', connection_id: 'a_main' },
      // 0098 backfilled `warehouse` onto every SQL widget, connections orgs' included.
      { title: 'B warehouse', query: 'SELECT 16', connection_id: 'warehouse' },
    ]);
    await widgets(deployment.dashboardId, [{ title: 'Deployment warehouse', query: 'SELECT 17', connection_id: 'warehouse' }]);
    await widgets(e.dashboardId, [
      { title: 'E warehouse', query: 'SELECT 18', connection_id: 'warehouse' },
      { title: 'E foreign', query: 'SELECT 19', connection_id: 'b_only' },
    ]);
    await widgets(f.dashboardId, [{ title: 'F warehouse', query: 'SELECT 20', connection_id: 'warehouse' }]);
    await widgets(c.dashboardId, [
      { title: 'C unreadable', query: 'SELECT 13', connection_id: 'c_main' },
      { title: 'C foreign', query: 'SELECT 21', connection_id: 'b_only' },
    ]);
    await widgets(d.dashboardId, [
      { title: 'D unknown type', query: 'SELECT 14', connection_id: 'd_future' },
      { title: 'D foreign', query: 'SELECT 15', connection_id: 'b_only' },
    ]);
    [BD, CD, FD] = [b.dashboardId, c.dashboardId, f.dashboardId];
    for (const [orgId, dashboardId] of [[b.orgId, BD], [c.orgId, CD], [f.orgId, FD]]) await certify(orgId, dashboardId);
    before = await stored();
  });

  const audits = () =>
    q<{ org_id: string; actor_email: string; action: string; metadata: Record<string, unknown> }>(
      `SELECT org_id, actor_email, action, metadata FROM app.audit_events WHERE action = 'dashboard.widget_connection_unbind' ORDER BY org_id`,
    );
  const steps = () => q<{ name: string; result: unknown }>('SELECT name, result FROM app.data_steps');
  const records = () =>
    q<{ title: string; org_id: string; refused_connection_id: string; stored_in: string[]; previous_connection_id: string | null; previous_source_connection_id: string | null; unbound_connection_id: string | null; unbound_source_connection_id: string | null; restored: boolean }>(
      `SELECT w.title, r.org_id, r.refused_connection_id, r.stored_in, r.previous_connection_id, r.previous_source_connection_id,
              r.unbound_connection_id, r.unbound_source_connection_id, r.restored_at IS NOT NULL AS restored
         FROM app.widget_connection_unbinds r JOIN app.dashboard_widgets w ON w.id = r.widget_id ORDER BY w.title`,
    );
  /** The connection fields only: a restore writes updated_at too. */
  const connections = (s: Record<string, unknown[]>) => Object.fromEntries(Object.entries(s).map(([title, [c, ds]]) => [title, [c, ds]]));

  const DRY_RUN = () => ({
    status: 'dry-run',
    orgs: expect.arrayContaining([{ orgId: A, foreign: 5 }, { orgId: B, foreign: 1 }, { orgId: D, foreign: 1 }, { orgId: E, foreign: 1 }]),
    widgets: 8,
    skippedOrgs: [C],
  });

  it('a dry run previews a database without data_steps yet; the real run needs it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await q('ALTER TABLE app.data_steps RENAME TO data_steps_later');
    try {
      expect(await mod.unbindForeignWidgetConnections({ dryRun: true })).toEqual(DRY_RUN());
      await expect(mod.unbindForeignWidgetConnections()).rejects.toThrow();
      expect(await stored()).toEqual(before);
    } finally {
      await q('ALTER TABLE app.data_steps_later RENAME TO data_steps');
      vi.restoreAllMocks();
    }
  });

  it('a dry run reports the counts per org and writes nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await mod.unbindForeignWidgetConnections({ dryRun: true });
    expect(result).toEqual(DRY_RUN());
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${A}: would unbind 5 widget(s) on an id it has no connection for`);
    expect(await stored()).toEqual(before);
    expect([await certified(BD), await certified(CD), await certified(FD)]).toEqual([true, true, true]);
    expect(await audits()).toEqual([]);
    expect(await steps()).toEqual([]);
    expect(await records()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("unbinds another org's id, leaves the org's own, disabled ones and `warehouse` included, and logs and audits the counts per org; two replicas unbind once", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A writer (a refresh, say) holding widgets it doesn't change must not hold up the step.
    const writer = await lib.getPool().connect();
    await writer.query('BEGIN');
    await writer.query(`SELECT 1 FROM app.dashboard_widgets WHERE title IN ('A own', 'B own') FOR UPDATE`);
    const run = Promise.all([mod.unbindForeignWidgetConnections(), mod.unbindForeignWidgetConnections()]);
    const blocked = await Promise.race([run.then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 5_000))]);
    await writer.query('ROLLBACK');
    writer.release();
    expect(blocked).toBe(false);
    const results = await run;
    expect(results.map((r) => r.status).sort()).toEqual(['already-done', 'unbound']);
    expect(results.find((r) => r.status === 'unbound')).toMatchObject({ widgets: 8, skippedOrgs: [C] });

    expect(await stored()).toEqual(AFTER);
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${A}: unbound 5 widget(s) on an id it has no connection for`);
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${B}: unbound 1 widget(s) on an id it has no connection for`);
    expect(log).toHaveBeenCalledWith("[dashboards] One-time unbind of widgets off their org's connections: 8 widget(s) in 4 org(s), 1 org(s) skipped");
    expect(warn).toHaveBeenCalledWith(`[dashboards] Org ${C}: widgets left as stored, its stored connections can't be read; a later start revisits it`);
    // Counts and ids, never the SQL or a secret ref.
    const logged = JSON.stringify([...log.mock.calls, ...warn.mock.calls]);
    expect(logged).not.toMatch(/SELECT|secret:|SF_TOKEN/);

    const events = await audits();
    expect(events.map((e) => e.org_id).sort()).toEqual([A, B, D, E].sort());
    const a = events.find((e) => e.org_id === A)!;
    expect(a).toMatchObject({ actor_email: mod.UNBIND_FOREIGN_CONNECTIONS_ACTOR, metadata: { step: mod.UNBIND_FOREIGN_CONNECTIONS_STEP, foreign: 5 } });
    expect((a.metadata.widgets as { connection: string }[]).map((w) => w.connection).sort()).toEqual(['a_gone', 'b_only', 'b_only', 'b_only', 'b_only']);
    expect(JSON.stringify(events)).not.toMatch(/SELECT|secret:/);
    expect(await steps()).toEqual([{ name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP, result: { orgs: 4, widgets: 8, skippedOrgs: 1, skippedOrgIds: [C] } }]);

    // B's certified dashboard lost a widget's connection, in the step's transaction; C's was skipped, F's untouched.
    expect([await certified(BD), await certified(CD), await certified(FD)]).toEqual([false, true, true]);
    expect(events.find((e) => e.org_id === B)?.metadata.certificationRevoked).toEqual([BD]);
    expect(events.filter((e) => e.org_id !== B).map((e) => e.metadata.certificationRevoked)).toEqual([undefined, undefined, undefined]);

    // Each unbound widget's previous reference, recorded with the unbind, once: what the restore puts back.
    const recorded = await records();
    expect(recorded.map((r) => r.title).sort()).toEqual(Object.entries(AFTER).filter(([, [, , wrote]]) => wrote).map(([title]) => title).sort());
    expect(recorded.find((r) => r.title === 'A foreign source')).toEqual({
      title: 'A foreign source', org_id: A, refused_connection_id: 'b_only', stored_in: ['connection_id', 'data_source.connectionId'],
      previous_connection_id: null, previous_source_connection_id: 'b_only', unbound_connection_id: 'unbound:b_only', unbound_source_connection_id: null, restored: false,
    });
    expect(recorded.find((r) => r.title === 'A shadowed column')).toMatchObject({
      stored_in: ['connection_id'], previous_connection_id: 'b_only', previous_source_connection_id: 'a_main', unbound_connection_id: 'a_main', unbound_source_connection_id: 'a_main',
    });
    expect(JSON.stringify(recorded)).not.toMatch(/SELECT|secret:/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('--restore --apply puts them back'));
    vi.restoreAllMocks();
  });

  it('a rerun is a no-op while the skipped org stays unreadable, and so is the unbind itself run again', async () => {
    const after = await stored();
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    expect(await stored()).toEqual(after);
    expect(await steps()).toEqual([{ name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP, result: { orgs: 4, widgets: 8, skippedOrgs: 1, skippedOrgIds: [C] } }]);

    // Without the data_steps row: the unbind finds nothing left to change.
    await q('DELETE FROM app.data_steps');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'unbound', orgs: [], widgets: 0, skippedOrgs: [C] });
    vi.restoreAllMocks();
    expect(await stored()).toEqual(after);
    expect(await audits()).toHaveLength(4);
  });

  it("revisits the skipped org once its connections read: unbinds its foreign ids, once, and leaves other orgs' widgets", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A's widget back on b_only, as a restore of it would leave it: A isn't on the list, so it stays.
    await q(`UPDATE app.dashboard_widgets SET connection_id = 'b_only' WHERE title = 'A foreign column'`);
    const previous = await stored();
    // C fixes its config: c_main is its own now, b_only still isn't.
    await saveYaml(C, `${HEAD}${SNOWFLAKE('c_main', '    default: true\n')}`);

    expect(await mod.unbindForeignWidgetConnections({ dryRun: true })).toEqual({
      status: 'dry-run', orgs: [{ orgId: C, foreign: 1 }], widgets: 1, skippedOrgs: [], revisitedOrgs: [C],
    });
    expect(await stored()).toEqual(previous);

    // Two replicas at once: one revisits, the other finds nothing left.
    const results = await Promise.all([mod.unbindForeignWidgetConnections(), mod.unbindForeignWidgetConnections()]);
    expect(results).toEqual(expect.arrayContaining([
      { status: 'already-done' },
      { status: 'unbound', orgs: [{ orgId: C, foreign: 1 }], widgets: 1, skippedOrgs: [], revisitedOrgs: [C] },
    ]));
    // Only C's foreign widget: A's, on b_only, is left.
    expect(await stored()).toEqual({ ...previous, 'C foreign': ['unbound:b_only', null, true] });
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${C}: unbound 1 widget(s) on an id it has no connection for`);
    expect(log).toHaveBeenCalledWith("[dashboards] Revisit of the orgs the one-time unbind skipped: 1 org(s) read now, 1 widget(s) in 1 org(s), 0 org(s) still skipped");
    const [event] = (await audits()).filter((e) => e.org_id === C);
    expect(event).toMatchObject({ actor_email: mod.UNBIND_FOREIGN_CONNECTIONS_ACTOR, metadata: { step: mod.UNBIND_FOREIGN_CONNECTIONS_STEP, foreign: 1, revisit: true, certificationRevoked: [CD] } });
    expect([await certified(CD), await certified(FD)]).toEqual([false, true]);
    expect((await records()).filter((r) => r.org_id === C)).toMatchObject([{ title: 'C foreign', refused_connection_id: 'b_only', previous_connection_id: 'b_only', restored: false }]);
    // The row the core run above wrote (it unbound nothing), C now off its list.
    expect(await steps()).toEqual([{
      name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
      result: { orgs: 0, widgets: 0, skippedOrgs: 1, skippedOrgIds: [], revisitedOrgs: 1, revisitedWidgets: 1 },
    }]);

    // Once: a later start doesn't come back to C.
    await q(`UPDATE app.dashboard_widgets SET connection_id = 'b_only' WHERE title = 'C foreign'`);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    expect((await stored())['C foreign'].slice(0, 2)).toEqual(['b_only', null]);
    await q(`UPDATE app.dashboard_widgets SET connection_id = 'unbound:b_only' WHERE title = 'A foreign column'`);
    vi.restoreAllMocks();
  });

  it('finds the skipped orgs again from a row written before their ids were recorded, and revisits them once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // G's and K's connections couldn't be read when the step ran; H's could, with nothing it unbound.
    const g = await org('g', `${HEAD}  g_main:\n    type: snowflake\n`);
    const h = await org('h', `${HEAD}${SNOWFLAKE('h_main', '    default: true\n')}`);
    const k = await org('k', `${HEAD}  k_main:\n    type: snowflake\n`);
    [G, K] = [g.orgId, k.orgId];
    await widgets(g.dashboardId, [{ title: 'G foreign', query: 'SELECT 22', connection_id: 'b_only' }]);
    await widgets(h.dashboardId, [{ title: 'H own', query: 'SELECT 23', connection_id: 'h_main' }]);
    await widgets(k.dashboardId, [{ title: 'K foreign', query: 'SELECT 24', connection_id: 'b_only' }]);
    await q(`UPDATE app.data_steps SET result = '{"orgs": 4, "widgets": 8, "skippedOrgs": 2}', completed_at = date_trunc('milliseconds', now() - interval '1 minute') + interval '500 microseconds'`);
    // G's version was saved in the same millisecond as completed_at, just before it: a cutoff from a JS Date (milliseconds) leaves it out.
    await q(`UPDATE app.org_config_versions SET created_at = (SELECT completed_at FROM app.data_steps) - interval '100 microseconds' WHERE org_id = $1`, [g.orgId]);
    await q(`UPDATE app.org_config_versions SET created_at = now() - interval '2 minutes' WHERE org_id = ANY($1::uuid[])`, [[h.orgId, k.orgId]]);
    // C's unreadable version too: only its undo record (from its revisit) keeps it out.
    await q(`UPDATE app.org_config_versions SET created_at = now() - interval '2 minutes' WHERE org_id = $1 AND version = (SELECT min(version) FROM app.org_config_versions WHERE org_id = $1)`, [C]);
    // Since then: G fixed its config, H broke its own, K's still doesn't read.
    await saveYaml(g.orgId, `${HEAD}${SNOWFLAKE('g_main', '    default: true\n')}`);
    await saveYaml(h.orgId, `${HEAD}  h_main:\n    type: snowflake\n`);

    expect(await mod.unbindForeignWidgetConnections()).toEqual({
      status: 'unbound', orgs: [{ orgId: g.orgId, foreign: 1 }], widgets: 1, skippedOrgs: [K], revisitedOrgs: [g.orgId],
    });
    expect(log).toHaveBeenCalledWith('[dashboards] The one-time unbind recorded 2 skipped org(s) but not which: 2 found again, by the connections they had stored when it ran');
    expect(warn).toHaveBeenCalledWith(`[dashboards] Org ${K}: widgets left as stored, its stored connections can't be read; a later start revisits it`);
    const now = await stored();
    expect(now['G foreign'].slice(0, 2)).toEqual(['unbound:b_only', null]);
    expect(now['H own'].slice(0, 2)).toEqual(['h_main', null]);
    expect(now['K foreign'].slice(0, 2)).toEqual(['b_only', null]);
    // C was unbound by the revisit before; its widget put back on b_only since is left.
    expect(now['C foreign'].slice(0, 2)).toEqual(['b_only', null]);
    // The ids written once, K still on the list.
    expect(await steps()).toEqual([{
      name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
      result: { orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [K], revisitedOrgs: 1, revisitedWidgets: 1 },
    }]);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    vi.restoreAllMocks();
  });

  it('the restore puts every recorded widget back on the connection it had, leaves one changed since, keeps the step done, and ends the revisits', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unbound = await stored();
    const listed = await steps();
    // Certified since, with its widget unbound: the restore moves that widget, so it revokes too.
    await certify(B, BD);
    const dry = await mod.restoreUnboundWidgetConnections({ dryRun: true });
    expect(dry).toEqual({
      status: 'dry-run',
      orgs: expect.arrayContaining([
        { orgId: A, restored: 5, left: 0 }, { orgId: B, restored: 1, left: 0 }, { orgId: D, restored: 1, left: 0 }, { orgId: E, restored: 1, left: 0 },
        // C's widget was put back on b_only by hand since its revisit.
        { orgId: C, restored: 0, left: 1 }, { orgId: G, restored: 1, left: 0 },
      ]),
      widgets: 9,
    });
    expect(dry.orgs).toHaveLength(6);
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${K}: skipped by the unbind, would no longer be revisited`);
    expect(await stored()).toEqual(unbound);
    expect(await steps()).toEqual(listed);
    expect(await certified(BD)).toBe(true);

    // Someone rebinds E's widget meanwhile: the restore leaves it.
    await q(`UPDATE app.dashboard_widgets SET connection_id = 'warehouse' WHERE title = 'E foreign'`);
    const result = await mod.restoreUnboundWidgetConnections();
    expect(result).toEqual({
      status: 'restored',
      orgs: expect.arrayContaining([
        { orgId: A, restored: 5, left: 0 }, { orgId: B, restored: 1, left: 0 }, { orgId: D, restored: 1, left: 0 }, { orgId: E, restored: 0, left: 1 },
        { orgId: C, restored: 0, left: 1 }, { orgId: G, restored: 1, left: 0 },
      ]),
      widgets: 8,
    });
    expect(result.orgs).toHaveLength(6);
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${A}: restored 5 widget(s) to the connection they had before the unbind, 0 left (deleted, or their connection changed since)`);
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${K}: skipped by the unbind, no longer revisited`);
    const restoredNow = { ...connections(before), 'E foreign': ['warehouse', null], 'G foreign': ['b_only', null], 'H own': ['h_main', null], 'K foreign': ['b_only', null] };
    expect(connections(await stored())).toEqual(restoredNow);
    expect((await records()).filter((r) => !r.restored).map((r) => r.title)).toEqual(['C foreign', 'E foreign']);
    const restores = await q<{ org_id: string; metadata: { restored: number; certificationRevoked?: string[] } }>(
      `SELECT org_id, metadata FROM app.audit_events WHERE action = 'dashboard.widget_connection_restore' ORDER BY org_id`,
    );
    expect(restores.map((e) => [e.org_id, e.metadata.restored]).sort()).toEqual([[A, 5], [B, 1], [D, 1], [G, 1]].sort());
    expect([await certified(BD), await certified(FD)]).toEqual([false, true]);
    expect(restores.filter((e) => e.metadata.certificationRevoked).map((e) => [e.org_id, e.metadata.certificationRevoked])).toEqual([[B, [BD]]]);
    expect(JSON.stringify(restores)).not.toMatch(/SELECT|secret:/);
    // The list emptied in the same transaction, the rest of the row kept.
    expect(await steps()).toEqual([{
      name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
      result: { orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [], revisitedOrgs: 1, revisitedWidgets: 1 },
    }]);

    // Again: nothing left to restore, and the step stays done, so a start doesn't unbind them again.
    const again = await mod.restoreUnboundWidgetConnections();
    expect(again).toEqual({ status: 'restored', orgs: expect.arrayContaining([{ orgId: C, restored: 0, left: 1 }, { orgId: E, restored: 0, left: 1 }]), widgets: 0 });
    expect(again.orgs).toHaveLength(2);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    // K fixes its config: dropped from the list, it isn't revisited.
    await saveYaml(K, `${HEAD}${SNOWFLAKE('k_main', '    default: true\n')}`);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    expect(connections(await stored())).toEqual(restoredNow);

    // K listed, as a restore by an older build leaves the row this build wrote: the restored records show it, so K isn't revisited.
    await q(`UPDATE app.data_steps SET result = $1`, [JSON.stringify({ orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [K] })]);
    expect(await mod.unbindForeignWidgetConnections({ dryRun: true })).toEqual({ status: 'dry-run', orgs: [], widgets: 0, skippedOrgs: [], revisitedOrgs: [] });
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${K}: skipped by the unbind, would no longer be revisited: an older build restored the step`);
    expect((await steps())[0].result).toMatchObject({ skippedOrgIds: [K] });
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'unbound', orgs: [], widgets: 0, skippedOrgs: [], revisitedOrgs: [] });
    expect(log).toHaveBeenCalledWith(`[dashboards] Org ${K}: skipped by the unbind, no longer revisited: an older build restored the step`);
    expect(await steps()).toEqual([{
      name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
      result: { orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [], revisitedOrgs: 0, revisitedWidgets: 0 },
    }]);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    expect(connections(await stored())).toEqual(restoredNow);

    // A row written before skipped ids were recorded (a count, no ids) whose step an older build restored: the records show it, so K isn't looked for.
    await q(`UPDATE app.data_steps SET result = '{"orgs": 4, "widgets": 8, "skippedOrgs": 2}'`);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'unbound', orgs: [], widgets: 0, skippedOrgs: [], revisitedOrgs: [] });
    expect(log).toHaveBeenCalledWith('[dashboards] The one-time unbind recorded 2 skipped org(s) but not which, and was restored since: none looked for');
    expect(await steps()).toEqual([{
      name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
      result: { orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [], revisitedOrgs: 0, revisitedWidgets: 0 },
    }]);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    expect(connections(await stored())).toEqual(restoredNow);

    // The same row, restored by this build: it writes the empty list, so the row itself says no org is left to revisit.
    await q(`UPDATE app.data_steps SET result = '{"orgs": 4, "widgets": 8, "skippedOrgs": 2}'`);
    await mod.restoreUnboundWidgetConnections();
    expect(log).toHaveBeenCalledWith('[dashboards] The 2 org(s) the unbind skipped are no longer looked for again and revisited');
    expect(await steps()).toEqual([{ name: mod.UNBIND_FOREIGN_CONNECTIONS_STEP, result: { orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [] } }]);
    expect(await mod.unbindForeignWidgetConnections()).toEqual({ status: 'already-done' });
    expect(connections(await stored())).toEqual(restoredNow);
    vi.restoreAllMocks();
  });

  it("tells an org's admins the unbind waits on it only while its row lists the org", async () => {
    // The row the earlier cases left, if any: this case also runs alone (-t).
    const ran = (await steps()).find((s) => s.name === mod.UNBIND_FOREIGN_CONNECTIONS_STEP);
    const setResult = (result: unknown) =>
      q('INSERT INTO app.data_steps (name, result) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET result = EXCLUDED.result', [
        mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
        JSON.stringify(result),
      ]);
    try {
      // A row from before skipped ids were recorded: a count, no ids.
      await setResult({ orgs: 4, widgets: 8, skippedOrgs: 1 });
      expect(await mod.unbindAwaitsOrg(C)).toBe(false);
      await setResult({ orgs: 4, widgets: 8, skippedOrgs: 1, skippedOrgIds: [C] });
      expect(await mod.unbindAwaitsOrg(C)).toBe(true);
      expect(await mod.unbindAwaitsOrg(A)).toBe(false);
      // Revisited (or restored): off the list.
      await setResult({ orgs: 4, widgets: 8, skippedOrgs: 1, skippedOrgIds: [], revisitedOrgs: 1 });
      expect(await mod.unbindAwaitsOrg(C)).toBe(false);
      // Not run yet.
      await q('DELETE FROM app.data_steps WHERE name = $1', [mod.UNBIND_FOREIGN_CONNECTIONS_STEP]);
      expect(await mod.unbindAwaitsOrg(C)).toBe(false);
    } finally {
      await q('DELETE FROM app.data_steps WHERE name = $1', [mod.UNBIND_FOREIGN_CONNECTIONS_STEP]);
      if (ran) await q('INSERT INTO app.data_steps (name, result) VALUES ($1, $2)', [ran.name, JSON.stringify(ran.result)]);
    }
  });

  it("revisits a listed org when a save makes its connections read, in the save's transaction, once", async () => {
    const { getLatestOrgConfigVersion, saveOrgConfigIfLatest } = await import('@/lib/org-config/store');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // The row and the restore marks the earlier cases left, if any: this case also runs alone (-t).
    const ran = (await steps()).find((s) => s.name === mod.UNBIND_FOREIGN_CONNECTIONS_STEP);
    const marks = await q<{ org_id: string; widget_id: string; restored_at: Date }>(
      'SELECT org_id, widget_id, restored_at FROM app.widget_connection_unbinds WHERE step = $1 AND restored_at IS NOT NULL',
      [mod.UNBIND_FOREIGN_CONNECTIONS_STEP],
    );
    await q('UPDATE app.widget_connection_unbinds SET restored_at = NULL WHERE step = $1', [mod.UNBIND_FOREIGN_CONNECTIONS_STEP]);
    const m = await org('m', `${HEAD}  m_main:\n    type: snowflake\n`);
    const M = m.orgId;
    const other = crypto.randomUUID();
    await widgets(m.dashboardId, [
      { title: 'M foreign', query: 'SELECT 25', connection_id: 'b_only' },
      { title: 'M own', query: 'SELECT 26', connection_id: 'm_main' },
    ]);
    await certify(M, m.dashboardId);
    const listed = { orgs: 4, widgets: 8, skippedOrgs: 2, skippedOrgIds: [other, M] };
    await q('INSERT INTO app.data_steps (name, result) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET result = EXCLUDED.result', [
      mod.UNBIND_FOREIGN_CONNECTIONS_STEP,
      JSON.stringify(listed),
    ]);
    const fixed = `${HEAD}${SNOWFLAKE('m_main', '    default: true\n')}`;
    const save = async () => saveOrgConfigIfLatest(M, { orgYaml: fixed, actor: 'admin@example.test' }, (await getLatestOrgConfigVersion(M))!.version);
    const mWidgets = async () => Object.fromEntries(Object.entries(await stored()).filter(([title]) => title.startsWith('M ')).map(([t, [c]]) => [t, c]));
    try {
      expect(await mod.unbindAwaitsOrg(M)).toBe(true);

      // A restored record beside the list: an older build rolled the step back. The save leaves the org for the next start to drop.
      await q(
        `INSERT INTO app.widget_connection_unbinds (step, org_id, widget_id, dashboard_id, refused_connection_id, stored_in, restored_at)
         SELECT $1, $2, w.id, w.dashboard_id, 'x', '{connection_id}', now() FROM app.dashboard_widgets w WHERE w.title = 'M own'`,
        [mod.UNBIND_FOREIGN_CONNECTIONS_STEP, M],
      );
      expect(await save()).not.toBeNull();
      expect(await mod.unbindAwaitsOrg(M)).toBe(true);
      expect(await mWidgets()).toEqual({ 'M foreign': 'b_only', 'M own': 'm_main' });
      expect(await certified(m.dashboardId)).toBe(true);
      await q('DELETE FROM app.widget_connection_unbinds WHERE org_id = $1', [M]);

      // The save that makes them read: M off the list, its foreign widget unbound, the other org still listed.
      expect(await save()).not.toBeNull();
      expect(await mod.unbindAwaitsOrg(M)).toBe(false);
      expect(await mod.unbindAwaitsOrg(other)).toBe(true);
      expect(await mWidgets()).toEqual({ 'M foreign': 'unbound:b_only', 'M own': 'm_main' });
      expect((await steps()).find((s) => s.name === mod.UNBIND_FOREIGN_CONNECTIONS_STEP)?.result).toEqual({
        ...listed,
        skippedOrgIds: [other],
        revisitedOrgs: 1,
        revisitedWidgets: 1,
      });
      expect((await records()).filter((r) => r.org_id === M)).toMatchObject([{ title: 'M foreign', refused_connection_id: 'b_only', previous_connection_id: 'b_only', restored: false }]);
      expect((await audits()).filter((e) => e.org_id === M)).toMatchObject([
        { actor_email: mod.UNBIND_FOREIGN_CONNECTIONS_ACTOR, metadata: { step: mod.UNBIND_FOREIGN_CONNECTIONS_STEP, foreign: 1, revisit: true, certificationRevoked: [m.dashboardId] } },
      ]);
      // In the save's transaction.
      expect(await certified(m.dashboardId)).toBe(false);
      expect(log).toHaveBeenCalledWith(`[dashboards] Org ${M}: revisited by the unbind on saving its config, unbound 1 widget(s) on an id it has no connection for`);

      // Once: a later save leaves a widget put back on b_only since.
      await q(`UPDATE app.dashboard_widgets SET connection_id = 'b_only' WHERE title = 'M foreign'`);
      expect(await save()).not.toBeNull();
      expect(await mWidgets()).toEqual({ 'M foreign': 'b_only', 'M own': 'm_main' });
      expect((await audits()).filter((e) => e.org_id === M)).toHaveLength(1);
    } finally {
      await q('DELETE FROM app.dashboard_widgets w USING app.dashboards d WHERE d.id = w.dashboard_id AND d.org_id = $1', [M]);
      await q('DELETE FROM app.widget_connection_unbinds WHERE org_id = $1', [M]);
      for (const mark of marks) {
        await q('UPDATE app.widget_connection_unbinds SET restored_at = $1 WHERE org_id = $2 AND step = $3 AND widget_id = $4', [mark.restored_at, mark.org_id, mod.UNBIND_FOREIGN_CONNECTIONS_STEP, mark.widget_id]);
      }
      await q('DELETE FROM app.data_steps WHERE name = $1', [mod.UNBIND_FOREIGN_CONNECTIONS_STEP]);
      if (ran) await q('INSERT INTO app.data_steps (name, result) VALUES ($1, $2)', [ran.name, JSON.stringify(ran.result)]);
      log.mockRestore();
    }
  });
});
