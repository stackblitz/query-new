import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentHookMap, AgentHooks, Preset, SpawnTaskInput, SpawnTaskOutcome, ToolContext, ToolDef } from 'zidane';
import { executeTool, formatToolResult, type ToolResult as DispatchResult } from '../mcp-server';
import { executeMemoryCommand, type MemoryCommand } from '../tools/memory';
import { executeCreateScheduledQuery, scheduledQueryToolFor } from '../tools/scheduled-query';
import { CREATE_SCHEDULED_QUERY_TOOL_NAME } from '../alert-offer';
import { executeProposeConfigEdit, proposeConfigEditTool } from '../tools/config-proposal';
import { PROPOSE_CONFIG_EDIT_TOOL_NAME } from '../config-proposal';
import { executeRenderBlock, RENDER_BLOCK_TOOL_NAME, renderBlockSchema, renderBlockTool, renderedBlockText } from '../tools/story';
import type { StoryBlock } from '@/lib/story/types';
import { askUserTool, ASK_USER_TOOL_NAME, parseAskUserInput, type AskUserInput } from '@/lib/ask-user';
import { DIRECT_CALL_TOOLS } from './codemode';
import { concurrencySafeToolNames } from '../connectors/registry';
import type { ConnectorSetup } from '../connectors/types';
import type { McpRunSessions } from '../tools/mcp';
import type { ChartConfig } from '@/types';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { RunConnections } from '@/lib/warehouse/run-connections';
import type { SemanticYaml } from '@/lib/org-config/schema';
import type { ArtifactQuery, RunQueryLog } from '@/lib/artifacts/sql';
import { clampQueryLimit, querySnowflakeSchema } from '../tools/snowflake';
import { canonicalToolName, RUN_SQL_TOOL, TOOL_ALIASES } from '../tool-names';
import { createPlan, PlanRevisionConflictError, revisePlan, updatePlanStep } from '@/lib/plans/store';
import { PlanInputError } from '@/lib/plans/ops';
import { createPlanSchema, renderPlan, revisePlanSchema, updateStepSchema, type SessionPlan } from '@/lib/plans/types';
import { CREATE_PLAN_TOOL, planToolSpecs, REVISE_PLAN_TOOL, UPDATE_PLAN_STEP_TOOL } from '@/lib/plans/tool-specs';

interface AnthropicToolShape {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export type ToolSideEffect =
  | { type: 'tool_use'; toolName: string; toolInput: Record<string, unknown>; callId: string }
  /** query: the SQL the chart's rows came from, when the run's query log can tell. */
  | { type: 'chart'; chart: ChartConfig; query?: ArtifactQuery | null }
  /** A story block for the reply (render_block). */
  | { type: 'block'; block: StoryBlock }
  | { type: 'tool_result'; toolName: string; toolResult: unknown; isError: boolean; callId?: string }
  /** The session plan after a plan tool wrote it. */
  | { type: 'plan'; plan: SessionPlan };

/** What the plan tools need from the run (see buildPlanTools). */
export interface PlanToolsCtx {
  sessionId: string;
  /** The id the run's reply will be saved under, linked from the steps it finishes. */
  replyMessageId?: string;
  /** Ids of the artifacts the run has made so far, oldest first. */
  artifactIds: () => string[];
  /**
   * The newest plan version the model has read: set from the run's prompt and
   * by plan-edit steers (run.ts), advanced here by each plan tool result.
   * revise_plan is refused over a user's edit made after it.
   */
  seen: { version?: number };
}

export interface ZidaneToolsDispatchCtx {
  userId: string;
  /** The admin who started the run while impersonating userId (runs.acting_user_id), for audit events only. */
  actingUserId?: string;
  runId: string;
  /** The run row's org (read when the run is claimed); org-scoped tools act in it. */
  orgId: string;
  /** The run's connector setup (connectors/setup.ts): what each tool call runs under. */
  connectors: ConnectorSetup;
  dashboardId?: string;
  /** A paper-surface run's paper: the paper tools act on it when no paper_id is given. */
  paperId?: string;
  /** The run's session, for the tools that act on it (save_chat_as_paper). */
  sessionId?: string;
  /** The host the run was started from, for links the tools write (RunContext.appUrl). */
  appUrl?: string;
  snowflakeConn: SnowflakeClient | null;
  /** The org connection snowflakeConn is (the org's default): the SQL the run saves records it (W.8). */
  connectionId?: string;
  /** Every connection the SQL tools reach (W.9); with two or more, results and the codemode output schema carry `connection`. */
  connections?: RunConnections;
  /** semantic.yaml's retired tables, which list_tables and describe_table mark. */
  retiredTables?: SemanticYaml['retiredTables'];
  /** The run's surface (run-surface.ts), for tools that check it per call (Bolt's). */
  surface?: string;
  /** The run's MCP server sessions (tools/mcp.ts): the run closes them when it ends. */
  mcpSessions?: McpRunSessions;
  includeMemoryTool: boolean;
  /** The memory tool may only view (eval runs: surfaceWritesMemories). */
  memoryReadOnly?: boolean;
  /** Give the agent ask_user (top-level interactive runs only; never sub-agents). */
  includeAskUserTool?: boolean;
  /** Give the agent the plan tools (same runs as ask_user; never sub-agents). */
  plan?: PlanToolsCtx;
  /** Give the agent create_scheduled_query (chat runs that also have ask_user, which confirms it). */
  includeScheduledQueryTool?: boolean;
  /** Give the agent propose_config_edit (top-level chat runs of an org admin only; never sub-agents). */
  includeConfigProposalTool?: boolean;
  /** Give the agent render_block (story blocks: plain web chat with the user's "Visual story" setting on; never sub-agents). */
  includeRenderBlockTool?: boolean;
  onSideEffect: (effect: ToolSideEffect) => Promise<void>;
  dryRunLinear?: boolean;
  /** The run's successful queries, to attach a chart's SQL to its artifact. */
  queryLog?: RunQueryLog;
}

/**
 * A failed call of one of our tools, thrown with the text the model reads
 * (`Error: …`), so zidane sends it with is_error and a codemode script's call
 * rejects with that text instead of resolving to it. The name is
 * zidane's ToolFailure, which 8.2.5 recognises by name (isToolFailure) but
 * doesn't export: the text goes out as is, without the `Tool error:` prefix
 * other exceptions get, and doesn't count toward zidane's tool-error nudge.
 */
export class ToolCallFailed extends Error {
  constructor(text: string) {
    super(text);
    this.name = 'ToolFailure';
  }
}

const MEMORY_TOOL_SPEC: ToolDef['spec'] = {
  name: 'memory',
  description: 'Persistent memory across sessions. Files live under /memories. Commands: view, create, str_replace, insert, delete, rename. ALWAYS check /memories at the start of analysis to recall prior schema knowledge, user preferences, and key findings.',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        enum: ['view', 'create', 'str_replace', 'insert', 'delete', 'rename'],
      },
      path: { type: 'string', description: 'Path under /memories' },
      file_text: { type: 'string' },
      old_str: { type: 'string' },
      new_str: { type: 'string' },
      insert_line: { type: 'number' },
      insert_text: { type: 'string' },
      new_path: { type: 'string' },
    },
    required: ['command', 'path'],
  },
};

// Read-only tools zidane may run side by side when the model issues several
// tool_use blocks in one turn (default cap: 10). Each connector declares its
// own (`concurrencySafe`, src/lib/agent/connectors); everything else stays
// unset and barriers.
export const CONCURRENCY_SAFE_TOOLS: ReadonlySet<string> = new Set(concurrencySafeToolNames());

// Tools that hand codemode scripts the raw `data` of their result
// (ToolContext.reportStructured) instead of the text the model reads. zidane
// resolves a script call to the reported value whenever there is one, so only
// tools listed here may report: the schema is what tells the model the call
// returns an object (it becomes the return type in the codemode description).
// Every other tool resolves to its text, as declared.
export const TOOL_OUTPUT_SCHEMAS: Readonly<Record<string, Record<string, unknown>>> = {
  [RUN_SQL_TOOL]: {
    type: 'object',
    properties: {
      columns: { type: 'array', items: { type: 'string' } },
      rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
      row_count: { type: 'number' },
      execution_time_ms: { type: 'number' },
      truncated: { type: 'boolean' },
    },
    required: ['columns', 'rows', 'row_count'],
  },
};

/** TOOL_OUTPUT_SCHEMAS[name], with the `connection` a result carries when the run has two or more connections. */
export function toolOutputSchema(name: string, multiConnection: boolean): Record<string, unknown> | undefined {
  const schema = TOOL_OUTPUT_SCHEMAS[name];
  if (!schema || !multiConnection || name !== RUN_SQL_TOOL) return schema;
  const properties = schema.properties as Record<string, unknown>;
  return { ...schema, properties: { connection: { type: 'string' }, ...properties }, required: ['connection', ...(schema.required as string[])] };
}

// Sub-agent spawning. Children run the zidane `spawn` tool's child loop over a
// tool map we hand it explicitly (`preset.tools`) — left to inherit, they'd get
// the parent's full map, whose executors close over the parent run's
// onSideEffect: a child's generate_chart would land in the parent's message and
// its mutators would write for real. So children only see read-only tools.
// createSpawnTool itself is called in run.ts, so unit tests can load this
// module without the zidane runtime.
export const SUBAGENT_SPAWN_OPTIONS = {
  maxConcurrent: 3,
  // No grandchildren; the child map has no `spawn` either, this is the backstop.
  maxDepth: 1,
  timeoutMs: 10 * 60 * 1000,
  // Child turns stay out of the session: history is rebuilt from Postgres and
  // the parent only needs the child's final report (the spawn tool result).
  persist: false,
} as const;

// Which spawn call the current code runs under. The sub-agent's whole loop
// (its hooks bubbling up as child:*, and our tool executors) runs inside
// `spawnScope.run(callId, ...)`, so every event it emits can be attributed to
// its spawn exactly, even with several spawns running in parallel.
const spawnScope = new AsyncLocalStorage<string>();

export function currentSpawnCallId(): string | undefined {
  return spawnScope.getStore();
}

export const SUBAGENT_SPAWN_DESCRIPTION =
  'Delegate a self-contained investigation to a sub-agent that runs in parallel and returns only its final report. ' +
  'The sub-agent has read-only tools (schema lookup, SQL, dbt, metrics docs, read-only integrations, memory view); ' +
  'it cannot chart, write memory, modify anything, or spawn further sub-agents. It has not seen this conversation: ' +
  'put everything it needs (question, tables, date ranges, what to report back) in `task`. ' +
  'Issue several spawn calls in one turn to run them side by side. Do NOT spawn for a single query you could just run yourself.';

/** The slice of zidane's SpawnTool the wrapper needs (keeps this module off the zidane runtime). */
export interface SpawnRunner {
  spec: ToolDef['spec'];
  runTask: (input: SpawnTaskInput, ctx: ToolContext) => Promise<SpawnTaskOutcome>;
}

/**
 * Wrap zidane's spawn tool so it (a) scopes the sub-agent run for event
 * attribution, (b) reports its own tool_result (zidane's spawn bypasses
 * runDispatch, so the UI's spawn row would otherwise never complete) carrying
 * the child's bare report, and (c) describes what our sub-agents can actually
 * do: the stock description promises the parent's full tool set and `spawn`.
 */
export function wrapSpawnTool(
  spawn: SpawnRunner,
  onSideEffect: (effect: ToolSideEffect) => Promise<void>,
): ToolDef {
  const properties = withoutSystem(
    (spawn.spec.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
  );
  return {
    spec: {
      ...spawn.spec,
      description: SUBAGENT_SPAWN_DESCRIPTION,
      // No per-call `system`: replacing the analytics prompt would drop the
      // schema and metric guidance a sub-agent needs.
      inputSchema: { ...spawn.spec.inputSchema, properties },
    },
    isConcurrencySafe: true,
    execute: async (input, ctx) => {
      const outcome = await spawnScope.run(ctx.callId, () =>
        spawn.runTask(withoutSystem(input) as unknown as SpawnTaskInput, ctx),
      );
      await onSideEffect({
        type: 'tool_result',
        toolName: 'spawn',
        callId: ctx.callId,
        toolResult: outcome.status === 'completed' ? outcome.text : outcome.message,
        // Timeout / error / rejection / abort all mean no report came back.
        isError: outcome.status !== 'completed',
      });
      return outcome.message;
    },
  };
}

function withoutSystem(obj: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...obj };
  delete copy.system;
  return copy;
}

/**
 * Thrown by ask_user to end the run: the agent has asked the user something
 * and must not continue until they answer. `behavior.shouldRethrowToolError`
 * lets it out of zidane's loop, and run.ts finishes the run as a success with
 * the questions saved on the reply — no run is held open waiting for a click.
 */
export class AskUserSuspend extends Error {
  readonly questions: AskUserInput;
  readonly callId: string;

  constructor(questions: AskUserInput, callId: string) {
    super('ask_user: waiting for the user');
    this.name = 'AskUserSuspend';
    this.questions = questions;
    this.callId = callId;
  }
}

export function isAskUserSuspend(err: unknown): err is AskUserSuspend {
  return err instanceof AskUserSuspend;
}

function buildAskUserTool(dispatch: ZidaneToolsDispatchCtx): ToolDef {
  return {
    spec: {
      name: askUserTool.name,
      description: askUserTool.description,
      inputSchema: askUserTool.input_schema,
    },
    execute: async (input, toolCtx) => {
      const parsed = parseAskUserInput(input);
      if (!parsed.ok) {
        await dispatch.onSideEffect({
          type: 'tool_result',
          toolName: ASK_USER_TOOL_NAME,
          callId: toolCtx.callId,
          toolResult: parsed.error,
          isError: true,
        });
        throw new ToolCallFailed(`Error: ${parsed.error}`);
      }
      await dispatch.onSideEffect({
        type: 'tool_result',
        toolName: ASK_USER_TOOL_NAME,
        callId: toolCtx.callId,
        toolResult: parsed.value,
        isError: false,
      });
      throw new AskUserSuspend(parsed.value, toolCtx.callId);
    },
    // Not callable from codemode scripts: zidane keeps tools that call other
    // tools on the wire in 'only' mode, so the model always calls this
    // directly and the suspend can't be swallowed inside a script worker.
    callsNestedTools: true,
  };
}

/**
 * create_plan, update_plan_step, revise_plan. Each writes the session plan
 * (src/lib/plans/store.ts), reports it as a `plan` side effect for the UI, and
 * returns the whole plan rendered, so the newest copy is always in recent turns.
 * Charts made between a step going in_progress (or the previous step finishing)
 * and it finishing are linked to it: the model never sees artifact ids.
 */
function buildPlanTools(dispatch: ZidaneToolsDispatchCtx, plan: PlanToolsCtx): Record<string, ToolDef> {
  const startedAt = new Map<string, number>();
  let lastFinishedAt = 0;

  const run = async (
    toolName: string,
    callId: string,
    write: () => Promise<SessionPlan>,
  ): Promise<string> => {
    let text: string;
    let isError = false;
    try {
      const written = await write();
      plan.seen.version = written.version;
      await dispatch.onSideEffect({ type: 'plan', plan: written });
      text = renderPlan(written);
    } catch (err) {
      isError = true;
      // The refusal shows the model the current plan.
      if (err instanceof PlanRevisionConflictError) plan.seen.version = err.current.version;
      text = `Error: ${err instanceof Error ? err.message : String(err)}`;
      if (!(err instanceof PlanInputError)) console.error(`[zidane-tools] ${toolName} failed:`, err);
    }
    await dispatch.onSideEffect({ type: 'tool_result', toolName, callId, toolResult: text, isError });
    if (isError) throw new ToolCallFailed(text);
    return text;
  };

  const invalid = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
    new PlanInputError(`Invalid input: ${error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`);

  const specs = Object.fromEntries(planToolSpecs.map((s) => [s.name, s]));
  const def = (name: string, execute: ToolDef['execute']): ToolDef => ({
    spec: { name, description: specs[name].description, inputSchema: specs[name].inputSchema as Record<string, unknown> },
    execute,
  });

  return {
    [CREATE_PLAN_TOOL]: def(CREATE_PLAN_TOOL, (input, toolCtx) =>
      run(CREATE_PLAN_TOOL, toolCtx.callId, async () => {
        const parsed = createPlanSchema.safeParse(input);
        if (!parsed.success) throw invalid(parsed.error);
        startedAt.clear();
        lastFinishedAt = plan.artifactIds().length;
        return createPlan(plan.sessionId, dispatch.orgId, parsed.data, 'agent');
      }),
    ),
    [UPDATE_PLAN_STEP_TOOL]: def(UPDATE_PLAN_STEP_TOOL, (input, toolCtx) =>
      run(UPDATE_PLAN_STEP_TOOL, toolCtx.callId, async () => {
        const parsed = updateStepSchema.safeParse(input);
        if (!parsed.success) throw invalid(parsed.error);
        const { step_id: stepId, status, note } = parsed.data;
        const made = plan.artifactIds();
        const finished = status === 'done' || status === 'skipped';
        if (status === 'in_progress') startedAt.set(stepId, made.length);
        const from = startedAt.get(stepId) ?? lastFinishedAt;
        const written = await updatePlanStep(plan.sessionId, dispatch.orgId, {
          stepId,
          status,
          note,
          ...(status === 'done' && { artifactIds: made.slice(from), messageId: plan.replyMessageId }),
        });
        if (finished) {
          startedAt.delete(stepId);
          lastFinishedAt = made.length;
        }
        return written;
      }),
    ),
    [REVISE_PLAN_TOOL]: def(REVISE_PLAN_TOOL, (input, toolCtx) =>
      run(REVISE_PLAN_TOOL, toolCtx.callId, async () => {
        const parsed = revisePlanSchema.safeParse(input);
        if (!parsed.success) throw invalid(parsed.error);
        return revisePlan(plan.sessionId, dispatch.orgId, parsed.data, plan.seen.version);
      }),
    ),
  };
}

function buildCreateScheduledQueryTool(dispatch: ZidaneToolsDispatchCtx): ToolDef {
  // One alert per confirmation: a retry after a validation error may still
  // create, but a second alert in the same run may not.
  let created = false;
  const connections = dispatch.connections?.list;
  const tool = scheduledQueryToolFor(connections ?? []);
  return {
    spec: {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.input_schema,
    },
    execute: async (input, toolCtx) => {
      const result: DispatchResult = created
        ? { type: 'error', error: 'Not created: this confirmation already created an alert.' }
        : await executeCreateScheduledQuery(input, { userId: dispatch.userId, actingUserId: dispatch.actingUserId, orgId: dispatch.orgId, runId: dispatch.runId, connectionId: dispatch.connectionId, connections, stalePicksRefusal: dispatch.connections?.stalePicksRefusal });
      // A proposal (step 1) is data too, with created: false; only a save counts.
      if (result.type === 'data' && (result.data as { created?: unknown } | null)?.created === true) created = true;
      await dispatch.onSideEffect({
        type: 'tool_result',
        toolName: CREATE_SCHEDULED_QUERY_TOOL_NAME,
        callId: toolCtx.callId,
        toolResult: result.type === 'data' ? result.data : formatToolResult(result),
        isError: result.type === 'error',
      });
      return resultText(result);
    },
    // On the wire, never inside a codemode script: codemode lists a tool by its
    // first sentence only, and this one's confirmation rule must be read in full.
    callsNestedTools: true,
  };
}

function buildProposeConfigEditTool(dispatch: ZidaneToolsDispatchCtx): ToolDef {
  return {
    spec: {
      name: proposeConfigEditTool.name,
      description: proposeConfigEditTool.description,
      inputSchema: proposeConfigEditTool.input_schema,
    },
    execute: async (input, toolCtx) => {
      const result = await executeProposeConfigEdit(input, { userId: dispatch.userId, orgId: dispatch.orgId, runId: dispatch.runId });
      await dispatch.onSideEffect({
        type: 'tool_result',
        toolName: PROPOSE_CONFIG_EDIT_TOOL_NAME,
        callId: toolCtx.callId,
        toolResult: result.type === 'data' ? result.data : formatToolResult(result),
        isError: result.type === 'error',
      });
      return resultText(result);
    },
    // On the wire, never inside a codemode script: its "only after the user agreed" rule must be read in full.
    callsNestedTools: true,
  };
}

/** render_block: validates a story block and hands it to the run, which shows it under the reply. */
function buildRenderBlockTool(dispatch: ZidaneToolsDispatchCtx): ToolDef {
  return {
    spec: {
      name: renderBlockTool.name,
      description: renderBlockTool.description,
      inputSchema: renderBlockTool.input_schema,
    },
    execute: async (input, toolCtx) => {
      const parsed = renderBlockSchema.safeParse(input);
      const result = parsed.success
        ? executeRenderBlock(parsed.data)
        : { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') };
      if ('block' in result) await dispatch.onSideEffect({ type: 'block', block: result.block });
      const text = 'block' in result ? renderedBlockText(result.block) : `Error: Block not drawn: ${result.error}`;
      await dispatch.onSideEffect({
        type: 'tool_result',
        toolName: RENDER_BLOCK_TOOL_NAME,
        callId: toolCtx.callId,
        toolResult: text,
        isError: !('block' in result),
      });
      if (!('block' in result)) throw new ToolCallFailed(text);
      return text;
    },
  };
}

/**
 * zidane's `tool:unknown` hook: a call by an old tool name (tool-names.ts) runs
 * the tool it now names, so a saved workflow prompt that still says
 * query_snowflake keeps working. zidane's own `toolAliases` can't do this: they
 * rename the tool on the wire, one name per tool, and the old name must stay
 * off the tool list. A codemode script never reaches this hook: see
 * resolveAliasedScriptCalls.
 * `signal`: the run's, which the hook's context doesn't carry; it cancels the
 * call's warehouse queries as for a direct call.
 */
export function resolveAliasedToolCall(toolMap: Record<string, ToolDef>, signal?: AbortSignal): AgentHooks['tool:unknown'] {
  return async (hctx) => {
    const name = canonicalToolName(hctx.name);
    const tool = name === hctx.name ? undefined : toolMap[name];
    if (!tool) return;
    try {
      // The executors behind an aliased name (runDispatch) read callId and signal only.
      hctx.result = await tool.execute(hctx.input, { callId: hctx.callId, signal } as ToolContext);
    } catch (err) {
      if (!(err instanceof ToolCallFailed)) throw err;
      // zidane 8.2.5 sends a result set here without is_error, and this hook
      // has no error field. A hook that throws becomes the call's
      // error result instead, as `Error: <message>`: so the message drops our
      // own prefix, and the text is the same as by the current name.
      throw new Error(err.message.replace(/^Error: /, ''));
    }
    hctx.suppressError = true;
  };
}

const SCRIPT_ALIAS_PATTERNS = [...TOOL_ALIASES].map(([alias, name]) => ({
  // tools.query_snowflake, tools?.query_snowflake, tools['query_snowflake']
  dotted: new RegExp(`(\\btools\\s*\\??\\.\\s*)${alias}\\b`, 'g'),
  indexed: new RegExp(`(\\btools\\s*\\[\\s*)(['"\`])${alias}\\2`, 'g'),
  name,
}));

/**
 * zidane's `tool:gate` hook: a codemode script's calls by an old tool name are
 * rewritten to the current one before the script runs. The script's `tools`
 * object holds the offered names only and throws on any other before a hook
 * fires, so resolveAliasedToolCall can't help there; rewritten, the call gets
 * the tool's structured result like any other.
 */
export const resolveAliasedScriptCalls: AgentHooks['tool:gate'] = (hctx) => {
  if (hctx.name !== 'codemode' || typeof hctx.input.code !== 'string') return;
  let code = hctx.input.code;
  for (const { dotted, indexed, name } of SCRIPT_ALIAS_PATTERNS) {
    code = code.replace(dotted, `$1${name}`).replace(indexed, `$1$2${name}$2`);
  }
  if (code !== hctx.input.code) hctx.input = { ...hctx.input, code };
};

/** The hooks that let a call by an old tool name run over `toolMap`, directly or from a script. */
export function toolAliasHooks(toolMap: Record<string, ToolDef>, signal?: AbortSignal): AgentHookMap {
  return { 'tool:unknown': resolveAliasedToolCall(toolMap, signal), 'tool:gate': resolveAliasedScriptCalls };
}

/**
 * The spawn tool's `preset`: the child's tools, and the alias hooks over them.
 * A child runs its own loop, which the parent run's hooks don't reach.
 * `signal`: the parent run's, so stopping the run cancels an aliased call's queries.
 */
export function subagentPreset(parentTools: Record<string, ToolDef>, signal?: AbortSignal): Preset {
  const tools = buildSubagentToolMap(parentTools);
  return { tools, hooks: toolAliasHooks(tools, signal) };
}

export function buildSubagentToolMap(parentTools: Record<string, ToolDef>): Record<string, ToolDef> {
  const childTools: Record<string, ToolDef> = {};
  for (const [name, tool] of Object.entries(parentTools)) {
    if (CONCURRENCY_SAFE_TOOLS.has(name)) childTools[name] = tool;
  }
  const memory = parentTools['memory'];
  if (memory) {
    childTools['memory'] = {
      ...memory,
      spec: {
        ...memory.spec,
        description: 'Read-only view of persistent memory under /memories. Use command "view" to list a directory or read a file.',
        inputSchema: {
          type: 'object',
          properties: {
            command: { type: 'string', enum: ['view'] },
            path: { type: 'string', description: 'Path under /memories' },
          },
          required: ['command', 'path'],
        },
      },
      // The schema is advisory; enforce view-only at execution too.
      execute: async (input, ctx) => {
        if (input.command !== 'view') throw new ToolCallFailed('Error: sub-agents may only view memory.');
        return memory.execute(input, ctx);
      },
      isConcurrencySafe: true,
    };
  }
  return childTools;
}

export function buildZidaneToolMap(
  anthropicTools: AnthropicToolShape[],
  dispatch: ZidaneToolsDispatchCtx,
): Record<string, ToolDef> {
  const toolMap: Record<string, ToolDef> = {};

  for (const t of anthropicTools) {
    const outputSchema = toolOutputSchema(t.name, Boolean(dispatch.connections?.multi));
    toolMap[t.name] = {
      spec: {
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.input_schema,
        ...(outputSchema && { outputSchema }),
      },
      execute: async (input, toolCtx) => runDispatch(t.name, input, dispatch, toolCtx),
      ...(CONCURRENCY_SAFE_TOOLS.has(t.name) && { isConcurrencySafe: true }),
      // zidane has no per-tool codemode opt-out; this flag is the one it
      // reads to keep a tool on the wire and refuse it from scripts (with a
      // "call it directly" hint). Its only other reader is the Restate
      // adapter, which we don't use.
      ...(DIRECT_CALL_TOOLS.has(t.name) && { callsNestedTools: true }),
    };
  }

  // Not in CONCURRENCY_SAFE_TOOLS, so buildSubagentToolMap never hands it to a child.
  if (dispatch.includeAskUserTool) {
    toolMap[ASK_USER_TOOL_NAME] = buildAskUserTool(dispatch);
  }

  // Writers, so not in CONCURRENCY_SAFE_TOOLS: buildSubagentToolMap never hands them to a child.
  if (dispatch.plan) {
    Object.assign(toolMap, buildPlanTools(dispatch, dispatch.plan));
  }

  // A writer, so not in CONCURRENCY_SAFE_TOOLS: never handed to a sub-agent.
  if (dispatch.includeScheduledQueryTool) {
    toolMap[CREATE_SCHEDULED_QUERY_TOOL_NAME] = buildCreateScheduledQueryTool(dispatch);
  }

  // A writer, so not in CONCURRENCY_SAFE_TOOLS: never handed to a sub-agent.
  if (dispatch.includeConfigProposalTool) {
    toolMap[PROPOSE_CONFIG_EDIT_TOOL_NAME] = buildProposeConfigEditTool(dispatch);
  }

  // Not in CONCURRENCY_SAFE_TOOLS: blocks land in call order, and a child's
  // block would land in the parent's reply.
  if (dispatch.includeRenderBlockTool) {
    toolMap[RENDER_BLOCK_TOOL_NAME] = buildRenderBlockTool(dispatch);
  }

  if (dispatch.includeMemoryTool) {
    toolMap['memory'] = {
      spec: MEMORY_TOOL_SPEC,
      execute: async (input, toolCtx) => runDispatch('memory', input, dispatch, toolCtx),
      isConcurrencySafe: (input) => input.command === 'view',
    };
  }

  return toolMap;
}

async function runDispatch(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ZidaneToolsDispatchCtx,
  toolCtx: Pick<ToolContext, 'callId' | 'reportStructured'> & { signal?: AbortSignal },
): Promise<string> {
  const { callId } = toolCtx;
  let result: DispatchResult;

  if (toolName === 'memory') {
    const memoryOutput = await executeMemoryCommand(ctx.userId, ctx.orgId, input as unknown as MemoryCommand, { readOnly: ctx.memoryReadOnly });
    result = { type: 'data', data: memoryOutput };
  } else {
    result = await executeTool(toolName, input, {
      connectors: ctx.connectors,
      snowflakeConnection: ctx.snowflakeConn ?? undefined,
      connectionId: ctx.connectionId,
      connections: ctx.connections,
      retiredTables: ctx.retiredTables,
      userId: ctx.userId,
      actingUserId: ctx.actingUserId,
      orgId: ctx.orgId,
      dashboardId: ctx.dashboardId,
      paperId: ctx.paperId,
      sessionId: ctx.sessionId,
      appUrl: ctx.appUrl,
      runId: ctx.runId,
      dryRunLinear: ctx.dryRunLinear,
      surface: ctx.surface,
      signal: toolCtx.signal,
      mcpSessions: ctx.mcpSessions,
    });
  }

  if (toolName === RUN_SQL_TOOL && result.type === 'data' && ctx.queryLog) {
    const args = querySnowflakeSchema.parse(input);
    const data = result.data as { columns: string[]; row_count: number; connection?: string };
    // The connection it ran on, so a chart's SQL re-runs there: the one it names with two or more, else the run's.
    ctx.queryLog.record(args.sql, { limit: clampQueryLimit(args.limit) }, data, data.connection ?? ctx.connectionId);
  }
  if (result.type === 'chart') {
    await ctx.onSideEffect({ type: 'chart', chart: result.chart, query: ctx.queryLog?.sourceFor(result.chart) ?? null });
  }
  // A codemode script gets the full rows, not the truncated text the model reads.
  if (result.type === 'data' && TOOL_OUTPUT_SCHEMAS[toolName] && result.data !== null && typeof result.data === 'object') {
    toolCtx.reportStructured?.(result.data);
  }

  await ctx.onSideEffect({
    type: 'tool_result',
    toolName,
    callId,
    toolResult: result.type === 'data' ? result.data : formatToolResult(result),
    isError: result.type === 'error',
  });

  return resultText(result);
}

/** The text the model reads for a result: returned, or thrown as a ToolCallFailed when the call failed. */
function resultText(result: DispatchResult): string {
  const text = formatToolResult(result);
  if (result.type === 'error') throw new ToolCallFailed(text);
  return text;
}
