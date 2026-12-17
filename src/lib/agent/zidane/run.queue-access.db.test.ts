import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Requires a migrated PostgreSQL database. The agent and warehouse are never started.
const executeRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../run-manager', () => ({ executeRun }));
// Starting a queued run reads org config and the sender's org access, which subscribe to their changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: async () => null }));

describe.runIf(process.env.RUN_QUEUE_ACCESS_DB_TESTS === '1' && !!process.env.DATABASE_URL)('queued run access against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { dashboards, messages, orgMemberships, organizations, profiles, runEvents, runs, sessionMembers, sessions } = await import('@/lib/db/schema');
  const { startNextQueuedRun } = await import('./run');
  const { and, asc, eq } = await import('drizzle-orm');
  const suffix = crypto.randomUUID().slice(0, 8);
  let org = '';
  let owner = '';
  let member = '';
  let session = '';
  let dashboard = '';

  beforeAll(async () => {
    [{ id: org }] = await db.insert(organizations).values({ slug: `queue-access-${suffix}`, name: 'Queue access' }).returning({ id: organizations.id });
    [{ id: owner }] = await db.insert(profiles).values({ email: `queue-owner-${suffix}@example.test`, activeOrgId: org }).returning({ id: profiles.id });
    [{ id: member }] = await db.insert(profiles).values({ email: `queue-member-${suffix}@example.test`, activeOrgId: org }).returning({ id: profiles.id });
    // The org isn't SINGLE_ORG_ID: without a membership the sender has no org access, which fails the run on its own.
    await db.insert(orgMemberships).values({ orgId: org, profileId: member, role: 'member' });
    [{ id: session }] = await db.insert(sessions).values({ orgId: org, userId: owner, title: 'Queued access' }).returning({ id: sessions.id });
    [{ id: dashboard }] = await db.insert(dashboards).values({ orgId: org, userId: owner, sessionId: session, title: 'Shared dashboard', editAccess: 'org' }).returning({ id: dashboards.id });
  });

  afterAll(async () => {
    if (session) await db.delete(sessions).where(eq(sessions.id, session));
    if (owner) await db.delete(profiles).where(eq(profiles.id, owner));
    if (member) await db.delete(profiles).where(eq(profiles.id, member));
    if (org) await db.delete(organizations).where(eq(organizations.id, org));
  });

  it('fails a queued member run after its session membership and dashboard edit grant are revoked', async () => {
    await db.insert(sessionMembers).values({ sessionId: session, userId: member, role: 'editor', invitedBy: owner });
    const [{ id: active }] = await db.insert(runs).values({ orgId: org, sessionId: session, userId: owner, status: 'running', surface: 'chat' }).returning({ id: runs.id });
    const [{ id: messageId }] = await db.insert(messages).values({ sessionId: session, role: 'user', content: 'change the widget', createdByUserId: member }).returning({ id: messages.id });
    const [{ id: queued }] = await db.insert(runs).values({ orgId: org, sessionId: session, userId: member, messageId, dashboardId: dashboard, status: 'queued', surface: 'dashboard' }).returning({ id: runs.id });

    await db.delete(sessionMembers).where(and(eq(sessionMembers.sessionId, session), eq(sessionMembers.userId, member)));
    await db.update(dashboards).set({ editAccess: 'private' }).where(eq(dashboards.id, dashboard));
    await db.update(runs).set({ status: 'completed' }).where(eq(runs.id, active));
    await startNextQueuedRun(session, org);

    expect(executeRun).not.toHaveBeenCalled();
    const [row] = await db.select({ status: runs.status, error: runs.error }).from(runs).where(eq(runs.id, queued));
    expect(row).toEqual({ status: 'failed', error: 'Run access was revoked while queued' });
    expect((await db.select({ type: runEvents.type }).from(runEvents).where(eq(runEvents.runId, queued)).orderBy(asc(runEvents.seq))).map((event) => event.type)).toEqual(['error', 'done']);
  });
});
