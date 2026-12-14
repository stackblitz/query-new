import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { MAX_RESPONSE_BYTES } from '@/lib/agent/tools/mcp-tools';
import { buildRunMessage, createSlackClient, findSlackUserIdByEmail, getSlackUserIdByEmail, isSlackUserInChannel, isTransientSlackError, listSlackUserChannels, SLACK_RETRY_AFTER_MAX_SECONDS, SlackApiError, verifySlackSignature } from './client';

const TOKEN = 'xoxb-org';

const info = { metric: 'row_count', operator: 'gt', actual: 3, threshold: '0' };
const texts = (blocks: object[]) =>
  blocks.map((b) => (b as { text?: { text: string } }).text?.text ?? '');

describe('buildRunMessage', () => {
  it('report mode leaves the trigger explanation to the summary', () => {
    const { blocks } = buildRunMessage('sum', 'Name', ['a'], [{ a: 1 }], true, info, '<@U1>', true, true);
    const t = texts(blocks);
    expect(t[1]).toBe('<@U1>');
    expect(t[2]).toBe('sum');
    expect(t.some((x) => x.includes('row_count'))).toBe(false);
  });

  it('default mode unchanged', () => {
    const { blocks } = buildRunMessage('sum', 'Name', ['a'], [{ a: 1 }], true, info, undefined, true);
    expect(texts(blocks).at(-1)).toBe(':warning: *Threshold Alert*: row_count = 3 > 0');
  });
});

describe('Slack Web API lookups', () => {
  const fetchMock = vi.fn();
  const page = (body: object) => ({ json: async () => body });

  /** Hands the lookup a timeout signal the test fires itself, so nothing waits 10s. */
  function controlTimeout() {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const fire = () => controller.abort(new DOMException('The operation timed out', 'TimeoutError'));
    return { timeout, signal: controller.signal, fire };
  }

  /** A Slack that never answers: like fetch, it rejects with the signal's reason once aborted. */
  const hangUntilAborted = (_url: string, init: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));

  beforeEach(() => {
    // The deployment's token: never the one a call sends.
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-deployment');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('isSlackUserInChannel', () => {
    it("asks Slack for no more than 999 channels a page, the method's documented maximum", async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: true, channels: [] }));

      await isSlackUserInChannel(TOKEN, 'U1', 'C1');

      expect(Number(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get('limit'))).toBeLessThanOrEqual(999);
    });

    it("follows the cursor through the user's channels", async () => {
      fetchMock
        .mockResolvedValueOnce(page({ ok: true, channels: [{ id: 'C1' }], response_metadata: { next_cursor: 'next' } }))
        .mockResolvedValueOnce(page({ ok: true, channels: [{ id: 'C2' }], response_metadata: { next_cursor: '' } }));

      expect(await isSlackUserInChannel(TOKEN, 'U1', 'C2')).toBe(true);
      const urls = fetchMock.mock.calls.map(([u]) => new URL(u as string));
      expect(urls.map((u) => [u.pathname, u.searchParams.get('user'), u.searchParams.get('cursor')])).toEqual([
        ['/api/users.conversations', 'U1', null],
        ['/api/users.conversations', 'U1', 'next'],
      ]);
    });

    it('is false when no page has the channel', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: true, channels: [{ id: 'C1' }] }));
      expect(await isSlackUserInChannel(TOKEN, 'U1', 'C9')).toBe(false);
    });

    it('throws on a Slack error rather than answering no', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: false, error: 'missing_scope' }));
      await expect(isSlackUserInChannel(TOKEN, 'U1', 'C1')).rejects.toThrow('missing_scope');
    });


    it('bounds the whole check, every page, by one 10s timeout', async () => {
      const { timeout, signal } = controlTimeout();
      fetchMock
        .mockResolvedValueOnce(page({ ok: true, channels: [], response_metadata: { next_cursor: 'next' } }))
        .mockResolvedValueOnce(page({ ok: true, channels: [] }));

      await isSlackUserInChannel(TOKEN, 'U1', 'C1');

      expect(timeout).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(fetchMock.mock.calls.map(([, init]) => init.signal)).toEqual([signal, signal]);
    });

    it('rejects when the timeout fires before Slack answers', async () => {
      const { fire } = controlTimeout();
      fetchMock.mockImplementationOnce(hangUntilAborted);

      const check = isSlackUserInChannel(TOKEN, 'U1', 'C1');
      fire();

      await expect(check).rejects.toMatchObject({ name: 'TimeoutError' });
    });
  });

  describe('listSlackUserChannels', () => {
    it("returns every page of the user's unarchived channels, with their names", async () => {
      fetchMock
        .mockResolvedValueOnce(page({ ok: true, channels: [{ id: 'C1', name: 'alerts', is_private: false }], response_metadata: { next_cursor: 'next' } }))
        .mockResolvedValueOnce(page({ ok: true, channels: [{ id: 'G2', name: 'secret', is_private: true }], response_metadata: { next_cursor: '' } }));

      expect(await listSlackUserChannels(TOKEN, 'U1')).toEqual([
        { id: 'C1', name: 'alerts' },
        { id: 'G2', name: 'secret' },
      ]);
      const urls = fetchMock.mock.calls.map(([u]) => new URL(u as string));
      expect(urls.map((u) => [u.pathname, u.searchParams.get('user'), u.searchParams.get('exclude_archived'), u.searchParams.get('cursor')])).toEqual([
        ['/api/users.conversations', 'U1', 'true', null],
        ['/api/users.conversations', 'U1', 'true', 'next'],
      ]);
    });

    it('throws on a Slack error rather than answering with no channels', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: false, error: 'missing_scope' }));
      await expect(listSlackUserChannels(TOKEN, 'U1')).rejects.toThrow('missing_scope');
    });

    it('bounds the whole listing, every page, by one 10s timeout', async () => {
      const { timeout, signal } = controlTimeout();
      fetchMock
        .mockResolvedValueOnce(page({ ok: true, channels: [], response_metadata: { next_cursor: 'next' } }))
        .mockResolvedValueOnce(page({ ok: true, channels: [] }));

      await listSlackUserChannels(TOKEN, 'U1');

      expect(timeout).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(fetchMock.mock.calls.map(([, init]) => init.signal)).toEqual([signal, signal]);
    });

    it('stops after 50 pages of a Slack that keeps paging, listing what it read', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // 60 pages: past the cap, but finite, so a listing without one fails here instead of running out of memory.
      let n = 0;
      fetchMock.mockImplementation(async () => {
        n++;
        return page({ ok: true, channels: [{ id: `C${n}`, name: `c${n}` }], response_metadata: { next_cursor: n < 60 ? `page-${n}` : '' } });
      });

      expect(await listSlackUserChannels(TOKEN, 'U1')).toHaveLength(50);
      expect(fetchMock).toHaveBeenCalledTimes(50);
      expect(warn.mock.calls.map(([m]) => m)).toEqual(['[slack] users.conversations still had more after 50 pages; listing the first 50 channels']);
    });
  });

  describe('findSlackUserIdByEmail', () => {
    it('returns the user id', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: true, user: { id: 'U1' } }));
      expect(await findSlackUserIdByEmail(TOKEN, 'a@b.com')).toBe('U1');
    });

    it('is null when Slack has no user with that email', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: false, error: 'users_not_found' }));
      expect(await findSlackUserIdByEmail(TOKEN, 'a@b.com')).toBeNull();
    });

    it('throws on any other Slack error', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: false, error: 'ratelimited' }));
      await expect(findSlackUserIdByEmail(TOKEN, 'a@b.com')).rejects.toThrow('ratelimited');
    });

    it("throws Slack's error code and HTTP status, so a caller can tell a refusal from an outage", async () => {
      fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ ok: false, error: 'missing_scope' }) });
      await expect(findSlackUserIdByEmail(TOKEN, 'a@b.com')).rejects.toMatchObject({ name: 'SlackApiError', code: 'missing_scope', status: 200 });
    });


    it('bounds the lookup by a 10s timeout', async () => {
      const { timeout, signal } = controlTimeout();
      fetchMock.mockResolvedValueOnce(page({ ok: true, user: { id: 'U1' } }));

      await findSlackUserIdByEmail(TOKEN, 'a@b.com');

      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(fetchMock.mock.calls[0][1].signal).toBe(signal);
    });

    it('rejects when the timeout fires before Slack answers', async () => {
      const { fire } = controlTimeout();
      fetchMock.mockImplementationOnce(hangUntilAborted);

      const lookup = findSlackUserIdByEmail(TOKEN, 'a@b.com');
      fire();

      await expect(lookup).rejects.toMatchObject({ name: 'TimeoutError' });
    });
  });

  it("the channel listing throws Slack's error code and HTTP status", async () => {
    fetchMock.mockResolvedValueOnce({ status: 200, json: async () => ({ ok: false, error: 'invalid_auth' }) });
    await expect(listSlackUserChannels(TOKEN, 'U1')).rejects.toMatchObject({ name: 'SlackApiError', code: 'invalid_auth', status: 200 });
  });

  // Schedules firing on the same minute can pass Slack's per-method limit for a moment.
  describe('a rate-limited lookup', () => {
    const limited = (retryAfter?: string) =>
      new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('is retried once, after its Retry-After', async () => {
      fetchMock.mockResolvedValueOnce(limited('2')).mockResolvedValueOnce(page({ ok: true, user: { id: 'U1' } }));

      const lookup = findSlackUserIdByEmail(TOKEN, 'a@b.com');
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(await lookup).toBe('U1');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0]);
    });

    it('waits 1s without a Retry-After', async () => {
      fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(page({ ok: true, channels: [{ id: 'C1', name: 'alerts' }] }));

      const listing = listSlackUserChannels(TOKEN, 'U1');
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(await listing).toEqual([{ id: 'C1', name: 'alerts' }]);
    });

    it('throws when the retry is rate limited too', async () => {
      fetchMock.mockResolvedValueOnce(limited('1')).mockResolvedValueOnce(limited('1'));

      const lookup = expect(findSlackUserIdByEmail(TOKEN, 'a@b.com')).rejects.toThrow('ratelimited');
      await vi.advanceTimersByTimeAsync(1000);
      await lookup;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('throws at once when Slack asks for a longer wait than the cap', async () => {
      fetchMock.mockResolvedValueOnce(limited(String(SLACK_RETRY_AFTER_MAX_SECONDS + 1)));

      await expect(findSlackUserIdByEmail(TOKEN, 'a@b.com')).rejects.toThrow('ratelimited');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("stops waiting when the lookup's timeout fires", async () => {
      const { fire } = controlTimeout();
      fetchMock.mockResolvedValueOnce(limited('5'));

      const listing = listSlackUserChannels(TOKEN, 'U1');
      await vi.advanceTimersByTimeAsync(100);
      fire();

      await expect(listing).rejects.toMatchObject({ name: 'TimeoutError' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('is not retried for a post', async () => {
      fetchMock.mockResolvedValueOnce(limited('1'));
      await expect(createSlackClient(TOKEN).postMessage({ channel: 'C1', text: 'hi' })).rejects.toThrow('ratelimited');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getSlackUserIdByEmail', () => {
    it('is null on a Slack error, so a mention never blocks a post', async () => {
      fetchMock.mockResolvedValueOnce(page({ ok: false, error: 'ratelimited' }));
      expect(await getSlackUserIdByEmail(TOKEN, 'a@b.com')).toBeNull();
    });
  });

  it.each([false, true, undefined])('returns the home team and stranger flag (%s) with the email', async (is_stranger) => {
    fetchMock.mockResolvedValueOnce(page({ ok: true, user: { team_id: 'T_OTHER', is_stranger, profile: { email: 'victim@acme.com' } } }));
    expect(await createSlackClient(TOKEN).getSlackUserEmail('UEXT')).toEqual({ email: 'victim@acme.com', teamId: 'T_OTHER', isStranger: is_stranger });
  });

  it('gets the configured bot workspace from auth.test', async () => {
    fetchMock.mockResolvedValueOnce(page({ ok: true, team_id: 'T_ORG' }));
    expect(await createSlackClient(TOKEN).getTeamId()).toBe('T_ORG');
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://slack.com/api/auth.test');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ headers: { Authorization: `Bearer ${TOKEN}` } });
  });

  it.each([{ ok: false }, { ok: true }, { ok: true, team_id: '' }])('refuses missing bot workspace (%j)', async (body) => {
    fetchMock.mockResolvedValueOnce(page(body));
    await expect(createSlackClient(TOKEN).getTeamId()).rejects.toThrow('Could not get Slack bot workspace');
  });

  describe('createSlackClient', () => {
    const auth = (call: unknown[]) => (call[1] as { headers: Record<string, string> }).headers.Authorization;

    it("sends the token it was made with on every call, never the deployment's", async () => {
      fetchMock.mockImplementation(async (url: string) => ({
        ok: true,
        json: async () =>
          url.includes('getUploadURLExternal')
            ? { ok: true, upload_url: 'https://files.slack.com/upload', file_id: 'F1' }
            : { ok: true, team_id: 'T_ORG', ts: '1.0', user: { id: 'U1', profile: { email: 'a@b.com' } }, channels: [] },
      }));
      const slack = createSlackClient(TOKEN);

      await slack.postMessage({ channel: 'C1', text: 'hi' });
      await slack.findSlackUserIdByEmail('a@b.com');
      await slack.getSlackUserIdByEmail('a@b.com');
      await slack.getSlackUserEmail('U1');
      await slack.getTeamId();
      await slack.isSlackUserInChannel('U1', 'C1');
      await slack.listSlackUserChannels('U1');
      await slack.uploadFile({ channelId: 'C1', filename: 'a.csv', content: Buffer.from('a') });

      const apiCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://slack.com/api/'));
      expect(apiCalls).toHaveLength(9);
      expect(apiCalls.map(auth)).toEqual(Array(9).fill(`Bearer ${TOKEN}`));
    });
  });
});

describe('isTransientSlackError', () => {
  it.each(['ratelimited', 'rate_limited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'])('is transient for %s', (code) => {
    expect(isTransientSlackError(new SlackApiError(code, 200))).toBe(true);
  });

  it('is transient for an HTTP 429 or 5xx, whatever the code', () => {
    expect(isTransientSlackError(new SlackApiError('whatever', 429))).toBe(true);
    expect(isTransientSlackError(new SlackApiError(undefined, 503))).toBe(true);
  });

  it("is transient when Slack didn't answer: a timeout, a network error, a body that isn't JSON", () => {
    expect(isTransientSlackError(new DOMException('The operation timed out', 'TimeoutError'))).toBe(true);
    expect(isTransientSlackError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientSlackError(new SyntaxError('Unexpected token <'))).toBe(true);
  });

  it.each(['missing_scope', 'invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'no_permission', undefined])('is permanent for %s', (code) => {
    expect(isTransientSlackError(new SlackApiError(code, 200))).toBe(false);
  });
});

describe('verifySlackSignature', () => {
  const body = '{"type":"url_verification"}';
  const sign = (secret: string, ts: string) => 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');

  it("checks against the secret it is given, not the deployment's", () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', 'deployment-secret');
    expect(verifySlackSignature('org-secret', body, '100', sign('org-secret', '100'))).toBe(true);
    expect(verifySlackSignature('org-secret', body, '100', sign('deployment-secret', '100'))).toBe(false);
    vi.unstubAllEnvs();
  });

  it('is false without a secret', () => {
    expect(verifySlackSignature('', body, '100', sign('', '100'))).toBe(false);
  });
});

describe('a Slack answer over MAX_RESPONSE_BYTES', () => {
  /** A body one 1 MB chunk past MAX_RESPONSE_BYTES, streamed from one reused chunk so the test holds little of it. */
  const oversized = () => {
    const chunk = new Uint8Array(1024 * 1024);
    let left = MAX_RESPONSE_BYTES / chunk.length + 1;
    return new Response(new ReadableStream<Uint8Array>({ pull: (c) => (left-- > 0 ? c.enqueue(chunk) : c.close()) }));
  };

  afterEach(() => vi.unstubAllGlobals());

  it('fails every Slack call rather than being read whole', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => oversized()));
    const slack = createSlackClient(TOKEN);
    const cap = `The body is over ${MAX_RESPONSE_BYTES} bytes`;
    await expect(slack.postMessage({ channel: 'C1', text: 'hi' })).rejects.toThrow(cap);
    await expect(slack.findSlackUserIdByEmail('a@b.com')).rejects.toThrow(cap);
    await expect(slack.getSlackUserEmail('U1')).rejects.toThrow(cap);
    await expect(slack.getTeamId()).rejects.toThrow(cap);
    await expect(slack.isSlackUserInChannel('U1', 'C1')).rejects.toThrow(cap);
    await expect(slack.listSlackUserChannels('U1')).rejects.toThrow(cap);
    await expect(slack.uploadFile({ channelId: 'C1', filename: 'a.csv', content: Buffer.from('a') })).rejects.toThrow(cap);
  });
});
