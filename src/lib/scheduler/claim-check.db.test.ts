import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * claimCheck and reconcileChecks against a real, migrated Postgres, alongside
 * the job-row claim a pod that predates checks still runs during a deploy. The
 * unit suite has no database, so this runs only with
 * SCHEDULED_QUERY_CHECKS_DB_TESTS=1 and DATABASE_URL. Rows live in an org of
 * the test's own; reconcileChecks sweeps every org, so only that org is asserted.
 */

describe.runIf(process.env.SCHEDULED_QUERY_CHECKS_DB_TESTS === '1')('claimCheck and reconcileChecks against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { and, asc, eq, sql } = await import('drizzle-orm');
  const { organizations, profiles, scheduledQueries, scheduledQueryChecks } = await import('@/lib/db/schema');
  const { runWithOrg } = await import('@/lib/db/org-context');
  const { applyCheckWrites, claimCheck, ClaimRejected, reconcileChecks } = await import('./claim-check');
  const { planCheckWrites } = await import('./checks-input');
  const { CHECK_FIELDS } = await import('./check-config');
  const { PatchBodySchema } = await import('./scheduled-query-body');

  let orgId: string;
  let ownerId: string;

  beforeAll(async () => {
    const [org] = await db.insert(organizations).values({ slug: `cc-${crypto.randomUUID()}`, name: 'Claim check test org' }).returning({ id: organizations.id });
    const [owner] = await db.insert(profiles).values({ email: `cc-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    orgId = org.id;
    ownerId = owner.id;
  });

  afterAll(async () => {
    if (!orgId) return;
    await db.delete(scheduledQueries).where(eq(scheduledQueries.orgId, orgId));
    await db.delete(profiles).where(eq(profiles.id, ownerId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  const CHECK_COLS = {
    sqlQuery: 'select 1',
    thresholdMetric: 'row_count',
    thresholdOperator: 'gt',
    thresholdValue: '0',
    cronExpression: '* * * * *',
    scheduleLabel: 'Every minute',
    timezone: 'UTC',
  };
  const due = () => new Date(Date.now() - 60_000);

  /** A due job with one due check per label, check #1 mirrored on the job as createScheduledQuery leaves it. */
  async function job(labels = ['Check 1'], withChecks = true) {
    const nextRunAt = due();
    const [q] = await db
      .insert(scheduledQueries)
      .values({ ...CHECK_COLS, orgId, userId: ownerId, name: 'claim test', nextRunAt })
      .returning();
    const checks = withChecks
      ? await db
          .insert(scheduledQueryChecks)
          .values(labels.map((label, position) => ({ ...CHECK_COLS, scheduledQueryId: q.id, orgId, label, position, nextRunAt })))
          .returning()
      : [];
    return { jobId: q.id, checks: checks.sort((a, b) => a.position - b.position) };
  }

  const claim = (checkId: string, mode: 'scheduled' | 'manual' | 'refused' = 'scheduled') =>
    runWithOrg(orgId, () => db.transaction((tx) => claimCheck(tx, { checkId, orgId, mode })));
  const readJob = async (id: string) => (await db.select().from(scheduledQueries).where(and(eq(scheduledQueries.id, id), eq(scheduledQueries.orgId, orgId))))[0];
  const readCheck = async (id: string) => (await db.select().from(scheduledQueryChecks).where(eq(scheduledQueryChecks.id, id)))[0];

  it('a slot is claimed once', async () => {
    const { jobId, checks } = await job();
    const results = await Promise.allSettled([claim(checks[0].id), claim(checks[0].id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ClaimRejected);

    const [q, c] = [await readJob(jobId), await readCheck(checks[0].id)];
    expect(q.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(c.nextRunAt).toEqual(q.nextRunAt);
    expect(c.lastRunAt).toEqual(q.lastRunAt);
  });

  it('old-code claim beats check #1', async () => {
    const { jobId, checks } = await job();
    // The claim of a pod that predates checks (an older execute-scheduled-query.ts).
    // org-scope: test reproduces the pre-checks claim, with its org_id guard.
    const old = await db.execute(sql`UPDATE app.scheduled_queries
      SET next_run_at = ${new Date(Date.now() + 60_000)}, last_run_at = NOW(), updated_at = NOW()
      WHERE id = ${jobId} AND org_id = ${orgId} AND next_run_at <= NOW()
      RETURNING id`);
    expect(old.rows).toHaveLength(1);
    await expect(claim(checks[0].id)).rejects.toBeInstanceOf(ClaimRejected);
    // The check was not touched: still due until reconcile copies the job's slot.
    expect((await readCheck(checks[0].id)).lastRunAt).toBeNull();
  });

  it('old-code claim issued during a check claim loses once it commits', async () => {
    const { jobId, checks } = await job();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => (locked = r));
    // The claim transaction holds the job lock until `release`.
    const claiming = runWithOrg(orgId, () =>
      db.transaction(async (tx) => {
        const out = await claimCheck(tx, { checkId: checks[0].id, orgId, mode: 'scheduled' });
        locked();
        await hold;
        return out;
      }),
    );
    await lockTaken;
    // org-scope: test reproduces the pre-checks claim, with its org_id guard.
    const old = db.execute(sql`UPDATE app.scheduled_queries
      SET next_run_at = ${new Date(Date.now() + 60_000)}, last_run_at = NOW(), updated_at = NOW()
      WHERE id = ${jobId} AND org_id = ${orgId} AND next_run_at <= NOW()
      RETURNING id`);
    await new Promise((r) => setTimeout(r, 200)); // let the UPDATE reach the row lock
    release();
    await claiming;
    expect((await old).rows).toHaveLength(0);
    expect((await readCheck(checks[0].id)).lastRunAt).not.toBeNull();
  });

  it('reconcile copies an old-code edit', async () => {
    const { jobId, checks } = await job();
    // An old pod's PATCH and claim write only the job row; NOW() carries microseconds.
    // org-scope: test writes its own org's job as old code would.
    await db.execute(sql`UPDATE app.scheduled_queries SET sql_query = 'select 2', last_run_at = NOW() WHERE id = ${jobId} AND org_id = ${orgId}`);
    await reconcileChecks();
    const once = await readCheck(checks[0].id);
    expect(once.sqlQuery).toBe('select 2');
    expect(once.lastRunAt).not.toBeNull();

    await reconcileChecks();
    expect((await readCheck(checks[0].id)).updatedAt).toEqual(once.updatedAt);
  });

  it('reconcile creates check #1 for a job inserted without one', async () => {
    const { jobId } = await job([], false);
    await reconcileChecks();
    const checks = await db.select().from(scheduledQueryChecks).where(eq(scheduledQueryChecks.scheduledQueryId, jobId));
    expect(checks).toHaveLength(1);
    // In the job's org, not the column default.
    expect(checks[0]).toMatchObject({ orgId, label: 'Check 1', position: 0, sqlQuery: CHECK_COLS.sqlQuery });
  });

  it('promotion under the lock', async () => {
    const { jobId, checks } = await job(['A', 'B']);
    const [a, b] = checks;
    // Reorder so B is check #1 (the PATCH route writes positions and the job mirror in one transaction).
    await db.update(scheduledQueryChecks).set({ position: 1 }).where(eq(scheduledQueryChecks.id, a.id));
    await db.update(scheduledQueryChecks).set({ position: 0 }).where(eq(scheduledQueryChecks.id, b.id));
    const jobBefore = await readJob(jobId);

    expect(await claim(a.id)).toEqual({ jobId, position: 1 });
    const jobAfter = await readJob(jobId);
    expect(jobAfter.nextRunAt).toEqual(jobBefore.nextRunAt);
    expect(jobAfter.lastRunAt).toBeNull();
    expect((await readCheck(a.id)).lastRunAt).not.toBeNull();

    const ordered = await db.select().from(scheduledQueryChecks).where(eq(scheduledQueryChecks.scheduledQueryId, jobId)).orderBy(asc(scheduledQueryChecks.position));
    expect(ordered.map((c) => c.label)).toEqual(['B', 'A']);
  });

  describe('applyCheckWrites keeps one live check at position 0', () => {
    type Row = typeof scheduledQueryChecks.$inferSelect;
    const input = (r: Row | { label: string }) => {
      const raw: Record<string, unknown> = 'id' in r ? { id: r.id, label: r.label } : { label: r.label };
      for (const f of CHECK_FIELDS) raw[f] = 'id' in r ? r[f] : CHECK_COLS[f as keyof typeof CHECK_COLS] ?? (f === 'thresholdEnabled' ? false : null);
      return raw;
    };
    async function apply(jobId: string, live: Row[], next: (Row | { label: string })[]) {
      const { checks } = PatchBodySchema.parse({ checks: next.map(input) });
      await runWithOrg(orgId, () => db.transaction((tx) => applyCheckWrites(tx, { id: jobId, orgId }, planCheckWrites(live, checks!, new Date()), new Date())));
      const rows = await db
        .select()
        .from(scheduledQueryChecks)
        .where(and(eq(scheduledQueryChecks.scheduledQueryId, jobId), sql`${scheduledQueryChecks.deletedAt} IS NULL`))
        .orderBy(asc(scheduledQueryChecks.position));
      return rows.map((c) => [c.label, c.position]);
    }

    it('swaps the first two checks', async () => {
      const { jobId, checks: [a, b] } = await job(['A', 'B']);
      expect(await apply(jobId, [a, b], [b, a])).toEqual([['B', 0], ['A', 1]]);
    });

    it('inserts a new check at the front', async () => {
      const { jobId, checks: [a, b] } = await job(['A', 'B']);
      expect(await apply(jobId, [a, b], [{ label: 'New' }, a, b])).toEqual([['New', 0], ['A', 1], ['B', 2]]);
    });

    it('removes the first check', async () => {
      const { jobId, checks: [a, b] } = await job(['A', 'B']);
      expect(await apply(jobId, [a, b], [b])).toEqual([['B', 0]]);
    });

    it('rejects a second live check at position 0', async () => {
      const { jobId } = await job(['A']);
      await expect(db.insert(scheduledQueryChecks).values({ ...CHECK_COLS, scheduledQueryId: jobId, orgId, label: 'Dup', position: 0 })).rejects.toThrow();
    });
  });
});
