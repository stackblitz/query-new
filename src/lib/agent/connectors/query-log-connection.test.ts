import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';

/**
 * The agent's warehouse tools log their queries on the run's connection:
 * run_sql and validate_dashboard_widgets pass
 * ConnectorContext.connectionId, the connection the run's client is, into the
 * history context. The tools themselves are mocked; only what the connectors
 * hand them is checked.
 */

const executeQuerySnowflake = vi.hoisted(() => vi.fn(async () => ({ raw: { rows: [] }, model: {} })));
vi.mock('../tools/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/snowflake')>()),
  executeQuerySnowflake,
}));
const executeValidateDashboardWidgets = vi.hoisted(() => vi.fn(async () => ({ dashboard_id: 'd1', results: [], summary: {} })));
vi.mock('../tools/dashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/dashboard')>()),
  executeValidateDashboardWidgets,
}));

const { snowflakeConnector } = await import('./snowflake');
const { dashboardConnector } = await import('./dashboard');

const conn = {} as SnowflakeClient;
// The run's signal: it reaches the queries, to cancel them when the run stops.
const RUN_SIGNAL = new AbortController().signal;
const CTX = { connectors: { enabled: [] } as never, orgId: 'org1', userId: 'u1', runId: 'run-1', snowflakeConnection: conn, connectionId: 'sales_eu', signal: RUN_SIGNAL };

beforeEach(() => {
  executeQuerySnowflake.mockClear();
  executeValidateDashboardWidgets.mockClear();
});

describe("agent tools log on the run's connection", () => {
  it('run_sql', async () => {
    await snowflakeConnector.execute('run_sql', { sql: 'SELECT 1' }, CTX);
    expect(executeQuerySnowflake).toHaveBeenCalledWith(conn, expect.anything(), expect.objectContaining({ purpose: 'agent-run', runId: 'run-1', connectionId: 'sales_eu' }), {
      timeoutMs: QUERY_DEADLINES_MS['agent-run'],
      signal: RUN_SIGNAL,
    });
  });

  it('validate_dashboard_widgets', async () => {
    await dashboardConnector.execute('validate_dashboard_widgets', { dashboard_id: 'd1' }, CTX);
    expect(executeValidateDashboardWidgets).toHaveBeenCalledWith(
      { dashboard_id: 'd1' },
      conn,
      'org1',
      expect.objectContaining({ purpose: 'agent-run', dashboardId: 'd1', connectionId: 'sales_eu' }),
      'sales_eu',
      RUN_SIGNAL,
    );
  });
});
