import { describe, expect, it, vi } from 'vitest';
import type { Provider, StreamOptions, ToolCall, TurnResult } from 'zidane';
import { ALL_CONNECTOR_TYPES } from '../connectors/registry';

// Drives a real zidane agent loop over this app's tool map, with a scripted
// model in place of the API: checks what codemode puts on the wire, that
// script calls reach our hooks the way run.ts expects, that scripts get the
// raw rows, and that a frozen prompt is sent back verbatim.

vi.mock('../mcp-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mcp-server')>();
  return {
    ...actual,
    executeTool: vi.fn(async (_name: string, input: Record<string, unknown>) => ({
      type: 'data',
      data: { columns: ['n'], rows: [{ n: 1 }, { n: 2 }, { n: 3 }], row_count: 3, sql: input.sql },
      modelData: 'compact view',
    })),
  };
});

const { createAgent, createSpawnTool, anthropic } = await import('zidane');
const { buildZidaneToolMap, subagentPreset, toolAliasHooks, SUBAGENT_SPAWN_OPTIONS } = await import('./tools');
const { executeTool } = await import('../mcp-server');
const { codemodeBehavior } = await import('./codemode');

function scriptedProvider(turns: Array<{ text?: string; toolCalls?: ToolCall[] }>) {
  const real = anthropic({ apiKey: 'test-key' });
  const requests: StreamOptions[] = [];
  const provider: Provider = {
    ...real,
    stream: async (options) => {
      requests.push(options);
      const turn = turns[requests.length - 1] ?? { text: 'done' };
      const toolCalls = turn.toolCalls ?? [];
      return {
        assistantMessage: {
          role: 'assistant',
          content: [
            ...(turn.text ? [{ type: 'text' as const, text: turn.text }] : []),
            ...toolCalls.map((c) => ({ type: 'tool_call' as const, id: c.id, name: c.name, input: c.input })),
          ],
        },
        text: turn.text ?? '',
        toolCalls,
        done: toolCalls.length === 0,
        usage: { input: 1, output: 1, finishReason: toolCalls.length ? 'tool-calls' : 'stop' },
      } as TurnResult;
    },
  };
  return { provider, requests };
}

// Every connector on, no org config stored.
const connectors = { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: ALL_CONNECTOR_TYPES };
const dispatch = { userId: 'u1', runId: 'r1', orgId: 'o1', connectors, snowflakeConn: null, includeMemoryTool: false, onSideEffect: async () => {} };
const TOOLS = [
  { name: 'run_sql', description: 'Run a read-only SQL query.', input_schema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] } },
  { name: 'describe_table', description: 'Describe a table.', input_schema: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] } },
];

const SCRIPT = [
  "const [a, b] = await Promise.all([",
  "  tools.run_sql({ sql: 'select a' }),",
  "  tools.run_sql({ sql: 'select b' }),",
  "]);",
  "return 'rows=' + (a.rows.length + b.rows.length);",
].join('\n');

describe('codemode over the app tool map', () => {
  it('runs tools from a script, off the wire, with structured results', async () => {
    const { provider, requests } = scriptedProvider([
      { toolCalls: [{ id: 'cm1', name: 'codemode', input: { description: 'Run two queries', code: SCRIPT } }] },
      { text: 'Answer.' },
    ]);
    const agent = createAgent({
      provider,
      system: 'base prompt',
      tools: buildZidaneToolMap(TOOLS, dispatch),
      behavior: { codemode: codemodeBehavior('only') },
    });
    const before: Array<{ name: string; callId: string; parent?: string }> = [];
    let scriptResult = '';
    try {
      await agent.run({
        prompt: 'go',
        hooks: {
          'tool:before': (h) => {
            before.push({ name: h.name, callId: h.callId, parent: h.parentToolCallId });
          },
          'tool:after': (h) => {
            if (h.name === 'codemode') scriptResult = typeof h.result === 'string' ? h.result : JSON.stringify(h.result);
          },
        },
      });
    } finally {
      await agent.destroy();
    }

    const wireNames = (requests[0].tools as Array<{ name: string; description?: string }>).map((t) => t.name);
    expect(wireNames).toContain('codemode');
    expect(wireNames).not.toContain('run_sql');
    const codemodeSpec = (requests[0].tools as Array<{ name: string; description?: string }>).find((t) => t.name === 'codemode');
    expect(codemodeSpec?.description).toContain('run_sql');

    // run.ts skips the codemode call itself and shows the nested calls as steps.
    const nested = before.filter((b) => b.name === 'run_sql');
    expect(nested).toHaveLength(2);
    for (const call of nested) {
      expect(call.parent).toBe('cm1');
      expect(call.callId.startsWith('cm1/')).toBe(true);
    }
    expect(scriptResult).toContain('rows=6');
  }, 30_000);

  it('keeps write_app_files a direct call: on the wire, refused from scripts', async () => {
    const writeTool = {
      name: 'write_app_files',
      description: 'Write app files.',
      input_schema: { type: 'object', properties: { files: { type: 'array' } }, required: ['files'] },
    };
    const script = [
      'try {',
      "  await tools.write_app_files({ files: [{ path: 'src/App.tsx', contents: 'x' }] });",
      "  return 'wrote';",
      '} catch (e) {',
      "  return 'refused: ' + e.message;",
      '}',
    ].join('\n');
    const { provider, requests } = scriptedProvider([
      { toolCalls: [{ id: 'cm1', name: 'codemode', input: { description: 'Try a write', code: script } }] },
      { text: 'Answer.' },
    ]);
    const agent = createAgent({
      provider,
      system: 'base prompt',
      tools: buildZidaneToolMap([...TOOLS, writeTool], dispatch),
      behavior: { codemode: codemodeBehavior('only') },
    });
    let scriptResult = '';
    try {
      await agent.run({
        prompt: 'go',
        hooks: {
          'tool:after': (h) => {
            if (h.name === 'codemode') scriptResult = typeof h.result === 'string' ? h.result : JSON.stringify(h.result);
          },
        },
      });
    } finally {
      await agent.destroy();
    }

    const wireNames = (requests[0].tools as Array<{ name: string }>).map((t) => t.name);
    expect(wireNames).toContain('write_app_files');
    expect(wireNames).not.toContain('run_sql');
    expect(scriptResult).toContain('refused');
    expect(scriptResult).not.toContain('wrote');
  }, 30_000);

  // A saved workflow prompt can still say query_snowflake.
  const OLD_NAME_SCRIPT = "const r = await tools.query_snowflake({ sql: 'select a' }); return 'rows=' + r.rows.length;";

  it('runs a script call by an old tool name as the current tool, with its structured result', async () => {
    const { provider, requests } = scriptedProvider([
      { toolCalls: [{ id: 'cm1', name: 'codemode', input: { description: 'Old name', code: OLD_NAME_SCRIPT } }] },
      { text: 'Answer.' },
    ]);
    const tools = buildZidaneToolMap(TOOLS, dispatch);
    const agent = createAgent({ provider, system: 'base prompt', tools, behavior: { codemode: codemodeBehavior('only') } });
    const before: string[] = [];
    let scriptResult = '';
    vi.mocked(executeTool).mockClear();
    try {
      await agent.run({
        prompt: 'go',
        hooks: {
          ...toolAliasHooks(tools),
          'tool:before': (h) => {
            before.push(h.name);
          },
          'tool:after': (h) => {
            if (h.name === 'codemode') scriptResult = typeof h.result === 'string' ? h.result : JSON.stringify(h.result);
          },
        },
      });
    } finally {
      await agent.destroy();
    }

    expect(scriptResult).toContain('rows=3');
    expect(before).toEqual(['codemode', 'run_sql']);
    expect(vi.mocked(executeTool).mock.calls.map(([name]) => name)).toEqual(['run_sql']);
    // Still offered under the current name only.
    expect(JSON.stringify(requests[0].tools)).not.toContain('query_snowflake');
  }, 30_000);

  it('runs a sub-agent call by an old tool name, direct or from a script, as the current tool', async () => {
    const { provider, requests } = scriptedProvider([
      { toolCalls: [{ id: 'sp1', name: 'spawn', input: { task: 'count rows' } }] },
      {
        toolCalls: [
          { id: 'q1', name: 'query_snowflake', input: { sql: 'select b' } },
          { id: 'cm1', name: 'codemode', input: { description: 'Old name', code: OLD_NAME_SCRIPT } },
        ],
      },
      { text: 'child report' },
      { text: 'Answer.' },
    ]);
    const tools = buildZidaneToolMap(TOOLS, dispatch);
    tools.spawn = createSpawnTool({ ...SUBAGENT_SPAWN_OPTIONS, preset: subagentPreset(tools) });
    const agent = createAgent({ provider, system: 'base prompt', tools, behavior: { codemode: codemodeBehavior('only') } });
    vi.mocked(executeTool).mockClear();
    try {
      await agent.run({ prompt: 'go', hooks: toolAliasHooks(tools) });
    } finally {
      await agent.destroy();
    }

    // The child's second request carries both results back to it.
    const childResults = (requests[2].messages.at(-1)?.content ?? []) as Array<{ type: string; callId?: string; output?: unknown; isError?: boolean }>;
    const byId = Object.fromEntries(childResults.filter((c) => c.type === 'tool_result').map((c) => [c.callId, c]));
    expect(byId.q1).toMatchObject({ output: 'compact view' });
    expect(byId.q1.isError).toBeFalsy();
    expect(JSON.stringify(byId.cm1.output)).toContain('rows=3');
    expect(byId.cm1.isError).toBeFalsy();
    expect(vi.mocked(executeTool).mock.calls.map(([name]) => name)).toEqual(['run_sql', 'run_sql']);
    expect(JSON.stringify(requests[1].tools)).not.toContain('query_snowflake');
  }, 30_000);

  // With a stopped run cancelling its queries, and W.9 (two or more connections).
  it("gives a call by an old name the run's signal, in the run and a sub-agent, and a script the result's connection", async () => {
    const { provider } = scriptedProvider([
      {
        toolCalls: [
          { id: 'q0', name: 'query_snowflake', input: { sql: 'select a' } },
          { id: 'sp1', name: 'spawn', input: { task: 'count rows' } },
        ],
      },
      { toolCalls: [{ id: 'q1', name: 'query_snowflake', input: { sql: 'select b' } }] },
      { text: 'child report' },
      { toolCalls: [{ id: 'cm1', name: 'codemode', input: { description: 'Old name', code: "return (await tools.query_snowflake({ sql: 'select c' })).connection;" } }] },
      { text: 'Answer.' },
    ]);
    const multi = { multi: true, list: [] } as unknown as import('@/lib/warehouse/run-connections').RunConnections;
    const tools = buildZidaneToolMap(TOOLS, { ...dispatch, connections: multi });
    const run = new AbortController();
    tools.spawn = createSpawnTool({ ...SUBAGENT_SPAWN_OPTIONS, preset: subagentPreset(tools, run.signal) });
    const agent = createAgent({ provider, system: 'base prompt', tools, behavior: { codemode: codemodeBehavior('only') } });
    const rowsOnly = vi.mocked(executeTool).getMockImplementation()!;
    vi.mocked(executeTool)
      .mockClear()
      .mockImplementation(async (_name, input) => ({ type: 'data', data: { connection: 'app_db', columns: ['n'], rows: [{ n: 1 }], row_count: 1, sql: input.sql } }));
    let scriptResult = '';
    try {
      await agent.run({
        prompt: 'go',
        signal: run.signal,
        hooks: {
          ...toolAliasHooks(tools, run.signal),
          'tool:after': (h) => {
            if (h.name === 'codemode') scriptResult = typeof h.result === 'string' ? h.result : JSON.stringify(h.result);
          },
        },
      });
    } finally {
      vi.mocked(executeTool).mockImplementation(rowsOnly);
      await agent.destroy();
    }

    const bySql = Object.fromEntries(vi.mocked(executeTool).mock.calls.map(([, input, ctx]) => [input.sql as string, ctx]));
    // toBe: toMatchObject takes an AbortSignal (no own keys) for anything, undefined included.
    expect(bySql['select a']?.signal).toBe(run.signal);
    expect(bySql['select b']?.signal).toBe(run.signal);
    expect(bySql['select c']?.signal).toBeInstanceOf(AbortSignal);
    expect(scriptResult).toContain('app_db');
  }, 30_000);

  // A failed call came back as plain "Error: …" text, so the model
  // could tell only by reading it, and a script's call resolved to it.
  describe('a failed call', () => {
    const failing = async (run: () => Promise<void>) => {
      const rowsOnly = vi.mocked(executeTool).getMockImplementation()!;
      vi.mocked(executeTool)
        .mockClear()
        .mockImplementation(async () => ({ type: 'error', error: 'boom' }));
      try {
        await run();
      } finally {
        vi.mocked(executeTool).mockImplementation(rowsOnly);
      }
    };
    type WireResult = { type: string; callId?: string; output?: unknown; isError?: boolean };
    const resultsIn = (request: StreamOptions) =>
      Object.fromEntries(((request.messages.at(-1)?.content ?? []) as WireResult[]).filter((c) => c.type === 'tool_result').map((c) => [c.callId, c]));

    it('reaches the model with is_error and its text, by either name, in the run and a sub-agent', async () => {
      const { provider, requests } = scriptedProvider([
        {
          toolCalls: [
            { id: 'q1', name: 'run_sql', input: { sql: 'select a' } },
            { id: 'q2', name: 'query_snowflake', input: { sql: 'select b' } },
            { id: 'sp1', name: 'spawn', input: { task: 'count rows' } },
          ],
        },
        { toolCalls: [{ id: 'q3', name: 'query_snowflake', input: { sql: 'select c' } }] },
        { text: 'child report' },
        { text: 'Answer.' },
      ]);
      const tools = buildZidaneToolMap(TOOLS, dispatch);
      tools.spawn = createSpawnTool({ ...SUBAGENT_SPAWN_OPTIONS, preset: subagentPreset(tools) });
      const agent = createAgent({ provider, system: 'base prompt', tools });
      await failing(async () => {
        try {
          await agent.run({ prompt: 'go', hooks: toolAliasHooks(tools) });
        } finally {
          await agent.destroy();
        }
      });

      expect(vi.mocked(executeTool).mock.calls.map(([name]) => name)).toEqual(['run_sql', 'run_sql', 'run_sql']);
      const parent = resultsIn(requests[3]);
      expect(parent.q1).toMatchObject({ output: 'Error: boom', isError: true });
      expect(parent.q2).toMatchObject({ output: 'Error: boom', isError: true });
      expect(parent.sp1.isError).toBeFalsy();
      expect(resultsIn(requests[2]).q3).toMatchObject({ output: 'Error: boom', isError: true });
    }, 30_000);

    it('throws inside a script with the error text, by either name', async () => {
      const code = [
        'const attempt = async (label, call) => {',
        "  try { await call(); return label + ': resolved'; } catch (e) { return label + ': threw ' + e.message; }",
        '};',
        "return [await attempt('new', () => tools.run_sql({ sql: 'select a' })), await attempt('old', () => tools.query_snowflake({ sql: 'select b' }))].join('; ');",
      ].join('\n');
      const { provider } = scriptedProvider([
        { toolCalls: [{ id: 'cm1', name: 'codemode', input: { description: 'Failing queries', code } }] },
        { text: 'Answer.' },
      ]);
      const tools = buildZidaneToolMap(TOOLS, dispatch);
      const agent = createAgent({ provider, system: 'base prompt', tools, behavior: { codemode: codemodeBehavior('only') } });
      let scriptResult = '';
      await failing(async () => {
        try {
          await agent.run({
            prompt: 'go',
            hooks: {
              ...toolAliasHooks(tools),
              'tool:after': (h) => {
                if (h.name === 'codemode') scriptResult = typeof h.result === 'string' ? h.result : JSON.stringify(h.result);
              },
            },
          });
        } finally {
          await agent.destroy();
        }
      });

      expect(scriptResult).toContain('new: threw Error: boom; old: threw Error: boom');
    }, 30_000);
  });

  it('sends a frozen system prompt verbatim and captures a fresh one otherwise', async () => {
    const first = scriptedProvider([{ text: 'one' }]);
    const captured: string[] = [];
    const a1 = createAgent({ provider: first.provider, system: 'fresh v1', tools: {} });
    await a1.run({ prompt: 'hi', systemFreeze: { onCapture: (fresh) => { captured.push(fresh); } } });
    await a1.destroy();
    expect(captured).toHaveLength(1);
    expect(first.requests[0].system).toContain('fresh v1');

    const second = scriptedProvider([{ text: 'two' }]);
    const a2 = createAgent({ provider: second.provider, system: 'fresh v2', tools: {} });
    const onCapture = vi.fn();
    await a2.run({ prompt: 'hi', systemFreeze: { system: () => captured[0], onCapture } });
    await a2.destroy();
    expect(second.requests[0].system).toBe(first.requests[0].system);
    expect(onCapture).not.toHaveBeenCalled();
  }, 30_000);
});
