import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { LlmFormSchema } from '@/lib/org-config/llm-form';

/**
 * The LLM settings test over the real SDK client and provider-config, with
 * fetch stubbed: checks where the request goes, with which key and model id,
 * on both providers, and how each failure reads.
 */

// Not the deployment's org (SINGLE_ORG_ID, a default of many org params), so a
// dropped org id fails the check below. The pack's tests use the deployment's
// own org: their env: key is its. The pack is the neutral Example Co fixture,
// whose llm section has the shape of a production Bedrock pack.
const ORG = '00000000-0000-0000-0000-0000000000a1';
const DEPLOYMENT_ORG = SINGLE_ORG_ID;
const tested = vi.hoisted(() => ({ org: '' }));

vi.mock('@/lib/org-config/secrets', () => {
  class OrgSecretError extends Error {}
  return {
    OrgSecretError,
    resolveSecretRef: async (ref: string, orgId: string) => {
      if (orgId !== tested.org) throw new Error(`read from ${orgId}, not the tested org`);
      if (ref === 'secret:MISSING') throw new OrgSecretError('Org secret "MISSING" is not set');
      return `key-for-${ref}`;
    },
  };
});

const { testLlmConnection, LLM_TEST_TIMEOUT_MS } = await import('./test-llm-connection');

const PACK_LLM = LlmFormSchema.parse(parse(readFileSync(join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8')).llm);
const ANTHROPIC = LlmFormSchema.parse({ provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC', defaultModel: 'claude-opus-5-5' });

let requests: { url: string; headers: Headers; body: Record<string, unknown> }[];
let respond: (signal: AbortSignal | undefined) => Promise<Response>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const MESSAGE = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
const apiError = (status: number, message: string) => json({ type: 'error', error: { type: 'x', message } }, status);

beforeEach(() => {
  tested.org = ORG;
  requests = [];
  respond = async () => json(MESSAGE);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return respond(init.signal ?? undefined);
  }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('testLlmConnection', () => {
  it('sends one small request to the direct API with the configured key', async () => {
    const result = await testLlmConnection(ORG, ANTHROPIC);
    expect(result).toEqual({ ok: true, outcome: 'ok', message: 'api.anthropic.com answered with claude-opus-5-5.', model: 'claude-opus-5-5', endpoint: 'api.anthropic.com' });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(requests[0].headers.get('x-api-key')).toBe('key-for-secret:ANTHROPIC');
    expect(requests[0].headers.get('authorization')).toBeNull();
    expect(requests[0].body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 16 });
  });

  it("tests a pack's Bedrock settings on bedrock-runtime with the profiled id", async () => {
    tested.org = DEPLOYMENT_ORG;
    const result = await testLlmConnection(DEPLOYMENT_ORG, PACK_LLM);
    expect(result).toMatchObject({ ok: true, model: 'us.anthropic.claude-opus-5-5', endpoint: 'bedrock-runtime.us-east-1.amazonaws.com' });
    expect(requests[0].url).toBe('https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages');
    expect(requests[0].headers.get('x-api-key')).toBe('key-for-env:AWS_BEARER_TOKEN_BEDROCK');
    expect(requests[0].body.model).toBe('us.anthropic.claude-opus-5-5');
  });

  it("uses Mantle in the region without a profile, and pins the default model's project", async () => {
    const llm = LlmFormSchema.parse({
      provider: 'bedrock',
      region: 'eu-west-1',
      apiKeyRef: 'secret:BEDROCK',
      models: [{ id: 'claude-fable-5', workspaceId: 'proj_1' }],
      defaultModel: 'claude-fable-5',
    });
    expect(await testLlmConnection(ORG, llm)).toMatchObject({ ok: true, model: 'anthropic.claude-fable-5', endpoint: 'bedrock-mantle.eu-west-1.api.aws' });
    expect(requests[0].url).toBe('https://bedrock-mantle.eu-west-1.api.aws/anthropic/v1/messages');
    expect(requests[0].headers.get('anthropic-workspace-id')).toBe('proj_1');
  });

  it('reports settings the client refuses without sending anything', async () => {
    expect(await testLlmConnection(ORG, { ...ANTHROPIC, apiKeyRef: 'secret:MISSING' })).toMatchObject({
      ok: false,
      outcome: 'config',
      message: 'llm.apiKeyRef: Org secret "MISSING" is not set',
    });
    const fable = LlmFormSchema.parse({ provider: 'bedrock', apiKeyRef: 'secret:BEDROCK', defaultModel: 'claude-fable-5' });
    expect(await testLlmConnection(ORG, fable)).toMatchObject({ outcome: 'config', message: expect.stringContaining('requires its llm.models[].workspaceId') });
    expect(requests).toEqual([]);
  });

  it.each([401, 403])('reports a rejected key (%i) by its reference, never its value', async (status) => {
    respond = async () => apiError(status, 'invalid x-api-key key-for-secret:ANTHROPIC');
    const result = await testLlmConnection(ORG, ANTHROPIC);
    expect(result).toMatchObject({ ok: false, outcome: 'auth_failed', message: `api.anthropic.com rejected the API key from secret:ANTHROPIC (${status}).` });
  });

  it('reports an unknown model: a 404, or a 400 about the model', async () => {
    respond = async () => apiError(404, 'model: claude-opus-5-5');
    expect(await testLlmConnection(ORG, ANTHROPIC)).toMatchObject({ outcome: 'model_not_found', message: expect.stringContaining("doesn't serve claude-opus-5-5 (404)") });
    respond = async () => apiError(400, 'The provided model identifier is invalid.');
    tested.org = DEPLOYMENT_ORG;
    expect(await testLlmConnection(DEPLOYMENT_ORG, PACK_LLM)).toMatchObject({ outcome: 'model_not_found', message: "bedrock-runtime.us-east-1.amazonaws.com doesn't serve us.anthropic.claude-opus-5-5 (400). Check the model and provider settings." });
    // A 400 about a parameter the model refuses is not an unknown model.
    respond = async () => apiError(400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
    tested.org = ORG;
    expect(await testLlmConnection(ORG, ANTHROPIC)).toMatchObject({ outcome: 'error', message: 'api.anthropic.com answered 400. Check the provider settings or contact its operator.' });
  });

  it('reports other provider errors without echoing the response body', async () => {
    respond = async () => apiError(500, 'upstream said key-for-secret:ANTHROPIC was odd; private upstream detail');
    const result = await testLlmConnection(ORG, ANTHROPIC);
    expect(result).toMatchObject({ ok: false, outcome: 'error', message: expect.stringContaining('answered 500') });
    expect(result.message).not.toContain('private upstream detail');
    expect(result.message).not.toContain('key-for-secret:ANTHROPIC');
  });

  it('reports an unreachable endpoint', async () => {
    respond = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await testLlmConnection(ORG, ANTHROPIC)).toMatchObject({ ok: false, outcome: 'unreachable' });
  });

  it('gives up after the timeout', async () => {
    vi.useFakeTimers();
    respond = (signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const pending = testLlmConnection(ORG, ANTHROPIC);
    await vi.advanceTimersByTimeAsync(LLM_TEST_TIMEOUT_MS + 1000);
    expect(await pending).toMatchObject({ ok: false, outcome: 'timeout', message: 'No answer from api.anthropic.com within 20 seconds.' });
    expect(requests).toHaveLength(1);
  });

  it('shows a base URL as its host alone', async () => {
    // Built by hand: the form refuses a base URL with credentials; this is the check behind it.
    const llm = { ...LlmFormSchema.parse(ANTHROPIC), baseUrl: 'https://user:pw@gateway.acme.com/anthropic' };
    const result = await testLlmConnection(ORG, llm);
    expect(result.endpoint).toBe('gateway.acme.com');
    expect(JSON.stringify(result)).not.toContain('pw');
  });

  describe('bolt', () => {
    const BOLT = LlmFormSchema.parse({ provider: 'bolt', apiKeyRef: 'secret:BOLT', defaultModel: 'max' });

    it('sends the token as a Bearer header to bolt.new, with the tier alias as the model', async () => {
      expect(await testLlmConnection(ORG, BOLT)).toEqual({ ok: true, outcome: 'ok', message: 'bolt.new answered with max.', model: 'max', endpoint: 'bolt.new' });
      expect(requests[0].url).toBe('https://bolt.new/api/inference/v1/messages');
      expect(requests[0].headers.get('authorization')).toBe('Bearer key-for-secret:BOLT');
      expect(requests[0].headers.get('x-api-key')).toBeNull();
      expect(requests[0].body).toMatchObject({ model: 'max', max_tokens: 16 });
    });

    // 404: a production build. 405: the page a deployment without the route falls through to (bolt.new today).
    it.each([404, 405])('reports a deployment without the inference API (%i)', async (status) => {
      respond = async () => new Response('<!DOCTYPE html><html></html>', { status, headers: { 'Content-Type': 'text/html' } });
      expect(await testLlmConnection(ORG, BOLT)).toMatchObject({
        ok: false,
        outcome: 'unreachable',
        message: `bolt.new has no inference API (${status}). Bolt serves it on staging and local deployments only for now; set the base URL to one through the org config import.`,
      });
    });

    it.each([
      [401, 'unauthorized'],
      [403, 'insufficient-scope'],
    ])('says how to get a working token when Bolt rejects it (%i)', async (status, error) => {
      respond = async () => json({ error }, status);
      expect(await testLlmConnection(ORG, BOLT)).toMatchObject({
        ok: false,
        outcome: 'auth_failed',
        message: `bolt.new rejected the API key from secret:BOLT (${status}). Bolt takes an API token with the inference scope, valid for 30 days: mint one in Bolt under Settings → General → API tokens and save it to that secret.`,
      });
    });

    it("reports Bolt's refused model without echoing provider details", async () => {
      respond = async () => json({ error: 'invalid_request', message: 'Unknown model "claude-opus-5-5". Use one of: standard, max, forge. (key-for-secret:BOLT)' }, 400);
      const result = await testLlmConnection(ORG, { ...BOLT, defaultModel: 'claude-opus-5-5' });
      expect(result).toMatchObject({ ok: false, outcome: 'model_not_found', message: "bolt.new doesn't serve claude-opus-5-5 (400). Check the model and provider settings." });
      expect(result.message).not.toContain('Use one of:');
      expect(result.message).not.toContain('key-for-secret:BOLT');
    });
  });
});
