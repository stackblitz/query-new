import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EncryptedSecret } from '@/lib/org-config/secret-crypto';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';
import { redirectingFetch } from '@/lib/net/__fixtures__/redirecting-fetch';

// End to end through the real org config cache (current.ts) and the real
// secrets store (secrets.ts + AES-GCM): only the database and LISTEN/NOTIFY are
// stubbed. This is the end-to-end acceptance path — a key saved with setOrgSecret
// (what PUT /api/admin/org-secrets/NAME calls) and referenced as
// llm.apiKeyRef: secret:NAME is used by the next client build, no restart.

const ORG = SINGLE_ORG_ID;

/** In-memory app.org_secrets, by org and name. */
const secretRows = new Map<string, EncryptedSecret & { name: string }>();
/** Set to make the next secrets lookup fail like a database error. */
let selectError: Error | null = null;
// resolveSecretRef's only lookup is `where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name)))`,
// so the bound parameters are the org and the requested name.
const requestedKey = (where: SQL) => new PgDialect().sqlToQuery(where).params.join('/');
// Requests go to the global fetch stubbed below, after the guard's lookup.
vi.mock('@/lib/net/pinned-fetch', () => import('@/lib/net/__fixtures__/pinned-fetch'));
vi.mock('@/lib/db', () => {
  const insert = () => ({
    values: (values: Record<string, unknown>) => {
      // setOrgSecret also writes an audit row in the same transaction.
      if ('action' in values) return Promise.resolve();
      const secret = values as unknown as EncryptedSecret & { name: string; orgId: string };
      return {
        onConflictDoUpdate: () => ({
          returning: async () => {
            secretRows.set(`${secret.orgId}/${secret.name}`, secret);
            return [{ name: secret.name, updatedAt: new Date() }];
          },
        }),
      };
    },
  });
  return {
    db: {
      select: () => ({
        from: () => ({
          where: async (where: SQL) => {
            if (selectError) throw selectError;
            const row = secretRows.get(requestedKey(where));
            return row ? [row] : [];
          },
        }),
      }),
      insert,
      transaction: async (fn: (tx: { insert: typeof insert }) => unknown) => fn({ insert }),
    },
  };
});

// zidane's anthropic() is stubbed to hand back the options it was built with (and a stream for
// buildAnthropicProvider to scope); provider-config.zidane-fetch.test.ts drives the real one.
vi.mock('zidane', () => ({ anthropic: (options: object) => ({ ...options, stream: async () => ({}) }) }));

let notify: ((version: number) => void) | null = null;
vi.mock('@/lib/db/pg-notify', () => ({
  subscribeToOrgConfigChanges: (cb: (version: number) => void) => {
    notify = cb;
    return () => {};
  },
}));

type Row = { version: number; orgYaml: string; semanticYaml: string; knowledgeMd: string };
let latest: Row | null = null;
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: async () => latest }));

const { buildAnthropicClient, buildAnthropicProvider, getLlmProviderConfig, llmSetupRefusal, LlmNotConfiguredError, tryGetLlmProviderConfig, resolveLlmProviderConfig, resolveModelId } = await import('./provider-config');
const { parseOrgConfigFiles } = await import('@/lib/org-config/loader');
const { invalidateOrgConfigCache } = await import('@/lib/org-config/current');
const { setOrgSecret } = await import('@/lib/org-config/secrets');

const ENV_VARS = ['LLM_PROVIDER', 'BEDROCK_BASE_URL', 'BEDROCK_INFERENCE_PROFILE', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

function save(version: number, llmYaml: string | null) {
  const orgYaml = llmYaml === null ? 'doctrine:\n  defaultWindowDays: 14\n' : `llm:\n${llmYaml}\n  defaultModel: claude-opus-5-5\n`;
  latest = { version, orgYaml, semanticYaml: '', knowledgeMd: '' };
}

/** Save the config and deliver the NOTIFY every process gets on a save. */
function saveAndNotify(version: number, llmYaml: string | null) {
  save(version, llmYaml);
  notify?.(version);
}

beforeEach(() => {
  latest = null;
  secretRows.clear();
  selectError = null;
  invalidateOrgConfigCache();
  for (const k of ENV_VARS) vi.stubEnv(k, undefined);
  vi.stubEnv('ENCRYPTION_SECRET', 'test-encryption-secret----------');
  // Deployment env that the stored config must override.
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-from-env');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('getLlmProviderConfig', () => {
  it('falls back to env when no config is stored', async () => {
    vi.stubEnv('LLM_PROVIDER', 'bedrock');
    vi.stubEnv('BEDROCK_INFERENCE_PROFILE', 'us');
    const llm = await getLlmProviderConfig(ORG);
    expect(llm).toEqual(resolveLlmProviderConfig(undefined, ORG));
    expect(llm).toMatchObject({ source: 'env', provider: 'bedrock', inferenceProfile: 'us' });
  });

  it('falls back to env when the stored config has no llm section', async () => {
    save(1, null);
    const llm = await getLlmProviderConfig(ORG);
    expect(llm).toEqual(resolveLlmProviderConfig(undefined, ORG));
    expect(llm.source).toBe('env');
    expect((await buildAnthropicClient(llm)).apiKey).toBe('sk-ant-from-env');
  });

  it('uses the stored llm section over env', async () => {
    vi.stubEnv('LLM_PROVIDER', 'anthropic');
    save(1, '  provider: bedrock\n  region: eu-west-1\n  inferenceProfile: eu\n  apiKeyRef: secret:BEDROCK_KEY');
    await setOrgSecret(ORG, 'BEDROCK_KEY', 'bedrock-key-1', 'admin@example.com');
    const llm = await getLlmProviderConfig(ORG);
    const client = await buildAnthropicClient(llm);
    expect(client.baseURL).toBe('https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic');
    expect(client.apiKey).toBe('bedrock-key-1');
    expect(resolveModelId('claude-opus-5-5', llm)).toBe('eu.anthropic.claude-opus-5-5');
  });

  // Preview deploys share one database, so the stored version can carry values
  // another branch's schema accepts and this one doesn't. That must not stop every LLM call.
  it('uses the stored llm section when the rest of the stored config does not validate', async () => {
    save(1, '  provider: bedrock\n  region: eu-west-1\n  apiKeyRef: secret:BEDROCK_KEY');
    latest = { ...latest!, orgYaml: `${latest!.orgYaml}doctrine:\n  defaultWindowDays: soon\n`, semanticYaml: 'cubes:\n  - name: A.B.C\n    primary: true\n' };
    await setOrgSecret(ORG, 'BEDROCK_KEY', 'bedrock-key-1', 'admin@example.com');
    const { getOrgConfig } = await import('@/lib/org-config/current');
    await expect(getOrgConfig(ORG)).rejects.toThrow(/Invalid org config/);
    const client = await buildAnthropicClient(await getLlmProviderConfig(ORG));
    expect(client.baseURL).toBe('https://bedrock-mantle.eu-west-1.api.aws/anthropic');
    expect(client.apiKey).toBe('bedrock-key-1');
  });

  it("reads the key from the run's org only", async () => {
    save(1, '  provider: bedrock\n  region: eu-west-1\n  apiKeyRef: secret:BEDROCK_KEY');
    await setOrgSecret('org-b', 'BEDROCK_KEY', 'org-b-key', 'admin@example.com');
    await expect(buildAnthropicClient(await getLlmProviderConfig(ORG))).rejects.toThrow('no org secret named "BEDROCK_KEY"');
    expect((await buildAnthropicClient(await getLlmProviderConfig('org-b'))).apiKey).toBe('org-b-key');
  });

  it('fails, without falling back to env, when the stored llm section is invalid', async () => {
    save(1, '  provider: vertex');
    await expect(getLlmProviderConfig(ORG)).rejects.toThrow(/org\.yaml:2 llm\.provider/);
  });

  it('tryGetLlmProviderConfig is null, with a warning, when the stored llm section is invalid', async () => {
    save(1, '  provider: vertex');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await tryGetLlmProviderConfig(ORG)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/llm\.provider/));
    warn.mockRestore();
  });
});

describe("another org than the deployment's", () => {
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

  // The deployment's env and key are its own org's alone.
  it('has no LLM with nothing stored, or an llm section without apiKeyRef, though the env has a key', async () => {
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'bedrock-platform-key');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const [version, llm] of [[0, null], [1, '  provider: anthropic'], [2, '  provider: bedrock\n  region: eu-west-1']] as const) {
      if (llm) saveAndNotify(version, llm);
      const config = getLlmProviderConfig(OTHER_ORG);
      await expect(config).rejects.toBeInstanceOf(LlmNotConfiguredError);
      await expect(config).rejects.toThrow('Settings → Admin → LLM');
      await expect(config).rejects.not.toThrow(/sk-ant|platform-key/);
      // Not a failure worth a log line per request.
      expect(await tryGetLlmProviderConfig(OTHER_ORG)).toBeNull();
      expect(await llmSetupRefusal(OTHER_ORG)).toMatch(/Settings → Admin → LLM/);
    }
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('builds no client on the deployment key from a section resolved directly (the LLM Test button)', async () => {
    for (const yaml of ['provider: anthropic', 'provider: bedrock', 'provider: anthropic\n  apiKeyRef: env:ANTHROPIC_API_KEY']) {
      const section = parseOrgConfigFiles({ orgYaml: `llm:\n  ${yaml}\n  defaultModel: claude-opus-5-5\n` }).org.llm!;
      const build = buildAnthropicClient(resolveLlmProviderConfig(section, OTHER_ORG));
      await expect(build).rejects.toBeInstanceOf(LlmNotConfiguredError);
      await expect(build).rejects.not.toThrow('sk-ant-from-env');
    }
    // An env config (no section) handed to the client for another org too.
    await expect(buildAnthropicClient(resolveLlmProviderConfig(undefined, OTHER_ORG))).rejects.toBeInstanceOf(LlmNotConfiguredError);
  });

  // Guard: whatever another org has stored, its config never comes from env.
  it('never resolves to the env config or the default key', async () => {
    const sections = [
      '  provider: anthropic\n  apiKeyRef: secret:K',
      '  provider: bedrock\n  apiKeyRef: secret:K\n  inferenceProfile: global',
      '  provider: anthropic\n  apiKeyRef: secret:K\n  baseUrl: https://gateway.example.com',
    ];
    for (const [i, llm] of sections.entries()) {
      saveAndNotify(i + 1, llm);
      const config = await getLlmProviderConfig(OTHER_ORG);
      expect(config.source).toBe('org-config');
      expect(config.apiKeyRef).toBe('secret:K');
    }
    expect(await llmSetupRefusal(OTHER_ORG)).toBeNull();
  });

  it("leaves the deployment's own org on the env, as before", async () => {
    expect(await getLlmProviderConfig(ORG)).toMatchObject({ source: 'env', apiKeyRef: 'env:ANTHROPIC_API_KEY' });
    expect((await buildAnthropicClient(await getLlmProviderConfig(ORG))).apiKey).toBe('sk-ant-from-env');
    expect(await llmSetupRefusal(ORG)).toBeNull();
  });

  it('is refused a stored env: apiKeyRef, naming the ref only', async () => {
    vi.stubEnv('OTHER_LLM_KEY', 'deployment-only-key');
    save(1, '  provider: anthropic\n  apiKeyRef: env:OTHER_LLM_KEY');
    const build = buildAnthropicClient(await getLlmProviderConfig(OTHER_ORG));
    await expect(build).rejects.toThrow('llm.apiKeyRef: Secret reference "env:OTHER_LLM_KEY": only secret: references can be used in this organization');
    await expect(build).rejects.not.toThrow('deployment-only-key');
  });

  it('uses its own secret: apiKeyRef', async () => {
    save(1, '  provider: anthropic\n  apiKeyRef: secret:BETA_KEY');
    await setOrgSecret(OTHER_ORG, 'BETA_KEY', 'beta-key', 'admin@example.com');
    expect((await buildAnthropicClient(await getLlmProviderConfig(OTHER_ORG))).apiKey).toBe('beta-key');
  });
});

describe('llm.apiKeyRef: secret:NAME', () => {
  const LLM = '  provider: anthropic\n  apiKeyRef: secret:LLM_KEY';

  it('a rotated secret is used by the next build, without a restart or a config save', async () => {
    save(1, LLM);
    await setOrgSecret(ORG, 'LLM_KEY', 'sk-ant-first', 'admin@example.com');
    expect((await buildAnthropicClient(await getLlmProviderConfig(ORG))).apiKey).toBe('sk-ant-first');

    await setOrgSecret(ORG, 'LLM_KEY', 'sk-ant-second', 'admin@example.com');
    expect((await buildAnthropicClient(await getLlmProviderConfig(ORG))).apiKey).toBe('sk-ant-second');
  });

  it('a config save that points the ref at a new secret applies once the NOTIFY lands', async () => {
    save(1, '  provider: anthropic\n  apiKeyRef: env:OLD_LLM_KEY');
    vi.stubEnv('OLD_LLM_KEY', 'sk-ant-old');
    expect((await buildAnthropicClient(await getLlmProviderConfig(ORG))).apiKey).toBe('sk-ant-old');

    await setOrgSecret(ORG, 'LLM_KEY', 'sk-ant-new', 'admin@example.com');
    saveAndNotify(2, LLM);
    const llm = await getLlmProviderConfig(ORG);
    expect(llm.apiKeyRef).toBe('secret:LLM_KEY');
    expect((await buildAnthropicClient(llm)).apiKey).toBe('sk-ant-new');
  });

  it('a config added after startup switches the next run from env to config', async () => {
    expect((await getLlmProviderConfig(ORG)).source).toBe('env');
    await setOrgSecret(ORG, 'LLM_KEY', 'sk-ant-config', 'admin@example.com');
    saveAndNotify(1, LLM);
    expect((await buildAnthropicClient(await getLlmProviderConfig(ORG))).apiKey).toBe('sk-ant-config');
  });

  it('a missing secret fails naming the ref, without falling back to the env key', async () => {
    save(1, LLM);
    const err = await buildAnthropicClient(await getLlmProviderConfig(ORG)).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('llm.apiKeyRef: Secret reference "secret:LLM_KEY": no org secret named "LLM_KEY"');
    expect(((err as Error).cause as Error).name).toBe('OrgSecretError');
  });

  it('never resolves another secret than the one named', async () => {
    save(1, LLM);
    await setOrgSecret(ORG, 'OTHER_KEY', 'sk-ant-other', 'admin@example.com');
    await expect(buildAnthropicClient(await getLlmProviderConfig(ORG))).rejects.toThrow('no org secret named "LLM_KEY"');
  });

  it('lets a non-OrgSecretError through unchanged', async () => {
    save(1, LLM);
    const dbError = new Error('connection terminated unexpectedly');
    selectError = dbError;
    await expect(buildAnthropicClient(await getLlmProviderConfig(ORG))).rejects.toBe(dbError);
  });

  it('logs the selection again when only the key ref changes', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // A region no other test uses, so the once-per-process dedupe starts empty for it.
    await setOrgSecret(ORG, 'KEY_A', 'a', 'admin@example.com');
    await setOrgSecret(ORG, 'KEY_B', 'b', 'admin@example.com');
    save(1, '  provider: bedrock\n  region: ap-south-1\n  apiKeyRef: secret:KEY_A');
    await buildAnthropicClient(await getLlmProviderConfig(ORG));
    await buildAnthropicClient(await getLlmProviderConfig(ORG));
    saveAndNotify(2, '  provider: bedrock\n  region: ap-south-1\n  apiKeyRef: secret:KEY_B');
    await buildAnthropicClient(await getLlmProviderConfig(ORG));
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('ap-south-1'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('secret:KEY_A');
    expect(lines[1]).toContain('secret:KEY_B');
  });

  it('never logs the key', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    save(1, '  provider: bedrock\n  apiKeyRef: secret:LLM_KEY');
    await setOrgSecret(ORG, 'LLM_KEY', 'super-secret-bedrock-key', 'admin@example.com');
    const llm = await getLlmProviderConfig(ORG);
    await buildAnthropicClient(llm);
    resolveModelId('claude-sonnet-4-6', llm);
    const logged = JSON.stringify([...log.mock.calls, ...warn.mock.calls]);
    expect(logged).toContain('secret:LLM_KEY');
    expect(logged).not.toContain('super-secret-bedrock-key');
  });

  it('refuses an env ref to a deploy-level secret', async () => {
    // SecretRefSchema already rejects this at save time; the resolver re-checks.
    const llm = { ...resolveLlmProviderConfig(undefined, SINGLE_ORG_ID), apiKeyRef: 'env:AUTH_SECRET', source: 'org-config' as const };
    vi.stubEnv('AUTH_SECRET', 'session-signing-key');
    await expect(buildAnthropicClient(llm)).rejects.toThrow(/AUTH_SECRET is a deploy-level secret/);
  });
});

describe('buildAnthropicProvider workspace header', () => {
  it('is looked up by the requested catalog id, not the id Bedrock substitutes', async () => {
    latest = {
      version: 1,
      orgYaml: 'llm:\n  provider: bedrock\n  region: us-east-1\n  apiKeyRef: secret:BEDROCK_KEY\n  defaultModel: claude-opus-5-5\n  models:\n    - id: claude-opus-5-5\n    - id: claude-sonnet-4-6\n      workspaceId: proj_sonnet\n',
      semanticYaml: '',
      knowledgeMd: '',
    };
    await setOrgSecret(ORG, 'BEDROCK_KEY', 'bedrock-key-1', 'admin@example.com');
    const llm = await getLlmProviderConfig(ORG);
    const runModel = resolveModelId('claude-sonnet-4-6', llm);
    expect(runModel).not.toContain('sonnet');
    const provider = (await buildAnthropicProvider(llm, runModel, 'claude-sonnet-4-6')) as unknown as { defaultModel: string; extraHeaders: Record<string, string> };
    expect(provider.defaultModel).toBe(runModel);
    expect(provider.extraHeaders).toEqual({ 'anthropic-workspace-id': 'proj_sonnet' });
  });
});

describe('llm.baseUrl off Anthropic/AWS', () => {
  const PROXY = 'https://proxy.example.com/anthropic';

  beforeEach(() => {
    answerDns({ 'proxy.example.com': '203.0.113.10' });
  });

  it('sends a secret: key to the configured host', async () => {
    save(1, `  provider: anthropic\n  baseUrl: ${PROXY}\n  apiKeyRef: secret:PROXY_KEY`);
    await setOrgSecret(ORG, 'PROXY_KEY', 'sk-proxy', 'admin@example.com');
    const client = await buildAnthropicClient(await getLlmProviderConfig(ORG));
    expect(client.baseURL).toBe(PROXY);
    expect(client.apiKey).toBe('sk-proxy');
  });

  it('never sends ANTHROPIC_AUTH_TOKEN there', async () => {
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'deployment-token');
    save(1, `  provider: anthropic\n  baseUrl: ${PROXY}\n  apiKeyRef: secret:PROXY_KEY`);
    await setOrgSecret(ORG, 'PROXY_KEY', 'sk-proxy', 'admin@example.com');
    const llm = await getLlmProviderConfig(ORG);
    expect((await buildAnthropicClient(llm)).authToken).toBeNull();
    // zidane's client can't drop it, so the agent provider refuses before loading zidane.
    await expect(buildAnthropicProvider(llm, 'claude-opus-5-5')).rejects.toThrow(
      `ANTHROPIC_AUTH_TOKEN is set, and the agent's client would send it to llm.baseUrl ${PROXY}.`,
    );
  });

  // The schema rejects these at import; the resolver re-checks configs that
  // reach it some other way.
  it.each([
    ['the default env key', { provider: 'anthropic', apiKeyRef: 'env:ANTHROPIC_API_KEY' }],
    ['the Bedrock env key', { provider: 'bedrock', inferenceProfile: undefined, apiKeyRef: 'env:AWS_BEARER_TOKEN_BEDROCK' }],
    ['any env ref', { provider: 'anthropic', apiKeyRef: 'env:PROXY_KEY' }],
  ])('refuses %s', async (_, fields) => {
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'bedrock-from-env');
    vi.stubEnv('PROXY_KEY', 'proxy-from-env');
    const llm = { ...resolveLlmProviderConfig(undefined, SINGLE_ORG_ID), source: 'org-config' as const, baseURL: PROXY, ...fields };
    await expect(buildAnthropicClient(llm)).rejects.toThrow(
      `llm.apiKeyRef must be a "secret:NAME" ref when llm.baseUrl is not on api.anthropic.com, api.openai.com, openrouter.ai, bedrock-runtime.<region>.amazonaws.com or bedrock-mantle.<region>.api.aws. Got ${fields.apiKeyRef} for ${PROXY}`,
    );
  });

  it('still lets the env fallback use BEDROCK_BASE_URL with the env key', async () => {
    vi.stubEnv('LLM_PROVIDER', 'bedrock');
    vi.stubEnv('BEDROCK_BASE_URL', PROXY);
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'bedrock-from-env');
    expect((await buildAnthropicClient(resolveLlmProviderConfig(undefined, SINGLE_ORG_ID))).apiKey).toBe('bedrock-from-env');
  });
});

describe('llm.baseUrl host policy', () => {
  const TENANT = '00000000-0000-0000-0000-0000000000b2';
  const PROXY = 'https://proxy.example.com/anthropic';
  const PRIVATE = /"proxy\.example\.com" could not be reached/;
  const INTERNAL = /"proxy\.example\.com" resolves to a loopback, link-local, cloud metadata or other internal address/;
  const MESSAGE = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    fetchMock = vi.fn(async () => new Response(JSON.stringify(MESSAGE), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    save(1, `  provider: anthropic\n  baseUrl: ${PROXY}\n  apiKeyRef: secret:PROXY_KEY`);
    await setOrgSecret(ORG, 'PROXY_KEY', 'sk-proxy', 'admin@example.com');
    await setOrgSecret(TENANT, 'PROXY_KEY', 'sk-proxy', 'admin@example.com');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ask = (client: Awaited<ReturnType<typeof buildAnthropicClient>>) =>
    client.messages.create({ model: 'claude-opus-5-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, { maxRetries: 0 });

  it("refuses a tenant's host that resolves to a private address, before any request", async () => {
    answerDns({ 'proxy.example.com': '10.0.0.5' });
    const llm = await getLlmProviderConfig(TENANT);
    await expect(buildAnthropicClient(llm)).rejects.toThrow(PRIVATE);
    await expect(buildAnthropicProvider(llm, 'claude-opus-5-5')).rejects.toThrow(PRIVATE);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata address for the deployment org too, naming the host and not the address', async () => {
    answerDns({ 'proxy.example.com': '169.254.169.254' });
    const err = await buildAnthropicClient(await getLlmProviderConfig(ORG)).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(INTERNAL);
    expect((err as Error).message).not.toContain('169.254');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets the deployment org reach a private address, and refuses redirects', async () => {
    answerDns({ 'proxy.example.com': '10.0.0.5' });
    await ask(await buildAnthropicClient(await getLlmProviderConfig(ORG)));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${PROXY}/v1/messages`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });

  it('checks the host again before every request: a name that turns internal after the build is refused', async () => {
    let address = '203.0.113.10';
    answerDns({ 'proxy.example.com': () => address });
    const client = await buildAnthropicClient(await getLlmProviderConfig(ORG));
    await ask(client);
    expect(fetchMock).toHaveBeenCalledOnce();

    address = '127.0.0.1';
    await expect(ask(client)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('leaves first-party endpoints alone: a VPC endpoint may answer them with private addresses', async () => {
    const asked = answerDns({ 'bedrock-runtime.us-east-1.amazonaws.com': '10.0.0.5', 'api.anthropic.com': '10.0.0.6', 'bolt.new': '10.0.0.7' });
    for (const yaml of [
      '  provider: bedrock\n  region: us-east-1\n  inferenceProfile: global\n  apiKeyRef: secret:PROXY_KEY',
      '  provider: anthropic\n  baseUrl: https://api.anthropic.com\n  apiKeyRef: secret:PROXY_KEY',
      '  provider: bolt\n  apiKeyRef: secret:PROXY_KEY',
    ]) {
      save(1, yaml);
      invalidateOrgConfigCache();
      await ask(await buildAnthropicClient(await getLlmProviderConfig(TENANT)));
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(asked).toEqual([]);
  });

  it('refuses a redirect from a first-party endpoint: only the address check is skipped', async () => {
    const asked = answerDns({});
    const hosts = ['bedrock-runtime.us-east-1.amazonaws.com', 'api.anthropic.com', 'bolt.new'];
    const fetch = redirectingFetch((url) => (hosts.includes(url.host) ? new Response(null, { status: 307, headers: { location: 'http://10.0.0.5/' } }) : undefined));
    vi.stubGlobal('fetch', fetch);
    for (const yaml of [
      '  provider: bedrock\n  region: us-east-1\n  inferenceProfile: global\n  apiKeyRef: secret:PROXY_KEY',
      '  provider: anthropic\n  baseUrl: https://api.anthropic.com\n  apiKeyRef: secret:PROXY_KEY',
      '  provider: bolt\n  apiKeyRef: secret:PROXY_KEY',
    ]) {
      save(1, yaml);
      invalidateOrgConfigCache();
      await expect(ask(await buildAnthropicClient(await getLlmProviderConfig(TENANT)))).rejects.toThrow();
    }
    expect(fetch.visited.map((url) => new URL(url).host)).toEqual(hosts);
    expect(asked).toEqual([]);
  });
});
