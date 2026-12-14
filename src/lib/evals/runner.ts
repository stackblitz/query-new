import { eq } from 'drizzle-orm';
import { isAdmin } from '@/lib/admin';
import { admitRun, checkOrgRunLimits } from '@/lib/agent/run-admission';
import { cancelRun } from '@/lib/agent/run-cancel';
import { executeRun } from '@/lib/agent/run-manager';
import { resolveRunSurface } from '@/lib/agent/run-surface';
import { isModelAvailable, llmSetupRefusal, tryGetLlmProviderConfig } from '@/lib/agent/provider-config';
import { executeQuerySnowflake, QUERY_DEFAULT_LIMIT } from '@/lib/agent/tools/snowflake';
import { queryDeadline } from '@/lib/warehouse/deadlines';
import { canonicalToolName, RUN_SQL_TOOL } from '@/lib/agent/tool-names';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { recordClaudeCall } from '@/lib/db/usage-recorder';
import { messages, profiles, runs, sessions } from '@/lib/db/schema';
import { getLatestOrgConfigVersion } from '@/lib/org-config/store';
import { queryErrorCode } from '@/lib/warehouse/query-errors';
import { resolveConnectionId, resolveWarehouse, type ChosenConnection } from '@/lib/warehouse/adapters/snowflake/resolve';
import { resolveRunClient, SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import { queryFailure } from '@/lib/warehouse/query-failure';
import { connectOtherEngine, runOnOtherEngine, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import { EVALS_MAX_CASES_PER_RUN, parseEvalsYaml, type EvalCaseSpec, type EvalsYaml, type EvalsYamlIssue } from './case-schema';
import { combineGrades, gradeTrace, querySqls } from './grade';
import { gradeWithJudge } from './judge';
import { everyKpiErrored, NoReferenceWarehouseError } from './kpi';
import { notifyEvalRegressions } from './regressions';
import { toGradableCase } from './org-case';
import {
  attachCaseRun,
  claimEvalRun,
  EVAL_HEARTBEAT_MS,
  evalRunStatus,
  finishCase,
  finishEvalRun,
  heartbeatEvalRun,
  insertEvalRun,
  markCaseRunning,
  refreshEvalRunTotals,
  type CaseOutcome,
  type EvalRunRow,
} from './run-store';
import type { EvalCaseQuery, EvalRunTrigger } from './run-types';
import { reconstructTrace } from './trace';
import type { EvalTrace, RunReferenceSql } from './types';

// In-app eval runs: an org admin runs the cases of the org's latest
// evals.yaml. Each case is a normal agent run in the org (surface 'eval',
// owned by the admin, admitted like any other run so the org's limits apply),
// graded by the shared graders (gradeTrace) against the org's own warehouse and
// LLM. The run goes on in the background, two cases at a time; its progress is
// in eval_runs / eval_case_results (run-store.ts).

/** Cases run at once, per eval run. */
export const EVAL_CASE_CONCURRENCY = 2;
/** How often a running eval run checks whether it was cancelled, to stop its reference SQL; an agent run's checkpoint polls as often. */
export const EVAL_CANCEL_POLL_MS = 2_000;
/** How much of a case's answer is kept. */
export const EVAL_ANSWER_MAX_CHARS = 20_000;
const QUERY_ERROR_MAX_CHARS = 500;

const CONFIG_FILES_HINT = 'Edit it in Settings → Admin → Config files.';
const EVERY_KPI_ERRORED = `This case couldn't be graded: every KPI's reference query failed (bad SQL, a timeout, or the warehouse was unavailable); the reasons are below. If it is the SQL, fix it in evals.yaml. ${CONFIG_FILES_HINT}`;

export type StartEvalRunResult =
  | {
      ok: true;
      run: EvalRunRow;
      /** The cases selected before the per-run cap cut them to run.caseIds; absent when none were cut. */
      cappedFrom?: number;
    }
  | { ok: false; status: 400 | 403 | 409 | 429; error: string; issues?: EvalsYamlIssue[] };

const refuse = (status: 400 | 403 | 409 | 429, error: string, issues?: EvalsYamlIssue[]): StartEvalRunResult => ({
  ok: false,
  status,
  error,
  ...(issues && { issues }),
});

/**
 * The judge's model for a run: evals.yaml's settings.judgeModel when it is one
 * of the org's servable llm.models, else the org's llm.judgeModel; null when
 * the org's LLM config can't be read, so only deterministic checks run.
 */
export async function resolveJudgeModel(orgId: string, settings: EvalsYaml['settings']): Promise<string | null> {
  const llm = await tryGetLlmProviderConfig(orgId);
  if (!llm) return null;
  const wanted = settings?.judgeModel && llm.models.find((m) => m.id === settings.judgeModel);
  return wanted && isModelAvailable(wanted, llm) ? wanted.id : llm.judgeModel;
}

function describeIssues(issues: EvalsYamlIssue[]): string {
  const [first] = issues;
  const where = [first.path, first.line !== undefined ? `line ${first.line}` : ''].filter(Boolean).join(', ');
  const more = issues.length > 1 ? ` (and ${issues.length - 1} more)` : '';
  return `evals.yaml is invalid: ${where ? `${where}: ` : ''}${first.message}${more}. ${CONFIG_FILES_HINT}`;
}

/**
 * Starts an eval run of `orgId`'s latest stored evals.yaml: every case, or
 * `caseIds` (in file order), at most settings.maxCasesPerRun (25). Refuses,
 * with a message to show as written, when the starter isn't an admin of the
 * org, the file is invalid or has no cases, a case id is unknown, the org's
 * run limits or warehouse caps are reached, it has no LLM, or it has an eval
 * run going already. Otherwise records the run and returns it at once; the
 * cases run in the background (executeEvalRun).
 */
export async function startEvalRun(input: {
  orgId: string;
  /** The admin's profile id: the cases' runs and sessions are theirs. */
  startedBy: string;
  caseIds?: string[];
  trigger?: EvalRunTrigger;
}): Promise<StartEvalRunResult> {
  const { orgId, startedBy } = input;
  const [starter] = await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, startedBy));
  if (!starter?.email || !(await isAdmin(starter.email, orgId))) return refuse(403, 'Only an admin of this organization can run its evals.');

  const latest = await getLatestOrgConfigVersion(orgId);
  const parsed = parseEvalsYaml(latest?.evalsYaml ?? '');
  if (!parsed.ok) return refuse(409, describeIssues(parsed.issues), parsed.issues);
  const { cases, settings } = parsed.value;
  if (!latest || cases.length === 0) return refuse(409, `evals.yaml has no cases to run. ${CONFIG_FILES_HINT}`);

  let selected: EvalCaseSpec[] = cases;
  if (input.caseIds) {
    const wanted = new Set(input.caseIds);
    const known = new Set(cases.map((c) => c.id));
    const unknown = [...wanted].filter((id) => !known.has(id));
    if (unknown.length > 0) return refuse(400, `No case with id ${unknown.map((id) => `"${id}"`).join(', ')} in evals.yaml (version ${latest.version}).`);
    selected = cases.filter((c) => wanted.has(c.id));
  }
  if (selected.length === 0) return refuse(400, 'Select at least one case to run.');
  const cap = Math.min(settings?.maxCasesPerRun ?? EVALS_MAX_CASES_PER_RUN, EVALS_MAX_CASES_PER_RUN);
  const cappedFrom = selected.length > cap ? selected.length : undefined;
  selected = selected.slice(0, cap);

  const refusal = await checkOrgRunLimits(orgId);
  if (refusal) return refuse(429, refusal.message);
  const noLlm = await llmSetupRefusal(orgId);
  if (noLlm) return refuse(409, noLlm);

  const judgeModel = await resolveJudgeModel(orgId, settings);
  let run: EvalRunRow;
  try {
    run = await insertEvalRun({
      orgId,
      startedBy,
      trigger: input.trigger ?? 'manual',
      configVersion: latest.version,
      caseIds: selected.map((c) => c.id),
      judgeModel,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'EvalRunInProgressError') return refuse(409, err.message);
    throw err;
  }

  // Detached from the request, like /api/chat's runs: the cases take minutes.
  void executeEvalRun({ orgId, evalRunId: run.id, startedBy, judgeModel, cases: selected }).catch((err) => {
    console.error(`[evals] eval run ${run.id} crashed:`, err);
  });
  return { ok: true, run, ...(cappedFrom !== undefined && { cappedFrom }) };
}

interface EvalJob {
  orgId: string;
  evalRunId: string;
  startedBy: string;
  judgeModel: string | null;
  cases: EvalCaseSpec[];
}

/**
 * Runs a queued eval run's cases, EVAL_CASE_CONCURRENCY at a time, then ends
 * it. Stops starting cases once the run is cancelled (cancelEvalRun closes the
 * rest and cancels their agent runs). Beats eval_runs.heartbeat_at while it
 * runs, so a restart that kills it is failed by failStaleEvalRuns.
 */
export async function executeEvalRun(job: EvalJob): Promise<void> {
  return runWithOrg(job.orgId, async () => {
    if (!(await claimEvalRun(job.orgId, job.evalRunId))) return;
    const heartbeat = setInterval(() => {
      heartbeatEvalRun(job.orgId, job.evalRunId).catch((err) => console.error(`[evals] heartbeat of eval run ${job.evalRunId} failed:`, err));
    }, EVAL_HEARTBEAT_MS);
    heartbeat.unref?.();
    // Fired once the run is no longer running: cancelEvalRun may run on another
    // server, so its status is polled. It cancels the graders' reference SQL
    // and judge calls; the cases' agent runs stop through
    // their own checkpoints.
    const cancelled = new AbortController();
    let polling = false;
    const watch = setInterval(() => {
      if (polling) return;
      polling = true;
      evalRunStatus(job.orgId, job.evalRunId)
        .then((status) => {
          if (status !== 'running') cancelled.abort();
        })
        .catch((err) => console.error(`[evals] cancel check of eval run ${job.evalRunId} failed:`, err))
        .finally(() => {
          polling = false;
        });
    }, EVAL_CANCEL_POLL_MS);
    watch.unref?.();
    try {
      const queue = [...job.cases];
      const worker = async () => {
        for (let spec = queue.shift(); spec; spec = queue.shift()) {
          if ((await evalRunStatus(job.orgId, job.evalRunId)) !== 'running') return;
          await runCase(job, spec, cancelled.signal);
          await refreshEvalRunTotals(job.orgId, job.evalRunId);
        }
      };
      await Promise.all(Array.from({ length: Math.min(EVAL_CASE_CONCURRENCY, queue.length) }, worker));
      await finishEvalRun(job.orgId, job.evalRunId, { status: 'completed' });
      // A no-op unless it is a scheduled run; the scheduler's sweep catches one this misses.
      await notifyEvalRegressions(job.orgId, job.evalRunId).catch((err) => {
        console.error(`[evals] regression notice of eval run ${job.evalRunId} failed:`, err);
      });
    } catch (err) {
      console.error(`[evals] eval run ${job.evalRunId} failed:`, err);
      await finishEvalRun(job.orgId, job.evalRunId, { status: 'failed', error: `The eval run stopped: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      clearInterval(heartbeat);
      clearInterval(watch);
    }
  });
}

/** The case's session, its question and its run, written together so no half of it is ever listed. */
async function createCaseRun(job: EvalJob, spec: EvalCaseSpec): Promise<{ runId: string; sessionId: string }> {
  const { orgId, startedBy } = job;
  return db.transaction(async (tx) => {
    const [session] = await tx
      .insert(sessions)
      .values({ orgId, userId: startedBy, title: `[eval] ${spec.id}: ${spec.question.slice(0, 80)}` })
      .returning({ id: sessions.id });
    const [message] = await tx
      .insert(messages)
      .values({ sessionId: session.id, role: 'user', content: spec.question, createdByUserId: startedBy })
      .returning({ id: messages.id });
    // A new session's slot is always free; asked anyway, as every run creator does.
    const status = await admitRun(session.id, orgId);
    const [run] = await tx
      .insert(runs)
      .values({ orgId, sessionId: session.id, userId: startedBy, messageId: message.id, status, surface: resolveRunSurface('eval') })
      .returning({ id: runs.id });
    return { runId: run.id, sessionId: session.id };
  });
}

/** A connection's client for reference SQL: Snowflake's pooled login, or another engine's adapter (the default's too). */
type ReferenceClient = { snowflake: SnowflakeClient } | { other: OtherEngineClient };

/**
 * The reference-query runner the graders get: the org connection each query
 * names (`named`, by id), else the default (`conn`), read-only, logged, capped
 * and given a deadline like the agent's queries. `cancelled` (the eval run's)
 * cancels the query on the warehouse. Each connection a query is sent to is
 * added to `ranOn`. Null, as before connections, when there is nothing to run on.
 * Another engine runs it as saved SQL does (saved-sql.ts), and its failure is
 * told as those routes tell it: an adapter's error can name the host, the
 * database and the role.
 */
function referenceRunner(
  job: EvalJob,
  conn: ReferenceClient | null,
  named: Map<string, ReferenceClient>,
  sessionId: string,
  cancelled: AbortSignal,
  ranOn: Set<string>,
): RunReferenceSql | null {
  if (!conn && named.size === 0) return null;
  return async (sql, connection) => {
    const target = connection === undefined ? conn : named.get(connection);
    if (!target) throw new NoReferenceWarehouseError(`no Snowflake connection to run reference SQL on${connection === undefined ? '' : ` (connection "${connection}")`}`);
    const log = { orgId: job.orgId, userId: job.startedBy, purpose: 'eval', sessionId } as const;
    if ('other' in target) {
      const { other } = target;
      ranOn.add(other.connectionId);
      try {
        const { rows } = await runOnOtherEngine(other, sql, { maxRows: QUERY_DEFAULT_LIMIT, log: { ...log, connectionId: other.connectionId }, deadline: queryDeadline('eval', cancelled) });
        return rows as Record<string, unknown>[];
      } catch (error) {
        if (!cancelled.aborted) console.error(`[evals] reference SQL on "${other.connectionId}" failed: ${queryErrorCode(error)}`);
        throw new Error(queryFailure(error, { isInputError: other.isInputError }).error);
      }
    }
    const client = target.snowflake;
    if (client.connectionId) ranOn.add(client.connectionId);
    const { raw } = await executeQuerySnowflake(client, { sql, limit: QUERY_DEFAULT_LIMIT }, { ...log, connectionId: client.connectionId ?? null }, queryDeadline('eval', cancelled));
    return raw.rows as Record<string, unknown>[];
  };
}

/** The org connections a case's reference SQL names (W.8); its other reference SQL runs on the default. */
function namedReferenceConnections(spec: EvalCaseSpec): string[] {
  return [...new Set((spec.expect?.kpis ?? []).flatMap((k) => (k.referenceSql !== undefined && k.connection !== undefined ? [k.connection] : [])))];
}

/** Whether some reference SQL of the case names no connection, so runs on the default. */
function usesDefaultConnection(spec: EvalCaseSpec): boolean {
  return (spec.expect?.kpis ?? []).some((k) => k.referenceSql !== undefined && k.connection === undefined);
}

const unusableConnection = (id: string, reason?: string) =>
  `The connection "${id}" this case's reference SQL runs on can't be used${reason ? `: ${reason.replace(/^Warehouse connection: /, '')}` : ''}. Fix the case in evals.yaml or the connection in Settings → Databases.`;

/** The queries the run executed, for the results page: SQL, and the row count or the error. */
export function caseQueries(trace: EvalTrace): EvalCaseQuery[] {
  const sqls = querySqls(trace);
  const results = trace.toolCalls.filter((t) => canonicalToolName(t.name) === RUN_SQL_TOOL && typeof (t.input as { sql?: unknown } | null)?.sql === 'string').map((t) => t.result);
  return sqls.map((sql, i) => {
    let result = results[i];
    if (typeof result === 'string') {
      const text = result;
      try {
        result = JSON.parse(text);
      } catch {
        return { sql, error: text.slice(0, QUERY_ERROR_MAX_CHARS) };
      }
    }
    const rowCount = (result as { row_count?: unknown } | null | undefined)?.row_count;
    return typeof rowCount === 'number' ? { sql, rowCount } : { sql };
  });
}

async function runCase(job: EvalJob, spec: EvalCaseSpec, cancelled: AbortSignal): Promise<void> {
  const { orgId, evalRunId } = job;
  // Resolved per case, as chat resolves per run: a connection held across a long
  // eval run would go idle in the cache and be closed by cleanupStaleConnections.
  const ctx = (purpose: 'agent-run' | 'eval') => ({ purpose, orgId, requesterId: job.startedBy, ownerId: job.startedBy });
  if (!(await markCaseRunning(orgId, evalRunId, spec.id))) return;
  const finish = (outcome: CaseOutcome) => finishCase(orgId, evalRunId, spec.id, outcome);
  const named = namedReferenceConnections(spec);
  // Other engines' clients, opened for grading and closed after it.
  const opened: OtherEngineClient[] = [];
  try {
    // Before the agent runs: a case that can't be graded where it says fails alone, without paying for its run.
    for (const id of named) {
      try {
        await resolveConnectionId(orgId, id);
      } catch (err) {
        await finish({ status: 'errored', error: unusableConnection(id, err instanceof Error ? err.message : String(err)) });
        return;
      }
    }
    // Each case is admitted like any run: the eval run's own cases count toward the limits.
    const refusal = await checkOrgRunLimits(orgId);
    if (refusal) {
      await finish({ status: 'errored', error: refusal.message });
      return;
    }
    const { runId, sessionId } = await createCaseRun(job, spec);
    if (!(await attachCaseRun(orgId, evalRunId, spec.id, { agentRunId: runId, sessionId }))) {
      // Cancelled between the two writes: the run must not start.
      await cancelRun(runId, orgId);
      return;
    }
    const started = Date.now();
    await executeRun({ runId, sessionId, userId: job.startedBy, message: spec.question, history: spec.history ?? [], snowflakeConn: await resolveRunClient(ctx('agent-run')) });
    const durationMs = Date.now() - started;
    const trace = await runWithOrg(orgId, () => reconstructTrace(orgId, runId, durationMs));
    const recorded = { answer: trace.finalText.slice(0, EVAL_ANSWER_MAX_CHARS) || null, sql: caseQueries(trace), durationMs };
    if (trace.status === 'failed') {
      await finish({ status: 'errored', ...recorded, error: trace.error ?? 'The agent run failed.' });
      return;
    }

    // Cancelled while its agent finished: grading would only pay for reference SQL and the judge.
    if ((await evalRunStatus(orgId, evalRunId)) !== 'running') return;

    // Resolved now, as the default is: a connection disabled while the agent ran fails the case, not a KPI.
    const namedClients = new Map<string, ReferenceClient>();
    for (const id of named) {
      const chosen: ChosenConnection = {};
      const connection = await resolveWarehouse(ctx('eval'), id, chosen);
      if (connection) {
        namedClients.set(id, { snowflake: new SnowflakeClient(connection, true, chosen.id) });
        continue;
      }
      // resolveWarehouse logged why, except for another engine (`chosen` says so): its adapter runs the SQL, as saved SQL's does.
      if (!chosen.id || !chosen.type || chosen.type === 'snowflake') {
        await finish({ status: 'errored', ...recorded, error: unusableConnection(id) });
        return;
      }
      try {
        const other = await connectOtherEngine(orgId, chosen.id);
        opened.push(other);
        namedClients.set(id, { other });
      } catch (error) {
        // Told as the saved-SQL routes tell it: a connect error can name the host and the role.
        console.error(`[evals] could not connect to "${chosen.id}" for case ${spec.id} of eval run ${evalRunId}: ${queryErrorCode(error)}`);
        await finish({ status: 'errored', ...recorded, error: unusableConnection(id, 'it is not available') });
        return;
      }
    }

    // The default, as a named connection: resolveRunClient opens only a Snowflake one, so a
    // KPI without connection on a PostgreSQL or BigQuery default was always skipped. Another engine is
    // opened only when such a KPI needs it; nothing (no default) leaves those KPIs skipped, as before.
    const defaultChosen: ChosenConnection = {};
    const defaultConnection = await resolveWarehouse(ctx('eval'), undefined, defaultChosen);
    let defaultClient: ReferenceClient | null = defaultConnection && { snowflake: new SnowflakeClient(defaultConnection, true, defaultChosen.id) };
    if (!defaultClient && defaultChosen.id && defaultChosen.type && defaultChosen.type !== 'snowflake' && usesDefaultConnection(spec)) {
      try {
        const other = await connectOtherEngine(orgId, defaultChosen.id);
        opened.push(other);
        defaultClient = { other };
      } catch (error) {
        console.error(`[evals] could not connect to the default "${defaultChosen.id}" for case ${spec.id} of eval run ${evalRunId}: ${queryErrorCode(error)}`);
        await finish({ status: 'errored', ...recorded, error: unusableConnection(defaultChosen.id, 'it is not available') });
        return;
      }
    }

    const warnings: string[] = [];
    const ranOn = new Set<string>();
    const judgeModel = job.judgeModel;
    const gradable = toGradableCase(spec);
    const grade = await gradeTrace(gradable, trace, {
      runReferenceSql: referenceRunner(job, defaultClient, namedClients, sessionId, cancelled, ranOn),
      judge: judgeModel
        ? async (c, t, truth) => {
            // Cancelling the eval run aborts the request: no tokens are recorded for it.
            const verdict = await gradeWithJudge({ orgId, model: judgeModel }, c, t, truth, cancelled);
            // Grading is spend too: it counts toward the org's token budgets, on the case's run.
            await recordClaudeCall({
              userId: job.startedBy,
              runId,
              orgId,
              source: 'eval_judge',
              model: judgeModel,
              usage: { input_tokens: verdict.usage.input, output_tokens: verdict.usage.output },
            });
            return verdict;
          }
        : null,
      warn: (message) => warnings.push(message),
    });
    const graded = grade.grades.length > 0;
    // An ungraded KPI keeps the case from passing; with nothing else failing it is not graded (the warnings say which KPI), not failed.
    // Every KPI's reference query failing (its SQL, a timeout or the warehouse) leaves the case ungradable: it errors, its other grades kept.
    const kpisErrored = everyKpiErrored(gradable.expectKpis ?? [], grade.kpisUngraded);
    const partial = grade.kpisUngraded.length > 0 && combineGrades(grade.grades, grade.passThreshold).passed;
    await finish({
      status: kpisErrored ? 'errored' : !graded || partial ? 'not_graded' : grade.passed ? 'passed' : 'failed',
      score: graded && !kpisErrored ? grade.overall : null,
      ...(kpisErrored && { error: EVERY_KPI_ERRORED }),
      grades: { dimensions: grade.grades, warnings, weight: grade.weight, passThreshold: grade.passThreshold, judgeTokens: grade.judgeTokens },
      ...recorded,
      referenceConnectionIds: ranOn.size > 0 ? [...ranOn].sort() : null,
    });
  } catch (err) {
    // Stopped by its eval run's cancel: the cancel already closed the case.
    if (!cancelled.aborted) console.error(`[evals] case ${spec.id} of eval run ${evalRunId} errored:`, err);
    await finish({ status: 'errored', error: err instanceof Error ? err.message : String(err) });
  } finally {
    await Promise.all(opened.map((o) => o.client.close().catch((err) => console.error(`[evals] closing "${o.connectionId}" failed: ${queryErrorCode(err)}`))));
  }
}
