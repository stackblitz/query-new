import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppQueries } from '@/lib/workflow-app/types';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', deploymentOrgs: new Set<string>() }));
const ACTOR = 'saved-sql-guard-db-test@example.test';
vi.mock('@/lib/auth/require-admin', () => ({ requireAdmin: async () => ({ orgId: scope.orgId, email: 'saved-sql-guard-db-test@example.test' }) }));
// The saving admin owns every test org: an org's first version sets who may sign in, which only an owner may (signInOwnerRefusal).
vi.mock('@/lib/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin')>()),
  getOrgAccess: async (email: string) => (email === 'saved-sql-guard-db-test@example.test' ? { role: 'owner', disabled: false, profileId: 'saved-sql-guard-owner' } : null),
}));
// Only the deployment's own org falls back to the SNOWFLAKE_* env; a test org stands in for it without touching the real one.
vi.mock('@/lib/orgs/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orgs/platform')>();
  return { ...actual, usesDeploymentSettings: (orgId: string) => scope.deploymentOrgs.has(orgId) || actual.usesDeploymentSettings(orgId) };
});

/**
 * A save of org.yaml that drops a connection saved SQL still runs on is
 * refused, naming how much names it, against a real, migrated
 * Postgres through the real routes and store: the org.yaml import, a version
 * restore and a Config files save, for an org on the SNOWFLAKE_* env fallback
 * (saved SQL on "warehouse") and for a deleted or renamed connection. Only the
 * saving org's rows count. Everything runs in orgs of their own. Runs only
 * with SAVED_SQL_CONNECTIONS_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.SAVED_SQL_CONNECTIONS_DB_TESTS === '1')('saves that drop a connection saved SQL runs on, against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { eq, inArray, sql } = await import('drizzle-orm');
  const schema = await import('@/lib/db/schema');
  const { artifacts, auditEvents, dashboardWidgets, dashboards, orgConfigVersions, organizations, profiles, scheduledQueries, sessions, workflows } = schema;
  const { OrgConfigError } = await import('./loader');
  const { getLatestOrgConfigVersion, seedOrgConfigIfEmpty, saveOrgConfigIfLatest } = await import('./store');
  const { orgConfigFileIssues, saveOrgConfigFile } = await import('./save-file');
  const { PUT: importConfig } = await import('@/app/api/admin/org-config/route');
  const { DELETE: deleteDatabase, PATCH: patchDatabase } = await import('@/app/api/admin/databases/[id]/route');
  const { POST: addDatabase } = await import('@/app/api/admin/databases/route');
  const { POST: restoreVersion } = await import('@/app/api/admin/org-config/versions/[version]/restore/route');

  const created = { orgs: [] as string[], users: [] as string[] };
  let userId: string;

  const SETTINGS = `    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: ANALYTICS
    schema: MARTS
    auth: { mode: pat, secretRef: secret:SAVED_SQL_GUARD_PAT }
`;
  /** org.yaml with Snowflake connections `ids` (the first the default), or none. */
  function orgYaml(...ids: string[]): string {
    const head = 'org:\n  allowedEmailDomains: [example.test]\n';
    if (ids.length === 0) return head;
    return `${head}connections:\n${ids.map((id, i) => `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} marts.\n    default: ${i === 0}\n${SETTINGS}`).join('')}`;
  }

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `saved-sql-guard-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = p.id;
    created.users.push(p.id);
  });

  afterAll(async () => {
    const orgs = created.orgs;
    if (orgs.length) {
      await db.delete(workflows).where(inArray(workflows.orgId, orgs));
      await db.delete(scheduledQueries).where(inArray(scheduledQueries.orgId, orgs));
      await db.delete(dashboards).where(inArray(dashboards.orgId, orgs));
      await db.delete(sessions).where(inArray(sessions.orgId, orgs));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
  });

  /** A tenant org, or with `deployment` one that stands in for the deployment's own (the SNOWFLAKE_* env fallback). */
  async function newOrg(yaml?: string, { deployment = false } = {}): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `saved-sql-guard-${crypto.randomUUID()}`, name: 'Saved SQL guard test org' }).returning({ id: organizations.id });
    created.orgs.push(o.id);
    if (deployment) scope.deploymentOrgs.add(o.id);
    if (yaml !== undefined) await seedOrgConfigIfEmpty(o.id, { orgYaml: yaml, actor: ACTOR });
    return o.id;
  }

  type WidgetSpec = Partial<Pick<typeof dashboardWidgets.$inferInsert, 'type' | 'config' | 'query' | 'dataSource' | 'connectionId'>>;

  /**
   * Saved SQL in `orgId`: artifacts, widgets, scheduled queries and workflow apps on these connection ids (null: the default).
   * A widget is a table on `SELECT 1` on its connection id, or the columns given.
   */
  async function saveSql(orgId: string, on: { artifacts?: (string | null)[]; widgets?: (string | null | WidgetSpec)[]; scheduled?: (string | null)[]; apps?: AppQueries[] }) {
    const [s] = await db.insert(sessions).values({ orgId, userId }).returning({ id: sessions.id });
    for (const connectionId of on.artifacts ?? []) {
      await db.insert(artifacts).values({ sessionId: s.id, type: 'table', data: {} as never, query: 'SELECT 1', connectionId });
    }
    if (on.widgets?.length) {
      const [d] = await db.insert(dashboards).values({ orgId, userId, sessionId: s.id, title: 'Guard' }).returning({ id: dashboards.id });
      for (const w of on.widgets) {
        const spec: WidgetSpec = w === null || typeof w === 'string' ? { connectionId: w } : w;
        await db.insert(dashboardWidgets).values({ dashboardId: d.id, type: 'table', config: {} as never, position: { x: 0, y: 0, w: 6, h: 4 }, query: 'SELECT 1', ...spec });
      }
    }
    const ids: string[] = [];
    for (const connectionId of on.scheduled ?? []) {
      const [q] = await db
        .insert(scheduledQueries)
        .values({ orgId, userId, name: 'Guard', sqlQuery: 'SELECT 1', cronExpression: '0 9 * * *', scheduleLabel: 'Daily', thresholdMetric: 'row_count', thresholdOperator: 'gt', thresholdValue: '0', connectionId })
        .returning({ id: scheduledQueries.id });
      ids.push(q.id);
    }
    for (const appQueries of on.apps ?? []) await db.insert(workflows).values({ orgId, userId, name: 'app', systemPrompt: 'p', appQueries });
    return { scheduledQueryIds: ids };
  }

  /**
   * Stores a version as no save through the store can now: an evals.yaml case on a connection its
   * org.yaml lacks, as a pack sync (which only warns) or an older build stored it. Returns its version.
   */
  async function storeUnchecked(orgId: string, files: { orgYaml: string; evalsYaml: string }): Promise<number> {
    const [{ next }] = (await db.execute<{ next: number }>(sql`SELECT COALESCE(MAX(version), 0) + 1 AS next FROM app.org_config_versions`)).rows;
    const { ORG_CONFIG_SCHEMA_VERSION } = await import('./schema');
    await db.insert(orgConfigVersions).values({ orgId, version: next, ...files, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdBy: ACTOR });
    return next;
  }

  /**
   * The org.yaml import. Its org.yaml lists no sign-in method, and outside NODE_ENV=development none is offered,
   * so it confirms the lockout, as the restores below do: that check isn't what this tests.
   */
  async function putImport(orgId: string, yaml: string) {
    scope.orgId = orgId;
    const res = await importConfig(
      new Request('http://localhost/api/admin/org-config', { method: 'PUT', body: JSON.stringify({ orgYaml: yaml, allowSelfLockout: true }) }),
    );
    return { status: res.status, body: (await res.json()) as { error?: string; issues?: { path: string; message: string }[] } };
  }

  const latestVersion = async (orgId: string) => (await getLatestOrgConfigVersion(orgId))?.version ?? null;

  const LEGACY_NOTE = ' (SQL saved on the SNOWFLAKE_* environment, or on the warehouse section, names it so)';
  const refusal = (id: string, list: string, note = '') =>
    `Saved SQL runs on connection "${id}"${note}, which this org.yaml no longer has: ${list}. Keep a connection with the id "${id}" (connections.${id}), or delete what uses it first.`;

  it('refuses an import that gives an env-fallback org connections without "warehouse", counting only its own saved SQL', async () => {
    const orgId = await newOrg(orgYaml(), { deployment: true });
    await saveSql(orgId, {
      artifacts: ['warehouse', 'warehouse', null],
      widgets: ['warehouse', null],
      scheduled: ['warehouse'],
      apps: [{ a: { sql: 'SELECT 1', connectionId: 'warehouse' }, b: { sql: 'SELECT 2', connectionId: 'warehouse' } }, { c: { sql: 'SELECT 3' } }],
    });
    // Another org's saved SQL on "warehouse" doesn't count.
    await saveSql(await newOrg(undefined, { deployment: true }), { artifacts: ['warehouse'], widgets: ['warehouse'], scheduled: ['warehouse'], apps: [{ a: { sql: 'SELECT 1', connectionId: 'warehouse' } }] });
    const before = await latestVersion(orgId);

    const refused = await putImport(orgId, orgYaml('finance'));
    expect(refused.status).toBe(400);
    // The SQL with no connection counts too: the save moves the default, so it pins that SQL to "warehouse" first.
    expect(refused.body.issues).toEqual([
      expect.objectContaining({ path: 'connections', message: refusal('warehouse', '3 chat artifacts, 2 dashboard widgets, 1 scheduled query and 2 workflow apps', LEGACY_NOTE) }),
    ]);
    expect(await latestVersion(orgId)).toBe(before);

    // Keeping the id for the connection that replaces the env fallback saves.
    expect((await putImport(orgId, orgYaml('warehouse', 'finance'))).status).toBe(200);
    expect(await latestVersion(orgId)).not.toBe(before);
  });

  it("refuses an org's first version that leaves out the env fallback's saved SQL", async () => {
    const orgId = await newOrg(undefined, { deployment: true });
    await saveSql(orgId, { scheduled: ['warehouse', 'warehouse'] });
    const err = await seedOrgConfigIfEmpty(orgId, { orgYaml: orgYaml('finance'), actor: ACTOR }).catch((e) => e);
    expect(err).toBeInstanceOf(OrgConfigError);
    expect((err as InstanceType<typeof OrgConfigError>).issues).toEqual([expect.objectContaining({ message: refusal('warehouse', '2 scheduled queries', LEGACY_NOTE) })]);
    expect((await putImport(orgId, orgYaml('finance'))).status).toBe(400);
    expect(await latestVersion(orgId)).toBeNull();
  });

  it('refuses restoring a version without the connection saved SQL runs on', async () => {
    const orgId = await newOrg(orgYaml('finance'));
    const v1 = (await latestVersion(orgId))!;
    const v2 = (await saveOrgConfigIfLatest(orgId, { orgYaml: orgYaml('finance', 'warehouse'), actor: ACTOR }, v1))!.version;
    await saveSql(orgId, { widgets: ['warehouse', 'warehouse', 'finance'] });

    scope.orgId = orgId;
    const res = await restoreVersion(
      new Request(`http://localhost/api/admin/org-config/versions/${v1}/restore`, { method: 'POST', body: JSON.stringify({ expectedVersion: v2, allowSelfLockout: true }) }),
      { params: Promise.resolve({ version: String(v1) }) },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { issues: { message: string }[] }).issues).toEqual([expect.objectContaining({ message: refusal('warehouse', '2 dashboard widgets', LEGACY_NOTE) })]);
    expect(await latestVersion(orgId)).toBe(v2);
  });

  it('refuses dropping the default that saved SQL with no connection runs on, which the save would pin to it', async () => {
    const orgId = await newOrg(orgYaml('finance', 'app_db'));
    await saveSql(orgId, { artifacts: [null] });
    const v1 = (await latestVersion(orgId))!;
    const [s] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, orgId));
    const unset = async () => db.select({ connectionId: artifacts.connectionId }).from(artifacts).where(eq(artifacts.sessionId, s.id));

    // The editor's live check counts what the save would pin, and pins nothing itself.
    expect(await orgConfigFileIssues(orgId, 'org.yaml', orgYaml('app_db'))).toEqual({
      version: v1,
      issues: [expect.objectContaining({ path: 'connections', message: refusal('finance', '1 chat artifact') })],
    });
    expect(await unset()).toEqual([{ connectionId: null }]);

    const dropped = await putImport(orgId, orgYaml('app_db'));
    expect(dropped.status).toBe(400);
    expect(dropped.body.issues).toEqual([expect.objectContaining({ message: refusal('finance', '1 chat artifact') })]);
    expect(await latestVersion(orgId)).toBe(v1);
    // Refused whole: the pin rolled back with it.
    expect(await unset()).toEqual([{ connectionId: null }]);
  });

  it("doesn't lock saved SQL with no connection when the live check's edit keeps the outgoing default", async () => {
    const orgId = await newOrg(orgYaml('finance', 'app_db', 'old'));
    await saveSql(orgId, { artifacts: [null], scheduled: ['old'] });
    const v1 = (await latestVersion(orgId))!;
    const [s] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, orgId));

    // Another request holds the unset artifact's row (a refresh saving it, say). The edit moves the
    // default to app_db and drops "old", but keeps "finance", so pinning can't change the counts.
    const result = await db.transaction(async (tx) => {
      await tx.select({ id: artifacts.id }).from(artifacts).where(eq(artifacts.sessionId, s.id)).for('update');
      return Promise.race([
        orgConfigFileIssues(orgId, 'org.yaml', orgYaml('app_db', 'finance')),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 3000)),
      ]);
    });
    expect(result).toEqual({ version: v1, issues: [expect.objectContaining({ path: 'connections', message: refusal('old', '1 scheduled query') })] });
  });

  it('refuses dropping a connection an eval case runs its reference SQL on, naming the case, and saves once it runs elsewhere', async () => {
    const orgId = await newOrg(orgYaml('warehouse', 'app'));
    const evals = (on: string) =>
      `cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats", connection: ${on} }\n`;
    const v1 = (await saveOrgConfigIfLatest(orgId, { orgYaml: orgYaml('warehouse', 'app'), evalsYaml: evals('app'), actor: ACTOR }, (await latestVersion(orgId))!))!.version;
    const message = '1 eval case in evals.yaml ("seats") runs its reference SQL on connection "app", which this org.yaml no longer has. Keep a connection with the id "app" (connections.app), or change its connection in evals.yaml first.';

    expect(await orgConfigFileIssues(orgId, 'org.yaml', orgYaml('warehouse'))).toEqual({ version: v1, issues: [expect.objectContaining({ path: 'connections', message })] });
    expect(await saveOrgConfigFile(orgId, { file: 'org.yaml', content: orgYaml('warehouse'), expectedVersion: v1, actor: ACTOR })).toEqual({
      kind: 'invalid',
      issues: [expect.objectContaining({ path: 'connections', message })],
    });
    expect(await latestVersion(orgId)).toBe(v1);

    expect((await saveOrgConfigFile(orgId, { file: 'evals.yaml', content: evals('warehouse'), expectedVersion: v1, actor: ACTOR })).kind).toBe('saved');
    const v2 = (await latestVersion(orgId))!;
    expect((await saveOrgConfigFile(orgId, { file: 'org.yaml', content: orgYaml('warehouse'), expectedVersion: v2, actor: ACTOR })).kind).toBe('saved');
  });

  it('refuses an import or a restore of an evals.yaml case on a connection org.yaml lacks or has disabled, naming both', async () => {
    const orgId = await newOrg(orgYaml('warehouse'));
    const v1 = (await latestVersion(orgId))!;
    const evals = (on: string) =>
      `cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats", connection: ${on} }\n`;
    const withDisabledApp = orgYaml('warehouse', 'app').replace('  app:\n    type: snowflake\n', '  app:\n    type: snowflake\n    enabled: false\n');
    const issue = (message: string) => ({ file: 'evals.yaml', path: 'cases[0].expect.kpis[0].connection', line: 6, message });
    const unknown = issue('Case "seats" runs its reference SQL on connection "crm", which org.yaml doesn\'t have. Name one it has ("warehouse", "app"), or add "crm" in Settings → Databases first.');
    const disabled = issue('Case "seats" runs its reference SQL on connection "app", which is disabled in org.yaml. Enable it in Settings → Databases first, or name another connection.');

    scope.orgId = orgId;
    const put = async (body: object) => {
      const res = await importConfig(new Request('http://localhost/api/admin/org-config', { method: 'PUT', body: JSON.stringify({ ...body, allowSelfLockout: true }) }));
      return { status: res.status, body: await res.json() };
    };
    expect(await put({ orgYaml: withDisabledApp, evalsYaml: evals('crm') })).toEqual({ status: 400, body: { error: 'Invalid org config', issues: [unknown] } });
    expect(await put({ orgYaml: withDisabledApp, evalsYaml: evals('app') })).toEqual({ status: 400, body: { error: 'Invalid org config', issues: [disabled] } });
    expect(await latestVersion(orgId)).toBe(v1);

    // A version an older build saved that way (the import once didn't check, and previews share the database).
    const [{ next }] = (await db.execute<{ next: number }>(sql`SELECT COALESCE(MAX(version), 0) + 1 AS next FROM app.org_config_versions`)).rows;
    const { ORG_CONFIG_SCHEMA_VERSION } = await import('./schema');
    await db.insert(orgConfigVersions).values({ orgId, version: next, orgYaml: withDisabledApp, evalsYaml: evals('app'), schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdBy: ACTOR });
    const v2 = (await saveOrgConfigIfLatest(orgId, { orgYaml: orgYaml('warehouse'), evalsYaml: '', actor: ACTOR }, next))!.version;
    const restore = await restoreVersion(
      new Request(`http://localhost/api/admin/org-config/versions/${next}/restore`, { method: 'POST', body: JSON.stringify({ expectedVersion: v2, allowSelfLockout: true }) }),
      { params: Promise.resolve({ version: String(next) }) },
    );
    expect(restore.status).toBe(400);
    expect(await restore.json()).toEqual({ error: 'Invalid org config', issues: [disabled] });
    expect(await latestVersion(orgId)).toBe(v2);

    // Once the case runs on a connection org.yaml has enabled, the import saves.
    expect((await put({ orgYaml: withDisabledApp, evalsYaml: evals('warehouse') })).status).toBe(200);
  });

  it("refuses dropping a PostgreSQL connection a case's PostgreSQL-only reference SQL runs on once, naming the case, not over its SQL", async () => {
    const withApp = `${orgYaml('warehouse')}  app:\n    type: postgres\n    label: app\n    description: The app tables.\n    host: db.example.com\n    port: 5432\n    database: app\n    user: reader\n    schemas: [public]\n    ssl: { mode: verify-full }\n    auth: { mode: password, secretRef: secret:SAVED_SQL_GUARD_PG }\n`;
    const orgId = await newOrg(withApp);
    // One SELECT in PostgreSQL's dialect only ($x$ quotes the semicolon): checked as Snowflake SQL once "app" is gone, it would be refused too.
    const evals = 'cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT $x$a;b$x$ AS seats", connection: app }\n';
    const v1 = (await saveOrgConfigIfLatest(orgId, { orgYaml: withApp, evalsYaml: evals, actor: ACTOR }, (await latestVersion(orgId))!))!.version;
    const issue = {
      file: 'org.yaml',
      path: 'connections',
      message: '1 eval case in evals.yaml ("seats") runs its reference SQL on connection "app", which this org.yaml no longer has. Keep a connection with the id "app" (connections.app), or change its connection in evals.yaml first.',
    };

    expect(await orgConfigFileIssues(orgId, 'org.yaml', orgYaml('warehouse'))).toEqual({ version: v1, issues: [expect.objectContaining(issue)] });
    expect(await saveOrgConfigFile(orgId, { file: 'org.yaml', content: orgYaml('warehouse'), expectedVersion: v1, actor: ACTOR })).toEqual({ kind: 'invalid', issues: [expect.objectContaining(issue)] });
    expect(await latestVersion(orgId)).toBe(v1);
  });

  it('refuses adding a connection that makes a stored case fail its reference SQL check, naming the case, and adds it once the case is fixed', async () => {
    const orgId = await newOrg(orgYaml('warehouse'));
    // One SELECT where a backslash escapes a quote (Snowflake); in PostgreSQL the string ends at it, and a DELETE follows.
    // Stored while "app_db" doesn't exist (by a pack sync, or an older build), it is checked in no particular dialect.
    const evals = (sql: string) =>
      `cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: ${JSON.stringify(sql)}, connection: app_db }\n`;
    const v1 = await storeUnchecked(orgId, { orgYaml: orgYaml('warehouse'), evalsYaml: evals("SELECT 'x\\'; DELETE FROM t; --' AS seats") });
    const add = async (expectedVersion: number) => {
      scope.orgId = orgId;
      const values = { host: 'db.example.com', database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password', 'auth.secretRef': 'secret:SAVED_SQL_GUARD_PG' };
      const res = await addDatabase(new Request('http://localhost/api/admin/databases', { method: 'POST', body: JSON.stringify({ expectedVersion, id: 'app_db', type: 'postgres', label: 'App', description: 'App tables.', values }) }));
      return { status: res.status, body: (await res.json()) as { issues?: { path: string; message: string }[] } };
    };

    expect(await add(v1)).toEqual({
      status: 400,
      body: expect.objectContaining({
        issues: [
          {
            path: 'connections.app_db',
            message: 'Case "seats" in evals.yaml runs its reference SQL on connection "app_db", which this org.yaml makes PostgreSQL: it isn\'t a single read-only PostgreSQL query (SELECT or WITH). Rewrite it for PostgreSQL, or change its connection in evals.yaml, first.',
          },
        ],
      }),
    });
    expect(await latestVersion(orgId)).toBe(v1);

    expect((await saveOrgConfigFile(orgId, { file: 'evals.yaml', content: evals('SELECT 1 AS seats'), expectedVersion: v1, actor: ACTOR })).kind).toBe('saved');
    expect((await add((await latestVersion(orgId))!)).status).toBe(201);
    // And Config files saves still go through.
    expect((await saveOrgConfigFile(orgId, { file: 'knowledge.md', content: 'Seats are billed monthly.', expectedVersion: (await latestVersion(orgId))!, actor: ACTOR })).kind).toBe('saved');
  });

  it('reports an import that disables a connection an eval case runs on and adds one that breaks another case together', async () => {
    const orgId = await newOrg(orgYaml('main', 'app'));
    const evals =
      'cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats", connection: app }\n' +
      '  - id: ids\n    question: Ids?\n    expect:\n      kpis:\n        - { name: Ids, column: IDS, referenceSql: ' + JSON.stringify("SELECT 'x\\'; DELETE FROM t; --' AS ids") + ', connection: app_db }\n';
    const v1 = await storeUnchecked(orgId, { orgYaml: orgYaml('main', 'app'), evalsYaml: evals });
    const res = await putImport(orgId, `${withPostgresDefault('app_db', 'main', 'app')}    enabled: false\n`);
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([
      expect.objectContaining({ path: 'connections.app.enabled', message: expect.stringContaining('1 eval case in evals.yaml ("seats")') }),
      expect.objectContaining({ path: 'connections.app_db', message: expect.stringContaining('Case "ids" in evals.yaml') }),
    ]);
    expect(await latestVersion(orgId)).toBe(v1);
  });

  it('refuses deleting or renaming a connection saved SQL runs on, and saves once nothing does', async () => {
    const orgId = await newOrg(orgYaml('warehouse', 'app'));
    const { scheduledQueryIds } = await saveSql(orgId, { scheduled: ['app'], apps: [{ a: { sql: 'SELECT 1', connectionId: 'app' } }] });
    const v1 = (await latestVersion(orgId))!;
    const appRefusal = refusal('app', '1 scheduled query and 1 workflow app');

    // The editor's live check reports it before Save.
    expect(await orgConfigFileIssues(orgId, 'org.yaml', orgYaml('warehouse'))).toEqual({ version: v1, issues: [expect.objectContaining({ path: 'connections', message: appRefusal })] });
    // Delete, on the Config files page: the refusal is the page's 400, not a 500.
    const deleted = await saveOrgConfigFile(orgId, { file: 'org.yaml', content: orgYaml('warehouse'), expectedVersion: v1, actor: ACTOR });
    expect(deleted).toEqual({ kind: 'invalid', issues: [expect.objectContaining({ path: 'connections', message: appRefusal })] });
    // Rename, by import.
    const renamed = await putImport(orgId, orgYaml('warehouse', 'app_db'));
    expect(renamed.status).toBe(400);
    expect(renamed.body.issues).toEqual([expect.objectContaining({ message: appRefusal })]);
    expect(await latestVersion(orgId)).toBe(v1);

    await db.delete(scheduledQueries).where(inArray(scheduledQueries.id, scheduledQueryIds));
    await db.delete(workflows).where(eq(workflows.orgId, orgId));
    expect((await saveOrgConfigFile(orgId, { file: 'org.yaml', content: orgYaml('warehouse'), expectedVersion: v1, actor: ACTOR })).kind).toBe('saved');
  });

  it('refuses moving a connection saved SQL runs on to another engine', async () => {
    const orgId = await newOrg(orgYaml('main', 'reports'));
    await saveSql(orgId, { artifacts: ['reports'] });
    const v1 = await latestVersion(orgId);
    const postgres = orgYaml('main').concat(
      '  reports:\n    type: postgres\n    label: reports\n    description: The reports tables.\n    host: db.example.com\n    port: 5432\n    database: app\n    user: reader\n    schemas: [public]\n    ssl: { mode: verify-full }\n    auth: { mode: password, secretRef: secret:SAVED_SQL_GUARD_PG }\n',
    );
    const res = await putImport(orgId, postgres);
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([
      expect.objectContaining({
        path: 'connections.reports.type',
        message:
          'Saved SQL written for Snowflake runs on connection "reports", which this org.yaml makes PostgreSQL: 1 chat artifact. Keep "reports" a Snowflake connection and add the PostgreSQL database under another id, or delete what uses it first.',
      }),
    ]);
    expect(await latestVersion(orgId)).toBe(v1);
  });

  /** orgYaml(...others) with a PostgreSQL connection `id` added as the default. */
  function withPostgresDefault(id: string, ...others: string[]): string {
    const rest = others.length ? orgYaml(...others).split('connections:\n')[1].replace('default: true', 'default: false') : '';
    const pg = `  ${id}:\n    type: postgres\n    label: ${id}\n    description: The ${id} tables.\n    default: true\n    host: db.example.com\n    port: 5432\n    database: app\n    user: reader\n    schemas: [public]\n    ssl: { mode: verify-full }\n    auth: { mode: password, secretRef: secret:SAVED_SQL_GUARD_PG }\n`;
    return `${orgYaml()}connections:\n${pg}${rest}`;
  }
  const retypedRefusal = (id: string, list: string) =>
    `Saved SQL written for Snowflake runs on connection "${id}", which this org.yaml makes PostgreSQL: ${list}. Keep "${id}" a Snowflake connection and add the PostgreSQL database under another id, or delete what uses it first.`;

  // Same id, another engine: the save pins unset SQL to the default first, so the retype guard counts it.
  it('refuses an import or a Config files save that retypes the default saved SQL with no connection runs on', async () => {
    const orgId = await newOrg(orgYaml('finance', 'app'));
    await saveSql(orgId, { artifacts: [null, 'app'], widgets: [null], scheduled: [null] });
    const v1 = (await latestVersion(orgId))!;
    const retyped = withPostgresDefault('finance', 'app');
    const issue = expect.objectContaining({ path: 'connections.finance.type', message: retypedRefusal('finance', '1 chat artifact, 1 dashboard widget and 1 scheduled query') });

    expect(await orgConfigFileIssues(orgId, 'org.yaml', retyped)).toEqual({ version: v1, issues: [issue] });
    expect(await saveOrgConfigFile(orgId, { file: 'org.yaml', content: retyped, expectedVersion: v1, actor: ACTOR })).toEqual({ kind: 'invalid', issues: [issue] });
    const imported = await putImport(orgId, retyped);
    expect(imported.status).toBe(400);
    expect(imported.body.issues).toEqual([issue]);
    expect(await latestVersion(orgId)).toBe(v1);
    // Refused whole, and the live check pins nothing: the unset SQL is still unset.
    const [s] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, orgId));
    expect((await db.select({ connectionId: artifacts.connectionId }).from(artifacts).where(eq(artifacts.sessionId, s.id))).map((a) => a.connectionId).sort()).toEqual(['app', null]);
    expect(await db.select({ connectionId: scheduledQueries.connectionId }).from(scheduledQueries).where(eq(scheduledQueries.orgId, orgId))).toEqual([{ connectionId: null }]);
    expect(await db.select({ connectionId: dashboardWidgets.connectionId }).from(dashboardWidgets).innerJoin(dashboards, eq(dashboardWidgets.dashboardId, dashboards.id)).where(eq(dashboards.orgId, orgId))).toEqual([{ connectionId: null }]);
  });

  it("refuses the deployment org's first seed that retypes warehouse while unset SQL runs on the env fallback", async () => {
    const orgId = await newOrg(undefined, { deployment: true });
    await saveSql(orgId, { scheduled: [null] });
    const retyped = withPostgresDefault('warehouse');
    const issue = expect.objectContaining({
      path: 'connections.warehouse.type',
      message: retypedRefusal('warehouse', '1 scheduled query').replace('"warehouse", which', `"warehouse"${LEGACY_NOTE}, which`),
    });
    await expect(seedOrgConfigIfEmpty(orgId, { orgYaml: retyped, actor: ACTOR })).rejects.toMatchObject({ issues: [issue] });
    expect(await latestVersion(orgId)).toBeNull();
    expect(await db.select({ connectionId: scheduledQueries.connectionId }).from(scheduledQueries).where(eq(scheduledQueries.orgId, orgId))).toEqual([{ connectionId: null }]);

    const emptyOrg = await newOrg(undefined, { deployment: true });
    expect(await seedOrgConfigIfEmpty(emptyOrg, { orgYaml: retyped, actor: ACTOR })).not.toBeNull();
  });

  it('refuses restoring a version that retypes the default saved SQL with no connection runs on', async () => {
    // Retyping the default saves while no saved SQL is unset: nothing runs on it in the old dialect.
    const orgId = await newOrg(withPostgresDefault('finance', 'app'));
    await saveSql(orgId, { artifacts: ['app'] });
    const v1 = (await latestVersion(orgId))!;
    const v2 = (await saveOrgConfigIfLatest(orgId, { orgYaml: orgYaml('finance', 'app'), actor: ACTOR }, v1))!.version;
    expect(v2).toBeGreaterThan(v1);
    await saveSql(orgId, { widgets: [null, null] });

    scope.orgId = orgId;
    const res = await restoreVersion(
      new Request(`http://localhost/api/admin/org-config/versions/${v1}/restore`, { method: 'POST', body: JSON.stringify({ expectedVersion: v2, allowSelfLockout: true }) }),
      { params: Promise.resolve({ version: String(v1) }) },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { issues: { message: string }[] }).issues).toEqual([
      expect.objectContaining({ path: 'connections.finance.type', message: retypedRefusal('finance', '2 dashboard widgets') }),
    ]);
    expect(await latestVersion(orgId)).toBe(v2);
    // The refusal rolls the pin back with it.
    expect(await db.select({ connectionId: dashboardWidgets.connectionId }).from(dashboardWidgets).innerJoin(dashboards, eq(dashboardWidgets.dashboardId, dashboards.id)).where(eq(dashboards.orgId, orgId))).toEqual([{ connectionId: null }, { connectionId: null }]);
  });

  // The save pins eval KPIs with no connection to the outgoing Snowflake default first, so the retype guard names their cases.
  it('names the eval cases with no connection a retype of the default pins, in the live check as in the save', async () => {
    const orgId = await newOrg(orgYaml('finance', 'app'));
    const evals =
      'cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats" }\n' +
      '  - id: users\n    question: Users?\n    expect:\n      kpis:\n        - { name: Users, column: USERS, referenceSql: "SELECT 1 AS users", connection: app }\n';
    const v1 = (await saveOrgConfigIfLatest(orgId, { orgYaml: orgYaml('finance', 'app'), evalsYaml: evals, actor: ACTOR }, (await latestVersion(orgId))!))!.version;
    const retyped = withPostgresDefault('finance', 'app');
    const issue = expect.objectContaining({
      path: 'connections.finance.type',
      message:
        '1 eval case in evals.yaml ("seats") runs its reference SQL on connection "finance", which this org.yaml makes PostgreSQL: it is written for Snowflake. Keep "finance" a Snowflake connection and add the PostgreSQL database under another id, or change its connection in evals.yaml first.',
    });

    const saved = await saveOrgConfigFile(orgId, { file: 'org.yaml', content: retyped, expectedVersion: v1, actor: ACTOR });
    expect(saved).toEqual({ kind: 'invalid', issues: [issue] });
    expect(await orgConfigFileIssues(orgId, 'org.yaml', retyped)).toEqual({ version: v1, issues: saved.kind === 'invalid' ? saved.issues : [] });
    expect(await latestVersion(orgId)).toBe(v1);
  });

  it('saves a retype of the default when no saved SQL is unset or on it', async () => {
    const orgId = await newOrg(orgYaml('finance', 'app'));
    await saveSql(orgId, { artifacts: ['app'], scheduled: ['app'] });
    const v1 = (await latestVersion(orgId))!;
    expect(await orgConfigFileIssues(orgId, 'org.yaml', withPostgresDefault('finance', 'app'))).toEqual({ version: v1, issues: [] });
    expect((await putImport(orgId, withPostgresDefault('finance', 'app'))).status).toBe(200);
    expect(await latestVersion(orgId)).not.toBe(v1);
  });

  // A tenant never falls back to the SNOWFLAKE_* env (resolveWarehouseSettings): with neither section it has no connection.
  it('refuses a tenant save that drops its legacy warehouse section, which saved SQL runs on', async () => {
    const orgId = await newOrg(`${orgYaml()}warehouse:\n  type: snowflake\n${SETTINGS.replace(/^ {2}/gm, '')}`);
    await saveSql(orgId, { widgets: ['warehouse'] });
    const before = await latestVersion(orgId);
    const res = await putImport(orgId, orgYaml());
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([expect.objectContaining({ path: 'connections', message: refusal('warehouse', '1 dashboard widget', LEGACY_NOTE) })]);
    expect(await latestVersion(orgId)).toBe(before);
  });

  // The delete pins unset SQL to "warehouse" first, so a Postgres "warehouse" can't be added after it and take that SQL.
  it("refuses deleting a tenant's last connection, a Snowflake default named warehouse, that saved SQL with no connection runs on", async () => {
    const orgId = await newOrg(orgYaml('warehouse'));
    await saveSql(orgId, { artifacts: [null] });
    const v1 = (await latestVersion(orgId))!;
    const [s] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, orgId));
    const unset = async () => db.select({ connectionId: artifacts.connectionId }).from(artifacts).where(eq(artifacts.sessionId, s.id));

    // The editor's live check reports it too, and pins nothing itself.
    expect(await orgConfigFileIssues(orgId, 'org.yaml', orgYaml())).toEqual({
      version: v1,
      issues: [expect.objectContaining({ path: 'connections', message: refusal('warehouse', '1 chat artifact', LEGACY_NOTE) })],
    });
    expect(await unset()).toEqual([{ connectionId: null }]);

    scope.orgId = orgId;
    const res = await deleteDatabase(new Request(`http://localhost/api/admin/databases/warehouse?expectedVersion=${v1}`, { method: 'DELETE' }), { params: Promise.resolve({ id: 'warehouse' }) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { issues: { path: string; message: string }[] }).issues).toEqual([
      expect.objectContaining({ path: 'connections', message: refusal('warehouse', '1 chat artifact', LEGACY_NOTE) }),
    ]);
    expect(await latestVersion(orgId)).toBe(v1);
    expect(await unset()).toEqual([{ connectionId: null }]);

    // Re-adding it as Postgres in one save is refused with the same count.
    const retyped = await putImport(orgId, withPostgresDefault('warehouse'));
    expect(retyped.status).toBe(400);
    expect(retyped.body.issues).toEqual([
      expect.objectContaining({ path: 'connections.warehouse.type', message: retypedRefusal('warehouse', '1 chat artifact').replace('"warehouse", which', `"warehouse"${LEGACY_NOTE}, which`) }),
    ]);
    expect(await latestVersion(orgId)).toBe(v1);
    expect(await unset()).toEqual([{ connectionId: null }]);
  });

  // As the one-time pin leaves a tenant with no connection: its unset SQL names "warehouse", which isn't stored.
  it('refuses adding "warehouse" as another engine while saved SQL names it and no connection has that id', async () => {
    for (const before of [undefined, orgYaml(), orgYaml('finance')]) {
      const orgId = await newOrg(before);
      await saveSql(orgId, { artifacts: ['warehouse'], scheduled: ['warehouse'] });
      const v = await latestVersion(orgId);

      const res = await putImport(orgId, withPostgresDefault('warehouse'));
      expect(res.status).toBe(400);
      expect(res.body.issues).toEqual([
        expect.objectContaining({
          path: 'connections.warehouse.type',
          message: retypedRefusal('warehouse', '1 chat artifact and 1 scheduled query').replace('"warehouse", which', `"warehouse"${LEGACY_NOTE}, which`),
        }),
      ]);
      // The editor's live check says the same (it has nothing to check before a first version).
      if (before !== undefined) expect((await orgConfigFileIssues(orgId, 'org.yaml', withPostgresDefault('warehouse')))?.issues).toEqual(res.body.issues);
      expect(await latestVersion(orgId)).toBe(v);

      // Under another id, or "warehouse" as Snowflake, it saves.
      expect((await putImport(orgId, withPostgresDefault('app_db'))).status).toBe(200);
    }
    const orgId = await newOrg();
    await saveSql(orgId, { widgets: ['warehouse'] });
    expect((await putImport(orgId, orgYaml('warehouse'))).status).toBe(200);
  });

  it("doesn't refuse a tenant's first version over saved SQL on \"warehouse\", which never resolved for it", async () => {
    const orgId = await newOrg();
    await saveSql(orgId, { scheduled: ['warehouse'] });
    expect((await putImport(orgId, orgYaml('finance'))).status).toBe(200);
  });

  // A widget's SQL runs on its data_source's connection when a 'sql' source names one, else on connection_id, and only if a refresh runs SQL (widgetHasSql, refresh.ts).
  it('counts the connection a widget refreshes on, from its data_source too, and only widgets that run SQL', async () => {
    const orgId = await newOrg(orgYaml('main', 'app', 'old'));
    const v1 = (await latestVersion(orgId))!;
    const grains = { granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT 1' }] } };
    await saveSql(orgId, {
      widgets: [
        // Stored only in data_source.
        { connectionId: null, query: null, dataSource: { kind: 'sql', connectionId: 'app', query: 'SELECT 1' } },
        // A chart whose grains and aggregate run on its 'sql' source's connection, not the column's.
        { type: 'chart', connectionId: 'old', query: null, dataSource: { kind: 'sql', connectionId: 'app', query: 'SELECT 1' }, config: { ...grains, aggregate: { query: 'SELECT 2' } } as never },
        // Switched to a tool source: keeps connection_id, runs no SQL.
        { connectionId: 'old', dataSource: { kind: 'tool', tool: 'get_cloud_spend', args: {} } },
      ],
    });
    expect((await orgConfigFileIssues(orgId, 'org.yaml', orgYaml('main', 'old')))?.issues).toEqual([
      expect.objectContaining({ path: 'connections', message: refusal('app', '2 dashboard widgets') }),
    ]);
    expect((await saveOrgConfigFile(orgId, { file: 'org.yaml', content: orgYaml('main', 'app'), expectedVersion: v1, actor: ACTOR })).kind).toBe('saved');
  });

  it("counts a tool widget's grain and aggregate queries, which run on its connection_id", async () => {
    const orgId = await newOrg(orgYaml('main', 'old'));
    const tool = { kind: 'tool', tool: 'get_cloud_spend', args: {} } as const;
    await saveSql(orgId, {
      widgets: [
        { type: 'chart', connectionId: 'old', dataSource: tool, config: { granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', query: 'SELECT 1' }] } } as never },
        { type: 'chart', connectionId: 'old', dataSource: tool, config: { aggregate: { query: 'SELECT 2' } } as never },
      ],
    });
    expect((await orgConfigFileIssues(orgId, 'org.yaml', orgYaml('main')))?.issues).toEqual([
      expect.objectContaining({ message: refusal('old', '2 dashboard widgets') }),
    ]);
  });

  // Settings → Databases deletes through the same store save (#652).
  it('refuses deleting a connection saved SQL runs on from Settings → Databases', async () => {
    const orgId = await newOrg(orgYaml('main', 'app'));
    await saveSql(orgId, { widgets: [{ connectionId: null, query: null, dataSource: { kind: 'sql', connectionId: 'app', query: 'SELECT 1' } }] });
    const v1 = (await latestVersion(orgId))!;
    scope.orgId = orgId;
    const res = await deleteDatabase(new Request(`http://localhost/api/admin/databases/app?expectedVersion=${v1}`, { method: 'DELETE' }), { params: Promise.resolve({ id: 'app' }) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { issues: { path: string; message: string }[] }).issues).toEqual([
      expect.objectContaining({ path: 'connections', message: refusal('app', '1 dashboard widget') }),
    ]);
    expect(await latestVersion(orgId)).toBe(v1);
  });

  // A disabled connection's saved SQL and eval cases fail until it is re-enabled.
  it('refuses disabling a connection saved SQL or an eval case runs on from Settings → Databases, listing both, and disables it once nothing does', async () => {
    const orgId = await newOrg(orgYaml('main', 'app'));
    const evals = (on: string) =>
      `cases:\n  - id: seats\n    question: Seats?\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 1 AS seats", connection: ${on} }\n`;
    const v1 = (await saveOrgConfigIfLatest(orgId, { orgYaml: orgYaml('main', 'app'), evalsYaml: evals('app'), actor: ACTOR }, (await latestVersion(orgId))!))!.version;
    const { scheduledQueryIds } = await saveSql(orgId, { scheduled: ['app', 'app'] });
    const issue = expect.objectContaining({
      path: 'connections.app.enabled',
      message:
        'Saved SQL runs on connection "app", which this org.yaml disables: 2 scheduled queries. Keep "app" enabled, or delete what uses it first. ' +
        '1 eval case in evals.yaml ("seats") runs its reference SQL on connection "app", which this org.yaml disables. Keep "app" enabled, or change its connection in evals.yaml first.',
    });
    const disable = async (expectedVersion: number) => {
      scope.orgId = orgId;
      const res = await patchDatabase(new Request('http://localhost/api/admin/databases/app', { method: 'PATCH', body: JSON.stringify({ expectedVersion, enabled: false }) }), { params: Promise.resolve({ id: 'app' }) });
      return { status: res.status, body: (await res.json()) as { issues?: { path: string; message: string }[] } };
    };

    const refused = await disable(v1);
    expect(refused.status).toBe(400);
    expect(refused.body.issues).toEqual([issue]);
    // The same edit in Config files: its live check and its save say so too.
    const disabledYaml = `${orgYaml('main', 'app')}    enabled: false\n`;
    expect(await orgConfigFileIssues(orgId, 'org.yaml', disabledYaml)).toEqual({ version: v1, issues: [issue] });
    expect(await saveOrgConfigFile(orgId, { file: 'org.yaml', content: disabledYaml, expectedVersion: v1, actor: ACTOR })).toEqual({ kind: 'invalid', issues: [issue] });
    expect(await latestVersion(orgId)).toBe(v1);

    await db.delete(scheduledQueries).where(inArray(scheduledQueries.id, scheduledQueryIds));
    expect((await saveOrgConfigFile(orgId, { file: 'evals.yaml', content: evals('main'), expectedVersion: v1, actor: ACTOR })).kind).toBe('saved');
    expect((await disable((await latestVersion(orgId))!)).status).toBe(200);
  });

  it('refuses a save that moves the default off a connection and disables it, while saved SQL with no connection would be pinned there', async () => {
    const orgId = await newOrg(orgYaml('finance', 'app'));
    await saveSql(orgId, { artifacts: [null] });
    const v1 = (await latestVersion(orgId))!;
    // app the default, finance (the outgoing default, last) disabled.
    const moved = `${orgYaml('app', 'finance')}    enabled: false\n`;
    const issue = expect.objectContaining({
      path: 'connections.finance.enabled',
      message: 'Saved SQL runs on connection "finance", which this org.yaml disables: 1 chat artifact. Keep "finance" enabled, or delete what uses it first.',
    });
    expect(await orgConfigFileIssues(orgId, 'org.yaml', moved)).toEqual({ version: v1, issues: [issue] });
    expect(await saveOrgConfigFile(orgId, { file: 'org.yaml', content: moved, expectedVersion: v1, actor: ACTOR })).toEqual({ kind: 'invalid', issues: [issue] });
    expect(await latestVersion(orgId)).toBe(v1);
    // Refused whole: the pin rolled back with it.
    const [s] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.orgId, orgId));
    expect(await db.select({ connectionId: artifacts.connectionId }).from(artifacts).where(eq(artifacts.sessionId, s.id))).toEqual([{ connectionId: null }]);
  });

  it("doesn't block edits over saved SQL on a connection the stored version doesn't have either", async () => {
    const orgId = await newOrg(orgYaml('finance'));
    // Already broken before this save: refusing would only block unrelated edits.
    await saveSql(orgId, { widgets: ['gone', 'warehouse'] });
    expect((await putImport(orgId, orgYaml('finance', 'sales'))).status).toBe(200);
  });
});
