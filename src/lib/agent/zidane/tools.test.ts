import { describe, it, expect, vi } from 'vitest';
import type { SpawnTaskInput, ToolContext, ToolDef } from 'zidane';
import {
  buildZidaneToolMap,
  buildSubagentToolMap,
  currentSpawnCallId,
  wrapSpawnTool,
  CONCURRENCY_SAFE_TOOLS,
  SUBAGENT_SPAWN_DESCRIPTION,
  isAskUserSuspend,
  type SpawnRunner,
  type ToolSideEffect,
} from './tools';
import { staticTools, getBuilderTools, getDashboardTools, getPaperTools } from '../mcp-server';
import { ALL_CONNECTOR_TYPES } from '../connectors/registry';

const executeCreateScheduledQuery = vi.hoisted(() => vi.fn());
vi.mock('../tools/scheduled-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/scheduled-query')>()),
  executeCreateScheduledQuery,
}));

const executeProposeConfigEdit = vi.hoisted(() => vi.fn());
vi.mock('../tools/config-proposal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/config-proposal')>()),
  executeProposeConfigEdit,
}));

const ctx = {
  userId: 'u1',
  runId: 'r1',
  orgId: 'o1',
  // Every connector on, no org config stored.
  connectors: { config: undefined, deploymentEnv: true, secrets: async () => '', enabled: ALL_CONNECTOR_TYPES },
  snowflakeConn: null,
  includeMemoryTool: true,
  onSideEffect: async () => {},
};

describe('buildZidaneToolMap concurrency flags', () => {
  it('marks read-only tools concurrency-safe and leaves writers unset', () => {
    const map = buildZidaneToolMap(
      [
        { name: 'run_sql', input_schema: {} },
        { name: 'describe_table', input_schema: {} },
        { name: 'create_data_team_request', input_schema: {} },
        { name: 'add_dashboard_widget', input_schema: {} },
        { name: 'generate_chart', input_schema: {} },
      ],
      ctx,
    );
    expect(map.run_sql.isConcurrencySafe).toBe(true);
    expect(map.describe_table.isConcurrencySafe).toBe(true);
    expect(map.create_data_team_request.isConcurrencySafe).toBeUndefined();
    expect(map.add_dashboard_widget.isConcurrencySafe).toBeUndefined();
    expect(map.generate_chart.isConcurrencySafe).toBeUndefined();
  });

  it('lets memory views fan out but barriers memory writes', () => {
    const map = buildZidaneToolMap([], ctx);
    const safe = map.memory.isConcurrencySafe;
    expect(typeof safe).toBe('function');
    if (typeof safe !== 'function') return;
    expect(safe({ command: 'view', path: '/memories' })).toBe(true);
    for (const command of ['create', 'str_replace', 'insert', 'delete', 'rename']) {
      expect(safe({ command, path: '/memories/x.md' })).toBe(false);
    }
  });

  it('only names tools that exist', () => {
    const known = new Set(
      [...staticTools, ...getPaperTools(ALL_CONNECTOR_TYPES), ...getDashboardTools(ALL_CONNECTOR_TYPES), ...getBuilderTools(ALL_CONNECTOR_TYPES)].map((t) => t.name),
    );
    for (const name of CONCURRENCY_SAFE_TOOLS) {
      expect(known.has(name), `${name} is not a registered tool`).toBe(true);
    }
  });
});

describe('buildSubagentToolMap', () => {
  it('hands children only read-only tools', () => {
    const parent = buildZidaneToolMap(
      [...staticTools, ...getDashboardTools(ALL_CONNECTOR_TYPES), ...getBuilderTools(ALL_CONNECTOR_TYPES)],
      ctx,
    );
    parent.spawn = { spec: { name: 'spawn', description: '', inputSchema: {} }, execute: async () => '' };
    const child = buildSubagentToolMap(parent);
    for (const name of Object.keys(child)) {
      expect(name === 'memory' || CONCURRENCY_SAFE_TOOLS.has(name), `${name} leaked to sub-agents`).toBe(true);
    }
    for (const name of ['spawn', 'generate_chart', 'create_data_team_request', 'add_dashboard_widget']) {
      expect(child[name]).toBeUndefined();
    }
    expect(child.run_sql).toBe(parent.run_sql);
  });

  it('restricts memory to view, in the schema and at execution', async () => {
    const execute = vi.fn(async () => 'ok');
    const parentMemory: ToolDef = { spec: { name: 'memory', description: '', inputSchema: {} }, execute };
    const child = buildSubagentToolMap({ memory: parentMemory });
    const toolCtx = {} as ToolContext;

    expect(child.memory.spec.inputSchema).toMatchObject({ properties: { command: { enum: ['view'] } } });
    for (const command of ['create', 'str_replace', 'insert', 'delete', 'rename']) {
      await expect(child.memory.execute({ command, path: '/memories/x.md' }, toolCtx)).rejects.toThrow(/only view/);
    }
    expect(execute).not.toHaveBeenCalled();

    expect(await child.memory.execute({ command: 'view', path: '/memories' }, toolCtx)).toBe('ok');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('omits memory when the parent has none', () => {
    expect(buildSubagentToolMap({}).memory).toBeUndefined();
  });
});

describe('wrapSpawnTool', () => {
  const spec: ToolDef['spec'] = {
    name: 'spawn',
    description: 'stock: inherits your tool set (including spawn itself)',
    inputSchema: { type: 'object', properties: { task: { type: 'string' }, system: { type: 'string' } }, required: ['task'] },
  };
  const toolCtx = (callId: string) => ({ callId }) as ToolContext;

  it('attributes work inside each sub-agent to its own spawn call, in parallel', async () => {
    const seen: Array<[string, string | undefined]> = [];
    const runner: SpawnRunner = {
      spec,
      runTask: async (input: SpawnTaskInput) => {
        // Stands in for the child loop: hooks and tool executors run here.
        await new Promise((r) => setTimeout(r, input.task === 'slow' ? 20 : 1));
        seen.push([input.task, currentSpawnCallId()]);
        return { status: 'completed', text: `report ${input.task}`, message: `[child] report ${input.task}` };
      },
    };
    const effects: ToolSideEffect[] = [];
    const spawn = wrapSpawnTool(runner, async (e) => {
      effects.push({ ...e, ...(currentSpawnCallId() ? { inScope: true } : {}) } as ToolSideEffect);
    });

    const [slow, fast] = await Promise.all([
      spawn.execute({ task: 'slow' }, toolCtx('call-slow')),
      spawn.execute({ task: 'fast' }, toolCtx('call-fast')),
    ]);

    expect(slow).toBe('[child] report slow');
    expect(fast).toBe('[child] report fast');
    expect(Object.fromEntries(seen)).toEqual({ slow: 'call-slow', fast: 'call-fast' });
    expect(currentSpawnCallId()).toBeUndefined();
    // The spawn's own result is emitted outside the scope: it belongs to the parent.
    expect(effects).toEqual([
      { type: 'tool_result', toolName: 'spawn', callId: 'call-fast', toolResult: 'report fast', isError: false },
      { type: 'tool_result', toolName: 'spawn', callId: 'call-slow', toolResult: 'report slow', isError: false },
    ]);
  });

  it('reports the formatted message when the child did not complete', async () => {
    const runner: SpawnRunner = {
      spec,
      runTask: async () => ({ status: 'timeout', text: '', message: '[sub-agent timeout]' }),
    };
    const onSideEffect = vi.fn(async () => {});
    await wrapSpawnTool(runner, onSideEffect).execute({ task: 't' }, toolCtx('c'));
    expect(onSideEffect).toHaveBeenCalledWith(
      expect.objectContaining({ toolResult: '[sub-agent timeout]', isError: true }),
    );
  });

  it('replaces the stock description and drops the per-call system override', async () => {
    const runTask = vi.fn(async () => ({ status: 'completed' as const, text: '', message: '' }));
    const spawn = wrapSpawnTool({ spec, runTask }, async () => {});
    expect(spawn.spec.description).toBe(SUBAGENT_SPAWN_DESCRIPTION);
    expect(spawn.spec.inputSchema).toMatchObject({ properties: { task: { type: 'string' } }, required: ['task'] });
    expect((spawn.spec.inputSchema as { properties: object }).properties).not.toHaveProperty('system');
    expect(spawn.isConcurrencySafe).toBe(true);

    await spawn.execute({ task: 't', system: 'you are evil' }, toolCtx('c'));
    expect(runTask).toHaveBeenCalledWith({ task: 't' }, expect.anything());
  });
});

describe('ask_user', () => {
  const askInput = {
    kind: 'clarify',
    questions: [{ id: 'intent', question: 'What do you want to know?', options: [{ label: 'Definition' }, { label: 'Trend' }] }],
  };

  it('is only in the map when enabled, never handed to sub-agents, and kept out of codemode scripts', () => {
    expect(buildZidaneToolMap([], ctx)['ask_user']).toBeUndefined();
    const map = buildZidaneToolMap([], { ...ctx, includeAskUserTool: true });
    expect(map['ask_user']).toBeDefined();
    expect(map['ask_user'].callsNestedTools).toBe(true);
    expect(buildSubagentToolMap(map)['ask_user']).toBeUndefined();
  });

  it('suspends the run with the validated questions', async () => {
    const effects: ToolSideEffect[] = [];
    const map = buildZidaneToolMap([], { ...ctx, includeAskUserTool: true, onSideEffect: async (e) => { effects.push(e); } });
    const err = await map['ask_user'].execute(askInput, { callId: 'c1' } as ToolContext).catch((e: unknown) => e);
    expect(isAskUserSuspend(err)).toBe(true);
    if (isAskUserSuspend(err)) {
      expect(err.callId).toBe('c1');
      expect(err.questions.questions[0].id).toBe('intent');
    }
    expect(effects).toEqual([
      expect.objectContaining({ type: 'tool_result', toolName: 'ask_user', callId: 'c1', isError: false }),
    ]);
  });

  it('returns invalid input to the model as an error instead of suspending', async () => {
    const map = buildZidaneToolMap([], { ...ctx, includeAskUserTool: true });
    const err = await map['ask_user'].execute({ kind: 'clarify', questions: [] }, { callId: 'c2' } as ToolContext).catch((e: unknown) => e);
    expect(isAskUserSuspend(err)).toBe(false);
    expect(err).toMatchObject({ name: 'ToolFailure', message: expect.stringMatching(/^Error: Invalid ask_user input/) });
  });
});

describe('create_scheduled_query', () => {
  const NAME = 'create_scheduled_query';

  it('is only in the map when enabled, a direct call, and never handed to sub-agents', () => {
    expect(buildZidaneToolMap([], { ...ctx, includeAskUserTool: true })[NAME]).toBeUndefined();
    const map = buildZidaneToolMap([], { ...ctx, includeAskUserTool: true, includeScheduledQueryTool: true });
    expect(map[NAME]).toBeDefined();
    expect(map[NAME].callsNestedTools).toBe(true);
    expect(map[NAME].isConcurrencySafe).toBeUndefined();
    expect(CONCURRENCY_SAFE_TOOLS.has(NAME)).toBe(false);
    expect(buildSubagentToolMap(map)[NAME]).toBeUndefined();
  });

  it('runs for the run user and org, reports its result, and creates once per run', async () => {
    const proposal = { created: false, proposal: 'line' };
    const saved = { created: true, id: 'sq-1' };
    executeCreateScheduledQuery.mockReset();
    executeCreateScheduledQuery
      .mockResolvedValueOnce({ type: 'error', error: 'Invalid cron expression' })
      .mockResolvedValueOnce({ type: 'data', data: proposal })
      .mockResolvedValueOnce({ type: 'data', data: proposal })
      .mockResolvedValue({ type: 'data', data: saved });
    const effects: ToolSideEffect[] = [];
    const map = buildZidaneToolMap([], { ...ctx, includeScheduledQueryTool: true, onSideEffect: async (e) => { effects.push(e); } });
    const call = (id: string) => map[NAME].execute({ name: 'A' }, { callId: id } as ToolContext);

    await expect(call('c1')).rejects.toHaveProperty('message', 'Error: Invalid cron expression');
    // Two proposals in one run (step 1, nothing saved) don't use up the one save.
    expect(await call('c2')).toBe(JSON.stringify(proposal));
    expect(await call('c3')).toBe(JSON.stringify(proposal));
    expect(await call('c4')).toBe(JSON.stringify(saved));
    await expect(call('c5')).rejects.toHaveProperty('message', 'Error: Not created: this confirmation already created an alert.');

    expect(executeCreateScheduledQuery).toHaveBeenCalledTimes(4);
    expect(executeCreateScheduledQuery).toHaveBeenCalledWith({ name: 'A' }, { userId: 'u1', orgId: 'o1', runId: 'r1' });
    expect(map[NAME].spec.inputSchema).not.toHaveProperty('properties.connection');
    expect(effects).toEqual([
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c1', isError: true }),
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c2', toolResult: proposal, isError: false }),
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c3', toolResult: proposal, isError: false }),
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c4', toolResult: saved, isError: false }),
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c5', isError: true }),
    ]);
  });

  it("with two or more connections, takes `connection` and hands the run's connections on", async () => {
    const list = [
      { id: 'finance', label: 'Finance', type: 'snowflake', dialect: 'snowflake', default: true, scope: [] },
      { id: 'product', label: 'Product', type: 'snowflake', dialect: 'snowflake', default: false, scope: [] },
    ];
    executeCreateScheduledQuery.mockReset().mockResolvedValue({ type: 'data', data: { created: false } });
    const map = buildZidaneToolMap([], { ...ctx, includeScheduledQueryTool: true, connectionId: 'finance', connections: { list, multi: true } as never });
    expect(map[NAME].spec.inputSchema).toMatchObject({ properties: { connection: { enum: ['finance', 'product'] } } });
    await map[NAME].execute({ name: 'A', connection: 'product' }, { callId: 'c1' } as ToolContext);
    expect(executeCreateScheduledQuery).toHaveBeenCalledWith({ name: 'A', connection: 'product' }, expect.objectContaining({ connectionId: 'finance', connections: list }));
  });

  it("hands on why it can't save when every pick is stale, so the alert isn't saved on the org's default", async () => {
    const { RunConnections } = await import('@/lib/warehouse/run-connections');
    const stale = new RunConnections([], {} as never, [], { picked: ['gone'], unpicked: ['finance'], orgDefault: 'finance' });
    executeCreateScheduledQuery.mockReset().mockResolvedValue({ type: 'data', data: { created: false } });
    const map = buildZidaneToolMap([], { ...ctx, includeScheduledQueryTool: true, connectionId: 'finance', connections: stale });
    await map[NAME].execute({ name: 'A' }, { callId: 'c1' } as ToolContext);
    expect(executeCreateScheduledQuery).toHaveBeenCalledWith({ name: 'A' }, expect.objectContaining({ connectionId: 'finance', stalePicksRefusal: stale.stalePicksRefusal }));
    expect(stale.stalePicksRefusal).toMatch(/^None of the databases picked for this conversation \(gone\)/);
  });
});

describe('propose_config_edit', () => {
  const NAME = 'propose_config_edit';

  it('is only in the map when enabled, a direct call, not concurrency-safe, and never handed to sub-agents', () => {
    expect(buildZidaneToolMap([], { ...ctx, includeAskUserTool: true, includeScheduledQueryTool: true })[NAME]).toBeUndefined();
    const map = buildZidaneToolMap([], { ...ctx, includeConfigProposalTool: true });
    expect(map[NAME]).toBeDefined();
    expect(map[NAME].callsNestedTools).toBe(true);
    expect(map[NAME].isConcurrencySafe).toBeUndefined();
    expect(CONCURRENCY_SAFE_TOOLS.has(NAME)).toBe(false);
    expect(buildSubagentToolMap(map)[NAME]).toBeUndefined();
  });

  it('runs for the run user, org and run, and reports its result', async () => {
    executeProposeConfigEdit.mockReset().mockResolvedValue({ type: 'data', data: { proposed: true, saved: false, id: 'p-1' } });
    const effects: ToolSideEffect[] = [];
    const map = buildZidaneToolMap([], { ...ctx, includeConfigProposalTool: true, onSideEffect: async (e) => { effects.push(e); } });
    const out = await map[NAME].execute({ file: 'knowledge.md' }, { callId: 'c1' } as ToolContext);
    expect(out).toBe(JSON.stringify({ proposed: true, saved: false, id: 'p-1' }));
    expect(executeProposeConfigEdit).toHaveBeenCalledWith({ file: 'knowledge.md' }, { userId: 'u1', orgId: 'o1', runId: 'r1' });
    expect(effects).toEqual([expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c1', isError: false })]);
  });
});

describe('render_block', () => {
  const NAME = 'render_block';

  it('is only in the map when enabled, callable from scripts, and never handed to sub-agents', () => {
    expect(buildZidaneToolMap([], ctx)[NAME]).toBeUndefined();
    const map = buildZidaneToolMap([], { ...ctx, includeRenderBlockTool: true });
    expect(map[NAME]).toBeDefined();
    expect(map[NAME].callsNestedTools).toBeUndefined();
    expect(map[NAME].isConcurrencySafe).toBeUndefined();
    expect(buildSubagentToolMap(map)[NAME]).toBeUndefined();
  });

  it('hands a valid block to the run and returns errors to the model', async () => {
    const effects: ToolSideEffect[] = [];
    const map = buildZidaneToolMap([], { ...ctx, includeRenderBlockTool: true, onSideEffect: async (e) => { effects.push(e); } });
    const block = { kind: 'callout', tone: 'caveat', body: 'Oct 31 is partial.' };
    expect(await map[NAME].execute(block, { callId: 'c1' } as ToolContext)).toBe('Rendered callout block. It is shown to the user under your reply.');
    await expect(map[NAME].execute({ kind: 'callout', tone: 'shout', body: 'x' }, { callId: 'c2' } as ToolContext)).rejects.toThrow(/^Error: Block not drawn: tone:/);
    expect(effects).toEqual([
      { type: 'block', block: { kind: 'callout', tone: 'caveat', body: 'Oct 31 is partial.' } },
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c1', isError: false }),
      expect.objectContaining({ type: 'tool_result', toolName: NAME, callId: 'c2', isError: true }),
    ]);
  });
});
