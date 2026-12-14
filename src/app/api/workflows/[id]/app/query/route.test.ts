import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { NextRequest } from 'next/server';
import type { AppQueries } from '@/lib/workflow-app/types';
import { QUERY_DEADLINES_MS, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { slowQueries } from '@/lib/warehouse/__fixtures__/slow-query';

/**
 * POST /api/workflows/[id]/app/query: SQL and params are bound and checked by
 * the read-only guard before a Snowflake connection is resolved.
 * The DB, auth, connection and execution are mocked; bindAppQuery is real.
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

const getAuthenticatedUser = vi.fn<() => Promise<{ id: string; email: string } | null>>(
  async () => ({ id: USER_ID, email: 'test@example.com' }),
);
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser }));

const runBoundAppQuery = vi.fn(async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false }));
const getWorkflowRole = vi.fn<() => Promise<string | null>>(async () => 'viewer');
vi.mock('@/lib/agent/tools/workflow-app', () => ({ getWorkflowRole, runBoundAppQuery }));

const resolveWarehouse = vi.fn<() => Promise<object | null>>(async () => ({}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));

// The connection's dialect, as the route reads it from the config before any session opens.
const savedSqlDialect = vi.hoisted(() => vi.fn(async (_orgId: string, _id?: string | null): Promise<string> => 'snowflake'));
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()), savedSqlDialect }));
const { POST } = await import('./route');
const { bindAppQuery } = await import('@/lib/workflow-app/queries');

function post(body: unknown, signal?: AbortSignal) {
  const req = new NextRequest(`http://localhost/api/workflows/${WORKFLOW_ID}/app/query`, {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
  return POST(req, { params: Promise.resolve({ id: WORKFLOW_ID }) });
}

beforeEach(() => {
  appQueries = {};
  runBoundAppQuery.mockClear();
  resolveWarehouse.mockClear();
  resolveWarehouse.mockImplementation(async () => ({}));
  getAuthenticatedUser.mockImplementation(async () => ({ id: USER_ID, email: 'test@example.com' }));
  getWorkflowRole.mockImplementation(async () => 'viewer');
});

describe('POST /api/workflows/[id]/app/query', () => {
  it('returns 401 when unauthenticated, before checking the SQL', async () => {
    appQueries = { wipe: { sql: 'DELETE FROM t' } };
    getAuthenticatedUser.mockImplementation(async () => null);
    const res = await post({ name: 'wipe' });

    expect(res.status).toBe(401);
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('returns 404 without workflow access, before checking the SQL', async () => {
    appQueries = { wipe: { sql: 'DELETE FROM t' } };
    getWorkflowRole.mockImplementation(async () => null);
    const res = await post({ name: 'wipe' });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('treats an Object.prototype name like "constructor" as an unknown query', async () => {
    appQueries = { q: { sql: 'SELECT 1' } };
    const unknown = await post({ name: 'missing' });
    const proto = await post({ name: 'constructor' });

    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'No saved query named "missing"' });
    expect(proto.status).toBe(404);
    expect(await proto.json()).toEqual({ error: 'No saved query named "constructor"' });
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it('rejects non-read-only SQL with 400 before resolving a Snowflake connection', async () => {
    appQueries = { wipe: { sql: 'DELETE FROM t' } };
    const res = await post({ name: 'wipe' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only read-only queries are allowed' });
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it("checks the SQL by the rules of its connection, read from the config before any session opens", async () => {
    appQueries = { path: { sql: "SELECT payload->>'id' AS id FROM t", connectionId: 'finance' } };
    const res = await post({ name: 'path' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only read-only queries are allowed' });
    expect(savedSqlDialect).toHaveBeenCalledWith(SINGLE_ORG_ID, 'finance');
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('binds again by Snowflake\'s rules when the connection resolves to Snowflake after the config named another engine', async () => {
    // The default moved to Snowflake between the config read and the login.
    savedSqlDialect.mockResolvedValueOnce('postgres');
    appQueries = { path: { sql: "SELECT payload->>'id' AS id FROM t" } };
    const res = await post({ name: 'path' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only read-only queries are allowed' });
    expect(resolveWarehouse).toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it("runs Snowflake's binding, not the other engine's, when the connection resolves to Snowflake after the config named another engine", async () => {
    savedSqlDialect.mockResolvedValueOnce('postgres');
    const q = { sql: 'SELECT * FROM t WHERE n = :n', params: { n: { type: 'number' as const } } };
    appQueries = { q };
    const res = await post({ name: 'q', params: { n: 7 } });

    expect(res.status).toBe(200);
    const [, bound] = runBoundAppQuery.mock.calls[0] as unknown as [unknown, { sql: string; binds: unknown[] }];
    expect(bound).toEqual(bindAppQuery(q, { n: 7 }));
    expect(bound.sql).not.toContain('$1');
  });

  it('rejects an undeclared param with 400 before resolving a Snowflake connection', async () => {
    appQueries = { q: { sql: 'SELECT 1' } };
    const res = await post({ name: 'q', params: { evil: 1 } });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Unknown param "evil"/);
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it("runs the bound SQL on the warehouse resolved for the viewer, on the workflow owner's behalf", async () => {
    appQueries = { q: { sql: 'SELECT * FROM t WHERE n = :n', params: { n: { type: 'number' } } } };
    const res = await post({ name: 'q', params: { n: 7 } });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ columns: ['N'], rows: [{ N: 1 }], truncated: false });
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'workflow-app', orgId: SINGLE_ORG_ID, requesterId: USER_ID, ownerId: OWNER_ID }, undefined, expect.anything(), { deadline: { timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) } });
    expect(runBoundAppQuery).toHaveBeenCalledTimes(1);
    const [, bound] = runBoundAppQuery.mock.calls[0] as unknown as [unknown, { sql: string; binds: unknown[] }];
    expect(bound.sql).not.toContain(':n');
    expect(bound.binds).toEqual([7]);
  });

  it('returns 503 for valid SQL when Snowflake is not configured', async () => {
    appQueries = { q: { sql: 'SELECT 1' } };
    resolveWarehouse.mockImplementation(async () => null);
    const res = await post({ name: 'q' });

    expect(res.status).toBe(503);
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it("returns 429 with the limit's message when the org is over a warehouse limit", async () => {
    const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
    appQueries = { q: { sql: 'SELECT 1' } };
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    runBoundAppQuery.mockRejectedValueOnce(new WarehouseLimitError('warehouseQueriesPerHour', message));
    const res = await post({ name: 'q' });

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: message });
  });
});

// A driver's text can name hosts and tables, or quote the app's SQL, which its viewers aren't meant to see.
describe('POST /api/workflows/[id]/app/query: a failed query', () => {
  const GENERIC = 'The warehouse could not run the query. Try again later.';
  const sqlError = () =>
    new Error("Query execution failed: SQL compilation error: invalid identifier 'ZZ_SECRET_COLUMN'", { cause: { sqlState: '42000', code: '000904' } });
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    appQueries = { q: { sql: 'SELECT 1' } };
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    runBoundAppQuery.mockReset().mockImplementation(async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false }));
  });

  it.each([
    // A pooled session's login that expires mid-query: the only auth failure that reaches the query.
    ['a Snowflake session', new Error('Query execution failed: Authentication token has expired for ZZ_SECRET_USER.', { cause: { sqlState: '08001', code: '390114' } }), 'SQLSTATE 08001'],
    ['a Snowflake warehouse', new Error("Query execution failed: Warehouse 'ZZ_SECRET_WH' is suspended.", { cause: { sqlState: '57P03', code: '000606' } }), 'SQLSTATE 57P03'],
    ['a Postgres login', new Error('Could not sign in: password authentication failed for user "svc" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }), 'code 28P01'],
    ['a Postgres network', new Error('Query execution failed: connect ECONNREFUSED ZZ_SECRET_HOST:5432', { cause: { code: 'ECONNREFUSED' } }), 'code ECONNREFUSED'],
    // Another engine's SQL error on this Snowflake route: Snowflake's rule doesn't know its shape, so it fails closed.
    ['MySQL SQL', new Error("Query execution failed: Unknown database 'ZZ_SECRET_DB'", { cause: { errno: 1049, sqlState: '42000', code: 'ER_BAD_DB_ERROR' } }), 'SQLSTATE 42000'],
    ['Postgres SQL', new Error('Query execution failed: relation "zz_secret_t" does not exist', { cause: { code: '42P01' } }), 'code 42P01'],
  ])('answers a failed %s with a generic 502, to an editor too, and logs its code', async (_, error, code) => {
    for (const role of ['viewer', 'editor', 'owner']) {
      getWorkflowRole.mockImplementation(async () => role);
      errorSpy.mockClear();
      runBoundAppQuery.mockRejectedValueOnce(error);
      const res = await post({ name: 'q' });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: GENERIC });
      expect(errorSpy).toHaveBeenCalledWith(`[workflows/app/query] Query failed (user ${USER_ID}, workflow ${WORKFLOW_ID}, query "q"): ${code}`);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
    }
  });

  it("shows the SQL's own error to the app's editors only", async () => {
    for (const role of ['editor', 'owner']) {
      getWorkflowRole.mockImplementation(async () => role);
      runBoundAppQuery.mockRejectedValueOnce(sqlError());
      const res = await post({ name: 'q' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: sqlError().message });
    }

    getWorkflowRole.mockImplementation(async () => 'viewer');
    runBoundAppQuery.mockRejectedValueOnce(sqlError());
    const res = await post({ name: 'q' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'The query failed. Someone who can edit it can see why.' });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
  });

  it("shows an editor the SQL's error without the account, host or path it names", async () => {
    getWorkflowRole.mockImplementation(async () => 'editor');
    runBoundAppQuery.mockRejectedValueOnce(
      new Error("Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'", { cause: { sqlState: '42501', code: '003001' } }),
    );
    const res = await post({ name: 'q' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'" });
  });

  it("shows an editor a mistyped schema's error (02000), and hides it from a viewer", async () => {
    const error = () => new Error("Query execution failed: SQL compilation error: Schema 'ANALYTICS.TYPO' does not exist or not authorized.", { cause: { sqlState: '02000', code: '002003' } });
    getWorkflowRole.mockImplementation(async () => 'editor');
    runBoundAppQuery.mockRejectedValueOnce(error());
    let res = await post({ name: 'q' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: error().message });

    getWorkflowRole.mockImplementation(async () => 'viewer');
    runBoundAppQuery.mockRejectedValueOnce(error());
    res = await post({ name: 'q' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'The query failed. Someone who can edit it can see why.' });
  });

  // The pooled login is resolveWarehouse's, which logs the SDK's code and resolves null (resolve.test.ts).
  it('answers a failed login with the fixed 503 and runs nothing', async () => {
    // As connectWarehouse: the Snowflake default is picked before its login fails.
    resolveWarehouse.mockImplementation(async (_ctx?: unknown, _id?: string, chosen?: { id?: string; type?: string }) => {
      if (chosen) Object.assign(chosen, { id: 'warehouse', type: 'snowflake' });
      return null;
    });
    const res = await post({ name: 'q' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Snowflake is not configured' });
    expect(runBoundAppQuery).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // As before the one-time pin: the default of another engine is refused before it is picked.
  it("doesn't say Snowflake when no default was picked", async () => {
    resolveWarehouse.mockImplementation(async () => null);
    const res = await post({ name: 'q' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "The org's default connection this query runs on is not available" });
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });
});

// An app's query is cancelled on the warehouse, not left running there.
describe('POST /api/workflows/[id]/app/query: a slow query', () => {
  afterEach(() => {
    vi.useRealTimers();
    runBoundAppQuery.mockReset().mockImplementation(async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false }));
  });

  function slowApp() {
    const slow = slowQueries();
    (runBoundAppQuery as unknown as { mockImplementation(fn: (...args: unknown[]) => Promise<never>): void }).mockImplementation((...args) =>
      slow.run(args[4] as QueryDeadline | undefined),
    );
    appQueries = { q: { sql: 'SELECT 1' } };
    return slow;
  }

  it('is cancelled when the app page goes away (the request is dropped)', async () => {
    const slow = slowApp();
    const client = new AbortController();
    const response = post({ name: 'q' }, client.signal);
    await vi.waitFor(() => expect(slow.state.inFlight).toBe(1));
    client.abort();
    await response;
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['aborted'] });
  });

  it("is cancelled at its deadline, inside the route's maxDuration", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { maxDuration } = await import('./route');
    const slow = slowApp();
    const response = post({ name: 'q' });
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['workflow-app']);
    const res = await response;
    expect(res.status).toBe(504);
    expect((await res.json()).error).toBe('Query timed out after 110s. Narrow the query and try again.');
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['timeout'] });
    expect(QUERY_DEADLINES_MS['workflow-app']).toBeLessThan(maxDuration * 1000);
  });
});
