'use client';

import { Database, Snowflake } from 'lucide-react';
import { useOrgConnections } from '@/hooks/useOrgConnections';
import { cn } from '@/lib/utils';

interface ConnectionBadgeProps {
  /** The connection the SQL ran (or runs) on; none: nothing to show. */
  connectionId?: string | null;
  className?: string;
  /** Show the engine after the label, e.g. "Finance (Snowflake)". */
  withEngine?: boolean;
  /** A saved query names where it runs, not where it ran. */
  verb?: 'Ran on' | 'Runs on';
}

/**
 * The database behind a query (W.11): the engine's icon and the
 * connection's label. Only in an org with two or more enabled connections; with
 * one, or none recorded, or while the list loads or can't be read, it renders
 * nothing, so a single-connection org sees no change. A connection the list
 * doesn't have (disabled or removed since) shows its id. Query history, which
 * names disabled and removed connections too, draws ConnectionChip from its own
 * list.
 */
export function ConnectionBadge({ connectionId, ...rest }: ConnectionBadgeProps) {
  // Split so a query with no connection never asks for the list.
  if (!connectionId) return null;
  return <NamedConnectionBadge connectionId={connectionId} {...rest} />;
}

function NamedConnectionBadge({ connectionId, className, withEngine, verb = 'Ran on' }: ConnectionBadgeProps & { connectionId: string }) {
  const connections = useOrgConnections();
  if (!connections || connections.length < 2) return null;
  const connection = connections.find((c) => c.id === connectionId);
  const label = connection ? (withEngine ? `${connection.label} (${connection.engine})` : connection.label) : connectionId;
  const title = connection ? `${verb} ${connection.label} (${connection.engine})` : `${verb} the connection "${connectionId}", not enabled in this org`;
  return <ConnectionChip connectionId={connectionId} type={connection?.type} label={label} title={title} className={className} />;
}

interface ConnectionChipProps {
  connectionId: string;
  /** The engine's type, e.g. `snowflake`, for the icon; unknown: a generic database. */
  type?: string;
  label: string;
  title: string;
  className?: string;
}

/** The badge as drawn, whatever list named the connection. */
export function ConnectionChip({ connectionId, type, label, title, className }: ConnectionChipProps) {
  const Icon = type === 'snowflake' ? Snowflake : Database;
  return (
    <span
      title={title}
      data-connection-id={connectionId}
      className={cn(
        'inline-flex min-w-0 max-w-[12rem] shrink-0 items-center gap-1 rounded-md border bg-muted/40 px-1.5 py-px text-[11px] font-medium leading-4 text-muted-foreground',
        className,
      )}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </span>
  );
}
