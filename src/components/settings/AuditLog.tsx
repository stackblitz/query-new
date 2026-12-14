'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EXPORT_TITLE, exportUrl, formatLogDate, useAdminLogList } from './useAdminLogList';

// Settings → Admin → Audit log, over /api/admin/audit-events: the org's
// privileged actions, newest first.

interface AuditEventRow {
  id: string;
  createdAt: string;
  actorEmail: string;
  action: string;
  target: string | null;
  metadata: Record<string, unknown> | null;
}

const EMPTY = { actor: '', action: '', from: '', to: '' };

/** `initialAction` pre-applies the action filter, e.g. support.start from a support-access notification. */
export function AuditLog({ initialAction = '' }: { initialAction?: string }) {
  const [draft, setDraft] = useState({ ...EMPTY, action: initialAction });
  const [filters, setFilters] = useState({ ...EMPTY, action: initialAction });
  const { items, loading, error, hasMore, loadMore } = useAdminLogList<AuditEventRow>('/api/admin/audit-events', filters);

  const field = (key: keyof typeof EMPTY) => ({
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [key]: e.target.value })),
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
        <Input aria-label="Actor email" placeholder="Actor email" className="w-48" {...field('actor')} />
        <Input aria-label="Action" placeholder="Action, e.g. user.add" className="w-48" {...field('action')} />
        <Input aria-label="From" type="date" className="w-40" {...field('from')} />
        <Input aria-label="To" type="date" className="w-40" {...field('to')} />
        <Button type="submit" variant="outline" size="sm">
          Filter
        </Button>
        {/* The applied filters, not the draft: it exports the rows the list shows. */}
        <Button asChild variant="outline" size="sm">
          <a href={exportUrl('/api/admin/audit-events/export', filters)} download title={EXPORT_TITLE}>
            Export CSV
          </a>
        </Button>
      </form>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!error && !loading && items.length === 0 && <p className="text-sm text-muted-foreground">No audit events.</p>}

      {items.length > 0 && (
        <ul className="divide-y rounded-md border">
          {items.map((event) => (
            <li key={event.id} className="space-y-1 p-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{event.action}</code>
                <span className="text-xs text-muted-foreground">{formatLogDate(event.createdAt)}</span>
              </div>
              <p className="break-all">
                <span className="font-medium">{event.actorEmail}</span>
                {event.target && <span className="text-muted-foreground"> → {event.target}</span>}
              </p>
              {event.metadata && Object.keys(event.metadata).length > 0 && (
                <pre className="overflow-x-auto whitespace-pre-wrap break-all text-xs text-muted-foreground">{JSON.stringify(event.metadata)}</pre>
              )}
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
