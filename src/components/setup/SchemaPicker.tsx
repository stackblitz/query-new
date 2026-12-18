'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';
import type { SetupSchema } from '@/app/api/admin/setup/schemas/route';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { starterQuestionsFrom } from '@/lib/setup/steps';
import { StepQuestion } from './parts';

interface Listed {
  version: number;
  connection: { id: string; label: string; type: string };
  schemas: SetupSchema[];
  picked: string[];
  pickedDatabase: string | null;
}

const keyOf = (s: Pick<SetupSchema, 'name' | 'catalog'>) => (s.catalog ? `${s.catalog}.${s.name}` : s.name);

async function fetchSchemas(): Promise<Listed | { error: string }> {
  try {
    const res = await fetch('/api/admin/setup/schemas', { method: 'POST' });
    const data = await res.json();
    return res.ok ? data : { error: data.error ?? 'Could not list the schemas' };
  } catch {
    return { error: 'Could not list the schemas' };
  }
}

/**
 * Step 2's "Which schemas hold your reporting tables?" over
 * /api/admin/setup/schemas: the default connection's schemas with their
 * tables, the drafter's advice on each, saved as the answer surface. The
 * first questions of step 6 come from the picked schemas' tables and are
 * saved with them as the org's starter questions, unless it has some.
 */
export function SchemaPicker({ onSaved }: { onSaved: () => void }) {
  const [listed, setListed] = useState<Listed | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  const apply = useCallback((got: Listed | { error: string }) => {
    if ('error' in got) {
      setProblem(got.error);
      return;
    }
    setListed(got);
    setProblem(null);
    // What is saved, else the recommended ones: a starting point, never saved unseen.
    const start = got.picked.length > 0 ? got.schemas.filter((s) => got.picked.includes(s.name) && (!s.catalog || s.catalog === got.pickedDatabase)) : got.schemas.filter((s) => s.advice === 'recommended');
    setPicked(new Set(start.map(keyOf)));
  }, []);

  useEffect(() => {
    // State is set in the callback only, once the request answers.
    void fetchSchemas().then(apply);
  }, [apply]);

  const retry = () => {
    setProblem(null);
    void fetchSchemas().then(apply);
  };

  const toggle = (key: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const save = async () => {
    if (!listed) return;
    const chosen = listed.schemas.filter((s) => picked.has(keyOf(s)));
    const catalogs = [...new Set(chosen.flatMap((s) => (s.catalog ? [s.catalog] : [])))];
    if (catalogs.length > 1) {
      setProblem(`Pick schemas from one database: the agent answers from one (these are in ${catalogs.join(', ')}).`);
      return;
    }
    setSaving(true);
    setProblem(null);
    try {
      const res = await fetch('/api/admin/setup/schemas', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: listed.version,
          schemas: chosen.map((s) => s.name),
          ...(catalogs.length === 1 && { catalog: catalogs[0] }),
          starterQuestions: starterQuestionsFrom(chosen),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const issues: { path: string; message: string }[] = data.issues ?? [];
        setProblem([data.error ?? 'Could not save', ...issues.map((i) => `${i.path}: ${i.message}`)].join(' · '));
        return;
      }
      toast.success('Reporting schemas saved');
      onSaved();
    } catch {
      setProblem('Could not save');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <StepQuestion
        title="Which schemas hold your reporting tables?"
        why="the agent answers from these first, so its numbers match your reports rather than raw data."
        recommended="analytics or marts schemas. Raw and staging schemas hold data before it is cleaned and modeled."
      />
      {problem && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-destructive">
            {problem}
          </p>
          {!listed && (
            <Button variant="outline" size="sm" onClick={retry}>
              Retry
            </Button>
          )}
        </div>
      )}
      {!listed && !problem && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Reading your database&apos;s schemas: names only, no rows.
        </p>
      )}
      {listed &&
        (listed.schemas.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {listed.connection.label} lists no tables. Check the schemas its connection reads under Settings → Databases.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">Schemas found in {listed.connection.label}:</p>
            <ul aria-label="Schemas" className="divide-y rounded-md border">
              {listed.schemas.map((schema) => {
                const key = keyOf(schema);
                return (
                  <li key={key} className="space-y-1 p-3 text-sm">
                    <label className="flex flex-wrap items-center gap-2">
                      <input type="checkbox" checked={picked.has(key)} onChange={() => toggle(key)} />
                      <code>{key}</code>
                      <span className="text-muted-foreground">
                        · {schema.tables.length.toLocaleString('en-US')} {schema.tables.length === 1 ? 'table' : 'tables'}
                      </span>
                      {schema.advice === 'recommended' && <Badge variant="secondary">Recommended</Badge>}
                    </label>
                    {schema.advice === 'raw' && (
                      <p className="flex items-center gap-1 pl-6 text-xs text-amber-700 dark:text-amber-500">
                        <AlertTriangle className="h-3 w-3" aria-hidden />
                        Raw, staging or sandbox data by its name: answers from it may not match your reports.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
            <Button onClick={() => void save()} disabled={saving || picked.size === 0}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Save schemas
            </Button>
          </>
        ))}
    </>
  );
}
