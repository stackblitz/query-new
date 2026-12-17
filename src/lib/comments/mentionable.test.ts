import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SessionAccess } from '@/lib/sessions/access';

/** The members query returns `members` (as if they matched), and records its condition. */
let members: { id: string; email: string }[] = [];
const wheres: SQL[] = [];
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (cond: SQL) => {
            wheres.push(cond);
            return { orderBy: () => ({ limit: async () => members }) };
          },
        }),
      }),
    }),
  },
}));
vi.mock('@/lib/orgs/membership', () => ({ orgMemberCondition: async () => sql`is_member` }));
let slackNames = new Map<string, string>();
vi.mock('@/lib/slack/directory', () => ({ getSlackNamesByEmail: async () => slackNames }));
let viewers = new Set<string>();
const getSessionAccess = vi.fn(async (_s: string, userId: string) => ({ canView: viewers.has(userId) }) as SessionAccess);
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));

const { chatMentionSuggestions, mentionSuggestions, MAX_MENTION_SUGGESTIONS } = await import('./mentionable');
const ORG = '00000000-0000-0000-0000-000000000001';
const suggest = (query: string) => mentionSuggestions({ sessionId: 's1', orgId: ORG, userId: 'me', query });
const whereSql = () => new PgDialect().sqlToQuery(wheres.at(-1)!);

beforeEach(() => {
  members = [];
  wheres.length = 0;
  slackNames = new Map();
  viewers = new Set();
  getSessionAccess.mockClear();
});

describe('mentionSuggestions', () => {
  it('suggests members who may view the session, with their Slack names, best match first', async () => {
    members = [
      { id: 'a', email: 'arthur@acme.com' },
      { id: 'dw', email: 'dwhitfield@acme.com' },
      { id: 'da', email: 'dave@acme.com' },
      { id: 'x', email: 'xdavis@acme.com' },
    ];
    slackNames = new Map([['dwhitfield@acme.com', 'Dana Whitfield'], ['arthur@acme.com', 'Arthur Penhallow']]);
    viewers = new Set(['dw', 'da', 'x']);
    expect(await suggest('da')).toEqual([
      { email: 'dwhitfield@acme.com', name: 'Dana Whitfield' },
      { email: 'dave@acme.com', name: null },
      { email: 'xdavis@acme.com', name: null },
    ]);
  });

  it("finds a member by their Slack name however many of the workspace's other people share it", async () => {
    slackNames = new Map(Array.from({ length: 200 }, (_, i) => [`dana${i}@vendor.com`, `Dana ${i}`]));
    slackNames.set('dwhitfield@acme.com', 'Dana Whitfield');
    members = [{ id: 'dw', email: 'dwhitfield@acme.com' }, { id: 'a', email: 'arthur@acme.com' }];
    viewers = new Set(['dw', 'a']);
    expect(await suggest('Dana')).toEqual([{ email: 'dwhitfield@acme.com', name: 'Dana Whitfield' }]);
  });

  it('reads only the org\'s members, never the caller', async () => {
    await suggest('th');
    const { sql: text, params } = whereSql();
    expect(text).toContain('is_member');
    expect(params).toContain('me');
  });

  it('checks access for at most 50 matches', async () => {
    members = Array.from({ length: 100 }, (_, i) => ({ id: `u${i}`, email: `u${i}@acme.com` }));
    expect(await suggest('u')).toEqual([]);
    expect(getSessionAccess).toHaveBeenCalledTimes(50);
  });

  it(`stops at ${MAX_MENTION_SUGGESTIONS} people`, async () => {
    members = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, email: `u${i}@acme.com` }));
    viewers = new Set(members.map((m) => m.id));
    expect(await suggest('')).toHaveLength(MAX_MENTION_SUGGESTIONS);
    expect(getSessionAccess).toHaveBeenCalledTimes(MAX_MENTION_SUGGESTIONS);
  });
});

describe('chatMentionSuggestions', () => {
  const suggestInChat = (query: string) => chatMentionSuggestions({ sessionId: 's1', orgId: ORG, userId: 'me', query });

  it('offers members who cannot view the chat too, saying who can', async () => {
    members = [{ id: 'th', email: 'theo@acme.com' }, { id: 'tl', email: 'tlindqvist@acme.com' }];
    slackNames = new Map([['tlindqvist@acme.com', 'Thea Lindqvist']]);
    viewers = new Set(['th']);
    expect(await suggestInChat('th')).toEqual([
      { email: 'theo@acme.com', name: null, hasAccess: true },
      { email: 'tlindqvist@acme.com', name: 'Thea Lindqvist', hasAccess: false },
    ]);
  });

  it(`reads only the org's members, never the caller, and checks at most ${MAX_MENTION_SUGGESTIONS}`, async () => {
    members = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, email: `u${i}@acme.com` }));
    expect(await suggestInChat('u')).toHaveLength(MAX_MENTION_SUGGESTIONS);
    expect(getSessionAccess).toHaveBeenCalledTimes(MAX_MENTION_SUGGESTIONS);
    const { sql: text, params } = whereSql();
    expect(text).toContain('is_member');
    expect(params).toContain('me');
  });
});
