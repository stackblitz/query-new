import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Scheduled eval runs, regression notices and harness results
 * against a real, migrated Postgres: a due schedule starts one scheduled run a
 * day, a suspended org's never starts, a refusal is recorded once, a completed
 * scheduled run notifies the admins of its newly failing cases once, and the
 * harness's runs land as 'harness' runs with their pack. Agent runs are stubbed
 * as in eval-runs.db.test.ts. Runs only with EVAL_SCHEDULE_DB_TESTS=1 and DATABASE_URL.
 */

vi.mock('@/lib/agent/run-manager', () => ({
  executeRun: vi.fn(async (ctx: { runId: string; message: string }) => {
    const { db } = await import('@/lib/db');
    const { runs, runEvents } = await import('@/lib/db/schema');
    const { eq } = await import('drizzle-orm');
    await db.update(runs).set({ status: 'running', startedAt: new Date() }).where(eq(runs.id, ctx.runId));
    await db.insert(runEvents).values({ runId: ctx.runId, seq: 0, type: 'text', data: { type: 'text', content: `Answer: ${ctx.message} is 24.4.` } });
    // A GMV question's agent run fails, so its case errors.
    const failed = ctx.message.includes('GMV');
    await db.update(runs).set({ status: failed ? 'failed' : 'completed', error: failed ? 'stub failure' : null, completedAt: new Date() }).where(eq(runs.id, ctx.runId));
  }),
}));
vi.mock('@/lib/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin')>()),
  isAdmin: async (email: string) => email.startsWith('evsched-'),
}));
vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  tryGetLlmProviderConfig: async () => null,
  llmSetupRefusal: async () => null,
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: async () => null }));
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient: async () => null }));

describe.runIf(process.env.EVAL_SCHEDULE_DB_TESTS === '1')('eval schedules against Postgres', async () => {
  const { db, getPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const schema = await import('@/lib/db/schema');
  const { evalCaseResults, evalRuns, notifications, orgConfigVersions, orgMemberships, organizations, profiles, runs, sessions } = schema;
  const store = await import('./run-store');
  const { compareCase } = await import('./compare');
  const { notifyEvalRegressions } = await import('./regressions');
  const { insertHarnessRun } = await import('./harness-results');
  const { maybeStartScheduledEvalRun, runEvalSchedules, NO_ADMIN_ERROR } = await import('@/lib/scheduler/eval-schedule');
  const { runWithOrg } = await import('@/lib/db/org-context');

  const tag = crypto.randomUUID().slice(0, 8);
  const created = { orgs: [] as string[], users: [] as string[] };

  async function org(evalsYaml: string, opts: { admin?: boolean; status?: 'active' | 'suspended' } = {}) {
    const [o] = await db
      .insert(organizations)
      .values({ slug: `evsched-${tag}-${created.orgs.length}`, name: 'Eval schedules', status: opts.status ?? 'active' })
      .returning({ id: organizations.id });
    created.orgs.push(o.id);
    let adminId: string | null = null;
    if (opts.admin !== false) {
      const [admin] = await db.insert(profiles).values({ email: `evsched-${tag}-${created.users.length}@example.test` }).returning({ id: profiles.id });
      created.users.push(admin.id);
      await db.insert(orgMemberships).values({ orgId: o.id, profileId: admin.id, role: 'owner' });
      adminId = admin.id;
    }
    // Versions are numbered globally (org_config_versions_version_key).
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('query-new:org-config-versions'))`);
      await client.query(
        `INSERT INTO app.org_config_versions (org_id, version, evals_yaml) VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions), $2)`,
        [o.id, evalsYaml],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    return { orgId: o.id, adminId };
  }

  async function finished(orgId: string, id: string) {
    await vi.waitFor(
      async () => {
        const found = await store.getEvalRun(orgId, id);
        expect(['completed', 'failed', 'cancelled']).toContain(found?.run.status);
      },
      { timeout: 10_000, interval: 50 },
    );
    return (await store.getEvalRun(orgId, id))!;
  }

  const scheduledRuns = (orgId: string) =>
    db.select().from(evalRuns).where(and(eq(evalRuns.orgId, orgId), eq(evalRuns.trigger, 'scheduled')));

  afterAll(async () => {
    // The hourly pass may have started runs in this file's orgs: let them end first.
    await vi.waitFor(
      async () => {
        const active = await db.select({ id: evalRuns.id }).from(evalRuns).where(and(inArray(evalRuns.orgId, created.orgs), inArray(evalRuns.status, ['queued', 'running'])));
        expect(active).toEqual([]);
      },
      { timeout: 15_000, interval: 100 },
    );
    if (created.orgs.length) {
      await db.delete(notifications).where(inArray(notifications.orgId, created.orgs));
      await db.delete(evalRuns).where(inArray(evalRuns.orgId, created.orgs));
      await db.delete(schema.claudeCalls).where(inArray(schema.claudeCalls.orgId, created.orgs));
      await db.delete(runs).where(inArray(runs.orgId, created.orgs));
      await db.delete(sessions).where(inArray(sessions.orgId, created.orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, created.orgs));
      await db.delete(schema.runStarts).where(inArray(schema.runStarts.orgId, created.orgs));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  });

  const scheduled = (hourUtc: number, cases = '  - { id: arr, question: What is ARR?, expect: { facts: ["24.4"] } }\n  - { id: mrr, question: What is MRR?, expect: { facts: ["99.9"] } }') =>
    `settings:\n  schedule: { nightly: true, hourUtc: ${hourUtc} }\ncases:\n${cases}\n`;

  it('starts one scheduled run a day once its hour has come, run as the owner', async () => {
    const { orgId, adminId } = await org(scheduled(0));
    const now = new Date();
    const early = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0));
    const { orgId: lateOrg } = await org(scheduled(23));
    expect(await runWithOrg(lateOrg, () => maybeStartScheduledEvalRun(lateOrg, new Date(early.getTime() + 3600_000)))).toBe('not_due');

    expect(await runWithOrg(orgId, () => maybeStartScheduledEvalRun(orgId, now))).toBe('started');
    const [run] = await scheduledRuns(orgId);
    expect(run).toMatchObject({ startedBy: adminId, trigger: 'scheduled', caseIds: ['arr', 'mrr'] });
    // In progress, then done for the day.
    expect(await runWithOrg(orgId, () => maybeStartScheduledEvalRun(orgId, now))).toBe('not_due');
    await finished(orgId, run.id);
    expect(await runWithOrg(orgId, () => maybeStartScheduledEvalRun(orgId, now))).toBe('not_due');
    // Tomorrow it's due again.
    const tomorrow = new Date(early.getTime() + 24 * 3600_000 + 60_000);
    expect(await runWithOrg(orgId, () => maybeStartScheduledEvalRun(orgId, tomorrow))).toBe('started');
    const all = await scheduledRuns(orgId);
    await Promise.all(all.map((r) => finished(orgId, r.id)));
  });

  it('waits out a run in progress, and records a refusal once', async () => {
    const busy = await org(scheduled(0));
    const manual = await store.insertEvalRun({ orgId: busy.orgId, startedBy: busy.adminId!, trigger: 'manual', configVersion: 1, caseIds: ['arr'], judgeModel: null });
    expect(await runWithOrg(busy.orgId, () => maybeStartScheduledEvalRun(busy.orgId, new Date()))).toBe('in_progress');
    expect(await scheduledRuns(busy.orgId)).toEqual([]);
    await store.cancelEvalRun(busy.orgId, manual.id);

    const orphan = await org(scheduled(0), { admin: false });
    expect(await runWithOrg(orphan.orgId, () => maybeStartScheduledEvalRun(orphan.orgId, new Date()))).toBe('refused');
    expect(await runWithOrg(orphan.orgId, () => maybeStartScheduledEvalRun(orphan.orgId, new Date()))).toBe('not_due');
    const [refused] = await scheduledRuns(orphan.orgId);
    expect(refused).toMatchObject({ status: 'failed', error: NO_ADMIN_ERROR, caseIds: [], caseCount: 0, startedBy: null });
    expect(refused.configVersion).not.toBeNull();
  });

  it('skips a suspended org in the hourly pass, and its unsent regression notices', async () => {
    const active = await org(scheduled(0));
    const suspended = await org(scheduled(0), { status: 'suspended' });
    // A completed scheduled run from before the suspension, its notice never sent.
    const [old] = await db
      .insert(evalRuns)
      .values({ orgId: suspended.orgId, trigger: 'scheduled', status: 'completed', configVersion: 1, caseIds: [], completedAt: new Date(Date.now() - 3600_000), createdAt: new Date(Date.now() - 2 * 86_400_000) })
      .returning({ id: evalRuns.id });
    expect((await store.unnotifiedScheduledRuns(new Date(Date.now() - 86_400_000))).map((r) => r.id)).not.toContain(old.id);
    await runEvalSchedules(new Date());
    expect((await scheduledRuns(suspended.orgId)).map((r) => r.id)).toEqual([old.id]);
    const [run] = await scheduledRuns(active.orgId);
    expect(run).toBeDefined();
    await finished(active.orgId, run.id);
  });

  it("notifies the admins once of a scheduled run's newly failing cases, comparing each case with its last graded result", async () => {
    const { orgId, adminId } = await org(scheduled(0, [
      '  - { id: arr, question: What is ARR?, expect: { facts: ["24.4"] } }',
      '  - { id: mrr, question: What is MRR?, expect: { facts: ["99.9"] } }',
      '  - { id: churn, question: What is churn?, expect: { facts: ["99.9"] } }',
      '  - { id: nps, question: What is NPS?, expect: { facts: ["99.9"] } }',
      '  - { id: gmv, question: What is GMV?, expect: { facts: ["24.4"] } }',
    ].join('\n')));
    // Earlier: mrr passed (then errored, which is looked past), churn failed, gmv passed (and errors now); a harness run where nps passed is never compared.
    const earlier = async (trigger: 'manual' | 'harness', at: number, results: [string, 'passed' | 'failed' | 'errored'][], pack: string | null = null) => {
      const [run] = await db
        .insert(evalRuns)
        .values({ orgId, trigger, status: 'completed', configVersion: trigger === 'harness' ? null : 1, pack, caseIds: results.map(([id]) => id), createdAt: new Date(Date.now() - at) })
        .returning({ id: evalRuns.id });
      await db.insert(evalCaseResults).values(results.map(([caseId, status], position) => ({ orgId, evalRunId: run.id, caseId, position, status })));
      return run.id;
    };
    await earlier('manual', 3 * 3600_000, [['mrr', 'passed'], ['churn', 'passed'], ['gmv', 'passed']]);
    await earlier('manual', 2 * 3600_000, [['mrr', 'errored'], ['churn', 'failed']]);
    const harness = await earlier('harness', 3600_000, [['nps', 'passed']], 'acme');

    // The runner notifies as the run completes.
    expect(await runWithOrg(orgId, () => maybeStartScheduledEvalRun(orgId, new Date()))).toBe('started');
    const [run] = await scheduledRuns(orgId);
    const done = await finished(orgId, run.id);
    expect(done.results.map((r) => [r.caseId, r.status])).toEqual([['arr', 'passed'], ['mrr', 'failed'], ['churn', 'failed'], ['nps', 'failed'], ['gmv', 'errored']]);
    await vi.waitFor(async () => {
      const [row] = await db.select({ at: evalRuns.regressionsNotifiedAt }).from(evalRuns).where(eq(evalRuns.id, run.id));
      expect(row.at).not.toBeNull();
    });

    const sent = await db.select().from(notifications).where(eq(notifications.orgId, orgId));
    expect(sent).toEqual([
      expect.objectContaining({ userId: adminId, type: 'eval_regression', title: '2 eval cases newly failing', link: `/settings/admin/evals?run=${run.id}` }),
    ]);
    expect(sent[0].body).toContain('mrr, gmv failed or errored');
    // The Evals page compares with the same baselines (#562's evalCaseBaselines) and compareCase:
    // what it shows as newly failing (errored included) is exactly what was notified.
    const baselines = await store.evalCaseBaselines(orgId, run.id);
    expect(Object.fromEntries(baselines.map((b) => [b.caseId, b.status]))).toEqual({ mrr: 'passed', churn: 'failed', gmv: 'passed' });
    const byCase = new Map(baselines.map((b) => [b.caseId, b]));
    const pageFailing = done.results.filter((r) => compareCase(r, byCase.get(r.caseId)).change === 'newly_failing').map((r) => r.caseId);
    expect(pageFailing).toEqual(['mrr', 'gmv']);
    expect(await db.transaction((tx) => store.newlyFailingCases(tx, orgId, run.id))).toEqual(pageFailing);
    // Once: a second claim (the sweep) finds it taken.
    expect(await runWithOrg(orgId, () => notifyEvalRegressions(orgId, run.id))).toEqual([]);
    expect(await db.select().from(notifications).where(eq(notifications.orgId, orgId))).toHaveLength(1);
    // The other way round: a harness run is compared only with earlier runs of its pack, not the org's own.
    await earlier('harness', 2700_000, [['nps', 'failed']], 'other');
    const nextHarness = await earlier('harness', 1800_000, [['nps', 'failed'], ['mrr', 'failed']], 'acme');
    expect((await store.evalCaseBaselines(orgId, nextHarness)).map((b) => [b.caseId, b.status, b.evalRunId])).toEqual([['nps', 'passed', harness]]);
  });

  it('records a harness run with its pack, counted as the app counts its runs, and lists it', async () => {
    const { orgId } = await org('');
    const grades = (weight: number) => ({ dimensions: [], warnings: [], weight, passThreshold: 0.7, judgeTokens: { input: 0, output: 0 } });
    const run = await runWithOrg(orgId, () =>
      insertHarnessRun(db, {
        orgId,
        pack: 'acme',
        judgeModel: 'claude-haiku-4-5',
        startedAt: new Date('2026-11-18T04:00:00Z'),
        completedAt: new Date('2026-11-18T05:30:00Z'),
        cases: [
          { caseId: 'a', status: 'passed', score: 1, grades: grades(2), durationMs: 1200.6, error: null },
          { caseId: 'b', status: 'failed', score: 0.4, grades: grades(1), durationMs: 900, error: null },
          { caseId: 'c', status: 'errored', score: null, grades: grades(1), durationMs: 10, error: 'transport' },
          // Partially graded: its score stays out of the run's, as refreshEvalRunTotals leaves it out.
          { caseId: 'd', status: 'not_graded', score: 0.9, grades: grades(1), durationMs: 20, error: null },
          { caseId: 'a', status: 'failed', score: 0, grades: grades(1), durationMs: 1, error: null },
        ],
      }),
    );
    expect(run).toMatchObject({ trigger: 'harness', pack: 'acme', judgeModel: 'claude-haiku-4-5', status: 'completed', configVersion: null, startedBy: null, caseIds: ['a', 'b', 'c', 'd'], caseCount: 4, passedCount: 1, failedCount: 1, erroredCount: 1, notGradedCount: 1 });
    expect(run.score).toBeCloseTo(2.4 / 3);
    const stored = await store.getEvalRun(orgId, run.id);
    expect(stored!.results.map((r) => [r.caseId, r.status, r.durationMs])).toEqual([['a', 'passed', 1201], ['b', 'failed', 900], ['c', 'errored', 10], ['d', 'not_graded', 20]]);
    // The app's own recount agrees with the totals written.
    await store.refreshEvalRunTotals(orgId, run.id);
    const recounted = (await store.getEvalRun(orgId, run.id))!.run;
    expect(recounted.score).toBeCloseTo(run.score!);
    expect(recounted.notGradedCount).toBe(1);
    expect((await store.listEvalRuns(orgId, { limit: 5 })).items).toEqual([expect.objectContaining({ id: run.id, trigger: 'harness', pack: 'acme' })]);
  });
});
