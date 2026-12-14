'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { formatIssue, type Issue } from './org-config-issues';

// Settings → Draft org config: the refresh proposals an admin left out when
// saving a refresh, over /api/admin/onboarding/dismissed. Bringing
// one back saves the config without it, so the next refresh proposes it
// again. Shows nothing while none is dismissed. `onChanged` runs after each
// save, so views open on the previous version can reload.

interface Dismissed {
  id: string;
  label: string;
}

export function DismissedProposals({ onChanged }: { onChanged?: () => void } = {}) {
  const [version, setVersion] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<Dismissed[]>([]);
  const [error, setError] = useState<{ message: string; issues?: Issue[]; stale?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/onboarding/dismissed');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load the dismissed proposals');
      setVersion(data.version);
      setDismissed(data.dismissed);
      setError(null);
    } catch (err) {
      setError({ message: err instanceof Error ? err.message : 'Could not load the dismissed proposals' });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const bringBack = async (ids: string[] | 'all', key: string) => {
    if (version === null) return;
    setBusy(key);
    setError(null);
    try {
      const res = await fetch('/api/admin/onboarding/dismissed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ids === 'all' ? { expectedVersion: version, all: true } : { expectedVersion: version, ids }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError({ message: data.error ?? 'Could not bring it back', issues: data.issues, stale: res.status === 409 });
        return;
      }
      setVersion(data.version);
      setDismissed(data.dismissed);
      toast.success(`Saved as org config version ${data.version}; the next refresh proposes ${ids !== 'all' && ids.length === 1 ? 'it' : 'them'} again`);
      onChanged?.();
    } catch {
      setError({ message: 'Could not bring it back' });
    } finally {
      setBusy(null);
    }
  };

  if (dismissed.length === 0 && !error) return null;

  return (
    <section className="space-y-2" data-testid="dismissed-proposals">
      <h3 className="text-sm font-semibold">Dismissed proposals ({dismissed.length})</h3>
      <p className="text-xs text-muted-foreground">Left out when a refresh was saved. Refreshes don&apos;t propose these again until you bring them back.</p>
      {dismissed.length > 1 && (
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void bringBack('all', 'all')}>
          {busy === 'all' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
          Bring all back
        </Button>
      )}
      <ul className="space-y-1">
        {dismissed.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 text-sm">
            <span>{d.label}</span>
            <Button size="sm" variant="ghost" aria-label={`Bring back ${d.label}`} disabled={busy !== null} onClick={() => void bringBack([d.id], d.id)}>
              {busy === d.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
              Bring back
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <div className="space-y-1 text-sm text-destructive" role="alert">
          <p>{error.message}</p>
          {error.issues && error.issues.length > 0 && (
            <ul className="list-disc pl-5 text-xs">
              {error.issues.map((issue, i) => (
                <li key={i}>{formatIssue(issue)}</li>
              ))}
            </ul>
          )}
          {error.stale && (
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Reload
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
