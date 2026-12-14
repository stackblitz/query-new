import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectorSettings } from '../connectors/types';
import { executeGetConversation, executeGetConversationMessages, executeListRecentConversations, frontTools, MIN_REQUEST_SPACING_MS } from './front';
import { MAX_RESPONSE_BYTES } from './mcp-tools';
import { ToolApiError, toolInfrastructureCode } from '@/lib/dashboards/data-sources/tool-failure';

const stored = (token: string): ConnectorSettings<'front'> => ({
  source: 'org-config',
  config: { enabled: true, tokenRef: 'secret:FRONT', inboxIds: ['inb_1'] },
  secrets: async () => token,
});

const scopedConversation = () => new Response(JSON.stringify({ id: 'cnv_1', inboxes: [{ id: 'inb_1' }] }));
const fetchStub = vi.fn(async (_url: string, _init?: RequestInit) => scopedConversation());

beforeEach(() => {
  vi.useFakeTimers();
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A body one 1 MB chunk past MAX_RESPONSE_BYTES, streamed from one reused chunk so the test holds little of it. */
const oversized = () => {
  const chunk = new Uint8Array(1024 * 1024);
  let left = MAX_RESPONSE_BYTES / chunk.length + 1;
  return new Response(new ReadableStream<Uint8Array>({ pull: (c) => (left-- > 0 ? c.enqueue(chunk) : c.close()) }));
};

const authOf = (call: number) => (fetchStub.mock.calls[call][1]?.headers as Record<string, string>).Authorization;

describe('the Front rate limiter', () => {
  it('spaces requests per token: another account does not wait on this one', async () => {
    await executeGetConversation({ conversation_id: 'cnv_1' }, stored('tok-a'));
    // Another token goes straight out.
    await executeGetConversation({ conversation_id: 'cnv_2' }, stored('tok-b'));
    expect(fetchStub).toHaveBeenCalledTimes(2);

    // The same token waits out the spacing.
    const third = executeGetConversation({ conversation_id: 'cnv_3' }, stored('tok-b'));
    await vi.advanceTimersByTimeAsync(MIN_REQUEST_SPACING_MS - 1);
    expect(fetchStub).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await third;
    expect(fetchStub).toHaveBeenCalledTimes(3);
    expect([authOf(0), authOf(1), authOf(2)]).toEqual(['Bearer tok-a', 'Bearer tok-b', 'Bearer tok-b']);
  });
});

describe('the Front inboxes', () => {
  const inboxes = (inboxIds: string[], token = 'tok-inbox'): ConnectorSettings<'front'> => ({
    source: 'org-config',
    config: { enabled: true, tokenRef: 'secret:FRONT', inboxIds },
    secrets: async () => token,
  });
  const list = async (settings: ConnectorSettings<'front'>, args = { limit: 50, max_pages: 1 }) => {
    const done = executeListRecentConversations(args, settings);
    await vi.runAllTimersAsync();
    return done;
  };

  it('lists the configured inbox', async () => {
    const next = 'https://api2.frontapp.com/inboxes/inb_abc/conversations?page_token=2';
    fetchStub.mockImplementation(async () => new Response(JSON.stringify({ _results: [{ id: 'cnv_1' }], _pagination: { next } })));
    const result = await list(inboxes(['inb_abc'], 'tok-one'));
    expect(fetchStub.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/inboxes/inb_abc/conversations']);
    expect(result).toMatchObject({ count: 1, has_more: true, next_url: next });
  });

  it('merges several inboxes, most recent activity first', async () => {
    fetchStub.mockImplementation(async (url: string) => {
      const inbox = new URL(url).pathname.split('/')[2];
      const results = inbox === 'inb_a'
        ? [{ id: 'cnv_a1', last_message_at: 30 }, { id: 'cnv_a2', last_message_at: 10 }]
        : [{ id: 'cnv_b1', last_message_at: 20 }];
      return new Response(JSON.stringify({ _results: results, _pagination: { next: inbox === 'inb_b' ? 'https://more' : null } }));
    });
    const result = await list(inboxes(['inb_a', 'inb_b'], 'tok-two'));
    expect(result.conversations.map((c) => (c as { id: string }).id)).toEqual(['cnv_a1', 'cnv_b1', 'cnv_a2']);
    expect(result).toMatchObject({ count: 3, pages_fetched: 2, has_more: true, next_url: null });
  });

  it('lists a conversation in several of the inboxes once', async () => {
    fetchStub.mockImplementation(async (url: string) => {
      const inbox = new URL(url).pathname.split('/')[2];
      const results = inbox === 'inb_a'
        ? [{ id: 'cnv_shared', last_message_at: 30 }, { id: 'cnv_a', last_message_at: 10 }]
        : [{ id: 'cnv_b', last_message_at: 20 }, { id: 'cnv_shared', last_message_at: 30 }];
      return new Response(JSON.stringify({ _results: results, _pagination: { next: null } }));
    });
    const result = await list(inboxes(['inb_a', 'inb_b'], 'tok-overlap'));
    expect(result.conversations.map((c) => (c as { id: string }).id)).toEqual(['cnv_shared', 'cnv_b', 'cnv_a']);
    expect(result.count).toBe(3);
  });

  it('applies the limit to the merged list, not per inbox', async () => {
    fetchStub.mockImplementation(async (url: string) => {
      const inbox = new URL(url).pathname.split('/')[2];
      const results = inbox === 'inb_a'
        ? [{ id: 'cnv_a1', last_message_at: 60 }, { id: 'cnv_a2', last_message_at: 40 }, { id: 'cnv_a3', last_message_at: 20 }]
        : [{ id: 'cnv_b1', last_message_at: 50 }, { id: 'cnv_b2', last_message_at: 30 }, { id: 'cnv_b3', last_message_at: 10 }];
      return new Response(JSON.stringify({ _results: results, _pagination: { next: null } }));
    });
    const result = await list(inboxes(['inb_a', 'inb_b'], 'tok-limit'), { limit: 3, max_pages: 1 });
    expect(result.conversations.map((c) => (c as { id: string }).id)).toEqual(['cnv_a1', 'cnv_b1', 'cnv_a2']);
    // Neither inbox has another page, but the cut left conversations out.
    expect(result).toMatchObject({ count: 3, has_more: true });
  });

  // Front serves at most 100 per page, so a larger limit must cut the merged list at 100, as one inbox would return.
  it('cuts the merged list at 100 per page when asked for more', async () => {
    fetchStub.mockImplementation(async (url: string) => {
      const inbox = new URL(url).pathname.split('/')[2];
      const results = Array.from({ length: 100 }, (_, i) => ({ id: `cnv_${inbox}_${i}`, last_message_at: i }));
      return new Response(JSON.stringify({ _results: results, _pagination: { next: null } }));
    });
    const result = await list(inboxes(['inb_a', 'inb_b'], 'tok-over'), { limit: 150, max_pages: 1 });
    expect(fetchStub.mock.calls.map(([url]) => new URL(url).searchParams.get('limit'))).toEqual(['100', '100']);
    expect(result.count).toBe(100);
  });

  it('asks for and keeps at least one conversation when the limit is below 1', async () => {
    fetchStub.mockImplementation(async (url: string) => {
      const inbox = new URL(url).pathname.split('/')[2];
      return new Response(JSON.stringify({ _results: [{ id: `cnv_${inbox}`, last_message_at: inbox === 'inb_a' ? 2 : 1 }], _pagination: { next: null } }));
    });
    const result = await list(inboxes(['inb_a', 'inb_b'], 'tok-under'), { limit: 0, max_pages: 1 });
    expect(fetchStub.mock.calls.map(([url]) => new URL(url).searchParams.get('limit'))).toEqual(['1', '1']);
    expect(result.conversations.map((c) => (c as { id: string }).id)).toEqual(['cnv_inb_a']);
  });

  it('with no config stored, reads the declared pack\'s inbox', async () => {
    vi.stubEnv('FRONT_TOOL_CALL_TOKEN', 'tok-env');
    vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
    vi.stubEnv('ORG_CONFIG_PACK', 'example');
    fetchStub.mockImplementation(async () => new Response(JSON.stringify({ _results: [] })));
    await list({ source: 'env' });
    expect(new URL(fetchStub.mock.calls[0][0]).pathname).toBe('/inboxes/inb_example1/conversations');
  });

  it('with no config stored and no pack declared, refuses rather than reading every inbox', async () => {
    vi.stubEnv('FRONT_TOOL_CALL_TOKEN', 'tok-env');
    vi.stubEnv('ORG_CONFIG_PACK', '');
    await expect(executeListRecentConversations({ limit: 50, max_pages: 1 }, { source: 'env' })).rejects.toThrow('No Front inbox is configured');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('names no inbox in the tool descriptions', () => {
    expect(JSON.stringify(frontTools)).not.toMatch(/Support|inb_/);
  });
});

// A non-OK response carries its status, so a tool widget reports the tool's outage, not the warehouse's.
describe('a Front upstream failure', () => {
  it("throws a ToolApiError with the status, read as the infrastructure's", async () => {
    fetchStub.mockImplementation(async () => new Response('upstream unavailable', { status: 503 }));
    const error = await executeGetConversation({ conversation_id: 'cnv_1' }, stored('tok-503')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolApiError);
    expect(error).toMatchObject({ status: 503, message: expect.stringContaining('Front API 503') });
    expect(toolInfrastructureCode(error)).toBe('http 503');
  });
});

describe('Front paging', () => {
  const messages = async (token: string, max_pages: number) => {
    const done = executeGetConversationMessages({ conversation_id: 'cnv_1', limit: 50, max_pages }, stored(token));
    await vi.runAllTimersAsync();
    return done;
  };

  it('follows a next-page link on the Front API, with the token', async () => {
    const next = 'https://api2.frontapp.com/conversations/cnv_1/messages?page_token=2';
    fetchStub
      .mockImplementationOnce(async () => scopedConversation())
      .mockImplementationOnce(async () => new Response(JSON.stringify({ _results: [{ id: 'msg_1' }], _pagination: { next } })))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ _results: [{ id: 'msg_2' }], _pagination: { next: null } })));
    const result = await messages('tok-paging', 3);
    expect(fetchStub.mock.calls.map(([url]) => url)[2]).toBe(next);
    expect(authOf(2)).toBe('Bearer tok-paging');
    expect(result).toMatchObject({ count: 2, pages_fetched: 2, has_more: false, next_url: null });
  });

  // Front may answer with links on the company's own subdomain (dev.frontapp.com/docs/pagination).
  it("follows a next-page link on the company's Front API subdomain, with the token", async () => {
    const next = 'https://acme.api.frontapp.com/conversations/cnv_1/messages?page_token=2';
    fetchStub
      .mockImplementationOnce(async () => scopedConversation())
      .mockImplementationOnce(async () => new Response(JSON.stringify({ _results: [{ id: 'msg_1' }], _pagination: { next } })))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ _results: [{ id: 'msg_2' }], _pagination: { next: null } })));
    const result = await messages('tok-subdomain', 3);
    expect(fetchStub.mock.calls.map(([url]) => url)[2]).toBe(next);
    expect(authOf(2)).toBe('Bearer tok-subdomain');
    expect(result).toMatchObject({ count: 2, pages_fetched: 2, has_more: false, next_url: null });
  });

  it("hands back a company subdomain's next-page link once max_pages is reached", async () => {
    const next = 'https://acme.api.frontapp.com/conversations/cnv_1/messages?page_token=2';
    fetchStub.mockImplementation(async (url) => new URL(url).pathname === '/conversations/cnv_1'
      ? scopedConversation()
      : new Response(JSON.stringify({ _results: [{ id: 'msg_1' }], _pagination: { next } })));
    const result = await messages('tok-subdomain-last', 1);
    expect(result).toMatchObject({ count: 1, pages_fetched: 1, has_more: true, next_url: next });
  });

  it('neither follows nor hands back a next-page link on another host', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const next of [
      'https://evil.example/conversations?page_token=2',
      'https://api2.frontapp.com.evil.example/x',
      'https://acme.api.frontapp.com.evil.example/x',
      'https://evilapi.frontapp.com/x',
      'https://evil.example/api.frontapp.com/x',
      'http://api2.frontapp.com/x',
      'http://acme.api.frontapp.com/x',
      'https://user:pw@api2.frontapp.com/x',
      'https://acme@acme.api.frontapp.com/x',
      'https://acme.api.frontapp.com:8443/x',
      'not a url',
    ]) {
      fetchStub.mockReset().mockImplementation(async (url) => new URL(url).pathname === '/conversations/cnv_1'
        ? scopedConversation()
        : new Response(JSON.stringify({ _results: [{ id: 'msg_1' }], _pagination: { next } })));
      const result = await messages('tok-offhost', 3);
      expect(fetchStub).toHaveBeenCalledTimes(2);
      // More is there, but not where the token may go.
      expect(result).toMatchObject({ count: 1, pages_fetched: 1, has_more: true, next_url: null });
    }
    expect(warn).toHaveBeenCalledWith('[front] not following a next-page link off the Front API');
    warn.mockRestore();
  });

  it('reads an empty or non-string next link as the last page', async () => {
    for (const next of ['', 42, { href: 'https://api2.frontapp.com/x' }]) {
      fetchStub.mockReset().mockImplementation(async (url) => new URL(url).pathname === '/conversations/cnv_1'
        ? scopedConversation()
        : new Response(JSON.stringify({ _results: [{ id: 'msg_1' }], _pagination: { next } })));
      const result = await messages('tok-odd-next', 3);
      expect(fetchStub).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ count: 1, pages_fetched: 1, has_more: false, next_url: null });
    }
  });
});

describe('a Front response over MAX_RESPONSE_BYTES', () => {
  it('is refused rather than read whole', async () => {
    fetchStub.mockImplementation(async () => oversized());
    await expect(executeGetConversation({ conversation_id: 'cnv_big' }, stored('tok-big'))).rejects.toThrow(`The body is over ${MAX_RESPONSE_BYTES} bytes`);
  });
});
