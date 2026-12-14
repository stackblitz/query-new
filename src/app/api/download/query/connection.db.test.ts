import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: 'u-1', email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
vi.mock('@/lib/sessions/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessions/access')>()),
  getSessionAccess: async () => ({ role: 'owner', ownerId: 'u-1', canView: true }),
}));
// The connection check is real (stored config); no Snowflake behind it.
const resolveWarehouse = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake/resolve')>()),
  resolveWarehouse,
}));

/**
 * POST /api/download/query's connection check (W.8) against a real,
 * migrated Postgres, through the real config store: a posted connection id must
 * be an enabled connection of the caller's org. Another org's connection, an
 * unknown or a disabled one is refused before any warehouse is resolved. Runs
 * only with SAVED_SQL_CONNECTION_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.SAVED_SQL_CONNECTION_DB_TESTS === '1')('the download connection check against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, organizations } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { POST } = await import('./route');

  const orgs: string[] = [];
  const ACTOR = 'download-connection-db-test@example.test';
  const settings = `    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: ANALYTICS
    schema: MARTS
    auth: { mode: pat, secretRef: secret:DOWNLOAD_CONNECTION_PAT }
`;
  const entry = (id: string, extra: string) =>
    `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} marts.\n${extra}${settings}`;

  async function org(orgYaml?: string): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `download-conn-${crypto.randomUUID()}`, name: 'Download connection test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    if (orgYaml) await seedOrgConfigIfEmpty(o.id, { orgYaml, actor: ACTOR });
    return o.id;
  }

  async function post(orgId: string, connectionId?: string) {
    scope.orgId = orgId;
    const res = await POST(new NextRequest('http://localhost/api/download/query', {
      method: 'POST',
      body: JSON.stringify({ sql: 'select 1', sessionId: 's-1', ...(connectionId !== undefined && { connectionId }) }),
    }));
    return { status: res.status, error: ((await res.json().catch(() => ({}))) as { error?: string }).error };
  }

  let multi: string;
  let legacy: string;
  let unset: string;

  beforeAll(async () => {
    multi = await org(`connections:\n${entry('finance', '    default: true\n')}${entry('sales', '    default: false\n')}${entry('archive', '    default: false\n    enabled: false\n')}`);
    legacy = await org(`warehouse:\n  type: snowflake\n${settings.replace(/^ {2}/gm, '')}`);
    unset = await org();
  });

  beforeEach(() => resolveWarehouse.mockClear());

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    await getPool().end();
    await getLockPool().end();
  });

  it("resolves an enabled connection of the caller's org by its id", async () => {
    // 503: the stand-in resolves no warehouse; the check passed.
    expect(await post(multi, 'sales')).toMatchObject({ status: 503 });
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'download', orgId: multi, requesterId: 'u-1', ownerId: 'u-1' }, 'sales', {}, { deadline: expect.anything() });
    expect((await post(legacy, 'warehouse')).status).toBe(503);
    // Nothing stored: the env fallback is the 'warehouse' connection.
    expect((await post(unset, 'warehouse')).status).toBe(503);
  });

  it("refuses another org's connection, an unknown and a disabled one, before resolving a warehouse", async () => {
    expect(await post(legacy, 'finance')).toEqual({ status: 400, error: 'Warehouse connection: no connection "finance"' });
    expect(await post(unset, 'sales')).toEqual({ status: 400, error: 'Warehouse connection: no connection "sales"' });
    expect(await post(multi, 'warehouse')).toEqual({ status: 400, error: 'Warehouse connection: no connection "warehouse"' });
    expect(await post(multi, 'archive')).toEqual({ status: 400, error: 'Warehouse connection: connection "archive" is disabled' });
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('without a connection id, resolves the default as before', async () => {
    expect((await post(multi)).status).toBe(503);
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'download', orgId: multi, requesterId: 'u-1', ownerId: 'u-1' }, undefined, {}, { deadline: expect.anything() });
  });
});
