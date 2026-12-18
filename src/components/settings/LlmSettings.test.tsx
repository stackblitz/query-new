// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { parse } from 'yaml';
import { LlmFormSchema } from '@/lib/org-config/llm-form';

/** LLM settings form over a fake /api/admin/llm, /api/admin/llm/test and /api/admin/org-secrets. */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { LlmSettings } = await import('./LlmSettings');

const PACK_LLM = LlmFormSchema.parse(parse(readFileSync(join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8')).llm);
const ACME_LLM = { provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC', models: [], defaultModel: 'claude-opus-5-5' };

interface Loaded {
  version: number | null;
  packOwned: boolean;
  llm: unknown;
  error: string | null;
  deploymentDefaults?: boolean;
}

let loaded: Loaded;
let putResponse: { status: number; body: unknown };
let testResponse: { status: number; body: unknown };
let puts: Record<string, unknown>[];
let tests: Record<string, unknown>[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? 'GET';
  if (url === '/api/admin/org-secrets') {
    return json({
      available: true,
      secrets: ['ANTHROPIC', 'GATEWAY', 'BOLT'].map((name) => ({ name, updatedAt: '2026-11-01T00:00:00Z' })),
      referencedNames: [],
    });
  }
  if (url === '/api/admin/llm' && method === 'GET') return json(loaded);
  if (url === '/api/admin/llm' && method === 'PUT') {
    puts.push(JSON.parse(String(init?.body)));
    return json(putResponse.body, putResponse.status);
  }
  if (url === '/api/admin/llm/test' && method === 'POST') {
    tests.push(JSON.parse(String(init?.body)));
    return json(testResponse.body, testResponse.status);
  }
  throw new Error(`unexpected ${method} ${url}`);
}

beforeEach(() => {
  loaded = { version: 7, packOwned: false, llm: ACME_LLM, error: null, deploymentDefaults: true };
  putResponse = { status: 200, body: { version: 8 } };
  testResponse = { status: 200, body: { ok: true, outcome: 'ok', message: 'api.anthropic.com answered with claude-opus-5-5.', model: 'claude-opus-5-5', endpoint: 'api.anthropic.com' } };
  puts = [];
  tests = [];
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toast.success.mockClear();
});

async function renderLoaded() {
  render(<LlmSettings />);
  return screen.findByLabelText('Provider');
}
const save = () => fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));

describe('LlmSettings', () => {
  it('uses the provider chosen in setup and its saved key without asking for them again', async () => {
    loaded = { version: 2, packOwned: false, llm: null, error: null, deploymentDefaults: false };
    render(<LlmSettings initialProvider="anthropic" initialKeyRef="secret:ANTHROPIC" />);
    expect(await screen.findByLabelText('Provider')).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('API key')).toHaveProperty('value', 'secret:ANTHROPIC');
    expect(screen.queryByText(/Save the API key as an org secret/)).toBeNull();
  });

  it('shows the stored values and saves edits against the loaded version', async () => {
    expect(await renderLoaded()).toHaveProperty('value', 'anthropic');
    expect(screen.getByLabelText('API key')).toHaveProperty('value', 'secret:ANTHROPIC');
    expect(screen.queryByLabelText(/^Region/)).toBeNull();
    expect(screen.queryByText(/pack will no longer re-sync/)).toBeNull();

    fireEvent.change(screen.getByLabelText(/^Fast model/), { target: { value: ' claude-haiku-4-5 ' } });
    save();
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(puts).toEqual([
      { expectedVersion: 7, llm: { provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC', models: [], defaultModel: 'claude-opus-5-5', fastModel: 'claude-haiku-4-5' } },
    ]);
  });

  it("loads a pack's Bedrock settings and saves them back unchanged", async () => {
    loaded = { version: 3, packOwned: true, llm: PACK_LLM, error: null };
    expect(await renderLoaded()).toHaveProperty('value', 'bedrock');
    expect(screen.getByText(/pack will no longer re-sync/)).toBeTruthy();
    expect(screen.getByLabelText(/^Region/)).toHaveProperty('value', 'us-east-1');
    expect(screen.getByLabelText(/^Inference profile/)).toHaveProperty('value', 'us');
    // An env: reference isn't an org secret, and stays selected.
    expect(screen.getByLabelText('API key')).toHaveProperty('value', 'env:AWS_BEARER_TOKEN_BEDROCK');
    expect(screen.getByRole('option', { name: 'env:AWS_BEARER_TOKEN_BEDROCK (not an org secret)' })).toBeTruthy();
    const fable = screen.getByRole('group', { name: 'Model 2' });
    expect(within(fable).getByLabelText('Bedrock project (optional)')).toHaveProperty('value', 'proj_example0000000000000');
    expect(within(fable).getByLabelText('Enabled')).toHaveProperty('checked', false);
    expect(within(fable).getByLabelText('Admins only')).toHaveProperty('checked', true);

    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(LlmFormSchema.parse(puts[0].llm)).toEqual(PACK_LLM);
  });

  it('starts from the defaults when no LLM settings are saved', async () => {
    loaded = { version: 2, packOwned: false, llm: null, error: null, deploymentDefaults: true };
    await renderLoaded();
    expect(screen.getByText(/runs use this deployment's environment settings/)).toBeTruthy();
    expect(screen.getByLabelText('API key')).toHaveProperty('value', '');
    expect(screen.getByRole('option', { name: 'Deployment default (env:ANTHROPIC_API_KEY)' })).toBeTruthy();
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ expectedVersion: 2, llm: { provider: 'anthropic', models: [], defaultModel: 'claude-opus-5-5' } });
  });

  // Another org has no deployment default key to fall back on.
  it('offers another org no deployment default, and says its LLM features are off until it saves a key', async () => {
    loaded = { version: 2, packOwned: false, llm: null, error: null, deploymentDefaults: false };
    await renderLoaded();
    expect(screen.getByText(/No LLM is set up, so chat and every other LLM feature are off/)).toBeTruthy();
    expect(screen.queryByText(/runs use this deployment's environment settings/)).toBeNull();
    expect(screen.queryByRole('option', { name: /Deployment default/ })).toBeNull();
    expect(screen.getByRole('option', { name: 'Choose an org secret…' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'secret:ANTHROPIC' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ expectedVersion: 2, llm: { provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC', models: [], defaultModel: 'claude-opus-5-5' } });
    cleanup();
    loaded = { version: null, packOwned: false, llm: null, error: null, deploymentDefaults: false };
    render(<LlmSettings />);
    expect(await screen.findByText(/No org config is saved yet, so LLM features stay off/)).toBeTruthy();
  });

  it('switching to Anthropic drops the Bedrock-only region and profile', async () => {
    loaded = { version: 3, packOwned: false, llm: PACK_LLM, error: null };
    fireEvent.change(await renderLoaded(), { target: { value: 'anthropic' } });
    fireEvent.change(screen.getByLabelText(/^Base URL/), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'secret:ANTHROPIC' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    const llm = puts[0].llm as Record<string, unknown>;
    expect(llm).toMatchObject({ provider: 'anthropic', apiKeyRef: 'secret:ANTHROPIC' });
    expect(llm).not.toHaveProperty('region');
    expect(llm).not.toHaveProperty('inferenceProfile');
    expect(llm).not.toHaveProperty('baseUrl');
  });

  it("switching provider clears the previous provider's endpoint and deployment key, keeping a gateway and org secrets", async () => {
    loaded = { version: 3, packOwned: false, llm: PACK_LLM, error: null };
    const provider = await renderLoaded();
    fireEvent.change(provider, { target: { value: 'anthropic' } });
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('value', '');
    expect(screen.getByLabelText('API key')).toHaveProperty('value', '');
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].llm).toEqual({ provider: 'anthropic', models: expect.any(Array), defaultModel: 'claude-opus-5-5', fastModel: 'claude-haiku-4-5', judgeModel: 'claude-sonnet-4-6' });

    // The save reloaded the stored Bedrock settings. Back to Bedrock from Anthropic: api.anthropic.com goes too.
    await waitFor(() => expect(provider).toHaveProperty('value', 'bedrock'));
    fireEvent.change(provider, { target: { value: 'anthropic' } });
    fireEvent.change(screen.getByLabelText(/^Base URL/), { target: { value: 'https://API.anthropic.com' } });
    fireEvent.change(provider, { target: { value: 'bedrock' } });
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('value', '');

    fireEvent.change(screen.getByLabelText(/^Base URL/), { target: { value: 'https://gateway.acme.com' } });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'secret:GATEWAY' } });
    fireEvent.change(provider, { target: { value: 'anthropic' } });
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('value', 'https://gateway.acme.com');
    expect(screen.getByLabelText('API key')).toHaveProperty('value', 'secret:GATEWAY');
  });

  it("says what each provider's key is and links to where to get one", async () => {
    const provider = await renderLoaded();
    expect(screen.getByText(/An Anthropic API key \(it starts with sk-ant-\)/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Get an Anthropic key' }).getAttribute('href')).toBe('https://console.anthropic.com/settings/keys');
    fireEvent.change(provider, { target: { value: 'openrouter' } });
    expect(screen.getByRole('link', { name: 'Get an OpenRouter key' }).getAttribute('href')).toBe('https://openrouter.ai/settings/keys');
  });

  it('offers Bolt with an org secret as the key, never a deployment default, and its tier aliases as models', async () => {
    // The deployment's own org: Bolt still has no default key to fall back on.
    fireEvent.change(await renderLoaded(), { target: { value: 'bolt' } });
    expect(screen.queryByLabelText(/^Region/)).toBeNull();
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('placeholder', 'https://bolt.new/api/inference');
    expect(screen.queryByRole('option', { name: /Deployment default/ })).toBeNull();
    expect(screen.getByRole('option', { name: 'Choose an org secret…' })).toBeTruthy();
    expect(screen.getByText(/A Bolt API token with the inference scope/)).toBeTruthy();
    expect(screen.getByText(/Bolt takes a tier alias as the model ID: standard, max or forge/)).toBeTruthy();
    expect(screen.getByLabelText(/^Fast model/)).toHaveProperty('placeholder', 'standard');
    expect(screen.getByLabelText(/^Judge model/)).toHaveProperty('placeholder', 'standard');

    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'secret:BOLT' } });
    fireEvent.change(screen.getByLabelText('Default model'), { target: { value: 'max' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({ expectedVersion: 7, llm: { provider: 'bolt', apiKeyRef: 'secret:BOLT', models: [], defaultModel: 'max' } });
  });

  it("switching the pack's Bedrock settings to Bolt drops the Bedrock endpoint, region, profile, key and models", async () => {
    loaded = { version: 3, packOwned: false, llm: PACK_LLM, error: null, deploymentDefaults: true };
    fireEvent.change(await renderLoaded(), { target: { value: 'bolt' } });
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('value', '');
    expect(screen.getByLabelText('API key')).toHaveProperty('value', '');
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    const llm = puts[0].llm as Record<string, unknown>;
    // Bolt refuses the pack's model ids: its own default, and standard for the helpers.
    expect(llm).toMatchObject({ provider: 'bolt', models: [], defaultModel: 'standard' });
    for (const key of ['region', 'inferenceProfile', 'baseUrl', 'apiKeyRef', 'fastModel', 'judgeModel']) expect(llm).not.toHaveProperty(key);
  });

  it('switching from Bolt drops its tier aliases', async () => {
    loaded = { version: 3, packOwned: false, llm: { provider: 'bolt', apiKeyRef: 'secret:BOLT', models: [{ id: 'max', adminOnly: false, enabled: true }], defaultModel: 'max', fastModel: 'forge', judgeModel: 'max' }, error: null, deploymentDefaults: true };
    fireEvent.change(await renderLoaded(), { target: { value: 'anthropic' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].llm).toEqual({ provider: 'anthropic', apiKeyRef: 'secret:BOLT', models: [], defaultModel: 'claude-opus-5-5' });
  });

  it("switching the pack's Bedrock settings to OpenAI-compatible drops the Bedrock fields, key and Claude models", async () => {
    loaded = { version: 3, packOwned: false, llm: PACK_LLM, error: null, deploymentDefaults: true };
    const provider = await renderLoaded();
    fireEvent.change(provider, { target: { value: 'openai' } });
    expect(screen.queryByLabelText(/^Region/)).toBeNull();
    expect(screen.queryByLabelText(/^Inference profile/)).toBeNull();
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('value', '');
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('placeholder', 'https://api.openai.com/v1');
    expect(screen.getByLabelText('API key')).toHaveProperty('value', '');
    expect(screen.getByText('Deployment default (env:OPENAI_API_KEY)')).toBeTruthy();
    // No Claude id carries over: the endpoint serves its own models.
    expect(screen.getByLabelText('Default model')).toHaveProperty('value', '');

    fireEvent.change(screen.getByLabelText(/^Base URL/), { target: { value: 'https://api.openai.com/v1' } });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'secret:GATEWAY' } });
    fireEvent.change(screen.getByLabelText('Default model'), { target: { value: 'gpt-test' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    const llm = puts[0].llm as Record<string, unknown>;
    expect(llm).toEqual({ provider: 'openai', apiKeyRef: 'secret:GATEWAY', baseUrl: 'https://api.openai.com/v1', models: [], defaultModel: 'gpt-test' });
    expect(LlmFormSchema.safeParse(llm).success).toBe(true);
  });

  it('switching from OpenAI-compatible drops its endpoint and models, keeping an org secret', async () => {
    loaded = { version: 3, packOwned: false, llm: { provider: 'openai', apiKeyRef: 'secret:GATEWAY', baseUrl: 'https://api.openai.com/v1', models: [], defaultModel: 'gpt-test', fastModel: 'gpt-mini' }, error: null, deploymentDefaults: true };
    fireEvent.change(await renderLoaded(), { target: { value: 'anthropic' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].llm).toEqual({ provider: 'anthropic', apiKeyRef: 'secret:GATEWAY', models: [], defaultModel: 'claude-opus-5-5' });
  });

  it('offers OpenRouter with its endpoint, its deployment key and its model slugs', async () => {
    loaded = { version: 3, packOwned: false, llm: PACK_LLM, error: null, deploymentDefaults: true };
    fireEvent.change(await renderLoaded(), { target: { value: 'openrouter' } });
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('value', '');
    expect(screen.getByLabelText(/^Base URL/)).toHaveProperty('placeholder', 'https://openrouter.ai/api/v1');
    expect(screen.getByText('Deployment default (env:OPENROUTER_API_KEY)')).toBeTruthy();
    expect(screen.getByLabelText('Default model')).toHaveProperty('placeholder', 'anthropic/claude-opus-5.5');
    fireEvent.change(screen.getByLabelText('Default model'), { target: { value: 'anthropic/claude-opus-5.5' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    const llm = puts[0].llm as Record<string, unknown>;
    expect(llm).toEqual({ provider: 'openrouter', models: [], defaultModel: 'anthropic/claude-opus-5.5' });
    expect(LlmFormSchema.safeParse(llm).success).toBe(true);
  });

  it('adds and removes models, and offers the listed ones as the default', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    const first = screen.getByRole('group', { name: 'Model 1' });
    fireEvent.change(within(first).getByLabelText('Model ID'), { target: { value: 'claude-opus-5-5' } });
    fireEvent.change(within(first).getByLabelText('Label (optional)'), { target: { value: 'Opus' } });
    const second = screen.getByRole('group', { name: 'Model 2' });
    fireEvent.change(within(second).getByLabelText('Model ID'), { target: { value: 'claude-fable-5' } });
    fireEvent.click(within(second).getByLabelText('Admins only'));
    expect(screen.getByLabelText('Default model').tagName).toBe('SELECT');
    expect(within(screen.getByLabelText('Default model')).getAllByRole('option').map((o) => o.textContent)).toEqual(['claude-opus-5-5', 'claude-fable-5']);
    fireEvent.change(screen.getByLabelText('Default model'), { target: { value: 'claude-fable-5' } });
    // Not on Bedrock: no project field.
    expect(within(second).queryByLabelText('Bedrock project (optional)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Model 1' }));
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect((puts[0].llm as Record<string, unknown>).models).toEqual([{ id: 'claude-fable-5', adminOnly: true, enabled: true }]);
    expect((puts[0].llm as Record<string, unknown>).defaultModel).toBe('claude-fable-5');
  });

  it('adds a provider, runs a model on it, and falls back to it', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /Add provider/ }));
    const provider = screen.getByRole('group', { name: 'Provider 1' });
    fireEvent.change(within(provider).getByLabelText('Provider ID'), { target: { value: 'oai' } });
    fireEvent.change(within(provider).getByLabelText('Type'), { target: { value: 'openai' } });
    expect(within(provider).getByLabelText('Base URL (optional)')).toHaveProperty('placeholder', 'https://api.openai.com/v1');
    expect(within(provider).queryByLabelText('Region (optional)')).toBeNull();
    fireEvent.change(within(provider).getByLabelText('API key'), { target: { value: 'secret:GATEWAY' } });

    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    const first = screen.getByRole('group', { name: 'Model 1' });
    fireEvent.change(within(first).getByLabelText('Model ID'), { target: { value: 'claude-opus-5-5' } });
    const second = screen.getByRole('group', { name: 'Model 2' });
    fireEvent.change(within(second).getByLabelText('Model ID'), { target: { value: 'gpt' } });
    expect(within(within(second).getByLabelText('Served by')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Primary (Anthropic API)', 'oai (OpenAI-compatible)']);
    fireEvent.change(within(second).getByLabelText('Served by'), { target: { value: 'oai' } });
    fireEvent.change(within(second).getByLabelText('Model ID sent (optional)'), { target: { value: 'gpt-6.2-sol' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Model 1 fallbacks' })).getByLabelText('gpt'));
    fireEvent.change(screen.getByLabelText('Default model'), { target: { value: 'claude-opus-5-5' } });

    // Renaming the provider keeps its model on it; renaming the model keeps it a fallback.
    fireEvent.change(within(provider).getByLabelText('Provider ID'), { target: { value: 'openai-gw' } });
    fireEvent.change(within(second).getByLabelText('Model ID'), { target: { value: 'gpt-sol' } });

    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    const llm = puts[0].llm as Record<string, unknown>;
    expect(llm.providers).toEqual([{ id: 'openai-gw', provider: 'openai', apiKeyRef: 'secret:GATEWAY' }]);
    expect(llm.models).toEqual([
      { id: 'claude-opus-5-5', adminOnly: false, enabled: true, fallbacks: ['gpt-sol'] },
      { id: 'gpt-sol', model: 'gpt-6.2-sol', provider: 'openai-gw', adminOnly: false, enabled: true },
    ]);
    expect(LlmFormSchema.safeParse(llm).success).toBe(true);
  });

  // Found testing the page by hand: naming a new provider moved every primary model onto it.
  it('leaves the primary provider\'s models where they are when a new provider is named', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    const model = screen.getByRole('group', { name: 'Model 1' });
    fireEvent.change(within(model).getByLabelText('Model ID'), { target: { value: 'claude-opus-5-5' } });
    fireEvent.click(screen.getByRole('button', { name: /Add provider/ }));
    const provider = screen.getByRole('group', { name: 'Provider 1' });
    for (const id of ['o', 'oa', 'oai']) fireEvent.change(within(provider).getByLabelText('Provider ID'), { target: { value: id } });
    expect(within(model).getByLabelText('Served by')).toHaveProperty('value', '');
    // Renaming it once it has a model still carries the model along.
    fireEvent.change(within(model).getByLabelText('Served by'), { target: { value: 'oai' } });
    fireEvent.change(within(provider).getByLabelText('Provider ID'), { target: { value: 'openai-gw' } });
    expect(within(model).getByLabelText('Served by')).toHaveProperty('value', 'openai-gw');
  });

  // Review of #646: retyping an id passes through '' (the primary's) and other providers' ids.
  it("keeps a provider's models on it while its id is cleared and retyped, or passes through another provider's id", async () => {
    loaded = {
      version: 3,
      packOwned: false,
      error: null,
      deploymentDefaults: true,
      llm: {
        ...ACME_LLM,
        providers: [{ id: 'a', provider: 'openai', apiKeyRef: 'secret:GATEWAY' }, { id: 'b', provider: 'openai', apiKeyRef: 'secret:GATEWAY' }],
        models: [{ id: 'claude-opus-5-5', adminOnly: false, enabled: true }, { id: 'ga', provider: 'a', adminOnly: false, enabled: true }, { id: 'gb', provider: 'b', adminOnly: false, enabled: true }],
      },
    };
    await renderLoaded();
    const idOf = (n: number) => within(screen.getByRole('group', { name: `Provider ${n}` })).getByLabelText('Provider ID');
    const servedBy = (n: number) => within(screen.getByRole('group', { name: `Model ${n}` })).getByLabelText('Served by');
    for (const id of ['a', 'd']) fireEvent.change(idOf(2), { target: { value: id } });
    expect([1, 2, 3].map((n) => (servedBy(n) as HTMLSelectElement).value)).toEqual(['', 'a', 'd']);
    for (const id of ['', 'c']) fireEvent.change(idOf(1), { target: { value: id } });
    expect([1, 2, 3].map((n) => (servedBy(n) as HTMLSelectElement).value)).toEqual(['', 'c', 'd']);
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect((puts[0].llm as { models: { provider?: string }[] }).models.map((m) => m.provider)).toEqual([undefined, 'c', 'd']);
  });

  it('moves a removed provider\'s models to the primary provider, and drops a removed model from fallbacks', async () => {
    loaded = {
      version: 3,
      packOwned: false,
      error: null,
      deploymentDefaults: true,
      llm: {
        ...ACME_LLM,
        providers: [{ id: 'oai', provider: 'openai', apiKeyRef: 'secret:GATEWAY' }],
        models: [{ id: 'claude-opus-5-5', adminOnly: false, enabled: true, fallbacks: ['gpt', 'x'] }, { id: 'gpt', provider: 'oai', adminOnly: false, enabled: true }, { id: 'x', adminOnly: false, enabled: true }],
      },
    };
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Provider 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Model 3' }));
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    const llm = puts[0].llm as Record<string, unknown>;
    expect(llm).not.toHaveProperty('providers');
    expect(llm.models).toEqual([
      { id: 'claude-opus-5-5', adminOnly: false, enabled: true, fallbacks: ['gpt'] },
      { id: 'gpt', adminOnly: false, enabled: true },
    ]);
  });

  it('lets the default be typed when no models are listed, even with one stored', async () => {
    await renderLoaded();
    const input = screen.getByLabelText('Default model');
    expect(input.tagName).toBe('INPUT');
    expect(input).toHaveProperty('value', 'claude-opus-5-5');
    fireEvent.change(input, { target: { value: 'claude-sonnet-5-5' } });
    save();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0].llm).toEqual({ ...ACME_LLM, defaultModel: 'claude-sonnet-5-5' });
  });

  it('tests the unsaved settings and says what happened', async () => {
    await renderLoaded();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'secret:GATEWAY' } });
    fireEvent.click(screen.getByRole('button', { name: /^Test$/ }));
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Connectedapi.anthropic.com answered with claude-opus-5-5.');
    expect(tests).toEqual([{ llm: { ...ACME_LLM, apiKeyRef: 'secret:GATEWAY' } }]);
    expect(puts).toEqual([]);

    testResponse = { status: 200, body: { ok: false, outcome: 'auth_failed', message: 'api.anthropic.com rejected the API key from secret:GATEWAY (401).' } };
    fireEvent.click(screen.getByRole('button', { name: /^Test$/ }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Authentication failed'));
  });

  it('shows why a test was refused', async () => {
    testResponse = { status: 400, body: { error: 'Invalid LLM settings', issues: [{ path: 'llm.apiKeyRef', message: 'Must be set to a "secret:NAME" ref' }] } };
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: /^Test$/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Invalid LLM settings');
    expect(alert.textContent).toContain('llm.apiKeyRef: Must be set to a "secret:NAME" ref');
  });

  it('shows a refused save, with Reload when someone else saved first', async () => {
    putResponse = { status: 409, body: { error: 'The org config was saved by someone else since you opened this page.' } };
    await renderLoaded();
    save();
    expect((await screen.findByRole('alert')).textContent).toContain('saved by someone else');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('asks for Company & sign-in first when no org config is saved, and edits nothing that does not validate', async () => {
    loaded = { version: null, packOwned: false, llm: null, error: null, deploymentDefaults: true };
    render(<LlmSettings />);
    expect(await screen.findByText(/No org config is saved yet, so the LLM uses this deployment's defaults/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Company & sign-in' }).getAttribute('href')).toBe('/settings/admin/company');
    cleanup();
    loaded = { version: 5, packOwned: false, llm: null, error: 'llm.provider: Invalid option' };
    render(<LlmSettings />);
    expect((await screen.findByRole('alert')).textContent).toContain("don't validate");
    expect(screen.getByText('llm.provider: Invalid option')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save$/ })).toBeNull();
  });
});
