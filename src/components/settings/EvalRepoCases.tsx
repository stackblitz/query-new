'use client';

import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { cn } from '@/lib/utils';
import { getJson } from './eval-run-api';
import { caseState, overrideUrl, REPO_CASES_URL, REPO_STATE_LABEL, repoCheckLabels, type RepoCaseState, type RepoCasesJson } from './repo-cases-api';

// Settings → Admin → Evals → Repository cases, deployment org only:
// the deployment pack's repo eval cases from its committed catalog, each with
// the org's override and its state. The editor is loaded on demand:
// it brings the case schema and its SQL parser.

const RepoCaseEditor = lazy(() => import('./EvalRepoCaseEditor').then((m) => ({ default: m.RepoCaseEditor })));

// The dot carries the color (non-text contrast, 3:1); the label stays foreground text.
const STATE_DOT: Record<RepoCaseState, string> = {
  none: 'border border-muted-foreground bg-transparent',
  active: 'bg-status-running',
  stale: 'bg-status-waiting',
  in_repo: 'bg-status-unread',
  off: 'bg-muted-foreground',
  orphaned: 'bg-status-error',
};

export function RepoStateChip({ state }: { state: RepoCaseState }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2 py-0.5 text-xs font-medium text-foreground">
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', STATE_DOT[state])} />
      {REPO_STATE_LABEL[state]}
    </span>
  );
}

export function RepoCasesPanel() {
  const [data, setData] = useState<RepoCasesJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await getJson<RepoCasesJson>(REPO_CASES_URL, 'Could not load the repository cases');
      setData(next);
      setError(null);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the repository cases');
      return null;
    }
  }, []);

  useEffect(() => {
    let live = true;
    getJson<RepoCasesJson>(REPO_CASES_URL, 'Could not load the repository cases').then(
      (next) => live && setData(next),
      (err) => live && setError(err instanceof Error ? err.message : 'Could not load the repository cases'),
    );
    return () => {
      live = false;
    };
  }, []);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = data?.cases ?? [];
    return q ? all.filter((c) => c.id.includes(q) || c.prompt.toLowerCase().includes(q) || c.file.includes(q)) : all;
  }, [data, query]);

  const discardOrphan = async (caseId: string) => {
    try {
      const res = await fetch(overrideUrl(caseId), { method: 'DELETE' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? 'Could not discard the override');
      toast.success(`Discarded the override of ${caseId}`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not discard the override');
    }
  };

  if (!data) {
    return error ? (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }

  const open = openId ? data.cases.find((c) => c.id === openId) : undefined;
  const overrides = data.cases.filter((c) => c.override && !c.mirrorOf).length;

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        These cases come from the repo (<code className="font-mono text-xs">packs/{data.pack}/evals</code>) and run nightly. Edits apply to the next
        nightly run; when the repo changes a case, its edit goes stale.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <SearchInput
          aria-label="Filter repository cases"
          placeholder="Filter by id, question or file"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-full sm:w-72"
        />
        <span className="text-xs text-muted-foreground">
          {data.cases.length} {data.cases.length === 1 ? 'case' : 'cases'} · {overrides} {overrides === 1 ? 'override' : 'overrides'}
        </span>
      </div>

      <ul className="divide-y divide-border rounded-md border border-border" aria-label="Repository cases">
        {visible.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              onClick={() => setOpenId(c.id)}
              aria-label={`Open ${c.id}`}
              className="flex w-full items-start gap-3 p-3 text-left text-sm hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <span className="min-w-0 flex-1 space-y-1">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="break-all font-mono text-xs">{c.id}</span>
                  <span className="text-xs text-muted-foreground">{c.mode}</span>
                </span>
                <span className="block truncate" title={c.prompt}>
                  {c.prompt}
                </span>
                <span className="block break-all font-mono text-xs text-muted-foreground">{c.file}</span>
                {c.mirrorOf && <span className="block text-xs text-muted-foreground">Dashboard mirror of {c.mirrorOf}: its edits apply here.</span>}
                {!c.editable && c.notEditableReason && <span className="block text-xs text-muted-foreground">Not editable: {c.notEditableReason}</span>}
              </span>
              <span className="flex shrink-0 flex-col items-end gap-1">
                <RepoStateChip state={caseState(c)} />
                <span className="flex flex-wrap justify-end gap-1">
                  {repoCheckLabels(c).map((label) => (
                    <span key={label} className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
                      {label}
                    </span>
                  ))}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {visible.length === 0 && <p className="text-sm text-muted-foreground">No cases match.</p>}

      {data.orphaned.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Overrides of removed cases</h3>
          <p className="text-xs text-muted-foreground">The repo no longer has these cases, so their overrides never apply.</p>
          <ul className="divide-y divide-border rounded-md border border-border" aria-label="Orphaned overrides">
            {data.orphaned.map((o) => (
              <li key={o.caseId} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                <span className="min-w-0 flex-1 break-all font-mono text-xs">{o.caseId}</span>
                <RepoStateChip state="orphaned" />
                <Button variant="outline" size="sm" onClick={() => void discardOrphan(o.caseId)} aria-label={`Discard the override of ${o.caseId}`}>
                  Discard
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.otherSuites.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Other suites</h3>
          <p className="text-xs text-muted-foreground">These run with their own runners, from their own fixtures. Not editable here.</p>
          <ul className="divide-y divide-border rounded-md border border-border" aria-label="Other suites">
            {data.otherSuites.map((s) => (
              <li key={s.file} className="space-y-1 p-3 text-sm">
                <span className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="break-all font-mono text-xs">{s.file}</span>
                  <span className="text-xs text-muted-foreground">
                    {s.caseCount} {s.caseCount === 1 ? 'case' : 'cases'}
                  </span>
                </span>
                <span className="block text-xs text-muted-foreground">{s.note}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {open && (
        <Suspense fallback={null}>
          <RepoCaseEditor
            // A new repo version or a saved override starts the editor again from it.
            key={`${open.id}:${open.hash}:${open.override?.updatedAt ?? ''}`}
            entry={open}
            onClose={() => setOpenId(null)}
            onOpen={setOpenId}
            onChanged={load}
          />
        </Suspense>
      )}
    </div>
  );
}
