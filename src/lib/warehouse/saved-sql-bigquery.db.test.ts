import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BigQueryOptions } from '@google-cloud/bigquery';
import type { ConnectOptions } from '@/lib/warehouse/types';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '', connectOptions: [] as (ConnectOptions | undefined)[] }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'saved-sql-bigquery@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// The emulator's endpoint, and an auth client that adds no header and fetches
// no token (as adapters/bigquery.db.test.ts): the one thing the adapter changes.
vi.mock('@/lib/warehouse/adapters/bigquery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/adapters/bigquery')>();
  const noAuth = { getRequestHeaders: async () => new Headers() } as unknown as BigQueryOptions['authClient'];
  const standIn = actual.createBigQueryAdapter({
    apiEndpoint: process.env.BIGQUERY_EMULATOR_URL ?? 'http://127.0.0.1:9050',
    createClient: (options) => actual.defaultBigQueryClientFactory({ ...options, credentials: undefined, authClient: noAuth }),
  });
  return {
    ...actual,
    bigqueryAdapter: {
      ...standIn,
      connect: (settings: Parameters<typeof standIn.connect>[0], secrets: Record<string, string>, options?: ConnectOptions) => {
        scope.connectOptions.push(options);
        return standIn.connect(settings, secrets, options);
      },
    },
  };
});

/**
 * Saved SQL on a BigQuery connection against
 * goccy/bigquery-emulator (project qn-test, dataset marts, table fct_orders, as
 * adapters/bigquery.db.test.ts loads it) and a real, migrated Postgres for the
 * app: an org whose only database, and so its default, is BigQuery. The agent
 * saves a widget whose SQL names the table as `project.dataset.table`; the
 * dashboard refreshes it, bound as @name with date-cast range bounds; its CSV
 * downloads; a scheduled query runs. Each runs through the BigQuery adapter
 * under the org's host policy and is in the org's query history on that
 * connection. Runs only with SAVED_SQL_ENGINES_DB_TESTS=1,
 * BIGQUERY_EMULATOR_TESTS=1, the emulator started as that suite says, and
 * DATABASE_URL.
 */
describe.runIf(process.env.SAVED_SQL_ENGINES_DB_TESTS === '1' && process.env.BIGQUERY_EMULATOR_TESTS === '1')('saved SQL on a BigQuery connection', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const { auditEvents, dashboards, dashboardWidgets, notifications, orgConfigVersions, organizations, orgMemberships, orgSecrets, profiles, scheduledQueries, scheduledQueryRuns, sessions, warehouseQueryLog } =
    await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { hostPolicyForOrg } = await import('@/lib/orgs/platform');
  const { executeAddDashboardWidget } = await import('@/lib/agent/tools/dashboard');
  const { loadRunConnections } = await import('@/lib/warehouse/run-connections');
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { executeCheck } = await import('@/lib/scheduler/execute-scheduled-query');
  const { createScheduledQuery } = await import('@/lib/scheduler/create-scheduled-query');
  const refreshRoute = await import('@/app/api/dashboards/[id]/refresh/route');
  const downloadRoute = await import('@/app/api/download/query/route');

  const ACTOR = 'saved-sql-bigquery-db-test@example.test';
  const BQ_SECRET = `SAVED_BQ_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  // Only parsed by the adapter, never signed with: the stand-in's auth client drops it.
  const KEY = JSON.stringify({ type: 'service_account', client_email: 'qn-test@qn-test.iam.gserviceaccount.com', private_key: 'not-a-key' });
  let orgId: string;
  let userId: string;
  let sessionId: string;
  let dashboardId: string;

  const BY_DAY = 'SELECT CAST(order_date AS STRING) AS day, COUNT(*) AS orders FROM `qn-test.marts.fct_orders` WHERE order_date BETWEEN :range_start AND :range_end AND CAST(customer_id AS STRING) IN (:customers) GROUP BY day ORDER BY day';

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
    vi.stubEnv('ENCRYPTION_SECRET', 'saved-sql-bigquery-db-test-secret');
    const [o] = await db.insert(organizations).values({ slug: `saved-bq-${crypto.randomUUID()}`, name: 'Saved SQL BigQuery test org' }).returning({ id: organizations.id });
    orgId = o.id;
    const [p] = await db.insert(profiles).values({ email: `saved-bq-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    userId = p.id;
    await db.insert(orgMemberships).values({ orgId, profileId: userId, role: 'admin' });
    Object.assign(scope, { orgId, userId });
    await setOrgSecret(orgId, BQ_SECRET, KEY, ACTOR);
    await seedOrgConfigIfEmpty(orgId, {
      orgYaml: `connections:
  lake:
    type: bigquery
    label: Lake
    description: Order marts.
    default: true
    projectId: qn-test
    location: US
    datasets: [marts]
    auth: { mode: service-account-json, secretRef: secret:${BQ_SECRET} }
`,
      actor: ACTOR,
    });
    const [s] = await db.insert(sessions).values({ userId, orgId }).returning({ id: sessions.id });
    sessionId = s.id;
    const [d] = await db.insert(dashboards).values({ orgId, userId, sessionId, title: 'Orders', filterValues: { customers: ['2', '3', '4'] } }).returning({ id: dashboards.id });
    dashboardId = d.id;
  });

  afterAll(async () => {
    if (orgId) {
      await db.delete(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
      await db.delete(notifications).where(eq(notifications.orgId, orgId));
      await db.delete(scheduledQueries).where(eq(scheduledQueries.orgId, orgId));
      await db.delete(dashboards).where(eq(dashboards.orgId, orgId));
      await db.delete(sessions).where(eq(sessions.orgId, orgId));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, [orgId]));
      await db.delete(orgSecrets).where(eq(orgSecrets.orgId, orgId));
      await db.delete(orgConfigVersions).where(eq(orgConfigVersions.orgId, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));
    }
    if (userId) await db.delete(profiles).where(eq(profiles.id, userId));
    vi.unstubAllEnvs();
    await getPool().end();
    await getLockPool().end();
  });

  it('saves a widget on the BigQuery default, refreshes it there, and downloads its CSV', async () => {
    // The run's connections, as a dashboard run loads them: the widget's SQL is test-run on them before it is saved.
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    const runs = loadRunConnections({ purpose: 'agent-run', orgId, requesterId: userId, ownerId: userId }, org, null);
    const { widget_id: widgetId } = await executeAddDashboardWidget(
      {
        dashboard_id: dashboardId,
        type: 'table',
        title: 'Orders by day',
        query: BY_DAY,
        query_params: { customers: 'customers' },
        config: { columns: ['day', 'orders'], rows: [] },
      },
      orgId,
      'lake',
      runs,
    ).finally(() => runs.close());
    // A table widget pins no window: the range is the dashboard's, set here to January 2024.
    const res = await refreshRoute.POST(
      new NextRequest(`http://localhost/api/dashboards/${dashboardId}/refresh`, {
        method: 'POST',
        body: JSON.stringify({ filter_values: { customers: ['2', '3', '4'], range_preset: 'custom', range_start: '2024-01-01', range_end: '2024-01-31' } }),
      }),
      { params: Promise.resolve({ id: dashboardId }) },
    );
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toMatch(/"error"/);
    const [after] = await db.select().from(dashboardWidgets).where(eq(dashboardWidgets.id, widgetId));
    // Customers 2, 3 and 4 ordered on Jan 2, 4 and 5 (and again after January).
    expect((after.config as { rows: unknown[] }).rows).toEqual([
      { day: '2024-01-02', orders: 1 },
      { day: '2024-01-04', orders: 1 },
      { day: '2024-01-05', orders: 1 },
    ]);
    expect(scope.connectOptions.at(-1)).toEqual({ hostPolicy: hostPolicyForOrg(orgId) });

    const sql = 'SELECT order_id, CAST(amount AS STRING) AS amount FROM `qn-test.marts.fct_orders` WHERE order_id <= 3 ORDER BY order_id';
    const download = await downloadRoute.POST(new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql, sessionId, connectionId: 'lake' }) }));
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('order_id,amount\r\n1,3.25\r\n2,6.5\r\n3,9.75');

    expect((await logged('dashboard-refresh', 1)).map((r) => [r.connectionId, r.errorCode])).toEqual([['lake', null]]);
    expect((await logged('download', 1)).map((r) => r.connectionId)).toEqual(['lake']);
  });

  it('runs a scheduled query on it', async () => {
    const created = await createScheduledQuery(
      {
        name: 'Big orders',
        sqlQuery: 'SELECT order_id FROM `qn-test.marts.fct_orders` WHERE amount > 600',
        cronExpression: '0 9 * * *',
        scheduleLabel: 'Daily',
        thresholdEnabled: true,
        thresholdMetric: 'row_count',
        thresholdOperator: 'gt',
        thresholdValue: 0,
      },
      { userId, orgId, connectionId: 'lake' },
    );
    if (!created.ok) throw new Error(created.error);
    const { scheduledQuery: sq, checks } = created;
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await executeCheck(checks[0].id, orgId, true);

    const [runRow] = await db.select().from(scheduledQueryRuns).where(eq(scheduledQueryRuns.scheduledQueryId, sq.id));
    // amount is 3.25 × order_id: orders 185 to 200.
    expect(runRow).toMatchObject({ status: 'completed', error: null, connectionId: 'lake', thresholdTriggered: true, resultRowCount: 16 });
    expect((await logged('scheduled-query', 1)).map((r) => [r.connectionId, r.rowCount])).toEqual([['lake', 16]]);
  });
});
