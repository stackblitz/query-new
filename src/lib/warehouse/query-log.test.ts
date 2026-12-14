import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryUsage } from './types';

// The insert is a thenable like drizzle's: the test settles it by hand to show
// the query never waits for it.
const insert = vi.hoisted(() => ({
  values: vi.fn(),
  settle: null as null | { resolve: () => void; reject: (e: unknown) => void },
}));
const pool = vi.hoisted(() => ({ waitingCount: 0, totalCount: 2, idleCount: 2, options: { max: 10 } }));
vi.mock('@/lib/db', () => ({
  getPool: () => pool,
  db: {
    insert: () => ({
      values: (row: unknown) => {
        insert.values(row);
        return new Promise<void>((resolve, reject) => {
          insert.settle = { resolve, reject };
        });
      },
    }),
  },
}));

// The limits themselves are warehouse-limits.test.ts's; here, only that withQueryLog applies them.
const limits = vi.hoisted(() => ({ admit: vi.fn(async (_orgId: string) => {}), note: vi.fn() }));
vi.mock('./warehouse-limits', () => ({ admitWarehouseQuery: limits.admit, noteWarehouseQueryDuration: limits.note }));

// The rules themselves are table-access.test.ts's; here, only that every query path checks them first.
const access = vi.hoisted(() => ({ assert: vi.fn(async (_log: unknown, _sql: string) => {}) }));
vi.mock('./table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('./table-access')>()), assertTableAccess: access.assert }));

// What counts against health is query-health.test.ts's; here, only that withQueryLog reports each outcome.
const health = vi.hoisted(() => ({ track: vi.fn(), outcome: vi.fn(async (_outcome: unknown) => {}) }));
vi.mock('@/lib/warehouse/query-health', () => ({ trackQueryHealth: health.track }));

const { agentQueryLog, capSql, MAX_LOGGED_SQL_BYTES, queryLogUser, REFUSED_SQL_PLACEHOLDER, skippedQueryLogWrites, sqlDigest, withQueryLog } = await import('./query-log');
const { pooledSnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake');
const { MAX_LOGGED_ERROR_CODE_LENGTH, QueryRefusedError, queryErrorCode, WarehouseLimitError } = await import('./query-errors');
const { pgErrorCode } = await import('@/lib/warehouse/adapters/postgres');
const { mysqlErrorCode } = await import('@/lib/warehouse/adapters/mysql');
const { bigQueryErrorCode, BytesCapError } = await import('@/lib/warehouse/adapters/bigquery');
const { DatabricksError, databricksErrorCode } = await import('@/lib/warehouse/adapters/databricks');
const { ClickHouseProfileError, clickHouseErrorCode } = await import('@/lib/warehouse/adapters/clickhouse');
const { snowflakeErrorCode } = await import('@/lib/warehouse/adapters/snowflake');
const { runOnOtherEngine } = await import('@/lib/warehouse/saved-sql');
const { executeQuerySnowflake } = await import('@/lib/agent/tools/snowflake');
const { runBoundAppQuery } = await import('@/lib/agent/tools/workflow-app');
const { TableAccessRefusedError } = await import('./table-access');

const log = { orgId: 'org-a', userId: 'user-1', purpose: 'download', sessionId: 'session-1', connectionId: 'marketing' } as const;
const SQL = "SELECT * FROM customers WHERE email = 'ann@acme.com'";

beforeEach(() => {
  insert.values.mockReset();
  insert.settle = null;
  Object.assign(pool, { waitingCount: 0, totalCount: 2, idleCount: 2 });
  limits.admit.mockReset().mockResolvedValue(undefined);
  access.assert.mockReset().mockResolvedValue(undefined);
  limits.note.mockReset();
  health.outcome.mockClear();
  health.track.mockReset().mockReturnValue(health.outcome);
});

describe('withQueryLog', () => {
  it('records the full SQL, its digest, the rows and the refs once the query succeeds', async () => {
    const result = await withQueryLog(log, SQL, async () => ({ rows: [1, 2, 3] }), (r) => r.rows.length, queryErrorCode);
    expect(result).toEqual({ rows: [1, 2, 3] });
    expect(insert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-a',
        userId: 'user-1',
        purpose: 'download',
        sessionId: 'session-1',
        runId: null,
        connectionId: 'marketing',
        sqlText: SQL,
        sqlDigest: sqlDigest(SQL),
        rowCount: 3,
        errorCode: null,
      }),
    );
  });

  it("returns without waiting for the write, and a failed write only logs the digest and code", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await withQueryLog(log, SQL, async () => [], () => 0, queryErrorCode);
    expect(insert.settle).not.toBeNull(); // still pending, and the query already returned
    insert.settle!.reject(Object.assign(new Error(`Failed query: insert ... params: ${SQL}`), { cause: { code: '23503' } }));
    await new Promise((r) => setTimeout(r, 0));
    const line = String(error.mock.calls[0]?.[0]);
    expect(line).toContain(sqlDigest(SQL));
    expect(line).toContain('23503');
    expect(line).not.toContain('customers');
    error.mockRestore();
  });

  it('records a failed query with its code, no row count, and rethrows', async () => {
    const failure = new Error('Query execution failed', { cause: { sqlState: '42S02' } });
    await expect(withQueryLog(log, SQL, async () => { throw failure; }, () => 0, queryErrorCode)).rejects.toBe(failure);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: SQL, rowCount: null, errorCode: 'SQLSTATE 42S02' }));
  });

  it('records the bytes the engine reported, and none without a reader, for a failure or a value the column cannot hold', async () => {
    const ran = async () => ({ rows: [1], usage: { durationMs: 5, bytesProcessed: 10_485_760 } });
    await withQueryLog(log, SQL, ran, (r) => r.rows.length, queryErrorCode, (r) => r.usage.bytesProcessed);
    expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ rowCount: 1, bytesProcessed: 10_485_760 }));
    await withQueryLog(log, SQL, ran, (r) => r.rows.length, queryErrorCode);
    expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: null }));
    for (const bytes of [undefined, -1, 1.5, Number.NaN, 2 ** 60]) {
      await withQueryLog(log, SQL, async () => bytes, () => 0, queryErrorCode, (b) => b);
      expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: null, errorCode: null }));
    }
    const result = await withQueryLog(log, SQL, async () => 'ran', () => 0, queryErrorCode, () => { throw new Error('bad shape'); });
    expect(result).toBe('ran');
    expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: null, errorCode: null }));
    await expect(withQueryLog(log, SQL, async () => { throw new Error('boom'); }, () => 0, queryErrorCode, () => 42)).rejects.toThrow('boom');
    expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: null }));
  });

  it('records a successful query as a success, without a row count, when rowCountOf throws', async () => {
    const result = await withQueryLog(log, SQL, async () => 'ran', () => { throw new Error('bad shape'); }, queryErrorCode);
    expect(result).toBe('ran');
    expect(insert.values).toHaveBeenCalledTimes(1);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: SQL, rowCount: null, errorCode: null }));
  });

  it('stores at most 64 KB of the SQL, marked truncated, while the digest covers all of it', async () => {
    const long = 'SELECT ' + "'é'".repeat(30_000);
    await withQueryLog(log, long, async () => [], () => 0, queryErrorCode);
    const row = insert.values.mock.calls[0][0];
    expect(row.sqlTruncated).toBe(true);
    expect(Buffer.byteLength(row.sqlText)).toBeLessThanOrEqual(MAX_LOGGED_SQL_BYTES);
    expect(long.startsWith(row.sqlText)).toBe(true);
    expect(row.sqlDigest).toBe(sqlDigest(long));
    expect(capSql(SQL)).toEqual({ text: SQL, truncated: false });
  });

  it('records the impersonating admin as the acting user', async () => {
    await withQueryLog({ ...log, ...queryLogUser({ id: 'user-1', realUserId: 'admin-9' }) }, SQL, async () => [], () => 0, queryErrorCode);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', actingUserId: 'admin-9' }));
    expect(queryLogUser({ id: 'user-1' })).toEqual({ userId: 'user-1', actingUserId: null });
  });

  it('skips the write while the pool is busy, counting it and warning at most once a minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = skippedQueryLogWrites();
    Object.assign(pool, { waitingCount: 1 });
    await withQueryLog(log, SQL, async () => [], () => 0, queryErrorCode);
    Object.assign(pool, { waitingCount: 0, totalCount: 10, idleCount: 0 });
    const result = await withQueryLog(log, SQL, async () => 'ran', () => 0, queryErrorCode);
    expect(result).toBe('ran');
    expect(insert.values).not.toHaveBeenCalled();
    expect(skippedQueryLogWrites()).toBe(before + 2);
    expect(warn).toHaveBeenCalledTimes(1);
    Object.assign(pool, { totalCount: 10, idleCount: 1 });
    await withQueryLog(log, SQL, async () => [], () => 0, queryErrorCode);
    expect(insert.values).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('records nothing without a context', async () => {
    await withQueryLog(undefined, SQL, async () => [], () => 0, queryErrorCode);
    expect(insert.values).not.toHaveBeenCalled();
    expect(limits.admit).not.toHaveBeenCalled();
  });

  it("checks the org's warehouse limits before the query, and counts its duration after", async () => {
    await withQueryLog(log, SQL, async () => [], () => 0, queryErrorCode);
    expect(limits.admit).toHaveBeenCalledWith('org-a');
    expect(limits.note).toHaveBeenCalledWith('org-a', expect.any(Number));
    // A failed query used warehouse time too.
    await expect(withQueryLog(log, SQL, async () => { throw new Error('boom'); }, () => 0, queryErrorCode)).rejects.toThrow('boom');
    expect(limits.note).toHaveBeenCalledTimes(2);
  });

  it("refuses over a limit without running the query, logging it as 'refused-by-limit' without its text", async () => {
    const refusal = new WarehouseLimitError('warehouseQueriesPerHour', 'Over the limit.');
    limits.admit.mockRejectedValue(refusal);
    const run = vi.fn(async () => []);
    await expect(withQueryLog(log, SQL, run, () => 0, queryErrorCode)).rejects.toBe(refusal);
    expect(run).not.toHaveBeenCalled();
    expect(limits.note).not.toHaveBeenCalled();
    expect(insert.values).toHaveBeenCalledWith(
      expect.objectContaining({ sqlText: REFUSED_SQL_PLACEHOLDER, sqlDigest: sqlDigest(SQL), rowCount: null, durationMs: 0, errorCode: 'refused-by-limit', connectionId: 'marketing' }),
    );
  });

  it("reports the outcome to the connection's health, tracked from the query's start (W.12)", async () => {
    const run = vi.fn(async () => {
      expect(health.track).toHaveBeenCalledWith('org-a', 'marketing', { at: expect.any(Date), busy: expect.any(Function) });
      return 'ran';
    });
    const before = Date.now();
    await withQueryLog(log, SQL, run, () => 0, queryErrorCode);
    expect(run).toHaveBeenCalled();
    expect(health.track.mock.calls[0][2].at.getTime()).toBeGreaterThanOrEqual(before);
    expect(health.outcome).toHaveBeenCalledWith({ ok: true });

    const failure = new Error('password authentication failed', { cause: { code: '28P01' } });
    await expect(withQueryLog(log, SQL, async () => { throw failure; }, () => 0, queryErrorCode)).rejects.toBe(failure);
    expect(health.outcome).toHaveBeenLastCalledWith({ ok: false, error: failure });
    expect(health.outcome).toHaveBeenCalledTimes(2);
  });

  it("leaves health out for a query refused by a limit (nothing ran), and without the connection's id", async () => {
    limits.admit.mockRejectedValueOnce(new WarehouseLimitError('warehouseQueriesPerHour', 'Over the limit.'));
    await expect(withQueryLog(log, SQL, async () => [], () => 0, queryErrorCode)).rejects.toBeInstanceOf(WarehouseLimitError);
    await withQueryLog({ ...log, connectionId: null }, SQL, async () => [], () => 0, queryErrorCode);
    expect(health.track).not.toHaveBeenCalled();
  });

  it('runs without a check when the caller already applied the limits (skipLimitCheck)', async () => {
    limits.admit.mockRejectedValue(new WarehouseLimitError('warehouseQueriesPerHour', 'Over the limit.'));
    expect(await withQueryLog({ ...log, skipLimitCheck: true }, SQL, async () => 'ran', () => 0, queryErrorCode)).toBe('ran');
    expect(limits.admit).not.toHaveBeenCalled();
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: SQL, errorCode: null }));
  });
});

// As every caller runs a Snowflake query: SnowflakeClient.runQuery, whose read-only guard refuses it, inside withQueryLog.
describe('a refused query', () => {
  const runLogged = (connection: unknown, sql: string) => {
    const client = pooledSnowflakeClient(connection as never);
    return withQueryLog(log, sql, () => client.runQuery(sql, { maxRows: 10, timeoutMs: 10_000 }), (r) => r.rows.length, (e) => client.errorCode(e));
  };

  it("is logged as 'refused' without running it, keeping only its digest", async () => {
    const connection = { execute: vi.fn() };
    await expect(runLogged(connection, 'DELETE FROM customers')).rejects.toBeInstanceOf(QueryRefusedError);
    expect(connection.execute).not.toHaveBeenCalled();
    expect(insert.values).toHaveBeenCalledWith(
      expect.objectContaining({ sqlText: REFUSED_SQL_PLACEHOLDER, sqlTruncated: false, sqlDigest: sqlDigest('DELETE FROM customers'), errorCode: 'refused', connectionId: 'marketing' }),
    );
  });

  it('never stores the password or key literal of a refused statement', async () => {
    for (const secret of ["ALTER USER svc SET PASSWORD='Hunter2-secret'", "CREATE STAGE s URL='s3://b' CREDENTIALS=(AWS_KEY_ID='AKIA' AWS_SECRET_KEY='Hunter2-secret')"]) {
      insert.values.mockReset();
      await expect(runLogged({ execute: vi.fn() }, secret)).rejects.toBeInstanceOf(QueryRefusedError);
      const row = insert.values.mock.calls[0][0];
      expect(row.sqlText).toBe(REFUSED_SQL_PLACEHOLDER);
      expect(JSON.stringify(row)).not.toContain('Hunter2-secret');
      expect(row.sqlDigest).toBe(sqlDigest(secret));
    }
  });
});

// A failed query is recorded under its engine's own code (WarehouseClient.errorCode), as its adapter
// reads it. Snowflake's queryErrorCode, which history used for every engine, read most of these differently.
describe("a failed query on each engine", () => {
  // As the adapters throw them: our wrapper with the driver's error as the cause; Databricks' own DatabricksError.
  const wrapped = (cause: object) => new Error('Query execution failed: x', { cause });
  const driver = (fields: object) => Object.assign(new Error('x'), fields);
  it.each([
    // [engine, its adapter's errorCode, the failure, recorded now, what Snowflake's rule recorded]
    ['postgres', pgErrorCode, wrapped(driver({ code: '42P01' })), 'SQLSTATE 42P01', 'code 42P01'],
    ['redshift', pgErrorCode, wrapped(driver({ code: '42703' })), 'SQLSTATE 42703', 'code 42703'],
    ['motherduck', pgErrorCode, wrapped(driver({ code: 'XX000' })), 'SQLSTATE XX000', 'code XX000'],
    ['mysql', mysqlErrorCode, wrapped(driver({ errno: 1105, sqlState: 'HY000', code: 'ER_UNKNOWN_ERROR' })), 'errno 1105', 'SQLSTATE HY000'],
    ['bigquery', bigQueryErrorCode, wrapped(driver({ code: 400, errors: [{ reason: 'invalidQuery', message: 'x' }] })), 'reason invalidQuery', 'code 400'],
    ['databricks', databricksErrorCode, new DatabricksError('[TABLE_OR_VIEW_NOT_FOUND] x', { errorCode: 'BAD_REQUEST', sqlState: '42P01' }), 'SQLSTATE 42P01', 'no code'],
    ['clickhouse', clickHouseErrorCode, new ClickHouseProfileError('readonly=2', { cause: driver({ code: '164' }) }), 'profile', 'code 164'],
    ['snowflake', snowflakeErrorCode, wrapped({ sqlState: '42S02', code: 2003 }), 'SQLSTATE 42S02', 'SQLSTATE 42S02'],
  ] as const)('%s: its own code', async (_engine, errorCode, failure, recorded, snowflakeReading) => {
    await expect(withQueryLog(log, SQL, async () => { throw failure; }, () => 0, errorCode)).rejects.toBe(failure);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: SQL, rowCount: null, errorCode: recorded }));
    expect(queryErrorCode(failure)).toBe(snowflakeReading);
  });

  it("keeps a refusal's text out under the engine's own code: BigQuery's byte cap is 'refused-bytes'", async () => {
    await expect(withQueryLog(log, SQL, async () => { throw new BytesCapError(2e12, 1e10); }, () => 0, bigQueryErrorCode)).rejects.toBeInstanceOf(BytesCapError);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: REFUSED_SQL_PLACEHOLDER, sqlDigest: sqlDigest(SQL), errorCode: 'refused-bytes' }));
  });

  it("records a warehouse limit as 'refused-by-limit', which no engine's code knows", async () => {
    const refusal = new WarehouseLimitError('warehouseQuerySecondsPerDay', 'Over the limit.');
    await expect(withQueryLog(log, SQL, async () => { throw refusal; }, () => 0, pgErrorCode)).rejects.toBe(refusal);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: REFUSED_SQL_PLACEHOLDER, errorCode: 'refused-by-limit' }));
  });

  it("rethrows the query's own error, recorded as 'no code', when the engine's code function throws", async () => {
    const failure = new Error('boom');
    const broken = () => { throw new TypeError('not a function'); };
    await expect(withQueryLog(log, SQL, async () => { throw failure; }, () => 0, broken)).rejects.toBe(failure);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ sqlText: SQL, errorCode: 'no code' }));
  });

  // A server fills the driver's code field (Postgres' wire protocol, an API's JSON): history keeps a code, not whatever it sent.
  it('stores at most a short code of code characters, whatever the code function read', async () => {
    const failure = new Error('boom');
    const odd = () => `code ${'X'.repeat(500)}<'ann@acme.com'>\n`;
    await expect(withQueryLog(log, SQL, async () => { throw failure; }, () => 0, odd)).rejects.toBe(failure);
    const stored = insert.values.mock.calls[0][0].errorCode as string;
    expect(stored).toBe(`code ${'X'.repeat(MAX_LOGGED_ERROR_CODE_LENGTH - 5)}`);
    insert.values.mockClear();
    await expect(withQueryLog(log, SQL, async () => { throw failure; }, () => 0, () => '<\'">')).rejects.toBe(failure);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'no code' }));
  });

  // The callers pass the client's own code: run_sql (every engine's), and saved SQL on another engine (downloads,
  // dashboard refreshes, scheduled queries, workflow apps, evals).
  const postgresClient = (failure: Error) => ({ runQuery: vi.fn(async () => Promise.reject(failure)), errorCode: pgErrorCode });
  const deadline = { timeoutMs: 10_000 };

  it("run_sql on a Postgres connection records Postgres' code", async () => {
    const failure = wrapped(driver({ code: '42P01' }));
    await expect(executeQuerySnowflake(postgresClient(failure), { sql: SQL, limit: 10 }, log, deadline)).rejects.toBe(failure);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'SQLSTATE 42P01' }));
  });

  it("saved SQL on a Postgres connection records Postgres' code", async () => {
    const failure = wrapped(driver({ code: '22012' }));
    await expect(runOnOtherEngine({ client: postgresClient(failure) as never }, SQL, { maxRows: 10, log, deadline })).rejects.toBe(failure);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'SQLSTATE 22012' }));
  });
});

// run_sql and saved SQL record the bytes an engine's usage reports (BigQuery, ClickHouse); others have none.
describe("a query's bytes, through the callers", () => {
  const client = (usage: QueryUsage) => ({ runQuery: vi.fn(async () => ({ columns: ['n'], rows: [{ n: 1 }], truncated: false, usage })), errorCode: () => 'no code' });
  const deadline = { timeoutMs: 10_000 };

  it('run_sql records them', async () => {
    await executeQuerySnowflake(client({ durationMs: 3, bytesProcessed: 2048, bytesBilled: 10_485_760 }), { sql: SQL, limit: 10 }, log, deadline);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ rowCount: 1, bytesProcessed: 2048 }));
  });

  it("saved SQL records them, and none for an engine that doesn't report them", async () => {
    await runOnOtherEngine({ client: client({ durationMs: 3, bytesProcessed: 4096 }) as never }, SQL, { maxRows: 10, log, deadline });
    expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: 4096 }));
    await runOnOtherEngine({ client: client({ durationMs: 3 }) as never }, SQL, { maxRows: 10, log, deadline });
    expect(insert.values).toHaveBeenLastCalledWith(expect.objectContaining({ bytesProcessed: null }));
  });
});

// Every path that runs SQL for someone goes through withQueryLog, which checks the org's tableAccess rules
// for the query's user and connection before the query reaches the database, and records a refusal like the read-only guard's.
describe('table access by role, through the callers', () => {
  const refusal = () => new TableAccessRefusedError('the member role may not read RAW.PII.USERS on connection "marketing" (tableAccess denies RAW.*.*)');
  const client = () => ({ runQuery: vi.fn(async () => ({ columns: ['n'], rows: [{ n: 1 }], truncated: false, usage: { durationMs: 1 } })), errorCode: () => 'no code' });
  const deadline = { timeoutMs: 10_000 };

  it("checks the query's user, connection and SQL before it runs, and before the warehouse limits", async () => {
    const run = vi.fn(async () => ({ rows: [] }));
    await withQueryLog(log, SQL, run, () => 0, queryErrorCode);
    expect(access.assert).toHaveBeenCalledWith(log, SQL);
    expect(access.assert.mock.invocationCallOrder[0]).toBeLessThan(limits.admit.mock.invocationCallOrder[0]);
    expect(access.assert.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
  });

  it("refuses without running, counting against the limits or touching connection health, and records it as 'refused' without the text", async () => {
    const refused = refusal();
    access.assert.mockRejectedValue(refused);
    const run = vi.fn(async () => ({ rows: [] }));
    await expect(withQueryLog({ ...log, skipLimitCheck: true }, SQL, run, () => 0, queryErrorCode)).rejects.toBe(refused);
    expect(run).not.toHaveBeenCalled();
    expect(limits.admit).not.toHaveBeenCalled();
    expect(health.track).not.toHaveBeenCalled();
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', sqlText: REFUSED_SQL_PLACEHOLDER, sqlDigest: sqlDigest(SQL), errorCode: 'refused' }));
    expect(refused).toBeInstanceOf(QueryRefusedError);
  });

  it("fails the query when the check can't run (the role or config can't be read): closed, not open", async () => {
    const failure = new Error('connection terminated');
    access.assert.mockRejectedValue(failure);
    const run = vi.fn(async () => ({ rows: [] }));
    await expect(withQueryLog(log, SQL, run, () => 0, queryErrorCode)).rejects.toBe(failure);
    expect(run).not.toHaveBeenCalled();
  });

  it('applies to no query that has no org to read rules from', async () => {
    const run = vi.fn(async () => ({ rows: [] }));
    await withQueryLog(undefined, SQL, run, () => 0, queryErrorCode);
    expect(access.assert).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalled();
  });

  // run_sql (agent runs, re-run charts and paper blocks, evals); saved SQL on any engine's adapter (downloads, dashboard
  // refreshes and validation, scheduled queries, workflow apps on another engine); a workflow app's query on Snowflake.
  it.each([
    ['run_sql', (c: ReturnType<typeof client>) => executeQuerySnowflake(c, { sql: SQL, limit: 10 }, log, deadline)],
    ['saved SQL (runOnOtherEngine)', (c: ReturnType<typeof client>) => runOnOtherEngine({ client: c as never }, SQL, { maxRows: 10, log, deadline })],
    ['a workflow app query on Snowflake (runBoundAppQuery)', (c: ReturnType<typeof client>) => runBoundAppQuery(c as never, { sql: SQL, binds: [] }, 10, log, deadline)],
  ] as const)('%s is refused before the client runs it', async (_path, runPath) => {
    const refused = refusal();
    access.assert.mockRejectedValue(refused);
    const c = client();
    await expect(runPath(c)).rejects.toBe(refused);
    expect(c.runQuery).not.toHaveBeenCalled();
    expect(access.assert).toHaveBeenCalledWith(log, SQL);
  });
});

describe('agentQueryLog', () => {
  it("carries the run's org, user, refs and connection, and is off without an org", () => {
    expect(agentQueryLog({ orgId: 'org-a', userId: 'u', runId: 'r', dashboardId: 'd', connectionId: 'marketing' })).toEqual({
      orgId: 'org-a', userId: 'u', purpose: 'agent-run', runId: 'r', dashboardId: 'd', connectionId: 'marketing',
    });
    expect(agentQueryLog({ orgId: 'org-a' })).toMatchObject({ connectionId: null });
    expect(agentQueryLog({ userId: 'u' })).toBeUndefined();
  });
});
