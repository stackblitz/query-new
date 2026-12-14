import type Anthropic from '@anthropic-ai/sdk';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import type { FetchLike } from '@/lib/net/guarded-fetch';
import { cappedStream } from '@/lib/read-capped';

// What an MCP client does with a server's tools whoever the server is: turn
// its tools/list into the agent's tool definitions under the limits a run can
// carry, page through tools/list, cap the response bodies it reads, and cut a
// tools/call result down to what a run can hold. Used by Bolt's connector
// (tools/bolt.ts) and the generic MCP connector (tools/mcp.ts); `service`
// names the server in logs and in the text the model reads.

export type McpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

export const MAX_TOOLS = 64;
export const MAX_DESCRIPTION = 1024;
/** Serialized input schema size past which a tool is left out: it rides in every request of the run. */
export const MAX_INPUT_SCHEMA_BYTES = 16 * 1024;
/**
 * What one server's tool definitions (descriptions and input schemas) may
 * take together, past which the rest are left out: within MAX_TOOLS and
 * MAX_INPUT_SCHEMA_BYTES alone they could reach a megabyte, more than a run's
 * context, and fail every run of the org.
 */
export const MAX_TOOL_DEFINITIONS_BYTES = 64 * 1024;
/** tools/list pages read at most: a server that keeps answering with a cursor can't keep a run listing forever. */
export const MAX_LIST_PAGES = 10;
/**
 * Longest result text a tool call gives the run. It reaches the model, the
 * run's events and the UI as is (formatToolResult caps only what the model
 * reads of a successful result), and servers return files and transcripts of
 * any size.
 */
export const MAX_RESULT_CHARS = 100_000;
/**
 * Largest response body a server may send. The SDK reads each one whole into
 * memory, and a server can stream for as long as a request's timeout allows;
 * a tool list or result anywhere near this is cut far smaller anyway
 * (MAX_TOOL_DEFINITIONS_BYTES, MAX_RESULT_CHARS). The Front, Mintlify, Linear
 * and GitHub tools and the Slack client read their vendors' answers through
 * cappedFetch at this cap too.
 */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export const byteLength = (value: unknown) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).length;

/** An MCP tool's name as the agent sees it: `prefix` + the name, [A-Za-z0-9_] only, within the 64 characters tool names may have. */
export function agentToolName(prefix: string, name: string): string {
  return `${prefix}${name.replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 64);
}

const JSON_SCHEMA_2020_12 = 'https://json-schema.org/draft/2020-12/schema';
let metaSchema: ValidateFunction | undefined;

/**
 * Whether `schema` is valid JSON Schema 2020-12, the draft the Messages API
 * checks every tool's input_schema against: one invalid deep inside (a
 * `"type": "bogus"`, `"required": true`, draft-04 tuple `items`) fails the
 * whole request, so every run that lists the tool. Checked as data against
 * the meta-schema: a server's schema is never compiled into a validator.
 * One nested a few hundred levels deep overflows the stack: not valid either,
 * rather than costing the server all its tools.
 */
function validJsonSchema(schema: unknown): boolean {
  metaSchema ??= new Ajv2020({ strict: false, validateFormats: false }).getSchema(JSON_SCHEMA_2020_12);
  if (!metaSchema) throw new Error('JSON Schema 2020-12 meta-schema is missing');
  try {
    return metaSchema(schema) === true;
  } catch (err) {
    if (err instanceof RangeError) return false;
    throw err;
  }
}

/** Why the model provider would refuse the tool's input schema, or null. */
export function inputSchemaProblem(schema: McpTool['inputSchema'] | undefined): string | null {
  if (schema?.type !== 'object') return 'its input schema is not an object';
  // The Messages API rejects these at the top level of input_schema, which would fail every run's request.
  const combinator = ['oneOf', 'allOf', 'anyOf'].find((k) => k in schema);
  if (combinator) return `its input schema has a top-level ${combinator}`;
  const bytes = byteLength(schema);
  if (bytes > MAX_INPUT_SCHEMA_BYTES) return `its input schema is ${bytes} bytes`;
  // After the size check, so the walk is bounded.
  if (!validJsonSchema(schema)) return 'its input schema is not valid JSON Schema 2020-12';
  return null;
}

export interface McpToolDefinition {
  tool: Anthropic.Tool;
  mcpName: string;
  readOnly: boolean;
}

export interface McpToolDefinitionOptions {
  /** Prefix of the agent-facing names (agentToolName). */
  prefix: string;
  /** Tag of the warnings, e.g. "bolt" for "[bolt] leaving out tool ...". */
  logTag: string;
  /** The service as the budget warning names it, e.g. "Bolt". */
  service: string;
  /** What the model reads before the tool's own description. */
  descriptionPrefix: string;
  isReadOnly: (tool: McpTool) => boolean;
  /** Include write tools; read-only ones only otherwise. */
  writes?: boolean;
  /** What the definitions may take together; MAX_TOOL_DEFINITIONS_BYTES by default. */
  budgetBytes?: number;
}

/**
 * A server's tools (tools/list) as the agent's tool definitions, with the MCP
 * names they call, sorted by name so the list (the head of the prompt cache)
 * stays the same from run to run. Read-only tools only unless `writes` is
 * set: a run reads text outsiders wrote (Front, Linear, Sentry), and a write
 * tool would let an injected instruction send data out. One the model
 * provider would refuse (a duplicate name, an input schema that isn't an
 * object, has a top-level combinator or is too large) is left out rather than
 * failing the run, and so is any past the byte budget.
 */
export function mcpToolDefinitions(tools: readonly McpTool[], opts: McpToolDefinitionOptions): McpToolDefinition[] {
  const budget = opts.budgetBytes ?? MAX_TOOL_DEFINITIONS_BYTES;
  const seen = new Set<string>();
  const out: McpToolDefinition[] = [];
  let total = 0;
  for (const t of [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const readOnly = opts.isReadOnly(t);
    if (!readOnly && !opts.writes) continue;
    const name = agentToolName(opts.prefix, t.name);
    const problem = seen.has(name) ? 'its name is taken' : out.length >= MAX_TOOLS ? `there are more than ${MAX_TOOLS} tools` : inputSchemaProblem(t.inputSchema);
    if (problem) {
      console.warn(`[${opts.logTag}] leaving out tool ${t.name}: ${problem}`);
      continue;
    }
    const description = `${opts.descriptionPrefix}${t.description ?? t.title ?? t.name}`.slice(0, MAX_DESCRIPTION);
    const size = byteLength(description) + byteLength(t.inputSchema);
    if (total + size > budget) {
      console.warn(`[${opts.logTag}] leaving out tool ${t.name}: the tools before it take up the ${budget} bytes ${opts.service}'s tools may have`);
      continue;
    }
    total += size;
    seen.add(name);
    out.push({
      mcpName: t.name,
      readOnly,
      tool: { name, description, input_schema: t.inputSchema as Anthropic.Tool['input_schema'] },
    });
  }
  return out;
}

/** Told the tool a tools/call is about to call, once the run's rules let it through: how a connector knows a write tool was reached (connectors/write-audit.ts). */
export type OnToolCall = (target: McpToolDefinition) => void;

export interface McpCallOptions {
  signal?: AbortSignal;
  /** Per MCP request; the SDK's default is 60 s. */
  timeoutMs?: number;
}

/** `fetch` whose response bodies error past `limit` bytes. */
export function cappedFetch(fetch: FetchLike, limit = MAX_RESPONSE_BYTES): FetchLike {
  return async (input, init) => {
    const res = await fetch(input, init);
    // A null-body status can't carry a stream into a new Response.
    if (!res.body || NULL_BODY_STATUSES.has(res.status)) return res;
    const { body } = cappedStream(res, limit);
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

/** tools/list, every page up to MAX_LIST_PAGES. */
export async function listAllTools(client: Pick<Client, 'listTools'>, opts: McpCallOptions, logTag: string): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < MAX_LIST_PAGES; pages++) {
    const page = await client.listTools(cursor ? { cursor } : undefined, { signal: opts.signal, timeout: opts.timeoutMs });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (!cursor) return tools;
  }
  console.warn(`[${logTag}] tools/list still had more after ${MAX_LIST_PAGES} pages; using the first ${tools.length} tools`);
  return tools;
}

function capResultText(text: string, service: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n\n[TRUNCATED: ${service}'s result was ${text.length} characters, showing the first ${MAX_RESULT_CHARS}. Ask ${service} for less.]`;
}

/**
 * A tools/call result as the run gets it: the tool's structured content when
 * it has some within MAX_RESULT_CHARS, else its text cut to MAX_RESULT_CHARS
 * (failed calls too); other content (an image) is named, not inlined.
 */
export function mcpToolResult(result: Record<string, unknown>, service: string): { ok: boolean; data: unknown } {
  const ok = result.isError !== true;
  const content: unknown[] = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((c) => {
      const item = (c ?? {}) as { type?: string; text?: unknown; mimeType?: string };
      return item.type === 'text' ? String(item.text ?? '') : `[${item.type ?? 'content'}${item.mimeType ? ` ${item.mimeType}` : ''} omitted]`;
    })
    .join('\n');
  const structured = result.structuredContent;
  if (structured === undefined || structured === null) return { ok, data: capResultText(text, service) };
  const json = JSON.stringify(structured);
  if (json.length <= MAX_RESULT_CHARS) return { ok, data: structured };
  // MCP has a tool send its structured content as text too: that, cut, rather than cut JSON when there is some.
  return { ok, data: capResultText(text || json, service) };
}
