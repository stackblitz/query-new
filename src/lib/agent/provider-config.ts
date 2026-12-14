import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import { DEFAULT_BOLT_BASE_URL, FIRST_PARTY_LLM_HOSTS, firstPartyLlmProvider, isFirstPartyLlmHost, type LlmSection } from '@/lib/org-config/schema';
import { BOLT_HELPER_MODEL, BUILTIN_DEFAULT_MODEL, BUILTIN_FAST_MODEL, BUILTIN_JUDGE_MODEL, BUILTIN_MODELS, type ModelOption } from './models';
import { hostPolicyForOrg, usesDeploymentSettings } from '@/lib/orgs/platform';
import { hostGuard, TENANT_HOST_POLICY, type HostPolicy } from '@/lib/net/host-policy';
import { guardedFetch, type FetchLike } from '@/lib/net/guarded-fetch';
import { withOriginFetch } from '@/lib/net/scoped-fetch';
import type { Provider } from 'zidane';
import { classifyStreamError, maxTokensFieldFor, openAiCompatFetch, withMaxCompletionTokens, withStreamErrors } from './openai-compat-fetch';

/**
 * LLM provider selection for the agent runtime.
 *
 * `bedrock` routes Claude calls through the Amazon Bedrock Mantle endpoint
 * (`bedrock-mantle.<region>.api.aws/anthropic`), which speaks the standard
 * Anthropic Messages wire format and accepts a Bedrock API key sent as the
 * `x-api-key` header — so the stock `@anthropic-ai/sdk` client (and zidane's
 * `anthropic()` provider, which wraps it) works unmodified. `anthropic` uses the
 * direct Anthropic API.
 *
 * A Bedrock inference profile (e.g. `global`, `us`) moves Bedrock traffic off
 * Mantle's single-region pool onto the `bedrock-runtime` Messages endpoint with
 * cross-region inference-profile ids (`global.anthropic.<model>`). Same wire
 * format, same bearer token. No profile keeps in-region Mantle.
 *
 * `bolt` sends calls to Bolt's inference API (`bolt.new/api/inference`), which
 * is Anthropic Messages-compatible in front of Bolt's gateway: the same clients,
 * with the org's Bolt API token sent as `Authorization: Bearer` rather than
 * `x-api-key`, and a tier alias (`standard`, `max`, `forge`) as the model.
 *
 * `openai` sends every call to an OpenAI-compatible Chat Completions endpoint
 * (`<baseURL>/chat/completions`, Bearer key): agent runs through zidane's
 * `openaiCompat()` provider, the auxiliary SDK calls through an Anthropic client
 * whose fetch translates Messages to Chat Completions (`openai-compat-fetch.ts`).
 * Model ids are sent as configured; there is no Claude catalog to map onto.
 *
 * An org may set up several providers: the top-level `llm` fields are the
 * primary one, `llm.providers[]` adds more, and each catalog model names the
 * one that serves it (`llm.models[].provider`, unset = primary). Every
 * per-provider rule below runs on {@link endpointFor}'s single-provider view of
 * the model a call uses, so it applies per model. `llm.models[].fallbacks`
 * chains models to fail over to ({@link chainFor}).
 *
 * The provider is resolved per run / per call ({@link getLlmProviderConfig}):
 * the stored org config's `llm` section when there is one, else, for the
 * deployment's own org only, the deployment env (`LLM_PROVIDER`,
 * `BEDROCK_INFERENCE_PROFILE`, `BEDROCK_BASE_URL`, `AWS_BEARER_TOKEN_BEDROCK` /
 * `ANTHROPIC_API_KEY`, or `OPENAI_*` / `OPENROUTER_*` `_BASE_URL`, `_API_KEY`, `_MODEL`). Any other org without a section, or without an
 * `apiKeyRef` in it, has no LLM ({@link LlmNotConfiguredError}). The API key
 * itself is never part of the resolved config: it is read each time a client is
 * built, so a rotated key applies to the next run without a restart.
 *
 * The model catalog and the helper models resolve the same way and travel with
 * it, so a call reads its provider and its models from one snapshot.
 */
const VALID_PROVIDERS = ['anthropic', 'bedrock', 'bolt', 'openai', 'openrouter'] as const;

const DEFAULT_BEDROCK_REGION = 'us-east-1';

/**
 * The providers that speak OpenAI Chat Completions (`<baseURL>/chat/completions`,
 * Bearer key) rather than the Anthropic Messages API: their default endpoint
 * (zidane and the fetch shim append `/chat/completions`), the env vars of the
 * env fallback, and the zidane `openaiCompat()` settings for agent runs.
 */
const CHAT_COMPLETIONS = {
  openai: {
    baseURL: 'https://api.openai.com/v1',
    env: { baseUrl: 'OPENAI_BASE_URL', apiKey: 'OPENAI_API_KEY', model: 'OPENAI_MODEL' },
    keyHint: 'Set the API key of the OpenAI-compatible endpoint.',
    agent: { name: 'openai' },
  },
  openrouter: {
    baseURL: 'https://openrouter.ai/api/v1',
    env: { baseUrl: 'OPENROUTER_BASE_URL', apiKey: 'OPENROUTER_API_KEY', model: 'OPENROUTER_MODEL' },
    keyHint: 'Set the OpenRouter API key.',
    // As zidane's own openrouter() sets them: OpenRouter forwards cache_control
    // markers to the Anthropic and Gemini routes (others cache on their own),
    // and its reasoning_details must be echoed back across tool calls.
    agent: { name: 'openrouter', label: 'OpenRouter', cacheBreakpoints: true, supportsReasoning: true },
  },
} as const;

type ChatCompletionsProvider = keyof typeof CHAT_COMPLETIONS;

/** Whether `provider` speaks OpenAI Chat Completions (openai, openrouter) rather than the Messages API. */
export function isChatCompletionsProvider(provider: string): provider is ChatCompletionsProvider {
  return Object.hasOwn(CHAT_COMPLETIONS, provider);
}

/** Where one provider's requests go and with which key: the top-level `llm` fields or an `llm.providers[]` entry. */
export interface LlmEndpoint {
  provider: string;
  baseURL: string | undefined;
  inferenceProfile: string | undefined;
  apiKeyRef: string;
}

export interface LlmProviderConfig {
  /**
   * `anthropic`, `bedrock`, `bolt` or `openai`. A string, not the union: the env fallback passes
   * `LLM_PROVIDER` through as-is and it is validated when a client is built
   * (see {@link assertProviderConfig}), as it always was.
   */
  provider: string;
  /** API base URL without `/v1/messages` (`/chat/completions` on openai); undefined = the SDK default. */
  baseURL: string | undefined;
  /** Bedrock cross-region inference profile; undefined = in-region Mantle. Always undefined off Bedrock. */
  inferenceProfile: string | undefined;
  /** Where the API key comes from (`env:NAME` / `secret:NAME`). Named in errors; never the value. */
  apiKeyRef: string;
  /** `org-config`: the stored config's `llm` section. `env`: no stored config, or it has no `llm` section. */
  source: 'org-config' | 'env';
  /** Models users may select, in picker order. Always contains {@link defaultModel}. */
  models: LlmModel[];
  /** First-party id every run uses unless the user picks another. */
  defaultModel: string;
  /** First-party id for lightweight helper calls (classifier, memory, research, Slack summaries). */
  fastModel: string;
  /** First-party id for grading calls (time-saved judge, report summaries with instructions). */
  judgeModel: string;
  /** The org this config is for: whose secrets a `secret:` apiKeyRef resolves from, and whether the deployment env applies. */
  orgId: string;
  /** `llm.providers[]` by id. Unset = the top-level provider is the only one. */
  endpoints?: Readonly<Record<string, LlmEndpoint>>;
  /**
   * Set on {@link endpointFor}'s view of an `llm.providers[]` entry: its id. The
   * provider fields above are then that entry's; unset = the top-level provider's.
   */
  endpointId?: string;
  /** On a view: the config it was taken from, whose provider fields are the top-level ones. */
  root?: LlmProviderConfig;
}

/** One entry of the resolved catalog (`llm.models[]`). */
export interface LlmModel extends ModelOption {
  /** Only admins may select it. */
  adminOnly: boolean;
  /** Off = offered to no one. The default model runs regardless. */
  enabled: boolean;
  /** Bedrock project to pin it to (see {@link workspaceHeadersFor}). */
  workspaceId: string | undefined;
  /** Model id sent to the provider. Unset = `id`. */
  model?: string;
  /** The `llm.providers[].id` that serves it. Unset = the top-level provider. */
  provider?: string;
  /** Catalog ids to fail over to, in order (see {@link chainFor}). */
  fallbacks?: readonly string[];
}

function isBedrock(llm: LlmProviderConfig): boolean {
  return llm.provider === 'bedrock';
}

function isOpenAi(llm: LlmProviderConfig): boolean {
  return isChatCompletionsProvider(llm.provider);
}

// The Chat Completions settings of `llm`'s provider; only for one isOpenAi() accepts.
function chatSpec(llm: LlmProviderConfig) {
  return CHAT_COMPLETIONS[llm.provider as ChatCompletionsProvider];
}

// Bolt takes its API token as `Authorization: Bearer`; the others take `x-api-key`
// (openai's Bearer header is set by its own clients, see buildAnthropicClient).
function usesBearerAuth(llm: LlmProviderConfig): boolean {
  return llm.provider === 'bolt';
}

// The SDK appends `/v1/messages`, so this must NOT include that path.
function defaultBedrockBaseUrl(region: string, inferenceProfile: string | undefined): string {
  return inferenceProfile
    ? `https://bedrock-runtime.${region}.amazonaws.com/anthropic`
    : `https://bedrock-mantle.${region}.api.aws/anthropic`;
}

/**
 * The host policy requests to llm.baseUrl go through, or null when
 * none applies: the env fallback's endpoint is the operator's, and the
 * first-party ones (api.anthropic.com, bedrock-runtime / bedrock-mantle,
 * bolt.new) are no admin's pick and may resolve privately on purpose (an AWS
 * VPC endpoint answers Bedrock's names with private addresses).
 */
function llmHostPolicy(llm: LlmProviderConfig): HostPolicy | null {
  if (llm.source !== 'org-config' || !llm.baseURL || !URL.canParse(llm.baseURL)) return null;
  if (isFirstPartyLlmHost(llm.baseURL) || new URL(llm.baseURL).hostname === new URL(DEFAULT_BOLT_BASE_URL).hostname) return null;
  return hostPolicyForOrg(llm.orgId);
}

// The deployment org's key when its section names none. No other org has a default key.
function defaultApiKeyRef(provider: string): string {
  if (provider === 'bedrock') return 'env:AWS_BEARER_TOKEN_BEDROCK';
  if (isChatCompletionsProvider(provider)) return `env:${CHAT_COMPLETIONS[provider].env.apiKey}`;
  return 'env:ANTHROPIC_API_KEY';
}

/** Where an org without an LLM sets one up; named by {@link LlmNotConfiguredError}. */
export const LLM_SETTINGS_HINT =
  'An admin can set one up in Settings → Admin → LLM, with its API key saved as an org secret in Settings → Admin → Secrets.';

/**
 * An org other than the deployment's own has no LLM: no `llm` section, or one
 * without an `apiKeyRef`. Only the deployment's org may use the deployment's
 * env and key (src/lib/orgs/platform.ts), so every LLM feature of this org
 * fails closed with this until an admin sets one up. The message is safe to
 * show users: it names the settings page, nothing else.
 */
export class LlmNotConfiguredError extends Error {
  constructor() {
    super(`No LLM is set up for this organization. ${LLM_SETTINGS_HINT}`);
    this.name = 'LlmNotConfiguredError';
  }
}

/** Whether `orgId` has an LLM it may use with this stored section: the deployment org always (its env), any other one only with a saved key. */
export function hasUsableLlm(orgId: string, llm: LlmSection | undefined): boolean {
  return usesDeploymentSettings(orgId) || Boolean(llm?.apiKeyRef);
}

type LlmModels = Pick<LlmProviderConfig, 'models' | 'defaultModel' | 'fastModel' | 'judgeModel'>;

// A stored section's models. No `models` list = only the default, open to everyone.
// The built-in helper models are Claude ids: Bolt takes tier aliases instead, and
// an OpenAI-compatible endpoint serves neither, so there the helpers default to
// the default model.
function configuredModels(llm: LlmSection): LlmModels {
  const models: LlmModel[] =
    llm.models.length > 0
      ? llm.models.map((m) => ({
          id: m.id,
          label: m.label ?? m.id,
          description: m.description,
          adminOnly: m.adminOnly,
          enabled: m.enabled,
          workspaceId: m.workspaceId,
          ...(m.model !== undefined && { model: m.model }),
          ...(m.provider !== undefined && { provider: m.provider }),
          ...(m.fallbacks !== undefined && { fallbacks: m.fallbacks }),
        }))
      : [{ id: llm.defaultModel, label: llm.defaultModel, adminOnly: false, enabled: true, workspaceId: undefined }];
  const helper = llm.provider === 'bolt' ? BOLT_HELPER_MODEL : isChatCompletionsProvider(llm.provider) ? llm.defaultModel : undefined;
  return {
    models,
    defaultModel: llm.defaultModel,
    fastModel: llm.fastModel ?? helper ?? BUILTIN_FAST_MODEL,
    judgeModel: llm.judgeModel ?? helper ?? BUILTIN_JUDGE_MODEL,
  };
}

// The env fallback's models, as before org config: the built-in catalog, every
// model but the default admin-only, Fable's kill switch (FABLE_ENABLED=false)
// and Bedrock project (ANTHROPIC_WORKSPACE_ID) from env.
function envModels(): LlmModels {
  const models = BUILTIN_MODELS.map((m): LlmModel => {
    const fable = m.id === 'claude-fable-5';
    return {
      ...m,
      adminOnly: m.id !== BUILTIN_DEFAULT_MODEL,
      enabled: !(fable && process.env.FABLE_ENABLED === 'false'),
      workspaceId: fable ? process.env.ANTHROPIC_WORKSPACE_ID || undefined : undefined,
    };
  });
  return { models, defaultModel: BUILTIN_DEFAULT_MODEL, fastModel: BUILTIN_FAST_MODEL, judgeModel: BUILTIN_JUDGE_MODEL };
}

// The env fallback's models on a Chat Completions provider: the one model its
// env var (OPENAI_MODEL, OPENROUTER_MODEL) names, for runs and helpers alike.
// Unset, defaultModel is '' and providerConfigIssue refuses it.
function envOpenAiModels(modelVar: string): LlmModels {
  const id = process.env[modelVar] || '';
  return {
    models: [{ id, label: id, adminOnly: false, enabled: true, workspaceId: undefined }],
    defaultModel: id,
    fastModel: id,
    judgeModel: id,
  };
}

/**
 * The provider config for a stored `llm` section, or — with none (`llm`
 * undefined) — from the deployment env exactly as before org config existed. Pure apart from reading process.env; see
 * {@link getLlmProviderConfig} for the stored-config lookup, which refuses the
 * env (and the default key) to every org but the deployment's.
 */
// A stored provider's endpoint: the top-level `llm` fields or an `llm.providers[]` entry.
function storedEndpoint(e: Pick<LlmSection, 'provider' | 'apiKeyRef' | 'region' | 'baseUrl' | 'inferenceProfile'>): LlmEndpoint {
  const bedrock = e.provider === 'bedrock';
  const inferenceProfile = bedrock ? e.inferenceProfile : undefined;
  // Explicit api.anthropic.com rather than undefined: undefined lets the SDK
  // read ANTHROPIC_BASE_URL from the env, and a stored config is the one
  // source of truth for where the key is sent.
  const defaultBaseUrl = bedrock
    ? defaultBedrockBaseUrl(e.region ?? DEFAULT_BEDROCK_REGION, inferenceProfile)
    : e.provider === 'bolt'
      ? DEFAULT_BOLT_BASE_URL
      : isChatCompletionsProvider(e.provider)
        ? CHAT_COMPLETIONS[e.provider].baseURL
        : 'https://api.anthropic.com';
  return { provider: e.provider, baseURL: e.baseUrl ?? defaultBaseUrl, inferenceProfile, apiKeyRef: e.apiKeyRef ?? defaultApiKeyRef(e.provider) };
}

export function resolveLlmProviderConfig(llm: LlmSection | undefined, orgId: string): LlmProviderConfig {
  if (llm) {
    return {
      ...storedEndpoint(llm),
      source: 'org-config',
      ...configuredModels(llm),
      orgId,
      ...(llm.providers?.length && { endpoints: Object.fromEntries(llm.providers.map((p) => [p.id, storedEndpoint(p)])) }),
    };
  }

  const provider = process.env.LLM_PROVIDER ?? 'anthropic';
  if (isChatCompletionsProvider(provider)) {
    const spec = CHAT_COMPLETIONS[provider];
    // `||` so an empty `OPENAI_BASE_URL=` in an env file means unset.
    const baseURL = process.env[spec.env.baseUrl] || spec.baseURL;
    return { provider, baseURL, inferenceProfile: undefined, apiKeyRef: defaultApiKeyRef(provider), source: 'env', ...envOpenAiModels(spec.env.model), orgId };
  }
  if (provider !== 'bedrock') {
    return { provider, baseURL: undefined, inferenceProfile: undefined, apiKeyRef: defaultApiKeyRef(provider), source: 'env', ...envModels(), orgId };
  }
  // Cross-region inference profile. Mantle only serves in-region (us-east-1) and
  // on 2026-09-28 returned 529 Overloaded for every opus-5-5 request while
  // `global.anthropic.claude-opus-5-5` on bedrock-runtime served fine — the
  // global profile draws from every region's capacity. `||` so an empty
  // `BEDROCK_INFERENCE_PROFILE=` in an env file means unset.
  const inferenceProfile = process.env.BEDROCK_INFERENCE_PROFILE || undefined;
  // Defaults to the us-east-1 endpoint of whichever service the profile setting
  // implies. `||` (not `??`) so an empty `BEDROCK_BASE_URL=` (as in
  // .env.local.example) falls back to the default rather than sending "" to the SDK.
  const baseURL = process.env.BEDROCK_BASE_URL || defaultBedrockBaseUrl(DEFAULT_BEDROCK_REGION, inferenceProfile);
  return { provider, baseURL, inferenceProfile, apiKeyRef: defaultApiKeyRef(provider), source: 'env', ...envModels(), orgId };
}

/**
 * The provider config for this run or call: the stored org config's `llm`
 * section (validated on its own, so an invalid semantic.yaml or other section
 * can't stop every LLM call), else env (see {@link resolveLlmProviderConfig})
 * for the deployment's own org. Throws {@link LlmNotConfiguredError} for any
 * other org without a section or without an `apiKeyRef`: it never gets the
 * env config or the default key. Cheap — the org config is cached per process
 * and invalidated on save — so call it per run / per call rather than holding
 * the result across runs.
 */
export async function getLlmProviderConfig(
  // Required: a missing org must not fall back to the deployment's (whose env
  // it would read). The eval harness and pack eval cases pass SINGLE_ORG_ID.
  orgId: string,
): Promise<LlmProviderConfig> {
  // Imported lazily so this module stays loadable without a database (it is
  // imported for resolveModelId/types from many places).
  const { getOrgLlmSection } = await import('@/lib/org-config/current');
  const llm = await getOrgLlmSection(orgId);
  if (!hasUsableLlm(orgId, llm)) throw new LlmNotConfiguredError();
  return resolveLlmProviderConfig(llm, orgId);
}

/**
 * {@link getLlmProviderConfig}, or null when it can't be resolved (an invalid
 * stored `llm` section, a database error). For callers that only use it to
 * narrow a choice, such as Fable availability or spend pricing, so they don't
 * fail the request. The run itself still resolves it inside its try and records
 * the real error.
 */
export async function tryGetLlmProviderConfig(orgId: string): Promise<LlmProviderConfig | null> {
  try {
    return await getLlmProviderConfig(orgId);
  } catch (err) {
    // An org with no LLM set up is a state, not a failure worth a line per request.
    if (!(err instanceof LlmNotConfiguredError)) console.warn(`[provider] LLM provider config unavailable: ${(err as Error).message}`);
    return null;
  }
}

/** The catalog entry `modelId` names exactly, if any: the one whose provider and sent id apply to it. */
function catalogEntry(modelId: string, llm: LlmProviderConfig): LlmModel | undefined {
  return llm.models.find((m) => m.id === modelId);
}

/**
 * The single-provider view of `llm` for a call to `modelId`: its catalog
 * entry's `llm.providers[]` endpoint, or the top-level provider for a model
 * without one or outside the catalog (a fastModel / judgeModel / AGENT_MODEL
 * id). Every per-provider rule (endpoint checks, key, capabilities, id
 * rewriting, projects) reads the view, so it applies to the model's own provider.
 */
export function endpointFor(modelId: string, llm: LlmProviderConfig): LlmProviderConfig {
  return viewOf(catalogEntry(modelId, llm.root ?? llm)?.provider, llm);
}

// The view of llm.providers[] entry `id`; undefined = the top-level provider.
function viewOf(id: string | undefined, llm: LlmProviderConfig): LlmProviderConfig {
  const root = llm.root ?? llm;
  if (id === undefined) return root;
  const endpoint = root.endpoints?.[id];
  // The schema refuses a model naming a provider that doesn't exist.
  if (!endpoint) throw new Error(`llm.models[].provider names "${id}", which is not an llm.providers[].id.`);
  return { ...root, ...endpoint, endpointId: id, root };
}

/** Every provider `llm` sets up: the top-level one first, then each `llm.providers[]` entry. */
export function allEndpoints(llm: LlmProviderConfig): LlmProviderConfig[] {
  const root = llm.root ?? llm;
  return [root, ...Object.entries(root.endpoints ?? {}).map(([id, endpoint]) => ({ ...root, ...endpoint, endpointId: id, root }))];
}

/** The model id sent for catalog id `modelId`: its entry's `model`, else the id itself. */
function wireModelId(modelId: string, llm: LlmProviderConfig): string {
  return catalogEntry(modelId, llm.root ?? llm)?.model ?? modelId;
}

/**
 * The catalog ids a call to `modelId` may run on, in order: the model itself,
 * then its `llm.models[].fallbacks` that can be served (see
 * {@link isModelAvailable}; a fallback switched off still serves, as the default
 * model does). A model outside the catalog has no fallbacks.
 */
export function chainFor(modelId: string, llm: LlmProviderConfig): string[] {
  const root = llm.root ?? llm;
  const fallbacks = (catalogEntry(modelId, root)?.fallbacks ?? []).filter((id) => {
    const entry = catalogEntry(id, root);
    return entry !== undefined && isModelAvailable({ ...entry, enabled: true }, root);
  });
  return [modelId, ...fallbacks];
}

// Model-id prefix Bedrock expects: `anthropic.` on Mantle, `<profile>.anthropic.`
// on bedrock-runtime. Runtime rejects the bare form ("on-demand throughput isn't
// supported"); Mantle 404s the profiled form.
function bedrockModelPrefix(llm: LlmProviderConfig): string {
  return llm.inferenceProfile ? `${llm.inferenceProfile}.anthropic.` : 'anthropic.';
}

/** What a provider's endpoint accepts, beyond the shared Messages wire format. */
interface ProviderCapabilities {
  /** Accepts structured outputs (`output_config.format`); see {@link supportsStructuredOutputs}. */
  structuredOutputs: boolean;
  /** Routes a request to a project (workspace) via the `anthropic-workspace-id` header. */
  workspaces: boolean;
  /** Models that may only run under a project here; unavailable without `llm.models[].workspaceId`. */
  workspaceRequired: readonly string[];
  /** Models the provider doesn't serve → the substitute that serves requests for them. */
  modelSubstitutions: Readonly<Record<string, string>>;
}

// Every provider difference that depends on a model or a request field, in one
// place. Wire-format details (Bedrock id prefixes and suffixes, endpoints) stay
// with the code that builds them below.
const PROVIDER_CAPABILITIES = {
  anthropic: {
    structuredOutputs: true,
    // Workspaces on the direct API are scoped by the API key, not a header.
    workspaces: false,
    workspaceRequired: [],
    modelSubstitutions: {},
  },
  bedrock: {
    // The Mantle gateway rejects `output_config.format` (see supportsStructuredOutputs).
    structuredOutputs: false,
    workspaces: true,
    // Fable 5 requires 30-day data retention, which a Bedrock project set up
    // for it guarantees and the default project need not (a dedicated project
    // also keeps query.new's Fable inference apart from the account's other
    // Bedrock traffic), so it never runs under the default one.
    workspaceRequired: ['claude-fable-5'],
    // Absent from the Bedrock catalog: Bedrock has no Sonnet (4.5/4.6 both
    // 404); Opus 4.8 is the chosen stand-in for the lightweight aux calls
    // (classifier, judge, Slack summary).
    modelSubstitutions: {
      'claude-sonnet-4-6': 'claude-opus-4-8',
      'claude-sonnet-4-5': 'claude-opus-4-8',
    },
  },
  bolt: {
    // Unverified: Bolt's gateway routes to several upstreams, Bedrock among
    // them, which rejects it. The fallback is the production path anyway.
    structuredOutputs: false,
    workspaces: false,
    workspaceRequired: [],
    // Its tier aliases are the only ids it takes; nothing to rewrite.
    modelSubstitutions: {},
  },
  openai: {
    // OpenAI-compatible servers differ on `response_format: json_schema` (many
    // ignore or reject it), so JSON calls use the prompt-driven path, as on Bedrock.
    structuredOutputs: false,
    workspaces: false,
    workspaceRequired: [],
    modelSubstitutions: {},
  },
  openrouter: {
    // Whether response_format reaches the model depends on the route OpenRouter
    // picks; the prompt-driven path works on all of them.
    structuredOutputs: false,
    workspaces: false,
    workspaceRequired: [],
    // Its own model slugs (anthropic/claude-opus-5.5); nothing to rewrite.
    modelSubstitutions: {},
  },
} as const satisfies Record<(typeof VALID_PROVIDERS)[number], ProviderCapabilities>;

// An invalid provider gets the direct API's, and fails when a client is built.
function capabilities(provider: string): ProviderCapabilities {
  return Object.hasOwn(PROVIDER_CAPABILITIES, provider) ? PROVIDER_CAPABILITIES[provider as keyof typeof PROVIDER_CAPABILITIES] : PROVIDER_CAPABILITIES.anthropic;
}

// Bedrock Projects exist on Mantle only: bedrock-runtime (an inference profile)
// has none and ignores the header, so a model that requires a project can't be
// served there (#247 disabled Fable in prod for this reason).
function routesWorkspaces(llm: LlmProviderConfig): boolean {
  return capabilities(llm.provider).workspaces && !llm.inferenceProfile;
}

// What errors call each setting: the env var in the env fallback (unchanged
// messages), the org.yaml key when the config came from org config, under its
// llm.providers[] entry on a view of one.
function settingNames(llm: LlmProviderConfig) {
  if (llm.source === 'env') {
    return { provider: 'LLM_PROVIDER', baseUrl: isOpenAi(llm) ? chatSpec(llm).env.baseUrl : 'BEDROCK_BASE_URL', profile: 'BEDROCK_INFERENCE_PROFILE', apiKeyRef: 'llm.apiKeyRef' };
  }
  const at = llm.endpointId === undefined ? 'llm' : `llm.providers[${llm.endpointId}]`;
  return { provider: `${at}.provider`, baseUrl: `${at}.baseUrl`, profile: `${at}.inferenceProfile`, apiKeyRef: `${at}.apiKeyRef` };
}

/**
 * `url` fit for a log line or an error message: origin and path only. A base
 * URL may carry credentials in its userinfo (`https://user:pass@host`), query
 * or fragment, and these messages reach logs and API responses.
 */
function displayUrl(url: string): string {
  if (!URL.canParse(url)) return '(not a URL)';
  const { origin, pathname } = new URL(url);
  return pathname === '/' ? origin : `${origin}${pathname}`;
}

/** A provider config every client build would refuse: the `llm` setting at fault and why. */
export interface ProviderConfigIssue {
  setting: 'provider' | 'baseUrl' | 'inferenceProfile';
  message: string;
  /** The llm.providers[].id at fault; unset = the top-level provider. */
  endpointId?: string;
}

/**
 * Why a client can't be built for `llm`, or null. The check behind
 * {@link assertProviderConfig}, exported so a settings save can refuse what
 * every run would.
 */
export function providerConfigIssue(llm: LlmProviderConfig): ProviderConfigIssue | null {
  const n = settingNames(llm);
  const { provider, baseURL, inferenceProfile } = llm;
  if (!VALID_PROVIDERS.includes(provider as (typeof VALID_PROVIDERS)[number])) {
    return { setting: 'provider', message: `Invalid ${n.provider}="${provider}". Expected one of: ${VALID_PROVIDERS.join(', ')}.` };
  }
  // Bolt's key is an org secret, which the env fallback has none of.
  if (provider === 'bolt' && llm.source === 'env') {
    return { setting: 'provider', message: 'LLM_PROVIDER=bolt is not supported: Bolt needs an API token saved as an org secret. Set it up in Settings → Admin → LLM.' };
  }
  // A stored section always has a defaultModel; the env fallback takes it from OPENAI_MODEL.
  if (isOpenAi(llm) && !llm.defaultModel) {
    return { setting: 'provider', message: `${n.provider}=${provider} needs ${chatSpec(llm).env.model}: the model id to send to ${n.baseUrl}.` };
  }
  if (!baseURL) return null;
  // Checked on the parsed URL, as the SDK and the host checks read it, not on
  // the string: `https://Bedrock-Runtime...` is bedrock-runtime, and
  // `https://api.anthropic.com/v1#x` has the path /v1.
  if (!URL.canParse(baseURL)) {
    // Not echoed: it may be a pasted secret.
    return { setting: 'baseUrl', message: `${n.baseUrl} is not a URL.` };
  }
  const url = new URL(baseURL);
  const host = url.hostname.toLowerCase();
  // fetch refuses a URL with credentials in it, so every request would fail.
  if (url.username || url.password) {
    return { setting: 'baseUrl', message: `${n.baseUrl} must not contain a username or password; set the key as the API key instead.` };
  }
  // OpenAI-compatible base URLs end in `/v1` (zidane and the shim append
  // `/chat/completions`), so only the full endpoint path is refused there.
  if (isOpenAi(llm) && /\/chat\/completions\/?$/i.test(url.pathname)) {
    return {
      setting: 'baseUrl',
      message: `${n.baseUrl} must NOT include the /chat/completions suffix (it is appended). Got: ${displayUrl(baseURL)}`,
    };
  }
  // The SDK appends `/v1/messages` itself; a baseURL that already ends in `/v1`
  // or `/v1/messages` produces a silent 404 (`.../v1/messages/v1/messages`).
  if (!isOpenAi(llm) && /\/v1(\/messages)?\/?$/i.test(url.pathname)) {
    return {
      setting: 'baseUrl',
      message: `${n.baseUrl} must NOT include the /v1/messages suffix (the SDK appends it). ` + `Got: ${displayUrl(baseURL)}`,
    };
  }
  // The SDK appends `/v1/messages` (zidane `/chat/completions`) to the string:
  // after a query or fragment it lands there, not in the path, so every request
  // goes to the bare path.
  if (/[?#]/.test(baseURL)) {
    return {
      setting: 'baseUrl',
      message: `${n.baseUrl} must not include a query or fragment (the SDK appends ${isOpenAi(llm) ? '/chat/completions' : '/v1/messages'} to it).`,
    };
  }
  // Another provider's own endpoint never works: it rejects this provider's
  // model ids, and it would receive this provider's key (on Bedrock the
  // deployment's AWS token, sent to Anthropic as x-api-key; on Bolt the org's
  // Bolt token).
  const endpointProvider = firstPartyLlmProvider(baseURL);
  if (endpointProvider && endpointProvider !== provider) {
    return {
      setting: 'baseUrl',
      message:
        `${n.baseUrl} points at ${host}, ${{ bedrock: 'a Bedrock', openai: 'the OpenAI API', openrouter: 'the OpenRouter API', anthropic: 'the Anthropic API' }[endpointProvider]} endpoint, ` +
        `but ${n.provider} is ${provider}. Unset ${n.baseUrl} or point it at a ${provider} endpoint.`,
    };
  }
  if (!isBedrock(llm)) return null;
  if (inferenceProfile && !/^[a-z]{2,8}$/.test(inferenceProfile)) {
    return {
      setting: 'inferenceProfile',
      message: `Invalid ${n.profile}="${inferenceProfile}". ` + `Expected a Bedrock geo/global profile such as "global" or "us".`,
    };
  }
  // The profile and the endpoint must agree: Mantle 404s `global.anthropic.*`
  // ids, and bedrock-runtime rejects bare `anthropic.*` ids. Catch a
  // half-updated config here rather than as a 4xx on every request.
  if (inferenceProfile && /(?:^|\.)bedrock-mantle\./.test(host)) {
    return {
      setting: 'inferenceProfile',
      message:
        `${n.profile}=${inferenceProfile} needs the bedrock-runtime ` +
        `endpoint, but ${n.baseUrl} points at Mantle: ${displayUrl(baseURL)}. ` +
        `Unset ${n.baseUrl} (defaults to bedrock-runtime) or the profile.`,
    };
  }
  if (!inferenceProfile && /(?:^|\.)bedrock-runtime\./.test(host)) {
    return {
      setting: 'baseUrl',
      message:
        `${n.baseUrl} points at bedrock-runtime (${displayUrl(baseURL)}), which only ` +
        `serves inference-profile ids. Set ${n.profile} (e.g. global) ` +
        `or point ${n.baseUrl} at Mantle.`,
    };
  }
  return null;
}

// Validate provider config. Called at client-build time (not module load) so
// that importing this module for `resolveModelId`/types — e.g. from the
// widely-imported mcp-server — never throws; misconfiguration surfaces at the
// first client build with a clear, local stack instead of an opaque import-time
// failure across unrelated routes.
function assertProviderConfig(llm: LlmProviderConfig) {
  const issue = providerConfigIssue(llm);
  if (issue) throw new Error(issue.message);
}

/** {@link providerConfigIssue} for every provider `llm` sets up, each issue naming its llm.providers[] entry. */
export function providerConfigIssues(llm: LlmProviderConfig): ProviderConfigIssue[] {
  return allEndpoints(llm).flatMap((view) => {
    const issue = providerConfigIssue(view);
    return issue ? [{ ...issue, ...(view.endpointId !== undefined && { endpointId: view.endpointId }) }] : [];
  });
}

// bedrock-runtime inference-profile ids are not uniform across the catalog:
// `global.anthropic.claude-opus-5-5` and `...claude-opus-4-8` are bare, but
// haiku-4-5 only resolves as the dated, versioned
// `...claude-haiku-4-5-20251001-v1:0` (bare and `-v1:0`-only forms both 400).
// Verified live 2026-09-28. Mantle takes the bare form for all of them.
// haiku-5-5 is assumed bare like opus-5-5 (Anthropic documents
// `anthropic.claude-haiku-5-5`); not yet verified against bedrock-runtime.
const RUNTIME_MODEL_SUFFIXES: Record<string, string> = {
  'claude-haiku-4-5': '-20251001-v1:0',
};

/**
 * Strip a model id back to its bare first-party form: no dated snapshot suffix
 * (`-20251001`), no runtime version (`-v1:0`), no `anthropic.` /
 * `<profile>.anthropic.` Bedrock prefix. Idempotent, so it is safe to call on
 * an already-resolved id.
 */
function bareModelId(modelId: string): string {
  const undated = modelId.replace(/-v\d+:\d+$/, '').replace(/-\d{8}$/, '');
  return undated.replace(/^(?:[a-z]{2,8}\.)?anthropic\./, '');
}

/**
 * Translate a first-party model id to its Bedrock equivalent: strip any dated
 * snapshot suffix (`-20251001`), substitute models absent from the Bedrock
 * catalog (see {@link PROVIDER_CAPABILITIES}), and apply the provider
 * prefix for the endpoint (see {@link bedrockModelPrefix}) plus any
 * runtime-only suffix (see {@link RUNTIME_MODEL_SUFFIXES}). Bedrock rejects
 * bare and dated ids — e.g. `claude-opus-4-8` and `claude-haiku-4-5-20251001`
 * both 404; `anthropic.claude-opus-4-8` resolves. No-op when not on Bedrock.
 */
export function resolveModelId(modelId: string, llm: LlmProviderConfig): string {
  // The catalog entry's sent id, rewritten for the provider that serves it.
  const view = endpointFor(modelId, llm);
  const wire = wireModelId(modelId, llm);
  if (!isBedrock(view)) return wire;
  let bare = bareModelId(wire);
  const sub = capabilities(view.provider).modelSubstitutions[bare];
  if (sub) {
    logSubstitution(bare, sub, view);
    bare = sub;
  }
  const suffix = view.inferenceProfile ? (RUNTIME_MODEL_SUFFIXES[bare] ?? '') : '';
  return `${bedrockModelPrefix(view)}${bare}${suffix}`;
}

/**
 * The bare first-party id of the model that actually serves `modelId` on the
 * active provider. Usage rows record the id a caller asked for, so on Bedrock a
 * recorded `claude-sonnet-4-6` was served (and billed) as `claude-opus-4-8`;
 * pricing has to follow the substitution. `bedrock`: whether the provider
 * that served it is Bedrock.
 */
export function servedModelId(modelId: string, bedrock: boolean): string {
  const bare = bareModelId(modelId);
  return capabilities(bedrock ? 'bedrock' : 'anthropic').modelSubstitutions[bare] ?? bare;
}

/**
 * Whether a usage row recorded for `recordedModel` was served by Bedrock, for
 * pricing (see {@link servedModelId}): a Bedrock id (`anthropic.` or
 * `<profile>.anthropic.`) always was; otherwise the provider `llm` sends that
 * model to, found by catalog id or by its sent id.
 */
export function servedByBedrock(recordedModel: string, llm: LlmProviderConfig): boolean {
  if (/^(?:[a-z]{2,8}\.)?anthropic\./.test(recordedModel)) return true;
  // Unambiguous before the `elsewhere` check: the org config schema refuses a
  // catalog id equal to the `model` another entry sends unprefixed (any provider
  // but Bedrock), so an exact match is that entry (a helper call records its
  // catalog id), never another entry's turn.
  const exact = catalogEntry(recordedModel, llm);
  if (exact) return endpointFor(exact.id, llm).provider === 'bedrock';
  // An agent turn records the id it sent, and Bedrock's always carry the prefix
  // above, so an unprefixed id another provider's entry sends was served there.
  // A Bedrock entry sending the same bare id (a primary alias included) can't claim it.
  const bare = bareModelId(recordedModel);
  const elsewhere = llm.models.some((m) => m.provider !== undefined && bareModelId(m.model ?? m.id) === bare && viewOf(m.provider, llm).provider !== 'bedrock');
  // Otherwise it ran on the primary: a bare-id match (catalogEntryFor) is a primary entry too.
  return !elsewhere && endpointFor(recordedModel, llm).provider === 'bedrock';
}

/**
 * Whether the active provider accepts structured outputs
 * (`output_config.format`, json_schema).
 *
 * False on Bedrock. The Mantle gateway validates the request body against its
 * own schema, and that schema's `output_config` has no `format` member, so the
 * field is rejected before the model is ever reached:
 *
 *   400 invalid_request_error
 *   output_config.format: Extra inputs are not permitted
 *
 * This is a property of the *endpoint*, not the model — the same request with
 * the same `claude-haiku-4-5` succeeds against api.anthropic.com. So it is
 * keyed off the provider rather than off a model id; a Bedrock-only
 * substitution or a CLASSIFIER_MODEL override can't accidentally re-enable it.
 *
 * Callers must have a working non-structured path, not just a narrower one:
 * production runs on Bedrock, so the fallback *is* the production path. See
 * `structured-output.ts`.
 *
 * With `modelId`, the providers of the model's whole failover chain
 * ({@link chainFor}) must accept it: the prompt is written once, so a call
 * that fails over to a provider without it must already carry the JSON rule.
 * Without, the top-level provider's.
 */
export function supportsStructuredOutputs(llm: LlmProviderConfig, modelId?: string): boolean {
  if (modelId === undefined) return capabilities(llm.provider).structuredOutputs;
  return chainFor(modelId, llm).every((id) => capabilities(endpointFor(id, llm).provider).structuredOutputs);
}

/**
 * The `thinking` fragment that keeps a short aux call (classifier, memory,
 * Slack summaries, judges) thinking-free, or nothing when the model needs no
 * help. Spread into the `messages.create` params.
 *
 * Claude Haiku 5.5 runs adaptive thinking when `thinking` is omitted, where
 * Haiku 4.5 did not think at all. These calls size `max_tokens` for the answer
 * alone (300-2000) and some sit under tight timeouts (the classifier has 4s),
 * so default thinking would truncate them into `stop_reason: max_tokens` and
 * slow them down. `{type: 'disabled'}` reproduces the Haiku 4.5 behaviour and
 * Haiku 5.5 accepts it at its default effort (it only 400s at xhigh/max).
 * Lowering `output_config.effort` is the alternative, but `output_config` is
 * the field the Bedrock gateway already rejects in part (see
 * {@link supportsStructuredOutputs}), and production runs Bedrock.
 *
 * Keyed to the Haiku 5 line only: Opus 5.5, Sonnet 5.5 and Fable reject
 * `disabled` with a 400, and CLASSIFIER_MODEL / JUDGE_MODEL overrides can point
 * these calls at them; older models already default to no thinking.
 */
export function thinkingOffFor(modelId: string): { thinking?: Anthropic.ThinkingConfigParam } {
  return /^claude-haiku-5/.test(bareModelId(modelId)) ? { thinking: { type: 'disabled' } } : {};
}

/**
 * Whether `model` (an entry of `llm.models`) can actually be served with this
 * provider config, so the picker never offers a model the server would reject:
 * it is enabled (`enabled: false`, or `FABLE_ENABLED=false` in the env
 * fallback, is the kill switch) and, where the provider requires a project for
 * it (Fable on Bedrock), it has one — without it the model would run under the
 * default project, which lacks the retention settings it requires.
 */
export function isModelAvailable(model: LlmModel, llm: LlmProviderConfig): boolean {
  if (!model.enabled) return false;
  // The provider that serves this entry: its own, not necessarily the top-level one.
  const view = viewOf(model.provider, llm);
  const bare = bareModelId(model.model ?? model.id);
  return !capabilities(view.provider).workspaceRequired.includes(bare) || (routesWorkspaces(view) && Boolean(model.workspaceId));
}

/**
 * The first-party model a run uses: `requested` (the run's authorized
 * selection) while it is still in `llm`'s catalog and servable, else the
 * default. A queued message's selection comes from stored metadata, and the
 * catalog may have changed, or the model been switched off, since it was sent.
 */
export function runModel(requested: string | undefined, llm: LlmProviderConfig): string {
  const pinned = requested === undefined ? undefined : llm.models.find((m) => m.id === requested);
  return pinned && isModelAvailable(pinned, llm) ? pinned.id : llm.defaultModel;
}

/**
 * The first-party model an agent run asks for: AGENT_MODEL (the eval harness's
 * A/B switch) for the deployment's own org, else {@link runModel}. The env is
 * the deployment org's, so it never picks another org's model.
 */
export function agentRunModel(requested: string | undefined, llm: LlmProviderConfig): string {
  const override = usesDeploymentSettings(llm.orgId) ? process.env.AGENT_MODEL : undefined;
  return override ?? runModel(requested, llm);
}

/**
 * Why `orgId` can't run the agent for want of an LLM ({@link LlmNotConfiguredError}'s
 * message), or null. For refusing a run before anything is written; any other
 * problem reading the section is null here, and the run reports it.
 */
export async function llmSetupRefusal(orgId: string): Promise<string | null> {
  if (usesDeploymentSettings(orgId)) return null;
  try {
    const { getOrgLlmSection } = await import('@/lib/org-config/current');
    return hasUsableLlm(orgId, await getOrgLlmSection(orgId)) ? null : new LlmNotConfiguredError().message;
  } catch {
    return null;
  }
}

/**
 * The catalog entry whose settings (its project) apply to a call to `modelId`:
 * its own, else the first listed under the same bare id on the provider the
 * call runs on, so a dated or Bedrock-prefixed id finds the entry for its
 * model. An id outside the catalog runs on the top-level provider
 * ({@link endpointFor}), so another provider's entry for the same model (its
 * project, its provider's rules) never applies to it.
 */
export function catalogEntryFor(modelId: string, llm: LlmProviderConfig): LlmModel | undefined {
  const exact = catalogEntry(modelId, llm);
  if (exact) return exact;
  const bare = bareModelId(modelId);
  return llm.models.find((m) => m.provider === undefined && bareModelId(m.model ?? m.id) === bare);
}

/**
 * Per-request headers that pin a model to its project, on providers that route
 * by project (Bedrock Mantle): the catalog entry's `workspaceId`. Models without one
 * stay on the default project (the narrower blast radius devops asked for).
 * Throws rather than silently sending a model that requires a project (Fable)
 * to the default one — that would be a data-retention violation, not a
 * degraded response. No-op where projects don't exist.
 */
export function workspaceHeadersFor(modelId: string, config: LlmProviderConfig): Record<string, string> {
  // The rules of the provider that serves `modelId`.
  const llm = endpointFor(modelId, config);
  const caps = capabilities(llm.provider);
  if (!caps.workspaces) return {};
  const bare = bareModelId(wireModelId(modelId, llm));
  const id = routesWorkspaces(llm) ? catalogEntryFor(modelId, llm)?.workspaceId : undefined;
  if (id) return { 'anthropic-workspace-id': id };
  if (caps.workspaceRequired.includes(bare)) {
    if (llm.inferenceProfile) {
      const profile = settingNames(llm).profile;
      throw new Error(
        `${bare} on Bedrock requires a Bedrock project, and bedrock-runtime (${profile}=${llm.inferenceProfile}) ` +
          `has none: the request would run under the default project. Use Mantle (no inference profile), or ${llm.defaultModel}.`,
      );
    }
    const setting = llm.source === 'env' ? 'ANTHROPIC_WORKSPACE_ID' : 'its llm.models[].workspaceId';
    throw new Error(
      `${bare} on Bedrock requires ${setting} — the project whose ` +
        `data-retention settings satisfy its 30-day retention requirement. Without it ` +
        `the request would run under the default project. Set it, or use ${llm.defaultModel}.`,
    );
  }
  return {};
}

/**
 * The API key for `llm`, read now — never cached, so a key saved to the org
 * secrets store (or a changed ref) is used by the next client build without a
 * restart. Errors name the reference, never the value. Throws (rather than
 * letting the SDK silently fall back to ANTHROPIC_API_KEY against the Bedrock
 * host) when the key is missing.
 */
async function resolveApiKey(llm: LlmProviderConfig): Promise<string> {
  const { orgId } = llm;
  // getLlmProviderConfig already refuses these; a config resolved directly
  // (the LLM Test button) must not reach the deployment's key either.
  if (!usesDeploymentSettings(orgId) && (llm.source === 'env' || llm.apiKeyRef === defaultApiKeyRef(llm.provider))) {
    throw new LlmNotConfiguredError();
  }
  if (llm.source === 'env') {
    // The env fallback, with the messages it always had.
    if (isBedrock(llm)) {
      if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
        throw new Error(
          'LLM_PROVIDER=bedrock but AWS_BEARER_TOKEN_BEDROCK is not set. ' +
            'Set the Bedrock API key or switch LLM_PROVIDER to `anthropic`.',
        );
      }
      return process.env.AWS_BEARER_TOKEN_BEDROCK;
    }
    if (isOpenAi(llm)) {
      const spec = chatSpec(llm);
      const key = process.env[spec.env.apiKey];
      if (!key) throw new Error(`LLM_PROVIDER=${llm.provider} but ${spec.env.apiKey} is not set. ${spec.keyHint}`);
      return key;
    }
    // Symmetric with the Bedrock guard: fail fast with a clear message instead of
    // letting the SDK throw a cryptic "Could not resolve authentication method"
    // at request time.
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error(
        'LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set. ' +
          'Set the Anthropic API key or switch LLM_PROVIDER to `bedrock`.',
      );
    }
    return process.env.ANTHROPIC_API_KEY;
  }
  // Re-checks the schema rule (LlmSectionSchema) in case a config reaches this
  // without validation: an off-AWS/Anthropic host never gets an env key.
  const n = settingNames(llm);
  if (llm.baseURL && !isFirstPartyLlmHost(llm.baseURL) && !llm.apiKeyRef.startsWith('secret:')) {
    throw new Error(
      `${n.apiKeyRef} must be a "secret:NAME" ref when ${n.baseUrl} is not on ${FIRST_PARTY_LLM_HOSTS}. ` +
        `Got ${llm.apiKeyRef} for ${displayUrl(llm.baseURL)}`,
    );
  }
  // Lazy: secrets.ts opens the database pool at import.
  const secrets = await import('@/lib/org-config/secrets');
  const { OrgSecretError } = secrets;
  try {
    // An env: ref is the deployment's env, which resolveSecretRef refuses to other orgs.
    return await secrets.resolveSecretRef(llm.apiKeyRef, orgId);
  } catch (err) {
    // OrgSecretError messages name the reference only; anything else (DB,
    // decryption) is not a config problem and keeps its own message.
    if (err instanceof OrgSecretError) throw new Error(`${n.apiKeyRef}: ${err.message}`, { cause: err });
    throw err;
  }
}

// Resolve the credentials/baseURL for `llm`. Bedrock API key — Mantle accepts it
// as the x-api-key header, which is exactly how zidane's non-OAuth path and the
// stock SDK send `apiKey`.
async function resolveCreds(llm: LlmProviderConfig): Promise<{ apiKey: string; baseURL?: string }> {
  assertProviderConfig(llm);
  const apiKey = await resolveApiKey(llm);
  // After the key rules, so a config error is reported as one; before any client exists.
  const hostPolicy = llmHostPolicy(llm);
  if (hostPolicy) await hostGuard.check(new URL(llm.baseURL!).hostname, hostPolicy);
  return llm.baseURL ? { apiKey, baseURL: llm.baseURL } : { apiKey };
}

const loggedSelections = new Set<string>();

function logSelection(llm: LlmProviderConfig, model?: string) {
  const target = llm.provider === 'anthropic' ? `${displayUrl(llm.baseURL ?? 'https://api.anthropic.com')} (direct)` : displayUrl(llm.baseURL ?? '');
  const key = `${llm.source}|${llm.endpointId ?? ''}|${target}|${llm.apiKeyRef}|${model ?? ''}`;
  if (loggedSelections.has(key)) return;
  loggedSelections.add(key);
  // One line per distinct (endpoint, key ref, model) so it's obvious which endpoint is
  // live and we can't silently fall back to api.anthropic.com unnoticed.
  // Cross-check the response message id: Bedrock Mantle returns `msg_bdrk_*`,
  // direct Anthropic `msg_01*`. Names the key's ref, never the key.
  const setting = llm.source === 'env' ? `LLM_PROVIDER=${llm.provider}` : `${settingNames(llm).provider}=${llm.provider} (org config, key ${llm.apiKeyRef})`;
  console.log(`[provider] ${setting} → ${target}${model ? ` (model=${model})` : ''}`);
}

function logSubstitution(from: string, to: string, llm: LlmProviderConfig) {
  const key = `sub:${from}->${to}|${llm.inferenceProfile ?? ''}`;
  if (loggedSelections.has(key)) return;
  loggedSelections.add(key);
  // Loud (not silent): Bedrock lacks this model, so requests for it run on the
  // substitute instead.
  console.warn(`[provider] Bedrock has no ${from}; substituting ${bedrockModelPrefix(llm)}${to}.`);
}

/**
 * Build the zidane provider for agent runs, pointed at the endpoint and key
 * that serve `catalogModel` (see {@link endpointFor}): `anthropic()`, or
 * `openaiCompat()` on openai. `defaultModel` should already be resolved for
 * `llm` (see {@link resolveModelId}).
 *
 * `catalogModel` is the catalog id the run asked for. The provider and the
 * workspace header are looked up by it, because `defaultModel` may already be
 * substituted for the provider (on Bedrock, claude-sonnet-4-6 runs as
 * claude-opus-4-8) and would no longer match the catalog entry.
 */
export async function buildAnthropicProvider(config: LlmProviderConfig, defaultModel: string, catalogModel: string = defaultModel) {
  const llm = endpointFor(catalogModel, config);
  const creds = await resolveCreds(llm);
  if (isOpenAi(llm)) {
    logSelection(llm, defaultModel);
    // Lazy for the same reason as anthropic() below. openaiCompat reads no env
    // (no ANTHROPIC_AUTH_TOKEN), so that guard doesn't apply.
    const { openaiCompat } = await import('zidane');
    // resolveLlmProviderConfig always sets a baseURL for openai.
    const spec = chatSpec(llm);
    const baseURL = creds.baseURL ?? spec.baseURL;
    // OpenAI's own API with a platform key: the Responses API, through zidane's
    // openai(). Chat Completions refuses function tools on its reasoning models
    // (gpt-6-luna: "Function tools with reasoning_effort are not supported ...
    // use /v1/responses"), and every agent turn carries tools. openai() treats a
    // key without the `sk-` prefix as a ChatGPT sign-in and sends it to the
    // Codex backend, so any other key stays on Chat Completions.
    if (firstPartyLlmProvider(baseURL) === 'openai' && creds.apiKey.startsWith('sk-')) {
      const { openai } = await import('zidane');
      const responses = openai({ apiKey: creds.apiKey, defaultModel });
      // A first-party host: no address check, but redirects refused, as below.
      return llm.source === 'org-config' ? scopeProviderFetch(responses, new URL(baseURL).origin, guardedFetch(TENANT_HOST_POLICY, { exempt: () => true })) : responses;
    }
    const provider = openaiCompat({ apiKey: creds.apiKey, baseURL, defaultModel, ...spec.agent });
    // As for anthropic() below: openaiCompat sends with the global fetch, so its
    // requests are routed through the host guard (a stored config), on OpenAI's
    // own API through the max_completion_tokens rename, and always through
    // withStreamErrors, which fails a stream on an error chunk.
    const hostPolicy = llmHostPolicy(llm);
    // `fetch` here is the one the scope wraps: withOriginFetch calls this outside its scope.
    let send: FetchLike = llm.source === 'org-config' ? guardedFetch(hostPolicy ?? TENANT_HOST_POLICY, { exempt: () => !hostPolicy }) : (input, init) => fetch(input, init);
    if (maxTokensFieldFor(baseURL) === 'max_completion_tokens') send = withMaxCompletionTokens(send);
    provider.classifyError = classifyStreamError(provider.classifyError?.bind(provider));
    return scopeProviderFetch(provider, new URL(baseURL).origin, withStreamErrors(send));
  }
  const bearer = usesBearerAuth(llm);
  // zidane's anthropic() has no way to pass `authToken: null`, so its SDK client
  // reads ANTHROPIC_AUTH_TOKEN and sends it as a Bearer header to any host.
  // In bearer mode it sends the resolved key there instead and reads neither env
  // var (zidane sets `authToken` and `apiKey: null`).
  if (!bearer && llm.source !== 'env' && creds.baseURL && !isFirstPartyLlmHost(creds.baseURL) && process.env.ANTHROPIC_AUTH_TOKEN) {
    throw new Error(
      `ANTHROPIC_AUTH_TOKEN is set, and the agent's client would send it to ${settingNames(llm).baseUrl} ${displayUrl(creds.baseURL)}. ` +
        'Unset ANTHROPIC_AUTH_TOKEN, or point llm.baseUrl at api.anthropic.com, bedrock-runtime.<region>.amazonaws.com or bedrock-mantle.<region>.api.aws.',
    );
  }
  // Throws before any request goes out if Fable is selected without a project.
  const workspaceHeaders = workspaceHeadersFor(catalogModel, llm);
  const extraHeaders = workspaceHeaders;
  logSelection(llm, defaultModel);
  // Lazy import: `zidane` is an ESM/Bun-targeted package that statically does
  // `import { glob } from 'node:fs/promises'` (Node 22+) and loads its whole
  // runtime, so plain Node ESM (vitest, standalone scripts) only pays for it
  // when a client is built. Importing it only here keeps provider-config — and thus resolveModelId /
  // buildAnthropicClient and every module that uses them (mcp-server, the aux
  // calls) — loadable everywhere. Next.js leaves zidane unbundled
  // (serverExternalPackages) so codemode finds its worker and wasm.
  const { anthropic } = await import('zidane');
  // `extraHeaders` is zidane's pass-through into the SDK's defaultHeaders — the
  // documented seam for gateway routing headers like anthropic-workspace-id.
  // `authMode: 'bearer'` sends the key as `Authorization: Bearer` without
  // zidane's Claude Code persona (its betas, x-app, system block).
  const provider = anthropic({ ...creds, defaultModel, extraHeaders, ...(bearer && { authMode: 'bearer' as const }) });
  if (llm.source !== 'org-config') return provider;
  // As for buildAnthropicClient's fetch: the host checked before every request, retries
  // included, and redirects refused. zidane's anthropic() takes no fetch.
  const hostPolicy = llmHostPolicy(llm);
  const origin = new URL(creds.baseURL ?? 'https://api.anthropic.com').origin;
  return scopeProviderFetch(provider, origin, guardedFetch(hostPolicy ?? TENANT_HOST_POLICY, { exempt: () => !hostPolicy }));
}

/** One model an agent run may run on: the primary or a fallback, in {@link chainFor} order. */
export interface AgentTarget {
  /** Catalog id. */
  catalogId: string;
  /** Model id sent. */
  model: string;
  /** `llm.provider` of the provider that serves it: anthropic, bedrock, bolt or openai. */
  provider: string;
  /** Its zidane provider's name, which the run's model list refers to. */
  name: string;
}

/**
 * What an agent run hands zidane for `catalogModel`: `createAgent({ provider })`
 * and `agent.run({ model })`. A model without fallbacks gets one provider and
 * its model id, as before. One with fallbacks gets one provider per target
 * (each carries its own key and project header), named uniquely, and the
 * ordered target list: zidane moves down it when a turn fails terminally, and
 * keeps the run on the target it moved to. A fallback whose provider can't be
 * built (a missing secret) is left out with a warning rather than failing the
 * run; the primary's build errors still throw.
 *
 * An OpenAI-compatible target sends no output cap unless `capOpenAi`: their
 * models' caps vary and most are far below the run's, which they reject with a
 * 400. The run's cap still goes to every other target of the chain.
 */
export async function buildAgentProviders(llm: LlmProviderConfig, catalogModel: string, { capOpenAi = false }: { capOpenAi?: boolean } = {}): Promise<{
  provider: Provider | Provider[];
  model: string | { provider: string; model: string }[];
  targets: AgentTarget[];
}> {
  const chain = chainFor(catalogModel, llm);
  const primaryModel = resolveModelId(catalogModel, llm);
  const build = async (model: string, catalogId: string) => {
    const provider = await buildAnthropicProvider(llm, model, catalogId);
    if (capOpenAi || !isOpenAi(endpointFor(catalogId, llm))) return provider;
    const stream = provider.stream.bind(provider);
    provider.stream = (options, callbacks) => stream({ ...options, maxTokens: undefined }, callbacks);
    return provider;
  };
  const primary = await build(primaryModel, catalogModel);
  const first: AgentTarget = { catalogId: catalogModel, model: primaryModel, provider: endpointFor(catalogModel, llm).provider, name: primary.name };
  if (chain.length === 1) return { provider: primary, model: primaryModel, targets: [first] };

  // zidane matches the model list to providers by name, so names must be unique
  // across the chain, which may hold two anthropic() providers.
  const named = (provider: Provider, catalogId: string): Provider => Object.assign(provider, { name: `${provider.name}/${catalogId}` });
  const providers = [named(primary, catalogModel)];
  const targets: AgentTarget[] = [{ ...first, name: providers[0].name }];
  for (const catalogId of chain.slice(1)) {
    const model = resolveModelId(catalogId, llm);
    try {
      const provider = named(await build(model, catalogId), catalogId);
      providers.push(provider);
      targets.push({ catalogId, model, provider: endpointFor(catalogId, llm).provider, name: provider.name });
    } catch (err) {
      console.warn(`[provider] Fallback ${catalogId} for ${catalogModel} left out: ${(err as Error).message}`);
    }
  }
  return { provider: providers, model: targets.map((t) => ({ provider: t.name, model: t.model })), targets };
}

/**
 * `provider` with every call that can send a request run under
 * withOriginFetch(origin, fetch): zidane builds the SDK client inside each
 * call, and it sends with the global fetch. The anthropic provider's other
 * functions only shape messages (provider-config.zidane-fetch.test.ts pins the list).
 */
function scopeProviderFetch(provider: Provider, origin: string, fetch: FetchLike): Provider {
  const scoped =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R =>
      withOriginFetch(origin, fetch, () => fn(...args));
  provider.stream = scoped(provider.stream.bind(provider));
  if (provider.countTokens) provider.countTokens = scoped(provider.countTokens.bind(provider));
  if (provider.decisions) provider.decisions = { ...provider.decisions, decide: scoped(provider.decisions.decide.bind(provider.decisions)) };
  return provider;
}

/**
 * Whether a helper call that failed with `err` should move on to the next model
 * of its chain: the provider is unreachable, overloaded or out of capacity
 * (connection error, timeout, 429, 5xx, 529), after the SDK's own retries.
 * Never on another 4xx (a bad request fails the same everywhere) or an abort.
 */
export function isFailoverError(err: unknown): boolean {
  if (err instanceof Anthropic.APIUserAbortError) return false;
  if (err instanceof Anthropic.APIConnectionError) return true;
  if (err instanceof Anthropic.APIError) return err.status === 429 || (err.status ?? 0) >= 500;
  return false;
}

/**
 * Build a raw `@anthropic-ai/sdk` client pointed at `llm`'s endpoint — for the
 * auxiliary calls (memory, research, classifier, judge, Slack) that use the SDK
 * directly rather than through zidane. `extra` passes through SDK options like
 * `timeout` (provider creds always win over `extra`). Callers must still
 * resolve model ids with {@link resolveModelId}.
 *
 * Pass the `modelId` (catalog id) the client will call: the client goes to the
 * provider that serves it, a model that needs project pinning gets its
 * workspace header (and one that requires a project but has none throws), and
 * a model with `llm.models[].fallbacks` gets a client whose `messages.create`
 * fails over down {@link chainFor} on {@link isFailoverError}, sending each
 * fallback's own id and thinking setting (see {@link thinkingOffFor}). Callers
 * gate structured outputs on the whole chain (see
 * {@link supportsStructuredOutputs}), so the rest of the request carries over.
 */
export async function buildAnthropicClient(
  llm: LlmProviderConfig,
  extra: ClientOptions = {},
  modelId?: string,
): Promise<Anthropic> {
  const client = await buildEndpointClient(modelId === undefined ? llm : endpointFor(modelId, llm), extra, modelId);
  const chain = modelId === undefined ? [] : chainFor(modelId, llm);
  if (chain.length <= 1) return client;

  const create = client.messages.create.bind(client.messages);
  const failover = async (params: Anthropic.MessageCreateParams, options?: Anthropic.RequestOptions) => {
    try {
      return await create(params, options);
    } catch (err) {
      // A stream has already handed the caller partial output.
      if (params.stream || !isFailoverError(err)) throw err;
      let last = err;
      for (const fallbackId of chain.slice(1)) {
        const model = resolveModelId(fallbackId, llm);
        let fallback: Anthropic;
        try {
          fallback = await buildEndpointClient(endpointFor(fallbackId, llm), extra, fallbackId);
        } catch (buildErr) {
          console.warn(`[provider] Fallback ${fallbackId} for ${modelId} left out: ${(buildErr as Error).message}`);
          continue;
        }
        console.warn(`[provider] ${modelId} failed (${(last as Error).message}); falling back to ${fallbackId}.`);
        const { thinking: _thinking, ...rest } = params;
        try {
          return await fallback.messages.create({ ...rest, model, ...thinkingOffFor(model) }, options);
        } catch (fallbackErr) {
          if (!isFailoverError(fallbackErr)) throw fallbackErr;
          last = fallbackErr;
        }
      }
      throw last;
    }
  };
  client.messages.create = failover as unknown as typeof client.messages.create;
  return client;
}

// buildAnthropicClient for one provider: `llm` is the view of the provider that serves `modelId`.
async function buildEndpointClient(llm: LlmProviderConfig, extra: ClientOptions, modelId?: string): Promise<Anthropic> {
  const creds = await resolveCreds(llm);
  const workspaceHeaders = modelId ? workspaceHeadersFor(modelId, llm) : {};
  const hostPolicy = llmHostPolicy(llm);
  logSelection(llm);
  // Strip apiKey/authToken/baseURL from caller options so `extra` can never override the
  // resolved provider credentials or endpoint (only timeout/maxRetries/etc.).
  const safeExtra: ClientOptions = { ...extra };
  delete safeExtra.apiKey;
  delete safeExtra.authToken;
  delete safeExtra.baseURL;
  if (isOpenAi(llm)) {
    // The same Anthropic client every caller expects, talking Chat Completions
    // underneath: its fetch translates each Messages request and response, and
    // sends the translated one through the host guard, as below.
    const upstream =
      llm.source === 'org-config'
        ? guardedFetch(hostPolicy ?? TENANT_HOST_POLICY, { fetch: safeExtra.fetch as FetchLike | undefined, exempt: () => !hostPolicy })
        : ((safeExtra.fetch as FetchLike | undefined) ?? fetch);
    delete safeExtra.fetch;
    return new Anthropic({
      ...safeExtra,
      apiKey: creds.apiKey,
      authToken: null,
      fetch: openAiCompatFetch(creds.baseURL ?? chatSpec(llm).baseURL, creds.apiKey, upstream as typeof fetch),
    });
  }
  return new Anthropic({
    ...safeExtra,
    ...creds,
    // Unset, the SDK sends ANTHROPIC_AUTH_TOKEN as a Bearer header to whatever host baseURL names.
    authToken: null,
    // Bolt: the key as the Bearer token, and no x-api-key.
    ...(usesBearerAuth(llm) && { apiKey: null, authToken: creds.apiKey }),
    defaultHeaders: { ...safeExtra.defaultHeaders, ...workspaceHeaders },
    // The host checked before every request, redirects refused. First-party endpoints skip
    // only the address check: a redirect off them would reach a host nothing checked.
    ...(llm.source === 'org-config' && {
      fetch: guardedFetch(hostPolicy ?? TENANT_HOST_POLICY, { fetch: safeExtra.fetch as FetchLike | undefined, exempt: () => !hostPolicy }) as ClientOptions['fetch'],
    }),
  });
}
