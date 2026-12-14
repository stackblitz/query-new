import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorSettings } from '../connectors/types';
import { MAX_RESPONSE_BYTES } from './mcp-tools';
import { executeMintlifyGetAssistantCallerStats } from './mintlify';
import { ToolApiError, toolInfrastructureCode } from '@/lib/dashboards/data-sources/tool-failure';

const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'));

beforeEach(() => {
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const secrets = async (ref: string) => `value-of-${ref}`;
const request = () => {
  const [url, init] = fetchStub.mock.calls[0];
  return { path: new URL(url).pathname, auth: (init?.headers as Record<string, string>).Authorization };
};

describe('Mintlify credentials', () => {
  it('reads the project id from projectIdRef, and the token from tokenRef', async () => {
    const settings: ConnectorSettings<'mintlify'> = {
      source: 'org-config',
      config: { enabled: true, tokenRef: 'secret:MINT', projectIdRef: 'secret:MINT_PROJECT' },
      secrets,
    };
    await executeMintlifyGetAssistantCallerStats({}, settings);
    expect(request()).toEqual({ path: '/v1/analytics/value-of-secret%3AMINT_PROJECT/assistant/caller-stats', auth: 'Bearer value-of-secret:MINT' });
  });

  it('takes a plain projectId as is', async () => {
    const settings: ConnectorSettings<'mintlify'> = {
      source: 'org-config',
      config: { enabled: true, tokenRef: 'secret:MINT', projectId: 'proj_1' },
      secrets,
    };
    await executeMintlifyGetAssistantCallerStats({}, settings);
    expect(request().path).toBe('/v1/analytics/proj_1/assistant/caller-stats');
  });

  it('reads MINTLIFY_TOKEN and MINTLIFY_PRODUCT_ID while no config is stored', async () => {
    vi.stubEnv('MINTLIFY_TOKEN', 'mint_env');
    vi.stubEnv('MINTLIFY_PRODUCT_ID', 'proj_env');
    await executeMintlifyGetAssistantCallerStats({}, { source: 'env' });
    expect(request()).toEqual({ path: '/v1/analytics/proj_env/assistant/caller-stats', auth: 'Bearer mint_env' });
  });
});

// A non-OK response carries its status, so a tool widget reports the tool's outage, not the warehouse's.
describe('a Mintlify upstream failure', () => {
  it("throws a ToolApiError with the status, read as the infrastructure's", async () => {
    const settings: ConnectorSettings<'mintlify'> = {
      source: 'org-config',
      config: { enabled: true, tokenRef: 'secret:MINT', projectId: 'proj_1' },
      secrets,
    };
    fetchStub.mockImplementation(async () => new Response('upstream unavailable', { status: 503 }));
    const error = await executeMintlifyGetAssistantCallerStats({}, settings).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ status: 503, message: expect.stringContaining('Mintlify API 503') });
    expect(toolInfrastructureCode(error)).toBe('http 503');
  });
});

/** A body one 1 MB chunk past MAX_RESPONSE_BYTES, streamed from one reused chunk so the test holds little of it. */
const oversized = () => {
  const chunk = new Uint8Array(1024 * 1024);
  let left = MAX_RESPONSE_BYTES / chunk.length + 1;
  return new Response(new ReadableStream<Uint8Array>({ pull: (c) => (left-- > 0 ? c.enqueue(chunk) : c.close()) }));
};

describe('a Mintlify response over MAX_RESPONSE_BYTES', () => {
  it('is refused rather than read whole', async () => {
    fetchStub.mockImplementation(async () => oversized());
    const settings: ConnectorSettings<'mintlify'> = { source: 'org-config', config: { enabled: true, tokenRef: 'secret:MINT', projectId: 'proj_1' }, secrets };
    await expect(executeMintlifyGetAssistantCallerStats({}, settings)).rejects.toThrow(`The body is over ${MAX_RESPONSE_BYTES} bytes`);
  });
});
