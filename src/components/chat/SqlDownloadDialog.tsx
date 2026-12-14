'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label as FieldLabel } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { SqlEditor } from '@/components/sql/SqlEditor';
import { downloadFile } from '@/lib/charts/export';
import { DOWNLOAD_ROW_LIMIT, TRUNCATED_DOWNLOAD_NOTICE } from '@/lib/download/csv';

interface SqlDownloadDialogProps {
  sessionId: string;
  /** The connection the session's latest answer ran on, so its SQL pasted here runs there too; none: the org's default. */
  connectionId?: string;
}

interface ConnectionChoice {
  id: string;
  label: string;
  type: string;
  default: boolean;
}

const CAP = DOWNLOAD_ROW_LIMIT.toLocaleString('en-US');

/**
 * A SQL editor for the session: runs the user's own read-only SQL through
 * POST /api/download/query and downloads the result as CSV, up to
 * DOWNLOAD_ROW_LIMIT rows. The SQL is kept while the dialog is closed. With
 * two or more connections (GET /api/download/query) it offers a picker, set to
 * the latest answer's connection, else the default; with one, or
 * when the list can't be read, it runs where it did before.
 */
export function SqlDownloadDialog({ sessionId, connectionId }: SqlDownloadDialogProps) {
  const [open, setOpen] = useState(false);
  const [sql, setSql] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [choices, setChoices] = useState<ConnectionChoice[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  const pickable = choices && choices.length >= 2 ? choices : null;
  const target = pickable
    ? (picked ?? (pickable.find((c) => c.id === connectionId) ?? pickable.find((c) => c.default) ?? pickable[0]).id)
    : connectionId;
  // With a picker, the copy names the connection the SQL runs on, not "the warehouse".
  const targetLabel = pickable?.find((c) => c.id === target)?.label;

  const loadChoices = async () => {
    if (choices) return;
    try {
      const res = await fetch(`/api/download/query?sessionId=${encodeURIComponent(sessionId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { connections?: ConnectionChoice[] };
      setChoices(Array.isArray(data.connections) ? data.connections : []);
    } catch {
      // No picker: the download runs where it did before.
    }
  };

  const download = async () => {
    if (running || !sql.trim()) return;
    setRunning(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetch('/api/download/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Without useDefault the route takes it for an answer from before answers recorded their connection.
        body: JSON.stringify({ sql, sessionId, ...(target ? { connectionId: target } : { useDefault: true }) }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? `The query failed (${res.status})`);
        return;
      }
      downloadFile(await res.blob(), 'query-results.csv');
      const rows = Number(res.headers.get('X-Row-Count') ?? 0);
      setStatus(
        res.headers.get('X-Truncated') === 'true'
          ? TRUNCATED_DOWNLOAD_NOTICE
          : `Downloaded ${rows.toLocaleString('en-US')} row${rows === 1 ? '' : 's'}`,
      );
    } catch {
      setError('Could not download the result');
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <Button
        variant="outline"
        size="xs"
        onClick={() => {
          setOpen(true);
          void loadChoices();
        }}
      >
        <span className="font-mono">SQL</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Download a query as CSV</DialogTitle>
            <DialogDescription>
              Run one read-only SELECT on {targetLabel ?? 'the warehouse'} and download up to {CAP} rows, whatever its own LIMIT.
            </DialogDescription>
          </DialogHeader>
          {pickable && (
            <div className="space-y-2">
              <FieldLabel htmlFor={`sql-download-connection-${sessionId}`}>Connection</FieldLabel>
              <NativeSelect
                id={`sql-download-connection-${sessionId}`}
                value={target}
                onChange={(e) => setPicked(e.target.value)}
                disabled={running}
              >
                {pickable.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label} ({c.type}{c.default ? ', default' : ''})
                  </option>
                ))}
              </NativeSelect>
            </div>
          )}
          <div className="rounded-field border border-input bg-muted/30 min-h-24">
            <SqlEditor value={sql} onChange={setSql} onRun={download} ariaLabel="SQL to download" />
          </div>
          {error && (
            <p className="text-xs text-destructive whitespace-pre-wrap break-words" role="alert">
              {error}
            </p>
          )}
          {status && !error && (
            <p className="text-xs text-muted-foreground" role="status">
              {status}
            </p>
          )}
          <DialogFooter>
            <Button onClick={download} disabled={running || !sql.trim()}>
              <Download className="h-4 w-4" />
              {running ? 'Downloading…' : 'Download CSV'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
