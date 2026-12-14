'use client';

import { Fragment } from 'react';
import { ConnectionBadge } from '@/components/sql/ConnectionBadge';
import { useOrgConnections } from '@/hooks/useOrgConnections';
import { cn } from '@/lib/utils';
import type { QuerySource } from '@/types';

/**
 * The Sources line under an answer whose SQL ran on two or more connections
 * (W.11): each connection and how many statements ran there, e.g.
 * "Finance (Snowflake) · 2 queries — Marketing (BigQuery) · 1 query". Drawn
 * from what the run recorded (metadata.query_sources), never from the answer's
 * text. Nothing with fewer than two sources, in an org with fewer than two
 * connections, or while the list loads or can't be read, as ConnectionBadge.
 */
export function AnswerSources({ sources, className }: { sources?: QuerySource[]; className?: string }) {
  if (!sources || sources.length < 2) return null;
  return <SourcesLine sources={sources} className={className} />;
}

function SourcesLine({ sources, className }: { sources: QuerySource[]; className?: string }) {
  const connections = useOrgConnections();
  if (!connections || connections.length < 2) return null;
  return (
    <p aria-label="Sources" className={cn('flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground', className)}>
      <span>Sources:</span>
      {sources.map((s, i) => (
        <Fragment key={s.connection}>
          {i > 0 && <span aria-hidden>—</span>}
          <span className="inline-flex min-w-0 items-center gap-1.5" data-source={s.connection}>
            <ConnectionBadge connectionId={s.connection} withEngine className="max-w-[16rem]" />
            <span>· {s.queries} {s.queries === 1 ? 'query' : 'queries'}</span>
          </span>
        </Fragment>
      ))}
    </p>
  );
}
