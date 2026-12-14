import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

/**
 * The run limits' LLM token counts against a real, migrated Postgres, across a
 * deleted conversation: deleting a session deletes its runs, and
 * their claude_calls must stay, run_id set null, so neither the rolling 24
 * hours nor the month to date drops. Nor does the hourly run count, which
 * reads run_starts. The unit suite has no database, so this
 * runs only with ORG_RUN_LIMITS_DB_TESTS=1 and DATABASE_URL. It seeds its own
 * org and removes it.
 */
describe.runIf(process.env.ORG_RUN_LIMITS_DB_TESTS === '1')('org run limit usage against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { claudeCalls, organizations, profiles, runs, sessions } = await import('@/lib/db/schema');
  const { clearClosedDaysCache, getOrgRunUsage, orgLimitVerdict } = await import('./org-run-limits');
  const { and, eq, inArray } = await import('drizzle-orm');

  const RUN = crypto.randomUUID().slice(0, 8);
  let org = '';
  let user = '';
  let session = '';
  const runIds: string[] = [];

  beforeAll(async () => {
    [{ id: org }] = await db.insert(organizations).values({ slug: `orl-${RUN}`, name: 'Org run limits' }).returning({ id: organizations.id });
    [{ id: user }] = await db.insert(profiles).values({ email: `orl-${RUN}@example.test`, activeOrgId: org }).returning({ id: profiles.id });
    [{ id: session }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Deleted later' }).returning({ id: sessions.id });
    const rows = await db
      .insert(runs)
      .values([{ orgId: org, sessionId: session, userId: user, surface: 'chat' as const, status: 'completed' }, { orgId: org, sessionId: session, userId: user, surface: 'chat' as const, status: 'completed' }])
      .returning({ id: runs.id });
    runIds.push(...rows.map((r) => r.id));
    // A minute ago (the last 24 hours, today), and the month's first minute
    // (before today unless today is the 1st): 1,110 and 2,220. Plus a call
    // without a run, which nothing here should touch: 3.
    await db.execute(sql`
      INSERT INTO app.claude_calls (org_id, user_id, run_id, source, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, created_at)
      VALUES
        (${org}, ${user}, ${runIds[0]}, 'main', 'model', 1000, 100, 10, 0, NOW() - INTERVAL '1 minute'),
        (${org}, ${user}, ${runIds[1]}, 'main', 'model', 2000, 200, 0, 20, date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + INTERVAL '1 minute'),
        (${org}, ${user}, NULL, 'route_prompt', 'model', 1, 1, 1, 0, NOW() - INTERVAL '2 minutes')
    `);
  });

  afterAll(async () => {
    if (!org) return;
    await db.delete(claudeCalls).where(eq(claudeCalls.orgId, org));
    await db.delete(sessions).where(eq(sessions.orgId, org));
    if (user) await db.delete(profiles).where(eq(profiles.id, user));
    await db.delete(organizations).where(eq(organizations.id, org));
    clearClosedDaysCache();
  });

  it("keeps a deleted conversation's tokens in the 24-hour and monthly counts", async () => {
    clearClosedDaysCache();
    const before = await getOrgRunUsage(org, db, { month: true });
    // From the rows, not a constant: in a month's first minutes a seeded row
    // can fall outside it.
    const month = await db.execute(sql`
      SELECT COALESCE(SUM(input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens), 0)::int AS n
      FROM app.claude_calls
      WHERE org_id = ${org} AND created_at >= date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    `);
    expect(before.llmTokensThisMonth).toBe(Number((month.rows[0] as { n: number }).n));
    expect(before.llmTokensThisMonth).toBeGreaterThan(0);
    expect(before.llmTokensLast24h).toBeGreaterThanOrEqual(1_110 + 3);

    // As DELETE /api/sessions does.
    await db.delete(sessions).where(and(eq(sessions.id, session), eq(sessions.orgId, org)));
    expect(await db.select({ id: runs.id }).from(runs).where(inArray(runs.id, runIds))).toEqual([]);
    const calls = await db.select({ runId: claudeCalls.runId, userId: claudeCalls.userId }).from(claudeCalls).where(eq(claudeCalls.orgId, org));
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.runId === null && c.userId === user)).toBe(true);

    // A fresh read of the closed days too, as the next day's would be.
    clearClosedDaysCache();
    const after = await getOrgRunUsage(org, db, { month: true });
    expect(after.llmTokensThisMonth).toBe(before.llmTokensThisMonth);
    expect(after.llmTokensLast24h).toBe(before.llmTokensLast24h);
    // Deleting the conversation frees no budget.
    const limits = { maxConcurrentRuns: null, maxRunsPerHour: null, dailyLlmTokens: null, monthlyLlmTokens: before.llmTokensThisMonth! };
    expect(orgLimitVerdict(limits, after)).toMatchObject({ refused: 'monthlyLlmTokens' });
  });

  it("keeps a deleted conversation's runs in the hourly run count", async () => {
    const baseline = (await getOrgRunUsage(org, db)).runsLastHour;
    const [{ id: other }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Also deleted' }).returning({ id: sessions.id });
    const run = { orgId: org, sessionId: other, userId: user, surface: 'chat' as const, status: 'completed' as const };
    // Two now, and one from two hours ago, which the hour doesn't count.
    await db.insert(runs).values([run, run, { ...run, createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }]);
    const before = await getOrgRunUsage(org, db);
    expect(before.runsLastHour).toBe(baseline + 2);

    await db.delete(sessions).where(and(eq(sessions.id, other), eq(sessions.orgId, org)));
    expect(await db.select({ id: runs.id }).from(runs).where(eq(runs.sessionId, other))).toEqual([]);
    const after = await getOrgRunUsage(org, db);
    expect(after.runsLastHour).toBe(before.runsLastHour);
    // Deleting the conversation frees no run.
    const limits = { maxConcurrentRuns: null, maxRunsPerHour: after.runsLastHour, dailyLlmTokens: null, monthlyLlmTokens: null };
    expect(orgLimitVerdict(limits, after)).toMatchObject({ refused: 'maxRunsPerHour' });
  });
});
