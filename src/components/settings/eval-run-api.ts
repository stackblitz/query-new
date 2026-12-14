import type { EvalsYamlIssue } from '@/lib/evals/case-schema';
import type { EvalCaseGrades, EvalCaseQuery, EvalCaseStatus, EvalCaseSummary, EvalRunStatus, EvalRunTrigger } from '@/lib/evals/run-types';

// The Evals page's view of /api/admin/evals/*, as JSON
// carries it: timestamps are ISO strings.

export type { EvalCaseSummary };

export interface EvalCasesResponse {
  version: number | null;
  cases: EvalCaseSummary[];
  maxCasesPerRun: number;
  judgeModel?: string | null;
  issues?: EvalsYamlIssue[];
}

export interface EvalRunJson {
  id: string;
  startedBy: string | null;
  startedByEmail: string | null;
  trigger: EvalRunTrigger;
  status: EvalRunStatus;
  configVersion: number;
  caseIds: string[];
  judgeModel: string | null;
  caseCount: number;
  passedCount: number;
  failedCount: number;
  erroredCount: number;
  notGradedCount: number;
  score: number | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export interface EvalCaseResultJson {
  id: string;
  caseId: string;
  position: number;
  status: EvalCaseStatus;
  score: number | null;
  grades: EvalCaseGrades | null;
  answer: string | null;
  sql: EvalCaseQuery[] | null;
  agentRunId: string | null;
  sessionId: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface EvalRunDetailJson {
  run: EvalRunJson;
  results: EvalCaseResultJson[];
  /** Per case: its latest earlier pass or fail, in a completed run (evalCaseBaselines). */
  baselines: EvalCaseBaselineJson[];
  sessionsViewable: boolean;
}

export interface EvalCaseBaselineJson {
  caseId: string;
  status: 'passed' | 'failed';
  score: number | null;
  evalRunId: string;
  runCreatedAt: string;
  configVersion: number;
}

/** How often a queued or running run is re-read. */
export const EVAL_POLL_MS = 2_500;

export const isActiveRun = (status: EvalRunStatus) => status === 'queued' || status === 'running';

/** Where evals.yaml is edited: Config files, opened on its tab. */
export const EVALS_YAML_HREF = '/settings/admin/files?file=evals.yaml';

/** GET `url` as JSON; throws the API's error message. */
export async function getJson<T>(url: string, fallback: string): Promise<T> {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? fallback);
  return data as T;
}

export function formatScore(score: number | null): string {
  return score === null ? '—' : `${Math.round(score * 100)}%`;
}

/** A score delta (0..1 scale) in percentage points, signed. */
export function formatDelta(delta: number): string {
  const points = Math.round(delta * 100);
  return points === 0 ? '±0 pts' : `${points > 0 ? '+' : '−'}${Math.abs(points)} pts`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** A finished run's wall time, from when it started (or was queued). */
export function runDurationMs(run: Pick<EvalRunJson, 'createdAt' | 'startedAt' | 'completedAt'>): number | null {
  if (!run.completedAt) return null;
  return new Date(run.completedAt).getTime() - new Date(run.startedAt ?? run.createdAt).getTime();
}

/** Who started the run: a scheduled run has no starter; a manual one loses it with the account. */
export function starterLabel(run: Pick<EvalRunJson, 'startedByEmail' | 'trigger'>): string {
  return run.startedByEmail ?? (run.trigger === 'scheduled' ? 'Scheduled' : 'Deleted user');
}

/** Cases the run closed as cancelled: not in any other count. */
export function cancelledCount(run: EvalRunJson): number {
  return run.status === 'cancelled' ? Math.max(0, run.caseCount - run.passedCount - run.failedCount - run.erroredCount - run.notGradedCount) : 0;
}
