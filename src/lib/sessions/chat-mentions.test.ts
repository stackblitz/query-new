import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionAccess } from './access';

/**
 * inviteChatMentions: who a chat message's @mentions invite as viewers, and
 * who hears of it. The DB is mocked: the live-profile lookup returns
 * `liveIds`; a session_members insert for someone in `raceMembers` hits the
 * unique key and returns nothing, as ON CONFLICT DO NOTHING would.
 */

let liveIds = new Set<string>();
let raceMembers = new Set<string>();
const memberInserts: Record<string, unknown>[] = [];
const notificationInserts: Record<string, unknown>[] = [];
const executed: unknown[] = [];

function insertInto(rows: Record<string, unknown> | Record<string, unknown>[]) {
  const list = Array.isArray(rows) ? rows : [rows];
  if ('role' in list[0]) {
    return {
      onConflictDoNothing: () => ({
        returning: async () => {
          const kept = list.filter((r) => !raceMembers.has(r.userId as string));
          memberInserts.push(...kept);
          return kept.map((_, i) => ({ id: `m${i}` }));
        },
      }),
    };
  }
  return {
    returning: async () => {
      notificationInserts.push(...list);
      return list.map((r, i) => ({ id: `n${i}`, userId: r.userId }));
    },
  };
}
const db = {
  select: () => ({ from: () => ({ where: async () => [...liveIds].map((id) => ({ id })) }) }),
  insert: () => ({ values: insertInto }),
  execute: async (q: unknown) => void executed.push(q),
  transaction: async (fn: (tx: unknown) => unknown) => fn(db),
};
vi.mock('@/lib/db', () => ({ db }));

const getSessionAccess = vi.fn<(sessionId: string, userId: string, orgId: string) => Promise<SessionAccess | null>>();
vi.mock('./access', () => ({ getSessionAccess }));
/** Where the session opens: /chat/ for a plain conversation. */
let path = '/chat/s1';
vi.mock('@/lib/comments/target', () => ({ sessionPath: async () => path }));

/** Email → profile id, for members of the org; anyone else resolves to null. */
let orgMembers: Record<string, string> = {};
const findOrgMemberByEmail = vi.fn(async (email: string) => (orgMembers[email] ? { id: orgMembers[email] } : null));
let deletedDuringGrant = new Set<string>();
const withLiveInvitee = vi.fn(async (id: string, grant: (tx: unknown) => Promise<unknown>) => (deletedDuringGrant.has(id) ? null : grant(db)));
vi.mock('@/lib/orgs/invitee', () => ({ findOrgMemberByEmail, withLiveInvitee }));

const insertUserAuditEvent = vi.fn(async () => {});
vi.mock('@/lib/audit', () => ({ insertUserAuditEvent }));
const emailNotifications = vi.fn(async () => {});
vi.mock('@/lib/notifications/email', () => ({ emailNotifications }));

const getSlackUserIdByEmail = vi.fn<(email: string) => Promise<string | null>>();
const postMessage = vi.fn<(params: { channel: string; text: string; blocks?: object[] }) => Promise<{ ts: string }>>();
let orgHasSlack = true;
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient: async () => (orgHasSlack ? { getSlackUserIdByEmail, postMessage } : null) }));
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding: async () => ({ productName: 'query' }) }));

const { inviteChatMentions } = await import('./chat-mentions');

const ORG = 'org1';
const OWNER = { id: 'owner', email: 'owner@acme.com' };
const access = (over: Partial<SessionAccess>) => ({ canView: false, role: null, title: 'Churn by region', ...over }) as SessionAccess;
/** The owner, and who else may view already. */
function session({ ownerRole = 'owner', viewers = [] as string[] } = {}) {
  getSessionAccess.mockImplementation(async (_s, userId) =>
    userId === OWNER.id ? access({ canView: true, role: ownerRole as SessionAccess['role'] }) : access({ canView: viewers.includes(userId) }),
  );
}
const send = (content: string) => inviteChatMentions({ sessionId: 's1', messageId: 'msg1', content, author: OWNER, orgId: ORG, appUrl: 'https://app.example' });

beforeEach(() => {
  liveIds = new Set(['jane', 'bob']);
  raceMembers = new Set();
  deletedDuringGrant = new Set();
  orgMembers = { 'jane@acme.com': 'jane', 'bob@acme.com': 'bob' };
  path = '/chat/s1';
  orgHasSlack = true;
  memberInserts.length = 0;
  notificationInserts.length = 0;
  executed.length = 0;
  getSessionAccess.mockReset();
  findOrgMemberByEmail.mockClear();
  insertUserAuditEvent.mockClear();
  emailNotifications.mockClear();
  getSlackUserIdByEmail.mockReset().mockImplementation(async (email) => `U-${email}`);
  postMessage.mockReset().mockResolvedValue({ ts: '1' });
});

afterEach(() => vi.restoreAllMocks());

describe('inviteChatMentions', () => {
  it('adds a mentioned member who cannot view yet as a viewer, audits it, notifies and DMs them', async () => {
    session();
    await send('@[Jane Doe](jane@acme.com) can you check the EMEA numbers?');
    expect(memberInserts).toEqual([{ sessionId: 's1', userId: 'jane', role: 'viewer', invitedBy: 'owner' }]);
    expect(insertUserAuditEvent).toHaveBeenCalledWith(db, OWNER, { orgId: ORG, action: 'session.member_add', target: 's1', metadata: { member: 'jane@acme.com', role: 'viewer', via: 'mention' } });
    expect(notificationInserts).toEqual([{
      orgId: ORG,
      userId: 'jane',
      type: 'chat_mention',
      title: 'owner@acme.com invited you to a conversation',
      body: 'In "Churn by region": @Jane Doe can you check the EMEA numbers?',
      link: '/chat/s1#message-msg1',
    }]);
    expect(emailNotifications).toHaveBeenCalledWith(ORG, ['n0']);
    expect(postMessage).toHaveBeenCalledTimes(1);
    const dm = postMessage.mock.calls[0][0];
    expect(dm.channel).toBe('U-jane@acme.com');
    expect(dm.text).toBe('owner@acme.com invited you to view "Churn by region"');
    expect(JSON.stringify(dm.blocks)).toContain('<https://app.example/chat/s1#message-msg1|Open in query>');
  });

  it("notifies someone who can already view without touching their role", async () => {
    session({ viewers: ['bob'] });
    await send('@bob@acme.com fyi');
    expect(memberInserts).toEqual([]);
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
    expect(notificationInserts.map((n) => n.title)).toEqual(['owner@acme.com mentioned you']);
    expect(postMessage.mock.calls[0][0].text).toBe('owner@acme.com mentioned you in "Churn by region"');
  });

  it('treats a grant made meanwhile as already there: no audit row, a mention not an invite', async () => {
    session();
    raceMembers = new Set(['jane']);
    await send('@jane@acme.com');
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
    expect(notificationInserts.map((n) => n.title)).toEqual(['owner@acme.com mentioned you']);
  });

  it('does nothing for a sender who is not the owner', async () => {
    session({ ownerRole: 'editor' });
    await send('@jane@acme.com');
    expect(findOrgMemberByEmail).not.toHaveBeenCalled();
    expect(memberInserts).toEqual([]);
    expect(notificationInserts).toEqual([]);
  });

  it("does nothing on a paper's, dashboard's or workflow's session", async () => {
    session();
    for (const p of ['/paper/p1', '/dashboard/d1', '/workflows/w1/s1']) {
      path = p;
      await send('@jane@acme.com');
    }
    expect(findOrgMemberByEmail).not.toHaveBeenCalled();
    expect(memberInserts).toEqual([]);
    expect(notificationInserts).toEqual([]);
  });

  it('skips people outside the org, disabled or deleted accounts, and the author', async () => {
    session();
    liveIds = new Set(['jane']);
    orgMembers = { ...orgMembers, 'owner@acme.com': 'owner' };
    deletedDuringGrant = new Set(['jane']);
    await send('@stranger@other.com @bob@acme.com @owner@acme.com @jane@acme.com');
    expect(findOrgMemberByEmail.mock.calls.map((c) => c[0])).toEqual(['stranger@other.com', 'bob@acme.com', 'jane@acme.com']);
    expect(memberInserts).toEqual([]);
    expect(notificationInserts).toEqual([]);
  });

  it('notifies in-app without a DM when the org has no Slack app, or Slack has no such user', async () => {
    session();
    orgHasSlack = false;
    await send('@jane@acme.com');
    expect(notificationInserts).toHaveLength(1);
    expect(postMessage).not.toHaveBeenCalled();

    orgHasSlack = true;
    getSlackUserIdByEmail.mockResolvedValue(null);
    await send('@bob@acme.com');
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    session();
    postMessage.mockRejectedValue(new Error('slack down'));
    findOrgMemberByEmail.mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(send('@jane@acme.com')).resolves.toBeUndefined();
    await expect(send('@jane@acme.com')).resolves.toBeUndefined();
  });

  // A grant made while acting as someone would outlive the impersonation: the admin could invite themselves.
  it.each([{ isImpersonating: true, realEmail: 'admin@acme.com' }, { supportSessionId: 'sess-1' }])('does nothing while an admin acts as the owner (%j)', async (actingAs) => {
    session();
    await inviteChatMentions({ sessionId: 's1', messageId: 'msg1', content: '@jane@acme.com @bob@acme.com', author: { ...OWNER, ...actingAs }, orgId: ORG });
    expect(getSessionAccess).not.toHaveBeenCalled();
    expect(memberInserts).toEqual([]);
    expect(notificationInserts).toEqual([]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('does no work for a message without mentions', async () => {
    await send('what drove churn last quarter? mail me at owner@acme.com');
    expect(getSessionAccess).not.toHaveBeenCalled();
  });
});
