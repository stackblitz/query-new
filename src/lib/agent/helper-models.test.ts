import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';
import type { LlmSection } from '@/lib/org-config/schema';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * Request shape of every helper call (llm.fastModel / llm.judgeModel) on both
 * providers. Local evals only hit the direct API, and production runs Bedrock,
 * so this is what checks that each call sends the configured model in the
 * provider's id form, with nothing configured sends exactly today's models,
 * and pins a model that needs a Bedrock project to it (see route-classifier.test.ts).
 * The SDK and the database are stubbed; provider-config stays real.
 */

const create = vi.hoisted(() => vi.fn());
const clientOptions = vi.hoisted(() => [] as Record<string, unknown>[]);
const dbRows = vi.hoisted(() => [] as unknown[][]);
const stored = vi.hoisted(() => ({ llm: undefined as unknown }));
// The org whose llm section and secrets the call under test may read.
const tested = vi.hoisted(() => ({ org: '' }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create };
    constructor(opts: Record<string, unknown>) {
      clientOptions.push(opts);
    }
  },
}));
vi.mock('@/lib/org-config/current', () => ({
  getOrgLlmSection: async (orgId: string) => {
    if (orgId !== tested.org) throw new Error(`read from ${orgId}, not the tested org`);
    return stored.llm;
  },
}));
vi.mock('@/lib/org-config/secrets', () => ({
  resolveSecretRef: async (ref: string, orgId: string) => {
    if (orgId !== tested.org) throw new Error(`read from ${orgId}, not the tested org`);
    return `key-for-${ref}`;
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

const { classifyPrompt } = await import('./route-classifier');
const { extractSessionMemory } = await import('./memory-extractor');
const { retrieveSessionMemory } = await import('./memory-retriever');
const { executeReviewAnalysis } = await import('./tools/research');
const { judgeSession } = await import('./time-saved-judge');
const { notifyRunComplete } = await import('@/lib/slack/notify-run');
const { sendRunToSlack } = await import('@/lib/slack/send-run-result');

// Not the deployment's org: SINGLE_ORG_ID is also the default of the helpers'
// org params, so a dropped org id would pass with it. The env scenarios run in
// the deployment's org, the only one that may use the env (src/lib/orgs/platform.ts).
// Only the run-complete DM is always the deployment's (Slack is its alone).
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

const HELPERS: { name: string; role: 'fast' | 'judge'; org?: string; call: (org: string) => Promise<unknown> }[] = [
  { name: 'route classifier', role: 'fast', call: (org) => classifyPrompt('how many users signed up last week', { orgId: org }) },
  { name: 'memory extractor', role: 'fast', call: (org) => extractSessionMemory('sess-1', org, null, 'q', 'a') },
  {
    name: 'memory retriever',
    role: 'fast',
    call: (org) => {
      dbRows.push([{ category: 'insight', content: 'ARR grew' }]);
      return retrieveSessionMemory('sess-1', org, 'q');
    },
  },
  { name: 'research review', role: 'fast', call: (org) => executeReviewAnalysis({ original_question: 'q', key_findings: ['f'], queries_executed: 1 }, org) },
  {
    name: 'run-complete Slack DM',
    role: 'fast',
    org: SINGLE_ORG_ID,
    call: () => {
      dbRows.push([COMPLETED_RUN], [{ email: 'a@acme.com' }], [{ title: 'Revenue' }], [{ content: 'ARR is $1M.' }]);
      return notifyRunComplete('run-1');
    },
  },
  {
    name: 'scheduled report summary',
    role: 'fast',
    call: (org) => {
      // The claim, then the owner's email.
      dbRows.push([], [{ email: 'a@acme.com' }]);
      return sendRunToSlack({ ...SCHEDULED_QUERY, orgId: org }, SCHEDULED_RUN, { thresholdTriggered: false, thresholdActualValue: null });
    },
  },
  {
    name: 'scheduled report summary with instructions',
    role: 'judge',
    call: (org) => {
      dbRows.push([], [{ email: 'a@acme.com' }]);
      return sendRunToSlack({ ...SCHEDULED_QUERY, orgId: org, analysisInstructions: 'Compare to last week' }, SCHEDULED_RUN, {
        thresholdTriggered: false,
        thresholdActualValue: null,
      });
    },
  },
  {
    name: 'time-saved judge',
    role: 'judge',
    call: (org) => {
      dbRows.push([{ role: 'user', content: 'What is ARR?', metadata: null }]);
      return judgeSession('sess-1', { orgId: org });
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

const SCENARIOS: { name: string; org: string; env?: Record<string, string>; llm?: LlmSection; fast: string; judge: string }[] = [
  // Exactly today's models when nothing is configured, in the deployment's org.
  { name: 'nothing stored, direct API', org: SINGLE_ORG_ID, env: DIRECT, fast: 'claude-haiku-4-5', judge: 'claude-sonnet-4-6' },
  { name: 'nothing stored, Bedrock', org: SINGLE_ORG_ID, env: BEDROCK, fast: 'anthropic.claude-haiku-4-5', judge: 'anthropic.claude-opus-4-8' },
  { name: 'a full pack', org: SINGLE_ORG_ID, llm: packLlm, fast: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', judge: 'us.anthropic.claude-opus-4-8' },
  {
    name: 'configured, direct API',
    org: ORG,
    llm: llmSection('  provider: anthropic\n  apiKeyRef: secret:KEY\n  defaultModel: claude-opus-5-5\n  fastModel: claude-sonnet-5-5\n  judgeModel: claude-opus-5-5'),
    fast: 'claude-sonnet-5-5',
    judge: 'claude-opus-5-5',
  },
  {
    name: 'configured, Bedrock',
    org: ORG,
    llm: llmSection('  provider: bedrock\n  apiKeyRef: secret:KEY\n  defaultModel: claude-opus-5-5\n  fastModel: claude-sonnet-5-5\n  judgeModel: claude-opus-5-5'),
    fast: 'anthropic.claude-sonnet-5-5',
    judge: 'anthropic.claude-opus-5-5',
  },
];

const ENV_VARS = ['LLM_PROVIDER', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_API_KEY', 'CLASSIFIER_MODEL', 'ANTHROPIC_WORKSPACE_ID', 'FABLE_ENABLED', 'SLACK_BOT_TOKEN'];

function setUp(scenario: { env?: Record<string, string>; llm?: LlmSection }) {
  for (const k of ENV_VARS) vi.stubEnv(k, undefined);
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
  for (const [k, v] of Object.entries(scenario.env ?? {})) vi.stubEnv(k, v);
  stored.llm = scenario.llm;
}

// Helpers swallow failures (best-effort); the judge and the classifier's client build throw.
async function run(helper: (typeof HELPERS)[number], org = ORG) {
  tested.org = helper.org ?? org;
  try {
    await helper.call(tested.org);
  } catch {
    /* asserted through create below */
  }
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  create.mockReset();
  create.mockResolvedValue({
    model: 'served-model',
    usage: { input_tokens: 1, output_tokens: 1 },
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{}' }],
  });
  clientOptions.length = 0;
  dbRows.length = 0;
  tested.org = ORG;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  stored.llm = undefined;
});

describe.each(SCENARIOS)('helper calls, $name', (scenario) => {
  it.each(HELPERS)('$name sends its $role model', async (helper) => {
    setUp(scenario);
    await run(helper, scenario.org);
    expect(create).toHaveBeenCalledTimes(1);
    const params = create.mock.calls[0][0] as Record<string, unknown>;
    const expected = helper.role === 'fast' ? scenario.fast : scenario.judge;
    expect(params.model).toBe(expected);
    // Haiku 5 thinks by default and these calls size max_tokens for the answer
    // alone; every other model rejects `disabled`.
    if (/haiku-5/.test(expected)) expect(params.thinking).toEqual({ type: 'disabled' });
    else expect('thinking' in params).toBe(false);
    expect(params.temperature).toBeUndefined();
    // No project pinning for any of these models.
    expect(clientOptions.at(-1)?.defaultHeaders).toEqual({});
  });
});

describe('a helper model that needs a Bedrock project', () => {
  const fable = (workspace: string) =>
    llmSection(
      // The org's own key: the platform key gets no project (workspaceHeadersFor).
      '  provider: bedrock\n  apiKeyRef: secret:BEDROCK\n  models:\n    - id: claude-opus-5-5\n    - id: claude-fable-5\n' +
        workspace +
        '  defaultModel: claude-opus-5-5\n  fastModel: claude-fable-5\n  judgeModel: claude-fable-5',
    );

  it.each(HELPERS)('$name pins it to its project', async (helper) => {
    setUp({ llm: fable('      workspaceId: proj_test\n') });
    await run(helper);
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0][0] as { model: string }).model).toBe('anthropic.claude-fable-5');
    expect(clientOptions.at(-1)?.defaultHeaders).toEqual({ 'anthropic-workspace-id': 'proj_test' });
  });

  // Running it under the default project would breach its retention requirement.
  it.each(HELPERS)('$name never sends it without one', async (helper) => {
    setUp({ llm: fable('') });
    await run(helper);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('route classifier', () => {
  it("lets CLASSIFIER_MODEL override the configured fast model in the deployment's org", async () => {
    setUp({ llm: SCENARIOS[3].llm });
    tested.org = SINGLE_ORG_ID;
    vi.stubEnv('CLASSIFIER_MODEL', 'claude-opus-5-5');
    const result = await classifyPrompt('q', { orgId: SINGLE_ORG_ID });
    expect((create.mock.calls[0][0] as { model: string }).model).toBe('claude-opus-5-5');
    expect(result.requestedModel).toBe('claude-opus-5-5');
  });

  it("ignores CLASSIFIER_MODEL in any other org: the env is the deployment org's", async () => {
    setUp({ llm: SCENARIOS[3].llm });
    vi.stubEnv('CLASSIFIER_MODEL', 'claude-opus-5-5');
    const result = await classifyPrompt('q', { orgId: ORG });
    expect((create.mock.calls[0][0] as { model: string }).model).toBe('claude-sonnet-5-5');
    expect(result.requestedModel).toBe('claude-sonnet-5-5');
  });
});

// An org other than the deployment's with no LLM set up gets nothing
// from env, the key included. Every helper fails closed without a request, and
// without throwing where it is best-effort.
describe('an org with no LLM set up', () => {
  const noKey = llmSection('  provider: anthropic\n  defaultModel: claude-opus-5-5');

  it.each([
    { name: 'no llm section', llm: undefined },
    { name: 'a section without apiKeyRef', llm: noKey },
  ])('sends no helper request with $name, though the deployment env has a key', async ({ llm }) => {
    for (const helper of HELPERS.filter((h) => !h.org)) {
      setUp({ env: { ...DIRECT, CLASSIFIER_MODEL: 'claude-opus-5-5' }, llm });
      await run(helper);
      expect(create, helper.name).not.toHaveBeenCalled();
    }
  });

  it('classifies as not_configured, naming Settings, rather than throwing', async () => {
    setUp({ env: DIRECT });
    const result = await classifyPrompt('q', { orgId: ORG });
    expect(result).toMatchObject({ ok: false, failure: 'not_configured' });
    expect(!result.ok && result.detail).toContain('Settings → Admin → LLM');
  });

  it('degrades the research review and memory to empty results', async () => {
    setUp({ env: DIRECT });
    tested.org = ORG;
    const review = await executeReviewAnalysis({ original_question: 'q', key_findings: ['f'], queries_executed: 1 }, ORG);
    expect((review.data as { error: string }).error).toContain('Settings → Admin → LLM');
    dbRows.push([{ category: 'insight', content: 'ARR grew' }]);
    await expect(retrieveSessionMemory('sess-1', ORG, 'q')).resolves.toBe('');
    await expect(extractSessionMemory('sess-1', ORG, null, 'q', 'a')).resolves.toBeUndefined();
  });

  it('throws LlmNotConfiguredError from the time-saved judge, for the job to skip', async () => {
    setUp({ env: DIRECT });
    dbRows.push([{ role: 'user', content: 'What is ARR?', metadata: null }]);
    const { LlmNotConfiguredError } = await import('./provider-config');
    await expect(judgeSession('sess-1', { orgId: ORG })).rejects.toBeInstanceOf(LlmNotConfiguredError);
  });
});
