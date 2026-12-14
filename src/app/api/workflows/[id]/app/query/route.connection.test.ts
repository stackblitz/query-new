import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { NextRequest } from 'next/server';
import type { AppQueries } from '@/lib/workflow-app/types';

/**
 * POST /api/workflows/[id]/app/query on the query's saved connection
 * (W.8): a stored connectionId must be an enabled connection of the workflow's
 * org, then resolves by id; a removed or disabled one fails naming it, before
 * any warehouse is resolved. An entry without one resolves the default, as
 * before. The DB, auth and execution are mocked; the connection check's error
 * class is real (connection.db.test.ts runs the check on stored config).
 */

const USER_ID = '33333333-3333-4333-8333-333333333333';
const OWNER_ID = '44444444-4444-4444-8444-444444444444';
const WORKFLOW_ID = '55555555-5555-4555-8555-555555555555';

let appQueries: AppQueries = {};

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [{ appQueries, userId: OWNER_ID }] }) }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: USER_ID, email: 'test@example.com' }) }));

const runBoundAppQuery = vi.fn(async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false }));
vi.mock('@/lib/agent/tools/workflow-app', () => ({ getWorkflowRole: async () => 'viewer', runBoundAppQuery }));

const resolveWarehouse = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<object | null>>(async () => ({})));
const resolveConnectionId = vi.hoisted(() => vi.fn<(orgId: string, connectionId?: string) => Promise<string>>(async (_orgId, id) => id ?? 'warehouse'));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake/resolve')>()),
  resolveWarehouse,
  resolveConnectionId,
}));

const { WarehouseConnectionError } = await import('@/lib/warehouse/adapters/snowflake/resolve');
// The connection's dialect, as the route reads it from the config before any session opens.
const savedSqlDialect = vi.hoisted(() => vi.fn(async (_orgId: string, _id?: string | null): Promise<string> => 'snowflake'));
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()), savedSqlDialect }));
const { POST } = await import('./route');

const CTX = { purpose: 'workflow-app', orgId: SINGLE_ORG_ID, requesterId: USER_ID, ownerId: OWNER_ID };

async function post(name: string) {
  const res = await POST(
    new NextRequest(`http://localhost/api/workflows/${WORKFLOW_ID}/app/query`, { method: 'POST', body: JSON.stringify({ name }) }),
    { params: Promise.resolve({ id: WORKFLOW_ID }) },
  );
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  appQueries = {};
  runBoundAppQuery.mockClear();
  resolveWarehouse.mockReset();
  // As connectWarehouse: fills in the id it selected, the default's when none is asked for.
  resolveWarehouse.mockImplementation(async (_ctx, id, chosen) => {
    if (chosen) (chosen as { id?: string }).id = (id as string | undefined) ?? 'warehouse';
    return {};
  });
  resolveConnectionId.mockClear();
});

describe('POST /api/workflows/[id]/app/query on the saved connection', () => {
  it("resolves the query's connection by id, after checking it is one of the org's", async () => {
    appQueries = { q: { sql: 'SELECT 1', connectionId: 'sales' } };
    expect(await post('q')).toEqual({ status: 200, body: { columns: ['N'], rows: [{ N: 1 }], truncated: false } });

    expect(resolveConnectionId).toHaveBeenCalledWith(SINGLE_ORG_ID, 'sales');
    expect(resolveWarehouse).toHaveBeenCalledWith(CTX, 'sales', expect.anything(), expect.anything());
    expect(runBoundAppQuery).toHaveBeenCalledTimes(1);
    // In history on that connection.
    expect(runBoundAppQuery).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Number), expect.objectContaining({ connectionId: 'sales' }), expect.anything());
  });

  it('fails a removed or disabled connection naming it, before resolving a warehouse', async () => {
    for (const message of ['Warehouse connection: no connection "gone"', 'Warehouse connection: connection "gone" is disabled']) {
      resolveConnectionId.mockRejectedValueOnce(new WarehouseConnectionError(message));
      appQueries = { q: { sql: 'SELECT 1', connectionId: 'gone' } };
      expect(await post('q')).toEqual({ status: 503, body: { error: message } });
    }
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it('names the connection when it resolves no warehouse', async () => {
    appQueries = { q: { sql: 'SELECT 1', connectionId: 'sales' } };
    resolveWarehouse.mockImplementation(async () => null);
    expect(await post('q')).toEqual({ status: 503, body: { error: 'The connection "sales" this query runs on is not available' } });
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it('runs a query saved without a connection (an older build) on the default, as before', async () => {
    appQueries = { q: { sql: 'SELECT 1' } };
    expect((await post('q')).status).toBe(200);

    expect(resolveConnectionId).not.toHaveBeenCalled();
    expect(resolveWarehouse.mock.calls).toEqual([[CTX, undefined, { id: 'warehouse' }, expect.anything()]]);
    // In history on the connection the default resolved to, not null.
    expect(runBoundAppQuery).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.any(Number), expect.objectContaining({ connectionId: 'warehouse' }), expect.anything());
  });
});
