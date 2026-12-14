import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The one-time pin of unset saved SQL in orgs whose default isn't Snowflake
 * against a real, migrated Postgres: which orgs it pins and which it
 * leaves, the counts it records, a failure that pins nothing, two replicas
 * starting at once, and a rerun. On a database of its own, created and migrated
 * here and dropped after: the step spans every org, and the other suites share
 * DATABASE_URL in parallel. Runs only with PIN_OFF_SNOWFLAKE_DEFAULTS_DB_TESTS=1
 * and DATABASE_URL.
 */
describe.runIf(process.env.PIN_OFF_SNOWFLAKE_DEFAULTS_DB_TESTS === '1')('the one-time pin of unset saved SQL off Snowflake defaults, against Postgres', () => {
  const baseUrl = process.env.DATABASE_URL ?? '';
  const dbName = `pin_off_sf_${process.pid}_${Date.now()}`;
  let admin: import('pg').Client;
  let mod: typeof import('./pin-off-snowflake-defaults');
  let lib: typeof import('@/lib/db');
  let SINGLE_ORG_ID: string;
  let SCHEMA_VERSION: number;

  const SNOWFLAKE = (id: string, isDefault: boolean) => `  ${id}:
    type: snowflake
    label: ${id}
    description: The ${id} marts.
    default: ${isDefault}
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
`;
  const POSTGRES = (id: string, isDefault: boolean) => `  ${id}:
    type: postgres
    label: ${id}
    description: The ${id} tables.
    default: ${isDefault}
    host: db.acme.com
    database: app
    user: r
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }
`;
  const LEGACY = `warehouse:
  type: snowflake
  account: acme-xy12345
  username: SVC
  warehouse: WH
  database: D
  schema: S
  auth: { mode: pat, secretRef: secret:SF_TOKEN }
`;
  const HEAD = 'org:\n  allowedEmailDomains: [example.test]\n';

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
    mod = await import('./pin-off-snowflake-defaults');
    SINGLE_ORG_ID = (await import('@/lib/db/schema')).SINGLE_ORG_ID;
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
  let version = 0;
  const saveYaml = async (orgId: string, orgYaml: string) =>
    q('INSERT INTO app.org_config_versions (org_id, version, org_yaml, schema_version, created_by) VALUES ($1, $2, $3, $4, $5)', [orgId, ++version, orgYaml, SCHEMA_VERSION, 'older-build@example.test']);

  /** An org with saved SQL: one unset row of each kind, one already on "finance", and rows without SQL. */
  async function seed(tag: string, yamls: string[], orgId?: string) {
    const org = orgId ?? (await q<{ id: string }>('INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id', [`pin-off-${tag}-${crypto.randomUUID()}`, tag]))[0].id;
    for (const y of yamls) await saveYaml(org, y);
    const [user] = await q<{ id: string }>('INSERT INTO app.profiles (email) VALUES ($1) RETURNING id', [`pin-off-${crypto.randomUUID()}@example.test`]);
    const [session] = await q<{ id: string }>('INSERT INTO app.sessions (org_id, user_id) VALUES ($1, $2) RETURNING id', [org, user.id]);
    const artifact = async (query: string | null, connectionId: string | null) =>
      (await q<{ id: string }>("INSERT INTO app.artifacts (session_id, type, data, query, connection_id) VALUES ($1, 'chart', '{}', $2, $3) RETURNING id", [session.id, query, connectionId]))[0].id;
    const artifacts = { unset: await artifact('select 1', null), noSql: await artifact(null, null), finance: await artifact('select 1', 'finance') };
    const [dashboard] = await q<{ id: string }>("INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'pin') RETURNING id", [org, user.id, session.id]);
    const widget = async (query: string | null, config: object) =>
      (await q<{ id: string }>(`INSERT INTO app.dashboard_widgets (dashboard_id, type, config, position, query) VALUES ($1, 'chart', $2::jsonb, '{"x":0,"y":0,"w":6,"h":4}', $3) RETURNING id`, [dashboard.id, JSON.stringify(config), query]))[0].id;
    const widgets = { unset: await widget('select 1', { type: 'bar' }), inline: await widget(null, { type: 'bar', data: [{ x: 1 }] }) };
    const [sq] = await q<{ id: string }>(
      `INSERT INTO app.scheduled_queries (org_id, user_id, name, sql_query, cron_expression, schedule_label, threshold_metric, threshold_operator, threshold_value)
       VALUES ($1, $2, 'pin', 'select 1', '0 9 * * *', 'Daily', 'row_count', 'gt', 0) RETURNING id`,
      [org, user.id],
    );
    const [run] = await q<{ id: string }>("INSERT INTO app.scheduled_query_runs (scheduled_query_id, status) VALUES ($1, 'completed') RETURNING id", [sq.id]);
    const appQueries = { unset: { sql: 'SELECT 1' }, finance: { sql: 'SELECT 2', connectionId: 'finance' } };
    const [workflow] = await q<{ id: string }>("INSERT INTO app.workflows (org_id, user_id, name, system_prompt, app_queries) VALUES ($1, $2, 'pin', 'p', $3::jsonb) RETURNING id", [org, user.id, JSON.stringify(appQueries)]);
    return { org, session: session.id, artifacts, widgets, sq: sq.id, run: run.id, workflow: workflow.id };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function state(s: Seeded) {
    const conn = async (table: string, id: string) => (await q<{ connection_id: string | null }>(`SELECT connection_id FROM app.${table} WHERE id = $1`, [id]))[0].connection_id;
    return {
      artifacts: { unset: await conn('artifacts', s.artifacts.unset), noSql: await conn('artifacts', s.artifacts.noSql), finance: await conn('artifacts', s.artifacts.finance) },
      widgets: { unset: await conn('dashboard_widgets', s.widgets.unset), inline: await conn('dashboard_widgets', s.widgets.inline) },
      scheduledQuery: await conn('scheduled_queries', s.sq),
      run: await conn('scheduled_query_runs', s.run),
      appQueries: (await q<{ app_queries: Record<string, { connectionId?: string }> }>('SELECT app_queries FROM app.workflows WHERE id = $1', [s.workflow]))[0].app_queries,
    };
  }
  const UNSET = {
    artifacts: { unset: null, noSql: null, finance: 'finance' },
    widgets: { unset: null, inline: null },
    scheduledQuery: null,
    run: null,
    appQueries: { unset: { sql: 'SELECT 1' }, finance: { sql: 'SELECT 2', connectionId: 'finance' } },
  };
  /** Every unset row with SQL pinned to `id`. */
  const pinnedTo = (id: string) => ({
    artifacts: { unset: id, noSql: null, finance: 'finance' },
    widgets: { unset: id, inline: null },
    scheduledQuery: id,
    run: id,
    appQueries: { unset: { sql: 'SELECT 1', connectionId: id }, finance: { sql: 'SELECT 2', connectionId: 'finance' } },
  });

  let orgs: Record<
    | 'postgresDefault'
    | 'movedOffSnowflake'
    | 'noVersion'
    | 'noConnection'
    | 'warehouseOtherEngine'
    | 'twoSnowflake'
    | 'warehouseLastSnowflake'
    | 'snowflakeDefault'
    | 'legacySection'
    | 'deploymentEnv',
    Seeded
  >;
  const allStates = async () => Object.fromEntries(await Promise.all(Object.entries(orgs).map(async ([k, s]) => [k, await state(s)])));
  // Where it came from, the newest Snowflake default, only while that id is a Snowflake connection;
  // otherwise an id that never resolves (unbound:snowflake:<that id>, or `warehouse` with none known).
  const expected = {
    postgresDefault: pinnedTo('unbound:snowflake:warehouse'),
    movedOffSnowflake: pinnedTo('unbound:snowflake:finance'),
    noVersion: pinnedTo('unbound:snowflake:warehouse'),
    noConnection: pinnedTo('unbound:snowflake:warehouse'),
    warehouseOtherEngine: pinnedTo('unbound:snowflake:warehouse'),
    twoSnowflake: pinnedTo('finance'),
    warehouseLastSnowflake: pinnedTo('warehouse'),
    snowflakeDefault: UNSET,
    legacySection: UNSET,
    deploymentEnv: UNSET,
  };
  const marker = async () => q<{ name: string; result: unknown }>('SELECT name, result FROM app.data_steps');

  it('pins nothing and records nothing when it fails, and the gate stays shut', async () => {
    orgs = {
      postgresDefault: await seed('pg', [`${HEAD}connections:\n${POSTGRES('app_db', true)}${SNOWFLAKE('finance', false)}`]),
      // An older build's import moved it: the default it had doesn't count, the current one does.
      movedOffSnowflake: await seed('moved', [`${HEAD}connections:\n${SNOWFLAKE('finance', true)}`, `${HEAD}connections:\n${POSTGRES('app_db', true)}`]),
      noVersion: await seed('none', []),
      noConnection: await seed('empty', [`${HEAD}connections:\n${SNOWFLAKE('warehouse', true)}`, HEAD]),
      // Main's file editor retyped it: its guard counted only SQL naming `warehouse`.
      warehouseOtherEngine: await seed('wh-pg', [`${HEAD}connections:\n${SNOWFLAKE('warehouse', true)}`, `${HEAD}connections:\n${POSTGRES('warehouse', true)}`]),
      // A live Snowflake `warehouse` it never ran on: it ran on finance.
      twoSnowflake: await seed('two-sf', [
        `${HEAD}connections:\n${SNOWFLAKE('finance', true)}${SNOWFLAKE('warehouse', false)}`,
        `${HEAD}connections:\n${POSTGRES('app_db', true)}${SNOWFLAKE('finance', false)}${SNOWFLAKE('warehouse', false)}`,
      ]),
      warehouseLastSnowflake: await seed('wh-last', [
        `${HEAD}connections:\n${SNOWFLAKE('finance', true)}${SNOWFLAKE('warehouse', false)}`,
        `${HEAD}connections:\n${SNOWFLAKE('finance', false)}${SNOWFLAKE('warehouse', true)}`,
        `${HEAD}connections:\n${POSTGRES('app_db', true)}${SNOWFLAKE('finance', false)}${SNOWFLAKE('warehouse', false)}`,
      ]),
      snowflakeDefault: await seed('sf', [`${HEAD}connections:\n${POSTGRES('app_db', true)}`, `${HEAD}connections:\n${SNOWFLAKE('finance', true)}${POSTGRES('app_db', false)}`]),
      legacySection: await seed('legacy', [`${HEAD}${LEGACY}`]),
      // The deployment's own org with nothing stored: the SNOWFLAKE_* env fallback.
      deploymentEnv: await seed('deployment', [], SINGLE_ORG_ID),
    };
    // Fails at the very end, after every pin.
    await q('ALTER TABLE app.data_steps ADD CONSTRAINT pin_off_test_fail CHECK (false) NOT VALID');
    const logged = vi.spyOn(console, 'log');
    try {
      const failed = await mod.pinUnsetSavedSqlOffSnowflakeDefaults().then(() => null, (err: Error & { cause?: unknown }) => `${err.message} ${String(err.cause)}`);
      expect(failed).toMatch(/pin_off_test_fail/);
      // It pinned nothing, so it says nothing was.
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
      await q('ALTER TABLE app.data_steps DROP CONSTRAINT pin_off_test_fail');
    }
    expect(await allStates()).toEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, UNSET])));
    expect(await marker()).toEqual([]);
    mod.resetPinOffSnowflakeDefaultsForTests();
    expect(await mod.unsetSavedSqlFollowsDefault()).toBe(false);
    // A save reads it in its own transaction, and a failed read there throws instead of reading false.
    expect(await lib.db.transaction((tx) => mod.unsetSavedSqlFollowsDefault(tx))).toBe(false);
    const broken = {
      select: () => {
        throw new Error('canceling statement due to lock timeout');
      },
    };
    await expect(mod.unsetSavedSqlFollowsDefault(broken as never)).rejects.toThrow('lock timeout');
  });

  // Saved before the step: the org then has a Snowflake default, which the step skips.
  let savedBefore: Seeded;
  it('pins as it would in a save made before it has run, not to the outgoing default of another engine', async () => {
    const { saveOrgConfigIfLatest } = await import('@/lib/org-config/store');
    savedBefore = await seed('saved-before', [
      `${HEAD}connections:\n${SNOWFLAKE('finance', true)}${POSTGRES('app_db', false)}`,
      `${HEAD}connections:\n${POSTGRES('app_db', true)}${SNOWFLAKE('finance', false)}`,
    ]);
    const saved = await saveOrgConfigIfLatest(savedBefore.org, { orgYaml: `${HEAD}connections:\n${POSTGRES('app_db', false)}${SNOWFLAKE('finance', true)}`, actor: 'a@example.test' }, version);
    expect(saved).not.toBeNull();
    version = saved!.version;
    expect(await state(savedBefore)).toEqual(pinnedTo('finance'));
  });

  it('pins once when two replicas start at once, only in orgs whose default is not Snowflake, and records the counts', async () => {
    const counts = { artifacts: 7, widgets: 7, scheduledQueries: 7, scheduledQueryRuns: 7, workflowApps: 7 };
    const logged = vi.spyOn(console, 'log');
    let lines: unknown[] = [];
    const outcomes = await Promise.all([mod.pinUnsetSavedSqlOffSnowflakeDefaults(), mod.pinUnsetSavedSqlOffSnowflakeDefaults()]).finally(() => {
      lines = logged.mock.calls.map(([line]) => line);
      logged.mockRestore();
    });
    // The operator hears where each org's SQL went, and which now never resolves, and why.
    expect(lines).toEqual(
      expect.arrayContaining([
        `[saved-sql] Org ${orgs.warehouseOtherEngine.org}, default "warehouse" (postgres): pinned unset saved SQL to "unbound:snowflake:warehouse" (its last Snowflake default "warehouse" is not a Snowflake connection now, so it never resolves):`,
        `[saved-sql] Org ${orgs.postgresDefault.org}, default "app_db" (postgres): pinned unset saved SQL to "unbound:snowflake:warehouse" (no Snowflake default it ran on is known, so it never resolves):`,
        `[saved-sql] Org ${orgs.twoSnowflake.org}, default "app_db" (postgres): pinned unset saved SQL to "finance" (its last Snowflake default):`,
      ]),
    );
    expect(outcomes.map((o) => o.status).sort()).toEqual(['already-done', 'pinned']);
    expect(outcomes.find((o) => o.status === 'pinned')).toEqual({ status: 'pinned', orgs: 7, pinned: counts });
    expect(await allStates()).toEqual(expected);
    expect(await state(savedBefore)).toEqual(pinnedTo('finance'));
    expect(await marker()).toEqual([{ name: mod.PIN_OFF_SNOWFLAKE_DEFAULTS_STEP, result: { orgs: 7, pinned: counts } }]);
  });

  it('is a no-op once it has run, so SQL saved unset on a default that is not Snowflake later is left as it is', async () => {
    const [{ id: later }] = await q<{ id: string }>("INSERT INTO app.artifacts (session_id, type, data, query) VALUES ($1, 'chart', '{}', 'select 9') RETURNING id", [orgs.postgresDefault.session]);
    expect(await mod.pinUnsetSavedSqlOffSnowflakeDefaults()).toEqual({ status: 'already-done' });
    expect((await q('SELECT connection_id FROM app.artifacts WHERE id = $1', [later]))[0]).toEqual({ connection_id: null });
    expect(await allStates()).toEqual(expected);
    expect(await marker()).toHaveLength(1);
    // Another process sees it in the database.
    mod.resetPinOffSnowflakeDefaultsForTests();
    expect(await mod.unsetSavedSqlFollowsDefault()).toBe(true);
    mod.resetPinOffSnowflakeDefaultsForTests();
    expect(await lib.db.transaction((tx) => mod.unsetSavedSqlFollowsDefault(tx))).toBe(true);
  });
});
