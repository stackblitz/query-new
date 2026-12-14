import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { answerDns } from '@/lib/net/__fixtures__/host-guard';
import { redirectingFetch } from '@/lib/net/__fixtures__/redirecting-fetch';
import { hostPolicyForOrg } from '@/lib/orgs/platform';
import { toolInfrastructureCode, ToolApiError } from '@/lib/dashboards/data-sources/tool-failure';
import type { ConnectorSettings } from '../connectors/types';
import { DEFAULT_SENTRY_API_URL, executeSearchSentry, sentryTarget, sentryTools } from './sentry';

// Requests go to the global fetch stubbed below, after the guard's lookup.
vi.mock('@/lib/net/pinned-fetch', () => import('@/lib/net/__fixtures__/pinned-fetch'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Sentry credentials', () => {
  it('sends the token the stored config references, not SENTRY_PAT', async () => {
    vi.stubEnv('SENTRY_PAT', 'env-pat');
    const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', fetchStub);
    await executeSearchSentry(
      { dataset: 'discover', query: 'level:error' },
      { source: 'org-config', config: { enabled: true, tokenRef: 'secret:SENTRY', orgSlug: 'acme', projectHints: [] }, secrets: async () => 'stored-pat' },
    );
    expect((fetchStub.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe('Bearer stored-pat');
  });
});

// An outage reaches tool-failure as a status, so a tool widget reports it as the tool's, not the warehouse's.
describe('Sentry API failures', () => {
  it("throws a 503 with its status, read as the infrastructure's", async () => {
    vi.stubEnv('SENTRY_PAT', 'pat');
    vi.stubEnv('SENTRY_ORG_SLUG', 'acme');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream unavailable', { status: 503, statusText: 'Service Unavailable' })));
    const error = await executeSearchSentry({ dataset: 'discover', query: 'level:error' }, { source: 'env' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ status: 503, message: 'Sentry API 503 Service Unavailable: upstream unavailable' });
    expect(toolInfrastructureCode(error)).toBe('http 503');
  });
});

describe('Sentry organization and API', () => {
  const stored = (config: { orgSlug: string; apiUrl?: string }): ConnectorSettings<'sentry'> => ({
    source: 'org-config',
    config: { enabled: true, tokenRef: 'secret:SENTRY', projectHints: [], ...config },
    secrets: async () => 'pat',
  });
  const urlOf = async (settings: ConnectorSettings<'sentry'>) => {
    const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', fetchStub);
    await executeSearchSentry({ dataset: 'discover', query: 'level:error' }, settings);
    return new URL(fetchStub.mock.calls[0][0]);
  };

  it('searches the configured org on the configured API, not the env', async () => {
    vi.stubEnv('SENTRY_ORG_SLUG', 'env-org');
    vi.stubEnv('SENTRY_API_URL', 'https://env.example.com/api/0');
    answerDns({ 'sentry.acme.dev': '203.0.113.10' });
    const url = await urlOf(stored({ orgSlug: 'acme', apiUrl: 'https://sentry.acme.dev/api/0' }));
    expect(url.origin + url.pathname).toBe('https://sentry.acme.dev/api/0/organizations/acme/events/');
    const fallback = await urlOf(stored({ orgSlug: 'acme' }));
    expect(fallback.origin + fallback.pathname).toBe(`${DEFAULT_SENTRY_API_URL}/organizations/acme/events/`);
  });

  it('never sends an env token off sentry.io, even from a config that skipped validation', async () => {
    vi.stubEnv('SENTRY_PAT', 'env-pat');
    const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', fetchStub);
    const withEnvToken = (apiUrl: string): ConnectorSettings<'sentry'> => ({
      source: 'org-config',
      config: { enabled: true, tokenRef: 'env:SENTRY_PAT', orgSlug: 'acme', apiUrl, projectHints: [] },
      secrets: async () => 'env-pat',
    });
    await expect(executeSearchSentry({ dataset: 'discover', query: 'level:error' }, withEnvToken('https://sentry.acme.dev/api/0'))).rejects.toThrow(
      'integrations.sentry.tokenRef must be a "secret:NAME" ref when apiUrl is not on sentry.io. Got env:SENTRY_PAT for sentry.acme.dev',
    );
    expect(fetchStub).not.toHaveBeenCalled();
    await executeSearchSentry({ dataset: 'discover', query: 'level:error' }, withEnvToken('https://de.sentry.io/api/0'));
    expect(new URL(fetchStub.mock.calls[0][0]).host).toBe('de.sentry.io');
  });

  it("never sends an env token for a stored apiUrl that doesn't parse, which the joined path would give a host", async () => {
    vi.stubEnv('SENTRY_PAT', 'env-pat');
    const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', fetchStub);
    const settings: ConnectorSettings<'sentry'> = {
      source: 'org-config',
      config: { enabled: true, tokenRef: 'env:SENTRY_PAT', orgSlug: 'acme', apiUrl: 'https://', projectHints: [] },
      secrets: async () => 'env-pat',
    };
    await expect(executeSearchSentry({ dataset: 'discover', query: 'level:error' }, settings)).rejects.toThrow('integrations.sentry.apiUrl is not a valid URL');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('with no config stored, reads SENTRY_ORG_SLUG and SENTRY_API_URL, and needs the slug', async () => {
    vi.stubEnv('SENTRY_PAT', 'pat');
    vi.stubEnv('SENTRY_ORG_SLUG', 'env-org');
    vi.stubEnv('SENTRY_API_URL', 'https://env.example.com/api/0');
    const url = await urlOf({ source: 'env' });
    expect(url.origin + url.pathname).toBe('https://env.example.com/api/0/organizations/env-org/events/');
    vi.stubEnv('SENTRY_ORG_SLUG', '');
    expect(() => sentryTarget({ source: 'env' })).toThrow('SENTRY_ORG_SLUG environment variable is not set');
  });

  it('names no organization or project in the tool description', () => {
    expect(sentryTools[0].description).not.toMatch(/bolt-|claude-code-server|Common projects/);
  });
});

describe('Sentry apiUrl host policy', () => {
  const TENANT = '00000000-0000-0000-0000-0000000000b2';
  const at = (orgId: string): Extract<ConnectorSettings<'sentry'>, { source: 'org-config' }> => ({
    source: 'org-config',
    config: { enabled: true, tokenRef: 'secret:SENTRY', orgSlug: 'acme', apiUrl: 'https://sentry.acme.dev/api/0', projectHints: [] },
    secrets: async () => 'pat-never-shown',
    hostPolicy: hostPolicyForOrg(orgId),
  });
  const search = (settings: ConnectorSettings<'sentry'>) => executeSearchSentry({ dataset: 'discover', query: 'level:error' }, settings);
  let fetchStub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
    fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', fetchStub);
  });

  it("refuses a tenant's apiUrl that resolves to a private address, before any request", async () => {
    answerDns({ 'sentry.acme.dev': '10.0.0.5' });
    await expect(search(at(TENANT))).rejects.toThrow(/"sentry\.acme\.dev" could not be reached/);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('refuses the metadata address for the deployment org, and for settings with no policy', async () => {
    answerDns({ 'sentry.acme.dev': '169.254.169.254' });
    await expect(search(at(SINGLE_ORG_ID))).rejects.toThrow(/cloud metadata/);
    answerDns({ 'sentry.acme.dev': '10.0.0.5' });
    await expect(search({ ...at(SINGLE_ORG_ID), hostPolicy: undefined })).rejects.toThrow(/"sentry\.acme\.dev" could not be reached/);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('lets the deployment org reach a private address, with redirects refused', async () => {
    answerDns({ 'sentry.acme.dev': '10.0.0.5' });
    await search(at(SINGLE_ORG_ID));
    expect(new URL(fetchStub.mock.calls[0][0]).host).toBe('sentry.acme.dev');
    expect(fetchStub.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });

  it("leaves sentry.io's own hosts alone", async () => {
    const asked = answerDns({});
    await search({ ...at(TENANT), config: { ...at(TENANT).config, apiUrl: 'https://de.sentry.io/api/0' } });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(asked).toEqual([]);
  });

  it("refuses a redirect from sentry.io's own hosts: it would reach a host nothing checked", async () => {
    const asked = answerDns({});
    const fetch = redirectingFetch((url) => (url.host === 'acme.sentry.io' ? new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/' } }) : undefined));
    vi.stubGlobal('fetch', fetch);
    await expect(search({ ...at(TENANT), config: { ...at(TENANT).config, apiUrl: 'https://acme.sentry.io/api/0' } })).rejects.toThrow(/fetch failed/);
    expect(fetch.visited.map((url) => new URL(url).host)).toEqual(['acme.sentry.io']);
    expect(asked).toEqual([]);
  });
});
