import { afterAll, describe, expect, it, vi } from 'vitest';
import type { EvalCaseStatus } from './run-types';

/**
 * In-app eval runs against a real, migrated Postgres: the tables and
 * their policies, a whole run whose agent runs are stubbed (they write the
 * run_events the trace reader reads), cancellation, the stale-run sweep,
 * retention, memory isolation and the history list. Runs only with
 * EVAL_RUNS_DB_TESTS=1 and DATABASE_URL.
 */

// The agent run, stubbed: it claims its row like the real loop, then either
// answers (events + completed) or, for a question containing "wait", runs
// until it is cancelled, polling its status as the real loop does.
vi.mock('@/lib/agent/run-manager', () => ({
  executeRun: vi.fn(async (ctx: { runId: string; sessionId: string; message: string }) => {
    const { db } = await import('@/lib/db');
    const { runs, runEvents } = await import('@/lib/db/schema');
    const { eq } = await import('drizzle-orm');
    await db.update(runs).set({ status: 'running', startedAt: new Date() }).where(eq(runs.id, ctx.runId));
    if (ctx.message.includes('wait')) {
      for (let i = 0; i < 200; i++) {
        const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, ctx.runId));
        if (row.status === 'cancelled') return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('never cancelled');
    }
    const events = [
      { type: 'tool_use', data: { type: 'tool_use', toolName: 'query_snowflake', toolInput: { sql: 'SELECT sum(arr) AS arr FROM fct_arr' }, callId: 'c1' } },
      { type: 'tool_result', data: { type: 'tool_result', toolName: 'query_snowflake', toolResult: { columns: ['ARR'], rows: [{ ARR: 24.4 }], row_count: 1 }, callId: 'c1' } },
      { type: 'text', data: { type: 'text', content: `Answer to ${ctx.message}: ARR is $24.4M.` } },
    ];
    await db.insert(runEvents).values(events.map((e, seq) => ({ runId: ctx.runId, seq, ...e })));
    await db.update(runs).set({ status: 'completed', completedAt: new Date() }).where(eq(runs.id, ctx.runId));
  }),
}));
vi.mock('@/lib/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin')>()),
  isAdmin: async (email: string) => email.startsWith('evadmin-'),
}));
// No LLM config read (the judge is off) and no warehouse: deterministic checks only.
vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  tryGetLlmProviderConfig: async () => null,
  llmSetupRefusal: async () => null,
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: async () => null }));
// The org config cache (the org's limits) subscribes to changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
}));

describe.runIf(process.env.EVAL_RUNS_DB_TESTS === '1')('eval runs against Postgres', async () => {
  const { db, getPool } = await import('@/lib/db');
  const { and, eq, inArray, sql } = await import('drizzle-orm');
  const schema = await import('@/lib/db/schema');
  const { agentMemories, evalCaseResults, evalRuns, messages, orgConfigVersions, organizations, profiles, runs, sessionMemories, sessions } = schema;
  const store = await import('./run-store');
  const { startEvalRun } = await import('./runner');
  const { cancelRun } = await import('@/lib/agent/run-cancel');
  const { executeMemoryCommand, MEMORY_READ_ONLY } = await import('@/lib/agent/tools/memory');
  const { listedSessionsWhere } = await import('@/lib/sessions/status');
  const { purgeTable } = await import('@/lib/scheduler/retention-purge');

  const tag = crypto.randomUUID().slice(0, 8);
  const created = { orgs: [] as string[], users: [] as string[] };

  async function org(evalsYaml: string) {
    const [o] = await db.insert(organizations).values({ slug: `evrun-${tag}-${created.orgs.length}`, name: 'Eval runs' }).returning({ id: organizations.id });
    created.orgs.push(o.id);
    const [admin] = await db.insert(profiles).values({ email: `evadmin-${tag}-${created.users.length}@example.test` }).returning({ id: profiles.id });
    created.users.push(admin.id);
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
    return { orgId: o.id, adminId: admin.id };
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

  afterAll(async () => {
    if (created.orgs.length) {
      await db.delete(evalRuns).where(inArray(evalRuns.orgId, created.orgs));
      await db.delete(schema.claudeCalls).where(inArray(schema.claudeCalls.orgId, created.orgs));
      await db.delete(runs).where(inArray(runs.orgId, created.orgs));
      await db.delete(sessions).where(inArray(sessions.orgId, created.orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, created.orgs));
      await db.delete(schema.runStarts).where(inArray(schema.runStarts.orgId, created.orgs));
      await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.orgId, created.orgs));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
  });

  const FILE = `
cases:
  - id: arr
    question: What is ARR?
    expect:
      facts: ["24.4"]
      tools: { mustCall: [query_snowflake], sqlMustMatch: ["/from fct_arr/i"] }
  - id: wrong
    question: What is MRR?
    expect:
      facts: ["99.9"]
  - id: tone
    question: Summarise ARR
    rubric: Is it clear?
`;

  it('has an org_isolation policy on both tables', async () => {
    const { rows } = await db.execute(sql`SELECT tablename FROM pg_policies WHERE schemaname = 'app' AND policyname = 'org_isolation' AND tablename IN ('eval_runs', 'eval_case_results') ORDER BY tablename`);
    expect(rows.map((r) => r.tablename)).toEqual(['eval_case_results', 'eval_runs']);
  });

  it('runs every case as an eval agent run of the admin, grades it, and keeps it out of history', async () => {
    const { orgId, adminId } = await org(FILE);
    const started = await startEvalRun({ orgId, startedBy: adminId });
    if (!started.ok) throw new Error(started.error);
    const { run, results } = await finished(orgId, started.run.id);

    expect(run).toMatchObject({ status: 'completed', caseCount: 3, passedCount: 1, failedCount: 1, erroredCount: 0, notGradedCount: 1, judgeModel: null, startedBy: adminId, trigger: 'manual' });
    expect(run.caseIds).toEqual(['arr', 'wrong', 'tone']);
    expect(run.score).toBeCloseTo(0.5);
    expect(run.heartbeatAt).toBeNull();
    expect(results.map((r) => [r.caseId, r.status, r.score])).toEqual([
      ['arr', 'passed', 1],
      ['wrong', 'failed', 0],
      ['tone', 'not_graded', null],
    ]);
    const [arr] = results;
    expect(arr.answer).toBe('Answer to What is ARR?: ARR is $24.4M.');
    expect(arr.sql).toEqual([{ sql: 'SELECT sum(arr) AS arr FROM fct_arr', rowCount: 1 }]);
    expect(arr.grades?.dimensions.map((d) => d.dimension)).toEqual(['tool_usage', 'data_quality']);

    // Each case: an agent run with surface 'eval' in the org, the admin's, in its own session.
    const agentRuns = await db.select().from(runs).where(inArray(runs.id, results.map((r) => r.agentRunId!)));
    expect(agentRuns).toHaveLength(3);
    for (const r of agentRuns) expect(r).toMatchObject({ orgId, userId: adminId, surface: 'eval', status: 'completed' });
    const evalSessions = results.map((r) => r.sessionId!);
    const questions = await db.select({ content: messages.content }).from(messages).where(inArray(messages.sessionId, evalSessions));
    expect(questions.map((q) => q.content).sort()).toEqual(['Summarise ARR', 'What is ARR?', 'What is MRR?']);

    // The history list shows the admin's chat but none of the eval sessions.
    const [chat] = await db.insert(sessions).values({ orgId, userId: adminId, title: 'chat' }).returning({ id: sessions.id });
    await db.insert(runs).values({ orgId, sessionId: chat.id, userId: adminId, status: 'completed', surface: 'chat' });
    const listed = await db.select({ id: sessions.id }).from(sessions).where(listedSessionsWhere(adminId, orgId));
    expect(listed.map((s) => s.id)).toEqual([chat.id]);

    // No memory of any kind was written for the admin.
    expect(await db.select().from(sessionMemories).where(inArray(sessionMemories.sessionId, evalSessions))).toEqual([]);
    expect(await db.select().from(agentMemories).where(eq(agentMemories.userId, adminId))).toEqual([]);

    // Listed newest first; another org sees none of it.
    const other = await org(FILE);
    expect((await store.listEvalRuns(orgId, { limit: 10 })).items.map((r) => r.id)).toEqual([run.id]);
    expect(await store.getEvalRun(other.orgId, run.id)).toBeNull();
    expect((await store.listEvalRuns(other.orgId, { limit: 10 })).items).toEqual([]);
    expect(await store.cancelEvalRun(other.orgId, run.id)).toBeNull();
    // A finished run can't be cancelled.
    expect(await store.cancelEvalRun(orgId, run.id)).toEqual({ cancelled: false, agentRunIds: [] });
  });

  it('allows one run in progress per org, and pages the list', async () => {
    const { orgId, adminId } = await org(FILE);
    const input = { orgId, startedBy: adminId, trigger: 'manual' as const, configVersion: 1, caseIds: ['a'], judgeModel: null };
    const first = await store.insertEvalRun(input);
    await expect(store.insertEvalRun(input)).rejects.toBeInstanceOf(store.EvalRunInProgressError);
    await store.cancelEvalRun(orgId, first.id);
    const second = await store.insertEvalRun(input);
    await store.cancelEvalRun(orgId, second.id);
    const page1 = await store.listEvalRuns(orgId, { limit: 1 });
    expect(page1.items.map((r) => r.id)).toEqual([second.id]);
    const page2 = await store.listEvalRuns(orgId, { limit: 1, cursor: page1.nextCursor });
    expect(page2).toEqual({ items: [expect.objectContaining({ id: first.id })], nextCursor: null });
    // With the starter's email, for the history's "who".
    const [admin] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, adminId));
    expect(page1.items[0].startedByEmail).toBe(admin.email);
    expect((await store.getEvalRun(orgId, first.id))!.run.startedByEmail).toBe(admin.email);
  });

  it("compares each case with its latest earlier pass or fail in a completed run, whatever else that run ran", async () => {
    const { orgId, adminId } = await org(FILE);
    const other = await org(FILE);
    let minute = 0;
    // A run of `outcomes`' cases, given those statuses, created a minute after the last, then ended `end`.
    const ran = async (outcomes: Record<string, [EvalCaseStatus, number?]>, end: 'completed' | 'cancelled' | 'active' = 'completed', o = orgId, by = adminId) => {
      const run = await store.insertEvalRun({ orgId: o, startedBy: by, trigger: 'manual', configVersion: 1, caseIds: Object.keys(outcomes), judgeModel: null });
      await db
        .update(evalRuns)
        .set({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, ++minute)) })
        .where(eq(evalRuns.id, run.id));
      for (const [caseId, [status, score]] of Object.entries(outcomes)) {
        await db
          .update(evalCaseResults)
          .set({ status, score: score ?? null })
          .where(and(eq(evalCaseResults.evalRunId, run.id), eq(evalCaseResults.caseId, caseId)));
      }
      if (end === 'completed') await store.finishEvalRun(o, run.id, { status: 'completed' });
      if (end === 'cancelled') await store.cancelEvalRun(o, run.id);
      return run;
    };
    const full = await ran({ a: ['passed', 0.9], b: ['failed', 0.2], c: ['errored'], d: ['passed', 1] });
    // A one-case run after it: only `a` moves on.
    const one = await ran({ a: ['failed', 0.1] });
    // Neither a cancelled run's results nor a not-graded case count.
    await ran({ b: ['passed', 1] }, 'cancelled');
    await ran({ c: ['not_graded'] });
    // Another org's later results don't either.
    await ran({ a: ['passed', 1], b: ['passed', 1] }, 'completed', other.orgId, other.adminId);
    const latest = await ran({ a: ['pending'], b: ['pending'], c: ['pending'], e: ['pending'] }, 'active');

    const byCase = async (o: string, id: string) =>
      Object.fromEntries((await store.evalCaseBaselines(o, id)).map((b) => [b.caseId, [b.status, b.score, b.evalRunId]]));
    expect(await byCase(orgId, latest.id)).toEqual({ a: ['failed', 0.1, one.id], b: ['failed', 0.2, full.id] });
    expect(await byCase(orgId, one.id)).toEqual({ a: ['passed', 0.9, full.id] });
    expect(await byCase(orgId, full.id)).toEqual({});
    // Another org's run id finds nothing.
    expect(await byCase(other.orgId, latest.id)).toEqual({});
    const [first] = await store.evalCaseBaselines(orgId, latest.id);
    expect(first).toMatchObject({ configVersion: 1, runCreatedAt: new Date(Date.UTC(2026, 0, 1, 0, 2)) });
    await store.cancelEvalRun(orgId, latest.id);
  });

  it('cancels: the running cases\' agent runs are cancelled and the rest never start', async () => {
    const { orgId, adminId } = await org(`
cases:
  - { id: one, question: "wait one", rubric: r }
  - { id: two, question: "wait two", rubric: r }
  - { id: three, question: "three", rubric: r }
`);
    const started = await startEvalRun({ orgId, startedBy: adminId });
    if (!started.ok) throw new Error(started.error);
    const id = started.run.id;
    await vi.waitFor(
      async () => {
        const { results } = (await store.getEvalRun(orgId, id))!;
        expect(results.filter((r) => r.agentRunId)).toHaveLength(2);
      },
      { timeout: 10_000, interval: 25 },
    );

    // What POST /api/admin/evals/runs/[id]/cancel does.
    const result = await store.cancelEvalRun(orgId, id);
    expect(result?.agentRunIds).toHaveLength(2);
    for (const runId of result!.agentRunIds) expect(await cancelRun(runId, orgId)).toBe(true);

    const { run, results } = await finished(orgId, id);
    await new Promise((r) => setTimeout(r, 200));
    expect(run.status).toBe('cancelled');
    expect((await store.getEvalRun(orgId, id))!.results.map((r) => [r.caseId, r.status, r.agentRunId === null])).toEqual([
      ['one', 'cancelled', false],
      ['two', 'cancelled', false],
      ['three', 'cancelled', true],
    ]);
    const agentRuns = await db.select({ status: runs.status }).from(runs).where(inArray(runs.id, result!.agentRunIds));
    expect(agentRuns.map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
    expect(results).toHaveLength(3);
  });

  it('fails runs whose process stopped beating, leaving live ones alone', async () => {
    const { orgId, adminId } = await org(FILE);
    const input = { orgId, startedBy: adminId, trigger: 'manual' as const, configVersion: 1, caseIds: ['a', 'b'], judgeModel: null };
    const stale = await store.insertEvalRun(input);
    await store.claimEvalRun(orgId, stale.id);
    await store.markCaseRunning(orgId, stale.id, 'a');
    await db.update(evalRuns).set({ heartbeatAt: new Date(Date.now() - store.EVAL_RUN_STALE_MS - 60_000) }).where(eq(evalRuns.id, stale.id));
    await store.failStaleEvalRuns();
    const { run, results } = (await store.getEvalRun(orgId, stale.id))!;
    expect(run).toMatchObject({ status: 'failed', error: store.STALE_EVAL_RUN_ERROR, erroredCount: 2 });
    expect(results.map((r) => r.status)).toEqual(['errored', 'errored']);

    const live = await store.insertEvalRun(input);
    await store.claimEvalRun(orgId, live.id);
    await store.failStaleEvalRuns();
    expect(await store.evalRunStatus(orgId, live.id)).toBe('running');
    await store.cancelEvalRun(orgId, live.id);
  });

  it('purges runs past retention with their results', async () => {
    const { orgId, adminId } = await org(FILE);
    const input = { orgId, startedBy: adminId, trigger: 'manual' as const, configVersion: 1, caseIds: ['a'], judgeModel: null };
    const old = await store.insertEvalRun(input);
    await store.cancelEvalRun(orgId, old.id);
    await db.update(evalRuns).set({ createdAt: new Date(Date.now() - 100 * 86_400_000) }).where(eq(evalRuns.id, old.id));
    const recent = await store.insertEvalRun(input);
    await store.cancelEvalRun(orgId, recent.id);
    expect(await purgeTable(evalRuns, orgId, new Date(Date.now() - 90 * 86_400_000))).toBe(1);
    expect(await store.getEvalRun(orgId, old.id)).toBeNull();
    expect(await db.select().from(evalCaseResults).where(eq(evalCaseResults.evalRunId, old.id))).toEqual([]);
    expect(await store.getEvalRun(orgId, recent.id)).not.toBeNull();
  });

  // An eval run's case sessions go with it, as their eval run's retention says.
  it("purges the sessions of eval runs past retention, with their messages, runs and events, and nothing else", async () => {
    const { runRetentionPurge } = await import('@/lib/scheduler/retention-purge');
    const { orgId, adminId } = await org(FILE);
    const other = await org(FILE);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

    // A case's session as createCaseRun writes it, plus its run's events and LLM call.
    async function caseSession(o: string, by: string, at: Date, surface: 'eval' | 'chat' = 'eval') {
      const [s] = await db.insert(sessions).values({ orgId: o, userId: by, title: '[eval] c', createdAt: at }).returning({ id: sessions.id });
      const [m] = await db.insert(messages).values({ sessionId: s.id, role: 'user', content: 'q', createdAt: at }).returning({ id: messages.id });
      const [r] = await db.insert(runs).values({ orgId: o, sessionId: s.id, userId: by, messageId: m.id, status: 'completed', surface, createdAt: at }).returning({ id: runs.id });
      await db.insert(schema.runEvents).values({ runId: r.id, seq: 0, type: 'text', data: { type: 'text', content: 'a' } });
      await db.insert(schema.claudeCalls).values({ orgId: o, runId: r.id, userId: by, source: 'main', model: 'test', createdAt: at });
      return { session: s.id, run: r.id };
    }
    async function evalRun(o: string, by: string, at: Date, cases: { session: string; run: string }[]) {
      const run = await store.insertEvalRun({ orgId: o, startedBy: by, trigger: 'manual', configVersion: 1, caseIds: cases.map((_, i) => `c${i}`), judgeModel: null });
      await store.cancelEvalRun(o, run.id);
      await db.update(evalRuns).set({ createdAt: at }).where(eq(evalRuns.id, run.id));
      for (const [i, c] of cases.entries()) {
        await db
          .update(evalCaseResults)
          .set({ sessionId: c.session, agentRunId: c.run })
          .where(and(eq(evalCaseResults.evalRunId, run.id), eq(evalCaseResults.caseId, `c${i}`)));
      }
      return run.id;
    }

    // Past the default 90 days: two cases (one started after the cutoff), and a case the admin went on chatting in.
    const old = [await caseSession(orgId, adminId, ago(100)), await caseSession(orgId, adminId, ago(89))];
    const adopted = await caseSession(orgId, adminId, ago(100));
    await db.insert(runs).values({ orgId, sessionId: adopted.session, userId: adminId, status: 'completed', surface: 'chat', createdAt: ago(99) });
    const oldRun = await evalRun(orgId, adminId, ago(100), [...old, adopted]);
    // A case cancelled between its session and its result (runCase): linked to no eval run.
    const orphan = await caseSession(orgId, adminId, ago(100));
    // Kept: a chat as old, a recent run's case (one whose session predates it, as a harness run writes), another org's.
    const chat = await caseSession(orgId, adminId, ago(100), 'chat');
    const recent = [await caseSession(orgId, adminId, ago(10)), await caseSession(orgId, adminId, ago(95))];
    const recentRun = await evalRun(orgId, adminId, ago(10), recent);
    const elsewhere = await caseSession(other.orgId, other.adminId, ago(100));
    const elsewhereRun = await evalRun(other.orgId, other.adminId, ago(100), [elsewhere]);

    const [result] = await runRetentionPurge(new Date(), [orgId]);
    expect(result).toMatchObject({ orgId, evalRunsDeleted: 1, evalSessionsDeleted: 3 });

    const gone = [...old, orphan];
    const kept = [adopted, chat, ...recent, elsewhere];
    const all = [...gone, ...kept];
    const left = (await db.select({ id: sessions.id }).from(sessions).where(inArray(sessions.id, all.map((c) => c.session)))).map((s) => s.id);
    expect(left.sort()).toEqual(kept.map((c) => c.session).sort());
    expect(await db.select().from(messages).where(inArray(messages.sessionId, gone.map((c) => c.session)))).toEqual([]);
    expect(await db.select().from(runs).where(inArray(runs.id, gone.map((c) => c.run)))).toEqual([]);
    expect(await db.select().from(schema.runEvents).where(inArray(schema.runEvents.runId, gone.map((c) => c.run)))).toEqual([]);
    expect(await db.select().from(schema.runEvents).where(inArray(schema.runEvents.runId, kept.map((c) => c.run)))).toHaveLength(kept.length);
    // The LLM calls stay, unlinked, as when a session is deleted: the org's budgets sum them.
    const calls = await db.select({ runId: schema.claudeCalls.runId }).from(schema.claudeCalls).where(inArray(schema.claudeCalls.orgId, [orgId, other.orgId]));
    expect(calls).toHaveLength(all.length);
    expect(calls.filter((c) => c.runId === null)).toHaveLength(gone.length);

    expect(await store.getEvalRun(orgId, oldRun)).toBeNull();
    expect((await store.getEvalRun(orgId, recentRun))!.results.map((r) => r.sessionId)).toEqual(recent.map((c) => c.session));
    expect((await store.getEvalRun(other.orgId, elsewhereRun))!.results.map((r) => r.sessionId)).toEqual([elsewhere.session]);

    // Idempotent: the next pass finds nothing.
    expect(await runRetentionPurge(new Date(), [orgId])).toEqual([expect.objectContaining({ evalRunsDeleted: 0, evalSessionsDeleted: 0 })]);
  });

  // Usage's range can reach past retention; the purge unlinks an eval case's calls from its run, and they stay out.
  it('leaves eval spend out of Usage before and after the purge deletes its runs', async () => {
    const { runRetentionPurge } = await import('@/lib/scheduler/retention-purge');
    const { recordClaudeCall } = await import('@/lib/db/usage-recorder');
    const { getSpendTrend, getUserSpend } = await import('@/lib/db/usage-queries');
    const { orgId, adminId } = await org(FILE);
    const [admin] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, adminId));
    // 100 days: past the default 90 days' retention, inside a 120-day Usage range.
    const at = new Date(Date.now() - 100 * 86_400_000);
    const run = async (surface: 'eval' | 'chat') => {
      const [s] = await db.insert(sessions).values({ orgId, userId: adminId, title: surface, createdAt: at }).returning({ id: sessions.id });
      const [r] = await db.insert(runs).values({ orgId, sessionId: s.id, userId: adminId, status: 'completed', surface, createdAt: at }).returning({ id: runs.id });
      return r.id;
    };
    const evalRunId = await run('eval');
    const chatRunId = await run('chat');
    // claude-opus-5 input: $5 per million tokens.
    const usage = { input_tokens: 1_000_000 };
    await recordClaudeCall({ userId: adminId, runId: evalRunId, orgId, source: 'main', model: 'claude-opus-5', usage });
    await recordClaudeCall({ userId: adminId, runId: evalRunId, orgId, source: 'eval_judge', model: 'claude-opus-5', usage });
    await recordClaudeCall({ userId: adminId, runId: chatRunId, orgId, source: 'main', model: 'claude-opus-5', usage });
    await db.update(schema.claudeCalls).set({ createdAt: at }).where(eq(schema.claudeCalls.orgId, orgId));

    const spend = async () => ({
      trend: (await getSpendTrend(orgId, 'day', 120)).byKind.reduce((sum, d) => sum + d.total, 0),
      users: await getUserSpend(orgId, 120),
    });
    const chatOnly = { trend: 5, users: { [String(admin.email)]: 5 } };
    expect(await spend()).toEqual(chatOnly);

    const [result] = await runRetentionPurge(new Date(), [orgId]);
    expect(result).toMatchObject({ evalSessionsDeleted: 1 });
    const calls = await db.select({ runId: schema.claudeCalls.runId }).from(schema.claudeCalls).where(eq(schema.claudeCalls.orgId, orgId));
    expect(calls.filter((c) => c.runId === null)).toHaveLength(2);
    expect(await spend()).toEqual(chatOnly);
  });

  it("an eval run's memory tool writes nothing", async () => {
    const { orgId, adminId } = await org(FILE);
    expect(await executeMemoryCommand(adminId, orgId, { command: 'create', path: '/memories/eval.md', file_text: 'x' }, { readOnly: true })).toBe(MEMORY_READ_ONLY);
    expect(await db.select().from(agentMemories).where(and(eq(agentMemories.userId, adminId), eq(agentMemories.orgId, orgId)))).toEqual([]);
  });
});
