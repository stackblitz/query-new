import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DecryptedCredentials } from '@/types';
import type { ChosenConnection } from './resolve';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

// No Snowflake: a login is a numbered stand-in, created with the credentials it was given.
let logins = 0;
const createConnection = vi.fn(async (_credentials: DecryptedCredentials) => ({ login: ++logins }));
vi.mock('./connection', () => ({ createConnection, destroyConnection: vi.fn(async () => {}) }));

/**
 * The SQL path on connections against a real, migrated Postgres,
 * through the real config store, cache and secrets store: an org that moves
 * its `warehouse` section into `connections` resolves the same credentials,
 * the same pooled login, the same SQL connector and the same catalog scope;
 * two Snowflake connections get a pooled login each. Runs only with
 * WAREHOUSE_RESOLVE_DB_TESTS=1 and a database (DATABASE_URL or DATABASE_*).
 */
describe.runIf(process.env.WAREHOUSE_RESOLVE_DB_TESTS === '1')('the SQL path on connections against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, organizations, orgSecrets } = await import('@/lib/db/schema');
  const { saveOrgConfigIfLatest, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { setOrgSecret } = await import('@/lib/org-config/secrets');
  const { getCatalogScope } = await import('@/lib/org-config/catalog');
  const { loadConnectorSetup } = await import('@/lib/agent/connectors/setup');
  const { CONNECTORS } = await import('@/lib/agent/connectors/registry');
  const { connectWarehouse, getDefaultCredentials, getDefaultWarehouseFingerprint, isWarehouseConfigured, resolveWarehouse } = await import('./resolve');
  const { closeAllConnections, getConnectionStats } = await import('./session-connection');

  const run = crypto.randomUUID().slice(0, 8).toUpperCase();
  const orgs: string[] = [];
  const ACTOR = 'resolve-db-test@example.test';
  const secret = (org: string) => `RESOLVE_${run}_${org}`;

  const settings = (ref: string, warehouse = 'WH') => `account: acme-xy12345
username: SVC
warehouse: ${warehouse}
database: ANALYTICS
schema: MARTS
role: ANALYST
auth: { mode: pat, secretRef: ${ref} }
`;
  const indent = (text: string, by: string) => text.replace(/^(?=.)/gm, by);
  const catalog = 'catalog:\n  answerSurface: { database: ANALYTICS, schemas: [MARTS] }\n';
  const legacyYaml = (ref: string) => `${catalog}warehouse:\n  type: snowflake\n${indent(settings(ref), '  ')}`;
  const entry = (id: string, ref: string, isDefault: boolean, warehouse?: string) =>
    `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} marts.\n    default: ${isDefault}\n${indent(settings(ref, warehouse), '    ')}`;

  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `resolve-${crypto.randomUUID()}`, name: 'Resolve test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }
  const ctx = (orgId: string) => ({ purpose: 'agent-run', orgId, requesterId: null, ownerId: 'owner-1' }) as const;

  /** Everything the SQL path resolves for the org today. */
  async function sqlPath(orgId: string) {
    const setup = await loadConnectorSetup(orgId);
    const connection = await resolveWarehouse(ctx(orgId));
    // Less the config version, which every save bumps.
    const { version: _version, ...fingerprint } = JSON.parse(await getDefaultWarehouseFingerprint(orgId));
    return {
      configured: await isWarehouseConfigured(orgId),
      credentials: await getDefaultCredentials(orgId),
      fingerprint,
      connection,
      logins: getConnectionStats().sessionIds,
      tools: setup.enabled.has('snowflake'),
      health: await CONNECTORS.find((c) => c.type === 'snowflake')!.health(setup.config, setup.deploymentEnv),
      scope: await getCatalogScope(orgId),
    };
  }

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'resolve-db-test-secret----------');
  });

  afterAll(async () => {
    await closeAllConnections();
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

  it('moving warehouse into connections resolves the same settings, login, tools and scope', async () => {
    const a = await org();
    const ref = `secret:${secret('A')}`;
    await setOrgSecret(a, secret('A'), 'pat-a', ACTOR);
    const seeded = await seedOrgConfigIfEmpty(a, { orgYaml: legacyYaml(ref), actor: ACTOR });
    const legacy = await sqlPath(a);
    expect(legacy).toMatchObject({ configured: true, tools: true, health: { status: 'ok' }, scope: { source: 'org-config', defaultSchema: 'MARTS' } });
    expect(legacy.credentials).toMatchObject({ account: 'acme-xy12345', username: 'SVC', token: 'pat-a', role: 'ANALYST' });
    expect(legacy.logins).toHaveLength(1);
    expect(legacy.logins[0]).toMatch(new RegExp(`^snowflake-[0-9a-f]{16}-${a}$`));

    // Version numbers are global: other suites save on this database too.
    expect(await saveOrgConfigIfLatest(a, { orgYaml: `${catalog}connections:\n${entry('finance', ref, true)}`, actor: ACTOR }, seeded!.version)).not.toBeNull();
    const { getOrgSection } = await import('@/lib/org-config/current');
    expect([await getOrgSection(a, 'warehouse'), Object.keys((await getOrgSection(a, 'connections')) ?? {})]).toEqual([undefined, ['finance']]);
    expect(await sqlPath(a)).toEqual(legacy);
    expect(await connectWarehouse(ctx(a), 'finance')).toBe(legacy.connection);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it('pools a login per connection, each with its own settings', async () => {
    const b = await org();
    const ref = `secret:${secret('B')}`;
    await setOrgSecret(b, secret('B'), 'pat-b', ACTOR);
    await seedOrgConfigIfEmpty(b, { orgYaml: `${catalog}connections:\n${entry('finance', ref, true)}${entry('sales', ref, false, 'SALES_WH')}`, actor: ACTOR });
    createConnection.mockClear();
    const finance = await connectWarehouse(ctx(b));
    const sales = await connectWarehouse(ctx(b), 'sales');
    expect(sales).not.toBe(finance);
    expect(createConnection.mock.calls.map(([c]) => c.warehouse)).toEqual(['WH', 'SALES_WH']);
    const ids = getConnectionStats().sessionIds.filter((id) => id.includes(b));
    expect(ids).toHaveLength(2);
    expect(ids.find((id) => id.endsWith('-sales'))).toBeDefined();
  });

  it('gives a Postgres default no Snowflake login, and says it is Postgres: its adapter runs the SQL', async () => {
    const c = await org();
    await setOrgSecret(c, secret('C'), 'pg-c', ACTOR);
    await seedOrgConfigIfEmpty(c, {
      orgYaml: `connections:\n  app_db:\n    type: postgres\n    label: App\n    default: true\n    host: db.example.com\n    database: app\n    user: reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:${secret('C')} }\n`,
      actor: ACTOR,
    });
    createConnection.mockClear();
    const chosen: ChosenConnection = {};
    await expect(connectWarehouse(ctx(c), undefined, chosen)).rejects.toThrow('Warehouse connection: connection "app_db" is PostgreSQL, not Snowflake');
    expect(chosen).toEqual({ id: 'app_db', type: 'postgres' });
    expect(await isWarehouseConfigured(c)).toBe(true);
    expect(createConnection).not.toHaveBeenCalled();
  });
});
