import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { APP_QUERY_ROW_LIMIT } from '@/lib/workflow-app/queries';
import type { AppQueries } from '@/lib/workflow-app/types';

/**
 * POST /api/workflows/[id]/app/query for a query saved on a connection of
 * another engine than Snowflake: it is bound in that engine's
 * dialect and checked by its read-only guard before any session opens, then
 * runs on the connection's adapter client (under the org's host policy), which
 * is closed afterwards. The DB, auth and the adapter are mocked.
 */

let appQueries: AppQueries = {};
vi.mock('@/lib/db', () => ({ db: { select: () => ({ from: () => ({ where: async () => [{ appQueries, userId: 'owner' }] }) }) } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: 'u', email: 'u@example.com' }) }));
const runBoundAppQuery = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ columns: ['n'], rows: [{ n: 1 }], truncated: false })));
let role = 'viewer';
vi.mock('@/lib/agent/tools/workflow-app', () => ({ getWorkflowRole: async () => role, runBoundAppQuery }));
// 'app_db' is Postgres: no Snowflake login, as connectWarehouse reports it.
const resolveWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string; type?: string }) => {
    if (chosen) Object.assign(chosen, { id, type: 'postgres' });
    return null;
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse, resolveConnectionId: async (_orgId: string, id: string) => id, WarehouseConnectionError: class extends Error {} }));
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

async function post(name: string, params: Record<string, unknown> = {}) {
  const res = await POST(
    new NextRequest('http://localhost/api/workflows/w1/app/query', { method: 'POST', body: JSON.stringify({ name, params }) }),
    { params: Promise.resolve({ id: 'w1' }) },
  );
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  appQueries = {
    signups: { sql: "SELECT day, n FROM signups WHERE day >= :since AND plan IN (:plans) AND note <> ':since'", params: { since: { type: 'date' }, plans: { type: 'string[]' } }, connectionId: 'app_db' },
    // One statement to Snowflake's lexer (\' escapes the quote), three to Postgres's (it doesn't).
    sneaky: { sql: "SELECT 'a\\' AS x; DELETE FROM signups; --'", connectionId: 'app_db' },
  };
  role = 'viewer';
  runBoundAppQuery.mockClear();
  resolveWarehouse.mockClear();
  connect.mockClear();
  client.close.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
afterEach(() => vi.restoreAllMocks());

describe('the workflow app query route on another engine', () => {
  it("binds the query in the connection's dialect and runs it on its adapter's client", async () => {
    const { status, body } = await post('signups', { since: '2026-01-01', plans: ['pro', 'team'] });

    expect(status).toBe(200);
    expect(body).toEqual({ columns: ['n'], rows: [{ n: 1 }], truncated: false });
    expect(connect.mock.calls[0][2]).toEqual({ hostPolicy: { allowPrivate: expect.any(Boolean) } });
    expect(runBoundAppQuery).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: 'app_db', dialect: 'postgres', client }),
      { sql: "SELECT day, n FROM signups WHERE day >= $1 AND plan IN ($2, $3) AND note <> ':since'", binds: ['2026-01-01', 'pro', 'team'] },
      APP_QUERY_ROW_LIMIT,
      expect.objectContaining({ purpose: 'workflow-app', connectionId: 'app_db' }),
      { timeoutMs: expect.closeTo(QUERY_DEADLINES_MS['workflow-app'], -3), signal: expect.any(AbortSignal) },
    );
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("runs SQL that is valid on Postgres but that Snowflake's lexer refuses, checked by Postgres's rules before any session opens", async () => {
    appQueries = { path: { sql: "SELECT payload->>'id' AS id FROM signups", connectionId: 'app_db' } };
    const { status } = await post('path');

    expect(status).toBe(200);
    expect(savedSqlDialect).toHaveBeenCalledWith(expect.any(String), 'app_db');
    expect(runBoundAppQuery).toHaveBeenCalledWith(expect.objectContaining({ dialect: 'postgres' }), { sql: "SELECT payload->>'id' AS id FROM signups", binds: [] }, APP_QUERY_ROW_LIMIT, expect.anything(), expect.anything());
  });

  it("binds again in the engine's dialect when the config read gave Snowflake's (the connection not found there)", async () => {
    savedSqlDialect.mockResolvedValueOnce('snowflake');
    const { status } = await post('signups', { since: '2026-01-01', plans: ['pro', 'team'] });

    expect(status).toBe(200);
    expect(runBoundAppQuery).toHaveBeenCalledWith(
      expect.objectContaining({ dialect: 'postgres' }),
      { sql: "SELECT day, n FROM signups WHERE day >= $1 AND plan IN ($2, $3) AND note <> ':since'", binds: ['2026-01-01', 'pro', 'team'] },
      APP_QUERY_ROW_LIMIT,
      expect.anything(),
      expect.anything(),
    );
  });

  it("refuses SQL the engine's read-only guard refuses, before any session opens", async () => {
    const { status, body } = await post('sneaky');
    expect(status).toBe(400);
    expect(body.error).toBe('Only read-only queries are allowed');
    expect(connect).not.toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it("answers a 400, not a 500, when an array param's values would be named like a declared param", async () => {
    appQueries = { clash: { sql: 'SELECT 1 WHERE region IN (:region) OR region = :region__0', params: { region: { type: 'string[]' }, region__0: { type: 'string' } }, connectionId: 'bq' } };
    resolveWarehouse.mockImplementationOnce(async (_ctx, id, chosen) => {
      if (chosen) Object.assign(chosen, { id, type: 'bigquery' });
      return null;
    });
    expect(await post('clash', { region: ['EU'] })).toEqual({ status: 400, body: { error: "Can't bind :region: its values would be named like the declared param :region__0" } });
    expect(connect).not.toHaveBeenCalled();
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  it("is a 503 naming the default when the query names no connection and the default can't connect", async () => {
    appQueries = { unset: { sql: 'SELECT 1' } };
    resolveWarehouse.mockImplementationOnce(async (_ctx, _id, chosen) => {
      if (chosen) Object.assign(chosen, { id: 'app_db', type: 'postgres' });
      return null;
    });
    connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await post('unset')).toEqual({ status: 503, body: { error: 'The connection "app_db" this query runs on is not available' } });
    expect(runBoundAppQuery).not.toHaveBeenCalled();
  });

  // A save that moves the default pins the unset query to the outgoing one; read again after resolving the default.
  it('runs on the connection a save pinned the query to after it was read, not the default it resolved', async () => {
    appQueries = { unset: { sql: 'SELECT 1' } };
    resolveWarehouse.mockImplementationOnce(async (_ctx, _id, chosen) => {
      if (chosen) Object.assign(chosen, { id: 'new_default', type: 'bigquery' });
      appQueries = { unset: { sql: 'SELECT 1', connectionId: 'app_db' } };
      return null;
    });
    const { status } = await post('unset');

    expect(status).toBe(200);
    expect(resolveWarehouse.mock.calls.map((c) => c[1])).toEqual([undefined, 'app_db']);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(runBoundAppQuery).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: 'app_db', dialect: 'postgres' }),
      { sql: 'SELECT 1', binds: [] },
      APP_QUERY_ROW_LIMIT,
      expect.objectContaining({ connectionId: 'app_db' }),
      expect.anything(),
    );
  });

  // The adapter's rule says which failures are the SQL's, and only the app's editors read those.
  it("shows the engine's SQL error to an editor and hides it from a viewer, and closes the client", async () => {
    const missing = () => new Error('Query execution failed: relation "signups" does not exist', { cause: { code: '42P01' } });
    role = 'editor';
    runBoundAppQuery.mockRejectedValueOnce(missing());
    expect(await post('signups', { since: '2026-01-01', plans: ['pro'] })).toEqual({ status: 400, body: { error: 'Query execution failed: relation "signups" does not exist' } });
    role = 'viewer';
    runBoundAppQuery.mockRejectedValueOnce(missing());
    expect(await post('signups', { since: '2026-01-01', plans: ['pro'] })).toEqual({ status: 400, body: { error: 'The query failed. Someone who can edit it can see why.' } });
    expect(client.close).toHaveBeenCalledTimes(2);
  });

  it('answers a failed login during the query with a generic 502 and logs its code, not its text', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    role = 'editor';
    runBoundAppQuery.mockRejectedValueOnce(
      new Error('Query execution failed: password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }),
    );
    expect(await post('signups', { since: '2026-01-01', plans: ['pro'] })).toEqual({ status: 502, body: { error: 'The warehouse could not run the query. Try again later.' } });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect((errorLog.mock.calls[0][0] as string).endsWith('): code 28P01')).toBe(true);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ZZ_SECRET');
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("logs a failed connect's code, not its text", async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    connect.mockRejectedValueOnce(new Error('password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }));
    expect((await post('signups', { since: '2026-01-01', plans: ['pro'] })).status).toBe(503);
    expect(errorLog).toHaveBeenCalledExactlyOnceWith('[workflows/app/query] Could not connect to "app_db": code 28P01');
  });
});
