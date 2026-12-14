import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

/**
 * Response-shape tests for `GET /api/health`. The pool, the Snowflake login and
 * the other engines' adapters are mocked; the real DB path is checked by hitting a
 * dev server. A Snowflake default is queried through the real adapter client, on
 * a stand-in for the SDK's Connection, so the statements it sends are the ones
 * Snowflake would see.
 */

const poolQuery = vi.fn();
vi.mock('@/lib/db', () => ({ getPool: () => ({ query: poolQuery }) }));

const getDefaultCredentials = vi.fn();
const getDefaultWarehouseFingerprint = vi.fn();
// One class across vi.resetModules, so the route's instanceof sees the tests' errors.
const { OtherEngineConnectionError } = vi.hoisted(() => ({ OtherEngineConnectionError: class OtherEngineConnectionError extends Error {} }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  getDefaultCredentials: () => getDefaultCredentials(),
  getDefaultWarehouseFingerprint: () => getDefaultWarehouseFingerprint(),
  OtherEngineConnectionError,
}));

const getDefaultConnection = vi.fn();
const listConnections = vi.fn();
const getDefaultControlPlane = vi.fn();
const resolveConnectionSecret = vi.fn();
const listPortableConnections = vi.fn();
vi.mock('@/lib/warehouse/connections', () => ({
  getDefaultConnection: () => getDefaultConnection(),
  listConnections: () => listConnections(),
  listPortableConnections: (...args: unknown[]) => listPortableConnections(...args),
  getDefaultControlPlane: () => getDefaultControlPlane(),
  resolveConnectionSecret: (...args: unknown[]) => resolveConnectionSecret(...args),
}));
vi.mock('@/lib/orgs/platform', () => ({ hostPolicyForOrg: () => 'tenant-host-policy' }));

// The caller: an admin gets their org's connections with their status.
const requireAdmin = vi.fn();
vi.mock('@/lib/auth/require-admin', () => ({ requireAdmin: () => requireAdmin() }));
const getConnectionStates = vi.fn();
vi.mock('@/lib/warehouse/connection-state', () => ({ getConnectionStates: (...args: unknown[]) => getConnectionStates(...args) }));

// The control plane's fetch, as guardedFetch builds it for a host policy.
const guardedFetch = vi.fn();
const providerFetch = vi.fn();
vi.mock('@/lib/net/guarded-fetch', () => ({ guardedFetch: (...args: unknown[]) => guardedFetch(...args) }));

// A Postgres default, as getDefaultConnection resolves it: settings and secrets that must never reach the body.
const pgRunQuery = vi.fn();
const pgClose = vi.fn();
const pgConnect = vi.fn();
const PG_DEFAULT = {
  id: 'pg',
  type: 'postgres',
  label: 'Postgres',
  default: true,
  enabled: true,
  settings: { host: 'db.internal.acme.example', port: 5432, database: 'analytics', user: 'qn_reader', auth: { secretRef: 'secret:PG_PASSWORD' } },
  secrets: { password: 'hunter2-pg-secret' },
  adapter: { type: 'postgres', host: (s: { host: string }) => s.host, connect: (...args: unknown[]) => pgConnect(...args) },
};
const postgresDefault = () => {
  getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError('Warehouse connection: connection "pg" is PostgreSQL, not Snowflake'));
  getDefaultConnection.mockResolvedValue(PG_DEFAULT);
};

// The pooled Snowflake login, as snowflake-sdk calls back: complete after execute returns.
type ExecuteOptions = { sqlText: string; parameters?: unknown; complete: (err: Error | null, stmt?: unknown, rows?: unknown[]) => void };
const answering = (error?: Error) => (options: ExecuteOptions) => {
  queueMicrotask(() => (error ? options.complete(error) : options.complete(null, { getColumns: () => [] }, [{ 1: 1 }])));
  return { cancel: vi.fn() };
};
const execute = vi.fn();
const SNOWFLAKE_CONNECTION = { execute: (options: ExecuteOptions) => execute(options) };
const getOrCreateConnection = vi.fn();
const closeSessionConnection = vi.fn();
vi.mock('@/lib/warehouse/adapters/snowflake/session-connection', () => ({
  getOrCreateConnection: (...args: unknown[]) => getOrCreateConnection(...args),
  closeSessionConnection: (...args: unknown[]) => closeSessionConnection(...args),
}));

// Re-imported per test so the module-level warehouse cache starts empty.
let GET: typeof import('./route').GET;
let SnowflakeClient: typeof import('@/lib/warehouse/adapters/snowflake').SnowflakeClient;

function get(query = ''): NextRequest {
  return new NextRequest(`http://localhost/api/health${query}`);
}

beforeEach(async () => {
  vi.resetModules();
  ({ GET } = await import('./route'));
  ({ SnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake'));
  poolQuery.mockReset().mockResolvedValue({ rows: [{ '?column?': 1 }] });
  getDefaultCredentials.mockReset().mockReturnValue(null);
  getDefaultWarehouseFingerprint.mockReset().mockResolvedValue('v1');
  execute.mockReset().mockImplementation(answering());
  getOrCreateConnection.mockReset().mockResolvedValue(SNOWFLAKE_CONNECTION);
  closeSessionConnection.mockReset().mockResolvedValue(undefined);
  getDefaultConnection.mockReset().mockResolvedValue(null);
  listConnections.mockReset().mockResolvedValue([]);
  getDefaultControlPlane.mockReset().mockResolvedValue(null);
  resolveConnectionSecret.mockReset().mockResolvedValue('napi_s3cr3t-key-value');
  providerFetch.mockReset();
  guardedFetch.mockReset().mockReturnValue(providerFetch);
  pgRunQuery.mockReset().mockResolvedValue({ columns: ['?column?'], rows: [{ '?column?': 1 }], truncated: false, usage: { durationMs: 1 } });
  pgClose.mockReset().mockResolvedValue(undefined);
  pgConnect.mockReset().mockResolvedValue({ runQuery: pgRunQuery, close: pgClose });
  requireAdmin.mockReset().mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
  listPortableConnections.mockReset().mockResolvedValue([]);
  getConnectionStates.mockReset().mockResolvedValue([]);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A spy left in place is what the next vi.spyOn returns, calls and all: each test spies afresh.
afterEach(() => vi.restoreAllMocks());

describe('GET /api/health', () => {
  it('live probe answers 200 without touching the DB', async () => {
    poolQuery.mockRejectedValue(new Error('down'));
    const res = await GET(get('?probe=live'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', checks: {} });
    expect(poolQuery).not.toHaveBeenCalled();
  });

  it('ready probe is 200 when the DB answers', async () => {
    const res = await GET(get('?probe=ready'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) } } });
  });

  it('ready probe is 503 when the DB fails, without leaking the error', async () => {
    poolQuery.mockRejectedValue(new Error('password authentication failed for user "querynew"'));
    const res = await GET(get('?probe=ready'));
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: 'error', checks: { db: { ok: false, latencyMs: expect.any(Number) } } });
    expect(text).not.toContain('querynew');
  });

  it('full check skips the warehouse when Snowflake is not configured', async () => {
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', checks: { db: { ok: true }, warehouse: { skipped: true } } });
    expect(execute).not.toHaveBeenCalled();
  });

  it('full check reports degraded (200) when only the warehouse fails', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
    execute.mockImplementation(answering(new Error('JWT token is invalid')));
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'degraded', checks: { db: { ok: true }, warehouse: { ok: false } } });
  });

  it('full check reports degraded (200) when the stored warehouse config is unusable, without leaking it', async () => {
    getDefaultCredentials.mockRejectedValue(new Error('Warehouse connection: Secret reference "secret:snowflake-pat": no org secret named "snowflake-pat"'));
    const res = await GET(get());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ status: 'degraded', checks: { db: { ok: true }, warehouse: { ok: false } } });
    expect(text).not.toContain('snowflake-pat');
    expect(getOrCreateConnection).not.toHaveBeenCalled();
  });

  it('caches the warehouse result between calls', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
    await GET(get());
    const res = await GET(get());
    expect(await res.json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('concurrent cold full checks share one warehouse connection attempt', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
    // A login that takes a while, so every request arrives while it is in flight.
    getOrCreateConnection.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(SNOWFLAKE_CONNECTION), 20)));
    const responses = await Promise.all(Array.from({ length: 5 }, () => GET(get())));
    for (const res of responses) {
      expect(await res.json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
    }
    expect(getOrCreateConnection).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('runs a fresh warehouse check once the shared one has settled and expired', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await GET(get());
    now.mockReturnValue(1_000_000 + 31_000);
    await GET(get());
    expect(getOrCreateConnection).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('resolves the credentials once per TTL, not per request', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
    for (let i = 0; i < 3; i++) await GET(get());
    expect(getDefaultCredentials).toHaveBeenCalledTimes(1);
  });

  it('caches "not configured" for the TTL', async () => {
    for (let i = 0; i < 3; i++) {
      expect(await (await GET(get())).json()).toMatchObject({ checks: { warehouse: { skipped: true } } });
    }
    expect(getDefaultCredentials).toHaveBeenCalledTimes(1);
  });

  it('caches an unusable warehouse config for the TTL, logging it once', async () => {
    const error = vi.mocked(console.error);
    getDefaultCredentials.mockRejectedValue(new Error('Warehouse connection: no org secret named "snowflake-pat"'));
    for (let i = 0; i < 3; i++) {
      expect(await (await GET(get())).json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
    }
    expect(getDefaultCredentials).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('caches an unreadable org config for the TTL, then retries', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    getDefaultWarehouseFingerprint.mockRejectedValue(new Error('org config version 3 no longer validates'));
    for (let i = 0; i < 3; i++) {
      expect(await (await GET(get())).json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
    }
    expect(getDefaultWarehouseFingerprint).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 31_000);
    await GET(get());
    expect(getDefaultWarehouseFingerprint).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('a warehouse config change bypasses the cached result', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
    await GET(get());

    getDefaultWarehouseFingerprint.mockResolvedValue('v2');
    getDefaultCredentials.mockRejectedValue(new Error('Warehouse connection: no org secret named "snowflake-pat"'));
    const res = await GET(get());
    expect(await res.json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
    expect(getDefaultCredentials).toHaveBeenCalledTimes(2);
  });

  // A default of another engine is checked on that engine, not as a Snowflake login.
  describe('a default connection of another engine', () => {
    it('is ok when Postgres answers SELECT 1 through its adapter, which is then closed', async () => {
      postgresDefault();
      const res = await GET(get());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });
      expect(pgConnect).toHaveBeenCalledWith(PG_DEFAULT.settings, PG_DEFAULT.secrets, { hostPolicy: 'tenant-host-policy', connectTimeoutMs: 5_000 });
      expect(pgRunQuery).toHaveBeenCalledWith('SELECT 1', { maxRows: 1, timeoutMs: expect.any(Number) });
      expect(pgRunQuery.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(5_000);
      expect(pgClose).toHaveBeenCalledOnce();
      expect(getOrCreateConnection).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(console.error).not.toHaveBeenCalled();
    });

    it.each([
      ['the query fails', () => pgRunQuery.mockRejectedValue(new Error('connect ECONNREFUSED db.internal.acme.example:5432 (user qn_reader, password hunter2-pg-secret)'))],
      ['the connect fails', () => pgConnect.mockRejectedValue(new Error('password authentication failed for user "qn_reader" at db.internal.acme.example'))],
    ])('is degraded (200) when Postgres fails (%s), without leaking the error, settings or secrets', async (_label, fail) => {
      postgresDefault();
      fail();
      const res = await GET(get());
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
      for (const leak of ['db.internal', 'qn_reader', 'hunter2', 'ECONNREFUSED', 'PG_PASSWORD', 'PostgreSQL']) expect(text).not.toContain(leak);
      expect(pgConnect).toHaveBeenCalledOnce();
      expect(getOrCreateConnection).not.toHaveBeenCalled();
    });

    it('closes the client when the query outlives the check', async () => {
      postgresDefault();
      let answer: (value: unknown) => void = () => {};
      pgRunQuery.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = GET(get());
        await vi.waitFor(() => expect(pgRunQuery).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await (await pending).json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
      } finally {
        vi.useRealTimers();
      }
      answer({ rows: [] });
      await vi.waitFor(() => expect(pgClose).toHaveBeenCalledOnce());
    });

    it('sends no query on a connect that lands after the deadline, and still closes it', async () => {
      postgresDefault();
      let connected: (value: unknown) => void = () => {};
      pgConnect.mockImplementation(() => new Promise((resolve) => (connected = resolve)));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const pending = GET(get());
        await vi.waitFor(() => expect(pgConnect).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await (await pending).json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
        connected({ runQuery: pgRunQuery, close: pgClose });
        await vi.waitFor(() => expect(pgClose).toHaveBeenCalledOnce());
        expect(pgRunQuery).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('is degraded, logged once and cached, when its secret does not resolve', async () => {
      postgresDefault();
      getDefaultConnection.mockRejectedValue(new Error('Connection "pg": secret reference "secret:PG_PASSWORD" could not be resolved'));
      for (let i = 0; i < 3; i++) {
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
        expect(text).not.toContain('PG_PASSWORD');
      }
      expect(getDefaultConnection).toHaveBeenCalledTimes(1);
      expect(pgConnect).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
    });

    it('is checked once per TTL, like a Snowflake default', async () => {
      postgresDefault();
      for (let i = 0; i < 3; i++) await GET(get());
      expect(pgConnect).toHaveBeenCalledTimes(1);
      expect(pgRunQuery).toHaveBeenCalledTimes(1);
    });
  });

  // The check never starts compute.
  describe('a default whose compute starts on demand', () => {
    const ping = vi.fn();
    const otherDefault = (type: string, settings: Record<string, unknown>, host: (s: Record<string, unknown>) => string | null) => {
      getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError(`connection "x" is ${type}, not Snowflake`));
      getDefaultConnection.mockResolvedValue({ ...PG_DEFAULT, id: 'x', type, settings, adapter: { type, host, connect: (...args: unknown[]) => pgConnect(...args) } });
    };
    beforeEach(() => {
      ping.mockReset().mockResolvedValue(undefined);
    });

    it.each([
      ['databricks', { host: 'dbc-1.cloud.databricks.com', httpPath: '/sql/1.0/warehouses/abc' }, (s: Record<string, unknown>) => s.host as string],
      ['bigquery', { projectId: 'acme' }, () => null],
    ])('checks %s with client.ping, never a query, and closes the client', async (type, settings, host) => {
      otherDefault(type, settings, host);
      pgConnect.mockResolvedValue({ ping, runQuery: pgRunQuery, close: pgClose });
      expect(await (await GET(get())).json()).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });
      expect(ping).toHaveBeenCalledWith({ timeoutMs: expect.any(Number) });
      expect(ping.mock.calls[0][0].timeoutMs).toBeLessThanOrEqual(5_000);
      expect(pgRunQuery).not.toHaveBeenCalled();
      expect(pgClose).toHaveBeenCalledOnce();
    });

    it.each(['SQL warehouse abc is deleted.', 'SQL warehouse abc has failed: its clusters could not be brought up.'])('is degraded (200), without leaking the error, when the ping fails: %s', async (message) => {
      otherDefault('databricks', { host: 'dbc-1.cloud.databricks.com' }, (s) => s.host as string);
      pgConnect.mockResolvedValue({ ping, runQuery: pgRunQuery, close: pgClose });
      ping.mockRejectedValue(new Error(message));
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
      expect(text).not.toMatch(/abc|deleted|failed|clusters|dbc-1/);
      expect(pgRunQuery).not.toHaveBeenCalled();
    });

    it.each([
      ['motherduck', 'md.pg.motherduck.com'],
      ['motherduck', 'MD.PG.MOTHERDUCK.COM.'],
      ['clickhouse', 'abc123.us-east-1.aws.clickhouse.cloud'],
      ['clickhouse', 'ABC123.US-EAST-1.AWS.CLICKHOUSE.CLOUD'],
      ['clickhouse', 'abc123.us-east-1.aws.clickhouse.cloud.'],
      ['redshift', 'wg.123456789012.us-east-1.redshift-serverless.amazonaws.com'],
      ['redshift', 'WG.123456789012.US-EAST-1.REDSHIFT-SERVERLESS.AMAZONAWS.COM'],
      ['redshift', 'wg.123456789012.us-east-1.redshift-serverless.amazonaws.com.'],
      ['redshift', 'wg.123456789012.cn-north-1.redshift-serverless.amazonaws.com.cn'],
      ['redshift', 'WG.123456789012.CN-NORTHWEST-1.REDSHIFT-SERVERLESS.AMAZONAWS.COM.CN.'],
      ['postgres', 'ep-cool-1234-pooler.us-east-2.aws.neon.tech'],
      ['postgres', 'EP-COOL-1234-POOLER.US-EAST-2.AWS.NEON.TECH'],
      ['postgres', 'ep-cool-1234-pooler.us-east-2.aws.neon.tech.'],
    ])('skips %s at %s without connecting: any contact starts billed compute', async (type, host) => {
      otherDefault(type, { host }, (s) => s.host as string);
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { skipped: true } } });
      expect(text).not.toContain(type);
      expect(pgConnect).not.toHaveBeenCalled();
      expect(getOrCreateConnection).not.toHaveBeenCalled();
    });

    it.each([
      ['clickhouse', 'clickhouse.internal.acme.example'],
      ['redshift', 'analytics.abc123.us-east-1.redshift.amazonaws.com'],
      ['redshift', 'analytics.abc123.cn-north-1.redshift.amazonaws.com.cn'],
      ['redshift', 'wg.redshift-serverless.amazonaws.com.cn.example'],
      ['postgres', 'db.internal.acme.example'],
      ['mysql', 'mysql.internal.acme.example'],
    ])('still checks %s at %s with SELECT 1', async (type, host) => {
      otherDefault(type, { host }, (s) => s.host as string);
      expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
      expect(pgRunQuery).toHaveBeenCalledWith('SELECT 1', { maxRows: 1, timeoutMs: expect.any(Number) });
    });
  });

  // An admin turns the check off where the host doesn't show that compute resumes on contact.
  describe('a default whose health check is turned off', () => {
    const summary = (over: Record<string, unknown>) => ({ id: 'x', type: 'postgres', label: 'X', default: true, enabled: true, ...over });

    it.each([
      ['an Aurora Serverless v2 Postgres', 'postgres', 'analytics.cluster-abc123.us-east-1.rds.amazonaws.com'],
      ['an Aurora Serverless v2 MySQL', 'mysql', 'analytics.cluster-abc123.us-east-1.rds.amazonaws.com'],
      ['a custom domain in front of Neon', 'postgres', 'db.acme.example'],
    ])('skips %s without resolving its secrets or connecting', async (_label, type, host) => {
      listConnections.mockResolvedValue([summary({ type, healthCheck: false })]);
      getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError(`connection "x" is ${type}, not Snowflake`));
      getDefaultConnection.mockResolvedValue({ ...PG_DEFAULT, id: 'x', type, settings: { ...PG_DEFAULT.settings, host } });
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { skipped: true } } });
      for (const leak of [type, host, 'rds', 'healthCheck']) expect(text).not.toContain(leak);
      expect(getDefaultCredentials).not.toHaveBeenCalled();
      expect(getDefaultConnection).not.toHaveBeenCalled();
      expect(pgConnect).not.toHaveBeenCalled();
    });

    it('skips a Snowflake default too, opening no login', async () => {
      listConnections.mockResolvedValue([summary({ type: 'snowflake', healthCheck: false })]);
      getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', token: 't' });
      expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { skipped: true } } });
      expect(getOrCreateConnection).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it('still checks the default when only another connection turns it off, or when the default turns it on', async () => {
      postgresDefault();
      listConnections.mockResolvedValue([summary({ id: 'pg', healthCheck: true }), summary({ id: 'other', default: false, healthCheck: false })]);
      expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
      expect(pgRunQuery).toHaveBeenCalledOnce();
    });

    it('does not take a non-default for the default when none is listed first', async () => {
      postgresDefault();
      listConnections.mockResolvedValue([summary({ id: 'other', default: false, healthCheck: false })]);
      expect(await (await GET(get())).json()).toMatchObject({ checks: { warehouse: { ok: true } } });
      expect(pgConnect).toHaveBeenCalledOnce();
    });

    it('caches the skip for the TTL, and a config change (a new version) checks again', async () => {
      listConnections.mockResolvedValue([summary({ healthCheck: false })]);
      for (let i = 0; i < 3; i++) await GET(get());
      expect(listConnections).toHaveBeenCalledTimes(1);

      postgresDefault();
      listConnections.mockResolvedValue([summary({ id: 'pg' })]);
      getDefaultWarehouseFingerprint.mockResolvedValue('v2');
      expect(await (await GET(get())).json()).toMatchObject({ checks: { warehouse: { ok: true } } });
      expect(pgConnect).toHaveBeenCalledOnce();
    });

    it('is degraded, without leaking the error, when the stored connections do not read', async () => {
      listConnections.mockRejectedValue(new Error('connections.app_db.host: Refused: db.internal.acme.example is a private address'));
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
      expect(text).not.toContain('db.internal');
      expect(getDefaultCredentials).not.toHaveBeenCalled();
    });
  });

  // A default whose compute starts on contact, read through its provider's API instead.
  describe('a default with a control plane', () => {
    const NEON_HOST = 'ep-little-smoke-851426.us-east-2.aws.neon.tech';
    const CONTROL_PLANE = { provider: 'neon', apiKeyRef: 'secret:NEON_API_KEY', projectId: 'shiny-wind-028834', endpointId: 'ep-little-smoke-851426' };
    const KEY = 'napi_s3cr3t-key-value';
    const neonDefault = (over: Record<string, unknown> = {}) => {
      getDefaultControlPlane.mockResolvedValue({ id: 'app_db', controlPlane: CONTROL_PLANE });
      listConnections.mockResolvedValue([{ id: 'app_db', type: 'postgres', label: 'App', default: true, enabled: true, ...over }]);
      getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError('connection "app_db" is PostgreSQL, not Snowflake'));
      getDefaultConnection.mockResolvedValue({ ...PG_DEFAULT, id: 'app_db', settings: { ...PG_DEFAULT.settings, host: NEON_HOST }, adapter: { ...PG_DEFAULT.adapter, host: (s: { host: string }) => s.host } });
    };
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const endpoint = (state: string, over: Record<string, unknown> = {}) => reply({ endpoint: { id: 'ep-little-smoke-851426', host: NEON_HOST, current_state: state, disabled: false, ...over } });

    /** Nothing that opens the data plane, resolves its secrets or reads Snowflake ran. */
    const expectNoDataPlane = () => {
      expect(getDefaultConnection).not.toHaveBeenCalled();
      expect(pgConnect).not.toHaveBeenCalled();
      expect(getDefaultCredentials).not.toHaveBeenCalled();
      expect(getOrCreateConnection).not.toHaveBeenCalled();
    };

    it.each(['active', 'idle', 'init'])('reports { ok, latencyMs } for a Neon endpoint that is %s, read from the Neon API under the host policy', async (state) => {
      neonDefault();
      providerFetch.mockResolvedValue(endpoint(state));
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });
      expect(guardedFetch).toHaveBeenCalledWith('tenant-host-policy');
      expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'app_db', 'secret:NEON_API_KEY');
      expect(providerFetch).toHaveBeenCalledOnce();
      const [url, init] = providerFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://console.neon.tech/api/v2/projects/shiny-wind-028834/endpoints/ep-little-smoke-851426');
      expect(init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      for (const leak of [state, 'neon', 'shiny-wind', 'ep-little', KEY]) expect(text).not.toContain(leak);
      expectNoDataPlane();
    });

    it('reads it even when the default turns the health check off: it never connects either way', async () => {
      neonDefault({ healthCheck: false });
      providerFetch.mockResolvedValue(endpoint('idle'));
      expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
      expect(providerFetch).toHaveBeenCalledOnce();
      expectNoDataPlane();
    });

    it.each([
      ['the key is refused', () => providerFetch.mockResolvedValue(reply({ message: `invalid API key ${KEY} for shiny-wind-028834` }, 401))],
      ['the endpoint is gone', () => providerFetch.mockResolvedValue(reply({ message: 'endpoint ep-little-smoke-851426 not found on db-7.neon.internal' }, 404))],
      ['the endpoint is disabled', () => providerFetch.mockResolvedValue(endpoint('idle', { disabled: true }))],
      ['the state is unknown', () => providerFetch.mockResolvedValue(endpoint('hibernating-weirdly'))],
      ['the host policy refuses the API host', () => providerFetch.mockRejectedValue(new Error('"console.neon.tech" resolves to a private network address'))],
    ])('is degraded (200) when %s, with nothing from the provider in the body', async (_label, fail) => {
      neonDefault();
      fail();
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
      for (const leak of [KEY, 'shiny-wind', 'ep-little', 'neon', 'hibernating', 'disabled', 'not found', 'invalid', '401', '404', 'private']) expect(text).not.toContain(leak);
      expect(console.error).toHaveBeenCalledOnce();
      expect(String(vi.mocked(console.error).mock.calls[0])).not.toContain(KEY);
      expectNoDataPlane();
    });

    it('is degraded without a request when its API key does not resolve, logged once and cached', async () => {
      neonDefault();
      resolveConnectionSecret.mockRejectedValue(new Error('Connection "app_db": no org secret named "NEON_API_KEY"'));
      for (let i = 0; i < 3; i++) {
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
        expect(text).not.toContain('NEON_API_KEY');
      }
      expect(providerFetch).not.toHaveBeenCalled();
      expect(resolveConnectionSecret).toHaveBeenCalledOnce();
      expect(console.error).toHaveBeenCalledOnce();
      expectNoDataPlane();
    });

    it('is read once per TTL, and a config change reads it again', async () => {
      neonDefault();
      providerFetch.mockImplementation(async () => endpoint('active'));
      for (let i = 0; i < 3; i++) await GET(get());
      expect(providerFetch).toHaveBeenCalledOnce();
      getDefaultWarehouseFingerprint.mockResolvedValue('v2');
      await GET(get());
      expect(providerFetch).toHaveBeenCalledTimes(2);
    });

    it('gives up at the deadline on a provider that does not answer', async () => {
      neonDefault();
      providerFetch.mockImplementation(() => new Promise(() => {}));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = GET(get());
        await vi.waitFor(() => expect(providerFetch).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await (await pending).json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
      } finally {
        vi.useRealTimers();
      }
      expectNoDataPlane();
    });

    describe('on ClickHouse Cloud', () => {
      const ORG = '4a1b2c3d-1111-4222-8333-444455556666';
      const SERVICE = '9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff';
      const SECRETS: Record<string, string> = { 'secret:CH_KEY_ID': 'ckKeyIdAbC123', 'secret:CH_KEY_SECRET': 'ck_s3cr3t-key-secret' };
      const BASIC = `Basic ${Buffer.from('ckKeyIdAbC123:ck_s3cr3t-key-secret').toString('base64')}`;
      const clickHouseDefault = () => {
        getDefaultControlPlane.mockResolvedValue({
          id: 'events',
          controlPlane: { provider: 'clickhouse-cloud', keyIdRef: 'secret:CH_KEY_ID', keySecretRef: 'secret:CH_KEY_SECRET', organizationId: ORG, serviceId: SERVICE },
        });
        listConnections.mockResolvedValue([{ id: 'events', type: 'clickhouse', label: 'Events', default: true, enabled: true }]);
        getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError('connection "events" is ClickHouse, not Snowflake'));
        resolveConnectionSecret.mockImplementation(async (_org: string, _id: string, ref: string) => SECRETS[ref]);
      };
      const service = (state: string) => reply({ status: 200, requestId: 'r-1', result: { id: SERVICE, name: 'prod-events', state } });
      const never = [ORG, SERVICE, 'prod-events', 'ckKeyIdAbC123', 'ck_s3cr3t', BASIC.slice(6), 'clickhouse'];

      it.each(['running', 'idle', 'awaking', 'starting'])('reports { ok, latencyMs } for a service that is %s, read with basic auth under the host policy', async (state) => {
        clickHouseDefault();
        providerFetch.mockResolvedValue(service(state));
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });
        expect(guardedFetch).toHaveBeenCalledWith('tenant-host-policy');
        expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'events', 'secret:CH_KEY_ID');
        expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'events', 'secret:CH_KEY_SECRET');
        expect(providerFetch).toHaveBeenCalledOnce();
        const [url, init] = providerFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`https://api.clickhouse.cloud/v1/organizations/${ORG}/services/${SERVICE}`);
        expect(init.headers).toMatchObject({ Authorization: BASIC });
        for (const leak of [state, ...never]) expect(text).not.toContain(leak);
        expectNoDataPlane();
      });

      it.each([
        ['the service is stopped', () => providerFetch.mockResolvedValue(service('stopped'))],
        ['the service failed', () => providerFetch.mockResolvedValue(service('failed'))],
        ['the key is refused', () => providerFetch.mockResolvedValue(reply({ status: 401, error: `bad key ckKeyIdAbC123 for ${ORG}` }, 401))],
      ])('is degraded (200) when %s, with nothing from the provider in the body or the key in the log', async (_label, fail) => {
        clickHouseDefault();
        fail();
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
        for (const leak of ['stopped', 'failed', 'bad key', '401', ...never]) expect(text).not.toContain(leak);
        expect(console.error).toHaveBeenCalledOnce();
        const logged = String(vi.mocked(console.error).mock.calls[0]);
        for (const leak of [ORG, SERVICE, 'ckKeyIdAbC123', 'ck_s3cr3t', BASIC.slice(6)]) expect(logged).not.toContain(leak);
        expectNoDataPlane();
      });
    });

    describe('on Redshift Serverless', () => {
      const KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
      const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
      const SECRETS: Record<string, string> = { 'secret:AWS_KEY_ID': KEY_ID, 'secret:AWS_SECRET': SECRET };
      const redshiftDefault = () => {
        getDefaultControlPlane.mockResolvedValue({
          id: 'warehouse',
          controlPlane: { provider: 'redshift-serverless', accessKeyIdRef: 'secret:AWS_KEY_ID', secretAccessKeyRef: 'secret:AWS_SECRET', region: 'eu-west-1', workgroupName: 'analytics' },
        });
        listConnections.mockResolvedValue([{ id: 'warehouse', type: 'redshift', label: 'Warehouse', default: true, enabled: true }]);
        getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError('connection "warehouse" is Redshift, not Snowflake'));
        resolveConnectionSecret.mockImplementation(async (_org: string, _id: string, ref: string) => SECRETS[ref]);
      };
      const workgroup = (status: string) =>
        reply({ workgroup: { workgroupName: 'analytics', namespaceName: 'prod', endpoint: { address: 'analytics.123456789012.eu-west-1.redshift-serverless.amazonaws.com' }, status } });
      const never = [KEY_ID, SECRET, 'analytics', 'prod', '123456789012', 'eu-west-1', 'redshift'];

      it('reports { ok, latencyMs } for an AVAILABLE workgroup, read with a signed GetWorkgroup under the host policy', async () => {
        redshiftDefault();
        providerFetch.mockResolvedValue(workgroup('AVAILABLE'));
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });
        expect(guardedFetch).toHaveBeenCalledWith('tenant-host-policy');
        expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'warehouse', 'secret:AWS_KEY_ID');
        expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'warehouse', 'secret:AWS_SECRET');
        expect(providerFetch).toHaveBeenCalledOnce();
        const [url, init] = providerFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://redshift-serverless.eu-west-1.amazonaws.com/');
        expect(init).toMatchObject({ method: 'POST', body: '{"workgroupName":"analytics"}' });
        expect(init.headers).toMatchObject({
          'X-Amz-Target': 'RedshiftServerless.GetWorkgroup',
          Authorization: expect.stringMatching(
            /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/redshift-serverless\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/,
          ),
        });
        expect(JSON.stringify(init)).not.toContain(SECRET);
        for (const leak of ['AVAILABLE', ...never]) expect(text).not.toContain(leak);
        expectNoDataPlane();
      });

      it.each([
        ['the workgroup is MODIFYING', () => providerFetch.mockResolvedValue(workgroup('MODIFYING'))],
        ['the workgroup is DELETING', () => providerFetch.mockResolvedValue(workgroup('DELETING'))],
        ['the signature is refused', () => providerFetch.mockResolvedValue(reply({ __type: 'InvalidSignatureException', message: `key ${KEY_ID} signature mismatch for analytics` }, 403))],
      ])('is degraded (200) when %s, with nothing from the provider in the body or the key in the log', async (_label, fail) => {
        redshiftDefault();
        fail();
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
        for (const leak of ['MODIFYING', 'DELETING', 'InvalidSignature', 'mismatch', '403', ...never]) expect(text).not.toContain(leak);
        expect(console.error).toHaveBeenCalledOnce();
        const logged = String(vi.mocked(console.error).mock.calls[0]);
        for (const leak of [KEY_ID, SECRET, 'analytics', 'InvalidSignature', 'mismatch']) expect(logged).not.toContain(leak);
        expectNoDataPlane();
      });
    });

    describe('on Aurora', () => {
      const KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
      const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
      const SECRETS: Record<string, string> = { 'secret:AWS_KEY_ID': KEY_ID, 'secret:AWS_SECRET': SECRET };
      const HOST = 'analytics-cluster.cluster-cbfvmgb0y5fy.eu-west-1.rds.amazonaws.com';
      const auroraDefault = (type: 'postgres' | 'mysql', over: Record<string, unknown> = {}) => {
        getDefaultControlPlane.mockResolvedValue({
          id: 'app_db',
          controlPlane: { provider: 'aurora', accessKeyIdRef: 'secret:AWS_KEY_ID', secretAccessKeyRef: 'secret:AWS_SECRET', region: 'eu-west-1', dbClusterIdentifier: 'analytics-cluster' },
        });
        listConnections.mockResolvedValue([{ id: 'app_db', type, label: 'App', default: true, enabled: true, ...over }]);
        getDefaultCredentials.mockRejectedValue(new OtherEngineConnectionError(`connection "app_db" is ${type}, not Snowflake`));
        getDefaultConnection.mockResolvedValue({ ...PG_DEFAULT, id: 'app_db', type, settings: { ...PG_DEFAULT.settings, host: HOST } });
        resolveConnectionSecret.mockImplementation(async (_org: string, _id: string, ref: string) => SECRETS[ref]);
      };
      const xml = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/xml' } });
      const cluster = (status: string) =>
        xml(
          `<DescribeDBClustersResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/"><DescribeDBClustersResult><DBClusters><DBCluster><Status>${status}</Status><DBClusterIdentifier>analytics-cluster</DBClusterIdentifier><Endpoint>${HOST}</Endpoint><DBClusterMembers><DBClusterMember><DBInstanceIdentifier>analytics-writer</DBInstanceIdentifier><IsClusterWriter>true</IsClusterWriter></DBClusterMember></DBClusterMembers></DBCluster></DBClusters></DescribeDBClustersResult><ResponseMetadata><RequestId>d682b02c</RequestId></ResponseMetadata></DescribeDBClustersResponse>`,
        );
      // The writer instance named in the cluster reply.
      const instance = (status: string) =>
        xml(
          `<DescribeDBInstancesResponse xmlns="http://rds.amazonaws.com/doc/2014-10-31/"><DescribeDBInstancesResult><DBInstances><DBInstance><DBInstanceIdentifier>analytics-writer</DBInstanceIdentifier><DBInstanceStatus>${status}</DBInstanceStatus></DBInstance></DBInstances></DescribeDBInstancesResult><ResponseMetadata><RequestId>d682b02c</RequestId></ResponseMetadata></DescribeDBInstancesResponse>`,
        );
      const replies = (clusterStatus: string, writerStatus: string) => providerFetch.mockResolvedValueOnce(cluster(clusterStatus)).mockResolvedValueOnce(instance(writerStatus));
      const never = [KEY_ID, SECRET, 'analytics-cluster', 'analytics-writer', 'cbfvmgb0y5fy', 'eu-west-1', 'rds', 'aurora', 'd682b02c'];

      it.each(['postgres', 'mysql'] as const)('reports { ok, latencyMs } for an available cluster behind a %s default, read with a signed DescribeDBClusters under the host policy', async (type) => {
        auroraDefault(type);
        replies('available', 'available');
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });
        expect(guardedFetch).toHaveBeenCalledWith('tenant-host-policy');
        expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'app_db', 'secret:AWS_KEY_ID');
        expect(resolveConnectionSecret).toHaveBeenCalledWith(expect.any(String), 'app_db', 'secret:AWS_SECRET');
        expect(providerFetch).toHaveBeenCalledTimes(2);
        expect(providerFetch.mock.calls[1]).toEqual(['https://rds.eu-west-1.amazonaws.com/', expect.objectContaining({ method: 'POST', body: 'Action=DescribeDBInstances&Version=2014-10-31&DBInstanceIdentifier=analytics-writer' })]);
        const [url, init] = providerFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe('https://rds.eu-west-1.amazonaws.com/');
        expect(init).toMatchObject({ method: 'POST', body: 'Action=DescribeDBClusters&Version=2014-10-31&DBClusterIdentifier=analytics-cluster' });
        expect(init.headers).toMatchObject({
          Authorization: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/rds\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/),
        });
        expect(JSON.stringify(init)).not.toContain(SECRET);
        for (const leak of ['available', type, ...never]) expect(text).not.toContain(leak);
        expectNoDataPlane();
      });

      it('reads it even when the default turns the health check off: it never connects either way', async () => {
        auroraDefault('postgres', { healthCheck: false });
        replies('available', 'available');
        expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
        expect(providerFetch).toHaveBeenCalledTimes(2);
        expectNoDataPlane();
      });

      it.each([
        ['the cluster is stopped', () => providerFetch.mockResolvedValue(cluster('stopped'))],
        ['the cluster is failing over', () => providerFetch.mockResolvedValue(cluster('failing-over'))],
        ['the cluster is available but its writer is storage-full', () => replies('available', 'storage-full')],
        ['the cluster is available but its writer has incompatible parameters', () => replies('available', 'incompatible-parameters')],
        ['the reply is not XML', () => providerFetch.mockResolvedValue(xml(`<html>proxy error for ${KEY_ID}`))],
        [
          'the signature is refused',
          () =>
            providerFetch.mockResolvedValue(
              xml(`<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code><Message>key ${KEY_ID} signature mismatch for analytics-cluster</Message></Error></ErrorResponse>`, 403),
            ),
        ],
      ])('is degraded (200) when %s, with nothing from the provider in the body or the key in the log', async (_label, fail) => {
        auroraDefault('postgres');
        fail();
        const text = await (await GET(get())).text();
        expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
        for (const leak of ['stopped', 'failing-over', 'storage-full', 'incompatible', 'proxy error', 'SignatureDoesNotMatch', 'mismatch', '403', ...never]) expect(text).not.toContain(leak);
        expect(console.error).toHaveBeenCalledOnce();
        const logged = String(vi.mocked(console.error).mock.calls[0]);
        for (const leak of [KEY_ID, SECRET, 'analytics-cluster', 'analytics-writer', 'cbfvmgb0y5fy', 'SignatureDoesNotMatch', 'mismatch', 'proxy error']) expect(logged).not.toContain(leak);
        expectNoDataPlane();
      });
    });

    it('is still skipped without a control plane: no request, no connection', async () => {
      neonDefault();
      getDefaultControlPlane.mockResolvedValue(null);
      expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { skipped: true } } });
      expect(guardedFetch).not.toHaveBeenCalled();
      expect(providerFetch).not.toHaveBeenCalled();
      expect(resolveConnectionSecret).not.toHaveBeenCalled();
      expect(pgConnect).not.toHaveBeenCalled();
    });

    it('is degraded, without leaking the error, when the stored connections do not read', async () => {
      getDefaultControlPlane.mockRejectedValue(new Error('connections.app_db.controlPlane.projectId: invalid for shiny-wind-028834'));
      const text = await (await GET(get())).text();
      expect(JSON.parse(text)).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
      expect(text).not.toContain('shiny-wind');
      expect(providerFetch).not.toHaveBeenCalled();
      expectNoDataPlane();
    });
  });

  it('checks a Snowflake default as a Snowflake login, as before, and never through the adapters', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'a', username: 'u', privateKey: 'k', warehouse: 'WH' });
    expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
    expect(getOrCreateConnection).toHaveBeenCalledWith('health-check-default', { account: 'a', username: 'u', privateKey: 'k', warehouse: 'WH' });
    expect(execute).toHaveBeenCalledOnce();
    expect(getDefaultConnection).not.toHaveBeenCalled();
    expect(pgConnect).not.toHaveBeenCalled();
  });

  // The Snowflake check goes through the adapter's client, sending what it sent before.
  describe('a Snowflake default, through the adapter client', () => {
    const SNOWFLAKE = { account: 'a', username: 'u', token: 't' };

    it("pings the pooled health-check login with the client's ping", async () => {
      const ping = vi.spyOn(SnowflakeClient.prototype, 'ping');
      getDefaultCredentials.mockReturnValue(SNOWFLAKE);
      expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
      expect(ping).toHaveBeenCalledOnce();
      expect(getOrCreateConnection).toHaveBeenCalledWith('health-check-default', SNOWFLAKE);
    });

    it('sends exactly SELECT 1, with no statement parameters and nothing before it: no warehouse resumes', async () => {
      getDefaultCredentials.mockReturnValue(SNOWFLAKE);
      await GET(get());
      expect(execute.mock.calls.map(([options]) => options.sqlText)).toEqual(['SELECT 1']);
      expect(execute.mock.calls[0][0].parameters).toBeUndefined();
    });

    it('answers kube probes with the same body, status and headers as before', async () => {
      getDefaultCredentials.mockReturnValue(SNOWFLAKE);
      const ok = await GET(get());
      expect(ok.status).toBe(200);
      expect(ok.headers.get('cache-control')).toBe('no-store');
      expect(await ok.json()).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: true, latencyMs: expect.any(Number) } } });

      vi.resetModules();
      ({ GET } = await import('./route'));
      execute.mockImplementation(answering(new Error('JWT token is invalid for user u')));
      const degraded = await GET(get());
      expect(degraded.status).toBe(200);
      expect(degraded.headers.get('cache-control')).toBe('no-store');
      const text = await degraded.text();
      expect(JSON.parse(text)).toEqual({ status: 'degraded', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
      expect(text).not.toMatch(/JWT|token/);

      poolQuery.mockRejectedValue(new Error('down'));
      const down = await GET(get());
      expect(down.status).toBe(503);
      expect(await down.json()).toEqual({ status: 'error', checks: { db: { ok: false, latencyMs: expect.any(Number) }, warehouse: { ok: false, latencyMs: expect.any(Number) } } });
    });

    it('keeps the login after a good check, and drops it after a failed query or login so the next check logs in again', async () => {
      getDefaultCredentials.mockReturnValue(SNOWFLAKE);
      await GET(get());
      expect(closeSessionConnection).not.toHaveBeenCalled();

      vi.resetModules();
      ({ GET } = await import('./route'));
      execute.mockImplementation(answering(new Error('Connection was terminated')));
      await GET(get());
      expect(closeSessionConnection).toHaveBeenCalledExactlyOnceWith('health-check-default');

      vi.resetModules();
      ({ GET } = await import('./route'));
      closeSessionConnection.mockClear();
      getOrCreateConnection.mockRejectedValue(new Error('Incorrect username or password was specified.'));
      expect(await (await GET(get())).json()).toMatchObject({ status: 'degraded', checks: { warehouse: { ok: false } } });
      expect(closeSessionConnection).toHaveBeenCalledExactlyOnceWith('health-check-default');
    });
  });

  it('checks the SNOWFLAKE_* env fallback as a Snowflake login, as before, and skips it when the env configures none', async () => {
    getDefaultCredentials.mockReturnValue({ account: 'env-acct', username: 'env-user', token: 't' });
    expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { ok: true } } });
    expect(getOrCreateConnection).toHaveBeenCalledWith('health-check-default', { account: 'env-acct', username: 'env-user', token: 't' });

    vi.resetModules();
    ({ GET } = await import('./route'));
    getDefaultCredentials.mockReturnValue(null);
    expect(await (await GET(get())).json()).toMatchObject({ status: 'ok', checks: { warehouse: { skipped: true } } });
    expect(getDefaultConnection).not.toHaveBeenCalled();
    expect(pgConnect).not.toHaveBeenCalled();
  });

  it('full check is 503 when the DB fails', async () => {
    poolQuery.mockRejectedValue(new Error('down'));
    const res = await GET(get());
    expect(res.status).toBe(503);
    expect((await res.json()).status).toBe('error');
  });
});

describe('GET /api/health: connections, to an admin of their org only', () => {
  const ORG = 'org-acme';
  const health = (over: Record<string, unknown> = {}) => ({ consecutiveFailures: 0, failingSince: null, lastQueryOkAt: null, lastQueryErrorAt: null, lastQueryError: null, failureNotifiedAt: null, ...over });
  const asAdmin = () => {
    requireAdmin.mockResolvedValue({ email: 'admin@acme.example', profileId: 'p1', orgId: ORG });
    listPortableConnections.mockResolvedValue([
      { id: 'marketing', type: 'bigquery', label: 'Marketing', default: true, enabled: true },
      { id: 'app_db', type: 'postgres', label: 'Product database', default: false, enabled: true },
      { id: 'old', type: 'mysql', label: 'Old', default: false, enabled: false },
    ]);
    getConnectionStates.mockResolvedValue([
      {
        connectionId: 'marketing',
        lastTest: { at: new Date('2026-12-01T08:00:00Z'), ok: true, latencyMs: 90, error: null },
        lastSchemaRefresh: null,
        health: health({ consecutiveFailures: 3, failingSince: new Date('2026-12-01T09:12:00Z'), lastQueryError: 'auth invalid_grant' }),
      },
      { connectionId: 'app_db', lastTest: { at: new Date('2026-12-01T08:00:00Z'), ok: false, latencyMs: 30, error: 'Sign in: password authentication failed for qn_reader at db.internal.acme.example' }, lastSchemaRefresh: null, health: health() },
      { connectionId: 'old', lastTest: null, lastSchemaRefresh: null, health: health() },
    ]);
  };

  it('gives a signed-out caller, as a probe is, no connections: not even their names', async () => {
    asAdmin();
    requireAdmin.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    const res = await GET(get());
    const body = await res.json();
    expect(body).toEqual({ status: 'ok', checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { skipped: true } } });
    expect(listPortableConnections).not.toHaveBeenCalled();
    expect(getConnectionStates).not.toHaveBeenCalled();
  });

  it('gives a signed-in member who is not an admin none either', async () => {
    asAdmin();
    requireAdmin.mockResolvedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    expect(await (await GET(get())).json()).not.toHaveProperty('connections');
    expect(getConnectionStates).not.toHaveBeenCalled();
  });

  it('never reads the caller on the live and ready probes', async () => {
    asAdmin();
    await GET(get('?probe=live'));
    await GET(get('?probe=ready'));
    expect(requireAdmin).not.toHaveBeenCalled();
  });

  it("gives an admin their org's connections with each status, the failing one's since and code, and nothing else", async () => {
    asAdmin();
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      // A failing connection is the org's, not the deployment's: the status stays.
      status: 'ok',
      checks: { db: { ok: true, latencyMs: expect.any(Number) }, warehouse: { skipped: true } },
      connections: [
        { id: 'marketing', label: 'Marketing', type: 'bigquery', default: true, status: 'failing', failingSince: '2026-12-01T09:12:00.000Z', error: 'auth invalid_grant' },
        { id: 'app_db', label: 'Product database', type: 'postgres', default: false, status: 'test-failed' },
        { id: 'old', label: 'Old', type: 'mysql', default: false, status: 'disabled' },
      ],
    });
    expect(listPortableConnections).toHaveBeenCalledWith(ORG);
    expect(getConnectionStates).toHaveBeenCalledWith(ORG);
    // The stored test error (hosts, users) stays in Settings → Databases.
    expect(text).not.toMatch(/qn_reader|db\.internal|password authentication/);
    // Read from the app database only: no connection opened.
    expect(pgConnect).not.toHaveBeenCalled();
    expect(getDefaultConnection).not.toHaveBeenCalled();
  });

  it("leaves the connections out, logging only the error's class, when they can't be read", async () => {
    asAdmin();
    getConnectionStates.mockRejectedValue(new Error('connect ECONNREFUSED app-db.internal:5432'));
    const body = await (await GET(get())).json();
    expect(body).not.toHaveProperty('connections');
    expect(body.status).toBe('ok');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('app-db.internal');

    requireAdmin.mockRejectedValue(new Error('session store down at auth.internal'));
    expect(await (await GET(get())).json()).not.toHaveProperty('connections');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('auth.internal');
  });

  it('answers without the connections at the deadline when the app database stalls', async () => {
    asAdmin();
    getConnectionStates.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = GET(get());
      await vi.waitFor(() => expect(getConnectionStates).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5_000);
      const body = await (await pending).json();
      expect(body).not.toHaveProperty('connections');
      expect(body.status).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });
});
