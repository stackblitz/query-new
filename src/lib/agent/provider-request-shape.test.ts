import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { LlmSection } from '@/lib/org-config/schema';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';

/**
 * The HTTP request every model call puts on the wire, per endpoint and model
 * role. Local evals only hit the direct API and production runs Bedrock, whose
 * gateways reject fields the direct API accepts (see CLAUDE.md), so this pins
 * what each endpoint receives: URL, auth header, workspace header, model id
 * (Bedrock prefix, inference profile, substitutions) and output_config.
 *
 * Unlike helper-models.test.ts (which stubs the SDK class), the real
 * @anthropic-ai/sdk and zidane clients build the request here; only `fetch`,
 * the database and the stored config are stubbed. provider-config stays real.
 */

interface WireRequest {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const requests = vi.hoisted(() => [] as WireRequest[]);
// Endpoints (URL prefixes) that answer 529 Overloaded, with no retry wait, so a call fails over.
const overloaded = vi.hoisted(() => new Set<string>());
const dbRows = vi.hoisted(() => [] as unknown[][]);
const stored = vi.hoisted(() => ({ llm: undefined as unknown }));
// The org whose llm section and secrets the call under test may read.
const tested = vi.hoisted(() => ({ org: '' }));

// Requests go to the global fetch stubbed below, after the guard's lookup.
vi.mock('@/lib/net/pinned-fetch', () => import('@/lib/net/__fixtures__/pinned-fetch'));
vi.mock('@/lib/org-config/current', () => ({
  getOrgLlmSection: async (orgId: string) => {
    if (orgId !== tested.org) throw new Error(`read from ${orgId}, not the tested org`);
    return stored.llm;
  },
}));
// env: refs read the env as the real resolver does; secret: refs get a value naming the secret.
vi.mock('@/lib/org-config/secrets', () => ({
  resolveSecretRef: async (ref: string, orgId: string) => {
    if (orgId !== tested.org) throw new Error(`read from ${orgId}, not the tested org`);
    return ref.startsWith('env:') ? process.env[ref.slice(4)] : `value-of-${ref.slice('secret:'.length)}`;
  },
  OrgSecretError: class extends Error {},
}));
// Every query chain resolves to the next queued rows (or none), with a rowCount for db.execute claims.
vi.mock('@/lib/db', () => {
  const chain: object = new Proxy(() => chain, {
    get: (_t, prop) =>
      prop === 'then' ? (resolve: (v: unknown) => void) => resolve(Object.assign(dbRows.shift() ?? [], { rowCount: 1 })) : chain,
  });
  return { db: chain };
});
vi.mock('@/lib/db/usage-recorder', () => ({ recordClaudeCall: vi.fn() }));
vi.mock('@/lib/slack/client', () => ({ buildRunMessage: () => ({ text: '', blocks: [] }) }));
vi.mock('@/lib/slack/credentials', () => ({
  getSlackClient: async () => ({
    postMessage: vi.fn(async () => ({ ts: '1' })),
    getSlackUserIdByEmail: async () => 'U1',
    // The schedule's owner, in its channel C1.
    findSlackUserIdByEmail: async () => 'U1',
    listSlackUserChannels: async () => [{ id: 'C1', name: 'c1' }],
    uploadFile: vi.fn(),
  }),
  hasSlack: async () => true,
}));
vi.mock('@/lib/scheduler/report-mode', () => ({ wouldPost: () => true }));
vi.mock('@/lib/orgs/status', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/status')>()), isOrgActive: async () => true }));
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding: async () => ({ productName: 'Acme' }) }));
vi.mock('@/lib/app-url', () => ({ getAppUrl: () => 'https://insights.acme.com' }));

const { agentRunModel, buildAgentProviders, buildAnthropicProvider, getLlmProviderConfig, resolveModelId } = await import('./provider-config');
const { classifyPrompt } = await import('./route-classifier');
const { extractSessionMemory } = await import('./memory-extractor');
const { retrieveSessionMemory } = await import('./memory-retriever');
const { executeReviewAnalysis } = await import('./tools/research');
const { judgeSession } = await import('./time-saved-judge');
const { notifyRunComplete } = await import('@/lib/slack/notify-run');
const { sendRunToSlack } = await import('@/lib/slack/send-run-result');

const MESSAGE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: 'served-model',
  content: [{ type: 'text', text: '{}' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

// The agent streams; the helper calls don't.
function sse(): string {
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { ...MESSAGE, content: [], stop_reason: null } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

// The openai provider's endpoint: Chat Completions, streamed for the agent.
const COMPLETION = {
  id: 'chatcmpl-test',
  model: 'served-model',
  choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};

function chatSse(): string {
  const chunks = [
    { id: 'chatcmpl-test', model: 'served-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
    { id: 'chatcmpl-test', model: 'served-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
  requests.push({ url, headers: new Headers(init?.headers), body });
  if ([...overloaded].some((prefix) => url.startsWith(prefix))) {
    return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, { status: 529, headers: { 'retry-after-ms': '0' } });
  }
  if (url.endsWith('/chat/completions')) {
    return body.stream ? new Response(chatSse(), { headers: { 'content-type': 'text/event-stream' } }) : Response.json(COMPLETION);
  }
  return body.stream
    ? new Response(sse(), { headers: { 'content-type': 'text/event-stream' } })
    : Response.json(MESSAGE);
}

// Not the deployment's org: SINGLE_ORG_ID is also the default of the callers'
// org params, so a dropped org id would pass with it. The env endpoints run in
// the deployment's org, the only one that may use the env
// (src/lib/orgs/platform.ts), and the run-complete DM is always the
// deployment's (Slack is its alone).
const ORG = '00000000-0000-0000-0000-0000000000a1';

const SCHEDULED_QUERY = {
  id: 'sq-1',
  orgId: ORG,
  userId: 'u-1',
  name: 'Weekly revenue',
  sqlQuery: 'select 1',
  reportSqlQuery: null,
  slackChannels: ['C1'],
  slackMentionUserIds: [],
  slackNotifyAlways: true,
  slackNotifyOnThreshold: false,
  slackIncludeData: false,
  slackAttachCsv: false,
  slackThreadingEnabled: false,
  timezone: 'UTC',
  analysisInstructions: null as string | null,
  thresholdMetric: '',
  thresholdColumn: null,
  thresholdOperator: '',
  thresholdValue: '',
};
const SCHEDULED_RUN = {
  id: 'sqr-1',
  resultSnapshot: [{ n: 1 }],
  resultColumns: ['n'],
  resultRowCount: 1,
  reportSql: null,
  checkResultSnapshot: null,
  checkResultColumns: null,
  checkResultRowCount: null,
  checkSql: null,
  thresholdMetric: null,
  thresholdColumn: null,
  thresholdOperator: null,
  thresholdValue: null,
};
const COMPLETED_RUN = {
  id: 'run-1',
  orgId: SINGLE_ORG_ID,
  sessionId: 'sess-1',
  userId: 'u-1',
  status: 'completed',
  error: null,
  startedAt: new Date('2026-10-30T10:00:00Z'),
  completedAt: new Date('2026-10-30T10:01:00Z'),
  dashboardId: null,
  workflowId: null,
};

/**
 * One agent turn, built the way zidane/run.ts builds it: the run's model
 * (agentRunModel → resolveModelId) through buildAnthropicProvider, with the catalog
 * id it resolved from (the workspace header is looked up by that id), and
 * zidane's anthropic() provider.
 */
async function agentTurn(orgId: string, requested?: string) {
  const llm = await getLlmProviderConfig(orgId);
  const requestedModel = agentRunModel(requested, llm);
  const model = resolveModelId(requestedModel, llm);
  const provider = await buildAnthropicProvider(llm, model, requestedModel);
  await provider.stream(
    {
      model,
      system: 'You are a test.',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'What is ARR?' }] }],
      maxTokens: 1024,
      cache: true,
    },
    { onText: () => {} },
  );
}

type Role = 'default' | 'fast' | 'judge';

const CALLERS: { name: string; role: Role; structured: boolean; org?: string; call: (orgId: string) => Promise<unknown> }[] = [
  { name: 'agent run', role: 'default', structured: false, call: (orgId) => agentTurn(orgId) },
  { name: 'route classifier', role: 'fast', structured: true, call: (orgId) => classifyPrompt('how many users signed up last week', { orgId }) },
  { name: 'memory extractor', role: 'fast', structured: true, call: (orgId) => extractSessionMemory('sess-1', orgId, null, 'q', 'a') },
  {
    name: 'memory retriever',
    role: 'fast',
    structured: false,
    call: (orgId) => {
      dbRows.push([{ category: 'insight', content: 'ARR grew' }]);
      return retrieveSessionMemory('sess-1', orgId, 'q');
    },
  },
  {
    name: 'research review',
    role: 'fast',
    structured: false,
    call: (orgId) => executeReviewAnalysis({ original_question: 'q', key_findings: ['f'], queries_executed: 1 }, orgId),
  },
  {
    name: 'run-complete Slack DM',
    role: 'fast',
    structured: false,
    org: SINGLE_ORG_ID,
    call: () => {
      dbRows.push([COMPLETED_RUN], [{ email: 'a@acme.com' }], [{ title: 'Revenue' }], [{ content: 'ARR is $1M.' }]);
      return notifyRunComplete('run-1');
    },
  },
  {
    name: 'scheduled report summary',
    role: 'fast',
    structured: false,
    call: (orgId) => {
      // The claim, then the owner's email.
      dbRows.push([], [{ email: 'a@acme.com' }]);
      return sendRunToSlack({ ...SCHEDULED_QUERY, orgId }, SCHEDULED_RUN, { thresholdTriggered: false, thresholdActualValue: null });
    },
  },
  {
    name: 'scheduled report summary with instructions',
    role: 'judge',
    structured: false,
    call: (orgId) => {
      dbRows.push([], [{ email: 'a@acme.com' }]);
      return sendRunToSlack({ ...SCHEDULED_QUERY, orgId, analysisInstructions: 'Compare to last week' }, SCHEDULED_RUN, {
        thresholdTriggered: false,
        thresholdActualValue: null,
      });
    },
  },
  {
    name: 'time-saved judge',
    role: 'judge',
    structured: false,
    call: (orgId) => {
      dbRows.push([{ role: 'user', content: 'What is ARR?', metadata: null }]);
      return judgeSession('sess-1', { orgId });
    },
  },
];

function llmSection(yaml: string): LlmSection {
  return parseOrgConfigFiles({ orgYaml: `llm:\n${yaml}` }).org.llm!;
}

const packLlm = parseOrgConfigFiles({
  orgYaml: readFileSync(fileURLToPath(new URL('../org-config/__fixtures__/packs/example/org.yaml', import.meta.url)), 'utf8'),
}).org.llm!;

const DIRECT = { ANTHROPIC_API_KEY: 'sk-ant-test' };
const BEDROCK = { LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test' };
// A dated fast model: the direct API takes it as-is, Mantle the bare id, bedrock-runtime haiku 4.5's versioned id.
const CONFIGURED_MODELS = '  defaultModel: claude-opus-5-5\n  fastModel: claude-haiku-4-5-20251001\n  judgeModel: claude-sonnet-4-6\n';

interface Endpoint {
  name: string;
  /** The org it runs in: the env is the deployment org's alone. */
  org: string;
  env?: Record<string, string>;
  llm?: LlmSection;
  url: string;
  /** The x-api-key value (the Bearer token with `bearer`): the resolved key for the endpoint. */
  apiKey: string;
  /** Takes the key as `Authorization: Bearer`, as Bolt does, rather than x-api-key. */
  bearer?: boolean;
  /** Accepts output_config.format; only the direct API does. */
  structuredOutputs: boolean;
  models: Record<Role, string>;
}

const ENDPOINTS: Endpoint[] = [
  {
    name: 'direct API, nothing stored',
    org: SINGLE_ORG_ID,
    env: DIRECT,
    url: 'https://api.anthropic.com/v1/messages',
    apiKey: 'sk-ant-test',
    structuredOutputs: true,
    models: { default: 'claude-opus-5-5', fast: 'claude-haiku-4-5', judge: 'claude-sonnet-4-6' },
  },
  {
    name: 'Bedrock Mantle, nothing stored',
    org: SINGLE_ORG_ID,
    env: BEDROCK,
    url: 'https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages',
    apiKey: 'bedrock-test',
    structuredOutputs: false,
    // Bedrock has no Sonnet: the judge runs on Opus 4.8.
    models: { default: 'anthropic.claude-opus-5-5', fast: 'anthropic.claude-haiku-4-5', judge: 'anthropic.claude-opus-4-8' },
  },
  {
    name: 'bedrock-runtime, nothing stored',
    org: SINGLE_ORG_ID,
    env: { ...BEDROCK, BEDROCK_INFERENCE_PROFILE: 'global' },
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages',
    apiKey: 'bedrock-test',
    structuredOutputs: false,
    models: {
      default: 'global.anthropic.claude-opus-5-5',
      fast: 'global.anthropic.claude-haiku-4-5-20251001-v1:0',
      judge: 'global.anthropic.claude-opus-4-8',
    },
  },
  {
    name: 'a full pack',
    org: SINGLE_ORG_ID,
    env: { AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test' },
    llm: packLlm,
    url: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages',
    apiKey: 'bedrock-test',
    structuredOutputs: false,
    models: { default: 'us.anthropic.claude-opus-5-5', fast: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', judge: 'us.anthropic.claude-opus-4-8' },
  },
  {
    name: 'direct API, configured',
    org: ORG,
    llm: llmSection(`  provider: anthropic\n  apiKeyRef: secret:ANTHROPIC_KEY\n${CONFIGURED_MODELS}`),
    url: 'https://api.anthropic.com/v1/messages',
    apiKey: 'value-of-ANTHROPIC_KEY',
    structuredOutputs: true,
    models: { default: 'claude-opus-5-5', fast: 'claude-haiku-4-5-20251001', judge: 'claude-sonnet-4-6' },
  },
  {
    name: 'Bedrock Mantle, configured',
    org: ORG,
    llm: llmSection(`  provider: bedrock\n  region: eu-west-1\n  apiKeyRef: secret:BEDROCK_KEY\n${CONFIGURED_MODELS}`),
    url: 'https://bedrock-mantle.eu-west-1.api.aws/anthropic/v1/messages',
    apiKey: 'value-of-BEDROCK_KEY',
    structuredOutputs: false,
    models: { default: 'anthropic.claude-opus-5-5', fast: 'anthropic.claude-haiku-4-5', judge: 'anthropic.claude-opus-4-8' },
  },
  {
    name: 'bedrock-runtime, configured',
    org: ORG,
    llm: llmSection(`  provider: bedrock\n  region: eu-west-1\n  inferenceProfile: eu\n  apiKeyRef: secret:BEDROCK_KEY\n${CONFIGURED_MODELS}`),
    url: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1/messages',
    apiKey: 'value-of-BEDROCK_KEY',
    structuredOutputs: false,
    models: {
      default: 'eu.anthropic.claude-opus-5-5',
      fast: 'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
      judge: 'eu.anthropic.claude-opus-4-8',
    },
  },
  {
    name: 'Bolt, configured',
    // The deployment's org, with every env key a client could pick up set: none may reach Bolt.
    org: SINGLE_ORG_ID,
    env: { ...DIRECT, ...BEDROCK, ANTHROPIC_AUTH_TOKEN: 'oauth-token' },
    llm: llmSection('  provider: bolt\n  apiKeyRef: secret:BOLT_TOKEN\n  defaultModel: max\n'),
    url: 'https://bolt.new/api/inference/v1/messages',
    apiKey: 'value-of-BOLT_TOKEN',
    bearer: true,
    structuredOutputs: false,
    // Tier aliases as they are; the helpers default to standard.
    models: { default: 'max', fast: 'standard', judge: 'standard' },
  },
];

const ENV_VARS = [
  'LLM_PROVIDER',
  'BEDROCK_BASE_URL',
  'BEDROCK_INFERENCE_PROFILE',
  'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_WORKSPACE_ID',
  'FABLE_ENABLED',
  'CLASSIFIER_MODEL',
  'AGENT_MODEL',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OPENROUTER_BASE_URL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
];

function setUp(scenario: { env?: Record<string, string>; llm?: LlmSection }) {
  for (const k of ENV_VARS) vi.stubEnv(k, undefined);
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
  for (const [k, v] of Object.entries(scenario.env ?? {})) vi.stubEnv(k, v);
  stored.llm = scenario.llm;
}

// The helpers are best-effort and swallow failures; the judge and a client
// build that refuses (a model without its project) throw. Either way the
// assertions are on what reached fetch.
async function run(call: () => Promise<unknown>) {
  try {
    await call();
  } catch {
    /* asserted through `requests` */
  }
}

// `caller` as `orgId`, or as its own org (the DM's).
async function runAs(caller: (typeof CALLERS)[number], orgId: string) {
  tested.org = caller.org ?? orgId;
  await run(() => caller.call(tested.org));
}

function onlyRequest(): WireRequest {
  expect(requests).toHaveLength(1);
  return requests[0];
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  requests.length = 0;
  dbRows.length = 0;
  overloaded.clear();
  tested.org = ORG;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  stored.llm = undefined;
});

describe.each(ENDPOINTS)('request shape, $name', (endpoint) => {
  it.each(CALLERS)('$name ($role model)', async (caller) => {
    setUp(endpoint);
    await runAs(caller, endpoint.org);
    const { url, headers, body } = onlyRequest();

    expect(url).toBe(endpoint.url);
    expect(body.model).toBe(endpoint.models[caller.role]);
    if (endpoint.bearer) {
      // One credential, as the Bearer token, and none of zidane's Claude Code persona.
      expect(headers.get('authorization')).toBe(`Bearer ${endpoint.apiKey}`);
      expect(headers.has('x-api-key')).toBe(false);
      expect(headers.has('x-app')).toBe(false);
      expect(headers.get('anthropic-beta') ?? '').not.toContain('claude-code');
    } else {
      // One credential, as x-api-key: Mantle and bedrock-runtime take the Bedrock key there too.
      expect(headers.get('x-api-key')).toBe(endpoint.apiKey);
      expect(headers.has('authorization')).toBe(false);
    }
    // No model here needs a project.
    expect(headers.has('anthropic-workspace-id')).toBe(false);

    if (caller.structured && endpoint.structuredOutputs) {
      expect(body.output_config).toEqual({ format: { type: 'json_schema', schema: expect.objectContaining({ type: 'object' }) } });
    } else if (endpoint.structuredOutputs) {
      expect((body.output_config as { format?: unknown } | undefined)?.format).toBeUndefined();
    } else {
      // The Bedrock gateways reject output_config.format (Bolt may route to one), and no caller needs the rest of it there.
      expect('output_config' in body).toBe(false);
    }
  });
});

// Every call, agent and helpers, goes to <baseUrl>/chat/completions with the key as a Bearer token.
describe.each<Omit<Endpoint, 'structuredOutputs'>>([
  {
    name: 'api.openai.com, nothing stored',
    org: SINGLE_ORG_ID,
    env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-openai-test', OPENAI_MODEL: 'gpt-test' },
    llm: undefined,
    url: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'sk-openai-test',
    models: { default: 'gpt-test', fast: 'gpt-test', judge: 'gpt-test' },
  },
  {
    name: 'OPENAI_BASE_URL, nothing stored',
    org: SINGLE_ORG_ID,
    env: { LLM_PROVIDER: 'openai', OPENAI_BASE_URL: 'https://llm.acme.internal/v1/', OPENAI_API_KEY: 'sk-openai-test', OPENAI_MODEL: 'gpt-test' },
    llm: undefined,
    url: 'https://llm.acme.internal/v1/chat/completions',
    apiKey: 'sk-openai-test',
    models: { default: 'gpt-test', fast: 'gpt-test', judge: 'gpt-test' },
  },
  {
    name: 'a compatible gateway, configured',
    org: ORG,
    env: { OPENAI_API_KEY: 'sk-openai-env' },
    // No judgeModel: on openai it defaults to defaultModel, not a Claude id.
    llm: llmSection('  provider: openai\n  baseUrl: https://llm.acme.com/v1\n  apiKeyRef: secret:OPENAI_KEY\n  defaultModel: big-model\n  fastModel: small-model\n'),
    url: 'https://llm.acme.com/v1/chat/completions',
    apiKey: 'value-of-OPENAI_KEY',
    models: { default: 'big-model', fast: 'small-model', judge: 'big-model' },
  },
  {
    name: 'OpenRouter, nothing stored',
    org: SINGLE_ORG_ID,
    env: { LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or-test', OPENROUTER_MODEL: 'anthropic/claude-opus-5.5' },
    llm: undefined,
    url: 'https://openrouter.ai/api/v1/chat/completions',
    apiKey: 'sk-or-test',
    models: { default: 'anthropic/claude-opus-5.5', fast: 'anthropic/claude-opus-5.5', judge: 'anthropic/claude-opus-5.5' },
  },
  {
    name: 'OpenRouter, configured',
    org: ORG,
    // No judgeModel: on openrouter it defaults to defaultModel.
    llm: llmSection('  provider: openrouter\n  apiKeyRef: secret:OPENROUTER_KEY\n  defaultModel: anthropic/claude-opus-5.5\n  fastModel: google/gemini-3-flash\n'),
    url: 'https://openrouter.ai/api/v1/chat/completions',
    apiKey: 'value-of-OPENROUTER_KEY',
    models: { default: 'anthropic/claude-opus-5.5', fast: 'google/gemini-3-flash', judge: 'anthropic/claude-opus-5.5' },
  },
])('request shape, OpenAI-compatible $name', (endpoint) => {
  it.each(CALLERS)('$name ($role model)', async (caller) => {
    setUp(endpoint);
    // A configured gateway passes the host policy before every request.
    answerDns({ 'llm.acme.com': '203.0.113.10' });
    await runAs(caller, endpoint.org);
    const { url, headers, body } = onlyRequest();

    // An agent turn on OpenAI's own API goes to the Responses API (see the OpenAI agent run tests).
    if (caller.name === 'agent run' && endpoint.url.startsWith('https://api.openai.com/')) {
      expect(url).toBe('https://api.openai.com/v1/responses');
      expect(body.model).toBe(endpoint.models.default);
      expect(headers.get('authorization')).toBe(`Bearer ${endpoint.apiKey}`);
      return;
    }
    expect(url).toBe(endpoint.url);
    expect(body.model).toBe(endpoint.models[caller.role]);
    expect(headers.get('authorization')).toBe(`Bearer ${endpoint.apiKey}`);
    expect(headers.has('x-api-key')).toBe(false);
    expect(headers.has('anthropic-version')).toBe(false);
    // OpenAI's own API rejects max_tokens on its reasoning models; other compatible servers keep it.
    const capField = url.startsWith('https://api.openai.com/') ? 'max_completion_tokens' : 'max_tokens';
    expect(typeof body[capField], capField).toBe('number');
    expect(capField === 'max_tokens' ? 'max_completion_tokens' in body : 'max_tokens' in body).toBe(false);
    // Messages-only fields have no Chat Completions counterpart.
    for (const field of ['output_config', 'thinking', 'system']) expect(field in body, field).toBe(false);
    const messages = body.messages as { role: string; content: unknown }[];
    expect(messages.at(-1)?.role).toBe('user');
    for (const m of messages) expect(['system', 'user', 'assistant']).toContain(m.role);
  });
});

describe('OpenRouter agent run', () => {
  it('marks the prompt for caching, which OpenRouter forwards to Anthropic routes', async () => {
    tested.org = ORG;
    setUp({ llm: llmSection('  provider: openrouter\n  apiKeyRef: secret:OPENROUTER_KEY\n  defaultModel: anthropic/claude-opus-5.5\n') });
    await run(() => agentTurn(ORG));
    const { url, body } = onlyRequest();
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(JSON.stringify(body.messages)).toContain('"cache_control":{"type":"ephemeral"');
  });
});

describe('OpenAI-compatible agent run', () => {
  // Chat Completions refuses function tools on OpenAI's reasoning models
  // (gpt-6-luna: "use /v1/responses"), and every agent turn carries tools.
  it("sends an agent turn on OpenAI's own API to the Responses API, tools included", async () => {
    tested.org = SINGLE_ORG_ID;
    setUp({ env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-openai-test', OPENAI_MODEL: 'gpt-6-luna' } });
    const llm = await getLlmProviderConfig(SINGLE_ORG_ID);
    const provider = await buildAnthropicProvider(llm, 'gpt-6-luna');
    await run(() =>
      provider.stream(
        {
          model: 'gpt-6-luna',
          system: 'You are a test.',
          tools: [{ name: 'run_query', description: 'Run SQL', inputSchema: { type: 'object', properties: { sql: { type: 'string' } } } }],
          messages: [{ role: 'user', content: [{ type: 'text', text: 'What is ARR?' }] }],
          maxTokens: 1024,
        } as never,
        { onText: () => {} },
      ),
    );
    const { url, headers, body } = requests[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(headers.get('authorization')).toBe('Bearer sk-openai-test');
    expect(body).toMatchObject({ model: 'gpt-6-luna', stream: true, max_output_tokens: 1024 });
    expect((body.tools as { name: string }[]).map((t) => t.name)).toEqual(['run_query']);
    for (const field of ['max_tokens', 'max_completion_tokens', 'messages']) expect(field in body, field).toBe(false);
  });

  // End to end on a Responses-API event stream: the model calls a tool, gets its
  // result back as function_call_output, and answers.
  it('runs a full agent turn with a tool call on gpt-6-luna through the Responses API', async () => {
    tested.org = SINGLE_ORG_ID;
    setUp({ env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-openai-test', OPENAI_MODEL: 'gpt-6-luna' } });
    const sse = (events: Record<string, unknown>[]) =>
      new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    const toolCall = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup_metric', arguments: '{"metric":"ARR"}', status: 'completed' };
    const answer = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ARR is $1M.', annotations: [] }] };
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(url).toBe('https://api.openai.com/v1/responses');
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return sse([
          { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
          { type: 'response.output_item.added', output_index: 0, item: { ...toolCall, arguments: '', status: 'in_progress' } },
          { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"metric":"ARR"}' },
          { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"metric":"ARR"}' },
          { type: 'response.output_item.done', output_index: 0, item: toolCall },
          { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [toolCall], usage } },
        ]);
      }
      return sse([
        { type: 'response.created', response: { id: 'resp_2', status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...answer, content: [], status: 'in_progress' } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'ARR is $1M.' },
        { type: 'response.output_item.done', output_index: 0, item: answer },
        { type: 'response.completed', response: { id: 'resp_2', status: 'completed', output: [answer], usage } },
      ]);
    }));

    const llm = await getLlmProviderConfig(SINGLE_ORG_ID);
    const { createAgent } = await import('zidane');
    const calls: unknown[] = [];
    const agent = createAgent({
      provider: await buildAnthropicProvider(llm, 'gpt-6-luna'),
      system: 'You are a test.',
      tools: {
        lookup_metric: {
          spec: { name: 'lookup_metric', description: 'Look up a metric', inputSchema: { type: 'object', properties: { metric: { type: 'string' } }, required: ['metric'] } },
          execute: async (input) => {
            calls.push(input);
            return '$1M';
          },
        },
      },
      behavior: { retry: { maxAttempts: 1 }, maxTurns: 3 },
    });
    let text = '';
    await agent.run({ prompt: 'What is ARR?', model: 'gpt-6-luna', hooks: { 'stream:text': (h) => void (text += h.delta) } });

    expect(calls).toEqual([{ metric: 'ARR' }]);
    expect(text).toBe('ARR is $1M.');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ model: 'gpt-6-luna', stream: true, tools: [expect.objectContaining({ type: 'function', name: 'lookup_metric' })] });
    expect(bodies[1].input).toContainEqual({ type: 'function_call_output', call_id: 'call_1', output: '$1M' });
  });

  it('keeps a gateway, and a key that is not a platform key, on Chat Completions', async () => {
    tested.org = SINGLE_ORG_ID;
    setUp({ env: { LLM_PROVIDER: 'openai', OPENAI_BASE_URL: 'https://llm.acme.internal/v1', OPENAI_API_KEY: 'sk-openai-test', OPENAI_MODEL: 'gpt-test' } });
    await run(() => agentTurn(SINGLE_ORG_ID));
    expect(onlyRequest()).toMatchObject({ url: 'https://llm.acme.internal/v1/chat/completions', body: { model: 'gpt-test', stream: true, max_tokens: 1024 } });

    requests.length = 0;
    setUp({ env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'not-a-platform-key', OPENAI_MODEL: 'gpt-test' } });
    await run(() => agentTurn(SINGLE_ORG_ID));
    const { url, body } = onlyRequest();
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    // Chat Completions on OpenAI's own API takes max_completion_tokens.
    expect(body).toMatchObject({ model: 'gpt-test', max_completion_tokens: 1024 });
    expect('max_tokens' in body).toBe(false);
  });

  it('refuses LLM_PROVIDER=openai without OPENAI_MODEL before any request', async () => {
    tested.org = SINGLE_ORG_ID;
    setUp({ env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-openai-test' } });
    const config = await getLlmProviderConfig(SINGLE_ORG_ID);
    await expect(buildAnthropicProvider(config, config.defaultModel)).rejects.toThrow(/LLM_PROVIDER=openai needs OPENAI_MODEL/);
    expect(requests).toHaveLength(0);
  });
});

// Several providers in one org: each model runs on the provider it names, with that provider's key.
describe('several providers', () => {
  const MIXED = llmSection(
    [
      '  provider: anthropic',
      '  apiKeyRef: secret:ANTHROPIC_KEY',
      '  providers:',
      '    - id: bedrock-us',
      '      provider: bedrock',
      '      inferenceProfile: us',
      '      apiKeyRef: secret:BEDROCK_KEY',
      '    - id: oai',
      '      provider: openai',
      '      apiKeyRef: secret:OPENAI_KEY',
      '  models:',
      '    - id: claude-opus-5-5',
      '      fallbacks: [opus-bedrock, gpt]',
      '    - id: opus-bedrock',
      '      model: claude-opus-5-5',
      '      provider: bedrock-us',
      '    - id: gpt',
      '      model: gpt-6.2-sol',
      '      provider: oai',
      '  defaultModel: claude-opus-5-5',
      '  fastModel: gpt',
      '  judgeModel: opus-bedrock',
      '',
    ].join('\n'),
  );
  const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
  const BEDROCK = 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages';
  const OPENAI = 'https://api.openai.com/v1/chat/completions';
  const EXPECTED: Record<Role, { url: string; model: string; auth: [string, string] }> = {
    default: { url: ANTHROPIC, model: 'claude-opus-5-5', auth: ['x-api-key', 'value-of-ANTHROPIC_KEY'] },
    fast: { url: OPENAI, model: 'gpt-6.2-sol', auth: ['authorization', 'Bearer value-of-OPENAI_KEY'] },
    judge: { url: BEDROCK, model: 'us.anthropic.claude-opus-5-5', auth: ['x-api-key', 'value-of-BEDROCK_KEY'] },
  };

  it.each(CALLERS)('$name goes to its $role model\'s provider', async (caller) => {
    setUp({ llm: MIXED });
    await runAs(caller, ORG);
    const { url, headers, body } = onlyRequest();
    const want = EXPECTED[caller.role];
    expect(url).toBe(want.url);
    expect(body.model).toBe(want.model);
    expect(headers.get(want.auth[0])).toBe(want.auth[1]);
    // No structured outputs: OpenAI-compatible and Bedrock serve these chains.
    expect('output_config' in body).toBe(false);
  });

  it('fails a helper call over down its model\'s fallbacks, each on its own provider and key', async () => {
    tested.org = ORG;
    setUp({ llm: MIXED });
    overloaded.add('https://api.anthropic.com').add('https://bedrock-runtime.');
    const llm = await getLlmProviderConfig(ORG);
    const { buildAnthropicClient } = await import('./provider-config');
    const client = await buildAnthropicClient(llm, {}, 'claude-opus-5-5');
    const message = await client.messages.create({ model: resolveModelId('claude-opus-5-5', llm), max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
    expect(message.content).toEqual([{ type: 'text', text: '{}', citations: null }]);
    // Each provider got its own SDK retries before the next took over.
    const tried = [...new Set(requests.map((r) => `${r.url} ${String(r.body.model)}`))];
    expect(tried).toEqual([`${ANTHROPIC} claude-opus-5-5`, `${BEDROCK} us.anthropic.claude-opus-5-5`, `${OPENAI} gpt-6.2-sol`]);
    expect(requests.at(-1)!.headers.get('authorization')).toBe('Bearer value-of-OPENAI_KEY');
  });

  it('does not fail over on a bad request', async () => {
    tested.org = ORG;
    setUp({ llm: MIXED });
    const llm = await getLlmProviderConfig(ORG);
    const { buildAnthropicClient } = await import('./provider-config');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      await fakeFetch(input, init);
      return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }, { status: 400 });
    }));
    const client = await buildAnthropicClient(llm, {}, 'claude-opus-5-5');
    await expect(client.messages.create({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(Error);
    expect(onlyRequest().url).toBe(ANTHROPIC);
  });

  it('hands an agent run every target of its chain, and zidane falls back down it', async () => {
    tested.org = ORG;
    setUp({ llm: MIXED });
    overloaded.add('https://api.anthropic.com');
    const llm = await getLlmProviderConfig(ORG);
    const { provider, model, targets } = await buildAgentProviders(llm, 'claude-opus-5-5');
    expect(targets.map((t) => [t.catalogId, t.provider, t.model])).toEqual([
      ['claude-opus-5-5', 'anthropic', 'claude-opus-5-5'],
      ['opus-bedrock', 'bedrock', 'us.anthropic.claude-opus-5-5'],
      ['gpt', 'openai', 'gpt-6.2-sol'],
    ]);
    expect(model).toEqual(targets.map((t) => ({ provider: t.name, model: t.model })));
    expect(new Set(targets.map((t) => t.name)).size).toBe(3);

    const { createAgent } = await import('zidane');
    const fellBack: string[] = [];
    const agent = createAgent({ provider, system: 'You are a test.', behavior: { retry: { maxAttempts: 1 }, maxTurns: 1 } });
    await agent.run({ prompt: 'What is ARR?', model, hooks: { 'model:fallback': (h) => void fellBack.push(`${h.from.model} -> ${h.to.model}`) } });
    expect(fellBack).toEqual(['claude-opus-5-5 -> us.anthropic.claude-opus-5-5']);
    const last = requests.at(-1)!;
    expect(last.url).toBe(BEDROCK);
    expect(last.headers.get('x-api-key')).toBe('value-of-BEDROCK_KEY');
  });

  // Review of #646: llm.models[].fallbacks says agent runs fail over on any provider error,
  // a 401 included, unlike helper calls (isFailoverError). This pins zidane to that.
  it('fails an agent run over on a 401, as the fallbacks description says', async () => {
    tested.org = ORG;
    setUp({ llm: MIXED });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fakeFetch(input, init);
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith('https://api.anthropic.com') ? Response.json({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }, { status: 401 }) : res;
    }));
    const llm = await getLlmProviderConfig(ORG);
    const { provider, model } = await buildAgentProviders(llm, 'claude-opus-5-5');
    const { createAgent } = await import('zidane');
    const fellBack: string[] = [];
    await createAgent({ provider, system: 'You are a test.', behavior: { retry: { maxAttempts: 1 }, maxTurns: 1 } })
      .run({ prompt: 'What is ARR?', model, hooks: { 'model:fallback': (h) => void fellBack.push(h.to.model) } });
    expect(fellBack).toEqual(['us.anthropic.claude-opus-5-5']);
  });

  // An OpenAI-compatible target whose stream reports an error under the 200
  // (OpenRouter's mid-stream error) ended the run on it instead of failing over.
  it('fails an agent run over when an OpenAI-compatible stream reports an error mid-stream', async () => {
    tested.org = ORG;
    const models = MIXED.models.map((m) => ({ ...m, fallbacks: m.id === 'gpt' ? ['opus-bedrock'] : undefined }));
    setUp({ llm: { ...MIXED, models, defaultModel: 'gpt' } });
    const failed = `data: ${JSON.stringify({ error: { code: 'server_error', message: 'Provider disconnected' }, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] })}\n\n`;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fakeFetch(input, init);
      const url = input instanceof Request ? input.url : String(input);
      return url === OPENAI ? new Response(failed, { headers: { 'content-type': 'text/event-stream' } }) : res;
    }));
    const llm = await getLlmProviderConfig(ORG);
    const { provider, model } = await buildAgentProviders(llm, 'gpt');
    const { createAgent } = await import('zidane');
    const fellBack: string[] = [];
    await createAgent({ provider, system: 'You are a test.', behavior: { retry: { maxAttempts: 1 }, maxTurns: 1 } })
      .run({ prompt: 'What is ARR?', model, hooks: { 'model:fallback': (h) => void fellBack.push(`${h.from.model} -> ${h.to.model}`) } });
    expect(fellBack).toEqual(['gpt-6.2-sol -> us.anthropic.claude-opus-5-5']);
    expect(requests.map((r) => r.url)).toEqual([OPENAI, BEDROCK]);
  });

  // Review of #646: an openai target in the chain used to leave the whole run uncapped,
  // and zidane then sent a Bedrock id it doesn't know 32000 instead of the run's cap.
  it("sends the run's output cap to every target but an OpenAI-compatible one", async () => {
    tested.org = ORG;
    // Bedrock first, falling back to OpenAI-compatible.
    const models = MIXED.models.map((m) => ({ ...m, fallbacks: m.id === 'opus-bedrock' ? ['gpt'] : undefined }));
    setUp({ llm: { ...MIXED, models, defaultModel: 'opus-bedrock' } });
    overloaded.add('https://bedrock-runtime.');
    const llm = await getLlmProviderConfig(ORG);
    const { provider, model, targets } = await buildAgentProviders(llm, 'opus-bedrock');
    expect(targets.map((t) => t.provider)).toEqual(['bedrock', 'openai']);
    const { createAgent } = await import('zidane');
    // As zidane/run.ts sets it.
    const agent = createAgent({ provider, system: 'You are a test.', behavior: { maxTokens: 128000, retry: { maxAttempts: 1 }, maxTurns: 1 } });
    await agent.run({ prompt: 'What is ARR?', model });
    const bedrock = requests.find((r) => r.url === BEDROCK)!;
    expect(bedrock.body).toMatchObject({ model: 'us.anthropic.claude-opus-5-5', max_tokens: 128000 });
    const openai = requests.at(-1)!;
    expect(openai.url).toBe(OPENAI);
    for (const field of ['max_tokens', 'max_completion_tokens']) expect(field in openai.body, field).toBe(false);

    // AGENT_MAX_TOKENS (the eval harness) caps every target.
    requests.length = 0;
    const capped = await buildAgentProviders(llm, 'opus-bedrock', { capOpenAi: true });
    await createAgent({ provider: capped.provider, system: 'You are a test.', behavior: { maxTokens: 8000, retry: { maxAttempts: 1 }, maxTurns: 1 } }).run({ prompt: 'What is ARR?', model: capped.model });
    expect(requests.at(-1)!.body).toMatchObject({ max_completion_tokens: 8000 });
  });

  it('keeps a model without fallbacks on one provider, as before', async () => {
    tested.org = ORG;
    setUp({ llm: MIXED });
    const llm = await getLlmProviderConfig(ORG);
    const { provider, model, targets } = await buildAgentProviders(llm, 'gpt');
    expect(Array.isArray(provider)).toBe(false);
    expect(model).toBe('gpt-6.2-sol');
    expect(targets).toHaveLength(1);
  });
});

// A stray ANTHROPIC_AUTH_TOKEN would ride along as a Bearer header if a client didn't opt out.
describe('helper calls with ANTHROPIC_AUTH_TOKEN in the env', () => {
  it.each(CALLERS.filter((c) => c.name !== 'agent run'))('$name sends only x-api-key', async (caller) => {
    setUp({ llm: ENDPOINTS.find((e) => e.name === 'Bedrock Mantle, configured')!.llm, env: { ANTHROPIC_AUTH_TOKEN: 'oauth-token' } });
    await runAs(caller, ORG);
    const { headers } = onlyRequest();
    expect(headers.get('x-api-key')).toBe('value-of-BEDROCK_KEY');
    expect(headers.has('authorization')).toBe(false);
  });
});

describe('Bedrock project (workspace) header', () => {
  const fableOn = (head: string, workspace: string) =>
    llmSection(`${head}  models:\n    - id: claude-opus-5-5\n    - id: claude-fable-5\n${workspace}  defaultModel: claude-opus-5-5\n`);
  const MANTLE = '  provider: bedrock\n';
  const RUNTIME = '  provider: bedrock\n  inferenceProfile: us\n';
  const PROJECT = '      workspaceId: proj_test\n';
  const bedrockKey = { AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test' };

  beforeEach(() => {
    tested.org = SINGLE_ORG_ID;
  });

  it('pins a picked model to its project on Mantle', async () => {
    setUp({ env: bedrockKey, llm: fableOn(MANTLE, PROJECT) });
    await run(() => agentTurn(SINGLE_ORG_ID, 'claude-fable-5'));
    const { url, headers, body } = onlyRequest();
    expect(url).toBe('https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages');
    expect(body.model).toBe('anthropic.claude-fable-5');
    expect(headers.get('anthropic-workspace-id')).toBe('proj_test');
  });

  it('looks the project up by the picked catalog id when Bedrock substitutes the model', async () => {
    setUp({
      env: bedrockKey,
      llm: llmSection(`${MANTLE}  models:\n    - id: claude-opus-5-5\n    - id: claude-sonnet-4-6\n      workspaceId: proj_sonnet\n  defaultModel: claude-opus-5-5\n`),
    });
    await run(() => agentTurn(SINGLE_ORG_ID, 'claude-sonnet-4-6'));
    const { body, headers } = onlyRequest();
    expect(body.model).not.toContain('sonnet');
    expect(headers.get('anthropic-workspace-id')).toBe('proj_sonnet');
  });

  it('pins it from ANTHROPIC_WORKSPACE_ID when nothing is stored', async () => {
    setUp({ env: { ...BEDROCK, ANTHROPIC_WORKSPACE_ID: 'proj_env' } });
    await run(() => agentTurn(SINGLE_ORG_ID, 'claude-fable-5'));
    const { body, headers } = onlyRequest();
    expect(body.model).toBe('anthropic.claude-fable-5');
    expect(headers.get('anthropic-workspace-id')).toBe('proj_env');
  });

  it.each(CALLERS.filter((c) => c.role !== 'default'))('pins $name to the project when its $role model needs one', async (caller) => {
    const helpersOnFable = llmSection(
      `${MANTLE}  models:\n    - id: claude-opus-5-5\n    - id: claude-fable-5\n${PROJECT}  defaultModel: claude-opus-5-5\n  fastModel: claude-fable-5\n  judgeModel: claude-fable-5\n`,
    );
    setUp({ env: bedrockKey, llm: helpersOnFable });
    await runAs(caller, SINGLE_ORG_ID);
    const { body, headers } = onlyRequest();
    expect(body.model).toBe('anthropic.claude-fable-5');
    expect(headers.get('anthropic-workspace-id')).toBe('proj_test');
  });

  it('leaves the other models of the same config on the default project', async () => {
    setUp({ env: bedrockKey, llm: fableOn(MANTLE, PROJECT) });
    for (const caller of CALLERS) await runAs(caller, SINGLE_ORG_ID);
    expect(requests).toHaveLength(CALLERS.length);
    for (const { headers } of requests) expect(headers.has('anthropic-workspace-id')).toBe(false);
  });


  it("pins another org's model to its project on the org's own key", async () => {
    tested.org = ORG;
    setUp({ llm: fableOn(`${MANTLE}  apiKeyRef: secret:BEDROCK_KEY\n`, PROJECT) });
    await run(() => agentTurn(ORG, 'claude-fable-5'));
    const { body, headers } = onlyRequest();
    expect(body.model).toBe('anthropic.claude-fable-5');
    expect(headers.get('x-api-key')).toBe('value-of-BEDROCK_KEY');
    expect(headers.get('anthropic-workspace-id')).toBe('proj_test');
  });

  // The direct API scopes workspaces by API key; it has no such header.
  it('never sends it to the direct API, even with a workspaceId configured', async () => {
    setUp({ env: DIRECT, llm: fableOn('  provider: anthropic\n', PROJECT) });
    await run(() => agentTurn(SINGLE_ORG_ID, 'claude-fable-5'));
    const { url, body, headers } = onlyRequest();
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(body.model).toBe('claude-fable-5');
    expect(headers.has('anthropic-workspace-id')).toBe(false);
  });

  // bedrock-runtime has no Bedrock Projects (#247): a header there would be
  // ignored and Fable would run under the default project.
  it('runs the default model instead of a picked one that needs a project, on bedrock-runtime', async () => {
    setUp({ env: bedrockKey, llm: fableOn(RUNTIME, PROJECT) });
    await run(() => agentTurn(SINGLE_ORG_ID, 'claude-fable-5'));
    const { url, body, headers } = onlyRequest();
    expect(url).toBe('https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages');
    expect(body.model).toBe('us.anthropic.claude-opus-5-5');
    expect(headers.has('anthropic-workspace-id')).toBe(false);
  });

  // Built from the model id directly, as run.ts does for AGENT_MODEL (evals), which skips runModel's
  // availability check. With AGENT_MODEL, run.ts's catalog id is that same id.
  it.each([
    { name: 'on Mantle without a project', llm: () => fableOn(MANTLE, ''), env: bedrockKey, error: /requires its llm\.models\[\]\.workspaceId/ },
    { name: 'on bedrock-runtime, project or not', llm: () => fableOn(RUNTIME, PROJECT), env: bedrockKey, error: /bedrock-runtime \(llm\.inferenceProfile=us\) has none/ },
    {
      name: 'on bedrock-runtime from env',
      llm: () => undefined,
      env: { ...BEDROCK, BEDROCK_INFERENCE_PROFILE: 'us', ANTHROPIC_WORKSPACE_ID: 'proj_env' },
      error: /bedrock-runtime \(BEDROCK_INFERENCE_PROFILE=us\) has none/,
    },
  ])('never sends a model that needs a project $name', async ({ llm, env, error }) => {
    setUp({ env, llm: llm() });
    const config = await getLlmProviderConfig(SINGLE_ORG_ID);
    await expect(buildAnthropicProvider(config, resolveModelId('claude-fable-5', config), 'claude-fable-5')).rejects.toThrow(error);
    expect(requests).toHaveLength(0);
  });
});

// Only the deployment's org may use the deployment's env and key.
describe('an org other than the deployment\'s with no LLM set up', () => {
  it.each([
    { name: 'nothing stored', llm: () => undefined },
    { name: 'a section without apiKeyRef', llm: () => llmSection('  provider: bedrock\n  defaultModel: claude-opus-5-5\n') },
  ])('puts nothing on the wire with $name, though the env has keys', async ({ llm }) => {
    for (const caller of CALLERS.filter((c) => !c.org)) {
      setUp({ env: { ...DIRECT, ...BEDROCK }, llm: llm() });
      await runAs(caller, ORG);
      expect(requests, caller.name).toHaveLength(0);
    }
  });
});

describe('AGENT_MODEL', () => {
  const configured = () => llmSection(`  provider: anthropic\n  apiKeyRef: secret:ANTHROPIC_KEY\n${CONFIGURED_MODELS}`);

  it("overrides the run's model in the deployment's org", async () => {
    tested.org = SINGLE_ORG_ID;
    setUp({ llm: configured(), env: { AGENT_MODEL: 'claude-haiku-5-5' } });
    await run(() => agentTurn(SINGLE_ORG_ID));
    expect(onlyRequest().body.model).toBe('claude-haiku-5-5');
  });

  it("is ignored in any other org: the env is the deployment org's", async () => {
    tested.org = ORG;
    setUp({ llm: configured(), env: { AGENT_MODEL: 'claude-haiku-5-5' } });
    await run(() => agentTurn(ORG));
    expect(onlyRequest().body.model).toBe('claude-opus-5-5');
  });
});
