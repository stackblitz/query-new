import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DOWNLOAD_ROW_LIMIT } from '@/lib/download/csv';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { LARGE_RESULT_MAX_BYTES } from '@/lib/warehouse/result-size';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * POST /api/download/query on a connection of another engine than Snowflake:
 * the CSV comes from that connection's adapter (runQuery, capped at
 * DOWNLOAD_ROW_LIMIT, under the download's deadline and the org's host policy),
 * the query goes to the org's history on that connection, the adapter says
 * which failures are the SQL's, and the client is closed. Session access, the
 * DB and the adapter are mocked.
 */

vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: 'u', email: 'u@example.com' })) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-1') }));
vi.mock('@/lib/sessions/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessions/access')>()),
  getSessionAccess: async () => ({ ownerId: 'owner', viewAccess: 'private', editAccess: 'private', title: 'T', role: 'owner', canView: true }),
}));
// 'app_db', the default, is Postgres: no Snowflake login, as connectWarehouse reports it. Any other id is Snowflake.
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string; type?: string }) => {
    if (chosen) Object.assign(chosen, { id: id ?? 'app_db', type: (id ?? 'app_db') === 'app_db' ? 'postgres' : 'snowflake' });
    return null;
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse, resolveConnectionId: async (_orgId: string, id: string) => id, WarehouseConnectionError: class extends Error {} }));
const logged = vi.hoisted(() => [] as { connectionId: string | null; purpose: string; rowCount: number | null; errorCode: string | null }[]);
// The org's org.yaml versions, newest first, as orgConfigHistory reads them.
const versions = vi.hoisted(() => [] as string[]);
const execute = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: {
    insert: () => ({ values: async (row: (typeof logged)[number]) => void logged.push(row) }),
    execute,
  },
}));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {} }));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ admitWarehouseQuery: async () => {}, noteWarehouseQueryDuration: () => {} }));

const runQuery = vi.hoisted(() => vi.fn<(sql: string, options: RunQueryOptions) => Promise<QueryResult>>());
const close = vi.hoisted(() => vi.fn(async () => {}));
const connect = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ runQuery, close })));
const isInputError = vi.hoisted(() => vi.fn((_error: unknown) => false));
vi.mock('@/lib/warehouse/connections', () => ({
  getConnection: async (_orgId: string, id: string) => ({ id, type: 'postgres', settings: {}, secrets: {}, adapter: { connect, isInputError } }),
}));

const { POST } = await import('./route');

const SQL = 'SELECT id, plan FROM accounts';
const download = () =>
  POST(new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql: SQL, sessionId: 's-1', connectionId: 'app_db' }) }));

beforeEach(() => {
  runQuery.mockReset().mockResolvedValue({ columns: ['id', 'plan'], rows: [{ id: 1, plan: 'pro' }, { id: 2, plan: 'free' }], truncated: false, usage: { durationMs: 3 } });
  connect.mockClear();
  close.mockClear();
  isInputError.mockReset().mockReturnValue(false);
  resolveWarehouse.mockClear();
  logged.length = 0;
  versions.length = 0;
  execute.mockReset().mockImplementation(async (query: unknown) => {
    const rows = versions.map((org_yaml) => ({ org_yaml, schema_version: ORG_CONFIG_SCHEMA_VERSION }));
    return { rows: JSON.stringify(query).includes('LIMIT') ? rows.slice(0, 1) : rows };
  });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
afterEach(() => vi.restoreAllMocks());

describe('POST /api/download/query on another engine', () => {
  it("downloads the CSV from the connection's adapter, capped and under the download's deadline", async () => {
    const res = await download();

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('id,plan\r\n1,pro\r\n2,free');
    expect(res.headers.get('X-Row-Count')).toBe('2');
    expect(res.headers.get('X-Truncated')).toBeNull();
    expect(runQuery).toHaveBeenCalledWith(SQL, { maxRows: DOWNLOAD_ROW_LIMIT, maxBytes: LARGE_RESULT_MAX_BYTES, timeoutMs: expect.closeTo(QUERY_DEADLINES_MS.download, -3), signal: expect.any(AbortSignal) });
    expect(connect.mock.calls[0][2]).toEqual({ hostPolicy: { allowPrivate: expect.any(Boolean) } });
    expect(close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(logged).toEqual([expect.objectContaining({ purpose: 'download', connectionId: 'app_db', rowCount: 2, errorCode: null })]));
  });

  it('marks a cut result truncated', async () => {
    runQuery.mockResolvedValueOnce({ columns: ['id'], rows: [{ id: 1 }], truncated: true, usage: { durationMs: 3 } });
    const res = await download();
    expect(res.headers.get('X-Truncated')).toBe('true');
    expect(res.headers.get('X-Row-Count')).toBe('1');
  });

  // queryFailure with the adapter's rule; any other driver text stays out of the response.
  it("is a 400 with the engine's message when the adapter says the SQL failed, a generic 502 otherwise", async () => {
    // As the Postgres adapter reads it: the driver's SQLSTATE, on the wrapped error's cause.
    isInputError.mockImplementation((error) => (error as { cause?: { code?: string } }).cause?.code === '42703');
    runQuery.mockRejectedValueOnce(new Error('Query execution failed: column "plann" does not exist', { cause: { code: '42703' } }));
    const bad = await download();
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('Query execution failed: column "plann" does not exist');
    expect(close).toHaveBeenCalledTimes(1);

    runQuery.mockRejectedValueOnce(new Error('column "plann" does not exist'));
    const plain = await download();
    expect(plain.status).toBe(502);
    expect(await plain.json()).toEqual({ error: 'The warehouse could not run the query. Try again later.' });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('answers a failed login during the query with a generic 502 and logs its code, not its text', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    runQuery.mockRejectedValueOnce(
      new Error('Query execution failed: password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }),
    );
    const res = await download();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'The warehouse could not run the query. Try again later.' });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect((errorLog.mock.calls[0][0] as string).endsWith('): code 28P01')).toBe(true);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ZZ_SECRET');
  });

  it("logs a failed connect's code, not its text", async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    connect.mockRejectedValueOnce(new Error('password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }));
    expect((await download()).status).toBe(503);
    expect(errorLog).toHaveBeenCalledExactlyOnceWith('[download/query] Could not connect to "app_db": code 28P01');
  });

  // A chat answer from before #657 records no connection. Its SQL is Snowflake's, so the download
  // runs where the one-time pin sends saved SQL with no connection, never on the new engine.
  describe('an answer that records no connection, on a Postgres default', () => {
    const SNOWFLAKE = (id: string, isDefault: boolean) =>
      `  ${id}:\n    type: snowflake\n    label: ${id}\n    description: Marts.\n    default: ${isDefault}\n    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: D\n    schema: S\n    auth: { mode: pat, secretRef: secret:SF_TOKEN }\n`;
    const POSTGRES = (id: string, isDefault: boolean) =>
      `  ${id}:\n    type: postgres\n    label: ${id}\n    description: Tables.\n    default: ${isDefault}\n    host: db.acme.com\n    database: app\n    user: r\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }\n`;
    const yaml = (...entries: string[]) => `connections:\n${entries.join('')}`;
    const post = (body: object) => POST(new NextRequest('http://localhost/api/download/query', { method: 'POST', body: JSON.stringify({ sql: SQL, sessionId: 's-1', ...body }) }));

    it('runs on the Snowflake default it last ran on, after an admin made Postgres the default', async () => {
      versions.push(yaml(POSTGRES('app_db', true), SNOWFLAKE('finance', false), SNOWFLAKE('warehouse', false)), yaml(SNOWFLAKE('finance', true), SNOWFLAKE('warehouse', false)));
      await post({});
      expect(resolveWarehouse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ purpose: 'download' }), 'finance', expect.anything(), expect.anything());
      expect(runQuery).not.toHaveBeenCalled();
    });

    it('is a 400 that runs nothing when that connection is another engine now, is gone, or none is known', async () => {
      versions.push(yaml(POSTGRES('finance', true)), yaml(SNOWFLAKE('finance', true)));
      const retyped = await post({});
      expect(retyped.status).toBe(400);
      expect((await retyped.json()).error).toBe(
        'This answer records no connection, and "finance", the Snowflake connection it last ran on, is not one now. Ask the question again to run it on a connection.',
      );

      versions.splice(0, versions.length, yaml(POSTGRES('app_db', true)), yaml(SNOWFLAKE('finance', true)));
      expect((await post({})).status).toBe(400);

      // A Snowflake connection that was never the default isn't where it ran.
      versions.splice(0, versions.length, yaml(POSTGRES('app_db', true), SNOWFLAKE('finance', false)));
      const unknown = await post({});
      expect(unknown.status).toBe(400);
      expect((await unknown.json()).error).toBe('This answer records no connection, and no Snowflake connection it ran on is known. Ask the question again to run it on a connection.');

      expect(resolveWarehouse).not.toHaveBeenCalled();
      expect(runQuery).not.toHaveBeenCalled();
    });

    it('runs on the default when it is Snowflake, and on the Postgres default when the SQL editor asks for it', async () => {
      versions.push(yaml(SNOWFLAKE('finance', true), POSTGRES('app_db', false)), yaml(SNOWFLAKE('finance', true)));
      await post({});
      expect(resolveWarehouse).toHaveBeenLastCalledWith(expect.anything(), undefined, expect.anything(), expect.anything());
      // Only the latest version is read on a Snowflake default: the older ones can't change where it runs.
      expect(execute).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(execute.mock.calls[0][0])).toContain('LIMIT');

      versions.splice(0, versions.length, yaml(POSTGRES('app_db', true)));
      runQuery.mockClear();
      const editor = await post({ useDefault: true });
      expect(editor.status).toBe(200);
      expect(resolveWarehouse).toHaveBeenLastCalledWith(expect.anything(), undefined, expect.anything(), expect.anything());
      expect(runQuery).toHaveBeenCalledTimes(1);
      expect((await post({ useDefault: 'yes' })).status).toBe(400);
    });
  });

  it('is a 503 naming the connection when the adapter cannot connect', async () => {
    connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const res = await download();
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('The connection "app_db" is not available');
    expect(runQuery).not.toHaveBeenCalled();
  });
});
