import dns from 'node:dns';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HostGuard } from '@/lib/net/host-policy';
import type { WarehouseAdapter } from '@/lib/warehouse/types';

vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

/**
 * check_data_availability on an org whose only, default, connection is a real
 * Postgres database, configured through the real config and secrets
 * stores and read through a read-only login role: the tool is offered, reads
 * the answer surface through the adapter's listTables / describeTable, and
 * reports the freshness of a table with a date column. Runs only with
 * SQL_CONNECTIONS_DB_TESTS=1 and a database (DATABASE_URL) whose user can
 * create schemas and roles; it creates its own and drops them. As in
 * sql-connections.db.test.ts, a guard maps the saved host name to the server.
 * A second connection, ops_db, answers from a schema of its own, off the answer
 * surface: `connection` checks it there.
 */
describe.runIf(process.env.SQL_CONNECTIONS_DB_TESTS === '1')('check_data_availability on a Postgres default connection', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, organizations, orgSecrets, warehouseQueryLog } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { getOrgSection } = await import('@/lib/org-config/current');
  const { createPostgresAdapter } = await import('@/lib/warehouse/adapters/postgres');
  const { loadRunConnections } = await import('@/lib/warehouse/run-connections');
  const { loadConnectorSetup } = await import('./setup');
  const { scopingConnector } = await import('./scoping');

  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55432/postgres');
  const database = decodeURIComponent(url.pathname.slice(1));
  const run = randomBytes(4).toString('hex');
  const schema = `qn_scope_${run}`;
  const opsSchema = `qn_scope_ops_${run}`;
  const reader = `qn_scope_reader_${run}`;
  const password = randomBytes(18).toString('base64url');
  const HOST = `app-db-${run}.qn-test.example`;
  const ACTOR = 'scoping-postgres-db-test@example.test';
  const PG_SECRET = `SCOPE_PG_${run.toUpperCase()}`;
  let admin: pg.Client;
  let orgId: string;

  const toServer: HostGuard = {
    check: async () => {},
    lookup: () => ((_host: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => dns.lookup(url.hostname, options, callback)) as never,
  };
  const postgres = createPostgresAdapter({ hostGuard: toServer }) as unknown as WarehouseAdapter<never>;

  const orgYaml = () => `connections:
  app_db:
    type: postgres
    label: App database
    description: The app database.
    default: true
    host: ${HOST}
    port: ${url.port || 5432}
    database: ${database}
    user: ${reader}
    schemas: [${schema}]
    ssl: { mode: disable }
    auth: { mode: password, secretRef: secret:${PG_SECRET} }
  ops_db:
    type: postgres
    label: Ops database
    description: Support tickets.
    host: ${HOST}
    port: ${url.port || 5432}
    database: ${database}
    user: ${reader}
    schemas: [${opsSchema}]
    ssl: { mode: disable }
    auth: { mode: password, secretRef: secret:${PG_SECRET} }
catalog:
  answerSurface:
    database: ${database}
    schemas: [${schema}]
`;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'scoping-postgres-db-test-secret-');
    admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.orders AS SELECT g AS id, DATE '2026-01-01' + g AS ordered_on FROM generate_series(1, 50) g`);
    await admin.query(`COMMENT ON TABLE ${schema}.orders IS 'One row per order'`);
    await admin.query(`CREATE TABLE ${schema}.plans AS SELECT g AS id, 'plan ' || g AS plan_name FROM generate_series(1, 3) g`);
    await admin.query(`COMMENT ON COLUMN ${schema}.plans.plan_name IS 'Subscription tier'`);
    await admin.query(`CREATE SCHEMA ${opsSchema}`);
    await admin.query(`CREATE TABLE ${opsSchema}.tickets AS SELECT g AS id, TIMESTAMP '2026-03-01 00:00:00' + g * INTERVAL '1 hour' AS opened_at FROM generate_series(1, 10) g`);
    await admin.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${pg.escapeIdentifier(database)} TO ${reader}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${reader}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${reader}`);
    await admin.query(`GRANT USAGE ON SCHEMA ${opsSchema} TO ${reader}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${opsSchema} TO ${reader}`);

    const [o] = await db.insert(organizations).values({ slug: `scope-${crypto.randomUUID()}`, name: 'Scope check test org' }).returning({ id: organizations.id });
    orgId = o.id;
    await setOrgSecret(orgId, PG_SECRET, password, ACTOR);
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
      await admin.query(`DROP SCHEMA IF EXISTS ${opsSchema} CASCADE`).catch(() => {});
      // DROP OWNED needs the reader's privileges, which a non-superuser that created it (CI's query_owner) lacks:
      // revoke the one grant DROP SCHEMA leaves, or DROP ROLE fails and the role outlives the run.
      await admin.query(`REVOKE CONNECT ON DATABASE ${pg.escapeIdentifier(database)} FROM ${reader}`).catch(() => {});
      await admin.query(`DROP OWNED BY ${reader}`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
      await admin.end();
    }
    vi.unstubAllEnvs();
    await getPool().end();
    await getLockPool().end();
  });

  it('is offered, and reports the freshness of a table with a date column', async () => {
    const setup = await loadConnectorSetup(orgId);
    expect(setup.enabled.has('scoping')).toBe(true);
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    const connections = loadRunConnections({ purpose: 'agent-run', orgId, requesterId: null, ownerId: 'owner-1' }, org, null, { adapters: { postgres } });
    try {
      const result = await scopingConnector.execute(
        'check_data_availability',
        { question: 'orders by plan', candidate_tables: [`${schema}.orders`], concepts: ['subscription tier'] },
        { connectors: setup, connections, orgId },
      );
      expect(result).toEqual({
        type: 'data',
        data: {
          verdict: 'available',
          matched: [
            {
              table: `${schema}.orders`,
              matched_on: `${schema}.orders`,
              kind: 'table',
              description: 'One row per order',
              freshness: { column: 'ordered_on', latest: expect.stringMatching(/^2026-02-20/) },
            },
            // Matched on its column's comment; no date column, so no freshness.
            { table: `${schema}.plans`, matched_on: 'subscription tier', kind: 'table' },
          ],
          missing: [],
        },
      });
      // The lookups are metadata, but the freshness MAX() reads the table: in the org's query history, written after the call returns.
      await vi.waitFor(async () => {
        const logged = await db.select().from(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
        expect(logged).toEqual([
          expect.objectContaining({ purpose: 'agent-run', connectionId: 'app_db', sqlText: `SELECT MAX("ordered_on") AS latest FROM "${schema}"."orders"`, rowCount: 1, errorCode: null }),
        ]);
      });
    } finally {
      await connections.close();
    }
  }, 60_000);

  it('says what is missing, drafting nothing without a run to attribute it to', async () => {
    const setup = await loadConnectorSetup(orgId);
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    const connections = loadRunConnections({ purpose: 'agent-run', orgId, requesterId: null, ownerId: 'owner-1' }, org, null, { adapters: { postgres } });
    try {
      const result = await scopingConnector.execute('check_data_availability', { question: 'refunds', candidate_tables: ['refunds'] }, { connectors: setup, connections, orgId });
      expect(result).toEqual({ type: 'data', data: { verdict: 'unavailable', matched: [], missing: [{ concept_or_table: 'refunds', reason: 'Not found in the prod marts catalog.' }] } });
    } finally {
      await connections.close();
    }
  }, 60_000);

  it('checks the second connection on the schema it answers from when the call names it, and refuses one the org lacks', async () => {
    const setup = await loadConnectorSetup(orgId);
    const org = { connections: await getOrgSection(orgId, 'connections'), warehouse: await getOrgSection(orgId, 'warehouse') };
    const connections = loadRunConnections({ purpose: 'agent-run', orgId, requesterId: null, ownerId: 'owner-1' }, org, null, { adapters: { postgres } });
    const check = (connection?: string) =>
      scopingConnector.execute('check_data_availability', { question: 'tickets opened', candidate_tables: ['tickets'], ...(connection && { connection }) }, { connectors: setup, connections, orgId });
    try {
      expect(await check('ops_db')).toEqual({
        type: 'data',
        data: {
          verdict: 'available',
          matched: [{ table: `${opsSchema}.tickets`, matched_on: 'tickets', kind: 'table', freshness: { column: 'opened_at', latest: expect.stringMatching(/^2026-03-01/) } }],
          missing: [],
        },
      });
      // The default's answer surface doesn't have it.
      expect(await check()).toMatchObject({ type: 'data', data: { verdict: 'unavailable', matched: [] } });
      expect(await check('nope')).toEqual({ type: 'error', error: 'No connection "nope". Use one of: app_db, ops_db.' });
      await vi.waitFor(async () => {
        const logged = await db.select().from(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId));
        expect(logged).toContainEqual(expect.objectContaining({ purpose: 'agent-run', connectionId: 'ops_db', sqlText: `SELECT MAX("opened_at") AS latest FROM "${opsSchema}"."tickets"`, rowCount: 1 }));
      });
    } finally {
      await connections.close();
    }
  }, 60_000);
});
