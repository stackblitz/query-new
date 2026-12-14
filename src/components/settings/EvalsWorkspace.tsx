'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { EvalsYamlIssue } from '@/lib/evals/case-schema';
import {
  EVAL_POLL_MS,
  EVALS_YAML_HREF,
  formatDuration,
  formatScore,
  getJson,
  isActiveRun,
  runDurationMs,
  starterLabel,
  type EvalCaseSummary,
  type EvalCasesResponse,
  type EvalRunDetailJson,
  type EvalRunJson,
} from './eval-run-api';
import { EvalRunDetail, EvalStatusChip } from './EvalRunDetail';
import { RepoCasesPanel } from './EvalRepoCases';
import { formatLogDate } from './useAdminLogList';

// Settings → Admin → Evals: the cases of the org's evals.yaml to
// pick and run (POST /api/admin/evals/runs), the org's runs newest first, and
// one run's results, live while it runs. The runs go through the in-app
// runner: each case is an agent run that counts toward the org's
// limits, so starting one asks first.

const HISTORY_PAGE = 20;

type View = 'cases' | 'history' | 'run' | 'repo';

interface Refusal {
  error: string;
  issues?: EvalsYamlIssue[];
}

interface Pending {
  /** null: every case. */
  caseIds: string[] | null;
  count: number;
}

/** `repoCases`: the deployment org, which also sees its pack's repo eval cases. */
export function EvalsWorkspace({ repoCases = false }: { repoCases?: boolean }) {
  const [cases, setCases] = useState<EvalCasesResponse | null>(null);
  const [casesError, setCasesError] = useState<string | null>(null);
  const [view, setView] = useState<View>('cases');
  const [runId, setRunId] = useState<string | null>(null);
  const [cappedFrom, setCappedFrom] = useState<{ runId: string; count: number } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const [activeRun, setActiveRun] = useState<EvalRunJson | null>(null);

  const loadCases = useCallback(async () => {
    setCasesError(null);
    try {
      setCases(await getJson<EvalCasesResponse>('/api/admin/evals/cases', 'Could not load the eval cases'));
    } catch (err) {
      setCasesError(err instanceof Error ? err.message : 'Could not load the eval cases');
    }
  }, []);

  useEffect(() => {
    let live = true;
    getJson<EvalCasesResponse>('/api/admin/evals/cases', 'Could not load the eval cases').then(
      (data) => live && setCases(data),
      (err) => live && setCasesError(err instanceof Error ? err.message : 'Could not load the eval cases'),
    );
    return () => {
      live = false;
    };
  }, []);

  const openRun = (id: string) => {
    setRunId(id);
    setView('run');
  };

  // A run already going when the page opens: its results tab polls it, so the page learns when it ends.
  const onActive = useCallback((run: EvalRunJson | null) => {
    setActiveRun(run);
    if (run) setRunId((id) => id ?? run.id);
  }, []);

  const onRunEnded = useCallback(() => {
    setActiveRun(null);
    setHistoryKey((k) => k + 1);
  }, []);

  // The open run's detail watches only that run: while another is open, the
  // page polls its in-progress run itself, so it can't stay "in progress" after it ends.
  const watchId = activeRun && activeRun.id !== runId ? activeRun.id : null;
  useEffect(() => {
    if (!watchId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const { run } = await getJson<EvalRunDetailJson>(`/api/admin/evals/runs/${watchId}`, 'Could not load the eval run');
        if (!live) return;
        if (!isActiveRun(run.status)) {
          onRunEnded();
          return;
        }
      } catch {
        // A failed read is retried at the next tick.
        if (!live) return;
      }
      timer = setTimeout(tick, EVAL_POLL_MS);
    };
    timer = setTimeout(tick, EVAL_POLL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [watchId, onRunEnded]);

  const start = async ({ caseIds }: Pending) => {
    setStarting(true);
    setRefusal(null);
    try {
      const res = await fetch('/api/admin/evals/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(caseIds ? { caseIds } : {}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRefusal({ error: body.error ?? 'Could not start the run', issues: body.issues });
        return;
      }
      const run = body.run as EvalRunJson;
      setActiveRun(run);
      setCappedFrom(typeof body.cappedFrom === 'number' ? { runId: run.id, count: body.cappedFrom } : null);
      setHistoryKey((k) => k + 1);
      openRun(run.id);
    } catch {
      setRefusal({ error: 'Could not start the run' });
    } finally {
      setStarting(false);
      setPending(null);
    }
  };

  return (
    <div className="space-y-4">
      {activeRun && view !== 'run' && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3 text-sm">
          <span className="flex items-center gap-2">
            An eval run of {activeRun.caseCount} {activeRun.caseCount === 1 ? 'case' : 'cases'} is in progress.
          </span>
          <Button variant="outline" size="sm" onClick={() => openRun(activeRun.id)}>
            View progress
          </Button>
        </div>
      )}

      <Tabs value={view} onValueChange={(v) => setView(v as View)}>
        <TabsList aria-label="Evals">
          <TabsTrigger value="cases">Cases</TabsTrigger>
          <TabsTrigger value="history">Runs</TabsTrigger>
          {runId && <TabsTrigger value="run">Run results</TabsTrigger>}
          {repoCases && <TabsTrigger value="repo">Repository cases</TabsTrigger>}
        </TabsList>

        {/* Kept mounted while hidden: the selection survives a look at the runs, the
            runs list finds a run already going, and an open run keeps polling until it ends. */}
        <TabsContent value="cases" forceMount className="space-y-4 data-[state=inactive]:hidden">
          {refusal && <RefusalNotice refusal={refusal} onDismiss={() => setRefusal(null)} />}
          <CasesPanel
            cases={cases}
            error={casesError}
            onRetry={() => void loadCases()}
            running={activeRun !== null}
            starting={starting}
            onRun={setPending}
          />
        </TabsContent>

        <TabsContent value="history" forceMount className="data-[state=inactive]:hidden">
          <RunHistory reloadKey={historyKey} onOpen={openRun} onActive={onActive} />
        </TabsContent>

        {runId && (
          <TabsContent value="run" forceMount className="data-[state=inactive]:hidden">
            <EvalRunDetail
              key={runId}
              runId={runId}
              onEnded={onRunEnded}
              activeRunId={activeRun?.id ?? null}
              cappedFrom={cappedFrom?.runId === runId ? cappedFrom.count : undefined}
            />
          </TabsContent>
        )}

        {repoCases && (
          <TabsContent value="repo">
            <RepoCasesPanel />
          </TabsContent>
        )}
      </Tabs>

      {pending && cases && (
        <ConfirmRun
          pending={pending}
          cases={cases}
          starting={starting}
          onConfirm={() => void start(pending)}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}

function RefusalNotice({ refusal, onDismiss }: { refusal: Refusal; onDismiss: () => void }) {
  return (
    <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-3 text-sm">
      <p className="text-destructive">{refusal.error}</p>
      {refusal.issues && refusal.issues.length > 0 && <IssueList issues={refusal.issues} />}
      <div className="flex flex-wrap gap-2">
        {refusal.issues && (
          <Button asChild variant="outline" size="sm">
            <Link href={EVALS_YAML_HREF}>Fix evals.yaml</Link>
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}

function IssueList({ issues }: { issues: EvalsYamlIssue[] }) {
  return (
    <ul className="space-y-1">
      {issues.map((issue, i) => (
        <li key={i} className="flex flex-wrap items-baseline gap-x-2">
          {issue.line !== undefined && <span className="font-mono text-xs">Line {issue.line}</span>}
          {issue.path && <code className="rounded bg-muted px-1 text-xs">{issue.path}</code>}
          <span>{issue.message}</span>
        </li>
      ))}
    </ul>
  );
}

function checkLabels(checks: EvalCaseSummary['checks']): string[] {
  return [
    checks.facts > 0 && `${checks.facts} ${checks.facts === 1 ? 'fact' : 'facts'}`,
    checks.kpis > 0 && `${checks.kpis} ${checks.kpis === 1 ? 'KPI' : 'KPIs'}`,
    checks.tools && 'tools',
    checks.rubric && 'rubric',
  ].filter((c): c is string => Boolean(c));
}

function CasesPanel({
  cases,
  error,
  onRetry,
  running,
  starting,
  onRun,
}: {
  cases: EvalCasesResponse | null;
  error: string | null;
  onRetry: () => void;
  running: boolean;
  starting: boolean;
  onRun: (pending: Pending) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = cases?.cases ?? [];
    return q ? all.filter((c) => c.id.includes(q) || c.question.toLowerCase().includes(q)) : all;
  }, [cases, query]);

  if (!cases) {
    return error ? (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }

  if (cases.issues) {
    return (
      <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-3 text-sm">
        <p className="text-destructive">evals.yaml{cases.version !== null && ` (version ${cases.version})`} is invalid, so its cases can&apos;t run:</p>
        <IssueList issues={cases.issues} />
        <Button asChild variant="outline" size="sm">
          <Link href={EVALS_YAML_HREF}>Fix evals.yaml</Link>
        </Button>
      </div>
    );
  }

  if (cases.cases.length === 0) {
    return (
      <div className="space-y-2 rounded-md border border-dashed border-border p-4 text-sm">
        <p className="font-medium">No eval cases yet</p>
        <p className="text-muted-foreground">
          Each case is a question your team asks, with the checks a correct answer must pass. Write them in evals.yaml: Config files shows an
          example to start from, with the format.
        </p>
        <Button asChild size="sm">
          <Link href={EVALS_YAML_HREF}>Write evals.yaml</Link>
        </Button>
      </div>
    );
  }

  // Only ids still in the file: a reload can drop a selected case.
  const selectedIds = cases.cases.filter((c) => selected.has(c.id)).map((c) => c.id);
  const allVisibleSelected = visible.length > 0 && visible.every((c) => selected.has(c.id));
  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleVisible = () =>
    setSelected((s) => {
      const next = new Set(s);
      for (const c of visible) {
        if (allVisibleSelected) next.delete(c.id);
        else next.add(c.id);
      }
      return next;
    });
  const blocked = running || starting;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={blocked} onClick={() => onRun({ caseIds: null, count: cases.cases.length })}>
          Run all ({cases.cases.length})
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={blocked || selectedIds.length === 0}
          onClick={() => onRun({ caseIds: selectedIds, count: selectedIds.length })}
        >
          Run selected ({selectedIds.length})
        </Button>
        <Link href={EVALS_YAML_HREF} className="ml-auto text-sm text-primary-text underline underline-offset-2">
          Edit evals.yaml
        </Link>
      </div>
      {running && <p className="text-xs text-muted-foreground">A run is in progress; start another once it ends.</p>}

      <div className="flex flex-wrap items-center gap-3">
        <SearchInput
          aria-label="Filter cases"
          placeholder="Filter by id or question"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-full sm:w-72"
        />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 accent-primary" checked={allVisibleSelected} onChange={toggleVisible} disabled={visible.length === 0} />
          Select {query.trim() ? 'shown' : 'all'}
        </label>
        <span className="text-xs text-muted-foreground">
          evals.yaml v{cases.version} · {cases.cases.length} {cases.cases.length === 1 ? 'case' : 'cases'} · at most {cases.maxCasesPerRun} per run
        </span>
      </div>

      <ul className="divide-y divide-border rounded-md border border-border" aria-label="Eval cases">
        {visible.map((c) => (
          <li key={c.id}>
            <label className="flex cursor-pointer items-start gap-3 p-3 text-sm hover:bg-muted">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="block break-all font-mono text-xs">{c.id}</span>
                <span className="block">{c.question}</span>
              </span>
              <span className="flex shrink-0 flex-wrap justify-end gap-1">
                {checkLabels(c.checks).map((label) => (
                  <span key={label} className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
                    {label}
                  </span>
                ))}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {visible.length === 0 && <p className="text-sm text-muted-foreground">No cases match.</p>}
    </div>
  );
}

function ConfirmRun({
  pending,
  cases,
  starting,
  onConfirm,
  onCancel,
}: {
  pending: Pending;
  cases: EvalCasesResponse;
  starting: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const runs = Math.min(pending.count, cases.maxCasesPerRun);
  const cut = pending.count - runs;
  const picked = pending.caseIds ? cases.cases.filter((c) => pending.caseIds!.includes(c.id)) : cases.cases;
  const rubrics = picked.slice(0, runs).filter((c) => c.checks.rubric).length;
  return (
    <AlertDialog open onOpenChange={(open) => !open && !starting && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Run {runs} eval {runs === 1 ? 'case' : 'cases'}?
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                {runs} {runs === 1 ? 'case' : 'cases'} × 1 agent run = {runs} agent {runs === 1 ? 'run' : 'runs'}, two at a time
                {cases.judgeModel && rubrics > 0 && `, plus ${rubrics} ${rubrics === 1 ? 'call' : 'calls'} to the judge (${cases.judgeModel})`}. They count
                toward your organization&apos;s run limits and LLM and warehouse budgets.
              </p>
              <p>
                A run takes at most {cases.maxCasesPerRun} cases.
                {cut > 0 && ` Only the first ${runs} of the ${pending.count} picked will run.`}
              </p>
              {!cases.judgeModel && rubrics > 0 && <p>No judge model is set up, so rubrics won&apos;t be graded.</p>}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={starting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={starting}
            onClick={(e) => {
              // Stays open until the POST answers.
              e.preventDefault();
              onConfirm();
            }}
          >
            {starting ? 'Starting…' : 'Start run'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RunHistory({ reloadKey, onOpen, onActive }: { reloadKey: number; onOpen: (id: string) => void; onActive: (run: EvalRunJson | null) => void }) {
  const [loaded, setLoaded] = useState<{ key: number; items: EvalRunJson[]; nextCursor: string | null; error: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const onActiveRef = useRef(onActive);
  useEffect(() => {
    onActiveRef.current = onActive;
  });

  useEffect(() => {
    let live = true;
    getJson<{ items: EvalRunJson[]; nextCursor: string | null }>(`/api/admin/evals/runs?limit=${HISTORY_PAGE}`, 'Could not load the eval runs').then(
      (page) => {
        if (!live) return;
        setLoaded({ key: reloadKey, ...page, error: null });
        onActiveRef.current(page.items.find((r) => isActiveRun(r.status)) ?? null);
      },
      (err) => live && setLoaded({ key: reloadKey, items: [], nextCursor: null, error: err instanceof Error ? err.message : 'Could not load the eval runs' }),
    );
    return () => {
      live = false;
    };
  }, [reloadKey]);

  const current = loaded?.key === reloadKey ? loaded : null;

  const loadMore = async () => {
    if (!current?.nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await getJson<{ items: EvalRunJson[]; nextCursor: string | null }>(
        `/api/admin/evals/runs?limit=${HISTORY_PAGE}&cursor=${encodeURIComponent(current.nextCursor)}`,
        'Could not load the eval runs',
      );
      setLoaded({ ...current, items: [...current.items, ...page.items], nextCursor: page.nextCursor });
    } catch (err) {
      setLoaded({ ...current, error: err instanceof Error ? err.message : 'Could not load the eval runs' });
    } finally {
      setLoadingMore(false);
    }
  };

  if (!current) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return (
    <div className="space-y-3">
      {current.error && (
        <p role="alert" className="text-sm text-destructive">
          {current.error}
        </p>
      )}
      {!current.error && current.items.length === 0 && <p className="text-sm text-muted-foreground">No eval runs yet.</p>}
      {current.items.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">Eval runs, newest first</caption>
            <thead className="text-left text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th scope="col" className="px-3 py-2 font-medium">When</th>
                <th scope="col" className="px-3 py-2 font-medium">Status</th>
                <th scope="col" className="px-3 py-2 font-medium">Who</th>
                <th scope="col" className="px-3 py-2 font-medium">Trigger</th>
                <th scope="col" className="px-3 py-2 font-medium">Config</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Passed</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Failed</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Errored</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Not graded</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Score</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {current.items.map((run) => (
                <tr key={run.id} className="hover:bg-muted">
                  <td className="whitespace-nowrap px-3 py-2">
                    <button
                      type="button"
                      onClick={() => onOpen(run.id)}
                      className="rounded text-primary-text underline underline-offset-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                    >
                      {formatLogDate(run.createdAt)}
                    </button>
                  </td>
                  <td className="px-3 py-2">
                    <EvalStatusChip status={run.status} />
                  </td>
                  <td className="max-w-48 truncate px-3 py-2" title={run.startedByEmail ?? undefined}>
                    {starterLabel(run)}
                  </td>
                  <td className="px-3 py-2">{run.trigger}</td>
                  <td className="whitespace-nowrap px-3 py-2">v{run.configVersion}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{run.passedCount}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{run.failedCount}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{run.erroredCount}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{run.notGradedCount}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatScore(run.score)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatDuration(runDurationMs(run))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {loadingMore && <p className="text-sm text-muted-foreground">Loading…</p>}
      {current.nextCursor && !loadingMore && (
        <Button variant="outline" size="sm" onClick={() => void loadMore()}>
          Load more
        </Button>
      )}
    </div>
  );
}
