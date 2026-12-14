import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';

/**
 * POST /api/sessions/[id]/artifacts/[artifactId]/query for an artifact whose SQL
 * ran on a connection of another engine than Snowflake: the edited
 * SQL re-runs there as run_sql runs it (executeQuerySnowflake on the adapter's
 * client, the artifact's row cap, the route's deadline, the org's host policy),
 * and the client is closed. The DB, session access and the adapter are mocked.
 */

const ARTIFACT = {
  id: 'a1',
  sessionId: 's1',
  messageId: 'm1',
  type: 'chart',
  title: 'Signups',
  data: { type: 'bar', data: [{ day: 'Mon', n: 1 }], xAxis: 'day', yAxis: 'n', title: 'Signups' },
  query: 'SELECT day, n FROM signups',
  queryParams: { limit: 200 },
  connectionId: 'app_db',
  createdAt: new Date('2026-01-15T12:00:00Z'),
};
// Rows for the next selects, in order; then the artifact.
const selects: unknown[][] = [];
vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      const c: Record<string, unknown> = { from: () => c, where: () => c, then: (resolve: (v: unknown) => unknown) => Promise.resolve(selects.shift() ?? [ARTIFACT]).then(resolve) };
      return c;
    },
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: () => ({ returning: async () => [{ ...ARTIFACT, ...values }] }) }) }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: 'u', email: 'u@example.com' })) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
vi.mock('@/lib/sessions/access', () => ({
  getSessionAccess: async () => ({ ownerId: 'owner', viewAccess: 'private', editAccess: 'private', title: 'T', role: 'owner', canView: true }),
}));
// 'app_db' is Postgres: no Snowflake login, as connectWarehouse reports it.
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string; type?: string }) => {
    if (chosen) Object.assign(chosen, { id, type: 'postgres' });
    return null;
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
const executeQuerySnowflake = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/tools/snowflake', () => ({ executeQuerySnowflake, QUERY_DEFAULT_LIMIT: 500 }));
const client = vi.hoisted(() => ({ runQuery: vi.fn(), close: vi.fn(async () => {}) }));
const connect = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => client));
// As the Postgres adapter reads it: the driver's SQLSTATE, on the wrapped error's cause.
const isInputError = vi.hoisted(() => vi.fn((error: unknown) => (error as { cause?: { code?: string } }).cause?.code === '42P01'));
vi.mock('@/lib/warehouse/connections', () => ({
  getConnection: async (_orgId: string, id: string) => ({ id, type: 'postgres', settings: {}, secrets: {}, adapter: { connect, isInputError } }),
}));

// The connection's dialect, as the route reads it from the config before any session opens.
const savedSqlDialect = vi.hoisted(() => vi.fn(async (_orgId: string, _id?: string | null): Promise<string> => 'postgres'));
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()), savedSqlDialect }));
const { POST } = await import('./route');

const NEW_SQL = "SELECT day, n FROM signups WHERE plan = 'pro'";
const run = () =>
  POST(new NextRequest('http://localhost/api/sessions/s1/artifacts/a1/query', { method: 'POST', body: JSON.stringify({ sql: NEW_SQL }) }), {
    params: Promise.resolve({ id: 's1', artifactId: 'a1' }),
  });

beforeEach(() => {
  selects.length = 0;
  resolveWarehouse.mockClear();
  connect.mockClear();
  client.close.mockClear();
  executeQuerySnowflake.mockReset().mockResolvedValue({ raw: { columns: ['day', 'n'], rows: [{ day: 'Tue', n: 2 }], row_count: 1, execution_time_ms: 4 }, model: {} });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
afterEach(() => vi.restoreAllMocks());

describe('the artifact query route on another engine', () => {
  it("re-runs the edited SQL on the artifact's connection through its adapter, as run_sql does", async () => {
    const res = await run();

    expect(res.status).toBe(200);
    expect(resolveWarehouse).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'artifact-query' }), 'app_db', expect.anything(), expect.anything());
    expect(connect.mock.calls[0][2]).toEqual({ hostPolicy: { allowPrivate: expect.any(Boolean) } });
    expect(executeQuerySnowflake).toHaveBeenCalledWith(
      client,
      { sql: NEW_SQL, limit: 200 },
      expect.objectContaining({ purpose: 'artifact-query', sessionId: 's1', connectionId: 'app_db' }),
      { timeoutMs: expect.closeTo(QUERY_DEADLINES_MS['artifact-query'], -3), signal: expect.any(AbortSignal) },
    );
    expect((await res.json()).artifact.data.data).toEqual([{ day: 'Tue', n: 2 }]);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("runs SQL that is valid on Postgres but that Snowflake's lexer refuses, checked by Postgres's rules", async () => {
    const sql = "SELECT payload->>'id' AS id FROM signups";
    const res = await POST(new NextRequest('http://localhost/api/sessions/s1/artifacts/a1/query', { method: 'POST', body: JSON.stringify({ sql }) }), {
      params: Promise.resolve({ id: 's1', artifactId: 'a1' }),
    });
    expect(res.status).toBe(200);
    expect(savedSqlDialect).toHaveBeenCalledWith('org-1', 'app_db');
    expect(executeQuerySnowflake).toHaveBeenCalledWith(client, { sql, limit: 200 }, expect.anything(), expect.anything());
    // A write is still refused by those rules, before any session opens.
    const write = await POST(new NextRequest('http://localhost/api/sessions/s1/artifacts/a1/query', { method: 'POST', body: JSON.stringify({ sql: 'DELETE FROM signups' }) }), {
      params: Promise.resolve({ id: 's1', artifactId: 'a1' }),
    });
    expect(write.status).toBe(400);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  // The adapter's rule says which failures are the SQL's; any other driver text stays out of the response.
  it("is a 400 with the engine's message when the adapter says the SQL failed, a generic 502 otherwise, and closes the client", async () => {
    executeQuerySnowflake.mockRejectedValueOnce(new Error('Query execution failed: relation "signups" does not exist', { cause: { code: '42P01' } }));
    const bad = await run();
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('Query execution failed: relation "signups" does not exist');
    expect(client.close).toHaveBeenCalledTimes(1);

    executeQuerySnowflake.mockRejectedValueOnce(new Error('relation "signups" does not exist'));
    const plain = await run();
    expect(plain.status).toBe(502);
    expect(await plain.json()).toEqual({ error: 'The warehouse could not run the query. Try again later.' });
    expect(client.close).toHaveBeenCalledTimes(2);
  });

  it('answers a failed login during the query with a generic 502 and logs its code, not its text', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    executeQuerySnowflake.mockRejectedValueOnce(
      new Error('Query execution failed: password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }),
    );
    const res = await run();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'The warehouse could not run the query. Try again later.' });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect((errorLog.mock.calls[0][0] as string).endsWith('): code 28P01')).toBe(true);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ZZ_SECRET');
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("logs a failed connect's code, not its text", async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    connect.mockRejectedValueOnce(new Error('password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }));
    expect((await run()).status).toBe(503);
    expect(errorLog).toHaveBeenCalledExactlyOnceWith('[artifacts/query] Could not connect to "app_db": code 28P01');
  });

  it("is a 503 naming the connection when the adapter can't connect", async () => {
    connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const res = await run();
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('The connection "app_db" this artifact\'s SQL runs on is not available');
    expect(executeQuerySnowflake).not.toHaveBeenCalled();
  });

  // A save that moves the default pins the unset artifact to the outgoing one; read again after resolving the default.
  it('runs on the connection a save pinned the artifact to after it was read, not the default it resolved', async () => {
    selects.push([{ ...ARTIFACT, connectionId: null }], [{ connectionId: 'finance' }]);
    const res = await run();
    expect(res.status).toBe(200);
    expect(resolveWarehouse.mock.calls.map((c) => c[1])).toEqual([undefined, 'finance']);
    expect(executeQuerySnowflake).toHaveBeenCalledWith(client, expect.anything(), expect.objectContaining({ connectionId: 'finance' }), expect.anything());
  });

  it("is a 503 naming the default when the artifact records no connection and the default can't connect", async () => {
    ARTIFACT.connectionId = null as unknown as string;
    try {
      resolveWarehouse.mockImplementationOnce(async (_ctx, _id, chosen) => {
        if (chosen) Object.assign(chosen, { id: 'app_db', type: 'postgres' });
        return null;
      });
      connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      const res = await run();
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe('The connection "app_db" this artifact\'s SQL runs on is not available');
    } finally {
      ARTIFACT.connectionId = 'app_db';
    }
  });
});
