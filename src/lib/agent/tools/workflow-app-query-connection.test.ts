import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppQueries } from '@/lib/workflow-app/types';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';

/**
 * save_app_query records the connection it test-ran the query on
 * (W.8): the run's (ConnectorContext.connectionId), else the org's default, the
 * connection the run's client is. Another entry keeps its own. The DB is
 * mocked: the caller owns the workflow and the row holds `stored`.
 */

let stored: AppQueries = {};
const updates: Array<{ appQueries: AppQueries }> = [];

const tx = {
  select: () => ({ from: () => ({ where: () => ({ for: async () => [{ appQueries: stored }] }) }) }),
  update: () => ({ set: (values: { appQueries: AppQueries }) => ({ where: async () => updates.push(values) }) }),
};

vi.mock('@/lib/db', () => ({
  db: {
    // getWorkflowRole's lookup: the caller owns the workflow.
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          leftJoin: () => ({ where: async () => [{ id: 'w1', role: 'owner', email: 'owner@example.com' }] }),
        }),
      }),
    }),
    transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  },
}));
vi.mock('@/lib/auth/config', () => ({ getAllowedEmailDomains: async () => ['example.com'] }));
const logs = vi.hoisted(() => [] as Array<{ connectionId: string | null }>);
vi.mock('@/lib/warehouse/query-log', () => ({
  withQueryLog: (log: { connectionId: string | null }, _sql: string, run: () => Promise<unknown>) => {
    logs.push(log);
    return run();
  },
}));

const resolveConnectionId = vi.hoisted(() => vi.fn(async (_orgId: string) => 'finance'));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveConnectionId }));

const { executeSaveAppQuery } = await import('./workflow-app');
const { workflowBuilderConnector } = await import('../connectors/workflow-builder');

// The run's Snowflake client: the adapter's runQuery.
const snowflakeQuery = vi.fn(async () => ({ columns: ['N'], rows: [{ N: 1 }], truncated: false, usage: { durationMs: 1 } }));
const conn = { runQuery: snowflakeQuery } as unknown as SnowflakeClient;
const ARGS = { workflow_id: 'w1', name: 'q', sql: 'SELECT 1 AS n' };

beforeEach(() => {
  stored = { other: { sql: 'SELECT 2', connectionId: 'sales' } };
  updates.length = 0;
  logs.length = 0;
  snowflakeQuery.mockClear();
  resolveConnectionId.mockClear();
});

describe('save_app_query records its connection', () => {
  it("test-runs on the run's client and records the run's connection", async () => {
    await executeSaveAppQuery('u1', 'org1', conn, ARGS, 'run-1', 'sales_eu');

    expect(snowflakeQuery).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(1);
    expect(updates[0].appQueries.q).toMatchObject({ sql: ARGS.sql, columns: ['N'], connectionId: 'sales_eu' });
    expect(updates[0].appQueries.other).toEqual(stored.other);
    expect(resolveConnectionId).not.toHaveBeenCalled();
    // The test run is in history on that connection.
    expect(logs).toEqual([expect.objectContaining({ purpose: 'agent-run', workflowId: 'w1', connectionId: 'sales_eu' })]);
  });

  it("records the org's default when the run's connection is not known", async () => {
    await executeSaveAppQuery('u1', 'org1', conn, ARGS, 'run-1');

    expect(resolveConnectionId).toHaveBeenCalledWith('org1');
    expect(updates[0].appQueries.q.connectionId).toBe('finance');
    expect(logs).toEqual([expect.objectContaining({ connectionId: 'finance' })]);
  });

  it("the builder connector passes the run's connection", async () => {
    const result = await workflowBuilderConnector.execute('save_app_query', ARGS, {
      connectors: { enabled: [] } as never,
      userId: 'u1',
      orgId: 'org1',
      snowflakeConnection: conn,
      connectionId: 'sales_eu',
      runId: 'run-1',
    });

    expect(result.type).toBe('data');
    expect(updates[0].appQueries.q.connectionId).toBe('sales_eu');
  });
});

describe('save_app_query on another engine', () => {
  const runQuery = vi.fn(async () => ({ columns: ['n'], rows: [{ n: 3 }], truncated: false, usage: { durationMs: 1 } }));
  const connections = {
    list: [{ id: 'app_db', label: 'App', type: 'postgres' as const, dialect: 'postgres' as const, default: true, scope: [] }],
    client: vi.fn(async () => ({ client: { runQuery } as never })),
  };

  it("test-runs on the run's connection through its adapter, bound in its dialect, and records it", async () => {
    const args = { ...ARGS, sql: 'SELECT n FROM t WHERE d >= :since', params: { since: { type: 'date' as const, default: '2026-01-01' } } };
    const result = await workflowBuilderConnector.execute('save_app_query', args, {
      connectors: { enabled: [] } as never,
      userId: 'u1',
      orgId: 'org1',
      // A Postgres default: the run has no Snowflake client.
      connectionId: 'app_db',
      connections: connections as never,
      runId: 'run-1',
    });

    expect(result).toMatchObject({ type: 'data', data: { saved: 'q', columns: ['n'], sample_rows: [{ n: 3 }] } });
    expect(connections.client).toHaveBeenCalledWith('app_db');
    expect(runQuery).toHaveBeenCalledWith('SELECT n FROM t WHERE d >= $1', expect.objectContaining({ maxRows: 5, params: ['2026-01-01'] }));
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(updates[0].appQueries.q).toMatchObject({ connectionId: 'app_db', columns: ['n'] });
    expect(logs).toEqual([expect.objectContaining({ purpose: 'agent-run', connectionId: 'app_db' })]);
  });

  it("checks the SQL in its connection's dialect: valid Postgres saves there, and is still refused on Snowflake", async () => {
    const sql = "SELECT payload->>'id' AS id FROM t";
    const ctx = { connectors: { enabled: [] } as never, userId: 'u1', orgId: 'org1', runId: 'run-1' };
    const saved = await workflowBuilderConnector.execute('save_app_query', { ...ARGS, sql }, { ...ctx, connectionId: 'app_db', connections: connections as never });
    expect(saved).toMatchObject({ type: 'data', data: { saved: 'q' } });
    expect(runQuery).toHaveBeenLastCalledWith(sql, expect.objectContaining({ maxRows: 5 }));
    expect(updates.at(-1)!.appQueries.q).toMatchObject({ sql, connectionId: 'app_db' });

    const count = updates.length;
    await expect(executeSaveAppQuery('u1', 'org1', conn, { ...ARGS, sql }, 'run-1', 'finance')).rejects.toThrow('Only read-only SELECT / WITH queries are allowed');
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(updates).toHaveLength(count);
  });
});

describe('save_app_query with two or more connections', () => {
  const runQuery = vi.fn(async () => ({ columns: ['n'], rows: [{ n: 4 }], truncated: false, usage: { durationMs: 1 } }));
  const salesRows = vi.fn(async () => ({ columns: ['S'], rows: [{ S: 5 }], truncated: false, usage: { durationMs: 1 } }));
  const list = [
    { id: 'finance', label: 'Finance', type: 'snowflake' as const, dialect: 'snowflake' as const, default: true, scope: [] },
    { id: 'sales', label: 'Sales', type: 'snowflake' as const, dialect: 'snowflake' as const, default: false, scope: [] },
    { id: 'app_db', label: 'App', type: 'postgres' as const, dialect: 'postgres' as const, default: false, scope: [] },
  ];
  const connections = {
    list,
    client: vi.fn(async (id: string) => ({ client: (id === 'sales' ? { runQuery: salesRows } : { runQuery }) as never })),
  };
  // A run on the Snowflake default, finance, whose SQL ran on the connection the call names.
  const save = (args: Record<string, unknown>) =>
    workflowBuilderConnector.execute('save_app_query', { ...ARGS, ...args }, {
      connectors: { enabled: [] } as never,
      userId: 'u1',
      orgId: 'org1',
      snowflakeConnection: conn,
      connectionId: 'finance',
      connections: connections as never,
      runId: 'run-1',
    });

  beforeEach(() => {
    runQuery.mockClear();
    salesRows.mockClear();
    connections.client.mockClear();
  });

  it('test-runs and saves on a Postgres connection the call names, not the Snowflake default', async () => {
    expect(await save({ connection: 'app_db' })).toMatchObject({ type: 'data', data: { saved: 'q', columns: ['n'] } });
    expect(connections.client).toHaveBeenCalledWith('app_db');
    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(updates[0].appQueries.q).toMatchObject({ connectionId: 'app_db', columns: ['n'] });
    expect(logs).toEqual([expect.objectContaining({ connectionId: 'app_db' })]);
  });

  it("test-runs on another Snowflake connection's own client", async () => {
    await save({ connection: 'sales' });
    expect(connections.client).toHaveBeenCalledWith('sales');
    expect(salesRows).toHaveBeenCalledTimes(1);
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(updates[0].appQueries.q).toMatchObject({ connectionId: 'sales', columns: ['S'] });
  });

  it("runs on the run's own client when the call names the default", async () => {
    await save({ connection: 'finance' });
    expect(snowflakeQuery).toHaveBeenCalledTimes(1);
    expect(connections.client).not.toHaveBeenCalled();
    expect(updates[0].appQueries.q.connectionId).toBe('finance');
  });

  it("test-runs on the picked Snowflake connection's own client in a run limited to picks without the default, whose client is the default's", async () => {
    const defaultClient = { runQuery: snowflakeQuery, connectionId: 'finance' } as unknown as SnowflakeClient;
    const picked = { list: [list[1]], client: connections.client };
    const result = await workflowBuilderConnector.execute('save_app_query', ARGS, {
      connectors: { enabled: [] } as never,
      userId: 'u1',
      orgId: 'org1',
      snowflakeConnection: defaultClient,
      connectionId: 'sales',
      connections: picked as never,
      runId: 'run-1',
    });
    expect(result).toMatchObject({ type: 'data', data: { saved: 'q', columns: ['S'] } });
    expect(connections.client.mock.calls).toEqual([['sales']]);
    expect(salesRows).toHaveBeenCalledTimes(1);
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(updates[0].appQueries.q).toMatchObject({ connectionId: 'sales', columns: ['S'] });
    expect(logs).toEqual([expect.objectContaining({ connectionId: 'sales' })]);
  });

  it('refuses a call that names no connection, or one the run has not, running and saving nothing', async () => {
    await expect(save({})).rejects.toThrow('connection is required: the connection the SQL ran on');
    await expect(save({ connection: 'archive' })).rejects.toThrow('No connection "archive". Use one of: finance, sales, app_db.');
    expect(snowflakeQuery).not.toHaveBeenCalled();
    expect(runQuery).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });
});
