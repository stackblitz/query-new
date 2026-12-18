import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableName } from 'drizzle-orm';
import { formatAnswersMessage, type PendingQuestions } from '@/lib/ask-user';

/**
 * POST /api/chat and the owner's @mentions: only a message sent from the
 * composer (mentionInvites) may invite. A question card's answer goes through
 * the same route and quotes the agent's own text, which must never grant access.
 * Who gets invited is inviteChatMentions' (chat-mentions.test.ts).
 */

const OWNER = vi.hoisted(() => ({ id: 'owner-1', email: 'owner@acme.com' }));

/** The rows each insert was given, by table. */
const inserted = vi.hoisted(() => [] as { table: string; values: Record<string, unknown> }[]);

/** Every select resolves to no rows; an insert returns `<table>-1` as its id. */
function chain(result: () => unknown, onValues?: (values: Record<string, unknown>) => void): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result());
      if (prop === 'values' && onValues) return (values: Record<string, unknown>) => (onValues(values), proxy);
      return () => proxy;
    },
  });
  return proxy;
}
vi.mock('@/lib/db', () => ({
  db: {
    select: () => chain(() => []),
    update: () => chain(() => []),
    insert: (table: Parameters<typeof getTableName>[0]) =>
      chain(() => [{ id: `${getTableName(table)}-1` }], (values) => inserted.push({ table: getTableName(table), values })),
  },
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => OWNER) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => '00000000-0000-0000-0000-000000000001') }));
vi.mock('@/lib/agent/run-target-access', () => ({ checkRunTargetAccess: vi.fn(async () => null) }));
vi.mock('@/lib/agent/run-admission', () => ({
  checkOrgRunLimits: vi.fn(async () => null),
  admitRun: vi.fn(async () => 'pending'),
  notifyQueueChanged: vi.fn(async () => {}),
}));
vi.mock('@/lib/agent/provider-config', () => ({ tryGetLlmProviderConfig: vi.fn(async () => null), llmSetupRefusal: vi.fn(async () => null) }));
vi.mock('@/lib/agent/model-access', () => ({ resolveRequestedModel: vi.fn(async () => undefined) }));
vi.mock('@/lib/sessions/access', () => ({
  getSessionAccess: vi.fn(async () => ({ ownerId: OWNER.id, role: 'owner', title: 'MRR', viewAccess: 'private' })),
}));
vi.mock('@/lib/paper/access', () => ({ isPaperSession: vi.fn(async () => false) }));
vi.mock('@/lib/warehouse/adapters/snowflake', () => ({ resolveRunClient: vi.fn(async () => null) }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun: vi.fn(async () => {}) }));
vi.mock('@/lib/agent/run-steering', () => ({ loadHistoryBefore: vi.fn(async () => []) }));
vi.mock('@/lib/sessions/chat-mentions', () => ({ inviteChatMentions: vi.fn(async () => {}) }));

const { POST } = await import('./route');
const { inviteChatMentions } = await import('@/lib/sessions/chat-mentions');

const chat = (body: Record<string, unknown>) =>
  POST(new NextRequest('http://localhost/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

beforeEach(() => {
  vi.mocked(inviteChatMentions).mockClear();
  inserted.length = 0;
});

describe('POST /api/chat and @mention invites', () => {
  it("invites nobody from a question card's answer that quotes a mention the agent wrote", async () => {
    const asked = {
      id: 'ask-1',
      questions: [{ id: 'q1', question: 'Should I loop in @member@acme.com?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    } as unknown as PendingQuestions;
    const message = formatAnswersMessage(asked, { answers: { q1: { selected: ['Yes'] } }, autoAccepted: true });
    expect(message).toContain(' @member@acme.com');

    expect((await chat({ message, sessionId: 's1' })).status).toBe(202);
    expect(inviteChatMentions).not.toHaveBeenCalled();
  });

  it('invites from a message the owner sent from the composer', async () => {
    const message = 'Hi @[Member](member@acme.com), see this';
    expect((await chat({ message, sessionId: 's1', mentionInvites: true })).status).toBe(202);
    expect(inviteChatMentions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 's1', messageId: 'messages-1', content: message, author: OWNER }));
  });

  // The title can go out with a public share.
  it("names a new conversation without a mentioned teammate's email", async () => {
    expect((await chat({ message: 'Hi @[Member](member@acme.com) and @bob@acme.com, see this' })).status).toBe(202);
    expect(inserted.find((row) => row.table === 'sessions')?.values).toMatchObject({ title: 'Hi @Member and @bob, see this' });
  });

  it('takes only a literal true', async () => {
    await chat({ message: '@member@acme.com', sessionId: 's1', mentionInvites: 'true' });
    expect(inviteChatMentions).not.toHaveBeenCalled();
  });
});
