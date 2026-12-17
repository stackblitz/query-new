import dns from 'node:dns';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HostGuard } from '@/lib/net/host-policy';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { WarehouseAdapter } from '@/lib/warehouse/types';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

/**
 * The agent's SQL tools across two connections (W.9) against a real,
 * migrated Postgres: an org whose default is Snowflake (a stand-in client: no
 * Snowflake here) and whose second connection is a real Postgres database, read
 * through a read-only login role, configured through the real config store and
 * secrets store. list_tables reaches both; run_sql runs on Postgres through its
 * adapter, under the org's host policy, with the read-only guard, the row cap
 * and the org's query history. Runs only with SQL_CONNECTIONS_DB_TESTS=1 and a
 * database (DATABASE_URL) whose user can create schemas and roles; it creates
 * its own and drops them.
 *
 * The saved host is a name (the store refuses a loopback host on save, as the
 * host policy would on connect): a guard that maps it to the server's address
 * stands in for DNS, and is the one thing the stand-in adapter changes.
 */
describe.runIf(process.env.SQL_CONNECTIONS_DB_TESTS === '1')('the SQL tools across a Snowflake and a Postgres connection', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, organizations, orgSecrets, warehouseQueryLog } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { hostPolicyForOrg } = await import('@/lib/orgs/platform');
  const { createPostgresAdapter } = await import('@/lib/warehouse/adapters/postgres');
  const { loadRunConnections } = await import('@/lib/warehouse/run-connections');
  const { answerDns } = await import('@/lib/net/__fixtures__/host-guard');
  const { snowflakeTools } = await import('../tools/snowflake');
  const { withConnectionTools } = await import('../tools/connections');
  const { snowflakeConnector } = await import('./snowflake');

  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres');
  const database = decodeURIComponent(url.pathname.slice(1));
  const run = randomBytes(4).toString('hex');
  const schema = `qn_w9_${run}`;
  const reader = `qn_w9_reader_${run}`;
  const password = randomBytes(18).toString('base64url');
  const HOST = `app-db-${run}.qn-test.example`;
  const ACTOR = 'sql-connections-db-test@example.test';
  const PG_SECRET = `W9_PG_${run.toUpperCase()}`;
  const SF_SECRET = `W9_SF_${run.toUpperCase()}`;
  let admin: pg.Client;
  let orgId: string;

  // DNS for HOST, to the server's address; every other check is left to the policy (which is why it lets it through).
  const toServer: HostGuard = {
    check: async () => {},
    lookup: () => ((_host: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => dns.lookup(url.hostname, options, callback)) as never,
  };
  const connectOptions: unknown[] = [];
  const standIn = createPostgresAdapter({ hostGuard: toServer });
  const postgres = {
    ...standIn,
    connect: (settings, secrets, options) => {
      connectOptions.push(options);
      return standIn.connect(settings, secrets, options);
    },
  } satisfies typeof standIn as unknown as WarehouseAdapter<never>;

  const snowflake = {
    runQuery: vi.fn(),
    listTablesChecked: vi.fn(async () => ({ tables: [{ catalog: 'ANALYTICS', schema: 'MARTS', name: 'FCT_ARR_DAILY', kind: 'TABLE', engineKind: 'TABLE', rowEstimate: 365, description: 'ARR by day' }], cut: [] })),
  } as unknown as SnowflakeClient;

  const orgYaml = () => `connections:
  finance:
    type: snowflake
    label: Finance
    description: The modelled finance warehouse.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: ANALYTICS
    schema: MARTS
    auth: { mode: pat, secretRef: secret:${SF_SECRET} }
  app_db:
    type: postgres
    label: App database
    description: The live app database, for current state.
    host: ${HOST}
    port: ${url.port || 5432}
    database: ${database}
    user: ${reader}
    schemas: [${schema}]
    ssl: { mode: disable }
    auth: { mode: password, secretRef: secret:${PG_SECRET} }
`;

  async function runConnections(adapters?: { postgres: WarehouseAdapter<never> }, picked?: string[]) {
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    return loadRunConnections({ purpose: 'agent-run', orgId, requesterId: null, ownerId: 'owner-1' }, org, snowflake, { adapters, picked });
  }

  // The history write is fire-and-forget, and skipped while the app's pool is
  // busy (query-log.ts), as it is the moment a previous write holds it: each
  // test call waits for its own write first.
  async function loggedQueries(count: number) {
    for (let i = 0; i < 50; i++) {
      const rows = await db.select().from(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
      if (rows.length >= count) return rows;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return db.select().from(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
  }

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'sql-connections-db-test-secret--');
    admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.users AS SELECT g AS id, 'user' || g || '@example.test' AS email, DATE '2026-01-01' + g AS signed_up_on FROM generate_series(1, 50) g`);
    await admin.query(`COMMENT ON TABLE ${schema}.users IS 'One row per signed-up user'`);
    await admin.query(`CREATE TABLE ${schema}.events AS SELECT g AS id, (g % 50) + 1 AS user_id FROM generate_series(1, 2000) g`);
    await admin.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${reader}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${reader}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${reader}`);

    const [o] = await db.insert(organizations).values({ slug: `w9-${crypto.randomUUID()}`, name: 'W.9 test org' }).returning({ id: organizations.id });
    orgId = o.id;
    await setOrgSecret(orgId, PG_SECRET, password, ACTOR);
    await setOrgSecret(orgId, SF_SECRET, 'pat-unused', ACTOR);
    await seedOrgConfigIfEmpty(orgId, { orgYaml: orgYaml(), actor: ACTOR });
  });

  afterAll(async () => {
    if (orgId) {
      await db.delete(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, [orgId]));
      await db.delete(orgSecrets).where(eq(orgSecrets.orgId, orgId));
      await db.delete(orgConfigVersions).where(eq(orgConfigVersions.orgId, orgId));
      await db.delete(organizations).where(eq(organizations.id, orgId));
    }
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      // DROP OWNED needs the reader's privileges, which a non-superuser that created it (CI's query_owner) lacks:
      // revoke the one grant DROP SCHEMA leaves, or DROP ROLE fails and the role outlives the run.
      await admin.query(`REVOKE CONNECT ON DATABASE ${pg.escapeIdentifier(database)} FROM ${reader}`).catch(() => {});
      await admin.query(`DROP OWNED BY ${reader}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
      await admin.end();
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await getPool().end();
    await getLockPool().end();
  });

  it('gives the tools a required connection enum over both', async () => {
    const connections = await runConnections();
    expect(connections.list.map((c) => [c.id, c.type, c.default])).toEqual([
      ['finance', 'snowflake', true],
      ['app_db', 'postgres', false],
    ]);
    const runSql = withConnectionTools(snowflakeTools, connections.list).find((t) => t.name === 'run_sql')!;
    expect(runSql.input_schema).toMatchObject({ properties: { connection: { enum: ['finance', 'app_db'] } }, required: ['connection', 'sql'] });
  });

  it('lists tables across both connections, and runs SQL on Postgres through its adapter, guarded, capped and logged', async () => {
    const connections = await runConnections({ postgres });
    // The run's default, as run.ts sets it: the history must name app_db anyway.
    const ctx = { connectors: {} as never, connections, snowflakeConnection: snowflake, orgId, connectionId: 'finance' };
    const call = (name: string, input: Record<string, unknown>) => snowflakeConnector.execute(name, input, ctx);

    const listed = await call('list_tables', {});
    expect(listed.type).toBe('data');
    const tables = (listed as { data: { tables: Record<string, unknown>[] } }).data.tables;
    expect(tables.map((t) => [t.connection, t.table_schema, t.table_name]).sort()).toEqual(
      [
        ['finance', 'MARTS', 'FCT_ARR_DAILY'],
        ['app_db', schema, 'events'],
        ['app_db', schema, 'users'],
      ].sort(),
    );
    expect(tables.find((t) => t.table_name === 'users')).toMatchObject({ object_type: 'TABLE', description: 'One row per signed-up user' });
    // Under the org's own host policy.
    expect(connectOptions).toEqual([{ hostPolicy: hostPolicyForOrg(orgId) }]);

    const described = await call('describe_table', { connection: 'app_db', table: 'users' });
    expect(described).toMatchObject({ type: 'data', data: { connection: 'app_db', table: 'users', description: 'One row per signed-up user' } });
    expect((described as { data: { columns: { column_name: string }[] } }).data.columns.map((c) => c.column_name)).toEqual(['id', 'email', 'signed_up_on']);

    const capped = await call('run_sql', { connection: 'app_db', sql: `SELECT id, email FROM ${schema}.users ORDER BY id`, limit: 10 });
    expect(capped).toMatchObject({ type: 'data', data: { connection: 'app_db', columns: ['id', 'email'], row_count: 10, truncated: true } });
    expect((capped as { data: { rows: unknown[] } }).data.rows[9]).toEqual({ id: 10, email: 'user10@example.test' });
    await loggedQueries(1);
    // Never past QUERY_MAX_LIMIT, whatever the call asks or the SQL says.
    const max = await call('run_sql', { connection: 'app_db', sql: `SELECT id FROM ${schema}.events LIMIT 5000`, limit: 50_000 });
    expect(max).toMatchObject({ type: 'data', data: { row_count: 1000, truncated: true } });
    await loggedQueries(2);
    expect(snowflake.runQuery).not.toHaveBeenCalled();

    // The guard refuses writes before they reach Postgres; the reader's grants would too.
    // The refusal is ours, so the agent reads it as it is.
    expect(await call('run_sql', { connection: 'app_db', sql: `DELETE FROM ${schema}.users` })).toEqual({ type: 'error', error: expect.stringMatching(/^Only one read-only statement is allowed: /) });
    await loggedQueries(3);
    expect(await call('run_sql', { connection: 'app_db', sql: `SELECT 1; DROP TABLE ${schema}.users` })).toMatchObject({ type: 'error' });
    expect((await admin.query(`SELECT COUNT(*)::int AS n FROM ${schema}.users`)).rows[0].n).toBe(50);

    // The org's query history has every run_sql, the refused ones without their text.
    const logged = await loggedQueries(4);
    expect(logged.map((r) => [r.purpose, r.connectionId, r.rowCount, r.errorCode]).sort()).toEqual(
      [
        ['agent-run', 'app_db', 11, null],
        ['agent-run', 'app_db', 1001, null],
        ['agent-run', 'app_db', null, 'refused'],
        ['agent-run', 'app_db', null, 'refused'],
      ].sort(),
    );
    await connections.close();
  }, 60_000);

  it('reopens the Postgres session when the server ends it between two calls', async () => {
    const connections = await runConnections({ postgres });
    const ctx = { connectors: {} as never, connections, snowflakeConnection: snowflake, orgId };
    const call = () => snowflakeConnector.execute('run_sql', { connection: 'app_db', sql: `SELECT COUNT(*)::int AS n FROM ${schema}.users` }, ctx);
    expect(await call()).toMatchObject({ type: 'data', data: { connection: 'app_db', row_count: 1 } });
    const first = (await connections.client('app_db')).client;

    // As an idle timeout or a pooler would: the server ends the reader's session.
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1', [reader]);
    for (let i = 0; i < 50 && first.isOpen?.() !== false; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(first.isOpen?.()).toBe(false);

    expect(await call()).toMatchObject({ type: 'data', data: { connection: 'app_db', rows: [{ n: 50 }] } });
    expect((await connections.client('app_db')).client).not.toBe(first);
    await connections.close();
  }, 60_000);

  // A conversation limited to app_db in the composer: the stored config read as run.ts reads it.
  it('limits a run to the picked Postgres connection: tools without `connection`, its SQL on Postgres, Snowflake refused', async () => {
    const connections = await runConnections({ postgres }, ['app_db']);
    expect(connections.list.map((c) => c.id)).toEqual(['app_db']);
    expect(connections.defaultConnection?.id).toBe('app_db');
    const runSql = withConnectionTools(snowflakeTools, connections.list).find((t) => t.name === 'run_sql')!;
    expect(runSql.input_schema.properties).not.toHaveProperty('connection');
    expect(runSql.description).toContain('against PostgreSQL');

    // connectionId: the run's, as run.ts sets it for a limited run (its default).
    const ctx = { connectors: {} as never, connections, snowflakeConnection: snowflake, orgId, connectionId: connections.defaultConnection!.id };
    const call = (name: string, input: Record<string, unknown>) => snowflakeConnector.execute(name, input, ctx);
    const before = await db.select().from(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
    expect(await call('run_sql', { sql: `SELECT COUNT(*)::int AS n FROM ${schema}.users` })).toMatchObject({ type: 'data', data: { rows: [{ n: 50 }] } });
    const added = (await loggedQueries(before.length + 1)).filter((r) => !before.some((b) => b.id === r.id));
    expect(added.map((r) => r.connectionId)).toEqual(['app_db']);
    expect(await call('list_tables', {})).toMatchObject({ data: { tables: expect.arrayContaining([expect.objectContaining({ table_name: 'users' })]) } });
    for (const name of ['run_sql', 'list_tables', 'describe_table']) {
      expect(await call(name, { connection: 'finance', sql: 'SELECT 1', table: 'FCT_ARR_DAILY' })).toEqual({
        type: 'error',
        error: 'This conversation is limited to the databases picked in the composer (app_db): "finance" isn\'t one of them. The user can add it in the composer\'s Sources.',
      });
    }
    expect(snowflake.runQuery).not.toHaveBeenCalled();
    await connections.close();
  }, 60_000);

  it("refuses the server's loopback address under the org's real host policy, naming the connection, while Snowflake keeps working", async () => {
    answerDns({ [HOST]: url.hostname });
    const connections = await runConnections();
    const ctx = { connectors: {} as never, connections, snowflakeConnection: snowflake, orgId };
    const result = await snowflakeConnector.execute('run_sql', { connection: 'app_db', sql: 'SELECT 1' }, ctx);
    // The refusal's text names the address it refused: the agent gets the connection's name only.
    expect(result).toEqual({ type: 'error', error: 'Connection "app_db" (App database) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.' });
    expect(await snowflakeConnector.execute('list_tables', { connection: 'finance' }, ctx)).toMatchObject({ type: 'data', data: { connection: 'finance', count: 1 } });
    vi.restoreAllMocks();
  });

  it("gives every SQL tool a refused connect without the address the driver names, and logs its code", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The saved host, at a port nothing listens on: the driver's error reads 127.0.0.1:1 refused the connection.
    const closedPort = {
      ...standIn,
      connect: (settings, secrets, options) => standIn.connect({ ...settings, port: 1 }, secrets, options),
    } satisfies typeof standIn as unknown as WarehouseAdapter<never>;
    const connections = await runConnections({ postgres: closedPort });
    const ctx = { connectors: {} as never, connections, snowflakeConnection: snowflake, orgId };
    const unavailable = { type: 'error', error: 'Connection "app_db" (App database) is unavailable: it could not connect. An org admin can fix it in Settings → Databases.' };
    expect(await snowflakeConnector.execute('run_sql', { connection: 'app_db', sql: 'SELECT 1' }, ctx)).toEqual(unavailable);
    expect(await snowflakeConnector.execute('list_tables', { connection: 'app_db' }, ctx)).toEqual(unavailable);
    expect(await snowflakeConnector.execute('describe_table', { connection: 'app_db', table: 'users' }, ctx)).toEqual(unavailable);
    const every = await snowflakeConnector.execute('list_tables', {}, ctx);
    expect(every).toMatchObject({ type: 'data', data: { unavailable: [{ connection: 'app_db', error: unavailable.error }] } });
    expect(JSON.stringify(every)).not.toMatch(/127\.0\.0\.1|refused/);
    // Tried once for the run, and logged by its code alone.
    const ours = logged.mock.calls.filter(([line]) => String(line).startsWith('[run-connections]'));
    expect(ours).toEqual([[expect.stringMatching(/^\[run-connections\] Connection "app_db" could not connect: code ECONNREFUSED \(\w+\)$/)]]);
    await connections.close();
    logged.mockRestore();
  }, 60_000);
});
