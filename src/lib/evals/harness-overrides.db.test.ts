import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EvalCase, EvalTrace } from '../../../evals/harness/types';
import type { OverridePatch } from './override-schema';

// The agent, the judge, the warehouse and Slack are stubbed; the overrides, the
// harness (runAndGrade, expandModes, the graders) and the report are real.
vi.mock('../../../evals/harness/driver', () => ({
  runAgentCaseWithRetry: vi.fn(async (c: EvalCase): Promise<EvalTrace> => ({
    runId: `run-${c.id}`,
    sessionId: `session-${c.id}`,
    status: 'completed',
    // Every tool the case must call, so the repo's tool checks pass.
    toolCalls: (c.expectTools?.mustCall ?? []).map((name) => ({ name, input: {} })),
    finalText: 'There are three plans: Pro, Team and Enterprise.',
    artifacts: [],
    tokens: { input: 1, output: 1 },
    durationMs: 1,
  })),
}));
vi.mock('../../../evals/harness/graders/judge', () => ({
  gradeWithJudge: vi.fn(async () => ({ score: 1, rationale: 'stub judge', usage: { input: 0, output: 0 } })),
}));
vi.mock('../../../evals/harness/snowflake', () => ({ getEvalConnection: vi.fn(async () => null), runReferenceQuery: vi.fn() }));
vi.mock('../../../evals/harness/trace-dump', () => ({ dumpTrace: vi.fn() }));
vi.mock('../../../evals/harness/trajectory', () => ({ saveTrajectory: vi.fn() }));
vi.mock('@/lib/slack/client', () => ({ postMessage: vi.fn(async () => undefined) }));
// Acme's chat cases checked by tools and the judge alone, which the stubs above pass: the others need figures the stubbed agent can't give.
const { RUN } = vi.hoisted(() => ({
  RUN: ['acme-no-needless-query', 'acme-out-of-scope-competitor', 'acme-out-of-scope-emissions', 'acme-out-of-scope-headcount', 'acme-out-of-scope-future-quarter'],
}));
vi.mock('../../../packs/acme/evals/cases/acme-cases', async (importOriginal) => {
  const cases = await importOriginal<typeof import('../../../packs/acme/evals/cases/acme-cases')>();
  return { ...cases, ACME_CHAT_CASES: cases.ACME_CHAT_CASES.filter((c) => RUN.includes(c.case.id)) };
});

/**
 * The nightly harness applies UI overrides, against a real, migrated
 * Postgres: three overrides of Acme's chat cases are saved for the
 * deployment org, and analytics.eval.ts, unchanged (its case list narrowed to
 * RUN), runs in both modes inside
 * this suite. The active override's case runs and is graded with its patched
 * rubric and facts, its dashboard mirror too; the stale one's runs as the repo
 * has it; the disabled one's (and its mirror) is skipped. The suite report and
 * the Slack summary list them. Runs only with EVAL_RUNS_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.EVAL_RUNS_DB_TESTS === '1')('the eval harness applies UI overrides, against Postgres', async () => {
  const { db, getPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const { evalCaseOverrides, profiles, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { upsertEvalOverride } = await import('./override-store');
  const { readRepoCatalog } = await import('./catalog');
  const { runAgentCaseWithRetry } = await import('../../../evals/harness/driver');
  const { gradeWithJudge } = await import('../../../evals/harness/graders/judge');
  const { saveTrajectory } = await import('../../../evals/harness/trajectory');
  const { readCollected, readOverrideNotes } = await import('../../../evals/harness/collector');
  const { buildSuiteResult, coverageOf, summarizeOverrides } = await import('../../../evals/harness/report');
  const { postSuiteToSlack } = await import('../../../evals/harness/slack-report');
  const { postMessage } = await import('@/lib/slack/client');

  const catalog = readRepoCatalog('acme')!;
  const entry = (id: string) => catalog.cases.find((c) => c.id === id)!;
  const ACTIVE = 'acme-no-needless-query';
  const STALE = 'acme-out-of-scope-competitor';
  const OFF = 'acme-out-of-scope-emissions';
  const ids = [ACTIVE, STALE, OFF];
  const PATCHED_RUBRIC = 'From the UI: say there are three plans, and name Enterprise.';

  const dir = mkdtempSync(path.join(os.tmpdir(), 'harness-overrides-'));
  vi.stubEnv('EVAL_COLLECT', '');
  vi.stubEnv('EVAL_COLLECTOR_FILE', path.join(dir, 'run.jsonl'));
  vi.stubEnv('EVAL_PACK', 'acme');
  vi.stubEnv('EVAL_MODES', 'analytics,dashboard');
  vi.stubEnv('SLACK_EVAL_CHANNEL', 'C-test');
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-test');
  let actorId: string | undefined;

  const clear = () =>
    db.delete(evalCaseOverrides).where(and(eq(evalCaseOverrides.orgId, SINGLE_ORG_ID), eq(evalCaseOverrides.pack, 'acme'), inArray(evalCaseOverrides.caseId, ids)));

  // Before the case file's first case: the harness reads the overrides once, on its first case.
  beforeAll(async () => {
    await clear();
    const [actor] = await db.insert(profiles).values({ email: `harness-overrides-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    actorId = actor.id;
    const save = (caseId: string, o: { patch: OverridePatch; disabled: boolean; baseHash: string }) =>
      upsertEvalOverride({ orgId: SINGLE_ORG_ID, pack: 'acme', caseId, actorId: actor.id, ...o });
    await save(ACTIVE, { patch: { judgeRubric: PATCHED_RUBRIC, expectedFacts: ['three plans', '/enterprise/i'] }, disabled: false, baseHash: entry(ACTIVE).hash });
    await save(STALE, { patch: { prompt: 'From a UI edit the repo has since outdated.' }, disabled: false, baseHash: 'deadbeefdeadbeef' });
    await save(OFF, { patch: {}, disabled: true, baseHash: entry(OFF).hash });
  });

  afterAll(async () => {
    await clear();
    if (actorId) await db.delete(profiles).where(eq(profiles.id, actorId));
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    await getPool().end();
  });

  // Acme's chat cases, as the nightly run registers them: their tests join this suite.
  await import('../../../packs/acme/evals/cases/analytics.eval');

  it('ran, graded, skipped and reported each case as its override says', async ({ task }) => {
    const ran = vi.mocked(runAgentCaseWithRetry).mock.calls.map(([c]) => c);
    const byId = (id: string) => ran.find((c) => c.id === id);

    // Off in the UI: the case and its mirror are skipped, with why, and never run.
    const results = Object.fromEntries(task.suite!.tasks.filter((t) => t !== task).map((t) => [t.name, { state: t.result?.state, note: (t.result as { note?: string } | undefined)?.note }]));
    expect(results[`[analytics] ${OFF}`]).toEqual({ state: 'skip', note: 'off in the UI' });
    expect(results[`[dashboard] ${OFF}@dashboard`]).toEqual({ state: 'skip', note: 'off in the UI' });
    expect(byId(OFF)).toBeUndefined();
    expect(byId(`${OFF}@dashboard`)).toBeUndefined();
    // Every other case ran and passed.
    expect(Object.values(results).filter((r) => r.state === 'pass')).toHaveLength(8);

    // Active: run and graded with the patched rubric and facts, the mirror too (its variant on top).
    for (const id of [ACTIVE, `${ACTIVE}@dashboard`]) {
      expect(byId(id)).toMatchObject({ judgeRubric: PATCHED_RUBRIC, expectedFacts: ['three plans', /enterprise/i] });
      expect(vi.mocked(gradeWithJudge).mock.calls.find(([c]) => c.id === id)?.[0].judgeRubric).toBe(PATCHED_RUBRIC);
      const quality = readCollected().find((r) => r.caseId === id)!.grades.find((g) => g.dimension === 'data_quality')!;
      expect(quality.checks.filter((c) => c.name.startsWith('contains'))).toEqual([
        { name: 'contains "three plans"', passed: true, detail: undefined },
        { name: 'contains /enterprise/i', passed: true, detail: undefined },
      ]);
      expect(vi.mocked(saveTrajectory).mock.calls.find(([name]) => name === id)?.[1].judgeRubric).toBe(PATCHED_RUBRIC);
    }
    expect(byId(`${ACTIVE}@dashboard`)!.expectTools!.mustNotCall).toContain('add_dashboard_widget');

    // Stale: the repo version ran, chat and mirror.
    expect(byId(STALE)!.prompt).toBe(entry(STALE).prompt);
    expect(byId(`${STALE}@dashboard`)!.prompt).toBe(entry(STALE).prompt);

    // The report: what the overrides did, and the off cases left out rather than missing.
    const overrides = summarizeOverrides(readOverrideNotes())!;
    expect(overrides).toEqual({
      applied: [ACTIVE, `${ACTIVE}@dashboard`],
      stale: [STALE, `${STALE}@dashboard`],
      off: [OFF, `${OFF}@dashboard`],
    });
    const suite = buildSuiteResult(readCollected(), new Date().toISOString(), 1, overrides);
    expect(JSON.parse(JSON.stringify(suite)).overrides).toEqual(overrides);
    const baseline = buildSuiteResult(
      catalog.cases.filter((c) => RUN.includes(c.mirrorOf ?? c.id)).map((c) => ({ ...suite.cases[0], caseId: c.id, mode: c.mode, routing: undefined })),
      '',
      0,
    );
    expect(coverageOf(suite.cases, baseline, {}, { EVAL_MODES: 'analytics,dashboard' }, overrides.off)).toEqual({
      missing: [],
      filtered: { 'off in the UI': 2 },
      allowMissing: false,
    });

    await postSuiteToSlack(suite, { dir: path.join(process.cwd(), 'packs/acme/evals'), label: 'packs/acme/evals' });
    const summary = (vi.mocked(postMessage).mock.calls[0][1] as unknown as { blocks: { text: { text: string } }[] }).blocks.at(-1)!.text.text;
    expect(summary).toContain(`*Ran with UI overrides:* \`${ACTIVE}\`, \`${ACTIVE}@dashboard\``);
    expect(summary).toContain(`*Stale overrides (repo version ran):* \`${STALE}\`, \`${STALE}@dashboard\``);
    expect(summary).toContain(`*Off in the UI:* \`${OFF}\`, \`${OFF}@dashboard\``);
  });
});
