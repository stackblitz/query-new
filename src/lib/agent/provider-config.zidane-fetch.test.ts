import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Provider, StreamOptions } from 'zidane';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';
import { redirectingFetch } from '@/lib/net/__fixtures__/redirecting-fetch';

// The agent's provider is zidane's real anthropic() here: it builds
// its SDK client inside every call and sends with the global fetch, which is
// the only stand-in. A redirect from llm.baseUrl must not be followed, and
// every request, retries included, must pass the host policy.

// Requests go to the global fetch stubbed below, after the guard's lookup.
vi.mock('@/lib/net/pinned-fetch', () => import('@/lib/net/__fixtures__/pinned-fetch'));
vi.mock('@/lib/org-config/secrets', () => {
  class OrgSecretError extends Error {}
  return { OrgSecretError, resolveSecretRef: async () => 'sk-proxy' };
});

const { buildAnthropicProvider, resolveLlmProviderConfig } = await import('./provider-config');
const { parseOrgConfigFiles } = await import('@/lib/org-config/loader');

const TENANT = '00000000-0000-0000-0000-0000000000b2';
const PROXY = 'https://proxy.example.com/anthropic';
const MODEL = 'claude-opus-5-5';

function llmFor(orgId: string, llmYaml: string) {
  const { org } = parseOrgConfigFiles({ orgYaml: `llm:\n${llmYaml}\n  apiKeyRef: secret:PROXY_KEY\n  defaultModel: ${MODEL}\n` });
  return resolveLlmProviderConfig(org.llm, orgId);
}

/** A streamed Messages API answer of "OK". */
function sseAnswer(): Response {
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const OPTIONS: StreamOptions = { model: MODEL, system: 'Be brief.', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as StreamOptions;

/** One turn; retries (the SDK's and zidane's) run on fake timers so a refused request fails fast. */
async function turn(provider: Provider) {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    const result = provider.stream(OPTIONS, { onText: () => {} });
    result.catch(() => {});
    await vi.runAllTimersAsync();
    return await result;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  vi.stubEnv('MULTI_TENANT', 'true');
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the agent's LLM client: redirects and the host policy", () => {
  it('does not follow a redirect from llm.baseUrl to a refused host', async () => {
    answerDns({ 'proxy.example.com': '203.0.113.10' });
    const fetch = redirectingFetch((url) =>
      url.host === 'proxy.example.com' ? new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }) : sseAnswer(),
    );
    vi.stubGlobal('fetch', fetch);
    const provider = await buildAnthropicProvider(llmFor(TENANT, `  provider: anthropic\n  baseUrl: ${PROXY}`), MODEL);
    await expect(turn(provider)).rejects.toThrow();
    expect(fetch.visited.length).toBeGreaterThan(0);
    expect(fetch.visited.every((u) => new URL(u).host === 'proxy.example.com')).toBe(true);
    for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ redirect: 'error' });
  });

  it('checks the host before every request: a name that turns internal after the build is refused', async () => {
    let address = '203.0.113.10';
    answerDns({ 'proxy.example.com': () => address });
    const fetch = vi.fn(async () => sseAnswer());
    vi.stubGlobal('fetch', fetch);
    const provider = await buildAnthropicProvider(llmFor(TENANT, `  provider: anthropic\n  baseUrl: ${PROXY}`), MODEL);
    await expect(turn(provider)).resolves.toBeDefined();
    expect(fetch).toHaveBeenCalledOnce();
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe(`${PROXY}/v1/messages`);

    address = '127.0.0.1';
    await expect(turn(provider)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('checks the host again for a retry inside one call', async () => {
    let address = '203.0.113.10';
    answerDns({ 'proxy.example.com': () => address });
    const fetch = vi.fn(async () => {
      // The name turns internal between the attempt and the SDK's retry of it.
      address = '169.254.169.254';
      return new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }), { status: 529, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const provider = await buildAnthropicProvider(llmFor(TENANT, `  provider: anthropic\n  baseUrl: ${PROXY}`), MODEL);
    await expect(turn(provider)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('still reaches the first-party endpoints, and refuses their redirects too', async () => {
    const asked = answerDns({});
    const first = vi.fn(async () => sseAnswer());
    vi.stubGlobal('fetch', first);
    for (const yaml of ['  provider: anthropic\n  baseUrl: https://api.anthropic.com', '  provider: bolt']) {
      await expect(turn(await buildAnthropicProvider(llmFor(TENANT, yaml), MODEL))).resolves.toBeDefined();
    }
    expect(first.mock.calls.map((call) => new URL(String((call as unknown[])[0])).host)).toEqual(['api.anthropic.com', 'bolt.new']);
    for (const call of first.mock.calls) expect((call as unknown[])[1]).toMatchObject({ redirect: 'error' });
    // No address check: a VPC endpoint may answer their names with private addresses.
    expect(asked).toEqual([]);

    const bounce = redirectingFetch((url) => (url.host === 'api.anthropic.com' ? new Response(null, { status: 307, headers: { location: 'http://10.0.0.5/' } }) : sseAnswer()));
    vi.stubGlobal('fetch', bounce);
    await expect(turn(await buildAnthropicProvider(llmFor(SINGLE_ORG_ID, '  provider: anthropic\n  baseUrl: https://api.anthropic.com'), MODEL))).rejects.toThrow();
    expect(bounce.visited.every((u) => new URL(u).host === 'api.anthropic.com')).toBe(true);
  });

  it("leaves the env fallback's client alone", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-env');
    const fetch = vi.fn(async () => sseAnswer());
    vi.stubGlobal('fetch', fetch);
    await turn(await buildAnthropicProvider(resolveLlmProviderConfig(undefined, SINGLE_ORG_ID), MODEL));
    expect(fetch).toHaveBeenCalledOnce();
    expect((fetch.mock.calls[0] as unknown[])[1]).not.toHaveProperty('redirect');
  });

  it('scopes every provider function that can send a request', async () => {
    const provider = await buildAnthropicProvider(llmFor(TENANT, '  provider: bolt'), MODEL);
    const functions = (o: object) => Object.keys(o).filter((k) => typeof (o as Record<string, unknown>)[k] === 'function').sort();
    // Scoped: stream, countTokens, decisions.decide. The rest shape messages or check credentials, with no network.
    // A zidane upgrade that adds one fails here: scope it in scopeProviderFetch, or add it below once read.
    expect(functions(provider)).toEqual(['assistantMessage', 'classifyError', 'countTokens', 'formatTools', 'promptMessage', 'stream', 'toolResultsMessage', 'userMessage']);
    expect(functions(provider.decisions!)).toEqual(['availability', 'decide']);
  });
});

// OpenRouter reports an error after a stream started as a chunk with
// `error` and `finish_reason: "error"`, still under the 200. zidane's
// openaiCompat() reads neither, so the turn ended on the partial text, with no
// retry and no fallback.
describe("the agent's OpenAI-compatible client: an error reported mid-stream", () => {
  const OR_MODEL = 'anthropic/claude-opus-5.5';
  const data = (chunk: unknown) => `data: ${JSON.stringify(chunk)}\n\n`;
  const ERROR = data({ error: { code: 'server_error', message: 'Provider disconnected' }, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] });
  const text = (content: string) => data({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
  const ANSWER = `${text('ARR is $1M.')}${data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}data: [DONE]\n\n`;
  const sse = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });

  const ENV_LLM = () => {
    vi.stubEnv('LLM_PROVIDER', 'openrouter');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or');
    vi.stubEnv('OPENROUTER_MODEL', OR_MODEL);
    return resolveLlmProviderConfig(undefined, SINGLE_ORG_ID);
  };

  /** One run with retries and no backoff, as zidane/run.ts runs it but for the delays. */
  async function run(provider: Provider) {
    const { createAgent } = await import('zidane');
    let streamed = '';
    const agent = createAgent({ provider, system: 'Be brief.', behavior: { retry: { maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 1 }, maxTurns: 1 } });
    const outcome = await agent.run({ prompt: 'What is ARR?', model: OR_MODEL, hooks: { 'stream:text': (h) => void (streamed += h.delta) } }).then(
      (result) => ({ result, error: null }),
      (error: unknown) => ({ result: null, error }),
    );
    return { ...outcome, streamed };
  }

  it.each([
    ['the env fallback', ENV_LLM],
    ['a stored config', () => llmFor(TENANT, '  provider: openrouter')],
  ])('retries a turn whose stream reported an error before any text, on %s', async (_name, llm) => {
    answerDns({});
    const fetch = vi.fn(async () => sse(fetch.mock.calls.length === 1 ? ERROR : ANSWER));
    vi.stubGlobal('fetch', fetch);
    const { error, streamed } = await run(await buildAnthropicProvider(llm(), OR_MODEL));
    expect(error).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(streamed).toBe('ARR is $1M.');
  });

  it('fails the turn instead of ending it on the partial text once text was shown', async () => {
    const fetch = vi.fn(async () => sse(text('Partial ans') + ERROR));
    vi.stubGlobal('fetch', fetch);
    const { result, error, streamed } = await run(await buildAnthropicProvider(ENV_LLM(), OR_MODEL));
    // Shown text blocks a resend (zidane's `reissuable`), so one request, and an error.
    expect(fetch).toHaveBeenCalledOnce();
    expect(streamed).toBe('Partial ans');
    expect(result).toBeNull();
    expect(String(error)).toContain('The endpoint reported an error mid-stream: Provider disconnected');
  });

  it('classifies the error as retryable, and leaves the rest to openaiCompat', async () => {
    const provider = await buildAnthropicProvider(ENV_LLM(), OR_MODEL);
    vi.stubGlobal('fetch', vi.fn(async () => sse(ERROR)));
    const err = await provider.stream(OPTIONS, { onText: () => {} }).catch((e: unknown) => e);
    expect(provider.classifyError!(err)).toEqual({ kind: 'provider_error', providerCode: 'server_error', message: 'The endpoint reported an error mid-stream: Provider disconnected', retryable: true });
    expect(provider.classifyError!(new Error('x'))).toBeNull();
  });
});
