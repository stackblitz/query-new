import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MAX_RESPONSE_BYTES } from '@/lib/agent/tools/mcp-tools';
import { invalidateSlackCredentialsCache } from '@/lib/slack/credentials';

/**
 * The Slack routes act through the signed-in user's org's own Slack app:
 * its integrations.slack, or for the deployment's org with none
 * saved, SLACK_BOT_TOKEN. An org with neither answers as unconfigured, so its
 * UI hides Slack, and never reaches the deployment's workspace. "Ask the data
 * team" goes only to the channel an org's integrations.slack names. The resolver
 * is the real one; the org config and secrets store are stubbed.
 */

const DEPLOYMENT_ORG = '00000000-0000-0000-0000-000000000001';
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const SLACK_ORG = '00000000-0000-0000-0000-0000000000c3';
const SESSION = '11111111-1111-4111-8111-111111111111';

let orgId = DEPLOYMENT_ORG;
/** Settings SLACK_ORG's stored Slack section has besides its two secret refs. */
let slackSettings: { enabled?: boolean; dataTeamChannelId?: string; dataTeamChannelName?: string } = {};
vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: 'user-1', email: 'test@acme.com' })),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
/** The share_events rows written. */
const rows: Record<string, unknown>[] = [];
vi.mock('@/lib/db', () => ({ db: { insert: () => ({ values: async (row: Record<string, unknown>) => void rows.push(row) }) } }));
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (org: string, name: string) =>
    name === 'integrations' && org === SLACK_ORG
      ? { slack: { enabled: true, botTokenRef: 'secret:SLACK_BOT', signingSecretRef: 'secret:SLACK_SIGNING', ...slackSettings } }
      : undefined,
}));
vi.mock('@/lib/org-config/secrets', () => ({
  OrgSecretError: class extends Error {},
  resolveSecretRef: async (ref: string, org: string) => (ref === 'secret:SLACK_BOT' ? `xoxb-${org.slice(-2)}` : `signing-${org.slice(-2)}`),
}));
// Each call records the bot token it went out with.
const postMessage = vi.fn(async (_token: string, _params: object) => ({ ts: '1' }));
const findSlackUserIdByEmail = vi.fn(async (_token: string, _email: string) => 'U1');
const isSlackUserInChannel = vi.fn(async (_token: string, _user: string, _channel: string) => true);
const listSlackUserChannels = vi.fn(async (_token: string, _user: string) => [{ id: 'C1', name: 'general' }]);
vi.mock('@/lib/slack/client', () => ({
  createSlackClient: (token: string) => ({
    postMessage: (params: object) => postMessage(token, params),
    getSlackUserIdByEmail: async () => 'U1',
    findSlackUserIdByEmail: (email: string) => findSlackUserIdByEmail(token, email),
    isSlackUserInChannel: (user: string, channel: string) => isSlackUserInChannel(token, user, channel),
    listSlackUserChannels: (user: string) => listSlackUserChannels(token, user),
  }),
}));
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess: async () => ({ canView: true }) }));

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true, channels: [], members: [] })));

const status = await import('./status/route');
const channels = await import('./channels/route');
const users = await import('./users/route');
const shareEvents = await import('../share-events/route');

const share = () =>
  new NextRequest('http://localhost/api/share-events', {
    method: 'POST',
    body: JSON.stringify({ sessionId: SESSION, type: 'share', destination: 'slack', slackChannelId: 'C1' }),
  });
const fetchedWith = () => fetchMock.mock.calls.map(([, init]) => (init?.headers as Record<string, string>).Authorization);

beforeEach(() => {
  orgId = DEPLOYMENT_ORG;
  slackSettings = {};
  rows.length = 0;
  invalidateSlackCredentialsCache();
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-deployment');
  vi.stubEnv('SLACK_SIGNING_SECRET', 'signing');
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  postMessage.mockClear();
  findSlackUserIdByEmail.mockClear();
  isSlackUserInChannel.mockClear();
  listSlackUserChannels.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the Slack routes', () => {
  it("serve the deployment's own org from the env when it saved no Slack", async () => {
    expect(await (await status.GET()).json()).toEqual({ configured: true, dataTeam: null });
    expect((await channels.GET()).status).toBe(200);
    expect((await users.GET()).status).toBe(200);
    expect((await shareEvents.POST(share())).status).toBe(200);
    expect(fetchedWith()).toEqual(['Bearer xoxb-deployment']);
    expect(listSlackUserChannels.mock.calls.map(([token]) => token)).toEqual(['xoxb-deployment']);
    expect(postMessage.mock.calls.map(([token]) => token)).toEqual(['xoxb-deployment']);
  });

  it("serve an org through its own Slack app, never the deployment's", async () => {
    orgId = SLACK_ORG;
    expect(await (await status.GET()).json()).toEqual({ configured: true, dataTeam: null });
    expect((await channels.GET()).status).toBe(200);
    expect((await users.GET()).status).toBe(200);
    expect((await shareEvents.POST(share())).status).toBe(200);
    expect(fetchedWith()).toEqual(['Bearer xoxb-c3']);
    expect(findSlackUserIdByEmail.mock.calls.map(([token]) => token)).toEqual(['xoxb-c3', 'xoxb-c3']);
    expect(listSlackUserChannels.mock.calls.map(([token]) => token)).toEqual(['xoxb-c3']);
    expect(isSlackUserInChannel.mock.calls.map(([token]) => token)).toEqual(['xoxb-c3']);
    expect(postMessage.mock.calls.map(([token]) => token)).toEqual(['xoxb-c3']);
  });

  it("send an org's ask-the-data-team to the channel its Slack section names, and nowhere else", async () => {
    orgId = SLACK_ORG;
    // What the button sends: the name it showed, and no channel id.
    const ask = (sent: object = { slackChannelName: 'data-help' }) =>
      shareEvents.POST(
        new NextRequest('http://localhost/api/share-events', {
          method: 'POST',
          body: JSON.stringify({ sessionId: SESSION, type: 'ask_data_team', destination: 'slack', ...sent }),
        }),
      );

    // No channel named: the button is hidden, and a post is refused.
    expect((await ask()).status).toBe(503);

    // Named, but Slack turned off: still neither, and no row.
    slackSettings = { enabled: false, dataTeamChannelId: 'C_DATA', dataTeamChannelName: 'data-help' };
    expect(await (await status.GET()).json()).toEqual({ configured: false, dataTeam: null });
    expect((await ask()).status).toBe(503);

    // Named: the button gets the name only. A sender shown another name is refused.
    slackSettings = { dataTeamChannelId: 'C_DATA', dataTeamChannelName: 'data-help' };
    expect(await (await status.GET()).json()).toEqual({ configured: true, dataTeam: { name: 'data-help' } });
    expect((await ask({ slackChannelName: 'old-help' })).status).toBe(409);
    expect(rows).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();

    // The post goes to the org's channel whatever channel id the client sends.
    expect((await ask({ slackChannelId: 'C1', slackChannelName: 'data-help' })).status).toBe(200);
    expect(postMessage.mock.calls.map(([token, params]) => [token, (params as { channel: string }).channel])).toEqual([['xoxb-c3', 'C_DATA']]);
    expect(rows).toEqual([expect.objectContaining({ type: 'ask_data_team', slackChannelId: 'C_DATA', slackChannelName: 'data-help' })]);
  });

  it('treat Slack as not configured for an org without its own, never calling Slack', async () => {
    orgId = OTHER_ORG;
    expect(await (await status.GET()).json()).toEqual({ configured: false, dataTeam: null });
    for (const res of [await channels.GET(), await users.GET(), await shareEvents.POST(share())]) {
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'Slack not configured' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(findSlackUserIdByEmail).not.toHaveBeenCalled();
    expect(isSlackUserInChannel).not.toHaveBeenCalled();
    expect(listSlackUserChannels).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("report the deployment's org unconfigured for the webhook without a signing secret", async () => {
    vi.stubEnv('SLACK_SIGNING_SECRET', '');
    expect(await (await status.GET()).json()).toEqual({ configured: false, dataTeam: null });
  });
});

describe('the Slack users route', () => {
  /** A body one 1 MB chunk past MAX_RESPONSE_BYTES, streamed from one reused chunk so the test holds little of it. */
  const oversized = () => {
    const chunk = new Uint8Array(1024 * 1024);
    let left = MAX_RESPONSE_BYTES / chunk.length + 1;
    return new Response(new ReadableStream<Uint8Array>({ pull: (c) => (left-- > 0 ? c.enqueue(chunk) : c.close()) }));
  };

  it('stops after 50 pages of a Slack that keeps paging, listing what it read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 60 pages: past the cap, but finite, so a route without one fails here instead of running out of memory.
    let n = 0;
    fetchMock.mockImplementation(async () => {
      n++;
      return new Response(JSON.stringify({ ok: true, members: [{ id: `U${n}`, real_name: `u${n}`, is_bot: false, deleted: false }], response_metadata: { next_cursor: n < 60 ? `page-${n}` : '' } }));
    });
    const people = await (await users.GET()).json();
    expect(fetchMock).toHaveBeenCalledTimes(50);
    expect(people.users).toHaveLength(50);
    expect(warn.mock.calls.map(([m]) => m)).toEqual(['[slack] users.list still had more after 50 pages; listing the first 50 users']);
    warn.mockRestore();
  });

  it('fails a Slack answer over MAX_RESPONSE_BYTES rather than reading it whole', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => oversized());
    expect((await users.GET()).status).toBe(500);
    expect(error.mock.calls.map(([, e]) => (e as Error).message)).toEqual([`The body is over ${MAX_RESPONSE_BYTES} bytes`]);
    error.mockRestore();
  });
});
