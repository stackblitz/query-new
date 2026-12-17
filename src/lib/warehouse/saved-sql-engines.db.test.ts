import dns from 'node:dns';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { HostGuard } from '@/lib/net/host-policy';
import type { ConnectOptions } from '@/lib/warehouse/types';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
// As after the one-time pin: the steady state, where SQL with no connection may run on this Postgres default.
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => true }));
const scope = vi.hoisted(() => ({ orgId: '', userId: '', connectOptions: [] as (ConnectOptions | undefined)[] }));
// The test user's email domain, so its workflow role is its membership's (getWorkflowRole).
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  getAllowedEmailDomains: async () => ['example.test'],
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'saved-sql-engines@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// The saved host is a name (the store refuses a loopback host on save, as the
// host policy would on connect): a guard that maps it to the server's address
// stands in for DNS, the one thing the adapter changes.
vi.mock('@/lib/warehouse/adapters/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/adapters/postgres')>();
  const server = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres').hostname;
  const toServer: HostGuard = {
    check: async () => {},
    lookup: () => ((_host: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => dns.lookup(server, options, callback)) as never,
  };
  const standIn = actual.createPostgresAdapter({ hostGuard: toServer });
  return {
    ...actual,
    postgresAdapter: {
      ...standIn,
      connect: (settings: Parameters<typeof standIn.connect>[0], secrets: Record<string, string>, options?: ConnectOptions) => {
        scope.connectOptions.push(options);
        return standIn.connect(settings, secrets, options);
      },
    },
  };
});

/**
 * Saved SQL on a Postgres connection against a real,
 * migrated Postgres: an org whose only database, and so its default, is
 * Postgres, read through a read-only login role, configured through the real
 * config and secrets stores. The agent saves a chart widget on it; the
 * dashboard refreshes (its grains and its aggregate, bound as $n with
 * date-cast range bounds); an edited chart artifact re-runs; its CSV downloads;
 * and a scheduled query runs (its report needs Slack, so it is
 * execute-scheduled-query.test.ts's). Each runs through the
 * Postgres adapter under the org's host policy, with the read-only guard, and
 * is in the org's query history on that connection. In an org whose default
 * is Snowflake, a widget and an app query the agent saves from SQL it ran on
 * Postgres are saved, validated, refreshed and run there. Runs only with
 * SAVED_SQL_ENGINES_DB_TESTS=1 and a database (DATABASE_URL) whose user can
 * create schemas and roles; it creates its own and drops them.
 */
describe.runIf(process.env.SAVED_SQL_ENGINES_DB_TESTS === '1')('saved SQL on a Postgres connection', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const schema = await import('@/lib/db/schema');
  const { artifacts, auditEvents, dashboardCertificationReviews, dashboards, dashboardWidgets, notifications, orgConfigVersions, organizations, orgMemberships, orgSecrets, profiles, scheduledQueries, scheduledQueryRuns, sessions, warehouseQueryLog, workflowMembers, workflows } = schema;
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { hostPolicyForOrg } = await import('@/lib/orgs/platform');
  const { executeAddDashboardWidget } = await import('@/lib/agent/tools/dashboard');
  const { executeCheck } = await import('@/lib/scheduler/execute-scheduled-query');
  const { createScheduledQuery } = await import('@/lib/scheduler/create-scheduled-query');
  const { buildCertificationPreAudit } = await import('@/lib/dashboards/certification');
  const refreshRoute = await import('@/app/api/dashboards/[id]/refresh/route');
  const downloadRoute = await import('@/app/api/download/query/route');
  const artifactRoute = await import('@/app/api/sessions/[id]/artifacts/[artifactId]/query/route');
  const appQueryRoute = await import('@/app/api/workflows/[id]/app/query/route');
  const scheduledQueriesRoute = await import('@/app/api/scheduled-queries/route');
  const scheduledQueryRoute = await import('@/app/api/scheduled-queries/[id]/route');
  const { executeSaveAppQuery } = await import('@/lib/agent/tools/workflow-app');
  const { executeCreateScheduledQuery } = await import('@/lib/agent/tools/scheduled-query');
  const { loadRunConnections } = await import('@/lib/warehouse/run-connections');
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { dashboardConnector } = await import('@/lib/agent/connectors/dashboard');
  const { workflowBuilderConnector } = await import('@/lib/agent/connectors/workflow-builder');
  const { certificationConnector } = await import('@/lib/agent/connectors/certification');

  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres');
  const database = decodeURIComponent(url.pathname.slice(1));
  const run = randomBytes(4).toString('hex');
  const pgSchema = `qn_saved_${run}`;
  const reader = `qn_saved_reader_${run}`;
  const password = randomBytes(18).toString('base64url');
  const HOST = `app-db-${run}.qn-test.example`;
  const ACTOR = 'saved-sql-engines-db-test@example.test';
  const PG_SECRET = `SAVED_PG_${run.toUpperCase()}`;
  let admin: pg.Client;
  let orgId: string;
  let userId: string;
  let sessionId: string;
  let dashboardId: string;
  /** The mixed-engine org: a Snowflake default, and the same Postgres as app_db. */
  let mixedOrgId: string | undefined;

  // The domain makes the test user a member, so it may edit the workflow app it owns.
  const orgYaml = () => `org:
  allowedEmailDomains: [example.test]
connections:
  app_db:
    type: postgres
    label: App database
    description: The live app database.
    default: true
    host: ${HOST}
    port: ${url.port || 5432}
    database: ${database}
    user: ${reader}
    schemas: [${pgSchema}]
    ssl: { mode: disable }
    auth: { mode: password, secretRef: secret:${PG_SECRET} }
`;

  const DAILY = `SELECT day::text AS day, sum(n)::int AS signups FROM ${pgSchema}.signups WHERE day BETWEEN :range_start AND :range_end AND plan IN (:plans) GROUP BY day ORDER BY day`;
  const WEEKLY = `SELECT date_trunc('week', day)::date::text AS day, sum(n)::int AS signups FROM ${pgSchema}.signups WHERE day BETWEEN :range_start AND :range_end AND plan IN (:plans) GROUP BY 1 ORDER BY 1`;
  const TOTAL = `SELECT sum(n)::int AS signups FROM ${pgSchema}.signups WHERE day BETWEEN :range_start AND :range_end AND plan IN (:plans)`;

  // The history write is fire-and-forget, and skipped while the app's pool is busy (query-log.ts): wait for it.
  async function logged(purpose: string, count: number) {
    const rows = () => db.select().from(warehouseQueryLog).where(and(eq(warehouseQueryLog.orgId, orgId), eq(warehouseQueryLog.purpose, purpose)));
    for (let i = 0; i < 50; i++) {
      const found = await rows();
      if (found.length >= count) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return rows();
  }

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'saved-sql-engines-db-test-secret');
    admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${pgSchema}`);
    await admin.query(
      `CREATE TABLE ${pgSchema}.signups AS SELECT DATE '2026-01-01' + (g % 14) AS day, (ARRAY['pro', 'team', 'free'])[1 + g % 3] AS plan, 1 AS n FROM generate_series(0, 89) g`,
    );
    await admin.query(`CREATE TABLE ${pgSchema}.events AS SELECT g AS id, jsonb_build_object('plan', (ARRAY['pro', 'team'])[1 + g % 2]) AS payload FROM generate_series(1, 5) g`);
    await admin.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${reader}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${pgSchema} TO ${reader}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${pgSchema} TO ${reader}`);

    const [o] = await db.insert(organizations).values({ slug: `saved-sql-${crypto.randomUUID()}`, name: 'Saved SQL engines test org' }).returning({ id: organizations.id });
    orgId = o.id;
    const [p] = await db.insert(profiles).values({ email: `saved-sql-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = p.id;
    await db.insert(orgMemberships).values({ orgId, profileId: userId, role: 'admin' });
    Object.assign(scope, { orgId, userId });
    await setOrgSecret(orgId, PG_SECRET, password, ACTOR);
    await seedOrgConfigIfEmpty(orgId, { orgYaml: orgYaml(), actor: ACTOR });

    const [s] = await db.insert(sessions).values({ userId, orgId }).returning({ id: sessions.id });
    sessionId = s.id;
    const [d] = await db
      .insert(dashboards)
      .values({ orgId, userId, sessionId, title: 'Signups', filterValues: { plans: ['pro', 'team'] } })
      .returning({ id: dashboards.id });
    dashboardId = d.id;
  });

  afterAll(async () => {
    for (const id of [orgId, mixedOrgId]) {
      if (!id) continue;
      await db.delete(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, id));
      await db.delete(notifications).where(eq(notifications.orgId, id));
      await db.delete(scheduledQueries).where(eq(scheduledQueries.orgId, id));
      await db.delete(workflows).where(eq(workflows.orgId, id));
      await db.delete(dashboards).where(eq(dashboards.orgId, id));
      await db.delete(sessions).where(eq(sessions.orgId, id));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, [id]));
      await db.delete(orgSecrets).where(eq(orgSecrets.orgId, id));
      await db.delete(orgConfigVersions).where(eq(orgConfigVersions.orgId, id));
      await db.delete(organizations).where(eq(organizations.id, id));
    }
    if (userId) await db.delete(profiles).where(eq(profiles.id, userId));
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${pgSchema} CASCADE`);
      // DROP OWNED needs the reader's privileges, which a non-superuser that created it (CI's query_owner) lacks:
      // revoke the one grant DROP SCHEMA leaves, or DROP ROLE fails and the role outlives the run.
      await admin.query(`REVOKE CONNECT ON DATABASE ${pg.escapeIdentifier(database)} FROM ${reader}`).catch(() => {});
      await admin.query(`DROP OWNED BY ${reader}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${reader}`);
      await admin.end();
    }
    vi.unstubAllEnvs();
    await getPool().end();
    await getLockPool().end();
  });

  /** The run's connections for the first org, as a dashboard run loads them: add_dashboard_widget test-runs its SQL on them. */
  async function runConnections() {
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    return loadRunConnections({ purpose: 'agent-run', orgId, requesterId: userId, ownerId: userId }, org, null);
  }

  it("saves a chart on the Postgres default, and the dashboard refreshes it there: its grains and aggregate", async () => {
    const runs = await runConnections();
    const { widget_id: widgetId } = await executeAddDashboardWidget(
      {
        dashboard_id: dashboardId,
        type: 'chart',
        title: 'Signups by day',
        query: DAILY,
        query_params: { plans: 'plans' },
        config: {
          type: 'line',
          xAxis: 'day',
          yAxis: 'signups',
          data: [],
          timeRange: { preset: 'custom', start: '2026-01-01', end: '2026-01-07' },
          granularity: { active: 'day', options: [{ key: 'day', label: 'Daily', data: [], query: DAILY }, { key: 'week', label: 'Weekly', data: [], query: WEEKLY }] },
          aggregate: { query: TOTAL, label: 'Total' },
        },
      },
      orgId,
      'app_db',
      runs,
    ).finally(() => runs.close());
    const [saved] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    expect(saved.connectionId).toBe('app_db');

    const res = await refreshRoute.POST(new NextRequest(`http://localhost/api/dashboards/${dashboardId}/refresh`, { method: 'POST', body: '{}' }), {
      params: Promise.resolve({ id: dashboardId }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(JSON.stringify(body)).not.toMatch(/"error"/);
    const [after] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    const config = after.config as { granularity: { options: { key: string; data: unknown[] }[] }; aggregate: { values: unknown } };
    const grain = (key: string) => config.granularity.options.find((o) => o.key === key)!.data;
    // pro and team, 2026-01-01..07, as the dashboard's filter and the widget's range select them.
    const expected = await admin.query(
      `SELECT day::text AS day, sum(n)::int AS signups FROM ${pgSchema}.signups WHERE day BETWEEN '2026-01-01' AND '2026-01-07' AND plan IN ('pro', 'team') GROUP BY day ORDER BY day`,
    );
    expect(expected.rows).toHaveLength(7);
    expect(grain('day')).toEqual(expected.rows);
    expect(grain('week').length).toBeGreaterThan(0);
    expect(config.aggregate.values).toEqual({ signups: expected.rows.reduce((n, r) => n + r.signups, 0) });
    // Through the adapter, under the org's host policy, and in history on the connection.
    expect(scope.connectOptions.at(-1)).toEqual({ hostPolicy: hostPolicyForOrg(orgId) });
    const history = await logged('dashboard-refresh', 3);
    expect(history.map((r) => [r.connectionId, r.errorCode])).toEqual(Array(3).fill(['app_db', null]));
  });

  // A failing aggregate was only logged, and its stale figure looked current.
  it("reports a chart's failing aggregate as its partial_error, in Postgres's words for an editor, and keeps the previous figure", async () => {
    const [{ id: widgetId }] = await db
      .insert(dashboardWidgets)
      .values({
        dashboardId,
        type: 'chart',
        title: 'Signups, broken total',
        query: DAILY,
        queryParams: { plans: 'plans' },
        connectionId: 'app_db',
        position: { x: 0, y: 0, w: 6, h: 3 },
        config: {
          type: 'line',
          xAxis: 'day',
          yAxis: 'signups',
          data: [],
          timeRange: { preset: 'custom', start: '2026-01-01', end: '2026-01-07' },
          aggregate: { query: `SELECT sum(zz_no_such_column)::int AS signups FROM ${pgSchema}.signups WHERE day BETWEEN :range_start AND :range_end`, label: 'Total', values: { signups: 42 } },
        },
      })
      .returning({ id: dashboardWidgets.id });
    try {
      const res = await refreshRoute.POST(new NextRequest(`http://localhost/api/dashboards/${dashboardId}/refresh`, { method: 'POST', body: '{}' }), {
        params: Promise.resolve({ id: dashboardId }),
      });
      const { results } = (await res.json()) as { results: { widget_id: string; error?: string; partial_error?: string }[] };
      const result = results.find((r) => r.widget_id === widgetId)!;
      expect(result.error).toBeUndefined();
      expect(result.partial_error).toMatch(/^aggregate: .*column "zz_no_such_column" does not exist/);
      const [after] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
      const config = after.config as { data: unknown[]; aggregate: { values: unknown } };
      expect(config.data).toHaveLength(7);
      expect(config.aggregate.values).toEqual({ signups: 42 });
    } finally {
      await db.delete(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    }
  });

  it('re-runs an edited chart artifact on its connection, and downloads its CSV there', async () => {
    const [artifact] = await db
      .insert(artifacts)
      .values({ sessionId, type: 'chart', title: 'Plans', data: { type: 'bar', data: [], xAxis: 'plan', yAxis: 'n', title: 'Plans' }, query: 'SELECT 1', queryParams: { limit: 10 }, connectionId: 'app_db' })
      .returning({ id: artifacts.id });
    const sql = `SELECT plan, count(*)::int AS n FROM ${pgSchema}.signups GROUP BY plan ORDER BY plan`;

    const rerun = await artifactRoute.POST(
      new NextRequest(`http://localhost/api/sessions/${sessionId}/artifacts/${artifact.id}/query`, { method: 'POST', body: JSON.stringify({ sql }) }),
      { params: Promise.resolve({ id: sessionId, artifactId: artifact.id }) },
    );
    expect(rerun.status).toBe(200);
    expect((await rerun.json()).artifact.data.data).toEqual([{ plan: 'free', n: 30 }, { plan: 'pro', n: 30 }, { plan: 'team', n: 30 }]);

    const download = await downloadRoute.POST(
      new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql, sessionId, connectionId: 'app_db' }) }),
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('plan,n\r\nfree,30\r\npro,30\r\nteam,30');

    // The adapter's read-only guard, before the database: a write never reaches it.
    const refused = await downloadRoute.POST(
      new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql: `DELETE FROM ${pgSchema}.signups`, sessionId, connectionId: 'app_db' }) }),
    );
    expect(refused.status).toBe(400);
    expect((await admin.query(`SELECT count(*)::int AS n FROM ${pgSchema}.signups`)).rows[0].n).toBe(90);

    expect((await logged('artifact-query', 1)).map((r) => r.connectionId)).toEqual(['app_db']);
    expect((await logged('download', 2)).map((r) => [r.connectionId, r.errorCode]).sort()).toEqual([['app_db', null], ['app_db', 'refused']]);
  });

  // An answer from before #657 names no connection: its SQL is Snowflake's, and this org never had a Snowflake default.
  it("refuses a chat answer's download that names no connection, and runs the SQL editor's on the default", async () => {
    const sql = `SELECT plan FROM ${pgSchema}.signups WHERE plan = 'pro' LIMIT 1`;
    const post = (extra: object) => downloadRoute.POST(new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql, sessionId, ...extra }) }));
    const answer = await post({});
    expect(answer.status).toBe(400);
    expect((await answer.json()).error).toMatch(/^This answer records no connection, and no Snowflake connection it ran on is known/);
    const editor = await post({ useDefault: true });
    expect(editor.status).toBe(200);
    expect(await editor.text()).toBe('plan\r\npro');
  });

  // It was saved, and only validation at the end of the turn found the SQL broken there.
  it('refuses a widget whose SQL fails on its connection when test-run, and writes nothing', async () => {
    const [d] = await db.insert(dashboards).values({ orgId, userId, sessionId, title: 'Broken' }).returning({ id: dashboards.id });
    const runs = await runConnections();
    try {
      await expect(executeAddDashboardWidget(
        { dashboard_id: d.id, type: 'table', title: 'Broken', query: `SELECT zz_no_such_column FROM ${pgSchema}.signups`, config: { columns: ['zz_no_such_column'], rows: [] } },
        orgId,
        'app_db',
        runs,
      )).rejects.toThrow(/^The widget wasn't saved: its SQL failed when test-run on "app_db"\. query: .*column "zz_no_such_column" does not exist/);
      expect(await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, d.id))).toEqual([]);
    } finally {
      await runs.close();
    }
  });

  // The dollar-quoted text is a string to Postgres, which runs the widget; read as Snowflake SQL, it names a raw table.
  it("audits a widget on it for certification in its dialect: the SQL it runs, and the tables, CTEs and range binding the reviewer is shown", async () => {
    const sql = `WITH t AS (SELECT $q$ FROM raw.stripe.invoices :range_start $q$ AS note, n FROM ${pgSchema}.signups WHERE day BETWEEN :range_start AND :range_end) SELECT note, sum(n)::int AS signups FROM t GROUP BY note`;
    const [d] = await db.insert(dashboards).values({ orgId, userId, sessionId, title: 'Audit' }).returning({ id: dashboards.id });
    const connections = await runConnections();
    try {
      const { widget_id: widgetId } = await executeAddDashboardWidget(
        { dashboard_id: d.id, type: 'chart', title: 'Signups', query: sql, config: { type: 'bar', xAxis: 'note', yAxis: 'signups', data: [], timeRange: { preset: 'custom', start: '2026-01-01', end: '2026-01-07' } } },
        orgId,
        'app_db',
        connections,
      );
      const [audit] = await buildCertificationPreAudit(d.id, null, orgId, undefined, connections);
      expect(audit).toMatchObject({ widget_id: widgetId, source: 'snowflake', execution: { status: 'ok', row_count: 1 }, lint: [] });
      expect(audit.tables!.map((t) => t.name)).toEqual([`${pgSchema}.signups`]);
      expect(audit.complexity).toMatchObject({ ctes: 1, subqueries: 0 });
      expect(audit.time_range).toEqual({ title_timeframe: null, unbound_statements: [] });
    } finally {
      await connections.close();
    }
  });

  it('runs a scheduled query on it', async () => {
    const created = await createScheduledQuery(
      {
        name: 'Pro signups',
        sqlQuery: `SELECT day::text AS day FROM ${pgSchema}.signups WHERE plan = 'pro'`,
        cronExpression: '0 9 * * *',
        scheduleLabel: 'Daily',
        thresholdEnabled: true,
        thresholdMetric: 'row_count',
        thresholdOperator: 'gt',
        thresholdValue: 0,
      },
      { userId, orgId, connectionId: 'app_db' },
    );
    if (!created.ok) throw new Error(created.error);
    const { scheduledQuery: sq, checks } = created;
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const payload = await executeCheck(checks[0].id, orgId, true);

    const [runRow] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, sq.id));
    expect(runRow).toMatchObject({ status: 'completed', error: null, connectionId: 'app_db', thresholdTriggered: true, resultRowCount: 30 });
    expect(runRow.thresholdActualValue).toBe('30.000000');
    expect(payload).toMatchObject({ thresholdTriggered: true });
    expect(payload!.allRows).toHaveLength(30);
    expect((await logged('scheduled-query', 1)).map((r) => [r.connectionId, r.rowCount])).toEqual([['app_db', 30]]);
  });
  // With two or more connections the widget and app-query tools take the connection their SQL ran on.
  it('saves a widget and an app query from SQL run on app_db there, in an org whose default is Snowflake, and validates, refreshes and runs them there', async () => {
    const [o] = await db.insert(organizations).values({ slug: `saved-sql-mixed-${crypto.randomUUID()}`, name: 'Saved SQL mixed engines test org' }).returning({ id: organizations.id });
    mixedOrgId = o.id;
    await db.insert(orgMemberships).values({ orgId: mixedOrgId, profileId: userId, role: 'admin' });
    // Secret names are unique across orgs.
    const [pgSecret, sfSecret] = [`${PG_SECRET}_MIXED`, `SAVED_SF_${run.toUpperCase()}`];
    await setOrgSecret(mixedOrgId, pgSecret, password, ACTOR);
    await setOrgSecret(mixedOrgId, sfSecret, 'pat-unused', ACTOR);
    const finance = `  finance:\n    type: snowflake\n    label: Finance\n    description: The finance warehouse.\n    default: true\n    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: ANALYTICS\n    schema: MARTS\n    auth: { mode: pat, secretRef: secret:${sfSecret} }\n`;
    const [orgHead, appDbYaml] = orgYaml().split('connections:\n');
    const appDb = appDbYaml.replace('    default: true\n', '').replace(`secret:${PG_SECRET}`, `secret:${pgSecret}`);
    await seedOrgConfigIfEmpty(mixedOrgId, { orgYaml: `${orgHead}connections:\n${finance}${appDb}`, actor: ACTOR });
    const outerOrgId = scope.orgId;
    scope.orgId = mixedOrgId;
    // The cases after this one run as the first org again.
    onTestFinished(() => {
      scope.orgId = outerOrgId;
    });

    // The run's default client stands in for Snowflake: nothing here may reach it.
    const snowflake = { runQuery: vi.fn() } as never as import('@/lib/warehouse/adapters/snowflake').SnowflakeClient;
    const org = { connections: await getOrgSection(mixedOrgId, 'connections'), warehouse: await getOrgSection(mixedOrgId, 'warehouse') };
    const connections = loadRunConnections({ purpose: 'agent-run', orgId: mixedOrgId, requesterId: userId, ownerId: userId }, org, snowflake);
    expect(connections.list.map((c) => [c.id, c.default])).toEqual([['finance', true], ['app_db', false]]);

    const [s] = await db.insert(sessions).values({ userId, orgId: mixedOrgId }).returning({ id: sessions.id });
    const [d] = await db.insert(dashboards).values({ orgId: mixedOrgId, userId, sessionId: s.id, title: 'Plans' }).returning({ id: dashboards.id });
    const ctx = { connectors: {} as never, connections, snowflakeConnection: snowflake, connectionId: 'finance', orgId: mixedOrgId, userId, dashboardId: d.id };
    const byPlan = `SELECT plan, count(*)::int AS n FROM ${pgSchema}.signups GROUP BY plan ORDER BY plan`;

    const added = await dashboardConnector.execute('add_dashboard_widget', { type: 'table', title: 'By plan', query: byPlan, config: { columns: ['plan', 'n'], rows: [] }, connection: 'app_db' }, ctx);
    expect(added.type).toBe('data');
    const [saved] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.dashboardId, d.id));
    expect(saved.connectionId).toBe('app_db');

    const validated = await dashboardConnector.execute('validate_dashboard_widgets', {}, ctx);
    expect(validated).toMatchObject({ type: 'data', data: { results: [{ status: 'ok', row_count: 3 }] } });

    const res = await refreshRoute.POST(new NextRequest(`http://localhost/api/dashboards/${d.id}/refresh`, { method: 'POST', body: '{}' }), { params: Promise.resolve({ id: d.id }) });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toMatch(/"error"/);
    const [refreshed] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, saved.id));
    expect(JSON.stringify(refreshed.config)).toMatch(/"free".*"pro".*"team"/);

    const [w] = await db.insert(workflows).values({ orgId: mixedOrgId, userId, name: 'app', systemPrompt: 'p' }).returning({ id: workflows.id });
    await db.insert(workflowMembers).values({ workflowId: w.id, userId, role: 'owner' });
    const savedQuery = await workflowBuilderConnector.execute('save_app_query', { workflow_id: w.id, name: 'byPlan', sql: byPlan, connection: 'app_db' }, ctx);
    expect(savedQuery).toMatchObject({ type: 'data', data: { saved: 'byPlan', columns: ['plan', 'n'] } });
    const [app] = await db.select({ appQueries: workflows.appQueries }).from(workflows).where(eq(workflows.id, w.id));
    expect((app.appQueries as Record<string, { connectionId?: string }>).byPlan.connectionId).toBe('app_db');

    const ran = await appQueryRoute.POST(new NextRequest(`http://localhost/api/workflows/${w.id}/app/query`, { method: 'POST', body: JSON.stringify({ name: 'byPlan' }) }), { params: Promise.resolve({ id: w.id }) });
    expect(ran.status).toBe(200);
    expect((await ran.json()).rows).toEqual([{ plan: 'free', n: 30 }, { plan: 'pro', n: 30 }, { plan: 'team', n: 30 }]);

    expect(snowflake.runQuery).not.toHaveBeenCalled();
    await connections.close();
    // Each ran on app_db, as its history says.
    for (const purpose of ['dashboard-refresh', 'workflow-app']) {
      let rows: { connectionId: string | null }[] = [];
      for (let i = 0; i < 50 && rows.length === 0; i++) {
        rows = await db.select().from(warehouseQueryLog).where(and(eq(warehouseQueryLog.orgId, mixedOrgId), eq(warehouseQueryLog.purpose, purpose)));
        if (rows.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(rows.map((r) => r.connectionId), purpose).toEqual(['app_db']);
    }

    // A certification fix run applies the reviewer's proposal to the app_db widget, tested and refreshed there.
    const fixRunId = crypto.randomUUID();
    const proposed = `SELECT plan, count(*)::int AS n FROM ${pgSchema}.signups WHERE plan <> 'free' GROUP BY plan ORDER BY plan`;
    await db.insert(dashboardCertificationReviews).values({
      dashboardId: d.id,
      requestedBy: userId,
      status: 'changes_requested',
      contentHash: 'unused',
      fixRunId,
      widgets: [{ widget_id: saved.id, title: 'By plan', verdict: 'fail', findings: [], questions: [], proposal: { sql: proposed, justification: 'Paid plans only.', changes_numbers: true, fix_prompt: 'Certification fix: paid plans only.', optional: false } }] as never,
    });
    const fixConnections = loadRunConnections({ purpose: 'agent-run', orgId: mixedOrgId, requesterId: userId, ownerId: userId }, org, snowflake);
    try {
      const applied = await certificationConnector.execute('apply_certification_proposal', { widget_id: saved.id }, { ...ctx, connections: fixConnections, runId: fixRunId });
      expect(applied).toEqual({ type: 'data', data: { applied: true, widget_id: saved.id, changes_numbers: true } });
    } finally {
      await fixConnections.close();
    }
    const [fixed] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, saved.id));
    expect(fixed).toMatchObject({ query: proposed, connectionId: 'app_db' });
    expect(JSON.stringify(fixed.config)).toMatch(/"pro".*"team"/);
    expect(JSON.stringify(fixed.config)).not.toMatch(/"free"/);
    // A proposal that fails there is refused, and the widget keeps the applied one.
    await db.update(dashboardCertificationReviews).set({
      widgets: [{ widget_id: saved.id, title: 'By plan', verdict: 'fail', findings: [], questions: [], proposal: { sql: `SELECT plan, count(*)::int AS n FROM ${pgSchema}.no_such_table GROUP BY plan`, justification: 'j', changes_numbers: true, fix_prompt: 'Certification fix: j', optional: false } }] as never,
    }).where(eq(dashboardCertificationReviews.fixRunId, fixRunId));
    const brokenConnections = loadRunConnections({ purpose: 'agent-run', orgId: mixedOrgId, requesterId: userId, ownerId: userId }, org, snowflake);
    try {
      await expect(certificationConnector.execute('apply_certification_proposal', { widget_id: saved.id }, { ...ctx, connections: brokenConnections, runId: fixRunId }))
        .rejects.toThrow(`The proposal for widget ${saved.id} failed on the connection "app_db" it runs on, so it wasn't applied`);
    } finally {
      await brokenConnections.close();
    }
    expect((await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, saved.id)))[0].query).toBe(proposed);
    expect(snowflake.runQuery).not.toHaveBeenCalled();
  }, 60_000);

  // Each saved-SQL path checks the SQL by the rules of the connection it runs on, not Snowflake's.
  it("saves and runs Postgres SQL that Snowflake's read-only rules refuse, on each saved-SQL path", async () => {
    // ->> reads a jsonb field as text on Postgres; on Snowflake it chains statements, which its guard refuses.
    const sql = `SELECT payload->>'plan' AS plan, count(*)::int AS n FROM ${pgSchema}.events GROUP BY 1 ORDER BY 1`;
    const PLANS = [{ plan: 'pro', n: 2 }, { plan: 'team', n: 3 }];

    // An edited chart artifact re-runs.
    const [artifact] = await db
      .insert(artifacts)
      .values({ sessionId, type: 'chart', title: 'Plans', data: { type: 'bar', data: [], xAxis: 'plan', yAxis: 'n', title: 'Plans' }, query: 'SELECT 1', queryParams: { limit: 10 }, connectionId: 'app_db' })
      .returning({ id: artifacts.id });
    const rerun = (body: object) =>
      artifactRoute.POST(new NextRequest(`http://localhost/api/sessions/${sessionId}/artifacts/${artifact.id}/query`, { method: 'POST', body: JSON.stringify(body) }), {
        params: Promise.resolve({ id: sessionId, artifactId: artifact.id }),
      });
    const edited = await rerun({ sql });
    expect(edited.status).toBe(200);
    expect((await edited.json()).artifact.data.data).toEqual(PLANS);

    // save_app_query test-runs and saves it, and the app runs it.
    const [w] = await db.insert(workflows).values({ orgId, userId, name: 'Plans app', systemPrompt: 'p' }).returning({ id: workflows.id });
    await db.insert(workflowMembers).values({ workflowId: w.id, userId, role: 'owner' });
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    const connections = loadRunConnections({ purpose: 'agent-run', orgId, requesterId: userId, ownerId: userId }, org, null);
    try {
      const saved = await executeSaveAppQuery(userId, orgId, undefined, { workflow_id: w.id, name: 'plans', sql }, undefined, 'app_db', undefined, connections);
      expect(saved).toMatchObject({ saved: 'plans', columns: ['plan', 'n'], sample_rows: PLANS });
    } finally {
      await connections.close();
    }
    const app = await appQueryRoute.POST(new NextRequest(`http://localhost/api/workflows/${w.id}/app/query`, { method: 'POST', body: JSON.stringify({ name: 'plans' }) }), {
      params: Promise.resolve({ id: w.id }),
    });
    expect(app.status).toBe(200);
    expect((await app.json()).rows).toEqual(PLANS);

    // create_scheduled_query's check lets it through to the proposal; POST /api/scheduled-queries saves it; the scheduler runs it.
    const alert = { name: 'Plans', sqlQuery: sql, cronExpression: '0 9 * * *', scheduleLabel: 'Daily', thresholdMetric: 'row_count', thresholdOperator: 'gt', thresholdValue: 0 };
    const tool = (input: object) => executeCreateScheduledQuery({ ...input }, { userId, orgId, runId: crypto.randomUUID(), connectionId: 'app_db', connections: connections.list, loadConfirmation: async () => null });
    expect(await tool(alert)).toMatchObject({ type: 'data', data: { created: false } });
    const posted = await scheduledQueriesRoute.POST(new NextRequest('http://localhost/api/scheduled-queries', { method: 'POST', body: JSON.stringify(alert) }));
    expect(posted.status).toBe(201);
    const { scheduledQuery, checks } = await posted.json();
    expect(scheduledQuery).toMatchObject({ sqlQuery: sql, connectionId: 'app_db' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await executeCheck(checks[0].id, orgId, true);
    const [runRow] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, scheduledQuery.id));
    expect(runRow).toMatchObject({ status: 'completed', error: null, connectionId: 'app_db', resultRowCount: 2 });
    // PATCH saves it too, as the edit form sends it, checked on the item's connection.
    const edit = (body: object) =>
      scheduledQueryRoute.PATCH(new NextRequest(`http://localhost/api/scheduled-queries/${scheduledQuery.id}`, { method: 'PATCH', body: JSON.stringify(body) }), {
        params: Promise.resolve({ id: scheduledQuery.id }),
      });
    // The edit form sends every check back; the job row mirrors the first.
    const check = (over: object) => {
      const { id, label, sqlQuery, thresholdEnabled, thresholdMetric, thresholdColumn, thresholdOperator, thresholdValue, alertMessage, cronExpression, scheduleLabel, timezone } = checks[0];
      return { id, label, sqlQuery, thresholdEnabled, thresholdMetric, thresholdColumn, thresholdOperator, thresholdValue: Number(thresholdValue), alertMessage, cronExpression, scheduleLabel, timezone, ...over };
    };
    expect((await edit({ checks: [check({ sqlQuery: `${sql} `, thresholdEnabled: true })], reportSqlQuery: sql })).status).toBe(200);
    // The channels the item already has are read before the transaction; keeping them asks Slack nothing.
    await db.update(scheduledQueries).set({ slackChannels: ['C0KEPT'] }).where(and(eq(scheduledQueries.id, scheduledQuery.id), eq(scheduledQueries.orgId, orgId)));
    expect((await edit({ name: 'Plans, kept channel', slackChannels: ['C0KEPT'] })).status).toBe(200);
    expect((await db.select().from(scheduledQueries).where(and(eq(scheduledQueries.id, scheduledQuery.id), eq(scheduledQueries.orgId, orgId))))[0]).toMatchObject({ name: 'Plans, kept channel', slackChannels: ['C0KEPT'] });

    // A write is still refused on each path, by the same rules, and never reaches the table.
    const write = `DELETE FROM ${pgSchema}.events`;
    expect((await rerun({ sql: write })).status).toBe(400);
    await expect(executeSaveAppQuery(userId, orgId, undefined, { workflow_id: w.id, name: 'wipe', sql: write }, undefined, 'app_db', undefined, connections)).rejects.toThrow(
      'Only read-only SELECT / WITH queries are allowed',
    );
    expect(await tool({ ...alert, sqlQuery: write })).toEqual({ type: 'error', error: 'Only SELECT queries are allowed' });
    // POST and PATCH refuse it when saved, not only when the scheduler runs it.
    const postedWrite = await scheduledQueriesRoute.POST(new NextRequest('http://localhost/api/scheduled-queries', { method: 'POST', body: JSON.stringify({ ...alert, sqlQuery: write }) }));
    expect(postedWrite.status).toBe(400);
    expect(await postedWrite.json()).toEqual({ error: 'Only SELECT queries are allowed' });
    const refusals: [object, string][] = [
      [{ checks: [check({ sqlQuery: write, thresholdEnabled: true })] }, 'Only SELECT queries are allowed'],
      [{ reportSqlQuery: write }, 'Only SELECT queries are allowed in the report query'],
    ];
    for (const [body, error] of refusals) {
      const res = await edit(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    const [kept] = await db.select().from(scheduledQueries).where(eq(scheduledQueries.id, scheduledQuery.id));
    expect(kept).toMatchObject({ sqlQuery: `${sql} `, reportSqlQuery: sql });
    expect(await db.select({ id: scheduledQueries.id }).from(scheduledQueries).where(and(eq(scheduledQueries.orgId, orgId), eq(scheduledQueries.sqlQuery, write)))).toHaveLength(0);
    expect((await admin.query(`SELECT count(*)::int AS n FROM ${pgSchema}.events`)).rows[0].n).toBe(5);
  }, 60_000);
});
