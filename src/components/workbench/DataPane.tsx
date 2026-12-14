'use client';

import { useState } from 'react';
import { Database, Play, Loader2, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { highlightCode } from '@/lib/code-highlight';
import type { WorkflowApp } from '@/hooks/useWorkflowApp';
import { ConnectionBadge } from '@/components/sql/ConnectionBadge';

interface RunResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
  ms: number;
}

/**
 * The app's saved queries — the complete list of what this sandboxed app can
 * read from the warehouse. Editors see SQL; viewers see names and params.
 * Both see the connection each runs on, in an org with two or more.
 */
export function DataPane({ app, workflowId }: { app: WorkflowApp; workflowId: string | null }) {
  const names = Object.keys(app.queries).sort();
  const [selected, setSelected] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, RunResult | { error: string }>>({});
  const [running, setRunning] = useState<string | null>(null);
  const active = selected ?? names[0] ?? null;
  const query = active ? app.queries[active] : null;

  const run = async (name: string) => {
    if (!workflowId) return;
    setRunning(name);
    const started = performance.now();
    try {
      const res = await fetch(`/api/workflows/${workflowId}/app/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, params: {} }),
      });
      const data = await res.json();
      setResults((r) => ({ ...r, [name]: res.ok ? { ...data, ms: performance.now() - started } : { error: data.error ?? 'Failed' } }));
    } catch (err) {
      setResults((r) => ({ ...r, [name]: { error: err instanceof Error ? err.message : 'Failed' } }));
    } finally {
      setRunning(null);
    }
  };

  if (!names.length) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
        <Database className="size-8 text-muted-foreground/60" />
        <p className="text-sm font-medium">No saved queries yet</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          The builder saves read-only queries here as it designs the app. The app can only run these — never arbitrary SQL.
        </p>
      </div>
    );
  }

  const result = active ? results[active] : undefined;

  return (
    <div className="flex h-full min-h-0">
      <aside className="w-56 shrink-0 overflow-y-auto border-r bg-muted/20 py-2">
        <p className="flex items-center gap-1.5 px-3 pb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          <ShieldCheck className="size-3.5" /> Allowed queries
        </p>
        {names.map((n) => (
          <button
            key={n}
            onClick={() => setSelected(n)}
            className={cn('block w-full px-3 py-1.5 text-left hover:bg-muted', active === n && 'bg-accent text-accent-foreground')}
          >
            <span className="block truncate font-mono text-[12.5px]">{n}</span>
            <ConnectionBadge connectionId={app.queries[n]?.connectionId} verb="Runs on" className="mt-0.5 max-w-full" />
          </button>
        ))}
      </aside>
      {query && active && (
        <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <div className="space-y-3 border-b p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-mono text-sm font-medium">{active}</p>
                {query.description && <p className="mt-0.5 text-xs text-muted-foreground">{query.description}</p>}
              </div>
              <button
                onClick={() => run(active)}
                disabled={running === active}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
              >
                {running === active ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />} Run
              </button>
            </div>
            {Object.keys(query.params ?? {}).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(query.params ?? {}).map(([p, def]) => (
                  <span key={p} className="rounded-full border px-2 py-0.5 font-mono text-[11px]">
                    :{p} <span className="text-muted-foreground">{def.type}{def.default !== undefined ? ` = ${JSON.stringify(def.default)}` : ''}</span>
                  </span>
                ))}
              </div>
            )}
            {query.sql && (
              <pre
                className="qn-code max-h-64 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap"
                dangerouslySetInnerHTML={{ __html: highlightCode(query.sql, 'sql') }}
              />
            )}
          </div>
          <div className="min-h-0 flex-1 p-4">
            {!result && <p className="text-xs text-muted-foreground">Run the query with its default params to preview rows.</p>}
            {result && 'error' in result && <p className="font-mono text-xs text-destructive">{result.error}</p>}
            {result && !('error' in result) && (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  {result.rows.length.toLocaleString()} rows{result.truncated ? ' (truncated)' : ''} · {Math.round(result.ms)} ms
                </p>
                <div className="overflow-auto rounded-md border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/40">
                      <tr>
                        {result.columns.map((c) => (
                          <th key={c} className="whitespace-nowrap px-2 py-1.5 text-left font-medium">{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.rows.slice(0, 50).map((r, i) => (
                        <tr key={i} className="border-t">
                          {result.columns.map((c) => (
                            <td key={c} className="whitespace-nowrap px-2 py-1 font-mono tabular-nums">{r[c] === null ? '∅' : String(r[c])}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
