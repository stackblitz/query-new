'use client';

import { useId, useState } from 'react';
import { Input } from '@/components/ui/input';
import { searchEngines } from '@/lib/warehouse/engine-search';
import type { ConnectionType } from '@/lib/warehouse/settings';

/**
 * The engines this build connects to, as a grid with a search that also
 * matches what runs on each engine (Supabase → PostgreSQL, PlanetScale →
 * MySQL; ENGINE_ALIASES). `renderEngine` draws one engine: a link or a button.
 */
export function EngineSearch({ renderEngine }: { renderEngine: (type: ConnectionType, alias?: string) => React.ReactNode }) {
  const uid = useId();
  const [query, setQuery] = useState('');
  const matches = searchEngines(query);
  return (
    <div className="space-y-3">
      <Input
        id={`${uid}-search`}
        type="search"
        aria-label="Search engines"
        className="max-w-sm"
        placeholder="Search, e.g. Supabase or Excel"
        autoComplete="off"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {matches.length === 0 ? (
        <p className="text-sm text-muted-foreground">No engine matches &ldquo;{query.trim()}&rdquo;.</p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" aria-label="Engines">
          {matches.map(({ type, alias }) => (
            <li key={type}>{renderEngine(type, alias ?? (type === 'spreadsheet' ? 'CSV or Excel' : undefined))}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** "Supabase" under the engine it matched: why the search found it. */
export function EngineAlias({ alias }: { alias?: string }) {
  if (!alias) return null;
  return <span className="text-xs font-normal text-muted-foreground">{alias}</span>;
}
