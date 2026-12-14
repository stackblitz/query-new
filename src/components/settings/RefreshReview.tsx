'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';
import { stringify } from 'yaml';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { ReviewIssue } from '@/lib/onboarding/review';
import type { RefreshChange, RefreshChangeGroup } from '@/lib/onboarding/types';

// A ready refresh draft: what the warehouse has that the config
// doesn't, one change per item. The admin unticks what to leave out, checks
// the result and saves it; everything else in the config stays as written.
// What is left out is remembered as dismissed: later refreshes
// don't propose it again until it is brought back.

interface Review {
  version: number;
  baseVersion: number | null;
  changes: RefreshChange[];
}

const GROUPS: { group: RefreshChangeGroup; title: string }[] = [
  { group: 'cubes', title: 'Cubes' },
  { group: 'dimensions', title: 'Dimensions' },
  { group: 'metrics', title: 'Metrics' },
  { group: 'routingRules', title: 'Routing rules' },
  { group: 'catalog', title: 'Catalog' },
];

const yaml = (value: unknown) => (typeof value === 'string' ? value : stringify(value, { lineWidth: 0 })).trimEnd();

function issueText(issue: ReviewIssue): string {
  return issue.path ? `${issue.path}: ${issue.message}` : issue.message;
}

function ChangeRow({ change, kept, issues, onToggle }: { change: RefreshChange; kept: boolean; issues: ReviewIssue[]; onToggle: (kept: boolean) => void }) {
  const guessed = change.provenance?.confidence === 'guess' || change.guesses.length > 0;
  return (
    <li className="space-y-1 rounded-md border p-3" data-testid={`change-${change.id}`}>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={kept} onChange={(e) => onToggle(e.target.checked)} />
        <span className="flex-1">
          {change.label}
          {change.provenance && <span className="text-xs text-muted-foreground"> ({change.provenance.source})</span>}
        </span>
        {guessed && <Badge variant="outline">guessed, confirm</Badge>}
      </label>
      {[change.provenance?.note, ...change.guesses].filter(Boolean).length > 0 && (
        <ul className="list-disc pl-10 text-xs text-muted-foreground">
          {[change.provenance?.note, ...change.guesses].filter(Boolean).map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      {change.action === 'set' && change.before !== undefined ? (
        <div className="grid gap-2 pl-6 sm:grid-cols-2">
          <div>
            <p className="text-xs text-muted-foreground">Now</p>
            <pre className="overflow-auto whitespace-pre-wrap rounded-md border p-2 text-xs">{yaml(change.before)}</pre>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Proposed</p>
            <pre className="overflow-auto whitespace-pre-wrap rounded-md border bg-muted/40 p-2 text-xs">{yaml(change.value)}</pre>
          </div>
        </div>
      ) : (
        <pre className="ml-6 max-h-64 overflow-auto rounded-md border bg-muted/40 p-2 text-xs">{yaml(change.value)}</pre>
      )}
      {issues.length > 0 && (
        <ul className="list-disc pl-10 text-sm text-destructive" data-testid={`issues-${change.id}`}>
          {issues.map((issue, i) => (
            <li key={i}>{issueText(issue)}</li>
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * Reviews the ready refresh draft draftId (GET/POST .../drafts/[id]/review) and saves the kept changes (POST .../apply).
 * A new `reloadKey` re-reads the review (another version was saved), keeping what was left out.
 */
export function RefreshReview({ draftId, onApplied, reloadKey = 0 }: { draftId: string; onApplied: () => void; reloadKey?: number }) {
  const [review, setReview] = useState<Review | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rejected, setRejected] = useState<Set<string>>(new Set());
  const [issues, setIssues] = useState<ReviewIssue[] | null>(null);
  const [error, setError] = useState<{ message: string; stale?: boolean } | null>(null);
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setIssues(null);
    try {
      const res = await fetch(`/api/admin/onboarding/drafts/${draftId}/review`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load the review');
      setReview(data);
      // A reload (after a 409 or a new reloadKey) keeps what was left out, of the changes still there.
      setRejected((prev) => new Set([...prev].filter((id) => (data as Review).changes.some((c) => c.id === id))));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load the review');
    }
  }, [draftId]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  if (loadError) return <p className="text-sm text-destructive">{loadError}</p>;
  if (!review) return <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading the review" />;

  const accepted = review.changes.filter((c) => !rejected.has(c.id)).map((c) => c.id);
  const send = async (kind: 'check' | 'save') => {
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch(`/api/admin/onboarding/drafts/${draftId}/${kind === 'check' ? 'review' : 'apply'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: review.version, accepted }),
      });
      const data = await res.json();
      if (kind === 'check' && res.ok) {
        setIssues(data.issues);
        if (data.ok) toast.success(data.changed ? 'Ready to save' : 'Valid, but nothing would change');
        return;
      }
      if (res.ok) {
        setIssues([]);
        toast.success(`Saved as org config version ${data.version}`);
        onApplied();
        return;
      }
      setIssues(data.issues ?? null);
      setError({ message: data.error ?? 'Could not save', stale: res.status === 409 });
    } catch {
      setError({ message: kind === 'check' ? 'Could not check the review' : 'Could not save' });
    } finally {
      setBusy(null);
    }
  };

  const toggle = (id: string, kept: boolean) => {
    const next = new Set(rejected);
    if (kept) next.delete(id);
    else next.add(id);
    setRejected(next);
  };
  const issuesFor = (id: string) => (issues ?? []).filter((i) => i.section === id);
  const ids = new Set(review.changes.map((c) => c.id));
  const otherIssues = (issues ?? []).filter((i) => !ids.has(i.section));
  const rows = (changes: RefreshChange[]) => (
    <ul className="space-y-2">
      {changes.map((change) => (
        <ChangeRow key={change.id} change={change} kept={!rejected.has(change.id)} issues={issuesFor(change.id)} onToggle={(kept) => toggle(change.id, kept)} />
      ))}
    </ul>
  );
  const additions = review.changes.filter((c) => c.group !== 'descriptions');
  const descriptions = review.changes.filter((c) => c.group === 'descriptions');
  const since = review.baseVersion === null ? 'the current config' : `v${review.baseVersion}`;

  return (
    <div className="space-y-6">
      {review.baseVersion !== null && review.baseVersion !== review.version && (
        <p className="text-sm text-muted-foreground" data-testid="refresh-moved-on">
          Drafted against v{review.baseVersion}; the config is now v{review.version}. Changes it already holds are left out.
        </p>
      )}
      {review.changes.length === 0 && <p className="text-sm text-muted-foreground">Nothing new: the config already has everything this refresh found.</p>}
      {review.changes.length > 1 && (
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => setRejected(new Set())}>
            Keep all
          </Button>
          <Button size="sm" variant="outline" onClick={() => setRejected(new Set(review.changes.map((c) => c.id)))}>
            Leave all out
          </Button>
        </div>
      )}
      {additions.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">New since {since}</h2>
          {GROUPS.map(({ group, title }) => {
            const changes = additions.filter((c) => c.group === group);
            if (changes.length === 0) return null;
            return (
              <div key={group} className="space-y-2" data-testid={`group-${group}`}>
                <h3 className="text-sm font-semibold">
                  {title} ({changes.length})
                </h3>
                {rows(changes)}
              </div>
            );
          })}
        </section>
      )}
      {descriptions.length > 0 && (
        <section className="space-y-2" data-testid="group-descriptions">
          <h2 className="text-lg font-semibold">Description changes ({descriptions.length})</h2>
          <p className="text-sm text-muted-foreground">Each replaces or fills in the description the config has now.</p>
          {rows(descriptions)}
        </section>
      )}

      {otherIssues.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-destructive" data-testid="issues-config">
          {otherIssues.map((issue, i) => (
            <li key={i}>{issueText(issue)}</li>
          ))}
        </ul>
      )}
      {error && (
        <div className="space-y-1 text-sm text-destructive" data-testid="review-error">
          <p>{error.message}</p>
          {error.stale && (
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Reload
            </Button>
          )}
        </div>
      )}
      {review.changes.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Changes you leave out are remembered when you save: later refreshes don&apos;t propose them again until you bring them back
          under Dismissed proposals.
        </p>
      )}
      {review.changes.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => void send('check')} disabled={busy !== null}>
            {busy === 'check' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            Check
          </Button>
          <Button onClick={() => void send('save')} disabled={busy !== null}>
            {busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Save {accepted.length} of {review.changes.length}
          </Button>
        </div>
      )}
    </div>
  );
}
