'use client';

import { useEffect, useId, useState } from 'react';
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

/** GET /api/admin/databases/[id]/impact: what deleting a connection touches. */
export interface ConnectionImpact {
  savedSql: { artifacts: number; widgets: number; scheduledQueries: number; workflowApps: number };
  evalCases: string[];
  /** The org secrets saved for it (DB_<ID>_…) that the delete can take along. */
  secrets: string[];
}

const KINDS = [
  ['artifacts', 'chat artifact', 'chat artifacts'],
  ['widgets', 'dashboard widget', 'dashboard widgets'],
  ['scheduledQueries', 'scheduled query', 'scheduled queries'],
  ['workflowApps', 'workflow app', 'workflow apps'],
] as const;

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const list = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

/** "Used by 11 dashboard widgets, 2 scheduled queries and 1 eval case (arr)", or null when nothing saved runs on it. */
export function impactSummary(impact: ConnectionImpact): string | null {
  const parts = KINDS.flatMap(([key, one, many]) => (impact.savedSql[key] > 0 ? [count(impact.savedSql[key], one, many)] : []));
  if (impact.evalCases.length > 0) parts.push(`${count(impact.evalCases.length, 'eval case', 'eval cases')} (${impact.evalCases.join(', ')})`);
  return parts.length > 0 ? `Used by ${list(parts)}.` : null;
}

/** The impact of deleting `id`, or null when it can't be read. */
export async function fetchImpact(id: string): Promise<ConnectionImpact | null> {
  try {
    const res = await fetch(`/api/admin/databases/${encodeURIComponent(id)}/impact`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/**
 * The confirm before deleting a connection (W.10): what depends on
 * it (W.8), which the save refuses to orphan, and an offer to delete the
 * secrets saved for it, off by default. `onConfirm` runs the delete.
 */
export function DeleteDatabaseDialog({
  connection,
  onCancel,
  onConfirm,
}: {
  connection: { id: string; label: string; type?: string };
  onCancel: () => void;
  onConfirm: (options: { deleteSecrets: boolean }) => void;
}) {
  const uid = useId();
  const [impact, setImpact] = useState<ConnectionImpact | null | 'loading'>('loading');
  const [deleteSecrets, setDeleteSecrets] = useState(false);

  useEffect(() => {
    let current = true;
    // State is set in the callback only, once the request answers.
    void fetchImpact(connection.id).then((got) => current && setImpact(got));
    return () => {
      current = false;
    };
  }, [connection.id]);

  const summary = impact && impact !== 'loading' ? impactSummary(impact) : null;
  const secrets = impact && impact !== 'loading' ? impact.secrets : [];

  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete &ldquo;{connection.label}&rdquo;?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent stops querying it, and saved SQL that runs on <code>{connection.id}</code> stops working. This can&apos;t be undone here, but the
            org config history keeps the old version.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3 text-sm">
          {impact === 'loading' ? (
            <p className="text-muted-foreground">Checking what uses it…</p>
          ) : impact === null ? (
            <p className="text-muted-foreground">Couldn&apos;t check what uses it.</p>
          ) : summary ? (
            <p role="alert" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3">
              {summary} The delete is refused while they run on it: move them to another connection or delete them first.
            </p>
          ) : (
            <p className="text-muted-foreground">Nothing saved runs on it.</p>
          )}
          {secrets.length > 0 ? (
            <div className="flex items-start gap-2">
              <input id={`${uid}-secrets`} type="checkbox" className="mt-0.5" checked={deleteSecrets} onChange={(e) => setDeleteSecrets(e.target.checked)} />
              <label htmlFor={`${uid}-secrets`}>
                {connection.type === 'spreadsheet' ? 'Also delete the encrypted spreadsheet copy. Otherwise it stays under Secrets: ' : 'Also delete the secrets saved for it: '}{secrets.map((name, i) => (
                  <span key={name}>
                    {i > 0 && ', '}
                    <code>{name}</code>
                  </span>
                ))}
              </label>
            </div>
          ) : (
            impact !== 'loading' && <p className="text-muted-foreground">Any secrets it uses stay under Secrets.</p>
          )}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={() => onConfirm({ deleteSecrets: deleteSecrets && secrets.length > 0 })}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
