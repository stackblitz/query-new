'use client';

import { useEffect, useState } from 'react';
import { ConnectionChip } from '@/components/sql/ConnectionBadge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { QueryHistoryConnection } from '@/app/api/admin/query-history/connections/route';
import { EXPORT_TITLE, exportUrl, formatLogDate, useAdminLogList } from './useAdminLogList';

// Settings → Admin → Query history, over /api/admin/query-history: the
// warehouse queries run in the org, newest first, with their full SQL. In an
// org with two or more connections, each row names its connection and the
// list filters by one; with one, neither shows, as ConnectionBadge.
// The filter also offers connections that are disabled, or removed but still
// named by history, so it counts those too, and the rows name their
// connection from the same list.

interface QueryRow {
  id: string;
  createdAt: string;
  userEmail: string | null;
  actingUserEmail: string | null;
  purpose: string;
  sessionId: string | null;
  runId: string | null;
  dashboardId: string | null;
  scheduledQueryId: string | null;
  workflowId: string | null;
  connectionId: string | null;
  sqlText: string;
  sqlTruncated: boolean;
  sqlDigest: string;
  rowCount: number | null;
  durationMs: number;
  errorCode: string | null;
}

// Mirrors QUERY_LOG_PURPOSES (src/lib/warehouse/query-log.ts), with labels.
const PURPOSES: { value: string; label: string }[] = [
  { value: 'agent-run', label: 'Agent (chat, MCP, Slack, builders)' },
  { value: 'artifact-query', label: 'Chart re-run' },
  { value: 'download', label: 'CSV download' },
  { value: 'dashboard-refresh', label: 'Dashboard refresh' },
  { value: 'scheduled-query', label: 'Scheduled query' },
  { value: 'workflow-app', label: 'Workflow app' },
  { value: 'certification', label: 'Certification review' },
  { value: 'eval', label: 'Eval reference query' },
];

const EMPTY = { user: '', purpose: '', connection: '', from: '', to: '' };

/** A filter option's text: "Finance (Snowflake)", marked when disabled; a removed connection by its id. */
function connectionOption(c: QueryHistoryConnection): string {
  if (c.status === 'removed') return `${c.id} (removed)`;
  const name = c.engine ? `${c.label} (${c.engine})` : c.label;
  return c.status === 'disabled' ? `${name}, disabled` : name;
}

/**
 * A row's connection, from the filter's list, marked like its option. Only
 * where the filter shows; an id the list doesn't have shows as itself.
 */
function RowConnection({ connectionId, connections }: { connectionId: string | null; connections: QueryHistoryConnection[] | null }) {
  if (!connectionId || !connections || connections.length < 2) return null;
  const c = connections.find((x) => x.id === connectionId);
  const title = !c
    ? `Ran on the connection "${connectionId}"`
    : c.status === 'removed'
      ? `Ran on the connection "${c.id}", since removed from this org`
      : `Ran on ${c.label}${c.engine ? ` (${c.engine})` : ''}${c.status === 'disabled' ? ', disabled in this org' : ''}`;
  return <ConnectionChip connectionId={connectionId} type={c?.type} label={c ? connectionOption(c) : connectionId} title={title} className="self-center" />;
}

/** The filter's options; null until they load, or when they can't be read (then no filter shows). */
function useQueryHistoryConnections(): QueryHistoryConnection[] | null {
  const [connections, setConnections] = useState<QueryHistoryConnection[] | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/api/admin/query-history/connections')
      .then((res) => (res.ok ? (res.json() as Promise<{ connections?: unknown }>) : null))
      .then((data) => (Array.isArray(data?.connections) ? (data.connections as QueryHistoryConnection[]) : null))
      .catch(() => null)
      .then((list) => {
        if (live) setConnections(list);
      });
    return () => {
      live = false;
    };
  }, []);
  return connections;
}

/** Who ran it: "admin X as Y" while impersonating, "Y's schedule, run by X" for a Run now click. */
function whoOf(row: QueryRow): string {
  const user = row.userEmail ?? 'System';
  if (!row.actingUserEmail) return user;
  return row.purpose === 'scheduled-query' ? `${user}'s schedule, run by ${row.actingUserEmail}` : `admin ${row.actingUserEmail} as ${user}`;
}

/** Where the query came from, as "session …" etc.; the ids, not links: the admin may not see the item itself. */
function refsOf(row: QueryRow): string[] {
  const refs: [string, string | null][] = [
    ['session', row.sessionId],
    ['run', row.runId],
    ['dashboard', row.dashboardId],
    ['scheduled query', row.scheduledQueryId],
    ['workflow', row.workflowId],
  ];
  return refs.filter(([, id]) => id).map(([label, id]) => `${label} ${id}`);
}

export function QueryHistory() {
  const [draft, setDraft] = useState(EMPTY);
  const [filters, setFilters] = useState(EMPTY);
  const { items, loading, error, hasMore, loadMore } = useAdminLogList<QueryRow>('/api/admin/query-history', filters);
  const connections = useQueryHistoryConnections();

  const field = (key: keyof typeof EMPTY) => ({
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setDraft((d) => ({ ...d, [key]: e.target.value })),
  });

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setFilters(draft);
        }}
      >
        <Input aria-label="User email" placeholder="User email" className="w-48" {...field('user')} />
        <select aria-label="Purpose" className="h-9 rounded-md border bg-background px-2 text-sm" {...field('purpose')}>
          <option value="">Any purpose</option>
          {PURPOSES.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        {connections && connections.length >= 2 && (
          <select aria-label="Connection" className="h-9 rounded-md border bg-background px-2 text-sm" {...field('connection')}>
            <option value="">Any connection</option>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {connectionOption(c)}
              </option>
            ))}
          </select>
        )}
        <Input aria-label="From" type="date" className="w-40" {...field('from')} />
        <Input aria-label="To" type="date" className="w-40" {...field('to')} />
        <Button type="submit" variant="outline" size="sm">
          Filter
        </Button>
        {/* The applied filters, not the draft: it exports the rows the list shows. */}
        <Button asChild variant="outline" size="sm">
          <a href={exportUrl('/api/admin/query-history/export', filters)} download title={EXPORT_TITLE}>
            Export CSV
          </a>
        </Button>
      </form>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!error && !loading && items.length === 0 && <p className="text-sm text-muted-foreground">No queries.</p>}

      {items.length > 0 && (
        <ul className="divide-y rounded-md border">
          {items.map((row) => (
            <li key={row.id} className="space-y-2 p-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span>
                    <span className="font-medium">{whoOf(row)}</span>
                    <span className="text-muted-foreground"> · {PURPOSES.find((p) => p.value === row.purpose)?.label ?? row.purpose}</span>
                  </span>
                  <RowConnection connectionId={row.connectionId} connections={connections} />
                </span>
                <span className="text-xs text-muted-foreground">{formatLogDate(row.createdAt)}</span>
              </div>
              {row.errorCode === 'refused' ? (
                <p className="text-xs italic text-muted-foreground">Refused statement, not run: its SQL is not stored (digest {row.sqlDigest}).</p>
              ) : row.errorCode === 'refused-bytes' ? (
                <p className="text-xs italic text-muted-foreground">Not run: it would have scanned more bytes than the connection allows. Its SQL is not stored (digest {row.sqlDigest}).</p>
              ) : row.errorCode === 'refused-by-limit' ? (
                <p className="text-xs italic text-muted-foreground">Not run: the organization had reached a warehouse usage limit. Its SQL is not stored (digest {row.sqlDigest}).</p>
              ) : (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{row.sqlText}</pre>
              )}
              {row.sqlTruncated && <p className="text-xs text-muted-foreground">Truncated: only the first 64 KB of this SQL is stored.</p>}
              <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                {row.errorCode ? (
                  <span className="text-destructive">Failed: {row.errorCode}</span>
                ) : (
                  <span>{row.rowCount ?? 0} rows</span>
                )}
                <span>{row.durationMs} ms</span>
                {refsOf(row).map((ref) => (
                  <span key={ref}>{ref}</span>
                ))}
              </p>
            </li>
          ))}
        </ul>
      )}

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {hasMore && !loading && (
        <Button variant="outline" size="sm" onClick={loadMore}>
          Load more
        </Button>
      )}
    </div>
  );
}
