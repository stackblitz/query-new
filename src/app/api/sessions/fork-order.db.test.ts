import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// No org config is saved, so sessionsDefaultVisibility reads as 'private'; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));
const scope = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => ({ id: scope.userId, email: 'u@example.test' }) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));

/**
 * A fork against a real, migrated Postgres: POST /api/sessions
 * copied every message in one insert with the default created_at, so they
 * tied, and a paper made from the fork (ordered by id after it, a random
 * uuid) shuffled them. The fork now lists and papers its copied messages in
 * the source's order, and the paper says the charts it copied were left out.
 * Runs only with FORK_ORDER_DB_TESTS=1 and a database (DATABASE_URL).
 */
describe.runIf(process.env.FORK_ORDER_DB_TESTS === '1')('a forked chat in source order against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq } = await import('drizzle-orm');
  const { artifacts, messages, organizations, papers, profiles, runs, sessions } = await import('@/lib/db/schema');
  const { GET, POST } = await import('./route');
  const { createPaperFromSession } = await import('@/lib/paper/from-session');

  let sourceId = '';
  let forkId = '';
  // Eight turns, a second apart, an hour ago: enough that a shuffle keeping them in order by chance is 1 in 40,320.
  const turns = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i % 2 ? 'Answer' : 'Question'} ${i}` }));

  beforeAll(async () => {
    const [me] = await db.insert(profiles).values({ email: `fork-order-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    scope.userId = me.id;
    const [org] = await db.insert(organizations).values({ slug: `fork-order-${crypto.randomUUID()}`, name: 'Fork order org' }).returning({ id: organizations.id });
    scope.orgId = org.id;
    [{ id: sourceId }] = await db.insert(sessions).values({ orgId: org.id, userId: me.id, title: 'Source' }).returning({ id: sessions.id });
    const start = Date.now() - 3_600_000;
    const rows = await db
      .insert(messages)
      .values(turns.map((t, i) => ({ sessionId: sourceId, ...t, createdByUserId: me.id, createdAt: new Date(start + i * 1000) })))
      .returning({ id: messages.id, content: messages.content });
    const reply = rows.find((r) => r.content === 'Answer 3')!;
    await db.insert(artifacts).values({ sessionId: sourceId, messageId: reply.id, type: 'chart', title: 'Revenue', data: { type: 'bar', title: 'Revenue', data: [] } as never });
  });

  afterAll(async () => {
    if (scope.orgId) {
      // Papers first, then the sessions (their messages, artifacts and runs cascade).
      await db.delete(papers).where(eq(papers.orgId, scope.orgId));
      await db.delete(sessions).where(eq(sessions.orgId, scope.orgId));
      await db.delete(organizations).where(eq(organizations.id, scope.orgId));
    }
    if (scope.userId) await db.delete(profiles).where(eq(profiles.id, scope.userId));
    await getPool().end();
    await getLockPool().end();
  });

  it('lists the copied messages in the source order, each at its own time', async () => {
    const res = await POST(new NextRequest('http://localhost/api/sessions', { method: 'POST', body: JSON.stringify({ forkFromSessionId: sourceId }) }));
    expect(res.status).toBe(201);
    forkId = (await res.json()).session.id;

    const view = await (await GET(new NextRequest(`http://localhost/api/sessions?id=${forkId}`))).json();
    expect(view.messages.map((m: { content: string }) => m.content)).toEqual(turns.map((t) => t.content));
    const times = view.messages.map((m: { created_at: string }) => Date.parse(m.created_at));
    expect(new Set(times).size).toBe(turns.length);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it('papers the copied messages in the source order, and warns that the copied chart was left out', async () => {
    expect(forkId).not.toBe('');
    // The fork's own analysis: a paper needs one, and its reply is the first assistant message at or after its start.
    const startedAt = new Date();
    await db.insert(runs).values({ orgId: scope.orgId, sessionId: forkId, userId: scope.userId, surface: 'chat', status: 'completed', startedAt, completedAt: startedAt });
    await db.insert(messages).values([
      { sessionId: forkId, role: 'user', content: 'Question 8', createdByUserId: scope.userId, createdAt: new Date(startedAt.getTime() - 500) },
      { sessionId: forkId, role: 'assistant', content: 'Answer 9', createdByUserId: scope.userId, createdAt: new Date(startedAt.getTime() + 1000) },
    ]);

    const made = await createPaperFromSession({ sessionId: forkId, userId: scope.userId, orgId: scope.orgId, email: 'u@example.test' });
    if (!made.ok) throw new Error(made.error);
    const text = made.paper.contentText;
    const at = [...turns.map((t) => t.content), 'Question 8', 'Answer 9'].map((c) => text.indexOf(c));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(made.blocks).toBe(0);
    expect(made.warnings).toEqual(["1 chart or story block copied from the conversation this one was forked from was left out: a paper takes only the charts and story blocks this conversation's own analyses made."]);
    // The copy itself is in the fork, pointing at its reply's copy.
    const [copy] = await db.select({ messageId: artifacts.messageId }).from(artifacts).where(and(eq(artifacts.sessionId, forkId), eq(artifacts.type, 'chart')));
    expect(copy.messageId).not.toBeNull();
  });
});
