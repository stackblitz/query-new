import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * POST /api/share-events. The bot posts as the app, so the sender must be able
 * to see the session, and nothing they send may change where its link goes or
 * add markup (mentions, disguised links) to the post.
 */

const SESSION = '11111111-1111-4111-8111-111111111111';
const MESSAGE = '22222222-2222-4222-8222-222222222222';
const USER = { id: 'u1', email: 'ann@example.com' };
const ANN_EMAIL = USER.email;

const inserted: Record<string, unknown>[] = [];
const postMessage = vi.fn();
const getSessionAccess = vi.fn();
const isSlackUserInChannel = vi.fn();
const findSlackUserIdByEmail = vi.fn();
const getSlackUserIdByEmail = vi.fn();
const resolveOrgId = vi.fn();

vi.mock('@/lib/db', () => ({
  db: { insert: () => ({ values: async (v: Record<string, unknown>) => void inserted.push(v) }) },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => USER }));
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId }));
/** Orgs with their own Slack app; the client stands for it. */
const slackOrgs = new Set<string>();
const getSlackClient = vi.fn(async (orgId: string) =>
  slackOrgs.has(orgId) ? { postMessage, isSlackUserInChannel, findSlackUserIdByEmail, getSlackUserIdByEmail } : null,
);
/** The channel the org's config names for the data team (integrations.slack). */
const DATA_TEAM_CHANNEL_ID = 'C_DATA';
const getDataTeamChannel = vi.fn();
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient, getDataTeamChannel }));
vi.mock('@/lib/app-url', () => ({ getAppUrl: () => 'https://insights.acme.com' }));

const { POST } = await import('./route');

function share(body: Record<string, unknown>) {
  return POST(
    new NextRequest('http://localhost/api/share-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

const slackShare = { sessionId: SESSION, type: 'share', destination: 'slack', slackChannelId: 'C1' };

type Block = { text?: { text: string }; fields?: { text: string }[] };
function postedSectionTexts(): string[] {
  const { blocks } = postMessage.mock.calls[0][0] as { blocks: Block[] };
  return blocks.flatMap((b) => (b.text ? [b.text.text] : []));
}
/** The posted note, found by content: the labelled section, then sections made only of the note's escaped text. */
function postedNoteSections(escapedNote: RegExp): string[] {
  return postedSectionTexts().filter((t) => t.startsWith('*Note:*\n') || escapedNote.test(t));
}
function postedText(): string {
  const { text, blocks } = postMessage.mock.calls[0][0] as { text: string; blocks: Block[] };
  return [text, ...blocks.flatMap((b) => [b.text?.text ?? '', ...(b.fields ?? []).map((f) => f.text)])].join('\n');
}

beforeEach(() => {
  inserted.length = 0;
  postMessage.mockReset().mockResolvedValue({ ts: '1.0' });
  getSessionAccess.mockReset().mockResolvedValue({ canView: true });
  resolveOrgId.mockReset().mockResolvedValue(SINGLE_ORG_ID);
  isSlackUserInChannel.mockReset().mockResolvedValue(true);
  findSlackUserIdByEmail.mockReset().mockResolvedValue('U_ANN');
  getSlackUserIdByEmail.mockReset().mockResolvedValue('U_ANN');
  USER.email = ANN_EMAIL;
  slackOrgs.clear();
  slackOrgs.add(SINGLE_ORG_ID);
  getSlackClient.mockClear();
  getDataTeamChannel.mockReset().mockResolvedValue({ id: DATA_TEAM_CHANNEL_ID, name: 'data-help' });
});

describe('POST /api/share-events', () => {
  it('refuses a session the sender cannot view, recording and posting nothing', async () => {
    getSessionAccess.mockResolvedValue({ canView: false });

    const res = await share(slackShare);

    expect(res.status).toBe(404);
    expect(getSessionAccess).toHaveBeenCalledWith(SESSION, USER.id, SINGLE_ORG_ID);
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('refuses a session that does not exist', async () => {
    getSessionAccess.mockResolvedValue(null);
    expect((await share(slackShare)).status).toBe(404);
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('refuses a session id that is not a uuid before any lookup', async () => {
    expect((await share({ ...slackShare, sessionId: 'x|evil' })).status).toBe(400);
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it('refuses a message id that is not a uuid before any lookup', async () => {
    expect((await share({ ...slackShare, messageId: 'x>|<!channel' })).status).toBe(400);
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("links to the app's own chat page, whatever sessionUrl the client sends", async () => {
    await share({ ...slackShare, sessionUrl: 'https://evil.example/chat/x' });

    const text = postedText();
    expect(text).toContain('<https://insights.acme.com/chat/' + SESSION + '|Open conversation>');
    expect(text).not.toContain('evil.example');
  });

  it('links an ask-the-data-team post to the message', async () => {
    await share({ ...slackShare, type: 'ask_data_team', slackChannelId: DATA_TEAM_CHANNEL_ID, messageId: MESSAGE });

    expect(postedText()).toContain(`<https://insights.acme.com/chat/${SESSION}#message-${MESSAGE}|Open message>`);
  });

  const markupNote = '<!channel> see <https://evil.example|docs> & <!subteam^S1> <@U_BOSS>';

  it('escapes Slack markup in the posted note so it cannot mention a channel or disguise a link', async () => {
    await share({ ...slackShare, note: markupNote });

    const text = postedText();
    expect(text).toContain('*Note:*\nsee &lt;https://evil.example|docs&gt; &amp; &lt;!subteam^S1&gt; &lt;@U_BOSS&gt;');
    expect(text).not.toContain('!channel');
    expect(text).not.toMatch(/<https:\/\/evil/);
  });

  it("keeps each posted section within Slack's 3000 characters when escaping lengthens the note", async () => {
    await share({ ...slackShare, note: '<'.repeat(2000) });

    expect(postedNoteSections(/^(&lt;)+$/).length).toBeGreaterThan(1);
    expect(postedSectionTexts().every((t) => t.length <= 3000)).toBe(true);
  });

  it('posts all of a note that escaping spreads over several sections', async () => {
    const note = 'a<'.repeat(1200);

    await share({ ...slackShare, note });

    const sections = postedNoteSections(/^(a|&lt;)+$/);
    expect(sections.length).toBeGreaterThan(1);
    const noteText = sections.join('').replace('*Note:*\n', '');
    expect(noteText).toBe('a&lt;'.repeat(1200));
  });

  it('stores the note as typed, less the channel-wide mentions', async () => {
    await share({ ...slackShare, note: markupNote });

    expect(inserted[0].note).toBe('see <https://evil.example|docs> & <!subteam^S1> <@U_BOSS>');
  });

  // The mention pattern retried from every "<!here" to the end of a note with no ">": this one took seconds of CPU.
  it('strips channel-wide mentions in time linear in the note', async () => {
    await share({ ...slackShare, destination: 'clipboard', note: 'Hi <!here|here> and <!EVERYONE>, <@U_BOSS>' });
    expect(inserted[0].note).toBe('Hi  and , <@U_BOSS>');

    const note = '<!here'.repeat(20_000);
    const start = process.cpuUsage();
    await share({ ...slackShare, destination: 'clipboard', note });
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1000).toBeLessThan(500);
    expect(inserted[1].note).toBe(note.slice(0, 2500));
  });

  it('posts a share once Slack confirms the sender is in the channel', async () => {
    await share(slackShare);
    expect(isSlackUserInChannel).toHaveBeenCalledWith('U_ANN', 'C1');
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'C1' }));
  });

  it('refuses a share to a channel the sender is not in, recording and posting nothing', async () => {
    isSlackUserInChannel.mockResolvedValue(false);

    const res = await share(slackShare);

    expect(res.status).toBe(403);
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('refuses a share from someone Slack does not know, saying so', async () => {
    findSlackUserIdByEmail.mockResolvedValue(null);

    const res = await share(slackShare);

    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain(USER.email);
    expect(isSlackUserInChannel).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('answers 502, recording and posting nothing, when Slack cannot look the sender up', async () => {
    findSlackUserIdByEmail.mockRejectedValue(new Error('Slack API error: ratelimited'));

    expect((await share(slackShare)).status).toBe(502);
    expect(isSlackUserInChannel).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('answers 503 without asking or posting to Slack when the org has no Slack', async () => {
    slackOrgs.clear();

    const res = await share(slackShare);

    expect(res.status).toBe(503);
    expect(findSlackUserIdByEmail).not.toHaveBeenCalled();
    expect(isSlackUserInChannel).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("answers 503 without asking or posting to the deployment's Slack for another org without its own", async () => {
    resolveOrgId.mockResolvedValue('00000000-0000-0000-0000-0000000000b2');

    const res = await share(slackShare);

    expect(res.status).toBe(503);
    expect(getSessionAccess).toHaveBeenCalledWith(SESSION, USER.id, '00000000-0000-0000-0000-0000000000b2');
    expect(getSlackClient.mock.calls).toEqual([['00000000-0000-0000-0000-0000000000b2']]);
    expect(findSlackUserIdByEmail).not.toHaveBeenCalled();
    expect(isSlackUserInChannel).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("refuses an ask-the-data-team in an org whose config names no channel, even with its own Slack, writing no row", async () => {
    const otherOrg = '00000000-0000-0000-0000-0000000000c3';
    resolveOrgId.mockResolvedValue(otherOrg);
    slackOrgs.add(otherOrg);
    getDataTeamChannel.mockResolvedValue(null);

    const res = await share({ ...slackShare, type: 'ask_data_team', slackChannelId: DATA_TEAM_CHANNEL_ID });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'No Slack channel is set up for the data team' });
    expect(getDataTeamChannel).toHaveBeenCalledExactlyOnceWith(otherOrg);
    expect(inserted).toEqual([]);
    expect(getSlackClient).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("posts an ask-the-data-team to the channel the org's config names", async () => {
    const res = await share({ ...slackShare, type: 'ask_data_team', slackChannelId: DATA_TEAM_CHANNEL_ID });

    expect(res.status).toBe(200);
    expect(inserted).toEqual([expect.objectContaining({ type: 'ask_data_team', slackChannelId: DATA_TEAM_CHANNEL_ID })]);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: DATA_TEAM_CHANNEL_ID }));
  });

  it('labels an ask-the-data-team post with the escaped email name when Slack does not know the sender', async () => {
    getSlackUserIdByEmail.mockResolvedValue(null);
    USER.email = 'a<!here>&b@example.com';

    await share({ ...slackShare, type: 'ask_data_team', slackChannelId: DATA_TEAM_CHANNEL_ID });

    const { text } = postMessage.mock.calls[0][0] as { text: string };
    expect(text).toMatch(/^a&lt;!here&gt;&amp;b needs help with a conversation: /);
  });

  it('answers 502, posting nothing, when Slack cannot say who is in the channel', async () => {
    isSlackUserInChannel.mockRejectedValue(new Error('Slack API error: ratelimited'));

    expect((await share(slackShare)).status).toBe(502);
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('refuses a share to Slack that names no channel', async () => {
    expect((await share({ ...slackShare, slackChannelId: undefined })).status).toBe(400);
    expect(inserted).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("refuses an ask-the-data-team whose sender was shown another channel name than the org's, writing no row", async () => {
    const res = await share({ ...slackShare, slackChannelId: undefined, slackChannelName: 'old-help', type: 'ask_data_team' });

    expect(res.status).toBe(409);
    expect(inserted).toEqual([]);
    expect(getSlackClient).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("sends an ask-the-data-team post only to the data team's channel, whatever channel id the client sends", async () => {
    for (const sent of [{ slackChannelId: 'C1', slackChannelName: 'data-help' }, { slackChannelId: 'C1' }, { slackChannelId: undefined }]) {
      const res = await share({ ...slackShare, ...sent, type: 'ask_data_team', messageId: MESSAGE });
      expect(res.status).toBe(200);
    }

    expect(inserted.map((row) => [row.slackChannelId, row.slackChannelName])).toEqual(Array(3).fill([DATA_TEAM_CHANNEL_ID, 'data-help']));
    expect(postMessage.mock.calls.map(([params]) => (params as { channel: string }).channel)).toEqual(Array(3).fill(DATA_TEAM_CHANNEL_ID));
  });

  it('records an ask-the-data-team copied to the clipboard with no channel, whatever the client names', async () => {
    const res = await share({ sessionId: SESSION, type: 'ask_data_team', destination: 'clipboard', slackChannelId: 'C1', slackChannelName: 'general' });

    expect(res.status).toBe(200);
    expect(inserted).toEqual([expect.objectContaining({ type: 'ask_data_team', slackChannelId: null, slackChannelName: null })]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('lets anyone ask the data team, in its channel or not', async () => {
    isSlackUserInChannel.mockResolvedValue(false);

    const res = await share({ ...slackShare, type: 'ask_data_team', slackChannelId: DATA_TEAM_CHANNEL_ID, messageId: MESSAGE });

    expect(res.status).toBe(200);
    expect(isSlackUserInChannel).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: DATA_TEAM_CHANNEL_ID }));
  });

  it('records a clipboard share of a viewable session without posting', async () => {
    const res = await share({ sessionId: SESSION, type: 'share', destination: 'clipboard' });

    expect(res.status).toBe(200);
    expect(inserted).toEqual([expect.objectContaining({ sessionId: SESSION, userId: USER.id, destination: 'clipboard' })]);
    expect(postMessage).not.toHaveBeenCalled();
  });
});
