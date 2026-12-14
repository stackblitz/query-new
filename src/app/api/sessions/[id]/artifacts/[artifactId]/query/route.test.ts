import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SessionAccess } from '@/lib/sessions/access';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { slowQueries } from '@/lib/warehouse/__fixtures__/slow-query';

/**
 * POST /api/sessions/[id]/artifacts/[artifactId]/query: run edited SQL for a
 * chat artifact and save it. The DB, session access, the warehouse and the
 * query itself are mocked; the read-only check is the real one.
 */

let currentUser: { id: string; email: string } | null = { id: 'u', email: 'u@example.com' };
const selects: unknown[][] = [];
const updates: Record<string, unknown>[] = [];
let updateReturns = true;
const dialect = new PgDialect();
/** An update's values, with any SQL expression as the statement and parameters it renders to. */
const rendered = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v instanceof SQL ? (({ sql, params }) => ({ sql, params }))(dialect.sqlToQuery(v)) : v]));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => {
      const c: Record<string, unknown> = {
        from: () => c,
        where: () => c,
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(selects.shift() ?? []).then(resolve),
      };
      return c;
    },
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            updates.push(rendered(values));
            // As the database returns the row: the only SQL value is coalesce(connection_id, $1) on ARTIFACT's unset column, so $1.
            const stored = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v instanceof SQL ? dialect.sqlToQuery(v).params[0] : v]));
            return updateReturns ? [{ ...ARTIFACT, ...stored }] : [];
          },
        }),
      }),
    }),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
const getSessionAccess = vi.fn<() => Promise<SessionAccess | null>>();
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));
const resolveWarehouse = vi.fn();
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse }));
const executeQuerySnowflake = vi.fn();
vi.mock('@/lib/agent/tools/snowflake', () => ({ executeQuerySnowflake, QUERY_DEFAULT_LIMIT: 500 }));

// The connection's dialect, as the route reads it from the config before any session opens.
const savedSqlDialect = vi.hoisted(() => vi.fn(async (_orgId: string, _id?: string | null): Promise<string> => 'snowflake'));
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()), savedSqlDialect }));
const { POST } = await import('./route');
const { pooledSnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake');

const CONN = { id: 'conn' };
// As connectWarehouse: fills in the id it selected, the default's when none is asked for.
const selectConnection = async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
  if (chosen) chosen.id = id ?? 'warehouse';
  return CONN;
};
const CHART = { type: 'bar', data: [{ MONTH: 'Jan', ARR: 1 }], xAxis: 'MONTH', yAxis: 'ARR', title: 'ARR' };
const ARTIFACT = {
  id: 'a1',
  sessionId: 's1',
  messageId: 'm1',
  type: 'chart',
  title: 'ARR',
  data: CHART,
  query: 'SELECT month, arr FROM t',
  queryParams: { limit: 1000 },
  createdAt: new Date('2026-01-15T12:00:00Z'),
};
const NEW_SQL = 'SELECT month, arr FROM t WHERE plan = \'pro\'';

const access = (over: Partial<SessionAccess>): SessionAccess => ({
  ownerId: 'owner',
  viewAccess: 'private',
  editAccess: 'private',
  title: 'T',
  role: 'owner',
  canView: true,
  ...over,
});

function run(body: unknown, signal?: AbortSignal) {
  return POST(
    new NextRequest('http://localhost/api/sessions/s1/artifacts/a1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    }),
    { params: Promise.resolve({ id: 's1', artifactId: 'a1' }) },
  );
}

let infoSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  currentUser = { id: 'u', email: 'u@example.com' };
  selects.length = 0;
  updates.length = 0;
  updateReturns = true;
  getSessionAccess.mockReset().mockResolvedValue(access({}));
  resolveWarehouse.mockReset().mockImplementation(selectConnection);
  executeQuerySnowflake.mockReset().mockResolvedValue({
    raw: { columns: ['MONTH', 'ARR'], rows: [{ MONTH: 'Feb', ARR: 2 }], row_count: 1, execution_time_ms: 5 },
    model: {},
  });
  infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  infoSpy.mockRestore();
  errorSpy.mockRestore();
});

describe('POST /api/sessions/[id]/artifacts/[artifactId]/query', () => {
  it('401s without a user', async () => {
    currentUser = null;
    expect((await run({ sql: NEW_SQL })).status).toBe(401);
  });

  it('404s when the user may not view the session', async () => {
    getSessionAccess.mockResolvedValue(access({ role: null, canView: false }));
    expect((await run({ sql: NEW_SQL })).status).toBe(404);
    expect(getSessionAccess).toHaveBeenCalledWith('s1', 'u', 'org-1');
  });

  it('403s a viewer without edit rights and runs nothing', async () => {
    getSessionAccess.mockResolvedValue(access({ role: 'viewer' }));
    expect((await run({ sql: NEW_SQL })).status).toBe(403);
    expect(executeQuerySnowflake).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('403s someone who may only view a public session', async () => {
    getSessionAccess.mockResolvedValue(access({ role: null, viewAccess: 'org' }));
    expect((await run({ sql: NEW_SQL })).status).toBe(403);
  });

  it('400s without SQL', async () => {
    expect((await run({ sql: '   ' })).status).toBe(400);
  });

  it('400s SQL over the length cap without reading the artifact or the warehouse', async () => {
    selects.push([ARTIFACT]);
    const res = await run({ sql: `SELECT 1 ${'-'.repeat(100_000)}` });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('The query is too long');
    expect(selects).toHaveLength(1);
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('logs who ran which SQL, by digest, without the SQL text', async () => {
    selects.push([ARTIFACT]);
    await run({ sql: NEW_SQL });
    expect(infoSpy).toHaveBeenCalledTimes(1);
    const line = infoSpy.mock.calls[0][0] as string;
    expect(line).toMatch(/^\[artifacts\/query\] Ran \(user u, session s1, artifact a1, sql [0-9a-f]{12}\): 1 rows$/);
    expect(line).not.toContain('plan');
  });

  it("logs a failed query with who ran it and the warehouse's error code", async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockRejectedValue(new Error('Query execution failed: boom', { cause: { code: '100038' } }));
    await run({ sql: NEW_SQL });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]).toEqual([
      expect.stringMatching(/^\[artifacts\/query\] Query failed \(user u, session s1, artifact a1, sql [0-9a-f]{12}\): code 100038$/),
    ]);
  });

  it("logs a failed query's SQLSTATE rather than the SDK's code", async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockRejectedValue(
      new Error('Query execution failed: boom', { cause: { sqlState: '22018', code: '100038' } }),
    );
    await run({ sql: NEW_SQL });
    expect(errorSpy.mock.calls[0][0]).toMatch(/: SQLSTATE 22018$/);
  });

  it("keeps the warehouse's error message, which can echo the SQL's literals, out of the log", async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockRejectedValue(new Error("Numeric value 'ZZ_SECRET_LITERAL' is not recognized"));
    await run({ sql: NEW_SQL });
    expect(errorSpy.mock.calls[0][0]).toMatch(/: no code$/);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET_LITERAL');
  });

  it('404s an artifact that is not in this session', async () => {
    selects.push([]);
    expect((await run({ sql: NEW_SQL })).status).toBe(404);
  });

  it('400s an artifact that has no SQL', async () => {
    selects.push([{ ...ARTIFACT, query: null, queryParams: null }]);
    expect((await run({ sql: NEW_SQL })).status).toBe(400);
    expect(executeQuerySnowflake).not.toHaveBeenCalled();
  });

  it('refuses SQL that is not read-only before opening a warehouse connection', async () => {
    selects.push([ARTIFACT]);
    const res = await run({ sql: 'DELETE FROM t' });
    expect(res.status).toBe(400);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it("checks the SQL by the rules of the artifact's connection, read from the config before any session opens", async () => {
    // Postgres's ->> (a jsonb field as text) is Snowflake's statement-chaining flow operator.
    selects.push([{ ...ARTIFACT, connectionId: 'finance' }]);
    const res = await run({ sql: "SELECT payload->>'id' AS id FROM t" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only a single read-only SELECT statement can run' });
    expect(savedSqlDialect).toHaveBeenCalledWith('org-1', 'finance');
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('503s when no warehouse is configured', async () => {
    selects.push([ARTIFACT]);
    resolveWarehouse.mockResolvedValue(null);
    expect((await run({ sql: NEW_SQL })).status).toBe(503);
  });

  // The pooled login is resolveWarehouse's, which logs the SDK's code and resolves null (resolve.test.ts).
  it('answers a failed login with the fixed 503 and runs nothing', async () => {
    selects.push([ARTIFACT]);
    // As connectWarehouse: the Snowflake default is picked before its login fails.
    resolveWarehouse.mockImplementation(async (_ctx: unknown, _id?: string, chosen?: { id?: string; type?: string }) => {
      if (chosen) Object.assign(chosen, { id: 'warehouse', type: 'snowflake' });
      return null;
    });
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Snowflake is not configured' });
    expect(executeQuerySnowflake).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  // As before the one-time pin: the default of another engine is refused before it is picked.
  it("doesn't say Snowflake when no default was picked", async () => {
    selects.push([ARTIFACT]);
    resolveWarehouse.mockResolvedValue(null);
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "The org's default connection this artifact's SQL runs on is not available" });
    expect(executeQuerySnowflake).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it("runs on the warehouse the run-as policy picks for the session's owner", async () => {
    selects.push([ARTIFACT]);
    await run({ sql: NEW_SQL });
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'artifact-query', orgId: 'org-1', requesterId: 'u', ownerId: 'owner' }, undefined, expect.anything(), { deadline: { timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) } });
    // In history on the connection the default resolved to.
    expect(executeQuerySnowflake).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ connectionId: 'warehouse' }), expect.anything());
  });

  it("runs the trimmed SQL at the artifact's stored row cap", async () => {
    selects.push([ARTIFACT]);
    await run({ sql: `  ${NEW_SQL}\n` });
    expect(executeQuerySnowflake).toHaveBeenCalledWith(pooledSnowflakeClient(CONN as never), { sql: NEW_SQL, limit: 1000 }, expect.objectContaining({ orgId: 'org-1', userId: 'u', purpose: 'artifact-query' }), expect.anything());
  });

  it('runs at the default row cap when the artifact stored none', async () => {
    selects.push([{ ...ARTIFACT, queryParams: null }]);
    await run({ sql: NEW_SQL });
    expect(executeQuerySnowflake).toHaveBeenCalledWith(pooledSnowflakeClient(CONN as never), { sql: NEW_SQL, limit: 500 }, expect.anything(), expect.anything());
  });

  it('saves the SQL and its row cap with the fresh rows', async () => {
    selects.push([{ ...ARTIFACT, connectionId: 'warehouse' }]);
    await run({ sql: NEW_SQL });
    expect(updates).toEqual([{ data: { ...CHART, data: [{ MONTH: 'Feb', ARR: 2 }] }, query: NEW_SQL, queryParams: { limit: 1000 } }]);
  });

  // An artifact from before W.8 (no connection) records the default it ran on, so
  // a later default change can't move SQL the user just checked; one recorded meanwhile wins.
  it('records the connection an artifact with none ran on, unless one was recorded meanwhile', async () => {
    selects.push([{ ...ARTIFACT, connectionId: null }]);
    expect((await run({ sql: NEW_SQL })).status).toBe(200);
    expect(updates).toEqual([{
      data: { ...CHART, data: [{ MONTH: 'Feb', ARR: 2 }] },
      query: NEW_SQL,
      queryParams: { limit: 1000 },
      connectionId: { sql: 'coalesce("app"."artifacts"."connection_id", $1)', params: ['warehouse'] },
    }]);
  });

  it('returns the saved artifact and the row count', async () => {
    selects.push([ARTIFACT]);
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ row_count: 1 });
    expect(body).not.toHaveProperty('truncated');
    expect(body.artifact).toMatchObject({ id: 'a1', query: NEW_SQL, query_params: { limit: 1000 }, data: { data: [{ MONTH: 'Feb', ARR: 2 }] } });
    // The connection it ran on, now recorded, for the panel's badge.
    expect(body.artifact.connection_id).toBe('warehouse');
  });

  it('lets an editor who is not the owner run it', async () => {
    getSessionAccess.mockResolvedValue(access({ role: 'editor' }));
    selects.push([ARTIFACT]);
    expect((await run({ sql: NEW_SQL })).status).toBe(200);
  });

  it('reports a truncated result', async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockResolvedValue({
      raw: { columns: ['MONTH', 'ARR'], rows: [], row_count: 1000, execution_time_ms: 5, truncated: true },
      model: {},
    });
    expect(await (await run({ sql: NEW_SQL })).json()).toMatchObject({ row_count: 1000, truncated: true });
  });

  it("returns the warehouse's error for SQL that doesn't compile, and saves nothing", async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockRejectedValue(
      new Error("Query execution failed: SQL compilation error: invalid identifier 'ARRR'", { cause: { sqlState: '42000', code: '000904' } }),
    );
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Query execution failed: SQL compilation error: invalid identifier 'ARRR'");
    expect(updates).toEqual([]);
  });

  // A driver's text for a failure that isn't the SQL's can name hosts and tables, or quote the SQL.
  it.each([
    // A pooled session's login that expires mid-query: the only auth failure that reaches the query.
    ['a Snowflake session', new Error('Query execution failed: Authentication token has expired for ZZ_SECRET_USER.', { cause: { sqlState: '08001', code: '390114' } }), 'SQLSTATE 08001'],
    ['a Snowflake warehouse', new Error("Query execution failed: Warehouse 'ZZ_SECRET_WH' is suspended.", { cause: { sqlState: '57P03', code: '000606' } }), 'SQLSTATE 57P03'],
    ['a Postgres login', new Error('Could not sign in: password authentication failed for user "svc" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }), 'code 28P01'],
    ['a Postgres network', new Error('Query execution failed: connect ECONNREFUSED ZZ_SECRET_HOST:5432', { cause: { code: 'ECONNREFUSED' } }), 'code ECONNREFUSED'],
    // Another engine's SQL error on this Snowflake route: Snowflake's rule doesn't know its shape, so it fails closed.
    ['MySQL SQL', new Error("Query execution failed: Unknown database 'ZZ_SECRET_DB'", { cause: { errno: 1049, sqlState: '42000', code: 'ER_BAD_DB_ERROR' } }), 'SQLSTATE 42000'],
    ['Postgres SQL', new Error('Query execution failed: relation "zz_secret_t" does not exist', { cause: { code: '42P01' } }), 'code 42P01'],
  ])('answers a failed %s with a generic 502 and logs its code, saving nothing', async (_, error, code) => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockRejectedValue(error);
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'The warehouse could not run the query. Try again later.' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect((errorSpy.mock.calls[0][0] as string).endsWith(`): ${code}`)).toBe(true);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('ZZ_SECRET');
    expect(updates).toEqual([]);
  });

  it("shows the SQL's error without the account, host or path it names", async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockRejectedValue(
      new Error("Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'", { cause: { sqlState: '42501', code: '003001' } }),
    );
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'" });
  });

  it("returns the warehouse's error for a mistyped schema (02000), and saves nothing", async () => {
    selects.push([ARTIFACT]);
    const error = new Error("Query execution failed: SQL compilation error: Schema 'ANALYTICS.TYPO' does not exist or not authorized.", { cause: { sqlState: '02000', code: '002003' } });
    executeQuerySnowflake.mockRejectedValue(error);
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: error.message });
    expect(updates).toEqual([]);
  });

  it("answers a query refused by the org's warehouse limit with the limit's 429", async () => {
    const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
    selects.push([ARTIFACT]);
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    executeQuerySnowflake.mockRejectedValue(new WarehouseLimitError('warehouseQueriesPerHour', message));
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: message });
  });

  it('saves nothing when the result lacks a column the chart plots', async () => {
    selects.push([ARTIFACT]);
    executeQuerySnowflake.mockResolvedValue({
      raw: { columns: ['MONTH', 'REVENUE'], rows: [], row_count: 0, execution_time_ms: 5 },
      model: {},
    });
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('"ARR"');
    expect(updates).toEqual([]);
  });

  it('404s when the artifact was deleted while the query ran', async () => {
    selects.push([ARTIFACT]);
    updateReturns = false;
    expect((await run({ sql: NEW_SQL })).status).toBe(404);
  });

  // W.8: the artifact's SQL re-runs on the connection it ran on.
  it("runs on the artifact's connection, and names it when it can't be used", async () => {
    selects.push([{ ...ARTIFACT, connectionId: 'finance' }]);
    expect((await run({ sql: NEW_SQL })).status).toBe(200);
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'artifact-query', orgId: 'org-1', requesterId: 'u', ownerId: 'owner' }, 'finance', expect.anything(), expect.anything());
    expect(executeQuerySnowflake).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ connectionId: 'finance' }), expect.anything());
    expect(updates).toEqual([{ data: { ...CHART, data: [{ MONTH: 'Feb', ARR: 2 }] }, query: NEW_SQL, queryParams: { limit: 1000 } }]);

    selects.push([{ ...ARTIFACT, connectionId: 'finance' }]);
    resolveWarehouse.mockResolvedValue(null);
    const res = await run({ sql: NEW_SQL });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'The connection "finance" this artifact\'s SQL runs on is not available' });
  });
});

// The re-run is cancelled on the warehouse, not left running there.
describe('POST /api/sessions/[id]/artifacts/[artifactId]/query: a slow query', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is cancelled when the request is dropped, and nothing is saved', async () => {
    const slow = slowQueries();
    executeQuerySnowflake.mockImplementation((_client, _args, _log, deadline) => slow.run(deadline));
    selects.push([ARTIFACT]);
    const client = new AbortController();
    const response = run({ sql: NEW_SQL }, client.signal);
    await vi.waitFor(() => expect(slow.state.inFlight).toBe(1));
    client.abort();
    expect((await response).status).toBe(504);
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['aborted'] });
    expect(updates).toEqual([]);
  });

  it('is cancelled at its deadline, inside the route\'s maxDuration', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { maxDuration } = await import('./route');
    const slow = slowQueries();
    executeQuerySnowflake.mockImplementation((_client, _args, _log, deadline) => slow.run(deadline));
    selects.push([ARTIFACT]);
    const response = run({ sql: NEW_SQL });
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['artifact-query']);
    const res = await response;
    expect(res.status).toBe(504);
    expect((await res.json()).error).toBe('Query timed out after 110s. Narrow the query and try again.');
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['timeout'] });
    expect(QUERY_DEADLINES_MS['artifact-query']).toBeLessThan(maxDuration * 1000);
  });
});
