import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackClient } from './client';

/**
 * The channel gate a schedule's save and each of its posts
 * go through. Slack is stubbed.
 */

const slack = vi.hoisted(() => ({
  findSlackUserIdByEmail: vi.fn(async (_email: string): Promise<string | null> => 'U1'),
  listSlackUserChannels: vi.fn(async (_id: string) => [{ id: 'C1', name: 'deals' }, { id: 'C2', name: 'ops' }]),
}));
const getSlackClient = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<unknown> => slack));
vi.mock('./credentials', () => ({ getSlackClient }));

const { slackChannelRefusal, slackChannelsNotIn } = await import('./channel-access');
const client = slack as unknown as SlackClient;

beforeEach(() => {
  slack.findSlackUserIdByEmail.mockReset().mockResolvedValue('U1');
  slack.listSlackUserChannels.mockReset().mockResolvedValue([{ id: 'C1', name: 'deals' }, { id: 'C2', name: 'ops' }]);
  getSlackClient.mockReset().mockResolvedValue(slack);
});

describe('slackChannelsNotIn', () => {
  it("names the channels the user isn't in, listing their channels once", async () => {
    await expect(slackChannelsNotIn(client, 'a@acme.com', ['C1', 'C3', 'C2', 'C3'])).resolves.toEqual({ noAccount: false, missing: ['C3'] });
    expect(slack.findSlackUserIdByEmail).toHaveBeenCalledWith('a@acme.com');
    expect(slack.listSlackUserChannels).toHaveBeenCalledTimes(1);
  });

  it('names every channel when no Slack account uses the email', async () => {
    slack.findSlackUserIdByEmail.mockResolvedValue(null);
    await expect(slackChannelsNotIn(client, 'a@acme.com', ['C1', 'C2'])).resolves.toEqual({ noAccount: true, missing: ['C1', 'C2'] });
    expect(slack.listSlackUserChannels).not.toHaveBeenCalled();
  });

  it("throws when Slack can't be asked, so a caller can tell that from not a member", async () => {
    slack.listSlackUserChannels.mockRejectedValue(new Error('Slack API error: ratelimited'));
    await expect(slackChannelsNotIn(client, 'a@acme.com', ['C1'])).rejects.toThrow('ratelimited');
  });
});

describe('slackChannelRefusal', () => {
  it('lets a user post to channels they are in', async () => {
    await expect(slackChannelRefusal('org-1', 'a@acme.com', ['C1', 'C2'])).resolves.toBeNull();
  });

  it("refuses channels the user isn't in, naming them", async () => {
    await expect(slackChannelRefusal('org-1', 'a@acme.com', ['C1', 'C9'])).resolves.toEqual({
      status: 403,
      error: 'You can only post to Slack channels you are in (not in: C9)',
    });
  });

  it('refuses a user with no Slack account', async () => {
    slack.findSlackUserIdByEmail.mockResolvedValue(null);
    await expect(slackChannelRefusal('org-1', 'a@acme.com', ['C1'])).resolves.toMatchObject({ status: 403 });
  });

  it("answers 502 when Slack can't be asked", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    slack.findSlackUserIdByEmail.mockRejectedValue(new Error('timeout'));
    await expect(slackChannelRefusal('org-1', 'a@acme.com', ['C1'])).resolves.toEqual({ status: 502, error: 'Could not check the Slack channels' });
    error.mockRestore();
  });

  it('asks nothing for no channels, and 503 without Slack', async () => {
    await expect(slackChannelRefusal('org-1', 'a@acme.com', [])).resolves.toBeNull();
    expect(getSlackClient).not.toHaveBeenCalled();
    getSlackClient.mockResolvedValue(null);
    await expect(slackChannelRefusal('org-1', 'a@acme.com', ['C1'])).resolves.toEqual({ status: 503, error: 'Slack not configured' });
  });
});
