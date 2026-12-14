import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import type { LlmSection } from './schema';

const secretNames = vi.hoisted(() => vi.fn(async (_orgId: string) => [{ name: 'ANTHROPIC', updatedAt: new Date() }]));
vi.mock('@/lib/org-config/secrets', async () => ({
  // The real refusal message: the store's (store.ts envRefIssues).
  envRefRefusal: (await vi.importActual<typeof import('./secrets')>('./secrets')).envRefRefusal,
  listOrgSecretNames: secretNames,
}));
vi.mock('@/lib/db', () => ({ db: {} }));

const { llmSaveIssue, NO_KEY_REFUSAL } = await import('./llm-checks');
const { envRefRefusal } = await import('./secrets');

const OTHER_ORG = '00000000-0000-0000-0000-0000000000a1';
const LLM = { provider: 'anthropic' as const, models: [], defaultModel: 'claude-opus-5-5' };
const noOffHost = () => null;

beforeEach(() => {
  vi.unstubAllEnvs();
  secretNames.mockClear();
});

describe('llmSaveIssue', () => {
  // Otherwise the "is not set on this deployment" check would tell another
  // org's admin which of the deployment's env vars exist.
  it("refuses another org's env: apiKeyRef the same whether its variable is set or not", async () => {
    for (const value of ['set', '']) {
      vi.stubEnv('PROBED_VAR', value);
      vi.stubEnv('ANTHROPIC_API_KEY', value);
      for (const ref of ['env:PROBED_VAR', 'env:ANTHROPIC_API_KEY', 'env:AWS_BEARER_TOKEN_BEDROCK']) {
        expect(await llmSaveIssue(OTHER_ORG, { ...LLM, apiKeyRef: ref }, null, noOffHost)).toEqual({ path: 'apiKeyRef', message: envRefRefusal(ref) });
      }
    }
  });

  it("checks the deployment's own org's env: apiKeyRef against its env, as before", async () => {
    vi.stubEnv('PROBED_VAR', '');
    expect(await llmSaveIssue(SINGLE_ORG_ID, { ...LLM, apiKeyRef: 'env:PROBED_VAR' }, null, noOffHost)).toEqual({
      path: 'apiKeyRef',
      message: expect.stringContaining('PROBED_VAR is not set on this deployment'),
    });
    vi.stubEnv('PROBED_VAR', 'set');
    expect(await llmSaveIssue(SINGLE_ORG_ID, { ...LLM, apiKeyRef: 'env:PROBED_VAR' }, null, noOffHost)).toBeNull();
  });

  // Only the deployment's own org has a default key.
  it('refuses another org a section without apiKeyRef, though the env has the key, and saves its own secret: key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    expect(await llmSaveIssue(OTHER_ORG, LLM, null, noOffHost)).toEqual({ path: 'apiKeyRef', message: NO_KEY_REFUSAL });
    expect(NO_KEY_REFUSAL).toContain('Settings → Admin → Secrets');
    expect(await llmSaveIssue(OTHER_ORG, { ...LLM, apiKeyRef: 'secret:ANTHROPIC' }, null, noOffHost)).toBeNull();
    expect(secretNames).toHaveBeenCalledWith(OTHER_ORG);
  });

  it("lets the deployment's own org save a section without apiKeyRef, on its env key, as before", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    expect(await llmSaveIssue(SINGLE_ORG_ID, LLM, null, noOffHost)).toBeNull();
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect(await llmSaveIssue(SINGLE_ORG_ID, LLM, null, noOffHost)).toMatchObject({ path: 'apiKeyRef', message: expect.stringContaining('ANTHROPIC_API_KEY') });
  });

  // Another org's whole-file save keeping its stored keyless section is let
  // through, and must not be refused over the deployment's key: that would say
  // which of the deployment's env vars are set.
  it("keeps another org's stored keyless section without checking the deployment's key", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', '');
    for (const llm of [LLM, { provider: 'bedrock' as const, models: [], defaultModel: 'claude-opus-5-5', region: 'us-east-1' }]) {
      expect(await llmSaveIssue(OTHER_ORG, llm, llm, noOffHost, { keepStoredKeyless: true })).toBeNull();
    }
  });

  it("refuses another provider's deployment key on openai, and openai's on the others", async () => {
    const openai = { provider: 'openai' as const, models: [], defaultModel: 'gpt-test' };
    for (const ref of ['env:ANTHROPIC_API_KEY', 'env:AWS_BEARER_TOKEN_BEDROCK']) {
      expect(await llmSaveIssue(SINGLE_ORG_ID, { ...openai, apiKeyRef: ref }, null, noOffHost)).toEqual({
        path: 'apiKeyRef',
        message: expect.stringContaining('this config would send it to OpenAI'),
      });
    }
    expect(await llmSaveIssue(SINGLE_ORG_ID, { ...LLM, apiKeyRef: 'env:OPENAI_API_KEY' }, null, noOffHost)).toEqual({
      path: 'apiKeyRef',
      message: "OPENAI_API_KEY is the deployment's OpenAI key, and this config would send it to Anthropic. Leave the key unset for the deployment's Anthropic key, or pick an org secret",
    });
  });

  it("saves openai on the deployment's OPENAI_API_KEY, and refuses it when unset", async () => {
    const openai = { provider: 'openai' as const, models: [], defaultModel: 'gpt-test' };
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai');
    expect(await llmSaveIssue(SINGLE_ORG_ID, openai, null, noOffHost)).toBeNull();
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(await llmSaveIssue(SINGLE_ORG_ID, openai, null, noOffHost)).toMatchObject({ path: 'apiKeyRef', message: expect.stringContaining('OPENAI_API_KEY') });
  });

  describe('several providers', () => {
    const MIXED = {
      ...LLM,
      apiKeyRef: 'secret:ANTHROPIC',
      providers: [{ id: 'oai', provider: 'openai' as const, apiKeyRef: 'secret:ANTHROPIC' }],
      models: [{ id: 'claude-opus-5-5', adminOnly: false, enabled: true, fallbacks: ['gpt'] }, { id: 'gpt', provider: 'oai', adminOnly: false, enabled: true }],
    };

    it('saves a section whose every provider has its key', async () => {
      expect(await llmSaveIssue(OTHER_ORG, MIXED, null, noOffHost)).toBeNull();
    });

    it('applies the key rules to each llm.providers[] entry, naming it', async () => {
      const withKey = (apiKeyRef: string | undefined) => ({ ...MIXED, providers: [{ ...MIXED.providers[0], apiKeyRef }] });
      expect(await llmSaveIssue(OTHER_ORG, withKey(undefined), null, noOffHost)).toEqual({ path: 'providers.0.apiKeyRef', message: NO_KEY_REFUSAL });
      expect(await llmSaveIssue(OTHER_ORG, withKey('env:OPENAI_API_KEY'), null, noOffHost)).toEqual({ path: 'providers.0.apiKeyRef', message: envRefRefusal('env:OPENAI_API_KEY') });
      expect(await llmSaveIssue(OTHER_ORG, withKey('secret:MISSING'), null, noOffHost)).toMatchObject({ path: 'providers.0.apiKeyRef', message: expect.stringContaining('No org secret named "MISSING"') });
      expect(await llmSaveIssue(SINGLE_ORG_ID, withKey('env:ANTHROPIC_API_KEY'), null, noOffHost)).toMatchObject({ path: 'providers.0.apiKeyRef', message: expect.stringContaining('would send it to OpenAI') });
    });

    it('asks the off-host rule about each provider against its stored pairing, and marks the refusal', async () => {
      const asked: [string | undefined, string | undefined][] = [];
      const refuse = (section: LlmSection, stored: LlmSection | null) => {
        asked.push([section.provider, stored?.provider]);
        return section.provider === 'openai' ? 'off host' : null;
      };
      expect(await llmSaveIssue(OTHER_ORG, MIXED, MIXED, refuse)).toEqual({ path: 'providers.0.baseUrl', message: 'off host', offHost: true });
      expect(asked).toEqual([['anthropic', 'anthropic'], ['openai', 'openai']]);
    });

    it('refuses a fallback its provider could never serve', async () => {
      const llm = {
        ...MIXED,
        providers: [...MIXED.providers, { id: 'mantle', provider: 'bedrock' as const, apiKeyRef: 'secret:ANTHROPIC' }],
        models: [{ ...MIXED.models[0], fallbacks: ['fable'] }, { id: 'fable', model: 'claude-fable-5', provider: 'mantle', adminOnly: false, enabled: true }],
      };
      expect(await llmSaveIssue(OTHER_ORG, llm, null, noOffHost)).toMatchObject({ path: 'models.0.fallbacks.0', message: expect.stringContaining('could never serve as a fallback') });
    });

    // Review of #646: an integer-like id comes first in the resolved endpoints, not in llm.providers.
    it('checks each provider against its own deployment key, whatever its id', async () => {
      vi.stubEnv('OPENAI_API_KEY', '');
      vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', 'set');
      vi.stubEnv('ANTHROPIC_API_KEY', 'set');
      const llm = { ...LLM, providers: [{ id: 'or', provider: 'openai' as const }, { id: '1', provider: 'bedrock' as const }] };
      expect(await llmSaveIssue(SINGLE_ORG_ID, llm, null, noOffHost)).toMatchObject({ path: 'providers.0.apiKeyRef', message: expect.stringContaining('OPENAI_API_KEY') });
    });

    // Review of #646: the fast model runs on the primary, so another provider's entry for it doesn't make it servable.
    it("checks a fast model outside the catalog on the primary, not on another provider's entry for it", async () => {
      const llm = {
        provider: 'bedrock' as const,
        inferenceProfile: 'us',
        apiKeyRef: 'secret:ANTHROPIC',
        providers: [{ id: 'mantle', provider: 'bedrock' as const, apiKeyRef: 'secret:ANTHROPIC' }],
        models: [{ id: 'fable-mantle', model: 'claude-fable-5', provider: 'mantle', workspaceId: 'proj_fable', adminOnly: false, enabled: true }],
        defaultModel: 'claude-opus-5-5',
        fastModel: 'claude-fable-5',
      };
      expect(await llmSaveIssue(OTHER_ORG, llm, null, noOffHost)).toMatchObject({ path: 'fastModel', message: expect.stringContaining('claude-fable-5 can\'t run on bedrock') });
      expect(await llmSaveIssue(OTHER_ORG, { ...llm, fastModel: 'fable-mantle' }, null, noOffHost)).toBeNull();
    });
  });
});
