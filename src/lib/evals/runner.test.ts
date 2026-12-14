import { getTableName, type Table } from 'drizzle-orm';
import { QUERY_DEADLINES_MS, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { hangingSnowflakeConnection, slowQueries } from '@/lib/warehouse/__fixtures__/slow-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvalTrace, GradeResult } from './types';

/**
 * The in-app eval runner over fakes: the run store is in memory, the agent run
 * (executeRun) and its trace (reconstructTrace) are stubs, and the database
 * only answers the starter's email and records the case runs' inserts.
 */

const ORG = 'org-a';
const ADMIN = 'p-admin';

const state = vi.hoisted(() => ({
  email: 'admin@example.test' as string | null,
  evalsYaml: '',
  version: 7,
  llm: null as null | { models: { id: string; enabled: boolean }[]; judgeModel: string },
  refusal: null as null | { refused: string; message: string },
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  traces: new Map<string, Partial<EvalTrace>>(),
  inFlight: 0,
  maxInFlight: 0,
}));

vi.mock('@/lib/db', () => {
  let n = 0;
  const tx = {
    insert: (table: Table) => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          state.inserts.push({ table: getTableName(table), values });
          return [{ id: `${getTableName(table)}-${++n}` }];
        },
      }),
    }),
  };
  return {
    db: {
      select: () => ({ from: () => ({ where: async () => (state.email ? [{ email: state.email }] : []) }) }),
      transaction: async <T,>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
    },
  };
});
vi.mock('@/lib/admin', () => ({ isAdmin: vi.fn(async (email: string) => email.startsWith('admin@')) }));
vi.mock('@/lib/agent/run-admission', () => ({
  admitRun: vi.fn(async () => 'pending'),
  checkOrgRunLimits: vi.fn(async () => state.refusal),
}));
const cancelRun = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/lib/agent/run-cancel', () => ({ cancelRun }));
const defaultExecute = vi.hoisted(() => async (_ctx: { runId: string }) => {
  await new Promise((r) => setTimeout(r, 5));
});
const executeRun = vi.hoisted(() => vi.fn(defaultExecute));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun }));
vi.mock('@/lib/agent/provider-config', () => ({
  tryGetLlmProviderConfig: async () => state.llm,
  isModelAvailable: (m: { enabled: boolean }) => m.enabled,
  llmSetupRefusal: async () => null,
}));
const executeQuerySnowflake = vi.hoisted(() => vi.fn(async () => ({ raw: { rows: [{ ARR: 100 }] } })));
vi.mock('@/lib/agent/tools/snowflake', () => ({ executeQuerySnowflake, QUERY_DEFAULT_LIMIT: 500 }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: async () => ({ version: state.version, evalsYaml: state.evalsYaml }),
}));
const resolveWarehouse = vi.hoisted(() => vi.fn(async (): Promise<object> => ({ conn: true })));
// As the real one: it accepts every engine.
const resolveConnectionId = vi.hoisted(() => vi.fn(async (_org: string, id?: string) => id ?? 'warehouse'));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse, resolveConnectionId }));
// Another engine's connection, as saved SQL opens it.
const otherClient = vi.hoisted(() => ({ close: vi.fn(async () => {}) }));
const postgresConnection = vi.hoisted(() => async (_org: string, id: string) => ({
  connectionId: id,
  type: 'postgres',
  dialect: 'postgres',
  client: otherClient,
  isInputError: (e: unknown) => (e as { code?: string }).code === '42P01',
}));
const connectOtherEngine = vi.hoisted(() => vi.fn(postgresConnection));
const seats = vi.hoisted(() => async (..._args: unknown[]) => ({ columns: ['SEATS'], rows: [{ SEATS: 42 }] as Record<string, unknown>[], truncated: false }));
const runOnOtherEngine = vi.hoisted(() => vi.fn(seats));
vi.mock('@/lib/warehouse/saved-sql', () => ({ connectOtherEngine, runOnOtherEngine }));
const gradeWithJudge = vi.hoisted(() => vi.fn(async () => ({ score: 0.9, rationale: 'good', usage: { input: 1, output: 2 } })));
vi.mock('./judge', () => ({ gradeWithJudge }));
const recordClaudeCall = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/db/usage-recorder', () => ({ recordClaudeCall }));
vi.mock('./trace', () => ({
  reconstructTrace: vi.fn(async (_org: string, runId: string, durationMs: number): Promise<EvalTrace> => ({
    runId,
    sessionId: 's',
    status: 'completed',
    toolCalls: [],
    finalText: '',
    artifacts: [],
    tokens: { input: 0, output: 0 },
    durationMs,
    ...state.traces.get(runId),
  })),
}));

// The run store, in memory.
const store = vi.hoisted(() => {
  type Result = { caseId: string; position: number; status: string; agentRunId?: string; sessionId?: string; [k: string]: unknown };
  const runs = new Map<string, { id: string; status: string; caseIds: string[]; judgeModel: string | null; [k: string]: unknown }>();
  const results = new Map<string, Result[]>();
  const find = (runId: string, caseId: string) => results.get(runId)!.find((r) => r.caseId === caseId)!;
  return {
    runs,
    results,
    reset() {
      runs.clear();
      results.clear();
    },
    api: {
      EVAL_HEARTBEAT_MS: 30_000,
      insertEvalRun: async (input: { caseIds: string[]; judgeModel: string | null; configVersion: number }) => {
        if ([...runs.values()].some((r) => r.status === 'queued' || r.status === 'running')) {
          throw Object.assign(new Error('An eval run is already in progress. Wait for it to finish or cancel it.'), { name: 'EvalRunInProgressError' });
        }
        const run = { id: `eval-${runs.size + 1}`, status: 'queued', ...input, caseCount: input.caseIds.length };
        runs.set(run.id, run);
        results.set(run.id, input.caseIds.map((caseId, position) => ({ caseId, position, status: 'pending' })));
        return run;
      },
      claimEvalRun: async (_o: string, id: string) => {
        const run = runs.get(id)!;
        if (run.status !== 'queued') return false;
        run.status = 'running';
        return true;
      },
      heartbeatEvalRun: async () => {},
      evalRunStatus: async (_o: string, id: string) => runs.get(id)?.status ?? null,
      markCaseRunning: async (_o: string, id: string, caseId: string) => {
        const r = find(id, caseId);
        if (r.status !== 'pending') return false;
        r.status = 'running';
        return true;
      },
      attachCaseRun: async (_o: string, id: string, caseId: string, ids: { agentRunId: string; sessionId: string }) => {
        const r = find(id, caseId);
        if (r.status !== 'running') return false;
        Object.assign(r, ids);
        return true;
      },
      finishCase: async (_o: string, id: string, caseId: string, outcome: Record<string, unknown>) => {
        const r = find(id, caseId);
        if (r.status !== 'running') return false;
        Object.assign(r, outcome);
        return true;
      },
      refreshEvalRunTotals: async () => {},
      finishEvalRun: async (_o: string, id: string, end: { status: string; error?: string }) => {
        const run = runs.get(id)!;
        if (run.status === 'queued' || run.status === 'running') Object.assign(run, end);
      },
      cancelEvalRun: async (_o: string, id: string) => {
        const run = runs.get(id)!;
        run.status = 'cancelled';
        const open = results.get(id)!.filter((r) => r.status === 'pending' || r.status === 'running');
        for (const r of open) r.status = 'cancelled';
        return { cancelled: true, agentRunIds: open.flatMap((r) => (r.agentRunId ? [r.agentRunId] : [])) };
      },
    },
  };
});
vi.mock('./run-store', () => store.api);

const { startEvalRun, resolveJudgeModel, caseQueries, EVAL_CANCEL_POLL_MS } = await import('./runner');
const { pooledSnowflakeClient } = await import('@/lib/warehouse/adapters/snowflake');

const FILE = `
cases:
  - id: arr
    question: What is ARR?
    expect:
      facts: ["24.4"]
  - id: tone
    question: Summarise churn
    rubric: Is it clear?
  - id: broken
    question: Will fail
    expect:
      facts: ["x"]
`;

const start = (caseIds?: string[]) => startEvalRun({ orgId: ORG, startedBy: ADMIN, caseIds });

async function settled(evalRunId: string) {
  await vi.waitFor(() => expect(['completed', 'failed', 'cancelled']).toContain(store.runs.get(evalRunId)?.status), { timeout: 2000 });
}

beforeEach(() => {
  store.reset();
  Object.assign(state, { email: 'admin@example.test', evalsYaml: FILE, version: 7, llm: null, refusal: null, inserts: [], inFlight: 0, maxInFlight: 0 });
  state.traces.clear();
  executeRun.mockReset().mockImplementation(defaultExecute);
  cancelRun.mockClear();
  gradeWithJudge.mockClear();
  recordClaudeCall.mockClear();
  executeQuerySnowflake.mockClear();
  resolveWarehouse.mockReset().mockImplementation(async () => ({ conn: true }));
  resolveConnectionId.mockReset().mockImplementation(async (_org: string, id?: string) => id ?? 'warehouse');
  connectOtherEngine.mockReset().mockImplementation(postgresConnection);
  runOnOtherEngine.mockReset().mockImplementation(seats);
  otherClient.close.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('startEvalRun refusals', () => {
  it('refuses someone who is not an admin of the org', async () => {
    state.email = 'member@example.test';
    expect(await start()).toEqual({ ok: false, status: 403, error: 'Only an admin of this organization can run its evals.' });
    expect(store.runs.size).toBe(0);
  });

  it('refuses an invalid evals.yaml with its first issue and line', async () => {
    state.evalsYaml = 'cases:\n  - id: Bad Id\n    question: q\n    rubric: r\n';
    const result = await start();
    expect(result).toMatchObject({ ok: false, status: 409 });
    if (result.ok) throw new Error('unreachable');
    expect(result.error).toMatch(/^evals\.yaml is invalid: cases\[0\]\.id, line 2: Must be a slug.*Settings → Admin → Config files\.$/);
    expect(result.issues?.[0]).toMatchObject({ path: 'cases[0].id', line: 2 });
  });

  it('refuses a file with no cases, and an org that never saved one', async () => {
    state.evalsYaml = '# nothing yet\n';
    expect(await start()).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/^evals\.yaml has no cases to run/) });
  });

  it('refuses an unknown case id', async () => {
    expect(await start(['arr', 'nope'])).toEqual({ ok: false, status: 400, error: 'No case with id "nope" in evals.yaml (version 7).' });
  });

  it("refuses with the org's limit message, before recording anything", async () => {
    state.refusal = { refused: 'warehouseQuerySecondsPerDay', message: 'Your organization has used its 3,600 seconds of warehouse query time today.' };
    expect(await start()).toEqual({ ok: false, status: 429, error: 'Your organization has used its 3,600 seconds of warehouse query time today.' });
    expect(store.runs.size).toBe(0);
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('refuses a second run while one is in progress', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    executeRun.mockImplementation(() => gate);
    const first = await start();
    if (!first.ok) throw new Error(first.error);
    expect(await start()).toEqual({ ok: false, status: 409, error: 'An eval run is already in progress. Wait for it to finish or cancel it.' });
    release();
    await settled(first.run.id);
  });
});

describe('startEvalRun selection', () => {
  it('runs the selected cases in file order', async () => {
    const result = await start(['broken', 'arr']);
    expect(result).toMatchObject({ ok: true, run: { caseIds: ['arr', 'broken'], configVersion: 7 } });
    if (result.ok) await settled(result.run.id);
  });

  it('caps the cases at settings.maxCasesPerRun and says how many were selected', async () => {
    state.evalsYaml = `settings:\n  maxCasesPerRun: 2\n${FILE}`;
    const result = await start();
    expect(result).toMatchObject({ ok: true, run: { caseIds: ['arr', 'tone'] }, cappedFrom: 3 });
    if (result.ok) await settled(result.run.id);
  });
});

describe('resolveJudgeModel', () => {
  const llm = { models: [{ id: 'claude-a', enabled: true }, { id: 'claude-off', enabled: false }], judgeModel: 'claude-judge' };

  it("takes settings.judgeModel when it is one of the org's servable models, else the org's judge", async () => {
    state.llm = llm;
    expect(await resolveJudgeModel(ORG, { judgeModel: 'claude-a' })).toBe('claude-a');
    expect(await resolveJudgeModel(ORG, { judgeModel: 'claude-off' })).toBe('claude-judge');
    expect(await resolveJudgeModel(ORG, { judgeModel: 'gpt-x' })).toBe('claude-judge');
    expect(await resolveJudgeModel(ORG, undefined)).toBe('claude-judge');
  });

  it("is null when the org's LLM config can't be read: deterministic checks only", async () => {
    expect(await resolveJudgeModel(ORG, { judgeModel: 'claude-a' })).toBeNull();
  });
});

describe('an eval run', () => {
  it('runs each case as an eval agent run of the admin, two at a time, and grades it', async () => {
    // arr answers with its fact; broken's agent run fails; tone is rubric-only with no judge.
    executeRun.mockImplementation(async (ctx) => {
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await new Promise((r) => setTimeout(r, 5));
      const { message } = ctx as { runId: string; message: string };
      if (message === 'What is ARR?') state.traces.set(ctx.runId, { finalText: 'ARR is $24.4M.', toolCalls: [{ name: 'query_snowflake', input: { sql: 'SELECT 1' }, result: { row_count: 1 } }] });
      if (message === 'Will fail') state.traces.set(ctx.runId, { status: 'failed', error: 'Overloaded' });
      state.inFlight--;
    });

    const result = await start();
    if (!result.ok) throw new Error(result.error);
    await settled(result.run.id);

    expect(store.runs.get(result.run.id)).toMatchObject({ status: 'completed', judgeModel: null });
    expect(state.maxInFlight).toBe(2);
    const runs = state.inserts.filter((i) => i.table === 'runs').map((i) => i.values);
    expect(runs).toHaveLength(3);
    for (const r of runs) expect(r).toMatchObject({ orgId: ORG, userId: ADMIN, surface: 'eval', status: 'pending' });
    for (const s of state.inserts.filter((i) => i.table === 'sessions')) expect(s.values).toMatchObject({ orgId: ORG, userId: ADMIN });
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ userId: ADMIN, message: 'What is ARR?', history: [], snowflakeConn: pooledSnowflakeClient({ conn: true } as never) }));

    const byCase = Object.fromEntries(store.results.get(result.run.id)!.map((r) => [r.caseId, r]));
    expect(byCase.arr).toMatchObject({ status: 'passed', score: 1, answer: 'ARR is $24.4M.', sql: [{ sql: 'SELECT 1', rowCount: 1 }] });
    expect(byCase.arr.grades).toMatchObject({ dimensions: [{ dimension: 'data_quality', score: 1 }], weight: 1, passThreshold: 0.7 });
    expect(byCase.tone).toMatchObject({ status: 'not_graded', score: null });
    expect((byCase.tone.grades as { warnings: string[] }).warnings).toEqual(['data quality not scored — no judge, and no expected facts']);
    expect(byCase.broken).toMatchObject({ status: 'errored', error: 'Overloaded' });
    expect(gradeWithJudge).not.toHaveBeenCalled();
  });

  it("grades with the judge on the run's judge model, in the org", async () => {
    state.llm = { models: [], judgeModel: 'claude-judge' };
    const result = await start(['tone']);
    if (!result.ok) throw new Error(result.error);
    await settled(result.run.id);
    expect(gradeWithJudge).toHaveBeenCalledWith(
      { orgId: ORG, model: 'claude-judge' },
      expect.objectContaining({ id: 'tone', judgeRubric: 'Is it clear?' }),
      expect.anything(),
      null,
      expect.any(AbortSignal),
    );
    expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'passed', score: 0.9 });
    // Its tokens count toward the org's budgets, on the case's agent run.
    const { agentRunId } = store.results.get(result.run.id)![0];
    expect(recordClaudeCall).toHaveBeenCalledWith({ userId: ADMIN, runId: agentRunId, orgId: ORG, source: 'eval_judge', model: 'claude-judge', usage: { input_tokens: 1, output_tokens: 2 } });
  });

  it("runs KPI reference SQL on the org's warehouse as an eval query, logged on the connection it resolved to", async () => {
    resolveWarehouse.mockImplementation((async (_ctx: unknown, _id: unknown, chosen?: { id?: string }) => {
      if (chosen) chosen.id = 'warehouse';
      return { conn: true };
    }) as never);
    state.evalsYaml = `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n`;
    executeRun.mockImplementation(async (ctx: { runId: string }) => {
      state.traces.set(ctx.runId, { toolCalls: [{ name: 'query_snowflake', input: { sql: 'SELECT arr' }, result: { columns: ['ARR'], rows: [{ ARR: 100.5 }] } }] });
    });
    const result = await start();
    if (!result.ok) throw new Error(result.error);
    await settled(result.run.id);
    expect(executeQuerySnowflake).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: 'warehouse' }),
      { sql: 'SELECT 100 AS ARR', limit: 500 },
      expect.objectContaining({ orgId: ORG, userId: ADMIN, purpose: 'eval', connectionId: 'warehouse' }),
      { timeoutMs: QUERY_DEADLINES_MS.eval, signal: expect.any(AbortSignal) },
    );
    expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'passed', referenceConnectionIds: ['warehouse'] });
  });

  describe('a KPI whose reference query fails', () => {
    const twoKpis = `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n        - { name: Seats, column: SEATS, referenceSql: "SELECT seats FROM missing_table" }\n`;
    const answering = (arr: number) => async (ctx: { runId: string }) => {
      state.traces.set(ctx.runId, { toolCalls: [{ name: 'run_sql', input: { sql: 'SELECT arr, seats' }, result: { columns: ['ARR', 'SEATS'], rows: [{ ARR: arr, SEATS: 42 }] } }] });
    };
    const failing = (pattern: RegExp) =>
      (async (_c: unknown, args: { sql: string }) => {
        if (pattern.test(args.sql)) throw new Error("SQL compilation error: Object 'MISSING_TABLE' does not exist");
        return { raw: { rows: [{ ARR: 100 }] } };
      }) as never;
    afterEach(() => {
      executeQuerySnowflake.mockImplementation(async () => ({ raw: { rows: [{ ARR: 100 }] } }));
    });

    it('marks only that KPI errored, with the reason, grades the other, and never passes the case', async () => {
      executeQuerySnowflake.mockImplementation(failing(/missing_table/));
      state.evalsYaml = twoKpis;
      executeRun.mockImplementation(answering(100));
      let result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      const matched = store.results.get(result.run.id)![0];
      expect(matched).toMatchObject({ status: 'not_graded', score: 1 });
      const grades = matched.grades as { dimensions: GradeResult[]; warnings: string[] };
      expect(grades.dimensions.find((g) => g.dimension === 'kpi')?.checks).toEqual([expect.objectContaining({ name: 'kpi ARR', passed: true })]);
      expect(grades.warnings).toEqual(["KPI Seats errored — SQL compilation error: Object 'MISSING_TABLE' does not exist"]);

      // A miss on the KPI that did grade still fails the case.
      executeRun.mockImplementation(answering(90));
      result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'failed' });
    });

    it('errors the case when every KPI errored, keeping the reasons and its answer', async () => {
      executeQuerySnowflake.mockImplementation(failing(/./));
      state.evalsYaml = twoKpis;
      executeRun.mockImplementation(answering(100));
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      const errored = store.results.get(result.run.id)![0];
      expect(errored).toMatchObject({
        status: 'errored',
        score: null,
        error:
          "This case couldn't be graded: every KPI's reference query failed (bad SQL, a timeout, or the warehouse was unavailable); the reasons are below. If it is the SQL, fix it in evals.yaml. Edit it in Settings → Admin → Config files.",
        sql: [{ sql: 'SELECT arr, seats' }],
      });
      expect((errored.grades as { warnings: string[] }).warnings).toEqual([
        "KPI ARR errored — SQL compilation error: Object 'MISSING_TABLE' does not exist",
        "KPI Seats errored — SQL compilation error: Object 'MISSING_TABLE' does not exist",
      ]);
    });
  });

  describe('a KPI whose referenceSql names a connection (W.8)', () => {
    const kpis = (seats: string) =>
      `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 42 AS SEATS", connection: ${seats} }\n`;
    const answered = async (ctx: { runId: string }) => {
      state.traces.set(ctx.runId, { finalText: 'ARR 100, 42 seats', toolCalls: [{ name: 'run_sql', input: { sql: 'SELECT arr, seats' }, result: { columns: ['ARR', 'SEATS'], rows: [{ ARR: 100, SEATS: 42 }] } }] });
    };
    beforeEach(() => {
      resolveWarehouse.mockImplementation((async (_ctx: unknown, id: string | undefined, chosen?: { id?: string }) => {
        if (chosen) chosen.id = id ?? 'warehouse';
        return { on: id ?? 'default' };
      }) as never);
      executeQuerySnowflake.mockImplementation((async (_c: unknown, args: { sql: string }) => ({ raw: { rows: [args.sql.includes('SEATS') ? { SEATS: 42 } : { ARR: 100 }] } })) as never);
    });
    afterEach(() => {
      executeQuerySnowflake.mockImplementation(async () => ({ raw: { rows: [{ ARR: 100 }] } }));
    });

    it('runs it on that connection, the others on the default, and records both', async () => {
      state.evalsYaml = kpis('sales');
      executeRun.mockImplementation(answered);
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'eval', orgId: ORG, requesterId: ADMIN, ownerId: ADMIN }, 'sales', expect.any(Object));
      const ranOn = Object.fromEntries((executeQuerySnowflake.mock.calls as unknown as [{ connectionId?: string }, { sql: string }, { connectionId: string }][]).map(([client, args, log]) => [args.sql, [client.connectionId, log.connectionId]]));
      expect(ranOn).toEqual({ 'SELECT 100 AS ARR': ['warehouse', 'warehouse'], 'SELECT 42 AS SEATS': ['sales', 'sales'] });
      expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'passed', referenceConnectionIds: ['sales', 'warehouse'] });
    });

    it('errors only that case, before its agent runs, when the connection is unknown or disabled', async () => {
      resolveConnectionId.mockImplementation(async (_org: string, id?: string) => {
        if (id === 'gone') throw new Error('Warehouse connection: no connection "gone"');
        if (id === 'off') throw new Error('Warehouse connection: connection "off" is disabled');
        return id ?? 'warehouse';
      });
      state.evalsYaml = `${kpis('gone')}${kpis('off').replace('cases:\n', '').replace('id: k', 'id: k2')}  - id: arr\n    question: What is ARR?\n    expect:\n      facts: ["24.4"]\n`;
      executeRun.mockImplementation(async (ctx: { runId: string; message?: string }) => {
        state.traces.set(ctx.runId, { finalText: 'ARR is 24.4' });
      });
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(store.runs.get(result.run.id)).toMatchObject({ status: 'completed' });
      const byCase = Object.fromEntries(store.results.get(result.run.id)!.map((r) => [r.caseId, r]));
      expect(byCase.k).toMatchObject({
        status: 'errored',
        error: 'The connection "gone" this case\'s reference SQL runs on can\'t be used: no connection "gone". Fix the case in evals.yaml or the connection in Settings → Databases.',
      });
      expect(byCase.k2).toMatchObject({ status: 'errored', error: expect.stringContaining('The connection "off" this case\'s reference SQL runs on can\'t be used: connection "off" is disabled.') });
      expect(byCase.arr).toMatchObject({ status: 'passed' });
      // Neither paid for an agent run, nor sent reference SQL anywhere.
      expect(executeRun).toHaveBeenCalledOnce();
      expect(executeQuerySnowflake).not.toHaveBeenCalled();
    });

    it('with no default connection, leaves the unnamed KPI ungraded, still grades the named one, and never passes the case', async () => {
      resolveWarehouse.mockImplementation((async (_ctx: unknown, id: string | undefined, chosen?: { id?: string }) => {
        if (id === undefined) return null;
        if (chosen) chosen.id = id;
        return { on: id };
      }) as never);
      const answering = (seats: number) => async (ctx: { runId: string }) => {
        state.traces.set(ctx.runId, { finalText: 'ARR 100', toolCalls: [{ name: 'run_sql', input: { sql: 'SELECT arr, seats' }, result: { columns: ['ARR', 'SEATS'], rows: [{ ARR: 100, SEATS: seats }] } }] });
      };
      state.evalsYaml = `${kpis('sales')}      facts: ["ARR 100"]\n`;
      executeRun.mockImplementation(answering(40));
      let result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      const missed = store.results.get(result.run.id)![0];
      expect(missed).toMatchObject({ status: 'failed', referenceConnectionIds: ['sales'] });
      const missedGrades = missed.grades as { dimensions: GradeResult[]; warnings: string[] };
      expect(missedGrades.dimensions.find((g) => g.dimension === 'kpi')?.checks).toEqual([expect.objectContaining({ name: 'kpi Seats', passed: false })]);
      expect(missedGrades.warnings).toEqual(['KPI ARR skipped — no Snowflake connection to run reference SQL on']);

      executeRun.mockImplementation(answering(42));
      result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      const matched = store.results.get(result.run.id)![0];
      expect(matched).toMatchObject({ status: 'not_graded', score: 1 });
      expect((matched.grades as { dimensions: GradeResult[] }).dimensions.find((g) => g.dimension === 'kpi')?.checks).toEqual([expect.objectContaining({ name: 'kpi Seats', passed: true })]);
    });

    it('errors the case, keeping its answer, when the connection stopped resolving while its agent ran', async () => {
      resolveWarehouse.mockImplementation((async (_ctx: unknown, id: string | undefined, chosen?: { id?: string }) => {
        if (id === 'sales') return null;
        if (chosen) chosen.id = 'warehouse';
        return { on: 'default' };
      }) as never);
      state.evalsYaml = kpis('sales');
      executeRun.mockImplementation(answered);
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(store.results.get(result.run.id)![0]).toMatchObject({
        status: 'errored',
        answer: 'ARR 100, 42 seats',
        error: 'The connection "sales" this case\'s reference SQL runs on can\'t be used. Fix the case in evals.yaml or the connection in Settings → Databases.',
      });
      expect(executeQuerySnowflake).not.toHaveBeenCalled();
    });

    describe('on another engine', () => {
      // resolveWarehouse returns null unlogged for another engine when given `chosen`, and fills in its type.
      beforeEach(() => {
        resolveWarehouse.mockImplementation((async (_ctx: unknown, id: string | undefined, chosen?: { id?: string; type?: string }) => {
          if (id === 'app_db') {
            Object.assign(chosen ?? {}, { id: 'app_db', type: 'postgres' });
            return null;
          }
          if (chosen) chosen.id = 'warehouse';
          return { on: 'default' };
        }) as never);
        state.evalsYaml = kpis('app_db');
        executeRun.mockImplementation(answered);
      });

      it("grades the KPI there through the engine's adapter, as saved SQL runs, records it, and closes the client", async () => {
        const result = await start();
        if (!result.ok) throw new Error(result.error);
        await settled(result.run.id);
        expect(executeRun).toHaveBeenCalledOnce();
        expect(connectOtherEngine).toHaveBeenCalledWith(ORG, 'app_db');
        expect(runOnOtherEngine).toHaveBeenCalledOnce();
        const [target, sql, options] = runOnOtherEngine.mock.calls[0] as [{ connectionId: string }, string, Record<string, unknown>];
        expect(target.connectionId).toBe('app_db');
        expect(sql).toBe('SELECT 42 AS SEATS');
        expect(options).toEqual({
          maxRows: 500,
          log: { orgId: ORG, userId: ADMIN, purpose: 'eval', sessionId: expect.any(String), connectionId: 'app_db' },
          deadline: { timeoutMs: QUERY_DEADLINES_MS.eval, signal: expect.any(AbortSignal) },
        });
        // The default's KPI still runs on Snowflake.
        expect((executeQuerySnowflake.mock.calls as unknown as [unknown, { sql: string }][]).map(([, args]) => args.sql)).toEqual(['SELECT 100 AS ARR']);
        const r = store.results.get(result.run.id)![0];
        expect(r).toMatchObject({ status: 'passed', referenceConnectionIds: ['app_db', 'warehouse'] });
        expect((r.grades as { dimensions: GradeResult[] }).dimensions.find((g) => g.dimension === 'kpi')?.checks).toEqual([
          expect.objectContaining({ name: 'kpi ARR', passed: true }),
          expect.objectContaining({ name: 'kpi Seats', passed: true }),
        ]);
        expect(otherClient.close).toHaveBeenCalledOnce();
      });

      it("errors only that KPI when its query fails, told as saved SQL tells it: the SQL's own error, else nothing about the host", async () => {
        runOnOtherEngine.mockRejectedValueOnce(Object.assign(new Error('relation "missing_table" does not exist'), { code: '42P01' }));
        let result = await start();
        if (!result.ok) throw new Error(result.error);
        await settled(result.run.id);
        let r = store.results.get(result.run.id)![0];
        expect(r).toMatchObject({ status: 'not_graded', referenceConnectionIds: ['app_db', 'warehouse'] });
        expect((r.grades as { warnings: string[] }).warnings).toEqual(['KPI Seats errored — relation "missing_table" does not exist']);

        runOnOtherEngine.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5432 (db.internal.example) as svc_eval'), { code: 'ECONNREFUSED' }));
        result = await start();
        if (!result.ok) throw new Error(result.error);
        await settled(result.run.id);
        r = store.results.get(result.run.id)![0];
        expect((r.grades as { warnings: string[] }).warnings).toEqual(['KPI Seats errored — The warehouse could not run the query. Try again later.']);
        expect(JSON.stringify(r)).not.toMatch(/10\.0\.0\.7|db\.internal|svc_eval/);
        expect(otherClient.close).toHaveBeenCalledTimes(2);
      });

      it("errors the case, keeping its answer and without the connect error's text, when the engine can't be reached", async () => {
        connectOtherEngine.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND db.internal.example'));
        const result = await start();
        if (!result.ok) throw new Error(result.error);
        await settled(result.run.id);
        const r = store.results.get(result.run.id)![0];
        expect(r).toMatchObject({
          status: 'errored',
          answer: 'ARR 100, 42 seats',
          error: 'The connection "app_db" this case\'s reference SQL runs on can\'t be used: it is not available. Fix the case in evals.yaml or the connection in Settings → Databases.',
        });
        expect(JSON.stringify(r)).not.toContain('db.internal');
        expect(runOnOtherEngine).not.toHaveBeenCalled();
        expect(executeQuerySnowflake).not.toHaveBeenCalled();
      });
    });
  });

  describe('a KPI without connection on a default of another engine', () => {
    // resolveWarehouse returns null unlogged for another engine's default when given `chosen`, and fills it in.
    beforeEach(() => {
      resolveWarehouse.mockImplementation((async (_ctx: unknown, id: string | undefined, chosen?: { id?: string; type?: string }) => {
        Object.assign(chosen ?? {}, { id: id ?? 'app_db', type: 'postgres' });
        return null;
      }) as never);
      state.evalsYaml = `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 42 AS SEATS" }\n`;
      executeRun.mockImplementation(async (ctx: { runId: string }) => {
        state.traces.set(ctx.runId, { finalText: '42 seats', toolCalls: [{ name: 'run_sql', input: { sql: 'SELECT seats' }, result: { columns: ['SEATS'], rows: [{ SEATS: 42 }] } }] });
      });
    });

    it("grades it on the default through the engine's adapter, records the default, and closes the client", async () => {
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(connectOtherEngine).toHaveBeenCalledWith(ORG, 'app_db');
      expect(runOnOtherEngine).toHaveBeenCalledOnce();
      const [target, sql, options] = runOnOtherEngine.mock.calls[0] as [{ connectionId: string }, string, Record<string, unknown>];
      expect(target.connectionId).toBe('app_db');
      expect(sql).toBe('SELECT 42 AS SEATS');
      expect(options).toMatchObject({ maxRows: 500, log: { purpose: 'eval', connectionId: 'app_db' }, deadline: { timeoutMs: QUERY_DEADLINES_MS.eval } });
      expect(executeQuerySnowflake).not.toHaveBeenCalled();
      const r = store.results.get(result.run.id)![0];
      expect(r).toMatchObject({ status: 'passed', referenceConnectionIds: ['app_db'] });
      expect((r.grades as { dimensions: GradeResult[] }).dimensions.find((g) => g.dimension === 'kpi')?.checks).toEqual([expect.objectContaining({ name: 'kpi Seats', passed: true })]);
      expect(otherClient.close).toHaveBeenCalledOnce();
    });

    it('opens no client for a case whose reference SQL all names a connection, or that has none', async () => {
      state.evalsYaml = `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: Seats, column: SEATS, referenceSql: "SELECT 42 AS SEATS", connection: sales_db }\n  - id: arr\n    question: What is ARR?\n    expect:\n      facts: ["42"]\n`;
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(connectOtherEngine.mock.calls).toEqual([[ORG, 'sales_db']]);
      expect(store.results.get(result.run.id)!.map((r) => r.status)).toEqual(['passed', 'passed']);
    });

    it("errors the case, keeping its answer and without the connect error's text, when the default can't be reached", async () => {
      connectOtherEngine.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND db.internal.example'));
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      const r = store.results.get(result.run.id)![0];
      expect(r).toMatchObject({
        status: 'errored',
        answer: '42 seats',
        error: 'The connection "app_db" this case\'s reference SQL runs on can\'t be used: it is not available. Fix the case in evals.yaml or the connection in Settings → Databases.',
      });
      expect(JSON.stringify(r)).not.toContain('db.internal');
      expect(runOnOtherEngine).not.toHaveBeenCalled();
    });
  });

  it('cancels reference SQL on the warehouse at its deadline, and the case errors rather than waits', async () => {
    const slow = slowQueries();
    executeQuerySnowflake.mockImplementation(((_client: unknown, _args: unknown, _log: unknown, deadline: QueryDeadline | undefined) => slow.run(deadline)) as never);
    state.evalsYaml = `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n`;
    executeRun.mockImplementation(async (ctx: { runId: string }) => {
      state.traces.set(ctx.runId, { toolCalls: [{ name: 'run_sql', input: { sql: 'SELECT arr' }, result: { columns: ['ARR'], rows: [{ ARR: 100 }] } }] });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      for (let i = 0; i < 20 && slow.state.inFlight === 0; i++) await vi.advanceTimersByTimeAsync(10);
      expect(slow.state.inFlight).toBe(1);
      await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS.eval);
      expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['timeout'] });
      for (let i = 0; i < 20 && !['completed', 'failed'].includes(store.runs.get(result.run.id)?.status ?? ''); i++) await vi.advanceTimersByTimeAsync(10);
      // Its only KPI errored: the case errors, with a reason that doesn't blame the SQL for a timeout.
      expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'errored', error: expect.stringContaining("couldn't be graded: every KPI's reference query failed (bad SQL, a timeout, or the warehouse was unavailable)") });
      expect(store.results.get(result.run.id)![0].error).not.toContain('Fix the reference SQL');
      expect(JSON.stringify(store.results.get(result.run.id)![0])).toContain('Query timed out after 600s');
    } finally {
      vi.useRealTimers();
      executeQuerySnowflake.mockImplementation(async () => ({ raw: { rows: [{ ARR: 100 }] } }));
    }
  });

  it("cancels reference SQL on the warehouse when the eval run is cancelled, and leaves the pooled connection open", async () => {
    // The real adapter path (executeQuerySnowflake, runQuery) down to a Snowflake statement that never finishes; no history write.
    const real = await vi.importActual<typeof import('@/lib/agent/tools/snowflake')>('@/lib/agent/tools/snowflake');
    executeQuerySnowflake.mockImplementation(((client: never, args: never, _log: unknown, deadline: QueryDeadline) =>
      real.executeQuerySnowflake(client, args, undefined, deadline)) as never);
    const fake = hangingSnowflakeConnection();
    resolveWarehouse.mockImplementation(async () => fake.connection);
    state.evalsYaml = `cases:\n  - id: k\n    question: q\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n`;
    executeRun.mockImplementation(async (ctx: { runId: string }) => {
      state.traces.set(ctx.runId, { toolCalls: [{ name: 'run_sql', input: { sql: 'SELECT arr' }, result: { columns: ['ARR'], rows: [{ ARR: 100 }] } }] });
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await vi.waitFor(() => expect(fake.execute).toHaveBeenCalledOnce());
      expect(fake.execute.mock.calls[0][0].sqlText).toContain('SELECT 100 AS ARR');
      await store.api.cancelEvalRun(ORG, result.run.id);
      // The runner sees the cancel at its next status check.
      await vi.advanceTimersByTimeAsync(EVAL_CANCEL_POLL_MS);
      await vi.waitFor(() => expect(fake.cancel).toHaveBeenCalledOnce());
      expect(fake.state.inFlight).toBe(0);
      expect(fake.destroy).not.toHaveBeenCalled();
      expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'cancelled' });
      // The run ended: its heartbeat and its cancel check stopped with it.
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    } finally {
      vi.useRealTimers();
      executeQuerySnowflake.mockImplementation(async () => ({ raw: { rows: [{ ARR: 100 }] } }));
    }
  });

  it('aborts the judge call in flight when the eval run is cancelled: no tokens recorded, the case stays cancelled', async () => {
    state.llm = { models: [], judgeModel: 'claude-judge' };
    let judgeSignal: AbortSignal | undefined;
    gradeWithJudge.mockImplementationOnce(((_t: unknown, _c: unknown, _tr: unknown, _g: unknown, signal: AbortSignal) => {
      judgeSignal = signal;
      // A provider that never answers: only the abort ends the request, as the SDK rejects then.
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Request was aborted.'), { name: 'APIUserAbortError' }))));
    }) as never);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await start(['tone']);
      if (!result.ok) throw new Error(result.error);
      await vi.waitFor(() => expect(gradeWithJudge).toHaveBeenCalledOnce());
      expect(judgeSignal?.aborted).toBe(false);
      await store.api.cancelEvalRun(ORG, result.run.id);
      // The runner sees the cancel at its next status check.
      await vi.advanceTimersByTimeAsync(EVAL_CANCEL_POLL_MS);
      expect(judgeSignal?.aborted).toBe(true);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
      expect(recordClaudeCall).not.toHaveBeenCalled();
      expect(store.runs.get(result.run.id)?.status).toBe('cancelled');
      expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'cancelled' });
      expect(console.error).not.toHaveBeenCalledWith(expect.stringMatching(/^\[evals\] case tone .* errored:/), expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it('errors a case its limit check refuses, and goes on', async () => {
    const result = await start(['arr']);
    if (!result.ok) throw new Error(result.error);
    state.refusal = { refused: 'maxRunsPerHour', message: 'Too many runs this hour.' };
    await settled(result.run.id);
    expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'errored', error: 'Too many runs this hour.' });
    expect(executeRun).not.toHaveBeenCalled();
  });

  it('starts no more cases once cancelled, and leaves the cancelled ones cancelled', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    executeRun.mockImplementation(async () => {
      await gate;
    });
    const result = await start();
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => expect(executeRun).toHaveBeenCalledTimes(2));
    const { agentRunIds } = await store.api.cancelEvalRun(ORG, result.run.id);
    expect(agentRunIds).toHaveLength(2);
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(executeRun).toHaveBeenCalledTimes(2);
    expect(store.runs.get(result.run.id)?.status).toBe('cancelled');
    expect(store.results.get(result.run.id)!.map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('does not grade a case whose eval run was cancelled after its agent finished: no reference SQL, no judge', async () => {
    state.llm = { models: [], judgeModel: 'claude-judge' };
    state.evalsYaml = `cases:\n  - id: k\n    question: q\n    rubric: Is it clear?\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n`;
    executeRun.mockImplementation(async (ctx: { runId: string }) => {
      state.traces.set(ctx.runId, { finalText: 'ARR is 100', toolCalls: [{ name: 'query_snowflake', input: { sql: 'SELECT arr' }, result: { columns: ['ARR'], rows: [{ ARR: 100 }] } }] });
      // The admin cancels as the agent ends: cancelRun has nothing left to stop.
      await store.api.cancelEvalRun(ORG, [...store.runs.keys()][0]);
    });
    const result = await start();
    if (!result.ok) throw new Error(result.error);
    await settled(result.run.id);
    await new Promise((r) => setTimeout(r, 30));
    expect(executeRun).toHaveBeenCalledTimes(1);
    expect(executeQuerySnowflake).not.toHaveBeenCalled();
    expect(gradeWithJudge).not.toHaveBeenCalled();
    expect(store.results.get(result.run.id)![0]).toMatchObject({ status: 'cancelled' });
  });

  it("resolves the warehouse per case, so no case uses a connection the cache's 30-minute idle sweep may have closed", async () => {
    // session-connection.ts: cleanupStaleConnections closes a pooled connection not checked out for CONNECTION_TIMEOUT_MS.
    const IDLE_CLOSE_MS = 30 * 60_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      resolveWarehouse.mockImplementation(async () => ({ resolvedAt: Date.now() }));
      const kpiCase = (id: string) => `  - id: ${id}\n    question: ${id}?\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 100 AS ARR" }\n`;
      state.evalsYaml = `cases:\n${kpiCase('a')}${kpiCase('b')}${kpiCase('c')}`;
      const idle: number[] = [];
      executeRun.mockImplementation(async (ctx) => {
        idle.push(Date.now() - (ctx as unknown as { snowflakeConn: { connection: { resolvedAt: number } } }).snowflakeConn.connection.resolvedAt);
        await new Promise((r) => setTimeout(r, 5));
        state.traces.set(ctx.runId, { toolCalls: [{ name: 'query_snowflake', input: { sql: 'SELECT arr' }, result: { columns: ['ARR'], rows: [{ ARR: 100 }] } }] });
        // Each agent run takes 31 minutes.
        vi.setSystemTime(Date.now() + IDLE_CLOSE_MS + 60_000);
      });
      executeQuerySnowflake.mockImplementation((async (client: { connection: { resolvedAt: number } }) => {
        idle.push(Date.now() - client.connection.resolvedAt);
        return { raw: { rows: [{ ARR: 100 }] } };
      }) as never);
      const result = await start();
      if (!result.ok) throw new Error(result.error);
      await settled(result.run.id);
      expect(store.results.get(result.run.id)!.map((r) => r.status)).toEqual(['passed', 'passed', 'passed']);
      // Three agent runs and three reference queries, each on a connection resolved just before it.
      expect(idle).toHaveLength(6);
      for (const ms of idle) expect(ms).toBeLessThan(IDLE_CLOSE_MS);
    } finally {
      vi.useRealTimers();
      executeQuerySnowflake.mockImplementation(async () => ({ raw: { rows: [{ ARR: 100 }] } }));
    }
  });

  it("cancels a case's agent run created after the eval run was cancelled, without running it", async () => {
    const result = await start(['arr']);
    if (!result.ok) throw new Error(result.error);
    // Cancelled between the case being marked running and its run being attached.
    const attach = store.api.attachCaseRun;
    store.api.attachCaseRun = async (...args) => {
      await store.api.cancelEvalRun(ORG, result.run.id);
      return attach(...args);
    };
    try {
      await settled(result.run.id);
      await vi.waitFor(() => expect(cancelRun).toHaveBeenCalledWith(expect.stringMatching(/^runs-/), ORG));
      expect(executeRun).not.toHaveBeenCalled();
    } finally {
      store.api.attachCaseRun = attach;
    }
  });
});

describe('caseQueries', () => {
  it('keeps each query with its row count, or its error', () => {
    const trace = {
      toolCalls: [
        { name: 'query_snowflake', input: { sql: 'A' }, result: JSON.stringify({ row_count: 3 }) },
        { name: 'describe_table', input: { table: 't' } },
        { name: 'query_snowflake', input: { sql: 'B' }, result: 'Error: SQL compilation error' },
        { name: 'query_snowflake', input: { sql: 'C' } },
      ],
    } as EvalTrace;
    expect(caseQueries(trace)).toEqual([{ sql: 'A', rowCount: 3 }, { sql: 'B', error: 'Error: SQL compilation error' }, { sql: 'C' }]);
  });

  it('keeps run_sql queries, with any from before the rename in order', () => {
    const trace = {
      toolCalls: [
        { name: 'run_sql', input: { sql: 'A' }, result: JSON.stringify({ row_count: 3 }) },
        { name: 'query_snowflake', input: { sql: 'B' }, result: JSON.stringify({ row_count: 1 }) },
      ],
    } as EvalTrace;
    expect(caseQueries(trace)).toEqual([{ sql: 'A', rowCount: 3 }, { sql: 'B', rowCount: 1 }]);
  });
});
