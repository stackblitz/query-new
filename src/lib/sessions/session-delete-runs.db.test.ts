import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Against a real, migrated Postgres: deleting a conversation stops its
 * active runs. They are cancelled first (closing a certification review the
 * cascade would otherwise strand as 'running'), and a running run's checkpoint
 * reads its deleted row as a reason to stop, while a live row in the run's own
 * scope still reads as "go on". Runs of other conversations, and conversations
 * the user may not delete, are untouched. The unit suites mock the database, so
 * this runs only with SESSION_DELETE_DB_TESTS=1 and DATABASE_URL.
 */

const authUser = vi.hoisted(() => ({ current: null as { id: string; email: string | null } | null }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => authUser.current }));

describe.runIf(process.env.SESSION_DELETE_DB_TESTS === '1')('deleting a conversation with active runs, against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { eq, inArray } = await import('drizzle-orm');
  const { dashboardCertificationReviews, dashboards, profiles, runs, sessions, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { runStopReason } = await import('@/lib/agent/zidane/run');
  const { bindOrg, runInOrgScope } = await import('@/lib/db/org-context');
  const { DELETE } = await import('@/app/api/sessions/route');

  const orgId = SINGLE_ORG_ID;
  const created = { users: [] as string[], sessions: [] as string[] };

  async function user() {
    const [p] = await db.insert(profiles).values({ email: `sdr-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id, email: profiles.email });
    created.users.push(p.id);
    return p;
  }
  async function session(userId: string) {
    const [s] = await db.insert(sessions).values({ userId, orgId }).returning({ id: sessions.id });
    created.sessions.push(s.id);
    return s.id;
  }
  async function run(sessionId: string, userId: string, status: 'running' | 'queued' | 'completed') {
    const [r] = await db
      .insert(runs)
      .values({ orgId, sessionId, userId, status, surface: 'chat', startedAt: status === 'queued' ? null : new Date() })
      .returning({ id: runs.id });
    return r.id;
  }
  const runRow = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0];
  // The checkpoint as executeRunZidane polls it: in the scope its claim bound to the run's org.
  const checkpoint = (runId: string) =>
    runInOrgScope(() => {
      bindOrg(orgId);
      return runStopReason(runId, orgId);
    });
  const del = (sessionId: string) => DELETE(new NextRequest(`http://localhost/api/sessions?id=${sessionId}`, { method: 'DELETE' }));

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(async () => {
    if (created.sessions.length) {
      await db.delete(runs).where(inArray(runs.sessionId, created.sessions));
      await db.delete(sessions).where(inArray(sessions.id, created.sessions));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
  });

  it("cancels the conversation's active runs, closes their review, and its running run's checkpoint stops it", async () => {
    const owner = await user();
    authUser.current = owner;
    const sessionId = await session(owner.id);
    const running = await run(sessionId, owner.id, 'running');
    const queued = await run(sessionId, owner.id, 'queued');
    // A certification review the running run does, of a dashboard in another conversation.
    const dashboardSession = await session(owner.id);
    const [dash] = await db.insert(dashboards).values({ orgId, userId: owner.id, sessionId: dashboardSession, title: 'MRR' }).returning({ id: dashboards.id });
    const [review] = await db
      .insert(dashboardCertificationReviews)
      .values({ dashboardId: dash.id, runId: running, requestedBy: owner.id, contentHash: 'h' })
      .returning({ id: dashboardCertificationReviews.id });
    const elsewhere = await run(dashboardSession, owner.id, 'running');

    expect(await checkpoint(running)).toBeNull();

    const res = await del(sessionId);

    expect(res.status).toBe(200);
    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId))).toHaveLength(0);
    expect(await runRow(running)).toBeUndefined();
    expect(await runRow(queued)).toBeUndefined();
    expect(await checkpoint(running)).toBe('deleted');
    const [closed] = await db.select().from(dashboardCertificationReviews).where(eq(dashboardCertificationReviews.id, review.id));
    expect(closed).toMatchObject({ status: 'incomplete', loopStopReason: 'cancelled', runId: null });
    expect(await runRow(elsewhere)).toMatchObject({ status: 'running' });
    expect(await checkpoint(elsewhere)).toBeNull();
  });

  it("leaves a conversation the user doesn't own, and its running run, alone", async () => {
    const owner = await user();
    const other = await user();
    const sessionId = await session(owner.id);
    const running = await run(sessionId, owner.id, 'running');
    authUser.current = other;

    expect((await del(sessionId)).status).toBe(200);

    expect(await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId))).toHaveLength(1);
    expect(await runRow(running)).toMatchObject({ status: 'running', completedAt: null });
    expect(await checkpoint(running)).toBeNull();
  });
});
