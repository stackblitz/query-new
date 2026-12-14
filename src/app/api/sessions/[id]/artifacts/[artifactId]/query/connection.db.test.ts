import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChartConfig } from '@/types';

const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
vi.mock('@/lib/sessions/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessions/access')>()),
  getSessionAccess: async () => ({ role: 'owner', ownerId: scope.userId, canView: true }),
}));
// As connectWarehouse: fills in the id it selected, the default's when none is asked for.
const warehouse = vi.hoisted(() => ({ defaultId: 'warehouse', beforeDefault: async () => {} }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  resolveWarehouse: async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
    if (!id) await warehouse.beforeDefault();
    if (chosen) chosen.id = id ?? warehouse.defaultId;
    return { id: id ?? warehouse.defaultId };
  },
}));
const duringQuery = vi.hoisted(() => ({ run: async () => {}, ranOn: [] as (string | null)[] }));
vi.mock('@/lib/agent/tools/snowflake', () => ({
  QUERY_DEFAULT_LIMIT: 500,
  executeQuerySnowflake: async (_conn: unknown, _args: unknown, log: { connectionId: string | null }) => {
    duringQuery.ranOn.push(log.connectionId);
    await duringQuery.run();
    return { raw: { columns: ['MONTH', 'ARR'], rows: [{ MONTH: 'Feb', ARR: 2 }], row_count: 1, execution_time_ms: 5 }, model: {} };
  },
}));

/**
 * POST /api/sessions/[id]/artifacts/[artifactId]/query against a
 * real, migrated Postgres: an artifact with no connection records the one its
 * edited SQL ran on, one with a connection keeps it, and a connection
 * recorded while the query ran wins (coalesce). Runs only with
 * SAVED_SQL_CONNECTION_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.SAVED_SQL_CONNECTION_DB_TESTS === '1')('re-running an edited artifact against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { eq } = await import('drizzle-orm');
  const { artifacts, organizations, profiles, sessions } = await import('@/lib/db/schema');
  const { POST } = await import('./route');

  let sessionId: string;
  const CHART: ChartConfig = { type: 'bar', data: [{ MONTH: 'Jan', ARR: 1 }], xAxis: 'MONTH', yAxis: 'ARR', title: 'ARR' };

  async function artifact(connectionId: string | null) {
    const [a] = await db.insert(artifacts).values({ sessionId, type: 'chart', data: CHART, query: 'SELECT month, arr FROM t', connectionId }).returning({ id: artifacts.id });
    return a.id;
  }
  async function rerun(artifactId: string) {
    const res = await POST(
      new NextRequest(`http://localhost/api/sessions/${sessionId}/artifacts/${artifactId}/query`, { method: 'POST', body: JSON.stringify({ sql: 'SELECT month, arr FROM t WHERE 1 = 1' }) }),
      { params: Promise.resolve({ id: sessionId, artifactId }) },
    );
    expect(res.status).toBe(200);
    const [row] = await db.select({ connectionId: artifacts.connectionId, query: artifacts.query }).from(artifacts).where(eq(artifacts.id, artifactId));
    return row;
  }

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `artifact-rerun-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = p.id;
    const [o] = await db.insert(organizations).values({ slug: `artifact-rerun-${crypto.randomUUID()}`, name: 'Artifact re-run test org' }).returning({ id: organizations.id });
    scope.orgId = o.id;
    const [s] = await db.insert(sessions).values({ orgId: o.id, userId: p.id }).returning({ id: sessions.id });
    sessionId = s.id;
  });

  afterAll(async () => {
    // Cascades to the session and its artifacts.
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    if (scope.orgId) await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    await getPool().end();
    await getLockPool().end();
  });

  it('records the connection an artifact with none ran on', async () => {
    expect(await rerun(await artifact(null))).toEqual({ connectionId: 'warehouse', query: 'SELECT month, arr FROM t WHERE 1 = 1' });
  });

  it('keeps the connection an artifact has', async () => {
    expect((await rerun(await artifact('finance'))).connectionId).toBe('finance');
  });

  it('keeps a connection recorded while the query ran', async () => {
    const id = await artifact(null);
    duringQuery.run = async () => {
      await db.update(artifacts).set({ connectionId: 'sales' }).where(eq(artifacts.id, id));
    };
    try {
      expect((await rerun(id)).connectionId).toBe('sales');
    } finally {
      duringQuery.run = async () => {};
    }
  });

  it('runs on the outgoing default when a save moves the default after the artifact was read', async () => {
    const { pinUnsetSavedSql } = await import('@/lib/warehouse/pin-unset-saved-sql');
    const id = await artifact(null);
    // The save commits between the route's read of the artifact and its read of the default.
    warehouse.beforeDefault = async () => {
      await db.transaction((tx) => pinUnsetSavedSql(tx, scope.orgId, 'finance'));
      warehouse.defaultId = 'app_db';
    };
    duringQuery.ranOn = [];
    try {
      expect((await rerun(id)).connectionId).toBe('finance');
      expect(duringQuery.ranOn).toEqual(['finance']);
    } finally {
      warehouse.beforeDefault = async () => {};
      warehouse.defaultId = 'warehouse';
    }
  });
});
