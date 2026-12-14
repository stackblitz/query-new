import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SessionAccess } from '@/lib/sessions/access';
import { DOWNLOAD_ROW_LIMIT } from '@/lib/download/csv';
import { QueryRefusedError, WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { ResultTooLargeError } from '@/lib/warehouse/errors';
import { POOLED_LOGIN_TIMEOUT_MS, QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { LARGE_RESULT_MAX_BYTES } from '@/lib/warehouse/result-size';
import { slowQueries } from '@/lib/warehouse/__fixtures__/slow-query';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';

/**
 * POST /api/download/query: run read-only SQL and download it as CSV. Session
 * access, the warehouse and the Snowflake client's runQuery are mocked; its own
 * read-only check, LIMIT and fetch cap are covered in adapters/snowflake.test.ts,
 * and the CSV cells it gives in route.snowflake-cells.test.ts.
 */

let currentUser: { id: string; email: string } | null = { id: 'u', email: 'u@example.com' };
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
const getSessionAccess = vi.fn<() => Promise<SessionAccess | null>>();
vi.mock('@/lib/sessions/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessions/access')>()),
  getSessionAccess,
}));
const resolveWarehouse = vi.fn();
// The org check of a posted connection is connection.db.test.ts's: here every id is the org's.
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse, resolveConnectionId: async (_orgId: string, id: string) => id, WarehouseConnectionError: class extends Error {} }));
// SnowflakeClient.runQuery, called with the pooled connection first.
const runQuery = vi.fn<(conn: unknown, sql: string, options: RunQueryOptions) => Promise<QueryResult>>();
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: unknown) => conn && { runQuery: (sql: string, options: RunQueryOptions) => runQuery(conn, sql, options) },
}));
// The query history entries the download wrote; the history itself is query-log.test.ts's.
const logs = vi.hoisted(() => [] as unknown[]);
vi.mock('@/lib/warehouse/query-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/query-log')>()),
  withQueryLog: (log: unknown, _sql: string, run: () => Promise<unknown>) => (logs.push(log), run()),
}));
// A request that names no connection runs on the default, Snowflake here: route.other-engine.test.ts has the other engines.
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  legacyUnsetSqlTargetNow: async () => undefined,
}));

const { POST } = await import('./route');

const CONN = { id: 'conn' };
// As connectWarehouse: fills in the id it selected, the default's when none is asked for.
const selectConnection = async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
  if (chosen) chosen.id = id ?? 'warehouse';
  return CONN;
};
const SQL = 'SELECT id, plan FROM accounts LIMIT 100000000';

const access = (over: Partial<SessionAccess>): SessionAccess => ({
  ownerId: 'owner',
  viewAccess: 'private',
  editAccess: 'private',
  title: 'T',
  role: 'owner',
  canView: true,
  ...over,
});

const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ ID: i, PLAN: 'pro' }));

function answer(rows: QueryResult['rows'], truncated = false) {
  runQuery.mockResolvedValue({ columns: ['ID', 'PLAN'], rows, truncated, usage: { durationMs: 5 } });
}

function download(body: unknown, signal?: AbortSignal) {
  return POST(
    new NextRequest('http://localhost/api/download/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal,
    }),
  );
}

let infoSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  currentUser = { id: 'u', email: 'u@example.com' };
  getSessionAccess.mockReset().mockResolvedValue(access({}));
  resolveWarehouse.mockReset().mockImplementation(selectConnection);
  runQuery.mockReset();
  logs.length = 0;
  answer(rowsOf(2));
  infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  infoSpy.mockRestore();
  errorSpy.mockRestore();
});

describe('POST /api/download/query', () => {
  it('401s without a user', async () => {
    currentUser = null;
    expect((await download({ sql: SQL, sessionId: 's1' })).status).toBe(401);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('400s a body that is not JSON', async () => {
    expect((await download('not json')).status).toBe(400);
  });

  it('400s without SQL', async () => {
    expect((await download({ sql: '  ', sessionId: 's1' })).status).toBe(400);
  });

  it('400s without a session', async () => {
    expect((await download({ sql: SQL })).status).toBe(400);
  });

  it('400s a session id that is not a string', async () => {
    expect((await download({ sql: SQL, sessionId: 42 })).status).toBe(400);
  });

  it('400s SQL over the length cap without reading the session or the warehouse', async () => {
    const res = await download({ sql: 'S'.repeat(100_001), sessionId: 's1' });
    expect(res.status).toBe(400);
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });

  it('runs SQL exactly at the length cap', async () => {
    expect((await download({ sql: 'S'.repeat(100_000), sessionId: 's1' })).status).toBe(200);
  });

  it('runs the SQL without its surrounding whitespace', async () => {
    await download({ sql: `\n  ${SQL}  \n`, sessionId: 's1' });
    expect(runQuery).toHaveBeenCalledWith(CONN, SQL, expect.anything());
  });

  it('404s a session that does not exist', async () => {
    getSessionAccess.mockResolvedValue(null);
    expect((await download({ sql: SQL, sessionId: 's1' })).status).toBe(404);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('403s a user with no role on a private session and runs nothing', async () => {
    getSessionAccess.mockResolvedValue(access({ role: null }));
    expect((await download({ sql: SQL, sessionId: 's1' })).status).toBe(403);
    expect(resolveWarehouse).not.toHaveBeenCalled();
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('403s a non-member who may only view the session (sessionsDefaultVisibility org)', async () => {
    getSessionAccess.mockResolvedValue(access({ role: null, canView: true }));
    expect((await download({ sql: SQL, sessionId: 's1' })).status).toBe(403);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('lets any user download from a public session', async () => {
    getSessionAccess.mockResolvedValue(access({ role: null, viewAccess: 'org' }));
    expect((await download({ sql: SQL, sessionId: 's1' })).status).toBe(200);
  });

  it('503s when no warehouse is configured', async () => {
    resolveWarehouse.mockResolvedValue(null);
    expect((await download({ sql: SQL, sessionId: 's1' })).status).toBe(503);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("runs the SQL on the session owner's warehouse", async () => {
    await download({ sql: SQL, sessionId: 's1' });
    expect(getSessionAccess).toHaveBeenCalledWith('s1', 'u', 'org-1');
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'download', orgId: 'org-1', requesterId: 'u', ownerId: 'owner' }, undefined, expect.anything(), { deadline: { timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) } });
    // Logged to the org's query history as the downloader's, on the connection the default resolved to.
    expect(runQuery).toHaveBeenCalledWith(CONN, SQL, expect.anything());
    expect(logs).toEqual([{ orgId: 'org-1', userId: 'u', actingUserId: null, purpose: 'download', sessionId: 's1', connectionId: 'warehouse' }]);
  });

  // History records the connection the download ran on.
  it('logs the posted connection the query ran on', async () => {
    await download({ sql: SQL, sessionId: 's1', connectionId: 'finance' });
    expect(resolveWarehouse).toHaveBeenCalledWith(expect.anything(), 'finance', expect.anything(), expect.anything());
    expect(runQuery).toHaveBeenCalledWith(CONN, SQL, expect.anything());
    expect(logs).toEqual([expect.objectContaining({ connectionId: 'finance' })]);
  });

  // The adapter fetches one row past it, which tells `truncated`.
  it("caps the adapter's rows at the download cap, under the download's deadline", async () => {
    await download({ sql: SQL, sessionId: 's1' });
    expect(runQuery).toHaveBeenCalledWith(CONN, SQL, { maxRows: DOWNLOAD_ROW_LIMIT, maxBytes: LARGE_RESULT_MAX_BYTES, timeoutMs: expect.closeTo(QUERY_DEADLINES_MS.download, -3), signal: expect.any(AbortSignal) });
  });

  it('returns the rows as a CSV attachment', async () => {
    const res = await download({ sql: SQL, sessionId: 's1' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="query-results.csv"');
    expect(res.headers.get('X-Row-Count')).toBe('2');
    expect(res.headers.get('X-Truncated')).toBeNull();
    // Decoded by hand: res.text() would drop the byte-order mark.
    const body = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
    expect(body).toBe('\uFEFFID,PLAN\r\n0,pro\r\n1,pro');
  });

  it('marks the file truncated when the query returned more than the cap', async () => {
    answer(rowsOf(DOWNLOAD_ROW_LIMIT), true);
    const res = await download({ sql: SQL, sessionId: 's1' });
    expect(res.headers.get('X-Truncated')).toBe('true');
    expect(res.headers.get('X-Row-Count')).toBe(String(DOWNLOAD_ROW_LIMIT));
  });

  it('writes only the first cap rows when the query returned more', async () => {
    answer(rowsOf(DOWNLOAD_ROW_LIMIT), true);
    const res = await download({ sql: SQL, sessionId: 's1' });
    const lines = (await res.text()).split('\r\n');
    expect(lines).toHaveLength(DOWNLOAD_ROW_LIMIT + 1);
    expect(lines.at(-1)).toBe(`${DOWNLOAD_ROW_LIMIT - 1},pro`);
  });

  it('writes a result of exactly the cap whole, without marking it truncated', async () => {
    answer(rowsOf(DOWNLOAD_ROW_LIMIT));
    const res = await download({ sql: SQL, sessionId: 's1' });
    expect(res.headers.get('X-Truncated')).toBeNull();
    expect(res.headers.get('X-Row-Count')).toBe(String(DOWNLOAD_ROW_LIMIT));
  });

  it('logs who downloaded which SQL, by digest, without the SQL text', async () => {
    await download({ sql: SQL, sessionId: 's1' });
    const line = String(infoSpy.mock.calls[0][0]);
    expect(line).toMatch(/^\[download\/query\] Ran \(user u, session s1, sql [0-9a-f]{12}\): 2 rows$/);
    expect(line).not.toContain('accounts');
  });

  it("400s with the refusal when the query isn't read-only", async () => {
    runQuery.mockRejectedValue(new QueryRefusedError());
    const res = await download({ sql: 'DELETE FROM accounts', sessionId: 's1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only SELECT queries are allowed' });
  });

  it('400s with our advice when the result is past its byte budget, and logs it by code', async () => {
    runQuery.mockRejectedValue(new ResultTooLargeError(LARGE_RESULT_MAX_BYTES));
    const res = await download({ sql: "SELECT repeat('x', 100000000) FROM generate_series(1, 100)", sessionId: 's1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'The result is too large to read (over 64 MiB). Narrow the query: select fewer columns or rows, or aggregate.' });
    expect(errorSpy.mock.calls).toEqual([[expect.stringMatching(/\): result-too-large$/)]]);
  });

  it("429s with the limit's message when the org is over a warehouse limit, and logs it by code", async () => {
    const message = 'Your organization has used its warehouse query time for the last 24 hours (14,400 of 14,400 seconds). Queries can run again as earlier ones pass 24 hours old.';
    runQuery.mockRejectedValue(new WarehouseLimitError('warehouseQuerySecondsPerDay', message));
    const res = await download({ sql: SQL, sessionId: 's1' });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: message });
    expect(errorSpy.mock.calls).toEqual([[expect.stringMatching(/\): refused-by-limit$/)]]);
  });

  it('logs who ran a refused query', async () => {
    runQuery.mockRejectedValue(new QueryRefusedError());
    await download({ sql: 'DELETE FROM accounts', sessionId: 's1' });
    expect(errorSpy.mock.calls).toEqual([
      [expect.stringMatching(/^\[download\/query\] Query failed \(user u, session s1, sql [0-9a-f]{12}\): refused$/)],
    ]);
  });

  it("logs a failed query's SQLSTATE but not Snowflake's message, which can quote the SQL", async () => {
    const message = "Query execution failed: Numeric value 'x@y.com' is not recognized";
    runQuery.mockRejectedValue(new Error(message, { cause: Object.assign(new Error('x'), { sqlState: '22018' }) }));
    await download({ sql: "SELECT 'x@y.com'::number", sessionId: 's1' });
    expect(errorSpy.mock.calls).toEqual([[expect.stringMatching(/\): SQLSTATE 22018$/)]]);
  });

  it("400s with Snowflake's error when the SQL doesn't compile", async () => {
    const message = "Query execution failed: SQL compilation error: Object 'NOPE' does not exist or not authorized.";
    runQuery.mockRejectedValue(new Error(message, { cause: Object.assign(new Error('x'), { sqlState: '42S02', code: '002003' }) }));
    const res = await download({ sql: 'SELECT * FROM nope', sessionId: 's1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
  });

  // The same rules as the query routes (queryFailure), for a viewer too.
  it("400s with the SQL's error without the account, host or path it names, to a viewer and any member too", async () => {
    for (const role of ['owner', 'viewer', null] as const) {
      getSessionAccess.mockResolvedValue(access({ role, viewAccess: 'org' }));
      runQuery.mockRejectedValueOnce(
        new Error("Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse 'ZZ_SECRET_WH'", { cause: { sqlState: '42501', code: '003001' } }),
      );
      const res = await download({ sql: SQL, sessionId: 's1' });
      expect(res.status, String(role)).toBe(400);
      expect(await res.json()).toEqual({ error: "Query execution failed: SQL access control error: Insufficient privileges to operate on warehouse '[redacted]'" });
    }
  });

  it("400s with Snowflake's error for a mistyped schema (02000)", async () => {
    const message = "Query execution failed: SQL compilation error: Schema 'ANALYTICS.TYPO' does not exist or not authorized.";
    runQuery.mockRejectedValue(new Error(message, { cause: Object.assign(new Error('x'), { sqlState: '02000', code: '002003' }) }));
    const res = await download({ sql: 'SELECT * FROM analytics.typo.orders', sessionId: 's1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
  });

  it("502s with a generic error, not the warehouse's, when the warehouse fails the query", async () => {
    const message = 'Query execution failed: Network error. Could not reach Snowflake.';
    runQuery.mockRejectedValue(new Error(message, { cause: new Error('ECONNRESET') }));
    const res = await download({ sql: SQL, sessionId: 's1' });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'The warehouse could not run the query. Try again later.' });
  });

  // The connection id (W.8); the org check itself is in connection.db.test.ts.
  it('400s a connection id that is not a non-empty string without reading the warehouse', async () => {
    for (const connectionId of [42, '', null]) {
      expect((await download({ sql: SQL, sessionId: 's1', connectionId })).status).toBe(400);
    }
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });
});

// A download's query is cancelled on the warehouse, not left running there.
describe('POST /api/download/query: a slow query', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is cancelled when the request is dropped', async () => {
    const slow = slowQueries();
    runQuery.mockImplementation((_conn, _sql, { timeoutMs, signal }) => slow.run({ timeoutMs, ...(signal && { signal }) }));
    const client = new AbortController();
    const response = download({ sql: SQL, sessionId: 's1' }, client.signal);
    await vi.waitFor(() => expect(slow.state.inFlight).toBe(1));
    client.abort();
    await response;
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['aborted'] });
  });

  it("is cancelled at its deadline, inside the route's maxDuration, and answers 504", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { maxDuration } = await import('./route');
    const slow = slowQueries();
    runQuery.mockImplementation((_conn, _sql, { timeoutMs, signal }) => slow.run({ timeoutMs, ...(signal && { signal }) }));
    const response = download({ sql: SQL, sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS.download);
    const res = await response;
    expect(res.status).toBe(504);
    expect((await res.json()).error).toBe('Query timed out after 110s. Narrow the query and try again.');
    expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['timeout'] });
    expect(QUERY_DEADLINES_MS.download).toBeLessThan(maxDuration * 1000);
  });

  // The deadline starts before the login, so a slow login and the query together end inside maxDuration.
  it("counts a slow login against the query's deadline, and still answers 504 inside maxDuration", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const slow = slowQueries();
    runQuery.mockImplementation((_conn, _sql, { timeoutMs, signal }) => slow.run({ timeoutMs, ...(signal && { signal }) }));
    // The longest a login can be waited on before it lands.
    const LOGIN_MS = POOLED_LOGIN_TIMEOUT_MS - 1;
    resolveWarehouse.mockImplementation((...args: Parameters<typeof selectConnection>) => new Promise((resolve) => setTimeout(() => resolve(selectConnection(...args)), LOGIN_MS)));
    let settled = false;
    const response = download({ sql: SQL, sessionId: 's1' }).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS.download);
    expect(settled).toBe(true);
    expect((await response).status).toBe(504);
    // The login waited on under the same deadline, and the query got what the login left of it.
    expect(resolveWarehouse.mock.calls[0][3]).toEqual({ deadline: { timeoutMs: QUERY_DEADLINES_MS.download, signal: expect.any(AbortSignal) } });
    expect(slow.state.deadlines.map((d) => d.timeoutMs)).toEqual([QUERY_DEADLINES_MS.download - LOGIN_MS]);
  });
});
