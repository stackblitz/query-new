'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, Upload, Wand2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useOrgConnections } from '@/hooks/useOrgConnections';
import type { DraftAnnotations, DraftFiles, DraftInputs, DraftKind, DraftStatus } from '@/lib/onboarding/types';
import { DismissedProposals } from './DismissedProposals';
import { OrgConfigReview } from './OrgConfigReview';
import { RefreshReview } from './RefreshReview';
import { startDraft } from './start-draft';
import { formatDateTime } from '@/lib/format-date';

// Settings → Onboarding: start a draft of the org config from the warehouse
// metadata and read the result; a ready one is then reviewed and saved
// through OrgConfigReview. A refresh draft proposes only what the
// stored config lacks, reviewed through RefreshReview.

interface Draft {
  id: string;
  kind: DraftKind;
  status: DraftStatus;
  progress: string | null;
  error: string | null;
  createdAt: string;
  createdBy: string;
  files: DraftFiles | null;
  annotations: DraftAnnotations | null;
  source: DraftInputs | null;
}

export const POLL_MS = 2_000;

const FILES: { key: keyof DraftFiles; name: string }[] = [
  { key: 'orgYaml', name: 'org.yaml' },
  { key: 'semanticYaml', name: 'semantic.yaml' },
  { key: 'knowledgeMd', name: 'knowledge.md' },
];

/** Where a finished draft's dbt manifest came from, for its status line. */
function manifestNote(source: DraftInputs | null): string | null {
  const manifest = source?.manifest;
  if (!manifest) return source ? 'No dbt manifest was read.' : null;
  return manifest.from === 'upload' ? `dbt manifest: ${manifest.name} (uploaded, not kept)` : `dbt manifest: ${manifest.path} in the dbt repo`;
}

async function fetchDraft(id: string): Promise<Draft> {
  const res = await fetch(`/api/admin/onboarding/drafts/${id}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'Could not load the draft');
  return data.draft;
}

export function OrgConfigDrafter({ guided = false }: { guided?: boolean } = {}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [starting, setStarting] = useState<DraftKind | 'upload' | null>(null);
  // Bumped when a refresh is saved, so the dismissed list re-reads what it remembered.
  const [dismissedKey, setDismissedKey] = useState(0);
  // Bumped when a dismissal is brought back: that saves a version, so an open review is stale. It
  // reloads in place, keeping what the admin chose there.
  const [reviewKey, setReviewKey] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/onboarding/drafts');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load the drafts');
      const latest = data.drafts?.[0];
      setDraft(latest ? await fetchDraft(latest.id) : null);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load the drafts');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Follow a running draft until it settles.
  const runningId = draft?.status === 'running' ? draft.id : null;
  useEffect(() => {
    if (!runningId) return;
    const timer = setTimeout(async () => {
      try {
        setDraft(await fetchDraft(runningId));
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : 'Could not load the draft');
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [runningId, draft]);

  const start = async (kind: DraftKind | 'upload', file?: File) => {
    setStarting(kind);
    try {
      const res = await startDraft(kind === 'upload' ? 'refresh' : kind, file);
      const data = await res.json();
      if (res.ok || (res.status === 409 && data.id)) {
        if (!res.ok) toast.info('A draft is already running; showing it.');
        setDraft(await fetchDraft(data.id));
      } else {
        toast.error(data.error ?? 'Could not start a draft');
      }
    } catch {
      toast.error('Could not start a draft');
    } finally {
      setStarting(null);
    }
  };
  const running = starting !== null || draft?.status === 'running';
  const refresh = draft?.kind === 'refresh';

  const guesses = draft?.annotations?.items.filter((a) => a.confidence === 'guess') ?? [];
  // A draft reads the default connection; with two or more, the copy names it.
  const connections = useOrgConnections();
  const severalConnections = (connections?.length ?? 0) >= 2;
  const defaultConnection = severalConnections ? connections?.find((c) => c.default) : undefined;

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        {guided ? (
          <p className="text-sm text-muted-foreground">
            Create a draft, review the descriptions and apply them if they look right. Nothing changes until you apply it. You can also skip this step.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {defaultConnection ? (
                <>Reads the schemas, tables, comments and semantic views of the default connection, {defaultConnection.label}</>
              ) : (
                <>Reads {severalConnections ? 'the default database' : 'the warehouse'}&apos;s schemas, tables, comments and semantic views</>
              )}{' '}
              (and the dbt manifest, when the dbt integration is set up) and drafts org.yaml&apos;s catalog, semantic.yaml and knowledge.md. The live config is not changed.
            </p>
            <p className="text-sm text-muted-foreground">
              Once a config is saved, Check for new tables re-reads them and proposes only what the config lacks: new cubes, dimensions,
              metrics, routing rules and catalog entries, and changed descriptions.
            </p>
          </>
        )}
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void start('onboarding')} disabled={running}>
            {starting === 'onboarding' || (draft?.status === 'running' && !refresh) ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
            {guided ? 'Draft table descriptions' : 'Draft from warehouse'}
          </Button>
          {!guided && (
            <>
              <Button variant="outline" onClick={() => void start('refresh')} disabled={running}>
                {starting === 'refresh' || (draft?.status === 'running' && refresh) ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                Check for new tables
              </Button>
              <Button variant="outline" onClick={() => fileInput.current?.click()} disabled={running}>
                {starting === 'upload' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                Upload dbt manifest
              </Button>
              <input
                ref={fileInput}
                type="file"
                accept=".json,.gz,application/json,application/gzip"
                className="hidden"
                data-testid="manifest-file"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void start('upload', file);
                }}
              />
            </>
          )}
        </div>
        {!guided && (
          <p className="text-xs text-muted-foreground">
            Upload dbt manifest: drafts from a manifest.json (or .json.gz, up to 50 MB) instead of the dbt repo&apos;s, for its model, column and
            metric descriptions. A refresh once a config is saved. It is read once and not stored.
          </p>
        )}
      </div>

      {loadError && <p className="text-sm text-destructive">{loadError}</p>}

      <DismissedProposals
        key={dismissedKey}
        onChanged={() => {
          setReviewKey((k) => k + 1);
          void load();
        }}
      />

      {draft && (
        <div className="space-y-4">
          <p className="text-sm" data-testid="draft-status">
            {refresh ? 'Refresh' : 'Draft'} started {formatDateTime(draft.createdAt)} by {draft.createdBy}:{' '}
            {draft.status === 'running' ? (draft.progress ?? 'Running') : draft.status}
          </p>
          {!guided && manifestNote(draft.source) && <p className="text-xs text-muted-foreground" data-testid="draft-source">{manifestNote(draft.source)}</p>}
          {draft.status === 'failed' && draft.error && <p className="text-sm text-destructive">{draft.error}</p>}

          {draft.annotations && draft.annotations.notes.length > 0 && (
            <section className="space-y-1">
              <h3 className="text-sm font-semibold">Notes</h3>
              <ul className="list-disc pl-5 text-sm text-muted-foreground">
                {draft.annotations.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </section>
          )}

          {guesses.length > 0 && (
            <section className="space-y-1">
              <h3 className="text-sm font-semibold">Needs confirmation ({guesses.length})</h3>
              <ul className="list-disc pl-5 text-sm text-muted-foreground">
                {guesses.map((a) => (
                  <li key={`${a.file}:${a.path.join('.')}`}>
                    <code>
                      {a.file} {a.path.join('.')}
                    </code>{' '}
                    ({a.source}){a.note ? `: ${a.note}` : ''}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {draft.annotations && draft.annotations.dropped.length > 0 && (
            <section className="space-y-1">
              <h3 className="text-sm font-semibold">Left out ({draft.annotations.dropped.length})</h3>
              <ul className="list-disc pl-5 text-sm text-muted-foreground">
                {draft.annotations.dropped.map((d, i) => (
                  <li key={i}>
                    <code>
                      {d.file} {d.item}
                    </code>
                    : {d.reason}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {draft.files &&
            !guided &&
            !refresh &&
            FILES.map(({ key, name }) => (
              <section key={key} className="space-y-1">
                <h3 className="text-sm font-semibold">{name}</h3>
                <pre className="max-h-[32rem] overflow-auto rounded-md border bg-muted/40 p-3 text-xs">{draft.files![key] || '(empty)'}</pre>
              </section>
            ))}

          {draft.status === 'ready' &&
            (refresh ? (
              <RefreshReview
                key={draft.id}
                draftId={draft.id}
                reloadKey={reviewKey}
                onApplied={() => {
                  setDismissedKey((k) => k + 1);
                  void load();
                }}
              />
            ) : (
              <OrgConfigReview key={draft.id} draftId={draft.id} reloadKey={reviewKey} onApplied={() => void load()} />
            ))}
        </div>
      )}
    </div>
  );
}
