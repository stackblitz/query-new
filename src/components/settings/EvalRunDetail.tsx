'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { linkRemoteImages } from '@/lib/markdown/message-markdown';
import { Check, ChevronRight, ExternalLink, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NativeSelect } from '@/components/ui/native-select';
import { compareRuns, countChanges, type CaseChange, type CaseComparison } from '@/lib/evals/compare';
import { isErroredKpiWarning } from '@/lib/evals/kpi';
import type { EvalCaseStatus, EvalRunStatus } from '@/lib/evals/run-types';
import { cn } from '@/lib/utils';
import {
  EVAL_POLL_MS,
  cancelledCount,
  formatDelta,
  formatDuration,
  formatScore,
  getJson,
  isActiveRun,
  runDurationMs,
  starterLabel,
  type EvalCaseBaselineJson,
  type EvalCaseResultJson,
  type EvalRunDetailJson,
  type EvalRunJson,
} from './eval-run-api';
import { formatLogDate } from './useAdminLogList';

// Settings → Admin → Evals: one run's results. A queued or running
// run is re-read every EVAL_POLL_MS until it ends (there is no push), so this
// is also the live progress view. Each case is compared with its latest
// earlier pass or fail in a completed run (evalCaseBaselines).

type ChipStatus = EvalCaseStatus | EvalRunStatus;

const STATUS_LABEL: Record<ChipStatus, string> = {
  pending: 'Pending',
  queued: 'Queued',
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  errored: 'Errored',
  not_graded: 'Not graded',
  cancelled: 'Cancelled',
  completed: 'Completed',
};

// The dot carries the color (non-text contrast, 3:1); the label stays foreground text.
const STATUS_DOT: Record<ChipStatus, string> = {
  pending: 'border border-muted-foreground bg-transparent',
  queued: 'border border-muted-foreground bg-transparent',
  running: 'bg-status-unread animate-pulse',
  passed: 'bg-status-running',
  completed: 'bg-status-running',
  failed: 'bg-status-error',
  errored: 'bg-status-waiting',
  not_graded: 'bg-muted-foreground',
  cancelled: 'bg-muted-foreground',
};

export function EvalStatusChip({ status }: { status: ChipStatus }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2 py-0.5 text-xs font-medium text-foreground">
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', STATUS_DOT[status])} />
      {STATUS_LABEL[status]}
    </span>
  );
}

const CHANGE_LABEL: Partial<Record<CaseChange, string>> = {
  newly_failing: 'Newly failing',
  newly_passing: 'Newly passing',
  still_failing: 'Still failing',
  new: 'No earlier result',
};

const CHANGE_BORDER: Partial<Record<CaseChange, string>> = {
  newly_failing: 'border-l-4 border-l-status-error',
  newly_passing: 'border-l-4 border-l-status-running',
  still_failing: 'border-l-4 border-l-status-waiting',
};

type CaseFilter = 'all' | 'failing' | 'newly_failing' | 'newly_passing' | 'still_failing' | 'passed' | 'not_graded';

const FILTERS: { value: CaseFilter; label: string; compare?: true }[] = [
  { value: 'all', label: 'All cases' },
  { value: 'failing', label: 'Failed or errored' },
  { value: 'newly_failing', label: 'Newly failing', compare: true },
  { value: 'newly_passing', label: 'Newly passing', compare: true },
  { value: 'still_failing', label: 'Still failing', compare: true },
  { value: 'passed', label: 'Passed' },
  { value: 'not_graded', label: 'Not graded' },
];

function matchesFilter(filter: CaseFilter, result: EvalCaseResultJson, comparison: CaseComparison | undefined): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'failing':
      return result.status === 'failed' || result.status === 'errored';
    case 'passed':
    case 'not_graded':
      return result.status === filter;
    default:
      return comparison?.change === filter;
  }
}

/** The run, re-read while it is active; `reload` re-reads it at once. */
function useEvalRun(runId: string) {
  const [state, setState] = useState<{ runId: string; data: EvalRunDetailJson | null; error: string | null } | null>(null);
  const [reloads, setReloads] = useState(0);
  // The last status read, so a reload (after a cancel) whose first read fails keeps polling a run last seen active.
  const lastActive = useRef<{ runId: string; active: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = lastActive.current?.runId === runId && lastActive.current.active;
    const tick = async () => {
      try {
        const data = await getJson<EvalRunDetailJson>(`/api/admin/evals/runs/${runId}`, 'Could not load the eval run');
        if (!live) return;
        setState({ runId, data, error: null });
        active = isActiveRun(data.run.status);
        lastActive.current = { runId, active };
        if (active) timer = setTimeout(tick, EVAL_POLL_MS);
      } catch (err) {
        if (!live) return;
        const error = err instanceof Error ? err.message : 'Could not load the eval run';
        setState((s) => ({ runId, data: s?.runId === runId ? s.data : null, error }));
        // A blip mid-run shouldn't freeze the progress: keep trying while it was active.
        if (active) timer = setTimeout(tick, EVAL_POLL_MS);
      }
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [runId, reloads]);

  const current = state?.runId === runId ? state : null;
  return { data: current?.data ?? null, error: current?.error ?? null, reload: () => setReloads((n) => n + 1) };
}

export interface EvalRunDetailProps {
  runId: string;
  /**
   * Called once when the run is seen ending: after it was seen active, or when
   * it is `activeRunId` (the page still holds it as going) but reads ended.
   */
  onEnded?: (run: EvalRunJson) => void;
  /** The run the page holds as in progress, if any. */
  activeRunId?: string | null;
  /** Ran fewer cases than were picked: the per-run cap cut `cappedFrom` to the run's count. */
  cappedFrom?: number;
}

export function EvalRunDetail({ runId, onEnded, activeRunId, cappedFrom }: EvalRunDetailProps) {
  const { data, error, reload } = useEvalRun(runId);
  const [filter, setFilter] = useState<CaseFilter>('all');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const wasActive = useRef(false);
  const filterId = useId();

  const run = data?.run;

  useEffect(() => {
    if (!run) return;
    if (isActiveRun(run.status)) wasActive.current = true;
    // Also a run that ended unwatched (another run was open, or it ended before
    // the first read) while the page still holds it as going.
    else if (wasActive.current || run.id === activeRunId) {
      wasActive.current = false;
      onEnded?.(run);
    }
  }, [run, onEnded, activeRunId]);

  const comparisons = useMemo(() => (data && data.baselines.length > 0 ? compareRuns(data.results, data.baselines) : null), [data]);

  if (!data || !run) {
    return error ? (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <Button variant="outline" size="sm" onClick={reload}>
          Retry
        </Button>
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }

  const active = isActiveRun(run.status);
  const done = run.passedCount + run.failedCount + run.erroredCount + run.notGradedCount + cancelledCount(run);
  const counts = comparisons ? countChanges(comparisons.values()) : null;
  const shown = data.results.filter((r) => matchesFilter(filter, r, comparisons?.get(r.caseId)));

  const cancel = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await fetch(`/api/admin/evals/runs/${run.id}/cancel`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setCancelError(body.error ?? 'Could not cancel the run');
    } catch {
      setCancelError('Could not cancel the run');
    } finally {
      setCancelling(false);
      reload();
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <EvalStatusChip status={run.status} />
            <span className="text-muted-foreground">
              {formatLogDate(run.createdAt)} · {starterLabel(run)} · {run.trigger} · evals.yaml v{run.configVersion}
            </span>
          </div>
          <p className="text-muted-foreground">
            Judge: {run.judgeModel ?? 'none (rubrics are not graded)'}
            {!active && ` · took ${formatDuration(runDurationMs(run))}`}
          </p>
        </div>
        {active && (
          <Button variant="outline" size="sm" onClick={() => void cancel()} disabled={cancelling}>
            {cancelling ? 'Cancelling…' : 'Cancel run'}
          </Button>
        )}
      </div>

      {cappedFrom !== undefined && (
        <p role="status" className="rounded-md border border-border p-3 text-sm">
          Running the first {run.caseCount} of the {cappedFrom} cases picked: a run takes at most {run.caseCount}.
        </p>
      )}
      {cancelError && (
        <p role="alert" className="text-sm text-destructive">
          {cancelError}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {active ? `${error}. Retrying…` : error}
        </p>
      )}
      {run.error && (
        <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">
          {run.error}
        </p>
      )}

      <RunTotals run={run} done={done} active={active} />

      {counts && <CompareSummary baselines={data.baselines} counts={counts} configVersion={run.configVersion} />}

      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={filterId} className="text-sm text-muted-foreground">
          Show
        </label>
        <NativeSelect id={filterId} value={filter} onChange={(e) => setFilter(e.target.value as CaseFilter)} className="w-auto">
          {FILTERS.filter((f) => !f.compare || comparisons).map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </NativeSelect>
        <span className="text-xs text-muted-foreground">
          {shown.length} of {data.results.length}
        </span>
      </div>

      <ul className="space-y-2" aria-label="Case results">
        {shown.map((result) => (
          <CaseResult key={result.id} result={result} comparison={comparisons?.get(result.caseId)} sessionsViewable={data.sessionsViewable} />
        ))}
      </ul>
      {shown.length === 0 && <p className="text-sm text-muted-foreground">No cases match.</p>}
    </div>
  );
}

function RunTotals({ run, done, active }: { run: EvalRunJson; done: number; active: boolean }) {
  const cancelled = cancelledCount(run);
  const items: [string, number | string][] = [
    ['Passed', run.passedCount],
    ['Failed', run.failedCount],
    ['Errored', run.erroredCount],
    ['Not graded', run.notGradedCount],
    ...(cancelled > 0 ? ([['Cancelled', cancelled]] as [string, number][]) : []),
    ['Score', formatScore(run.score)],
  ];
  return (
    <div className="space-y-2">
      {active && (
        <div className="space-y-1">
          <div
            role="progressbar"
            aria-label="Cases finished"
            aria-valuemin={0}
            aria-valuemax={run.caseCount}
            aria-valuenow={done}
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full bg-primary transition-[width]" style={{ width: `${run.caseCount ? (done / run.caseCount) * 100 : 0}%` }} />
          </div>
        </div>
      )}
      {/* Announced as it changes: the polled totals are the progress. */}
      <p aria-live="polite" className="text-sm">
        {active ? `${done} of ${run.caseCount} cases finished` : `${run.caseCount} ${run.caseCount === 1 ? 'case' : 'cases'}`}
      </p>
      <dl className="grid grid-cols-3 gap-2 text-sm sm:grid-cols-6">
        {items.map(([label, value]) => (
          <div key={label} className="rounded-md border border-border p-2">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function CompareSummary({
  baselines,
  counts,
  configVersion,
}: {
  baselines: EvalCaseBaselineJson[];
  counts: Record<CaseChange, number>;
  configVersion: number;
}) {
  const otherVersions = [...new Set(baselines.map((b) => b.configVersion).filter((v) => v !== configVersion))].sort((a, b) => a - b);
  return (
    <section aria-label="Compared with earlier results" className="space-y-1 rounded-md border border-border p-3 text-sm">
      <p>Each case compared with its latest earlier pass or fail, in a completed run:</p>
      <p className="flex flex-wrap gap-x-4 gap-y-1">
        <span className={cn(counts.newly_failing > 0 && 'font-semibold text-destructive')}>{counts.newly_failing} newly failing</span>
        <span>{counts.newly_passing} newly passing</span>
        <span>{counts.still_failing} still failing</span>
        {counts.new > 0 && <span>{counts.new} with no earlier result</span>}
      </p>
      {otherVersions.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Some cases compare with a run of another evals.yaml version ({otherVersions.map((v) => `v${v}`).join(', ')} → v{configVersion}): a case with the
          same id may have been edited.
        </p>
      )}
    </section>
  );
}

function CaseResult({ result, comparison, sessionsViewable }: { result: EvalCaseResultJson; comparison?: CaseComparison; sessionsViewable: boolean }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const change = comparison?.change;
  const finished = !['pending', 'running'].includes(result.status);

  return (
    <li className={cn('rounded-md border border-border', change && CHANGE_BORDER[change])}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        disabled={!finished}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full flex-wrap items-center gap-2 rounded-md p-3 text-left text-sm hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-default disabled:hover:bg-transparent"
      >
        <ChevronRight aria-hidden className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90', !finished && 'invisible')} />
        <span className="min-w-0 break-all font-mono text-xs">{result.caseId}</span>
        <EvalStatusChip status={result.status} />
        {change && CHANGE_LABEL[change] && (
          <span className={cn('text-xs font-medium', change === 'newly_failing' ? 'text-destructive' : 'text-muted-foreground')}>{CHANGE_LABEL[change]}</span>
        )}
        <span className="ml-auto flex items-center gap-3 text-xs tabular-nums text-muted-foreground">
          {result.score !== null && <span>Score {formatScore(result.score)}</span>}
          {comparison?.scoreDelta != null && (
            <span className={cn(comparison.scoreDelta < 0 && 'text-destructive')} title="Change in score since its latest earlier pass or fail">
              {formatDelta(comparison.scoreDelta)}
            </span>
          )}
          {result.durationMs !== null && <span>{formatDuration(result.durationMs)}</span>}
        </span>
      </button>
      {open && (
        <div id={bodyId} className="space-y-3 border-t border-border p-3 text-sm">
          <CaseBody result={result} sessionsViewable={sessionsViewable} />
        </div>
      )}
    </li>
  );
}

/**
 * A case's warnings under titles: all of them say why a not-graded case wasn't graded; otherwise an errored KPI's
 * (its reference query failed) are titled apart from checks skipped, as why the case errored when it did.
 */
function warningGroups(status: EvalCaseStatus, warnings: string[]): { title: string; warnings: string[] }[] {
  if (status === 'not_graded') return [{ title: 'Why it was not graded', warnings }];
  return [
    { title: status === 'errored' ? 'Why it errored' : 'Checks errored', warnings: warnings.filter(isErroredKpiWarning) },
    { title: 'Checks skipped', warnings: warnings.filter((w) => !isErroredKpiWarning(w)) },
  ].filter((g) => g.warnings.length > 0);
}

function CaseBody({ result, sessionsViewable }: { result: EvalCaseResultJson; sessionsViewable: boolean }) {
  const warnings = result.grades?.warnings ?? [];
  return (
    <>
      {result.error && <p className="text-destructive">{result.error}</p>}
      {warnings.length > 0 &&
        warningGroups(result.status, warnings).map((g) => (
          <div key={g.title}>
            <h4 className="text-xs font-medium text-muted-foreground">{g.title}</h4>
            <ul className="list-disc pl-5">
              {g.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        ))}
      {result.grades && result.grades.dimensions.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">
            Graders (pass at {formatScore(result.grades.passThreshold)}
            {result.grades.weight !== 1 && `, weight ${result.grades.weight}`})
          </h4>
          {result.grades.dimensions.map((d, i) => (
            <div key={`${d.dimension}:${i}`}>
              <p className="font-medium">
                {d.dimension.replaceAll('_', ' ')} <span className="font-normal text-muted-foreground tabular-nums">{formatScore(d.score)}</span>
              </p>
              <ul className="space-y-0.5">
                {d.checks.map((c, j) => (
                  <li key={j} className="flex items-start gap-1.5">
                    {c.passed ? (
                      <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-status-running" />
                    ) : (
                      <X aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    )}
                    <span>
                      <span className="sr-only">{c.passed ? 'Passed: ' : 'Failed: '}</span>
                      {c.name}
                      {c.detail && <span className="text-muted-foreground"> — {c.detail}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      {result.answer && (
        <details className="rounded-md border border-border">
          <summary className="cursor-pointer rounded-md px-3 py-2 text-xs font-medium focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">
            Answer
          </summary>
          <div className="border-t border-border px-3 py-2 break-words [&_a]:text-primary-text [&_a]:underline [&_code]:font-mono [&_code]:text-xs [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-2 [&_table]:my-2 [&_table]:block [&_table]:overflow-x-auto [&_table]:text-xs [&_td]:border [&_td]:border-border [&_td]:px-2 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_ul]:list-disc [&_ul]:pl-5">
            <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[linkRemoteImages]}>{result.answer}</ReactMarkdown>
          </div>
        </details>
      )}
      {result.sql && result.sql.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">SQL it ran ({result.sql.length})</h4>
          {result.sql.map((q, i) => (
            <div key={i} className="space-y-1">
              <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">
                <code>{q.sql}</code>
              </pre>
              <p className="text-xs text-muted-foreground">
                {q.error ? <span className="text-destructive">Failed: {q.error}</span> : q.rowCount !== undefined ? `${q.rowCount} ${q.rowCount === 1 ? 'row' : 'rows'}` : null}
              </p>
            </div>
          ))}
        </div>
      )}
      {result.sessionId &&
        (sessionsViewable ? (
          <Link href={`/chat/${result.sessionId}`} target="_blank" className="inline-flex items-center gap-1 text-primary-text underline underline-offset-2">
            Open the run&apos;s chat
            <ExternalLink aria-hidden className="size-3" />
            <span className="sr-only">(opens in a new tab)</span>
          </Link>
        ) : (
          <p className="text-xs text-muted-foreground">The run&apos;s chat is private to the admin who started it.</p>
        ))}
    </>
  );
}
