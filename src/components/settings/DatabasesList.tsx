'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, Ban, CheckCircle2, CircleDashed, CircleHelp, Loader2, MoreHorizontal, PlugZap, Plus, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { COMPANY_SETTINGS_PATH, DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';
import { CONNECTION_SPECS, type ConnectionType } from '@/lib/warehouse/settings';
import type { ConnectionTestResult } from '@/lib/warehouse/types';
import { DeleteDatabaseDialog } from './DeleteDatabaseDialog';
import { EngineAlias, EngineSearch } from './EngineSearch';
import { connectionStatus, failingLine, type ConnectionStateJson, type ConnectionStatusKind } from './connection-status';

export const ADD_DATABASE_PATH = `${DATABASES_SETTINGS_PATH}/add-database`;

interface ListedConnection {
  id: string;
  type: ConnectionType;
  label: string;
  description?: string;
  default: boolean;
  enabled: boolean;
  /** false: /api/health skips it. Unset is true. */
  healthCheck?: boolean;
  state: ConnectionStateJson | null;
  /** Queries in the last 7 days; null when they couldn't be read. */
  usage7d?: { queries: number } | null;
}

interface Listed {
  version: number | null;
  packOwned: boolean;
  error: string | null;
  envFallback: boolean;
  /** The one-time unbind skipped this org's widgets, its connections unreadable, and hasn't revisited them yet. */
  unbindPending: boolean;
  connections: ListedConnection[];
}

const STATUS_ICON: Record<ConnectionStatusKind, React.ReactNode> = {
  connected: <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" aria-hidden />,
  failing: <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden />,
  'test-failed': <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-hidden />,
  untested: <CircleDashed className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />,
  disabled: <Ban className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />,
  unknown: <CircleHelp className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />,
};

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "143 tables · 2,310 queries in 7 days": what the last refresh counted and the recent queries, as far as known. */
export function connectionCounts(c: Pick<ListedConnection, 'state' | 'usage7d'>): string {
  const tables = c.state?.lastSchemaRefresh?.tableCount;
  return [
    typeof tables === 'number' && plural(tables, 'table', 'tables'),
    c.usage7d && `${plural(c.usage7d.queries, 'query', 'queries')} in 7 days`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The saved connection's test (POST /api/admin/databases/test-connection on its saved values), recorded as its last test. */
async function testSaved(c: ListedConnection): Promise<{ result: ConnectionTestResult } | { error: string }> {
  try {
    const got = await fetch(`/api/admin/databases/${encodeURIComponent(c.id)}`);
    const saved = await got.json().catch(() => ({}));
    if (!got.ok) return { error: saved.error ?? 'Could not load the connection' };
    const res = await fetch('/api/admin/databases/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: c.type, connection: c.id, values: saved.values }),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok ? { result: data } : { error: data.error ?? 'Could not test the connection' };
  } catch {
    return { error: 'Could not test the connection' };
  }
}

async function fetchListed(): Promise<{ listed: Listed } | { failed: string }> {
  try {
    const res = await fetch('/api/admin/databases');
    const data = await res.json();
    return res.ok ? { listed: data } : { failed: data.error ?? 'Could not load the databases' };
  } catch {
    return { failed: 'Could not load the databases' };
  }
}

/** The engines this build connects to, each a link to the add form with it picked. */
export function EngineGrid() {
  return (
    <EngineSearch
      renderEngine={(type, alias) => (
        <Link href={`${ADD_DATABASE_PATH}?type=${type}`} className="flex h-full flex-col justify-center gap-0.5 rounded-md border p-3 text-sm font-medium hover:bg-accent">
          {type === 'spreadsheet' ? 'Upload spreadsheet' : CONNECTION_SPECS[type].label}
          <EngineAlias alias={alias} />
        </Link>
      )}
    />
  );
}

/**
 * Settings → Databases: the org's connections with their status
 * (GET /api/admin/databases), and a row menu to edit, make default, disable or
 * enable, and delete one (PATCH/DELETE /api/admin/databases/[id]). Says so
 * while the one-time unbind of widgets off other orgs' connections still waits
 * on this org's.
 */
export function DatabasesList() {
  const [listed, setListed] = useState<Listed | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; issues?: { path: string; message: string }[]; stale?: boolean } | null>(null);
  const [deleting, setDeleting] = useState<ListedConnection | null>(null);
  // One test at a time, as the test route allows per admin.
  const [testing, setTesting] = useState<string | null>(null);

  const apply = useCallback((got: { listed: Listed } | { failed: string }) => {
    if ('failed' in got) {
      setLoadError(got.failed);
      return;
    }
    setLoadError(null);
    setListed(got.listed);
  }, []);

  const load = useCallback(() => fetchListed().then(apply), [apply]);

  useEffect(() => {
    // State is set in the callback only, once the request answers.
    void fetchListed().then(apply);
  }, [apply]);

  const act = async (connection: ListedConnection, request: { method: 'PATCH' | 'DELETE'; body?: object; deleteSecrets?: boolean }, done: string) => {
    if (!listed?.version) return;
    setBusy(connection.id);
    setError(null);
    try {
      const url = `/api/admin/databases/${encodeURIComponent(connection.id)}`;
      const res = await fetch(request.method === 'DELETE' ? `${url}?expectedVersion=${listed.version}${request.deleteSecrets ? '&deleteSecrets=1' : ''}` : url, {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        ...(request.body && { body: JSON.stringify({ expectedVersion: listed.version, ...request.body }) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError({ message: data.error ?? 'Could not save', issues: data.issues, stale: res.status === 409 });
        return;
      }
      const deletedSecrets: string[] = data.deletedSecrets ?? [];
      toast.success(deletedSecrets.length > 0 ? `${done} Deleted its secrets ${deletedSecrets.join(', ')}.` : done);
      await load();
    } catch {
      setError({ message: 'Could not save' });
    } finally {
      setBusy(null);
    }
  };

  const test = async (connection: ListedConnection) => {
    setTesting(connection.id);
    setError(null);
    try {
      const got = await testSaved(connection);
      if ('error' in got) {
        setError({ message: got.error });
        return;
      }
      const failed = got.result.checks.find((check) => check.status === 'fail');
      if (got.result.ok) toast.success(`"${connection.label}": connection works.`);
      else toast.error(`"${connection.label}": ${failed ? `${failed.label}: ${failed.message}` : 'connection has problems.'}`);
      // The test is recorded as its last one: the status line follows.
      await load();
    } finally {
      setTesting(null);
    }
  };

  if (loadError) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!listed) return <p className="text-sm text-muted-foreground">Loading…</p>;

  const canSave = listed.version !== null && !listed.error;
  // As each row's status says: failing, unless a test passed since.
  const failing = listed.connections.flatMap((c) => {
    const health = c.state?.health;
    if (!health?.failingSince || connectionStatus(c.enabled, c.state).kind !== 'failing') return [];
    return [{ id: c.id, line: failingLine(c.label, CONNECTION_SPECS[c.type]?.label ?? c.type, health.failingSince, health.lastQueryError) }];
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          Upload a spreadsheet or connect a database. Each query runs on one source; an answer can use several.
        </p>
        {canSave && listed.connections.length > 0 && (
          <Button asChild size="sm">
            <Link href={ADD_DATABASE_PATH}>
              <Plus className="h-4 w-4" />
              Add database
            </Link>
          </Button>
        )}
      </div>

      {failing.length > 0 && (
        <div role="alert" aria-label="Failing databases" className="flex gap-2 rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <div className="space-y-1">
            {failing.map((f) => (
              <p key={f.id} className="font-medium">
                {f.line}
              </p>
            ))}
            <p className="text-muted-foreground">
              Queries on {failing.length === 1 ? 'it' : 'them'} fail until {failing.length === 1 ? 'it answers' : 'they answer'} again. Test{' '}
              {failing.length === 1 ? 'it' : 'each'} below, or fix {failing.length === 1 ? 'its' : 'their'} settings under Edit.
            </p>
          </div>
        </div>
      )}
      {listed.version === null && (
        <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          No org config is saved yet, so databases can&apos;t be added. Save{' '}
          <Link href={COMPANY_SETTINGS_PATH} className="underline underline-offset-2">
            Company &amp; sign-in
          </Link>{' '}
          first.
        </p>
      )}
      {listed.error && (
        <p role="alert" className="rounded-md border border-destructive/50 p-3 text-sm text-destructive">
          The stored connections aren&apos;t valid for this version of the app, so they can&apos;t be edited here. Fix them
          in{' '}
          <Link href="/settings/admin/files" className="underline underline-offset-2">
            Config files
          </Link>
          . ({listed.error})
        </p>
      )}
      {listed.unbindPending && (
        <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          Dashboard widgets here haven&apos;t been checked yet: when the app checked every org&apos;s widgets for
          databases their org doesn&apos;t have, these connections couldn&apos;t be read. A widget may still name another
          org&apos;s database id, and would run on a database added here with that id. The check runs{' '}
          {listed.error ? 'when the fixed connections are saved' : 'the next time the connections are saved, or the app starts'}.
        </p>
      )}
      {listed.packOwned && canSave && (
        <p className="rounded-md border p-3 text-sm text-muted-foreground">
          The current org config came from this deployment&apos;s pack. Saving here makes it an admin&apos;s config: later
          pack updates no longer replace it.
        </p>
      )}
      {listed.envFallback && (
        <p className="rounded-md border p-3 text-sm text-muted-foreground">
          Queries run on the Snowflake account in the SNOWFLAKE_* environment variables today. Adding a database here
          replaces it: from then on queries use the databases listed here.
        </p>
      )}

      {error && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          <p>{error.message}</p>
          {error.issues && error.issues.length > 0 && (
            <ul className="list-disc pl-5">
              {error.issues.map((issue, i) => (
                <li key={i}>{issue.path ? `${issue.path}: ${issue.message}` : issue.message}</li>
              ))}
            </ul>
          )}
          {error.stale && (
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Reload
            </Button>
          )}
        </div>
      )}

      {listed.connections.length === 0 && canSave ? (
        <div className="space-y-3 rounded-md border p-4">
          <p className="font-medium">Connect your first database</p>
          <EngineGrid />
        </div>
      ) : (
        <ul className="divide-y rounded-md border" aria-label="Databases">
          {listed.connections.map((c) => {
            const status = connectionStatus(c.enabled, c.state);
            return (
              <li key={c.id} className="flex items-start gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-medium">{c.label}</span>
                    <code className="text-xs text-muted-foreground">{c.id}</code>
                    <span className="text-muted-foreground">{CONNECTION_SPECS[c.type]?.label ?? c.type}</span>
                    <span className="inline-flex items-center gap-1" title={status.detail}>
                      {STATUS_ICON[status.kind]}
                      {status.text}
                    </span>
                    {c.default && <Badge variant="secondary">Default</Badge>}
                    {c.healthCheck === false && (
                      <Badge variant="outline" title="The health check (/api/health) doesn't connect to this database. Change it under Edit.">
                        Not health-checked
                      </Badge>
                    )}
                  </div>
                  {c.description && <p className="text-muted-foreground">{c.description}</p>}
                  {connectionCounts(c) && <p className="text-xs text-muted-foreground">{connectionCounts(c)}</p>}
                  {status.detail && <p className="text-xs text-destructive">{status.detail}</p>}
                </div>
                {!listed.error && (
                  <Button variant="outline" size="sm" aria-label={`Test ${c.label}`} disabled={testing !== null || busy !== null} onClick={() => void test(c)}>
                    {testing === c.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlugZap className="h-4 w-4" />}
                    Test
                  </Button>
                )}
                {canSave && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" aria-label={`Actions for ${c.label}`} disabled={busy !== null}>
                        {busy === c.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem asChild>
                        <Link href={`${DATABASES_SETTINGS_PATH}/${encodeURIComponent(c.id)}`}>Edit</Link>
                      </DropdownMenuItem>
                      {!c.default && c.enabled && (
                        <DropdownMenuItem
                          onSelect={() => void act(c, { method: 'PATCH', body: { default: true } }, `"${c.label}" is now the default.`)}
                        >
                          Make default
                        </DropdownMenuItem>
                      )}
                      {c.enabled ? (
                        <DropdownMenuItem
                          disabled={c.default}
                          title={c.default ? 'Make another connection the default first' : undefined}
                          onSelect={() => void act(c, { method: 'PATCH', body: { enabled: false } }, `"${c.label}" is disabled.`)}
                        >
                          Disable
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem onSelect={() => void act(c, { method: 'PATCH', body: { enabled: true } }, `"${c.label}" is enabled.`)}>
                          Enable
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={c.default && listed.connections.length > 1}
                        onSelect={() => setDeleting(c)}
                      >
                        Delete…
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {deleting && (
        <DeleteDatabaseDialog
          connection={deleting}
          onCancel={() => setDeleting(null)}
          onConfirm={({ deleteSecrets }) => {
            const c = deleting;
            setDeleting(null);
            void act(c, { method: 'DELETE', deleteSecrets }, `"${c.label}" is deleted.`);
          }}
        />
      )}
    </div>
  );
}
