import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppQueries } from '@/lib/workflow-app/types';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: 'u-1', email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// The workflow row and the connection check are real (stored config); no Snowflake behind them.
const runBoundAppQuery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/tools/workflow-app', () => ({ getWorkflowRole: async () => 'viewer', runBoundAppQuery }));
const resolveWarehouse = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake/resolve')>()),
  resolveWarehouse,
}));

/**
 * POST /api/workflows/[id]/app/query's connection check (W.8)
 * against a real, migrated Postgres, through the real config store: a saved
 * query's connection must be an enabled connection of the workflow's org.
 * Another org's connection, an unknown or a disabled one fails naming it,
 * before any warehouse is resolved. Runs only with
 * WORKFLOW_APP_CONNECTION_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.WORKFLOW_APP_CONNECTION_DB_TESTS === '1')('the workflow app query connection check against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { auditEvents, orgConfigVersions, organizations, profiles, workflows } = await import('@/lib/db/schema');
  const { seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { pinUnsetSavedSql } = await import('@/lib/warehouse/pin-unset-saved-sql');
  const { POST } = await import('./route');

  const orgs: string[] = [];
  const ACTOR = 'workflow-app-connection-db-test@example.test';
  const settings = `    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: ANALYTICS
    schema: MARTS
    auth: { mode: pat, secretRef: secret:WORKFLOW_APP_CONNECTION_PAT }
`;
  const entry = (id: string, extra: string) =>
    `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: The ${id} marts.\n${extra}${settings}`;
  const queries: AppQueries = Object.fromEntries(
    [undefined, 'finance', 'sales', 'archive', 'warehouse'].map((id) => [id ?? 'none', { sql: 'SELECT 1', ...(id && { connectionId: id }) }]),
  );

  let ownerId: string;

  async function org(orgYaml?: string): Promise<{ orgId: string; workflowId: string }> {
    const [o] = await db.insert(organizations).values({ slug: `workflow-app-conn-${crypto.randomUUID()}`, name: 'Workflow app connection test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    if (orgYaml) await seedOrgConfigIfEmpty(o.id, { orgYaml, actor: ACTOR });
    const [w] = await db.insert(workflows).values({ orgId: o.id, userId: ownerId, name: 'app', systemPrompt: 'p', appQueries: queries }).returning({ id: workflows.id });
    return { orgId: o.id, workflowId: w.id };
  }

  async function post({ orgId, workflowId }: { orgId: string; workflowId: string }, name: string) {
    scope.orgId = orgId;
    const res = await POST(
      new NextRequest(`http://localhost/api/workflows/${workflowId}/app/query`, { method: 'POST', body: JSON.stringify({ name }) }),
      { params: Promise.resolve({ id: workflowId }) },
    );
    return { status: res.status, error: ((await res.json().catch(() => ({}))) as { error?: string }).error };
  }

  let multi: { orgId: string; workflowId: string };
  let legacy: { orgId: string; workflowId: string };
  let unset: { orgId: string; workflowId: string };

  beforeAll(async () => {
    const [p] = await db.insert(profiles).values({ email: `workflow-app-conn-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    ownerId = p.id;
    multi = await org(`connections:\n${entry('finance', '    default: true\n')}${entry('sales', '    default: false\n')}${entry('archive', '    default: false\n    enabled: false\n')}`);
    legacy = await org(`warehouse:\n  type: snowflake\n${settings.replace(/^ {2}/gm, '')}`);
    unset = await org();
  });

  beforeEach(() => resolveWarehouse.mockClear());

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(workflows).where(inArray(workflows.orgId, orgs));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    if (ownerId) await db.delete(profiles).where(inArray(profiles.id, [ownerId]));
    await getPool().end();
    await getLockPool().end();
  });

  it("resolves an enabled connection of the workflow's org by its id", async () => {
    // 503 naming it: the stand-in resolves no warehouse; the check passed.
    expect(await post(multi, 'sales')).toEqual({ status: 503, error: 'The connection "sales" this query runs on is not available' });
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'workflow-app', orgId: multi.orgId, requesterId: 'u-1', ownerId }, 'sales', {}, { deadline: expect.anything() });
    // A backfilled entry: 'warehouse' is the legacy section, and with nothing stored the env fallback.
    expect((await post(legacy, 'warehouse')).error).toBe('The connection "warehouse" this query runs on is not available');
    expect((await post(unset, 'warehouse')).error).toBe('The connection "warehouse" this query runs on is not available');
    expect(resolveWarehouse).toHaveBeenCalledTimes(3);
  });

  it("fails another org's connection, an unknown and a disabled one naming it, before resolving a warehouse", async () => {
    expect(await post(legacy, 'finance')).toEqual({ status: 503, error: 'Warehouse connection: no connection "finance"' });
    expect(await post(unset, 'sales')).toEqual({ status: 503, error: 'Warehouse connection: no connection "sales"' });
    expect(await post(multi, 'warehouse')).toEqual({ status: 503, error: 'Warehouse connection: no connection "warehouse"' });
    expect(await post(multi, 'archive')).toEqual({ status: 503, error: 'Warehouse connection: connection "archive" is disabled' });
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it("does not run another org's workflow", async () => {
    expect(await post({ orgId: multi.orgId, workflowId: legacy.workflowId }, 'none')).toEqual({ status: 404, error: 'No saved query named "none"' });
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('without a saved connection, resolves the default as before', async () => {
    // The mock resolves null without picking a default, so the message doesn't name an engine.
    expect((await post(multi, 'none')).error).toBe("The org's default connection this query runs on is not available");
    expect(resolveWarehouse.mock.calls).toEqual([[{ purpose: 'workflow-app', orgId: multi.orgId, requesterId: 'u-1', ownerId }, undefined, {}, { deadline: expect.anything() }]]);
  });

  // A save that moves the default while the request resolves it pins the unset query (pinUnsetSavedSql, in the save's transaction).
  it('runs an unset query on the connection a save pinned it to after the workflow was read', async () => {
    const moved = await org(`connections:\n${entry('finance', '    default: true\n')}${entry('sales', '    default: false\n')}`);
    resolveWarehouse.mockImplementationOnce(async () => {
      await db.transaction((tx) => pinUnsetSavedSql(tx, moved.orgId, 'finance'));
      return null;
    });
    expect(await post(moved, 'none')).toEqual({ status: 503, error: 'The connection "finance" this query runs on is not available' });
    expect(resolveWarehouse.mock.calls.map((c) => c[1])).toEqual([undefined, 'finance']);
  });
});
