import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

/**
 * The connection resolver against a real, migrated Postgres: two
 * orgs save configs through the store with the same connection id, each with
 * its own "secret:" secret, and each resolves only its own settings, secrets
 * and connections, through the real config cache and secrets store. Runs only
 * with CONNECTIONS_DB_TESTS=1 and a database (DATABASE_URL or DATABASE_*).
 */
describe.runIf(process.env.CONNECTIONS_DB_TESTS === '1')('connections against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, organizations, orgSecrets } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { ConnectionUnavailableError, getConnection, getDefaultConnection, listConnections } = await import('./connections');

  const run = crypto.randomUUID().slice(0, 8).toUpperCase();
  const orgs: string[] = [];
  const ACTOR = 'connections-db-test@example.test';

  // Secret names are still global: each org gets names of its own.
  const secretName = (org: 'A' | 'B', what: string) => `CONN_${run}_${org}_${what}`;

  const finance = (account: string, ref: string) => `  finance:
    type: snowflake
    label: Finance
    description: Marts.
    default: true
    account: ${account}
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: ${ref} }
`;
  const appDb = `  app_db:
    type: postgres
    label: Product database
    description: Live app tables.
    host: db.example.com
    database: app
    user: qn_reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:${secretName('A', 'PG')} }
`;

  let a: string;
  let b: string;

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `conn-${crypto.randomUUID()}`, name: 'Connections test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'connections-db-test-secret------');
    a = await org();
    b = await org();
    await setOrgSecret(a, secretName('A', 'SF'), 'value-a', ACTOR);
    await setOrgSecret(a, secretName('A', 'PG'), 'pg-a', ACTOR);
    await setOrgSecret(b, secretName('B', 'SF'), 'value-b', ACTOR);
    await seedOrgConfigIfEmpty(a, { orgYaml: `connections:\n${finance('acct-a', `secret:${secretName('A', 'SF')}`)}${appDb}`, actor: ACTOR });
    await seedOrgConfigIfEmpty(b, { orgYaml: `connections:\n${finance('acct-b', `secret:${secretName('B', 'SF')}`)}`, actor: ACTOR });
  });

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgSecrets).where(inArray(orgSecrets.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    vi.unstubAllEnvs();
    await getPool().end();
    await getLockPool().end();
  });

  it("resolves each org's own settings and secret under the same connection id", async () => {
    expect(await getDefaultConnection(a)).toMatchObject({ id: 'finance', settings: { account: 'acct-a' }, secrets: { secret: 'value-a' } });
    expect(await getDefaultConnection(b)).toMatchObject({ id: 'finance', settings: { account: 'acct-b' }, secrets: { secret: 'value-b' } });
    expect(await getConnection(a, 'app_db')).toMatchObject({ type: 'postgres', secrets: { password: 'pg-a' } });
  });

  it("lists and gets only the org's own connections", async () => {
    expect((await listConnections(a)).map((c) => c.id)).toEqual(['finance', 'app_db']);
    expect((await listConnections(b)).map((c) => c.id)).toEqual(['finance']);
    expect(await getConnection(b, 'app_db')).toBeNull();
  });

  it("never resolves another org's secret, even when the config names it", async () => {
    const c = await org();
    await seedOrgConfigIfEmpty(c, { orgYaml: `connections:\n${finance('acct-c', `secret:${secretName('A', 'SF')}`)}`, actor: ACTOR });
    const error = await getDefaultConnection(c).catch((e) => e);
    expect(error).toBeInstanceOf(ConnectionUnavailableError);
    expect(error.message).toBe(`Connection "finance": Secret reference "secret:${secretName('A', 'SF')}": no org secret named "${secretName('A', 'SF')}"`);
  });
});
