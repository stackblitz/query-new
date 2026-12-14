import type { ClientOptions } from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';

// With no stored org config the provider comes from env (resolveLlmProviderConfig()
// with no argument). Each scenario sets a controlled env, re-imports a fresh module
// (so the once-per-process log dedupe starts empty) and binds the helpers to the
// resolved config.
const PROVIDER_VARS = [
  'LLM_PROVIDER',
  'BEDROCK_BASE_URL',
  'BEDROCK_INFERENCE_PROFILE',
  'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_WORKSPACE_ID',
  'FABLE_ENABLED',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'OPENROUTER_BASE_URL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
] as const;

const DEFAULT_BEDROCK_URL = 'https://bedrock-mantle.us-east-1.api.aws/anthropic';
const RUNTIME_BEDROCK_URL = 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic';

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const k of PROVIDER_VARS) savedEnv[k] = process.env[k];
});

afterEach(() => {
  for (const k of PROVIDER_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.resetModules();
});

async function loadWith(overrides: Partial<Record<(typeof PROVIDER_VARS)[number], string>>) {
  for (const k of PROVIDER_VARS) delete process.env[k];
  Object.assign(process.env, overrides);
  vi.resetModules();
  const m = await import('./provider-config');
  const llm = m.resolveLlmProviderConfig(undefined, SINGLE_ORG_ID);
  return {
    llm,
    supportsStructuredOutputs: () => m.supportsStructuredOutputs(llm),
    thinkingOffFor: m.thinkingOffFor,
    resolveModelId: (id: string) => m.resolveModelId(id, llm),
    workspaceHeadersFor: (id: string) => m.workspaceHeadersFor(id, llm),
    isFableAvailable: () => m.isModelAvailable(llm.models.find((x) => x.id === 'claude-fable-5')!, llm),
    buildAnthropicClient: (extra?: ClientOptions) => m.buildAnthropicClient(llm, extra),
  };
}

describe('supportsStructuredOutputs', () => {
  it('is true on the direct Anthropic API', async () => {
    const { supportsStructuredOutputs } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(supportsStructuredOutputs()).toBe(true);
  });

  // The Mantle gateway rejects `output_config.format` with
  // `Extra inputs are not permitted`, before the model is reached.
  it('is false on Bedrock', async () => {
    const { supportsStructuredOutputs } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test',
    });
    expect(supportsStructuredOutputs()).toBe(false);
  });
});

describe('thinkingOffFor', () => {
  it('disables thinking for Haiku 5.5 in every id form', async () => {
    const { thinkingOffFor } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    for (const id of ['claude-haiku-5-5', 'anthropic.claude-haiku-5-5', 'us.anthropic.claude-haiku-5-5']) {
      expect(thinkingOffFor(id), id).toEqual({ thinking: { type: 'disabled' } });
    }
  });

  // Opus 5.5, Sonnet 5.5 and Fable 400 on `disabled`; Haiku 4.5 and the older
  // models don't think unless asked, so they need nothing.
  it('sends nothing for any other model', async () => {
    const { thinkingOffFor } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-6']) {
      expect(thinkingOffFor(id), id).toEqual({});
    }
  });
});

describe('resolveModelId', () => {
  it('is a no-op on the direct Anthropic API', async () => {
    const { resolveModelId } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(resolveModelId('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(resolveModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001');
  });

  it('adds the anthropic. prefix under Bedrock', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect(resolveModelId('claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
  });

  it('resolves the Opus 5.5 default to its Bedrock id (present in the catalog — no substitution)', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    // Opus 5.5 is the agent default; verified live to exist on the Mantle
    // catalog (`anthropic.claude-opus-5-5` → HTTP 200), so it is NOT in the
    // substitution map — resolveModelId only adds the provider prefix.
    expect(resolveModelId('claude-opus-5-5')).toBe('anthropic.claude-opus-5-5');
  });

  it('is a no-op for Opus 5.5 on the direct Anthropic API', async () => {
    const { resolveModelId } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(resolveModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
  });

  it('strips a dated snapshot suffix under Bedrock (Bedrock rejects dated ids)', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect(resolveModelId('claude-haiku-4-5-20251001')).toBe('anthropic.claude-haiku-4-5');
  });

  it('does not double-prefix and is idempotent under Bedrock', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect(resolveModelId('anthropic.claude-opus-4-8')).toBe('anthropic.claude-opus-4-8');
    expect(resolveModelId(resolveModelId('claude-opus-4-8'))).toBe('anthropic.claude-opus-4-8');
  });

  it('substitutes Sonnet (absent from Bedrock) with Opus 4.8 under Bedrock', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect(resolveModelId('claude-sonnet-4-6')).toBe('anthropic.claude-opus-4-8');
    expect(resolveModelId('claude-sonnet-4-5')).toBe('anthropic.claude-opus-4-8');
    // Already-prefixed Sonnet is also substituted (and stays idempotent).
    expect(resolveModelId('anthropic.claude-sonnet-4-6')).toBe('anthropic.claude-opus-4-8');
  });

  it('resolves Haiku 5.5 to its bare Bedrock id and leaves it alone on the direct API', async () => {
    const direct = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(direct.resolveModelId('claude-haiku-5-5')).toBe('claude-haiku-5-5');
    const bedrock = await loadWith({ LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key' });
    expect(bedrock.resolveModelId('claude-haiku-5-5')).toBe('anthropic.claude-haiku-5-5');
  });

  it('does NOT substitute Sonnet on the direct API', async () => {
    const { resolveModelId } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(resolveModelId('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });
});

// BEDROCK_INFERENCE_PROFILE moves Bedrock traffic from Mantle (in-region,
// `anthropic.*` ids) to bedrock-runtime (cross-region, `<profile>.anthropic.*`
// ids). Every id below was verified live against bedrock-runtime on 2026-09-28.
describe('resolveModelId with BEDROCK_INFERENCE_PROFILE', () => {
  const globalProfile = {
    LLM_PROVIDER: 'bedrock',
    AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    BEDROCK_INFERENCE_PROFILE: 'global',
  };

  it('prefixes the profile onto the Bedrock id', async () => {
    const { resolveModelId } = await loadWith(globalProfile);
    expect(resolveModelId('claude-opus-5-5')).toBe('global.anthropic.claude-opus-5-5');
    expect(resolveModelId('claude-opus-4-8')).toBe('global.anthropic.claude-opus-4-8');
  });

  it('honors a geo profile', async () => {
    const { resolveModelId } = await loadWith({ ...globalProfile, BEDROCK_INFERENCE_PROFILE: 'us' });
    expect(resolveModelId('claude-opus-5-5')).toBe('us.anthropic.claude-opus-5-5');
  });

  it('applies the dated+versioned suffix haiku needs on bedrock-runtime', async () => {
    const { resolveModelId } = await loadWith(globalProfile);
    // `global.anthropic.claude-haiku-4-5` → 400 "model identifier is invalid";
    // only the `-20251001-v1:0` form resolves.
    expect(resolveModelId('claude-haiku-4-5-20251001')).toBe(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
    expect(resolveModelId('claude-haiku-4-5')).toBe(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
  });

  // Assumed, unlike the rest of this block: not yet verified live against
  // bedrock-runtime. If the profile id turns out to need a suffix like
  // haiku-4-5's, add it to RUNTIME_MODEL_SUFFIXES and update this test.
  it('takes Haiku 5.5 bare under the profile, like Opus 5.5', async () => {
    const { resolveModelId } = await loadWith({ ...globalProfile, BEDROCK_INFERENCE_PROFILE: 'us' });
    expect(resolveModelId('claude-haiku-5-5')).toBe('us.anthropic.claude-haiku-5-5');
  });

  it('does not apply the runtime suffix on Mantle', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect(resolveModelId('claude-haiku-4-5-20251001')).toBe('anthropic.claude-haiku-4-5');
  });

  it('is idempotent on already-resolved runtime ids', async () => {
    const { resolveModelId } = await loadWith(globalProfile);
    expect(resolveModelId('global.anthropic.claude-opus-5-5')).toBe(
      'global.anthropic.claude-opus-5-5',
    );
    expect(resolveModelId('global.anthropic.claude-haiku-4-5-20251001-v1:0')).toBe(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
    // A Mantle-form id re-resolves to the runtime form, not `global.anthropic.anthropic.`.
    expect(resolveModelId('anthropic.claude-opus-5-5')).toBe('global.anthropic.claude-opus-5-5');
  });

  it('still substitutes Sonnet with Opus 4.8 under the profile', async () => {
    const { resolveModelId } = await loadWith(globalProfile);
    expect(resolveModelId('claude-sonnet-4-6')).toBe('global.anthropic.claude-opus-4-8');
  });

  // bedrock-runtime has no Bedrock Projects (#247): the header would be
  // ignored and Fable would run under the default project.
  it('never offers or sends Fable under a profile, even with a project', async () => {
    const { workspaceHeadersFor, isFableAvailable } = await loadWith({
      ...globalProfile,
      ANTHROPIC_WORKSPACE_ID: 'proj_test',
    });
    expect(isFableAvailable()).toBe(false);
    expect(() => workspaceHeadersFor('global.anthropic.claude-fable-5')).toThrow(/bedrock-runtime \(BEDROCK_INFERENCE_PROFILE=global\) has none/);
    expect(workspaceHeadersFor('global.anthropic.claude-opus-5-5')).toEqual({});
  });

  it('defaults the base URL to bedrock-runtime', async () => {
    const { buildAnthropicClient } = await loadWith(globalProfile);
    expect((await buildAnthropicClient()).baseURL).toBe(RUNTIME_BEDROCK_URL);
  });

  it('is ignored off Bedrock', async () => {
    const { resolveModelId, buildAnthropicClient } = await loadWith({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      BEDROCK_INFERENCE_PROFILE: 'global',
    });
    expect(resolveModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect((await buildAnthropicClient()).baseURL).toBe('https://api.anthropic.com');
  });

  it('treats an empty profile as unset (Mantle)', async () => {
    const { resolveModelId, buildAnthropicClient } = await loadWith({
      ...globalProfile,
      BEDROCK_INFERENCE_PROFILE: '',
    });
    expect(resolveModelId('claude-opus-5-5')).toBe('anthropic.claude-opus-5-5');
    expect((await buildAnthropicClient()).baseURL).toBe(DEFAULT_BEDROCK_URL);
  });

  it('rejects a profile paired with a Mantle BEDROCK_BASE_URL (Mantle 404s profiled ids)', async () => {
    const { buildAnthropicClient } = await loadWith({
      ...globalProfile,
      BEDROCK_BASE_URL: DEFAULT_BEDROCK_URL,
    });
    await expect(buildAnthropicClient()).rejects.toThrow(/bedrock-runtime/);
  });

  it('rejects a bedrock-runtime BEDROCK_BASE_URL without a profile (runtime rejects bare ids)', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      BEDROCK_BASE_URL: RUNTIME_BEDROCK_URL,
    });
    await expect(buildAnthropicClient()).rejects.toThrow(/BEDROCK_INFERENCE_PROFILE/);
  });

  it("rejects the Anthropic API's host as BEDROCK_BASE_URL before the AWS token is sent there", async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      BEDROCK_BASE_URL: 'https://api.anthropic.com',
    });
    await expect(buildAnthropicClient()).rejects.toThrow('BEDROCK_BASE_URL points at api.anthropic.com, the Anthropic API endpoint, but LLM_PROVIDER is bedrock');
  });

  it('rejects a malformed profile', async () => {
    const { buildAnthropicClient } = await loadWith({
      ...globalProfile,
      BEDROCK_INFERENCE_PROFILE: 'global.anthropic.',
    });
    await expect(buildAnthropicClient()).rejects.toThrow(/Invalid BEDROCK_INFERENCE_PROFILE/);
  });
});

describe('buildAnthropicClient', () => {
  it('targets the direct Anthropic API by default', async () => {
    const { buildAnthropicClient } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    const client = await buildAnthropicClient();
    expect(client.baseURL).toBe('https://api.anthropic.com');
  });

  it('targets the Bedrock Mantle baseURL under Bedrock', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect((await buildAnthropicClient()).baseURL).toBe(DEFAULT_BEDROCK_URL);
  });

  it('honors a custom BEDROCK_BASE_URL', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      BEDROCK_BASE_URL: 'https://bedrock-mantle.us-west-2.api.aws/anthropic',
    });
    expect((await buildAnthropicClient()).baseURL).toBe('https://bedrock-mantle.us-west-2.api.aws/anthropic');
  });

  it('fails fast when Bedrock is selected but the key is missing (no silent fallback)', async () => {
    const { buildAnthropicClient } = await loadWith({ LLM_PROVIDER: 'bedrock' });
    await expect(buildAnthropicClient()).rejects.toThrow(/AWS_BEARER_TOKEN_BEDROCK/);
  });

  it('fails fast on the direct API when ANTHROPIC_API_KEY is missing (symmetric guard)', async () => {
    const { buildAnthropicClient } = await loadWith({ LLM_PROVIDER: 'anthropic' });
    await expect(buildAnthropicClient()).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });

  it('falls back to the default Mantle URL when BEDROCK_BASE_URL is empty', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      BEDROCK_BASE_URL: '',
    });
    expect((await buildAnthropicClient()).baseURL).toBe(DEFAULT_BEDROCK_URL);
  });

  it('does not let caller `extra` override the resolved endpoint', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect((await buildAnthropicClient({ baseURL: 'https://evil.example.com' })).baseURL).toBe(
      DEFAULT_BEDROCK_URL,
    );
  });
});

// Note: buildAnthropicProvider is intentionally NOT unit-tested here — it lazy
// imports the `zidane` runtime, which these unit tests stay clear of. It's
// exercised by the agent eval suite.

describe('provider-config guards (call-time)', () => {
  it('does NOT throw merely on import or resolve — keeps resolveModelId/types safe', async () => {
    // Importing and resolving must not throw even with a bad provider; only building a client does.
    await expect(loadWith({ LLM_PROVIDER: 'bedrok' })).resolves.toBeDefined();
  });

  it('rejects an unrecognized LLM_PROVIDER when a client is built (no silent fallback)', async () => {
    const { buildAnthropicClient } = await loadWith({ LLM_PROVIDER: 'bedrok' });
    await expect(buildAnthropicClient()).rejects.toThrow(/Invalid LLM_PROVIDER/);
  });

  it('rejects a BEDROCK_BASE_URL with the /v1/messages suffix at build time', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      BEDROCK_BASE_URL: `${DEFAULT_BEDROCK_URL}/v1/messages`,
    });
    await expect(buildAnthropicClient()).rejects.toThrow(/v1\/messages/);
  });

  it('rejects a BEDROCK_BASE_URL ending in /v1 at build time', async () => {
    const { buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      BEDROCK_BASE_URL: `${DEFAULT_BEDROCK_URL}/v1`,
    });
    await expect(buildAnthropicClient()).rejects.toThrow();
  });

  it('rejects a BEDROCK_BASE_URL that is not a URL, without echoing it', async () => {
    const { buildAnthropicClient } = await loadWith({ LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key', BEDROCK_BASE_URL: 'bedrock-mantle' });
    await expect(buildAnthropicClient()).rejects.toThrow(/^BEDROCK_BASE_URL is not a URL\.$/);
  });

  // Its key is an org secret; the env fallback would otherwise send ANTHROPIC_API_KEY.
  it('refuses LLM_PROVIDER=bolt when a client is built', async () => {
    const { buildAnthropicClient } = await loadWith({ LLM_PROVIDER: 'bolt', ANTHROPIC_API_KEY: 'sk-ant-test' });
    await expect(buildAnthropicClient()).rejects.toThrow(/^LLM_PROVIDER=bolt is not supported: .*Settings → Admin → LLM\.$/);
  });
});

describe('Fable 5 model resolution', () => {
  it('resolves to the Bedrock id with no substitution', async () => {
    const { resolveModelId } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    // Fable IS in the Bedrock Mantle catalog, so it only needs the prefix.
    expect(resolveModelId('claude-fable-5')).toBe('anthropic.claude-fable-5');
  });
});

describe('workspaceHeadersFor', () => {
  it('pins Fable to the configured Bedrock project', async () => {
    const { workspaceHeadersFor } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      ANTHROPIC_WORKSPACE_ID: 'proj_test',
    });
    expect(workspaceHeadersFor('claude-fable-5')).toEqual({
      'anthropic-workspace-id': 'proj_test',
    });
    // Idempotent on an already-resolved id — callers pass either form.
    expect(workspaceHeadersFor('anthropic.claude-fable-5')).toEqual({
      'anthropic-workspace-id': 'proj_test',
    });
  });

  it('leaves every other model on the default project', async () => {
    const { workspaceHeadersFor } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      ANTHROPIC_WORKSPACE_ID: 'proj_test',
    });
    expect(workspaceHeadersFor('claude-opus-5-5')).toEqual({});
    expect(workspaceHeadersFor('anthropic.claude-haiku-4-5')).toEqual({});
  });

  it('is a no-op off Bedrock, where projects do not exist', async () => {
    const { workspaceHeadersFor } = await loadWith({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      ANTHROPIC_WORKSPACE_ID: 'proj_test',
    });
    expect(workspaceHeadersFor('claude-fable-5')).toEqual({});
  });

  it('throws rather than sending Fable to the default project', async () => {
    const { workspaceHeadersFor } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    // Falling through to the default project would breach Fable's 30-day
    // retention requirement, so this must fail loudly.
    expect(() => workspaceHeadersFor('claude-fable-5')).toThrow(/ANTHROPIC_WORKSPACE_ID/);
  });
});

// The platform account's projects are the deployment's own. Another org can't
// run on the platform key at all, so none of them can reach it.
describe("workspaceHeadersFor, another org than the deployment's", () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000a1';
  const SINGLE_ORG_ID = '00000000-0000-0000-0000-000000000001';
  const section = (apiKeyRef: string) =>
    parseOrgConfigFiles({
      orgYaml: `llm:\n  provider: bedrock\n${apiKeyRef}  models:\n    - id: claude-opus-5-5\n      workspaceId: proj_opus\n    - id: claude-fable-5\n      workspaceId: proj_fable\n  defaultModel: claude-opus-5-5\n`,
    }).org.llm!;

  it('never builds a client on the platform key, stored or from env, so no project of it is sent', async () => {
    const m = await import('./provider-config');
    for (const ref of ['', '  apiKeyRef: env:AWS_BEARER_TOKEN_BEDROCK\n']) {
      const llm = m.resolveLlmProviderConfig(section(ref), OTHER_ORG);
      await expect(m.buildAnthropicClient(llm, {}, 'claude-fable-5')).rejects.toBeInstanceOf(m.LlmNotConfiguredError);
    }
    const { llm } = await loadWith({ LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key', ANTHROPIC_WORKSPACE_ID: 'proj_test' });
    const env = await import('./provider-config');
    await expect(env.buildAnthropicClient({ ...llm, orgId: OTHER_ORG }, {}, 'claude-fable-5')).rejects.toBeInstanceOf(env.LlmNotConfiguredError);
  });

  it('keeps its projects on its own secret: key', async () => {
    const m = await import('./provider-config');
    const llm = m.resolveLlmProviderConfig(section('  apiKeyRef: secret:BEDROCK\n'), OTHER_ORG);
    expect(m.workspaceHeadersFor('claude-opus-5-5', llm)).toEqual({ 'anthropic-workspace-id': 'proj_opus' });
    expect(m.workspaceHeadersFor('claude-fable-5', llm)).toEqual({ 'anthropic-workspace-id': 'proj_fable' });
  });

  it("leaves the deployment's own org on the platform key as it was", async () => {
    const m = await import('./provider-config');
    const llm = m.resolveLlmProviderConfig(section(''), SINGLE_ORG_ID);
    expect(m.workspaceHeadersFor('claude-fable-5', llm)).toEqual({ 'anthropic-workspace-id': 'proj_fable' });
    const { workspaceHeadersFor } = await loadWith({ LLM_PROVIDER: 'bedrock', AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key', ANTHROPIC_WORKSPACE_ID: 'proj_test' });
    expect(workspaceHeadersFor('claude-fable-5')).toEqual({ 'anthropic-workspace-id': 'proj_test' });
  });
});

describe('isModelAvailable, built-in Fable', () => {
  it('requires the project id on Bedrock', async () => {
    const withId = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      ANTHROPIC_WORKSPACE_ID: 'proj_test',
    });
    expect(withId.isFableAvailable()).toBe(true);

    const withoutId = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
    });
    expect(withoutId.isFableAvailable()).toBe(false);
  });

  it('needs no project id off Bedrock', async () => {
    const { isFableAvailable } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(isFableAvailable()).toBe(true);
  });

  it('honors the FABLE_ENABLED=false kill switch', async () => {
    const { isFableAvailable } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      ANTHROPIC_WORKSPACE_ID: 'proj_test',
      FABLE_ENABLED: 'false',
    });
    expect(isFableAvailable()).toBe(false);
  });
});

// A Bedrock deployment's provider env: the fallback must keep resolving it
// exactly as the module-level constants did.
describe('env fallback (no stored llm section)', () => {
  it('resolves the prod Bedrock env to the same endpoint, profile and key as before', async () => {
    const { llm, resolveModelId, buildAnthropicClient } = await loadWith({
      LLM_PROVIDER: 'bedrock',
      BEDROCK_INFERENCE_PROFILE: 'us',
      BEDROCK_BASE_URL: RUNTIME_BEDROCK_URL,
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      ANTHROPIC_API_KEY: 'sk-ant-unused',
    });
    expect(llm).toMatchObject({
      provider: 'bedrock',
      baseURL: RUNTIME_BEDROCK_URL,
      inferenceProfile: 'us',
      apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK',
      source: 'env',
    });
    expect(resolveModelId('claude-opus-5-5')).toBe('us.anthropic.claude-opus-5-5');
    const client = await buildAnthropicClient();
    expect(client.baseURL).toBe(RUNTIME_BEDROCK_URL);
    expect(client.apiKey).toBe('bedrock-key');
  });

  it('defaults to the direct API with ANTHROPIC_API_KEY, leaving the endpoint to the SDK', async () => {
    const { llm, buildAnthropicClient } = await loadWith({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(llm).toMatchObject({
      provider: 'anthropic',
      baseURL: undefined,
      inferenceProfile: undefined,
      apiKeyRef: 'env:ANTHROPIC_API_KEY',
      source: 'env',
    });
    expect((await buildAnthropicClient()).apiKey).toBe('sk-ant-test');
  });

  it('keeps the missing-key messages word for word', async () => {
    const bedrock = await loadWith({ LLM_PROVIDER: 'bedrock' });
    await expect(bedrock.buildAnthropicClient()).rejects.toThrow(
      'LLM_PROVIDER=bedrock but AWS_BEARER_TOKEN_BEDROCK is not set. ' +
        'Set the Bedrock API key or switch LLM_PROVIDER to `anthropic`.',
    );
  });
});

describe('model catalog', () => {
  it('is the built-in one with nothing stored, Fable admin-only with its env switch and project', async () => {
    const { llm } = await loadWith({ LLM_PROVIDER: 'bedrock', ANTHROPIC_WORKSPACE_ID: 'proj_test', FABLE_ENABLED: 'false' });
    expect(llm.models).toEqual([
      { id: 'claude-opus-5-5', label: 'Opus 5.5', description: 'Default. Fast, strong on agentic analysis.', adminOnly: false, enabled: true, workspaceId: undefined },
      { id: 'claude-fable-5', label: 'Fable 5', description: 'Most capable, slower and ~2x the cost.', adminOnly: true, enabled: false, workspaceId: 'proj_test' },
    ]);
    expect(llm).toMatchObject({ defaultModel: 'claude-opus-5-5', fastModel: 'claude-haiku-4-5', judgeModel: 'claude-sonnet-4-6' });
  });

  it('comes from llm.models, defaultModel, fastModel and judgeModel when stored', async () => {
    await loadWith({ ANTHROPIC_WORKSPACE_ID: 'proj_env' });
    const mod = await import('./provider-config');
    const org = parseOrgConfigFiles({
      orgYaml:
        'llm:\n  models:\n    - id: claude-sonnet-5-5\n      label: Sonnet\n    - id: claude-fable-5\n      adminOnly: true\n' +
        '  defaultModel: claude-sonnet-5-5\n  fastModel: claude-haiku-4-5\n  judgeModel: claude-opus-5-5\n',
    }).org;
    expect(mod.resolveLlmProviderConfig(org.llm, SINGLE_ORG_ID)).toMatchObject({
      models: [
        { id: 'claude-sonnet-5-5', label: 'Sonnet', description: undefined, adminOnly: false, enabled: true, workspaceId: undefined },
        { id: 'claude-fable-5', label: 'claude-fable-5', description: undefined, adminOnly: true, enabled: true, workspaceId: undefined },
      ],
      defaultModel: 'claude-sonnet-5-5',
      fastModel: 'claude-haiku-4-5',
      judgeModel: 'claude-opus-5-5',
    });
  });

  it("keeps today's helper models when a stored section leaves them unset", async () => {
    await loadWith({});
    const mod = await import('./provider-config');
    const llm = mod.resolveLlmProviderConfig(parseOrgConfigFiles({ orgYaml: 'llm:\n  defaultModel: claude-opus-5-5\n' }).org.llm, SINGLE_ORG_ID);
    expect(llm).toMatchObject({
      models: [{ id: 'claude-opus-5-5', label: 'claude-opus-5-5', adminOnly: false, enabled: true }],
      fastModel: 'claude-haiku-4-5',
      judgeModel: 'claude-sonnet-4-6',
    });
  });
});

describe('runModel', () => {
  it("runs the selection while it is in the catalog and servable, else the default", async () => {
    const { llm } = await loadWith({ LLM_PROVIDER: 'bedrock', ANTHROPIC_WORKSPACE_ID: 'proj_test' });
    const { runModel } = await import('./provider-config');
    expect(runModel(undefined, llm)).toBe('claude-opus-5-5');
    expect(runModel('claude-fable-5', llm)).toBe('claude-fable-5');
    // A stale or hand-edited metadata row.
    expect(runModel('gpt-4', llm)).toBe('claude-opus-5-5');
    // Switched off, or its project removed, after the message was queued.
    const off = (await loadWith({ LLM_PROVIDER: 'bedrock', ANTHROPIC_WORKSPACE_ID: 'proj_test', FABLE_ENABLED: 'false' })).llm;
    expect(runModel('claude-fable-5', off)).toBe('claude-opus-5-5');
    const unpinned = (await loadWith({ LLM_PROVIDER: 'bedrock' })).llm;
    expect(runModel('claude-fable-5', unpinned)).toBe('claude-opus-5-5');
  });
});

describe('servedModelId', () => {
  it('follows the provider substitution', async () => {
    const { servedModelId } = await import('./provider-config');
    expect(servedModelId('anthropic.claude-sonnet-4-6', true)).toBe('claude-opus-4-8');
    expect(servedModelId('claude-sonnet-4-6', false)).toBe('claude-sonnet-4-6');
    expect(servedModelId('us.anthropic.claude-haiku-4-5-20251001-v1:0', true)).toBe('claude-haiku-4-5');
  });
});

describe('resolveLlmProviderConfig from org config', () => {
  const configWith = (llmYaml: string) =>
    parseOrgConfigFiles({ orgYaml: `llm:\n${llmYaml}\n  defaultModel: claude-opus-5-5\n` });

  async function resolveFrom(llmYaml: string, env: Partial<Record<(typeof PROVIDER_VARS)[number], string>> = {}) {
    // A conflicting env proves the stored config wins.
    await loadWith({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-env', ...env });
    const mod = await import('./provider-config');
    return { mod, llm: mod.resolveLlmProviderConfig(configWith(llmYaml).org.llm, SINGLE_ORG_ID) };
  }

  it('selects Bedrock with region and profile from config, ignoring the provider env', async () => {
    const { mod, llm } = await resolveFrom('  provider: bedrock\n  region: eu-west-1\n  inferenceProfile: eu\n  apiKeyRef: secret:BEDROCK_KEY', {
      LLM_PROVIDER: 'anthropic',
      BEDROCK_INFERENCE_PROFILE: 'global',
      BEDROCK_BASE_URL: RUNTIME_BEDROCK_URL,
    });
    expect(llm).toMatchObject({
      provider: 'bedrock',
      baseURL: 'https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic',
      inferenceProfile: 'eu',
      apiKeyRef: 'secret:BEDROCK_KEY',
      source: 'org-config',
    });
    expect(mod.resolveModelId('claude-opus-5-5', llm)).toBe('eu.anthropic.claude-opus-5-5');
    expect(mod.resolveModelId('claude-haiku-4-5', llm)).toBe('eu.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(mod.supportsStructuredOutputs(llm)).toBe(false);
  });

  it('uses in-region Mantle without a profile', async () => {
    const { mod, llm } = await resolveFrom('  provider: bedrock\n  region: us-west-2');
    expect(llm.baseURL).toBe('https://bedrock-mantle.us-west-2.api.aws/anthropic');
    expect(llm.apiKeyRef).toBe('env:AWS_BEARER_TOKEN_BEDROCK');
    expect(mod.resolveModelId('claude-opus-5-5', llm)).toBe('anthropic.claude-opus-5-5');
  });

  it('defaults the region to us-east-1', async () => {
    const { llm } = await resolveFrom('  provider: bedrock\n  inferenceProfile: us');
    expect(llm.baseURL).toBe(RUNTIME_BEDROCK_URL);
  });

  it('lets baseUrl override the derived endpoint', async () => {
    const { llm } = await resolveFrom(
      `  provider: bedrock\n  region: eu-west-1\n  inferenceProfile: global\n  baseUrl: ${RUNTIME_BEDROCK_URL}`,
    );
    expect(llm.baseURL).toBe(RUNTIME_BEDROCK_URL);
  });

  it('pins the direct API to api.anthropic.com and ignores Bedrock-only settings', async () => {
    const { mod, llm } = await resolveFrom('  provider: anthropic\n  inferenceProfile: us', { LLM_PROVIDER: 'bedrock' });
    expect(llm).toMatchObject({
      provider: 'anthropic',
      baseURL: 'https://api.anthropic.com',
      inferenceProfile: undefined,
      apiKeyRef: 'env:ANTHROPIC_API_KEY',
      source: 'org-config',
    });
    expect(mod.resolveModelId('claude-opus-5-5', llm)).toBe('claude-opus-5-5');
    expect(mod.supportsStructuredOutputs(llm)).toBe(true);
  });

  it('names the org.yaml settings, not env vars, when they disagree', async () => {
    const { mod, llm } = await resolveFrom(
      `  provider: bedrock\n  inferenceProfile: us\n  baseUrl: ${DEFAULT_BEDROCK_URL}\n  apiKeyRef: secret:BEDROCK_KEY`,
    );
    await expect(mod.buildAnthropicClient(llm)).rejects.toThrow(
      'llm.inferenceProfile=us needs the bedrock-runtime endpoint, but llm.baseUrl points at Mantle',
    );
    const runtime = (await resolveFrom(`  provider: bedrock\n  baseUrl: ${RUNTIME_BEDROCK_URL}`)).llm;
    await expect(mod.buildAnthropicClient(runtime)).rejects.toThrow(/Set llm.inferenceProfile/);
    const v1 = (await resolveFrom('  provider: anthropic\n  baseUrl: https://proxy.example.com/v1\n  apiKeyRef: secret:PROXY_KEY')).llm;
    await expect(mod.buildAnthropicClient(v1)).rejects.toThrow(/^llm.baseUrl must NOT include/);
  });

  it('reads the endpoint from the parsed base URL: host case, a fragment or query, a /v1 path', async () => {
    const { mod } = await resolveFrom('  provider: anthropic');
    const build = async (yaml: string) => mod.buildAnthropicClient((await resolveFrom(yaml)).llm);
    await expect(build('  provider: bedrock\n  baseUrl: https://Bedrock-Runtime.us-east-1.amazonaws.com/anthropic')).rejects.toThrow(/points at bedrock-runtime/);
    await expect(build('  provider: bedrock\n  inferenceProfile: us\n  baseUrl: https://BEDROCK-MANTLE.us-east-1.api.aws/anthropic')).rejects.toThrow(/points at Mantle/);
    for (const baseUrl of ['https://api.anthropic.com/v1#x', 'https://api.anthropic.com/V1/']) {
      await expect(build(`  provider: anthropic\n  baseUrl: "${baseUrl}"`), baseUrl).rejects.toThrow(/must NOT include the \/v1\/messages suffix/);
    }
    for (const baseUrl of ['https://api.anthropic.com#x', 'https://api.anthropic.com/?beta=1', 'https://api.anthropic.com?']) {
      await expect(build(`  provider: anthropic\n  baseUrl: "${baseUrl}"`), baseUrl).rejects.toThrow(/must not include a query or fragment/);
    }
    // Still fine: a trailing slash, a mixed-case host that agrees with the profile.
    for (const yaml of ['  provider: anthropic\n  baseUrl: https://api.anthropic.com/', '  provider: bedrock\n  inferenceProfile: us\n  baseUrl: https://Bedrock-Runtime.us-east-1.amazonaws.com/anthropic']) {
      expect(mod.providerConfigIssue((await resolveFrom(yaml)).llm), yaml).toBeNull();
    }
  });

  it('never logs or echoes the credentials a base URL may carry', async () => {
    // Saving refuses such a URL and a stored one reads without its credentials, so the
    // section is built by hand: this is the check behind both.
    async function resolveWithBaseUrl(llmYaml: string, baseUrl: string) {
      const { mod } = await resolveFrom(llmYaml);
      return { mod, llm: mod.resolveLlmProviderConfig({ ...configWith(llmYaml).org.llm!, baseUrl }, SINGLE_ORG_ID) };
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Refused before any client is built: fetch rejects a URL with credentials.
      const { mod, llm } = await resolveWithBaseUrl('  provider: anthropic', 'https://user:hunter2@api.anthropic.com');
      const err = await mod.buildAnthropicClient(llm).catch((e: Error) => e);
      expect(String(err)).toContain('must not contain a username or password');
      expect(String(err)).not.toContain('hunter2');
      expect(log.mock.calls.flat().join('\n')).not.toContain('hunter2');
    } finally {
      log.mockRestore();
    }
    for (const [yaml, baseUrl] of [
      ['  provider: anthropic', 'https://user:hunter2@api.anthropic.com/v1'],
      ['  provider: anthropic', 'https://api.anthropic.com/?key=hunter2'],
      ['  provider: bedrock', 'https://user:hunter2@bedrock-runtime.us-east-1.amazonaws.com/anthropic'],
      ['  provider: bedrock\n  inferenceProfile: us', 'https://user:hunter2@bedrock-mantle.us-east-1.api.aws/anthropic'],
    ]) {
      const { mod, llm } = await resolveWithBaseUrl(yaml, baseUrl);
      const issue = mod.providerConfigIssue(llm);
      expect(issue, yaml).not.toBeNull();
      expect(issue!.message, yaml).not.toContain('hunter2');
    }
  });

  it("refuses the other provider's endpoint when a client is built, as for an imported config", async () => {
    const { mod, llm } = await resolveFrom(`  provider: anthropic\n  baseUrl: ${RUNTIME_BEDROCK_URL}`);
    await expect(mod.buildAnthropicClient(llm)).rejects.toThrow('llm.baseUrl points at bedrock-runtime.us-east-1.amazonaws.com, a Bedrock endpoint, but llm.provider is anthropic');
    const bedrock = (await resolveFrom('  provider: bedrock\n  baseUrl: https://api.anthropic.com')).llm;
    await expect(mod.buildAnthropicClient(bedrock)).rejects.toThrow(/points at api\.anthropic\.com, the Anthropic API endpoint/);
  });

  it('gates Fable on the configured provider and its configured project, not the env', async () => {
    const models = '  models:\n    - id: claude-opus-5-5\n    - id: claude-fable-5\n';
    const fable = (llm: { models: { id: string }[] }) => llm.models.find((m) => m.id === 'claude-fable-5') as never;
    const { mod, llm } = await resolveFrom(`  provider: bedrock\n${models}`, { ANTHROPIC_WORKSPACE_ID: 'proj_env' });
    expect(mod.isModelAvailable(fable(llm), llm)).toBe(false);
    const pinned = (await resolveFrom(`  provider: bedrock\n${models}      workspaceId: proj_cfg\n`)).llm;
    expect(mod.isModelAvailable(fable(pinned), pinned)).toBe(true);
    const direct = (await resolveFrom(`  provider: anthropic\n${models}`, { LLM_PROVIDER: 'bedrock' })).llm;
    expect(mod.isModelAvailable(fable(direct), direct)).toBe(true);
    // FABLE_ENABLED is the env fallback's switch; a stored config has `enabled`.
    const off = (await resolveFrom(`  provider: anthropic\n${models}      enabled: false\n`, { FABLE_ENABLED: 'true' })).llm;
    expect(mod.isModelAvailable(fable(off), off)).toBe(false);
    const envOff = (await resolveFrom(`  provider: anthropic\n${models}`, { FABLE_ENABLED: 'false' })).llm;
    expect(mod.isModelAvailable(fable(envOff), envOff)).toBe(true);
  });

  it('pins each model to its configured project on Bedrock only', async () => {
    const yaml =
      '  provider: bedrock\n  models:\n    - id: claude-opus-5-5\n      workspaceId: proj_opus\n    - id: claude-fable-5\n      workspaceId: proj_fable\n';
    const { mod, llm } = await resolveFrom(yaml, { ANTHROPIC_WORKSPACE_ID: 'proj_env' });
    expect(mod.workspaceHeadersFor('claude-fable-5', llm)).toEqual({ 'anthropic-workspace-id': 'proj_fable' });
    expect(mod.workspaceHeadersFor('anthropic.claude-opus-5-5', llm)).toEqual({ 'anthropic-workspace-id': 'proj_opus' });
    // Not in the catalog: the default project.
    expect(mod.workspaceHeadersFor('claude-haiku-5-5', llm)).toEqual({});
    const direct = (await resolveFrom(yaml.replace('bedrock', 'anthropic'))).llm;
    expect(mod.workspaceHeadersFor('claude-fable-5', direct)).toEqual({});
  });

  it('refuses Fable on Bedrock without a configured project, naming the setting', async () => {
    const { mod, llm } = await resolveFrom('  provider: bedrock\n  models:\n    - id: claude-opus-5-5\n    - id: claude-fable-5\n', {
      ANTHROPIC_WORKSPACE_ID: 'proj_env',
    });
    expect(() => mod.workspaceHeadersFor('claude-fable-5', llm)).toThrow(/requires its llm\.models\[\]\.workspaceId/);
    // Even when it isn't in the catalog at all (an AGENT_MODEL or helper-model override).
    const bare = (await resolveFrom('  provider: bedrock')).llm;
    expect(() => mod.workspaceHeadersFor('claude-fable-5', bare)).toThrow(/claude-fable-5 on Bedrock requires/);
  });

  it('fails import of a non-AWS/Anthropic baseUrl that would get the env key', () => {
    expect(() => configWith('  provider: bedrock\n  baseUrl: https://proxy.example.com/anthropic')).toThrow(
      /llm\.apiKeyRef.*Must be set to a "secret:NAME" ref when baseUrl is not on api\.anthropic\.com/,
    );
    expect(() => configWith('  provider: anthropic\n  baseUrl: https://proxy.example.com\n  apiKeyRef: env:ANTHROPIC_API_KEY')).toThrow(
      /secret:NAME/,
    );
  });

  describe('bolt', () => {
    const BOLT = '  provider: bolt\n  apiKeyRef: secret:BOLT_API_TOKEN';

    it('defaults to bolt.new, standard for the helper models, and no structured outputs', async () => {
      const { mod, llm } = await resolveFrom(BOLT);
      expect(llm).toMatchObject({
        provider: 'bolt',
        baseURL: 'https://bolt.new/api/inference',
        inferenceProfile: undefined,
        apiKeyRef: 'secret:BOLT_API_TOKEN',
        source: 'org-config',
        fastModel: 'standard',
        judgeModel: 'standard',
      });
      // Tier aliases go out as they are.
      expect(mod.resolveModelId('max', llm)).toBe('max');
      expect(mod.supportsStructuredOutputs(llm)).toBe(false);
      expect(mod.workspaceHeadersFor('max', llm)).toEqual({});
      expect(mod.providerConfigIssue(llm)).toBeNull();
    });

    it('keeps configured helper models and a base URL override', async () => {
      const { llm } = await resolveFrom(`${BOLT}\n  baseUrl: https://bolt-staging.example.com/api/inference\n  fastModel: forge\n  judgeModel: max`);
      expect(llm).toMatchObject({ baseURL: 'https://bolt-staging.example.com/api/inference', fastModel: 'forge', judgeModel: 'max' });
    });

    it("refuses Anthropic's and Bedrock's endpoints, which would receive the Bolt token", async () => {
      const { mod, llm } = await resolveFrom(`${BOLT}\n  baseUrl: https://api.anthropic.com`);
      expect(mod.providerConfigIssue(llm)).toEqual({
        setting: 'baseUrl',
        message: 'llm.baseUrl points at api.anthropic.com, the Anthropic API endpoint, but llm.provider is bolt. Unset llm.baseUrl or point it at a bolt endpoint.',
      });
      const bedrock = (await resolveFrom(`${BOLT}\n  baseUrl: ${DEFAULT_BEDROCK_URL}`)).llm;
      expect(mod.providerConfigIssue(bedrock)?.message).toMatch(/a Bedrock endpoint, but llm\.provider is bolt/);
    });
  });

  // The region is interpolated into the hostname that receives the API key.
  it('rejects a region that is not an AWS region name', () => {
    for (const region of ['evil.example.com/x#', 'us-east-1.evil.com', 'US-EAST-1', 'useast1']) {
      expect(() => configWith(`  provider: bedrock\n  region: "${region}"`), region).toThrow();
    }
    for (const region of ['us-east-1', 'ap-southeast-2', 'us-gov-west-1', 'eu-central-2']) {
      expect(() => configWith(`  provider: bedrock\n  region: ${region}`), region).not.toThrow();
    }
  });

  describe('provider openai', () => {
    it('defaults to api.openai.com/v1 and OPENAI_API_KEY, sends model ids as configured, and has no structured outputs', async () => {
      const { mod, llm } = await resolveFrom('  provider: openai', { OPENAI_BASE_URL: 'https://env.example.com/v1' });
      expect(llm).toMatchObject({ provider: 'openai', baseURL: 'https://api.openai.com/v1', inferenceProfile: undefined, apiKeyRef: 'env:OPENAI_API_KEY', source: 'org-config' });
      expect(mod.resolveModelId('claude-opus-5-5', llm)).toBe('claude-opus-5-5');
      expect(mod.supportsStructuredOutputs(llm)).toBe(false);
      expect(mod.workspaceHeadersFor('claude-fable-5', llm)).toEqual({});
      expect(mod.providerConfigIssue(llm)).toBeNull();
    });

    it('defaults the helper models to the default model, not Claude ids', async () => {
      const { llm } = await resolveFrom('  provider: openai');
      expect(llm).toMatchObject({ defaultModel: 'claude-opus-5-5', fastModel: 'claude-opus-5-5', judgeModel: 'claude-opus-5-5' });
      const set = (await resolveFrom('  provider: openai\n  fastModel: small\n  judgeModel: judge')).llm;
      expect(set).toMatchObject({ fastModel: 'small', judgeModel: 'judge' });
    });

    it('takes a /v1 base URL but refuses the /chat/completions endpoint, a query and another provider\'s endpoint', async () => {
      const { mod } = await resolveFrom('  provider: openai');
      const issue = async (baseUrl: string) =>
        mod.providerConfigIssue((await resolveFrom(`  provider: openai\n  baseUrl: "${baseUrl}"\n  apiKeyRef: secret:K`)).llm)?.message ?? null;
      for (const ok of ['https://llm.acme.internal/v1', 'https://llm.acme.internal/v1/', 'https://api.openai.com/v1', 'https://gw.acme.com/openai']) {
        expect(await issue(ok), ok).toBeNull();
      }
      expect(await issue('https://llm.acme.internal/v1/chat/completions')).toMatch(/must NOT include the \/chat\/completions suffix/);
      expect(await issue('https://llm.acme.internal/v1?x=1')).toMatch(/query or fragment \(the SDK appends \/chat\/completions/);
      expect(await issue('https://api.anthropic.com')).toMatch(/points at api\.anthropic\.com, the Anthropic API endpoint, but llm\.provider is openai/);
      expect(await issue(RUNTIME_BEDROCK_URL)).toMatch(/a Bedrock endpoint, but llm\.provider is openai/);
      const anthropic = (await resolveFrom('  provider: anthropic\n  baseUrl: https://api.openai.com')).llm;
      expect(mod.providerConfigIssue(anthropic)?.message).toMatch(/the OpenAI API endpoint, but llm\.provider is anthropic/);
    });

    it('lets api.openai.com use an env key, and any other host only an org secret', () => {
      expect(() => configWith('  provider: openai\n  baseUrl: https://api.openai.com/v1\n  apiKeyRef: env:OPENAI_API_KEY')).not.toThrow();
      expect(() => configWith('  provider: openai\n  baseUrl: https://llm.acme.internal/v1')).toThrow(/Must be set to a "secret:NAME" ref/);
      expect(() => configWith('  provider: openai\n  baseUrl: https://llm.acme.internal/v1\n  apiKeyRef: secret:K')).not.toThrow();
    });

    it('builds the helper client and the agent provider on the Chat Completions endpoint', async () => {
      const { mod, llm } = await resolveFrom('  provider: openai', { OPENAI_API_KEY: 'sk-openai-env' });
      const client = await mod.buildAnthropicClient(llm);
      expect(client.apiKey).toBe('sk-openai-env');
      const provider = await mod.buildAnthropicProvider(llm, 'gpt-test');
      expect(provider.name).toBe('openai');
    });
  });
});

describe('env fallback, LLM_PROVIDER=openai', () => {
  it('reads the endpoint, key and the one model from OPENAI_*', async () => {
    const { llm, resolveModelId, supportsStructuredOutputs } = await loadWith({
      LLM_PROVIDER: 'openai',
      OPENAI_BASE_URL: 'https://llm.acme.internal/v1',
      OPENAI_API_KEY: 'sk-openai',
      OPENAI_MODEL: 'gpt-test',
    });
    expect(llm).toMatchObject({
      provider: 'openai',
      baseURL: 'https://llm.acme.internal/v1',
      apiKeyRef: 'env:OPENAI_API_KEY',
      source: 'env',
      defaultModel: 'gpt-test',
      fastModel: 'gpt-test',
      judgeModel: 'gpt-test',
      models: [{ id: 'gpt-test', label: 'gpt-test', adminOnly: false, enabled: true, workspaceId: undefined }],
    });
    expect(resolveModelId('gpt-test')).toBe('gpt-test');
    expect(supportsStructuredOutputs()).toBe(false);
  });

  it('defaults the base URL, and names the missing env vars', async () => {
    const blank = await loadWith({ LLM_PROVIDER: 'openai', OPENAI_BASE_URL: '', OPENAI_API_KEY: 'sk-openai' });
    expect(blank.llm.baseURL).toBe('https://api.openai.com/v1');
    await expect(blank.buildAnthropicClient()).rejects.toThrow('LLM_PROVIDER=openai needs OPENAI_MODEL: the model id to send to OPENAI_BASE_URL.');
    const keyless = await loadWith({ LLM_PROVIDER: 'openai', OPENAI_MODEL: 'gpt-test' });
    await expect(keyless.buildAnthropicClient()).rejects.toThrow('LLM_PROVIDER=openai but OPENAI_API_KEY is not set.');
  });
});

describe('provider openrouter', () => {
  const parse = (yaml: string) => resolveFromYaml(`llm:\n${yaml}\n  defaultModel: anthropic/claude-opus-5.5\n`);
  async function resolveFromYaml(orgYaml: string) {
    await loadWith({ OPENROUTER_API_KEY: 'sk-or-env' });
    const m = await import('./provider-config');
    return { m, llm: m.resolveLlmProviderConfig(parseOrgConfigFiles({ orgYaml }).org.llm, SINGLE_ORG_ID) };
  }

  it('defaults to openrouter.ai and OPENROUTER_API_KEY, which the deployment org may use there', async () => {
    const { m, llm } = await parse('  provider: openrouter');
    expect(llm).toMatchObject({ provider: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY', fastModel: 'anthropic/claude-opus-5.5', judgeModel: 'anthropic/claude-opus-5.5' });
    expect(m.resolveModelId('anthropic/claude-opus-5.5', llm)).toBe('anthropic/claude-opus-5.5');
    expect(m.supportsStructuredOutputs(llm)).toBe(false);
    expect(m.providerConfigIssue(llm)).toBeNull();
    expect((await m.buildAnthropicClient(llm)).apiKey).toBe('sk-or-env');
    expect((await m.buildAnthropicProvider(llm, 'anthropic/claude-opus-5.5')).name).toBe('openrouter');
  });

  it("refuses another provider's endpoint, and an off-host gateway without an org secret", async () => {
    const { m, llm } = await parse('  provider: openrouter\n  baseUrl: https://api.openai.com/v1\n  apiKeyRef: secret:K');
    expect(m.providerConfigIssue(llm)?.message).toMatch(/points at api\.openai\.com, the OpenAI API endpoint, but llm\.provider is openrouter/);
    const anthropic = (await parse('  provider: anthropic\n  baseUrl: https://openrouter.ai\n  apiKeyRef: secret:K')).llm;
    expect(m.providerConfigIssue(anthropic)?.message).toMatch(/the OpenRouter API endpoint, but llm\.provider is anthropic/);
    expect(() => parseOrgConfigFiles({ orgYaml: 'llm:\n  provider: openrouter\n  baseUrl: https://or.acme.com/api/v1\n  defaultModel: m\n' })).toThrow(/secret:NAME/);
  });
});

describe('env fallback, LLM_PROVIDER=openrouter', () => {
  it('reads the key and the one model from OPENROUTER_*', async () => {
    const { llm } = await loadWith({ LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or', OPENROUTER_MODEL: 'openai/gpt-6.2-sol' });
    expect(llm).toMatchObject({ provider: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', apiKeyRef: 'env:OPENROUTER_API_KEY', source: 'env', defaultModel: 'openai/gpt-6.2-sol', fastModel: 'openai/gpt-6.2-sol' });
  });

  it('names the missing env vars', async () => {
    const modelless = await loadWith({ LLM_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'sk-or' });
    await expect(modelless.buildAnthropicClient()).rejects.toThrow('LLM_PROVIDER=openrouter needs OPENROUTER_MODEL: the model id to send to OPENROUTER_BASE_URL.');
    const keyless = await loadWith({ LLM_PROVIDER: 'openrouter', OPENROUTER_MODEL: 'm' });
    await expect(keyless.buildAnthropicClient()).rejects.toThrow('LLM_PROVIDER=openrouter but OPENROUTER_API_KEY is not set. Set the OpenRouter API key.');
  });
});
