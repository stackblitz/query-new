'use client';

import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ConfigFileReview, type Conflict, type SaveProblem } from '@/components/settings/ConfigFileReview';
import { useOrgConnections } from '@/hooks/useOrgConnections';
import type { KpiCandidate } from '@/lib/evals/answer-kpis';
import {
  buildDraftCase,
  caseToYaml,
  checkNewCase,
  defaultChoices,
  existingCaseIds,
  type ChatEvalDraft,
  type DraftChoices,
  type KpiChoice,
} from '@/lib/evals/case-draft';
import { saveCompanyFirst } from '@/lib/org-config/first-version';
import type { SqlDialect } from '@/lib/warehouse/types';

// "Save as eval" on an answer in chat (admins only): the answer as a
// draft evals.yaml case, its YAML editable and checked live against the
// stored file, then saved through the Config files review like any edit of
// evals.yaml. Loaded on demand: it brings the case schema and its SQL parser.

const FILE = 'evals.yaml';

interface Loaded {
  draft: ChatEvalDraft;
  /** evals.yaml in the version the case is added to. */
  file: { version: number; content: string };
  packManaged: boolean;
  maxChars: number;
  /** The dialect of each org connection, by id: what the save checks a KPI's referenceSql in. */
  connectionDialects: Record<string, SqlDialect>;
}

async function load(messageId: string): Promise<Loaded> {
  const [draftRes, filesRes] = await Promise.all([
    fetch(`/api/admin/evals/draft?messageId=${encodeURIComponent(messageId)}`),
    fetch('/api/admin/org-config/files'),
  ]);
  const draft = await draftRes.json().catch(() => ({}));
  if (!draftRes.ok) throw new Error(draft.error ?? 'Could not read this answer');
  const files = await filesRes.json().catch(() => ({}));
  if (!filesRes.ok) throw new Error(files.error ?? 'Could not load evals.yaml');
  if (files.version === null) throw new Error(saveCompanyFirst('save answers as eval cases'));
  if (files.newerSchema) throw new Error(`Org config version ${files.version} was saved by a newer version of the app. Add the case there.`);
  const { connectionDialects = {}, ...rest } = draft;
  return {
    draft: rest,
    file: { version: files.version, content: files.files?.[FILE] ?? '' },
    packManaged: files.packManaged === true,
    maxChars: files.maxChars?.[FILE],
    connectionDialects,
  };
}

interface SaveAsEvalDialogProps {
  /** The saved id of the assistant message. */
  messageId: string;
  onClose: () => void;
}

export function SaveAsEvalDialog({ messageId, onClose }: SaveAsEvalDialogProps) {
  const [state, setState] = useState<{ loaded: Loaded } | { error: string } | null>(null);

  useEffect(() => {
    let live = true;
    load(messageId).then(
      (loaded) => live && setState({ loaded }),
      (err) => live && setState({ error: err instanceof Error ? err.message : 'Could not read this answer' }),
    );
    return () => {
      live = false;
    };
  }, [messageId]);

  if (state && 'loaded' in state) return <DraftEditor loaded={state.loaded} onClose={onClose} />;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save as eval case</DialogTitle>
          <DialogDescription>Turns this answer into a case in {FILE}.</DialogDescription>
        </DialogHeader>
        {state ? (
          <p role="alert" className="text-sm text-destructive">
            {state.error}
          </p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Reading the answer…
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DraftEditor({ loaded, onClose }: { loaded: Loaded; onClose: () => void }) {
  const { draft, packManaged, maxChars, connectionDialects } = loaded;
  // run_sql may query any of two or more: "the warehouse" names none of them.
  const connections = useOrgConnections();
  const severalConnections = (connections?.length ?? 0) >= 2;
  const [file, setFile] = useState(loaded.file);
  const [choices, setChoices] = useState<DraftChoices>(() => defaultChoices(draft, existingCaseIds(loaded.file.content)));
  // The YAML follows the choices until the admin edits it by hand.
  const [edited, setEdited] = useState<string | null>(null);
  const generated = useMemo(() => caseToYaml(buildDraftCase(draft, choices)), [draft, choices]);
  const caseText = edited ?? generated;
  const deferredCase = useDeferredValue(caseText);
  const check = useMemo(
    () => checkNewCase(file.content, deferredCase, maxChars, connectionDialects),
    [file.content, deferredCase, maxChars, connectionDialects],
  );
  const checking = deferredCase !== caseText;

  const [reviewOpen, setReviewOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);

  const setKpi = (key: string, change: Partial<KpiChoice>) => setChoices((c) => ({ ...c, kpis: { ...c.kpis, [key]: { ...c.kpis[key], ...change } } }));

  const save = async ({ note }: { note: string }) => {
    if (check.text === null) return;
    setSaving(true);
    setProblem(null);
    try {
      const res = await fetch(`/api/admin/org-config/files/${encodeURIComponent(FILE)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: check.text, expectedVersion: file.version, note: note.trim() || 'Added an eval case from a chat answer' }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        toast.success(`Saved to ${FILE} as org config version ${data.version}`);
        onClose();
        return;
      }
      if (res.status === 409 && data.reason === 'conflict') {
        setConflict({ version: data.version, createdBy: data.createdBy ?? null, theirs: data.theirs ?? '' });
        return;
      }
      setProblem({ message: data.error ?? 'Could not save', issues: data.issues ?? [] });
    } catch {
      setProblem({ message: 'Could not save', issues: [] });
    } finally {
      setSaving(false);
    }
  };

  const keepMine = () => {
    if (!conflict) return;
    // The case is added to their file instead: the review shows (and the check runs on) that.
    setFile({ version: conflict.version, content: conflict.theirs });
    setConflict(null);
    setProblem(null);
  };

  const blocking = check.text === null ? 1 : check.issues.length;

  return (
    <>
      <Dialog open={!reviewOpen} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Save as eval case</DialogTitle>
            <DialogDescription>
              Adds a case to {FILE}. An eval run asks the question again and checks the new answer against what you keep here; the agent is
              never shown the expectations.
            </DialogDescription>
          </DialogHeader>

          <section className="space-y-2">
            <h3 className="text-sm font-medium">Question</h3>
            <p className="whitespace-pre-wrap rounded-md border bg-muted/40 p-2 text-sm">{draft.question}</p>
            {draft.steers > 0 && (
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Ends with the {draft.steers === 1 ? 'message' : `${draft.steers} messages`} sent while the run was working: the figures reflect
                {draft.steers === 1 ? ' it' : ' them'}, and an eval run can&apos;t steer, so the case asks them as one question. Check that it reads as
                one in the YAML.
              </p>
            )}
            {draft.history.length > 0 && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={choices.includeHistory}
                  onChange={(e) => setChoices((c) => ({ ...c, includeHistory: e.target.checked }))}
                />
                <span>
                  Include the {draft.history.length === 1 ? 'earlier message' : `${draft.history.length} earlier messages`} of this chat as
                  history, for a question that depends on them
                </span>
              </label>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium">Figures</h3>
            {!draft.resultsKept ? (
              <p className="text-sm text-muted-foreground">
                This run&apos;s query results are no longer kept, so no figures could be matched. Add expect.kpis in the YAML by hand.
              </p>
            ) : draft.kpis.length === 0 ? (
              <p className="text-sm text-muted-foreground">No figure in the answer matches a query result. Add expect.kpis in the YAML by hand if it needs one.</p>
            ) : (
              <>
                <p className="text-xs text-muted-foreground">
                  Each figure the answer shows that matches a cell of a query it ran. Check it against a <strong>fixed value</strong>: today&apos;s
                  number, which goes stale as the data changes (new rows, late data, restatements). Or against its{' '}
                  <strong>reference SQL</strong>: the query that produced it, run again at grade time, so it stays current; it costs a warehouse query
                  per run, and a mistake in that query is graded as right.
                </p>
                <ul className="space-y-3">
                  {draft.kpis.map((k) => (
                    <KpiRow key={k.key} candidate={k} choice={choices.kpis[k.key]} onChange={(change) => setKpi(k.key, change)} />
                  ))}
                </ul>
              </>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium">Other checks</h3>
            {draft.sqlRan && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={choices.mustCallQuery} onChange={(e) => setChoices((c) => ({ ...c, mustCallQuery: e.target.checked }))} />
                The answer must query {severalConnections ? 'a database' : 'the warehouse'} (run_sql)
              </label>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="eval-rubric">Rubric (optional)</Label>
              <Textarea
                id="eval-rubric"
                rows={2}
                value={choices.rubric}
                placeholder="What a good answer does, for the LLM judge. Only graded when the org has an LLM configured."
                onChange={(e) => setChoices((c) => ({ ...c, rubric: e.target.value }))}
              />
            </div>
          </section>

          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="eval-case-yaml">Case YAML</Label>
              {edited !== null ? (
                <Button variant="outline" size="xs" onClick={() => setEdited(null)}>
                  Regenerate from the choices above
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">Follows the choices above until you edit it.</span>
              )}
            </div>
            <Textarea
              id="eval-case-yaml"
              className="min-h-48 font-mono text-xs"
              spellCheck={false}
              value={caseText}
              onChange={(e) => setEdited(e.target.value)}
            />
            <CheckStatus checking={checking} issues={check.issues} />
          </section>

          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              disabled={checking || blocking > 0}
              onClick={() => {
                setProblem(null);
                setReviewOpen(true);
              }}
            >
              Review and save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfigFileReview
        open={reviewOpen}
        file={FILE}
        base={file}
        text={check.text ?? file.content}
        blockingIssues={blocking}
        packManaged={packManaged}
        saving={saving}
        problem={problem}
        conflict={conflict}
        onSave={(options) => void save(options)}
        onKeepMine={keepMine}
        onDiscardMine={onClose}
        onClose={() => {
          setReviewOpen(false);
          setConflict(null);
        }}
      />
    </>
  );
}

function KpiRow({ candidate: k, choice, onChange }: { candidate: KpiCandidate; choice: KpiChoice; onChange: (change: Partial<KpiChoice>) => void }) {
  const radioName = `kpi-source-${k.key}`;
  return (
    <li className="space-y-1.5 rounded-md border p-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <input type="checkbox" aria-label={`Include ${k.column}`} checked={choice.include} onChange={(e) => onChange({ include: e.target.checked })} />
        <Input aria-label={`Name of ${k.column}`} className="h-7 w-48" value={choice.name} onChange={(e) => onChange({ name: e.target.value })} />
        <span className="text-xs text-muted-foreground">
          <code>{k.column}</code> = {k.value.toLocaleString('en-US', { maximumFractionDigits: 6 })} (shown as &ldquo;{k.shown}&rdquo;, query {k.queryIndex + 1})
        </span>
      </div>
      {choice.include && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-6 text-xs">
          <label className="flex items-center gap-1.5">
            <input type="radio" name={radioName} checked={choice.source === 'value'} onChange={() => onChange({ source: 'value' })} />
            Fixed value
          </label>
          <label className="flex items-center gap-1.5" title={k.referenceSqlUnavailable}>
            <input
              type="radio"
              name={radioName}
              disabled={k.referenceSql === null}
              checked={choice.source === 'referenceSql'}
              onChange={() => onChange({ source: 'referenceSql' })}
            />
            Reference SQL{k.referenceSqlUnavailable && <span className="text-muted-foreground"> ({k.referenceSqlUnavailable})</span>}
          </label>
          <label className="flex items-center gap-1.5">
            Tolerance
            <Input
              type="number"
              aria-label={`Tolerance of ${k.column}`}
              className="h-7 w-20"
              min={0}
              max={1}
              step={0.005}
              value={choice.tolerance}
              onChange={(e) => onChange({ tolerance: e.target.value === '' ? 0 : Number(e.target.value) })}
            />
          </label>
        </div>
      )}
      {k.rowCount === 1 && k.gradedFrom !== null && k.gradedFrom !== k.queryIndex && (
        <p className="pl-6 text-xs text-amber-700 dark:text-amber-400">
          Not ticked: query {k.gradedFrom + 1}, run later, also returns one row with {k.column}. The grader reads a column from the last such result, so
          this figure would be checked against that one&apos;s.
        </p>
      )}
      {choice.include && k.rowCount !== 1 && (
        <p className="pl-6 text-xs text-amber-700 dark:text-amber-400">
          From a {k.rowCount}-row result. The grader reads a figure only from a one-row result, so this passes only if the new answer gets it from a
          one-row query.
        </p>
      )}
      {choice.include && choice.source === 'referenceSql' && k.referenceSql && (
        <details className="pl-6 text-xs">
          <summary className="cursor-pointer text-muted-foreground">Reference SQL</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono">{k.referenceSql}</pre>
        </details>
      )}
    </li>
  );
}

function CheckStatus({ checking, issues }: { checking: boolean; issues: { where: string; message: string }[] }) {
  if (checking) return <p className="text-xs text-muted-foreground">Checking…</p>;
  if (issues.length === 0) return <p className="text-xs text-muted-foreground">The case is valid with the rest of {FILE}.</p>;
  return (
    <ul role="alert" className="list-disc space-y-0.5 pl-5 text-xs text-destructive">
      {issues.map((issue, i) => (
        <li key={i}>{issue.where ? `${issue.where}: ${issue.message}` : issue.message}</li>
      ))}
    </ul>
  );
}
