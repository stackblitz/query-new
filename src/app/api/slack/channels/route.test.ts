import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * GET /api/slack/channels: the picker lists only the channels the
 * caller's Slack account is in, never every private channel the bot is in.
 * The org's Slack client is stubbed.
 */

const ORG_ID = '00000000-0000-0000-0000-0000000000aa';

const getAuthenticatedUser = vi.hoisted(() => vi.fn(async (): Promise<{ id: string; email: string } | null> => ({ id: 'user-1', email: 'member@acme.com' })));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));

const findSlackUserIdByEmail = vi.hoisted(() => vi.fn(async (_email: string): Promise<string | null> => 'U1'));
const listSlackUserChannels = vi.hoisted(() => vi.fn(async (_slackUserId: string) => [
  { id: 'C2', name: 'analytics' },
  { id: 'C1', name: 'alerts' },
]));
const getSlackClient = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<object | null> => ({ findSlackUserIdByEmail, listSlackUserChannels })));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient }));

const { GET } = await import('./route');

beforeEach(() => {
  getAuthenticatedUser.mockClear();
  getSlackClient.mockClear();
  findSlackUserIdByEmail.mockClear();
  listSlackUserChannels.mockClear();
});

describe('GET /api/slack/channels', () => {
  it("lists the channels the caller's Slack account is in, by name, from the caller's org's Slack", async () => {
    const res = await GET();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ channels: [{ id: 'C1', name: 'alerts' }, { id: 'C2', name: 'analytics' }] });
    expect(getSlackClient).toHaveBeenCalledWith(ORG_ID);
    expect(findSlackUserIdByEmail).toHaveBeenCalledWith('member@acme.com');
    expect(listSlackUserChannels).toHaveBeenCalledWith('U1');
  });

  it('answers 403 naming the email when Slack has no account for it, listing nothing', async () => {
    findSlackUserIdByEmail.mockResolvedValueOnce(null);

    const res = await GET();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'No Slack account uses member@acme.com' });
    expect(listSlackUserChannels).not.toHaveBeenCalled();
  });

  it('answers 502 when Slack cannot be asked', async () => {
    listSlackUserChannels.mockRejectedValueOnce(new Error('Slack API error: ratelimited'));

    const res = await GET();

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to fetch channels' });
  });

  it('answers 503 for an org without Slack', async () => {
    getSlackClient.mockResolvedValueOnce(null);

    const res = await GET();

    expect(res.status).toBe(503);
    expect(findSlackUserIdByEmail).not.toHaveBeenCalled();
  });

  it('answers 401 without a signed-in user, asking Slack nothing', async () => {
    getAuthenticatedUser.mockResolvedValueOnce(null);

    expect((await GET()).status).toBe(401);
    expect(getSlackClient).not.toHaveBeenCalled();
  });
});
