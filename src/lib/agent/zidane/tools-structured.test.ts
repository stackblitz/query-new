import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from 'zidane';
import { ALL_CONNECTOR_TYPES } from '../connectors/registry';

vi.mock('../mcp-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp-server')>();
  return {
    ...actual,
    executeTool: vi.fn(async (name: string) =>
      name === 'run_sql' || name === 'describe_table'
        ? {
            type: 'data',
            data: { columns: ['n'], rows: [{ n: 1 }, { n: 2 }], row_count: 2 },
            modelData: { columns: ['n'], data: [[1], [2]], row_count: 2 },
          }
        : { type: 'chart', chart: { type: 'bar', title: 'c', data: [{ n: 1 }, { n: 2 }], xAxis: 'n', yAxis: 'n' } },
    ),
  };
});

const { buildZidaneToolMap, resolveAliasedScriptCalls, resolveAliasedToolCall, TOOL_OUTPUT_SCHEMAS } = await import('./tools');
const { createRunQueryLog } = await import('@/lib/artifacts/sql');
type ToolSideEffect = import('./tools').ToolSideEffect;

// Every connector on, no org config stored.
const connectors = { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: ALL_CONNECTOR_TYPES };
const dispatch = { userId: 'u1', runId: 'r1', orgId: 'o1', connectors, snowflakeConn: null, includeMemoryTool: false, onSideEffect: async () => {} };

describe('tool results for codemode scripts', () => {
  it('reports the raw data to scripts and returns the model view as text', async () => {
    const map = buildZidaneToolMap([{ name: 'run_sql', input_schema: {} }], dispatch);
    const reportStructured = vi.fn();
    const text = await map.run_sql.execute({ sql: 'select 1' }, { callId: 'cm1/1', reportStructured } as unknown as ToolContext);
    expect(reportStructured).toHaveBeenCalledWith({ columns: ['n'], rows: [{ n: 1 }, { n: 2 }], row_count: 2 });
    expect(JSON.parse(text as string)).toEqual({ columns: ['n'], data: [[1], [2]], row_count: 2 });
  });

  it('reports nothing for tools without an output schema, whose declared result is text', async () => {
    const map = buildZidaneToolMap([{ name: 'describe_table', input_schema: {} }], dispatch);
    const reportStructured = vi.fn();
    await map.describe_table.execute({ table: 't' }, { callId: 'cm1/1', reportStructured } as unknown as ToolContext);
    expect(reportStructured).not.toHaveBeenCalled();
  });

  it('reports nothing for results without data', async () => {
    const map = buildZidaneToolMap([{ name: 'generate_chart', input_schema: {} }], dispatch);
    const reportStructured = vi.fn();
    await map.generate_chart.execute({}, { callId: 'c', reportStructured } as unknown as ToolContext);
    expect(reportStructured).not.toHaveBeenCalled();
  });

  it('documents the shape on the tools that declare one', () => {
    const map = buildZidaneToolMap(
      [{ name: 'run_sql', input_schema: {} }, { name: 'describe_table', input_schema: {} }],
      dispatch,
    );
    expect(map.run_sql.spec.outputSchema).toBe(TOOL_OUTPUT_SCHEMAS.run_sql);
    expect(map.describe_table.spec.outputSchema).toBeUndefined();
  });
});

describe('the SQL behind a chart', () => {
  /** A tool map over a fresh run query log, and the chart side effects it emits. */
  function runTools(names: string[]) {
    const charts: ToolSideEffect[] = [];
    const map = buildZidaneToolMap(names.map((name) => ({ name, input_schema: {} })), {
      ...dispatch,
      queryLog: createRunQueryLog(),
      onSideEffect: async (e) => {
        if (e.type === 'chart') charts.push(e);
      },
    });
    const call = (name: string, input: Record<string, unknown>) => map[name].execute(input, { callId: name } as unknown as ToolContext);
    return { call, charts };
  }

  it("attaches the SQL of the run's query that returned the chart's columns and row count", async () => {
    const { call, charts } = runTools(['run_sql', 'generate_chart']);
    await call('run_sql', { sql: 'select n from t', limit: 50 });
    await call('generate_chart', {});
    expect(charts).toMatchObject([{ query: { sql: 'select n from t', params: { limit: 50 } } }]);
  });

  it('records the row cap the query ran at, not an over-limit request', async () => {
    const { call, charts } = runTools(['run_sql', 'generate_chart']);
    await call('run_sql', { sql: 'select n from t', limit: 5000 });
    await call('generate_chart', {});
    expect(charts).toMatchObject([{ query: { params: { limit: 1000 } } }]);
  });

  it('attaches no SQL to a chart when no query ran before it', async () => {
    const { call, charts } = runTools(['generate_chart']);
    await call('generate_chart', {});
    expect(charts).toMatchObject([{ query: null }]);
  });
});

describe('with two or more connections (W.9)', () => {
  const multi = { multi: true } as unknown as import('@/lib/warehouse/run-connections').RunConnections;

  it("documents the result's connection to codemode scripts, only then", () => {
    const one = buildZidaneToolMap([{ name: 'run_sql', input_schema: {} }], dispatch);
    const two = buildZidaneToolMap([{ name: 'run_sql', input_schema: {} }], { ...dispatch, connections: multi });
    expect(one.run_sql.spec.outputSchema).toBe(TOOL_OUTPUT_SCHEMAS.run_sql);
    expect(two.run_sql.spec.outputSchema).toMatchObject({ properties: { connection: { type: 'string' } }, required: ['connection', 'columns', 'rows', 'row_count'] });
  });

  it("keys a chart's SQL on the connection the query ran on, not the run's default", async () => {
    const { executeTool } = await import('../mcp-server');
    vi.mocked(executeTool).mockResolvedValueOnce({ type: 'data', data: { connection: 'app_db', columns: ['n'], rows: [{ n: 1 }, { n: 2 }], row_count: 2 } });
    const charts: ToolSideEffect[] = [];
    const map = buildZidaneToolMap([{ name: 'run_sql', input_schema: {} }, { name: 'generate_chart', input_schema: {} }], {
      ...dispatch,
      connectionId: 'finance',
      connections: multi,
      queryLog: createRunQueryLog(),
      onSideEffect: async (e) => {
        if (e.type === 'chart') charts.push(e);
      },
    });
    await map.run_sql.execute({ connection: 'app_db', sql: 'select n from users' }, { callId: 'q' } as unknown as ToolContext);
    await map.generate_chart.execute({}, { callId: 'c' } as unknown as ToolContext);
    expect(charts).toMatchObject([{ query: { sql: 'select n from users', connectionId: 'app_db' } }]);
  });
});

describe('a call by an old tool name', () => {
  type UnknownCtx = Parameters<ReturnType<typeof resolveAliasedToolCall>>[0];
  const unknownCall = (name: string): UnknownCtx =>
    ({ name, displayName: name, callId: 'c1', turnId: 't', input: { sql: 'select n from t', limit: 50 }, suppressError: false }) as UnknownCtx;

  function aliasRun(names: string[]) {
    const effects: ToolSideEffect[] = [];
    const queryLog = createRunQueryLog();
    const map = buildZidaneToolMap(names.map((name) => ({ name, input_schema: {} })), {
      ...dispatch,
      queryLog,
      onSideEffect: async (e) => {
        effects.push(e);
      },
    });
    return { map, hook: resolveAliasedToolCall(map), effects, queryLog };
  }

  it('runs query_snowflake as run_sql: its result, logged and reported under the current name', async () => {
    const { map, hook, effects } = aliasRun(['run_sql', 'generate_chart']);
    expect(map).not.toHaveProperty('query_snowflake');
    const hctx = unknownCall('query_snowflake');
    await hook(hctx);
    expect(hctx.suppressError).toBe(true);
    expect(JSON.parse(hctx.result as string)).toEqual({ columns: ['n'], data: [[1], [2]], row_count: 2 });
    expect(effects).toMatchObject([{ type: 'tool_result', toolName: 'run_sql', callId: 'c1', isError: false }]);
    // The run's query log has it, so a chart made from it gets its SQL.
    await map.generate_chart.execute({}, { callId: 'c2' } as unknown as ToolContext);
    expect(effects.find((e) => e.type === 'chart')).toMatchObject({ query: { sql: 'select n from t', params: { limit: 50 } } });
  });

  // zidane sends a result the hook sets without is_error. A throw
  // from the hook becomes the call's error result, "Error: <message>".
  it('fails a failed call, with the text it has by the current name, instead of setting its result', async () => {
    const { executeTool } = await import('../mcp-server');
    vi.mocked(executeTool).mockResolvedValueOnce({ type: 'error', error: 'boom' }).mockResolvedValueOnce({ type: 'error', error: 'boom' });
    const { map, hook, effects } = aliasRun(['run_sql']);
    await expect(map.run_sql.execute({ sql: 'select 1' }, { callId: 'c0' } as unknown as ToolContext)).rejects.toMatchObject({
      name: 'ToolFailure',
      message: 'Error: boom',
    });
    const hctx = unknownCall('query_snowflake');
    await expect(Promise.resolve(hook(hctx))).rejects.toThrow(/^boom$/);
    expect(hctx.result).toBeUndefined();
    expect(effects).toMatchObject([
      { type: 'tool_result', toolName: 'run_sql', callId: 'c0', toolResult: 'Error: boom', isError: true },
      { type: 'tool_result', toolName: 'run_sql', callId: 'c1', toolResult: 'Error: boom', isError: true },
    ]);
  });

  it('leaves a name that is no alias, and an alias whose tool the run lacks, to the unknown-tool error', async () => {
    for (const [names, called] of [[['run_sql'], 'query_snowflake_v2'], [['run_sql'], 'run_sql'], [['describe_table'], 'query_snowflake']] as const) {
      const { hook, effects } = aliasRun([...names]);
      const hctx = unknownCall(called);
      await hook(hctx);
      expect(hctx.result).toBeUndefined();
      expect(hctx.suppressError).toBe(false);
      expect(effects).toEqual([]);
    }
  });
});

describe('a script call by an old tool name', () => {
  type GateCtx = Parameters<typeof resolveAliasedScriptCalls>[0];
  const gate = (name: string, input: Record<string, unknown>): GateCtx => {
    const hctx = { name, displayName: name, callId: 'c1', turnId: 't', input, block: false, reason: '', metadata: {}, runToolCounts: {} } as GateCtx;
    resolveAliasedScriptCalls(hctx);
    return hctx;
  };

  it('is rewritten to the current name in every way a script can name it', () => {
    const code = [
      "await tools.query_snowflake({ sql: 'a' });",
      "await tools?.query_snowflake({ sql: 'b' });",
      'await tools . query_snowflake({ sql: "c" });',
      "await tools['query_snowflake']({ sql: 'd' });",
      'await tools["query_snowflake"]({ sql: "e" });',
    ].join('\n');
    const hctx = gate('codemode', { description: 'q', code });
    expect(hctx.input).toEqual({
      description: 'q',
      code: [
        "await tools.run_sql({ sql: 'a' });",
        "await tools?.run_sql({ sql: 'b' });",
        'await tools . run_sql({ sql: "c" });',
        "await tools['run_sql']({ sql: 'd' });",
        'await tools["run_sql"]({ sql: "e" });',
      ].join('\n'),
    });
  });

  it('leaves other names, other objects and other tools alone', () => {
    const code = "tools.query_snowflake_v2(); my_tools.query_snowflake(); tools.run_sql({ sql: 'select query_snowflake' });";
    const input = { description: 'q', code };
    expect(gate('codemode', input).input).toBe(input);
    const direct = { code: 'tools.query_snowflake()' };
    expect(gate('run_sql', direct).input).toBe(direct);
  });
});
