import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from 'zidane';
import { hangingSnowflakeConnection } from '@/lib/warehouse/__fixtures__/slow-query';

// An agent run's run_sql, from the zidane tool through the connector
// and the adapter to a Snowflake statement that never finishes. A stopped run
// (its signal: Stop, MAX_RUNTIME_MS, a deleted session) cancels the statement;
// so does the query's own deadline. The query history write and the warehouse
// limit check are mocked.

const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock('@/lib/db', () => ({
  getPool: () => ({ waitingCount: 0, totalCount: 1, idleCount: 1, options: { max: 10 } }),
  db: {
    insert: () => ({
      values: (row: Record<string, unknown>) => (inserted.push(row), Object.assign(Promise.resolve(), { returning: async () => [{ id: 'draft-1' }] })),
    }),
  },
}));
// Table access by role is table-access.test.ts's; no org here sets tableAccess.
vi.mock('@/lib/warehouse/table-access', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/table-access')>()), assertTableAccess: async () => {}, tableAccessPolicy: async () => null }));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ admitWarehouseQuery: async () => {}, noteWarehouseQueryDuration: () => {} }));
// check_data_availability's answer surface: one schema, so one SHOW per kind.
vi.mock('@/lib/org-config/catalog', () => ({ getCatalogScope: async () => ({ source: 'org-config', database: 'PROD', schemas: ['MARTS'] }) }));

const { buildZidaneToolMap, resolveAliasedToolCall } = await import('../zidane/tools');
const { pooledSnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake');
const { QUERY_DEADLINES_MS } = await import('@/lib/warehouse/deadlines');

const connectors = { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: new Set(['snowflake', 'scoping'] as const) };

function runSql() {
  const fake = hangingSnowflakeConnection();
  const effects: { isError?: boolean; toolResult?: unknown }[] = [];
  const map = buildZidaneToolMap(['run_sql', 'list_tables', 'describe_table', 'check_data_availability'].map((name) => ({ name, input_schema: {} })), {
    userId: 'u1',
    runId: 'r1',
    orgId: 'o1',
    connectors,
    snowflakeConn: pooledSnowflakeClient(fake.connection),
    includeMemoryTool: false,
    onSideEffect: async (e) => {
      if (e.type === 'tool_result') effects.push(e);
    },
  });
  return { map, fake, effects };
}

/** A failed call's text: it throws it. Rejects if the call succeeded. */
function failure(call: Promise<unknown>): Promise<string> {
  return call.then(
    (out) => {
      throw new Error(`expected the call to fail, got: ${String(out)}`);
    },
    (err: Error) => err.message,
  );
}

/** A call's text, returned or thrown: check_data_availability answers a timeout with an error verdict. */
function textOf(call: Promise<unknown>): Promise<string> {
  return call.then(String, (err: Error) => err.message);
}

beforeEach(() => {
  inserted.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('run_sql in an agent run', () => {
  it("cancels its statement on Snowflake when the run's signal aborts, and leaves the pooled connection open", async () => {
    const { map, fake, effects } = runSql();
    const run = new AbortController();
    const result = failure(map.run_sql.execute({ sql: 'SELECT 1' }, { callId: 'c1', signal: run.signal } as unknown as ToolContext));
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
    run.abort();
    expect(await result).toContain('Query cancelled');
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.state.inFlight).toBe(0);
    expect(fake.destroy).not.toHaveBeenCalled();
    expect(effects).toMatchObject([{ isError: true }]);
    expect(inserted).toEqual([expect.objectContaining({ purpose: 'agent-run', runId: 'r1', errorCode: 'timeout' })]);
  });

  it('cancels its statement at the deadline when the run goes on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { map, fake } = runSql();
    const result = failure(map.run_sql.execute({ sql: 'SELECT 1' }, { callId: 'c1', signal: new AbortController().signal } as unknown as ToolContext));
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['agent-run'] - 1);
    expect(fake.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toContain('Query timed out after 600s');
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.state.inFlight).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gets the run's signal when called by its old name (query_snowflake), whose hook carries none", async () => {
    const { map, fake } = runSql();
    const run = new AbortController();
    const hctx = { name: 'query_snowflake', displayName: 'query_snowflake', callId: 'c1', turnId: 't', input: { sql: 'SELECT 1' }, suppressError: false };
    const called = failure(Promise.resolve(resolveAliasedToolCall(map, run.signal)(hctx as Parameters<ReturnType<typeof resolveAliasedToolCall>>[0])));
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
    run.abort();
    expect(await called).toContain('Query cancelled');
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.state.inFlight).toBe(0);
  });
});

// The catalog lookups, the same way: a SHOW or DESCRIBE that never
// finishes is cancelled by the run's signal, or at the 'metadata' deadline.
describe('catalog lookups in an agent run', () => {
  const lookups = [
    ['list_tables', {}],
    ['describe_table', { table: 'MARTS.DIM_USERS' }],
    ['check_data_availability', { question: 'churn by plan', candidate_tables: ['MARTS.FCT_CHURN'] }],
  ] as const;

  it.each(lookups)("%s cancels its statement on Snowflake when the run's signal aborts, and leaves the pooled connection open", async (name, input) => {
    const { map, fake } = runSql();
    const run = new AbortController();
    const result = failure(map[name].execute({ ...input }, { callId: 'c1', signal: run.signal } as unknown as ToolContext));
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
    run.abort();
    expect(await result).toContain('Query cancelled');
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.state.inFlight).toBe(0);
    expect(fake.destroy).not.toHaveBeenCalled();
  });

  it.each(lookups)('%s cancels its statement at the metadata deadline when the run goes on', async (name, input) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { map, fake } = runSql();
    const result = textOf(map[name].execute({ ...input }, { callId: 'c1', signal: new AbortController().signal } as unknown as ToolContext));
    await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS.metadata - 1);
    expect(fake.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.cancel).toHaveBeenCalledOnce();
    expect(fake.execute.mock.calls[0][0].sqlText).toMatch(/^SHOW OBJECTS/);
    expect(await result).toContain('Query timed out after 60s');
    expect(fake.state.inFlight).toBe(0);
  });

  it('check_data_availability files no data-team request for a run stopped during an enrichment SHOW', async () => {
    const { map, fake } = runSql();
    // SHOW OBJECTS answers (nothing found); SHOW SEMANTIC VIEWS then hangs.
    fake.execute.mockImplementationOnce(((options: { complete: (err: undefined, stmt: unknown) => void }) => {
      options.complete(undefined, { getColumns: () => [], streamRows: () => Readable.from([]) });
      return { cancel: () => {} };
    }) as never);
    const run = new AbortController();
    const result = failure(
      map.check_data_availability.execute(
        { question: 'churn by plan', candidate_tables: ['MARTS.FCT_CHURN'] },
        { callId: 'c1', signal: run.signal } as unknown as ToolContext,
      ),
    );
    await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledTimes(2));
    expect(fake.execute.mock.calls[1][0].sqlText).toBe('SHOW SEMANTIC VIEWS IN SCHEMA PROD.MARTS');
    run.abort();
    expect(await result).toContain('Query cancelled');
    expect(fake.state.inFlight).toBe(0);
    // Nothing ran after the stop (SHOW COLUMNS), and no draft was written.
    expect(fake.execute).toHaveBeenCalledTimes(2);
    expect(inserted).toEqual([]);
  });
});
