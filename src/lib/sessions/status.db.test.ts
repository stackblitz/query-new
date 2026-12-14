import { afterAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { NextRequest } from 'next/server';

/**
 * getSessionStatuses' SQL and POST /api/sessions/[id]/viewed against a real,
 * migrated Postgres: each status, the precedence between them,
 * "viewed" per user on a shared session, and org scoping. The unit suite has
 * no database, so this runs only with SESSION_STATUS_DB_TESTS=1 and DATABASE_URL.
 */

const auth = vi.hoisted(() => ({ userId: '' }));
vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: async () => (auth.userId ? { id: auth.userId, email: `${auth.userId}@example.test` } : null),
}));
vi.mock('@/lib/orgs/context', async () => {
  const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
  return { resolveOrgId: async () => SINGLE_ORG_ID };
});
// A non-member's view falls back to org.settings.sessionsDefaultVisibility.
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async () => ({ settings: { sessionsDefaultVisibility: 'private' } }),
}));

describe.runIf(process.env.SESSION_STATUS_DB_TESTS === '1')('session status against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { messages, organizations, profiles, runs, sessionMembers, sessionReads, sessions, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { getSessionStatuses } = await import('./status');
  const { cleanupStaleRuns } = await import('@/lib/agent/run-cleanup');
  const { POST: markViewed } = await import('@/app/api/sessions/[id]/viewed/route');

  const created = { users: [] as string[], sessions: [] as string[], orgs: [] as string[] };
  const T = Date.now() - 10 * 60_000;
  const at = (s: number) => new Date(T + s * 1000);

  async function user() {
    const [p] = await db.insert(profiles).values({ email: `status-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    created.users.push(p.id);
    return p.id;
  }
  async function session(userId: string, orgId = SINGLE_ORG_ID) {
    const [s] = await db.insert(sessions).values({ userId, orgId }).returning({ id: sessions.id });
    created.sessions.push(s.id);
    return s.id;
  }
  async function run(sessionId: string, userId: string, status: string, s: number, extra: Partial<typeof runs.$inferInsert> = {}) {
    const terminal = ['completed', 'failed', 'cancelled'].includes(status);
    const [r] = await db
      .insert(runs)
      .values({ sessionId, userId, orgId: SINGLE_ORG_ID, surface: 'chat', status, createdAt: at(s), completedAt: terminal ? at(s + 5) : null, ...extra })
      .returning({ id: runs.id });
    return r.id;
  }
  async function message(sessionId: string, role: string, s: number, asks = false) {
    await db.insert(messages).values({
      sessionId,
      role,
      content: role,
      metadata: asks ? { pending_questions: { id: 'toolu_1', kind: 'clarify', questions: [] } as never } : null,
      createdAt: at(s),
    });
  }
  async function viewed(userId: string, sessionId: string, s: number) {
    await db
      .insert(sessionReads)
      .values({ userId, sessionId, orgId: SINGLE_ORG_ID, lastViewedAt: at(s) })
      .onConflictDoUpdate({ target: [sessionReads.userId, sessionReads.sessionId], set: { lastViewedAt: at(s) } });
  }
  async function statusOf(sessionId: string, userId: string, orgId = SINGLE_ORG_ID) {
    return (await getSessionStatuses([sessionId], userId, orgId)).get(sessionId);
  }

  afterAll(async () => {
    await db.delete(sessions).where(inArray(sessions.id, created.sessions));
    await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  });

  it('is running for a pending, queued or running run, even when viewed', async () => {
    const u = await user();
    for (const status of ['pending', 'queued', 'running']) {
      const s = await session(u);
      await message(s, 'user', 0);
      await run(s, u, status, 1);
      await viewed(u, s, 100);
      expect((await statusOf(s, u))?.status).toBe('running');
    }
  });

  it('is running when a queued run follows a newer cancelled one', async () => {
    const u = await user();
    const s = await session(u);
    await run(s, u, 'running', 0);
    await run(s, u, 'cancelled', 10);
    expect((await statusOf(s, u))?.status).toBe('running');
  });

  it('is waiting on an unanswered question, and not once it is answered', async () => {
    const u = await user();
    const s = await session(u);
    await message(s, 'user', 0);
    await run(s, u, 'completed', 1);
    await message(s, 'assistant', 5, true);
    expect((await statusOf(s, u))?.status).toBe('waiting');

    await message(s, 'user', 20);
    await run(s, u, 'queued', 21);
    expect((await statusOf(s, u))?.status).toBe('running');
  });

  it('is failed with a summary, muted once viewed after the failure', async () => {
    const u = await user();
    const s = await session(u);
    await viewed(u, s, 0);
    await run(s, u, 'failed', 1, { error: 'Snowflake query timed out\nstack...' });
    expect(await statusOf(s, u)).toEqual({ status: 'failed', status_seen: false, error_summary: 'Snowflake query timed out' });
    await viewed(u, s, 60);
    expect(await statusOf(s, u)).toEqual({ status: 'failed', status_seen: true, error_summary: 'Snowflake query timed out' });
  });

  it('turns a crashed run red once cleanup fails it', async () => {
    // Its own org, for the sweep to be limited to: the deployment org's runs are every suite's.
    const [o] = await db.insert(organizations).values({ slug: `st-${crypto.randomUUID().slice(0, 8)}`, name: 'crashed' }).returning({ id: organizations.id });
    created.orgs.push(o.id);
    const u = await user();
    const s = await session(u, o.id);
    await run(s, u, 'running', 0, { orgId: o.id, startedAt: new Date(Date.now() - 2 * 60 * 60_000), createdAt: new Date(Date.now() - 2 * 60 * 60_000) });
    expect((await statusOf(s, u, o.id))?.status).toBe('running');
    await cleanupStaleRuns(new Date(), [o.id]);
    expect(await statusOf(s, u, o.id)).toMatchObject({ status: 'failed', status_seen: false, error_summary: 'Run exceeded maximum runtime of 1 hour' });
  });

  it('is a new result until viewed after the run completed, and nothing when cancelled', async () => {
    const u = await user();
    const s = await session(u);
    await run(s, u, 'completed', 1);
    expect((await statusOf(s, u))?.status).toBe('unread'); // never viewed
    await viewed(u, s, 2); // before completed_at (at(6))
    expect((await statusOf(s, u))?.status).toBe('unread');
    await viewed(u, s, 7);
    expect((await statusOf(s, u))?.status).toBeNull();

    await run(s, u, 'cancelled', 20);
    await viewed(u, s, 0);
    expect((await statusOf(s, u))?.status).toBeNull();
  });

  it('keeps "viewed" per user on a shared session', async () => {
    const owner = await user();
    const member = await user();
    const s = await session(owner);
    await db.insert(sessionMembers).values({ sessionId: s, userId: member, role: 'viewer' });
    await run(s, owner, 'completed', 1);

    auth.userId = owner;
    const res = await markViewed(new NextRequest(`http://localhost/api/sessions/${s}/viewed`, { method: 'POST' }), { params: Promise.resolve({ id: s }) });
    expect(res.status).toBe(200);
    expect((await statusOf(s, owner))?.status).toBeNull();
    expect((await statusOf(s, member))?.status).toBe('unread');

    auth.userId = member;
    await markViewed(new NextRequest(`http://localhost/api/sessions/${s}/viewed`, { method: 'POST' }), { params: Promise.resolve({ id: s }) });
    expect((await statusOf(s, member))?.status).toBeNull();
    const rows = await db.select().from(sessionReads).where(and(eq(sessionReads.sessionId, s), eq(sessionReads.orgId, SINGLE_ORG_ID)));
    expect(rows.map((r) => r.userId).sort()).toEqual([owner, member].sort());
  });

  it('refuses to mark a session the caller may not see', async () => {
    const owner = await user();
    const stranger = await user();
    const s = await session(owner);
    auth.userId = stranger;
    const res = await markViewed(new NextRequest(`http://localhost/api/sessions/${s}/viewed`, { method: 'POST' }), { params: Promise.resolve({ id: s }) });
    expect(res.status).toBe(404);
    expect(await db.select().from(sessionReads).where(and(eq(sessionReads.sessionId, s), eq(sessionReads.orgId, SINGLE_ORG_ID)))).toEqual([]);
  });

  it('reads only runs and reads of the org asked for', async () => {
    const u = await user();
    const s = await session(u);
    await run(s, u, 'running', 0);
    const [other] = await db.insert(organizations).values({ slug: `st-${crypto.randomUUID().slice(0, 8)}`, name: 'other' }).returning({ id: organizations.id });
    created.orgs.push(other.id);
    expect((await statusOf(s, u, other.id))?.status).toBeNull();
  });

  it('answers for every session in one call, and nothing for none', async () => {
    const u = await user();
    const a = await session(u);
    const b = await session(u);
    await run(a, u, 'running', 0);
    const statuses = await getSessionStatuses([a, b], u, SINGLE_ORG_ID);
    expect(statuses.get(a)?.status).toBe('running');
    expect(statuses.get(b)?.status).toBeNull();
    expect((await getSessionStatuses([], u, SINGLE_ORG_ID)).size).toBe(0);
  });
});
