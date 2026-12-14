'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';
import { ConnectionEditor } from './ConnectionEditor';
import { DeleteDatabaseDialog, fetchImpact, impactSummary, type ConnectionImpact } from './DeleteDatabaseDialog';

// Settings → Databases → a connection's edit page (W.10): the form,
// then its data, usage and a danger zone, each a tab. The form stays mounted
// behind the others (a typed secret lives in an uncontrolled input); the
// others load when opened, since Refresh signs in to the database. The form
// saves on the version a Danger zone enable/disable made (versionBump).

interface Saved {
  version: number;
  connection: { id: string; label: string; default: boolean; enabled: boolean };
  state: { lastSchemaRefresh: { at: string; ok: boolean; error: string | null; tableCount?: number | null } | null } | null;
}

async function fetchSaved(id: string): Promise<Saved | { error: string }> {
  try {
    const res = await fetch(`/api/admin/databases/${encodeURIComponent(id)}`);
    const data = await res.json();
    return res.ok ? data : { error: data.error ?? 'Could not load the connection' };
  } catch {
    return { error: 'Could not load the connection' };
  }
}

const when = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function LoadFailed({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-destructive">
        {message}
      </p>
      <Button variant="outline" size="sm" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

interface RefreshedSchema {
  name: string;
  catalog?: string;
  tables: { name: string; kind: string; description: string | null }[];
}

/** The Data tab: the last schema refresh, and Refresh, which lists the tables the connection answers from. */
export function DatabaseData({ connectionId }: { connectionId: string }) {
  const [saved, setSaved] = useState<Saved | { error: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [schemas, setSchemas] = useState<RefreshedSchema[] | null>(null);

  const load = useCallback(() => fetchSaved(connectionId).then(setSaved), [connectionId]);
  useEffect(() => {
    // State is set in the callback only, once the request answers.
    void fetchSaved(connectionId).then(setSaved);
  }, [connectionId]);

  const refresh = async () => {
    setRefreshing(true);
    setProblem(null);
    try {
      const res = await fetch(`/api/admin/databases/${encodeURIComponent(connectionId)}/refresh`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok) setSchemas(data.schemas);
      else setProblem(data.error ?? 'Could not refresh');
      // Recorded either way (a failure too): the last refresh line follows.
      await load();
    } catch {
      setProblem('Could not refresh');
    } finally {
      setRefreshing(false);
    }
  };

  if (!saved) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if ('error' in saved) return <LoadFailed message={saved.error} retry={() => void load()} />;
  const last = saved.state?.lastSchemaRefresh;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {saved.state === null
            ? "The last refresh isn't known."
            : !last
              ? 'Not refreshed since its settings last changed.'
              : last.ok
                ? `Last refreshed ${when(last.at)}${typeof last.tableCount === 'number' ? `: ${plural(last.tableCount, 'table', 'tables')}` : ''}.`
                : `Last refresh failed ${when(last.at)}${last.error ? `: ${last.error}` : '.'}`}
        </p>
        <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={refreshing}>
          {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          Refresh
        </Button>
      </div>
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {schemas === null ? (
        <p className="text-sm text-muted-foreground">Refresh lists the tables the agent can answer from here. It signs in to the database and reads names and comments, no rows.</p>
      ) : schemas.length === 0 ? (
        <p className="text-sm text-muted-foreground">No tables in the schemas this connection answers from. Check its schemas under Connection.</p>
      ) : (
        <ul className="divide-y rounded-md border" aria-label="Schemas">
          {schemas.map((schema) => {
            const name = schema.catalog ? `${schema.catalog}.${schema.name}` : schema.name;
            const described = schema.tables.filter((t) => t.description).length;
            return (
              <li key={name} className="p-3 text-sm">
                <details>
                  <summary className="cursor-pointer">
                    <code>{name}</code>{' '}
                    <span className="text-muted-foreground">
                      · {plural(schema.tables.length, 'table', 'tables')}, {described.toLocaleString('en-US')} described
                    </span>
                  </summary>
                  <ul className="mt-2 space-y-1 pl-4" aria-label={`Tables in ${name}`}>
                    {schema.tables.map((t) => (
                      <li key={t.name}>
                        <code>{t.name}</code>
                        {t.kind !== 'TABLE' && <span className="text-xs text-muted-foreground"> {t.kind.toLowerCase().replace('_', ' ')}</span>}
                        {t.description && <span className="text-muted-foreground"> · {t.description}</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

interface Usage {
  queries: number;
  failed: number;
  durationMs: number;
}

/** The Usage tab: queries, failures and query time over 7 and 30 days (W.12). */
export function DatabaseUsage({ connectionId }: { connectionId: string }) {
  const [usage, setUsage] = useState<{ last7d: Usage; last30d: Usage } | { error: string } | null>(null);
  const load = useCallback(
    () =>
      fetch(`/api/admin/databases/${encodeURIComponent(connectionId)}/usage`)
        .then(async (res) => {
          const data = await res.json();
          return res.ok ? data : { error: data.error ?? 'Could not load the usage' };
        })
        .catch(() => ({ error: 'Could not load the usage' })),
    [connectionId],
  );
  useEffect(() => {
    // State is set in the callback only, once the request answers.
    void load().then(setUsage);
  }, [load]);

  if (!usage) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if ('error' in usage) return <LoadFailed message={usage.error} retry={() => void load().then(setUsage)} />;
  const rows: [string, Usage][] = [
    ['Last 7 days', usage.last7d],
    ['Last 30 days', usage.last30d],
  ];
  return (
    <div className="space-y-3">
      <table className="w-full text-sm" aria-label="Usage">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="py-1 font-normal">Period</th>
            <th className="py-1 font-normal">Queries</th>
            <th className="py-1 font-normal">Failed</th>
            <th className="py-1 font-normal">Query time</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([period, u]) => (
            <tr key={period} className="border-t">
              <th scope="row" className="py-1 text-left font-medium">
                {period}
              </th>
              <td className="py-1">{u.queries.toLocaleString('en-US')}</td>
              <td className="py-1">{u.failed.toLocaleString('en-US')}</td>
              <td className="py-1">{(u.durationMs / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-muted-foreground">Bytes scanned and per-connection caps aren&apos;t tracked yet.</p>
    </div>
  );
}

/** The Danger zone: what depends on the connection (W.8), Disable or Enable, and Delete. */
export function DatabaseDangerZone({ connectionId, onSaved }: { connectionId: string; onSaved?: (from: number, to: number) => void }) {
  const router = useRouter();
  const [saved, setSaved] = useState<Saved | { error: string } | null>(null);
  const [impact, setImpact] = useState<ConnectionImpact | null | 'loading'>('loading');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(() => fetchSaved(connectionId).then(setSaved), [connectionId]);
  useEffect(() => {
    // State is set in the callbacks only, once the requests answer.
    void fetchSaved(connectionId).then(setSaved);
    void fetchImpact(connectionId).then(setImpact);
  }, [connectionId]);

  const send = async (method: 'PATCH' | 'DELETE', options: { enabled?: boolean; deleteSecrets?: boolean }) => {
    if (!saved || 'error' in saved) return;
    const { version, connection } = saved;
    setBusy(true);
    setProblem(null);
    try {
      const url = `/api/admin/databases/${encodeURIComponent(connectionId)}`;
      const res =
        method === 'DELETE'
          ? await fetch(`${url}?expectedVersion=${version}${options.deleteSecrets ? '&deleteSecrets=1' : ''}`, { method })
          : await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedVersion: version, enabled: options.enabled }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setProblem(data.error ?? 'Could not save');
        return;
      }
      if (method === 'DELETE') {
        const secrets: string[] = data.deletedSecrets ?? [];
        toast.success(`"${connection.label}" is deleted.${secrets.length > 0 ? ` Deleted its secrets ${secrets.join(', ')}.` : ''}`);
        router.push(DATABASES_SETTINGS_PATH);
        return;
      }
      toast.success(`"${connection.label}" is ${options.enabled ? 'enabled' : 'disabled'}.`);
      if (typeof data.version === 'number') onSaved?.(version, data.version);
      await load();
    } catch {
      setProblem('Could not save');
    } finally {
      setBusy(false);
    }
  };

  if (!saved) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if ('error' in saved) return <LoadFailed message={saved.error} retry={() => void load()} />;
  const { connection } = saved;
  const summary = impact && impact !== 'loading' ? impactSummary(impact) : null;

  return (
    <div className="space-y-4 text-sm">
      <section className="space-y-1" aria-label="What depends on it">
        <p className="font-medium">What depends on it</p>
        <p className="text-muted-foreground">
          {impact === 'loading' ? 'Checking…' : impact === null ? "Couldn't check what uses it." : (summary ?? 'Nothing saved runs on it.')}
        </p>
      </section>
      {problem && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      <div className="flex flex-wrap items-start gap-3 rounded-md border border-destructive/50 p-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">{connection.enabled ? 'Disable' : 'Enable'}</p>
          <p className="text-muted-foreground">
            {connection.enabled
              ? connection.default
                ? "The default connection can't be disabled. Make another connection the default first."
                : 'The agent stops querying it, and its saved SQL fails until it is enabled again. Nothing is deleted.'
              : 'The agent can query it again.'}
          </p>
        </div>
        <Button variant="outline" size="sm" disabled={busy || (connection.enabled && connection.default)} onClick={() => void send('PATCH', { enabled: !connection.enabled })}>
          {connection.enabled ? 'Disable' : 'Enable'}
        </Button>
      </div>
      <div className="flex flex-wrap items-start gap-3 rounded-md border border-destructive/50 p-3">
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">Delete</p>
          <p className="text-muted-foreground">Removes it from the org config. You can delete the secrets saved for it too.</p>
        </div>
        <Button variant="destructive" size="sm" disabled={busy} onClick={() => setDeleting(true)}>
          Delete…
        </Button>
      </div>
      {deleting && (
        <DeleteDatabaseDialog
          connection={connection}
          onCancel={() => setDeleting(false)}
          onConfirm={({ deleteSecrets }) => {
            setDeleting(false);
            void send('DELETE', { deleteSecrets });
          }}
        />
      )}
    </div>
  );
}

const TABS = [
  { id: 'connection', label: 'Connection' },
  { id: 'data', label: 'Data' },
  { id: 'usage', label: 'Usage' },
  { id: 'danger', label: 'Danger zone' },
] as const;

/** The edit page: Connection (the form), Data, Usage and Danger zone. */
export function DatabaseTabs({ connectionId }: { connectionId: string }) {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('connection');
  const [versionBump, setVersionBump] = useState<{ from: number; to: number } | null>(null);
  // Chained, so a second toggle still lands on the version the form loaded.
  const bump = useCallback((from: number, to: number) => setVersionBump((b) => (b && b.to === from ? { from: b.from, to } : { from, to })), []);
  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
      <TabsList aria-label="Database">
        {TABS.map((t) => (
          <TabsTrigger key={t.id} value={t.id}>
            {t.label}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="connection" forceMount className="data-[state=inactive]:hidden">
        <ConnectionEditor connectionId={connectionId} versionBump={versionBump} />
      </TabsContent>
      <TabsContent value="data">
        <DatabaseData connectionId={connectionId} />
      </TabsContent>
      <TabsContent value="usage">
        <DatabaseUsage connectionId={connectionId} />
      </TabsContent>
      <TabsContent value="danger">
        <DatabaseDangerZone connectionId={connectionId} onSaved={bump} />
      </TabsContent>
    </Tabs>
  );
}
