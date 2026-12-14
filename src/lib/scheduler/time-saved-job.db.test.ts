import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * selectSettledSessions' SQL against a real, migrated Postgres: sessions of an
 * org with no LLM set up are left out, so a backlog of them (older, and more
 * than a batch) can't keep the deployment org's sessions from being scored.
 * The unit suite has no database, so this runs only with TIME_SAVED_DB_TESTS=1
 * and DATABASE_URL.
 */

// Reading the orgs' LLM sections subscribes to config changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', () => ({ subscribeToOrgConfigChanges: () => () => {} }));

describe.runIf(process.env.TIME_SAVED_DB_TESTS === '1')('time-saved job selection against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { messages, organizations, profiles, runs, sessions, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { selectSettledSessions } = await import('./time-saved-job');

  const created = { users: [] as string[], sessions: [] as string[], orgs: [] as string[] };

  afterAll(async () => {
    if (created.sessions.length) await db.delete(sessions).where(inArray(sessions.id, created.sessions));
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  });

  /** `n` settled sessions in `orgId`, each with a completed run, last active `daysAgo`. */
  async function settled(orgId: string, userId: string, n: number, daysAgo: number, surface: 'chat' | 'eval' = 'chat'): Promise<string[]> {
    const at = new Date(Date.now() - daysAgo * 24 * 60 * 60_000);
    const rows = await db.insert(sessions).values(Array.from({ length: n }, () => ({ orgId, userId }))).returning({ id: sessions.id });
    const ids = rows.map((r) => r.id);
    created.sessions.push(...ids);
    await db.insert(messages).values(ids.map((sessionId) => ({ sessionId, role: 'user', content: 'q', createdAt: at })));
    await db.insert(runs).values(ids.map((sessionId) => ({ sessionId, userId, orgId, surface, status: 'completed' as const, createdAt: at, completedAt: at })));
    return ids;
  }

  it("selects the deployment org's sessions behind more than a batch of older sessions from an org with no LLM", async () => {
    const [p] = await db.insert(profiles).values({ email: `tsj-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    created.users.push(p.id);
    // No org config stored: no LLM set up.
    const [o] = await db.insert(organizations).values({ slug: `tsj-${crypto.randomUUID()}`, name: 'No LLM org' }).returning({ id: organizations.id });
    created.orgs.push(o.id);

    const noLlm = await settled(o.id, p.id, 501, 3);
    const [deployment] = await settled(SINGLE_ORG_ID, p.id, 1, 2);

    const selected = (await selectSettledSessions({ sinceDays: 30, limit: 500 })).map((s) => s.sessionId);
    expect(selected).toContain(deployment);
    expect(selected.filter((id) => noLlm.includes(id))).toEqual([]);
  }, 60_000);

  it("leaves out an eval run's session, next to a chat session", async () => {
    const [p] = await db.insert(profiles).values({ email: `tsj-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    created.users.push(p.id);
    const [chat] = await settled(SINGLE_ORG_ID, p.id, 1, 1);
    const [evalCase] = await settled(SINGLE_ORG_ID, p.id, 1, 1, 'eval');

    const selected = (await selectSettledSessions({ sinceDays: 30, limit: 500 })).map((s) => s.sessionId);
    expect(selected).toContain(chat);
    expect(selected).not.toContain(evalCase);
  }, 60_000);
});
