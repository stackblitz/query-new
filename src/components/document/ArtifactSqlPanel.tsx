'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SqlEditor } from '@/components/sql/SqlEditor';
import { ConnectionBadge } from '@/components/sql/ConnectionBadge';
import { sqlFormatOptions } from '@/components/sql/sql-format';
import { loadOrgConnections } from '@/hooks/useOrgConnections';
import type { Artifact } from '@/types';

interface ArtifactSqlPanelProps {
  sessionId: string;
  artifact: Artifact;
  /** Edit rights on the session: run and save edited SQL. Without them the SQL is read-only. */
  canEdit: boolean;
  /** The artifact as saved after a successful run. */
  onArtifactChange?: (artifact: Artifact) => void;
}

/**
 * In the dialect of the connection the SQL ran on, as the dashboard widget's SQL view. Loaded on demand
 * to keep sql-formatter out of the chat bundle; the org's connections too, so the panel asks for none until then.
 */
async function formatSql(sql: string, connectionId: string | null | undefined): Promise<string> {
  const [{ format }, connections] = await Promise.all([import('sql-formatter'), loadOrgConnections()]);
  return format(sql, sqlFormatOptions(connections, connectionId));
}

/**
 * The SQL behind a chat artifact: collapsed by default; editors can edit,
 * format and re-run it in place, which saves the SQL and the fresh rows to the
 * artifact. Renders nothing for an artifact without SQL.
 */
export function ArtifactSqlPanel({ sessionId, artifact, canEdit, onArtifactChange }: ArtifactSqlPanelProps) {
  const saved = artifact.query ?? '';
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(saved);
  const [shownSaved, setShownSaved] = useState(saved);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // A format still loading sql-formatter when the panel unmounts must not set state.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A new saved query (this panel's run, or a collaborator's via a reload)
  // replaces the draft unless it holds an edit the save didn't include.
  if (saved !== shownSaved) {
    setShownSaved(saved);
    if (draft.trim() === shownSaved.trim() || draft.trim() === saved.trim()) setDraft(saved);
  }

  if (!artifact.query) return null;

  const dirty = draft.trim() !== saved.trim();

  const format = async () => {
    const source = draft;
    try {
      const formatted = await formatSql(source, artifact.connection_id);
      if (!mounted.current) return;
      // An edit typed while sql-formatter loaded wins over the formatted copy.
      setDraft((current) => (current === source ? formatted : current));
      setError(null);
    } catch (err) {
      if (!mounted.current) return;
      setError(`Could not format the SQL: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  };

  const run = async () => {
    if (running || !draft.trim()) return;
    setRunning(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/artifacts/${artifact.id}/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: draft }),
      });
      const body = (await res.json().catch(() => null)) as
        | { artifact?: Artifact; row_count?: number; truncated?: boolean; error?: string }
        | null;
      if (!res.ok || !body?.artifact) {
        setError(body?.error ?? `The query failed (${res.status})`);
        return;
      }
      const rows = body.row_count ?? 0;
      setStatus(body.truncated ? `Showing the first ${rows} rows` : `${rows} row${rows === 1 ? '' : 's'}`);
      onArtifactChange?.(body.artifact);
    } catch {
      setError('Could not reach the server');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="mt-2 rounded-lg border bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="font-mono">SQL</span>
          <ConnectionBadge connectionId={artifact.connection_id} />
        </span>
        <span>{open ? 'Hide' : canEdit ? 'View / edit' : 'View'}</span>
      </button>
      {open && (
        <div className="border-t">
          <SqlEditor
            value={draft}
            onChange={setDraft}
            onRun={canEdit ? run : undefined}
            readOnly={!canEdit}
            ariaLabel={`SQL for ${artifact.title ?? 'this artifact'}`}
          />
          <div className="flex flex-wrap items-center gap-2 border-t px-3 py-1.5">
            {canEdit ? (
              <>
                <Button size="sm" className="h-7 text-xs" onClick={run} disabled={running || !draft.trim()}>
                  {running ? 'Running…' : 'Run'}
                </Button>
                <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={format} disabled={running}>
                  Format
                </Button>
                {dirty && (
                  <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setDraft(saved)} disabled={running}>
                    Reset
                  </Button>
                )}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">Read-only: you need edit access to run it</span>
            )}
            {status && !error && <span className="text-xs text-muted-foreground" role="status">{status}</span>}
          </div>
          {error && (
            <p className="border-t px-3 py-1.5 text-xs text-destructive whitespace-pre-wrap break-words" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
