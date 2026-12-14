import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * recordClaudeCall against a real, migrated Postgres, for a call that lands
 * after its conversation, and so its run, was deleted mid-run: the
 * run's id would fail claude_calls' foreign key, so the call is recorded with
 * no run, in the caller's org, and still counts toward the org's token budgets.
 * The unit suite has no database, so this runs only with
 * USAGE_RECORDER_DB_TESTS=1 and DATABASE_URL. It seeds its own org and removes it.
 */
describe.runIf(process.env.USAGE_RECORDER_DB_TESTS === '1')('recordClaudeCall against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { claudeCalls, organizations, profiles, runs, sessions } = await import('@/lib/db/schema');
  const { recordClaudeCall } = await import('./usage-recorder');
  const { getOrgRunUsage } = await import('@/lib/agent/org-run-limits');
  const { and, eq } = await import('drizzle-orm');

  const RUN = crypto.randomUUID().slice(0, 8);
  let org = '';
  let user = '';
  let session = '';
  let run = '';

  beforeAll(async () => {
    [{ id: org }] = await db.insert(organizations).values({ slug: `ucr-${RUN}`, name: 'Usage recorder' }).returning({ id: organizations.id });
    [{ id: user }] = await db.insert(profiles).values({ email: `ucr-${RUN}@example.test`, activeOrgId: org }).returning({ id: profiles.id });
    [{ id: session }] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Deleted mid-run' }).returning({ id: sessions.id });
    [{ id: run }] = await db
      .insert(runs)
      .values({ orgId: org, sessionId: session, userId: user, surface: 'chat', status: 'running' })
      .returning({ id: runs.id });
  });

  afterAll(async () => {
    if (!org) return;
    await db.delete(claudeCalls).where(eq(claudeCalls.orgId, org));
    await db.delete(sessions).where(eq(sessions.orgId, org));
    if (user) await db.delete(profiles).where(eq(profiles.id, user));
    await db.delete(organizations).where(eq(organizations.id, org));
  });

  it("records a call whose run was deleted mid-run, without the run, in the caller's org", async () => {
    const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 1 };
    await recordClaudeCall({ userId: user, runId: run, orgId: org, source: 'main', model: 'model', usage });
    const [live] = await db.select({ inputTokens: runs.inputTokens }).from(runs).where(eq(runs.id, run));
    expect(live.inputTokens).toBe(1000);
    const before = await getOrgRunUsage(org, db);

    // As DELETE /api/sessions does, while the run is still making calls.
    await db.delete(sessions).where(and(eq(sessions.id, session), eq(sessions.orgId, org)));
    const errors = vi.spyOn(console, 'error');
    await recordClaudeCall({ userId: user, runId: run, orgId: org, source: 'subagent', model: 'model', usage });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();

    const calls = await db
      .select({ runId: claudeCalls.runId, userId: claudeCalls.userId, source: claudeCalls.source, inputTokens: claudeCalls.inputTokens })
      .from(claudeCalls)
      .where(eq(claudeCalls.orgId, org));
    expect(calls).toHaveLength(2);
    expect(calls.find((c) => c.source === 'subagent')).toEqual({ runId: null, userId: user, source: 'subagent', inputTokens: 1000 });

    const after = await getOrgRunUsage(org, db);
    expect(after.llmTokensLast24h).toBe(before.llmTokensLast24h + 1_111);
  });

  // The surface outlives the run, so Usage can still leave out an eval's calls.
  it("records the run's surface on the call, and 0094 backfills it for calls of eval runs", async () => {
    const { default: pg } = await import('pg');
    const { loadMigrations, resolveConnectionConfig } = await import('../../../scripts/migrate.mjs');
    const [s] = await db.insert(sessions).values({ orgId: org, userId: user, title: 'Eval case' }).returning({ id: sessions.id });
    const [evalRun] = await db.insert(runs).values({ orgId: org, sessionId: s.id, userId: user, surface: 'eval', status: 'running' }).returning({ id: runs.id });
    const [chatRun] = await db.insert(runs).values({ orgId: org, sessionId: s.id, userId: user, surface: 'chat', status: 'running' }).returning({ id: runs.id });
    const usage = { input_tokens: 1 };
    await recordClaudeCall({ userId: user, runId: evalRun.id, orgId: org, source: 'main', model: 'surface', usage });
    await recordClaudeCall({ userId: user, runId: chatRun.id, orgId: org, source: 'main', model: 'surface', usage });
    await recordClaudeCall({ userId: user, orgId: org, source: 'route_prompt', model: 'surface', usage });
    const surfaces = async () =>
      Object.fromEntries(
        (await db.select({ runId: claudeCalls.runId, surface: claudeCalls.surface }).from(claudeCalls).where(and(eq(claudeCalls.orgId, org), eq(claudeCalls.model, 'surface'))))
          .map((c) => [c.runId ?? 'none', c.surface]),
      );
    expect(await surfaces()).toEqual({ [evalRun.id]: 'eval', [chatRun.id]: 'chat', none: null });

    // As an older build wrote them: no surface.
    await db.update(claudeCalls).set({ surface: null }).where(eq(claudeCalls.orgId, org));
    const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0094_claude_calls_surface');
    expect(migration).toBeDefined();
    const client = new pg.Client(resolveConnectionConfig());
    await client.connect();
    try {
      await client.query(migration!.sql);
      // A rerun changes nothing.
      await client.query(migration!.sql);
    } finally {
      await client.end();
    }
    // Only an eval run's calls: Usage reads the others' surface from their run.
    expect(await surfaces()).toEqual({ [evalRun.id]: 'eval', [chatRun.id]: null, none: null });
    // The first test's calls: their chat run was deleted, so there is nothing to copy.
    const rest = await db.select({ surface: claudeCalls.surface }).from(claudeCalls).where(and(eq(claudeCalls.orgId, org), eq(claudeCalls.model, 'model')));
    expect(rest.map((c) => c.surface)).toEqual([null, null]);
  });
});
