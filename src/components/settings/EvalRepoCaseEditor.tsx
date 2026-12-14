'use client';

import { useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { DEFAULT_CASE_WEIGHT, DEFAULT_KPI_TOLERANCE, DEFAULT_PASS_THRESHOLD } from '@/lib/evals/case-schema';
import { OVERRIDE_FIELDS, OverridePatchSchema, repoPatchForm, validateOverridePatch, type OverrideField, type OverrideIssue, type OverridePatchInput } from '@/lib/evals/override-schema';
import { cn } from '@/lib/utils';
import { RepoStateChip } from './EvalRepoCases';
import { caseState, overrideUrl, type RepoCaseJson } from './repo-cases-api';

// One repo eval case on the Evals page: the repo version, read-only,
// and an override editor built from repoPatchForm (fields written as code stay
// read-only), checked live with the API's own rules (validateOverridePatch).
// Each edited field replaces the repo's whole; a field back at the repo's value
// leaves the patch. "Copy as code" shows the saved override as TypeScript.

interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

interface KpiForm {
  name: string;
  column: string;
  source: 'value' | 'referenceSql';
  value: string;
  sql: string;
  tolerance: string;
  // Not edited here; kept so an edit of the KPIs doesn't drop them.
  unit?: string;
  ratio?: true;
  connection?: string;
}

interface Form {
  prompt: string;
  history: Turn[];
  facts: string[];
  kpis: KpiForm[];
  mustCall: string;
  mustNotCall: string;
  before: [string, string][];
  sqlMustMatch: string[];
  rubric: string;
  weight: string;
  passThreshold: string;
}

function formFromValues(v: OverridePatchInput): Form {
  const tools = v.expectTools ?? {};
  return {
    prompt: v.prompt ?? '',
    history: (v.history ?? []).map((t) => ({ role: t.role, content: t.content })),
    facts: [...(v.expectedFacts ?? [])],
    kpis: (v.expectKpis ?? []).map((k) => ({
      name: k.name,
      column: k.column,
      source: k.referenceSql ? 'referenceSql' : 'value',
      value: k.value === undefined ? '' : String(k.value),
      sql: k.referenceSql?.sql ?? '',
      tolerance: String(k.tolerance ?? DEFAULT_KPI_TOLERANCE),
      ...(k.unit !== undefined && { unit: k.unit }),
      ...(k.ratio && { ratio: k.ratio }),
      ...(k.referenceSql?.connection !== undefined && { connection: k.referenceSql.connection }),
    })),
    mustCall: (tools.mustCall ?? []).join(', '),
    mustNotCall: (tools.mustNotCall ?? []).join(', '),
    before: (tools.before ?? []).map(([a, b]): [string, string] => [a, b]),
    sqlMustMatch: [...(tools.sqlMustMatch ?? [])],
    rubric: v.judgeRubric ?? '',
    weight: v.weight === undefined ? '' : String(v.weight),
    passThreshold: v.passThreshold === undefined ? '' : String(v.passThreshold),
  };
}

// An empty number field is NaN, which the schema refuses, rather than 0.
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));
const names = (s: string) =>
  s
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);

/** The form's value of each patchable field, as a patch holds it. */
function fieldValues(f: Form): Record<OverrideField, unknown> {
  const mustCall = names(f.mustCall);
  const mustNotCall = names(f.mustNotCall);
  return {
    prompt: f.prompt,
    history: f.history,
    expectedFacts: f.facts,
    expectKpis: f.kpis.map((k) => ({
      name: k.name,
      column: k.column,
      ...(k.source === 'referenceSql' ? { referenceSql: { sql: k.sql, ...(k.connection !== undefined && { connection: k.connection }) } } : { value: num(k.value) }),
      tolerance: num(k.tolerance),
      ...(k.unit !== undefined && { unit: k.unit }),
      ...(k.ratio && { ratio: k.ratio }),
    })),
    expectTools: {
      ...(mustCall.length > 0 ? { mustCall } : {}),
      ...(mustNotCall.length > 0 ? { mustNotCall } : {}),
      ...(f.before.length > 0 ? { before: f.before.map(([a, b]) => [a.trim(), b.trim()]) } : {}),
      ...(f.sqlMustMatch.length > 0 ? { sqlMustMatch: f.sqlMustMatch } : {}),
    },
    judgeRubric: f.rubric,
    weight: num(f.weight),
    passThreshold: num(f.passThreshold),
  };
}

/** A field's value as the API stores it (the schema's output: text trimmed), or as is when the schema refuses it. */
function normalized(field: OverrideField, value: unknown): unknown {
  const read = OverridePatchSchema.shape[field].safeParse(value);
  return read.success ? read.data : value;
}

/**
 * The fields where the form differs from the repo's, each whole and compared
 * as stored, so a whitespace-only edit isn't one. A locked
 * field the saved patch holds (the repo started writing it as code) stays in,
 * so the check refuses the save with why instead of dropping that edit.
 */
function buildPatch(form: Form, repo: Form, locked: Partial<Record<string, string>>, saved: Record<string, unknown> | undefined): Record<string, unknown> {
  const now = fieldValues(form);
  const base = fieldValues(repo);
  const patch: Record<string, unknown> = {};
  for (const field of OVERRIDE_FIELDS) {
    if (locked[field]) {
      if (saved?.[field] !== undefined) patch[field] = saved[field];
    } else {
      const value = normalized(field, now[field]);
      if (JSON.stringify(value) !== JSON.stringify(normalized(field, base[field]))) patch[field] = value;
    }
  }
  return patch;
}

interface Problem {
  error: string;
  issues?: OverrideIssue[];
}

interface RepoCaseEditorProps {
  entry: RepoCaseJson;
  onClose: () => void;
  /** Opens another case (a mirror's chat case). */
  onOpen: (caseId: string) => void;
  /** Re-reads the cases after a save, discard or re-apply, or to reload. */
  onChanged: () => Promise<unknown>;
}

export function RepoCaseEditor({ entry, onClose, onOpen, onChanged }: RepoCaseEditorProps) {
  const override = entry.override;
  const state = caseState(entry);
  const { values, locked } = useMemo(() => repoPatchForm(entry), [entry]);
  const repoForm = useMemo(() => formFromValues(values as OverridePatchInput), [values]);
  const saved = override && !entry.mirrorOf ? (override.patch as Record<string, unknown>) : undefined;
  const [initialForm] = useState<Form>(() => formFromValues({ ...(values as OverridePatchInput), ...(saved as OverridePatchInput | undefined) }));
  const [form, setForm] = useState<Form>(initialForm);
  const [disabled, setDisabled] = useState(override?.disabled ?? false);
  const [tab, setTab] = useState(entry.editable && !entry.mirrorOf ? 'edit' : 'repo');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [conflict, setConflict] = useState(false);

  const editable = entry.editable && !entry.mirrorOf;
  const deferredForm = useDeferredValue(form);
  const patch = useMemo(() => buildPatch(deferredForm, repoForm, locked, saved), [deferredForm, repoForm, locked, saved]);
  const check = useMemo(() => (editable ? validateOverridePatch(entry, patch) : null), [editable, entry, patch]);
  const checking = deferredForm !== form;
  const edited = Object.keys(patch).length > 0;
  const savedPatch = useMemo(() => buildPatch(initialForm, repoForm, locked, saved), [initialForm, repoForm, locked, saved]);
  // Re-apply keeps the stored patch, and the reload after it would drop these.
  const unsaved = checking || disabled !== (override?.disabled ?? false) || JSON.stringify(patch) !== JSON.stringify(savedPatch);
  const issues = problem?.issues ?? (check && !check.ok ? (check.issues ?? []) : []);
  const fieldIssues = (field: string) => issues.filter((i) => i.path === field || i.path.startsWith(`${field}.`));
  // The API's refusal shows in the banner above; this is the live check's.
  const caseError = !problem && check && !check.ok && !check.issues ? check.error : null;
  const nothingToSave = !edited && !disabled;
  const canSave = editable && !busy && !checking && check?.ok === true && !nothingToSave;

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setProblem(null);
    setForm((f) => ({ ...f, [key]: value }));
  };

  const request = async (method: 'PUT' | 'DELETE' | 'POST', fallback: string, body?: unknown) => {
    setBusy(true);
    setProblem(null);
    setConflict(false);
    try {
      const res = await fetch(method === 'POST' ? `${overrideUrl(entry.id)}/reapply` : overrideUrl(entry.id), {
        method,
        ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return true;
      if (res.status === 409 && method === 'PUT') setConflict(true);
      else setProblem({ error: data.error ?? fallback, ...(data.issues && { issues: data.issues }) });
      return false;
    } catch {
      setProblem({ error: fallback });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (await request('PUT', 'Could not save the override', { patch, disabled, baseHash: entry.hash })) {
      toast.success(`Saved the override of ${entry.id}. It applies to the next nightly run.`);
      await onChanged();
    }
  };

  const discard = async () => {
    if (await request('DELETE', 'Could not discard the override')) {
      toast.success(`Discarded the override of ${entry.id}. The repo version runs.`);
      await onChanged();
    }
  };

  const reapply = async () => {
    if (await request('POST', 'Could not re-apply the override')) {
      toast.success(`Re-applied the override of ${entry.id}.`);
      await onChanged();
    }
  };

  const reload = async () => {
    setConflict(false);
    await onChanged();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="break-all font-mono text-base">{entry.id}</DialogTitle>
            <RepoStateChip state={state} />
          </div>
          <DialogDescription>
            {entry.mode} · <span className="break-all font-mono text-xs">{entry.file}</span>
          </DialogDescription>
        </DialogHeader>

        {state === 'stale' && !entry.mirrorOf && (
          <Banner tone="warning">
            <p>The repo changed this case; the repo version runs.</p>
            {unsaved && <p>Save your edits to apply them to the new repo version; Re-apply keeps the saved override and would drop them.</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy || unsaved} onClick={() => void reapply()}>
                Re-apply
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void discard()}>
                Discard
              </Button>
            </div>
          </Banner>
        )}
        {state === 'in_repo' && !entry.mirrorOf && (
          <Banner>
            <p>The repo now matches this override, so it no longer applies. Discard it to clean up.</p>
            <div>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void discard()}>
                Discard
              </Button>
            </div>
          </Banner>
        )}
        {entry.mirrorOf && (
          <Banner>
            <p>This is the dashboard mirror of {entry.mirrorOf}. Edit {entry.mirrorOf}: its override applies here too.</p>
            <div>
              <Button size="sm" variant="outline" onClick={() => onOpen(entry.mirrorOf!)}>
                Open {entry.mirrorOf}
              </Button>
            </div>
          </Banner>
        )}
        {!entry.editable && <Banner>Not editable here: {entry.notEditableReason ?? 'the run-time case differs from the catalog'}.</Banner>}
        {conflict && (
          <Banner tone="error">
            <p>The repo changed this case since you opened it.</p>
            <div>
              <Button size="sm" variant="outline" onClick={() => void reload()}>
                Reload
              </Button>
            </div>
          </Banner>
        )}
        {problem && <Banner tone="error">{problem.error}</Banner>}

        {/* min-w-0: the dialog is a grid, and a long line of code would otherwise widen it past its edge. */}
        <Tabs value={tab} onValueChange={setTab} className="min-w-0">
          <TabsList aria-label="Case">
            {editable && <TabsTrigger value="edit">Override</TabsTrigger>}
            <TabsTrigger value="repo">Repo version</TabsTrigger>
            {override?.code && !entry.mirrorOf && <TabsTrigger value="code">Copy as code</TabsTrigger>}
          </TabsList>

          {editable && (
            <TabsContent value="edit" className="space-y-5 pt-2">
              <div className="flex items-start justify-between gap-3 rounded-md border border-border p-3 text-sm">
                <span className="space-y-0.5">
                  <span id="repo-case-off" className="block font-medium">
                    Off for nightly runs
                  </span>
                  <span className="block text-xs text-muted-foreground">The nightly run skips this case while the override is current.</span>
                </span>
                <Switch labelledBy="repo-case-off" checked={disabled} onChange={setDisabled} />
              </div>

              <Field label="Question" htmlFor="repo-case-prompt" issues={fieldIssues('prompt')}>
                <Textarea id="repo-case-prompt" rows={3} value={form.prompt} onChange={(e) => set('prompt', e.target.value)} />
              </Field>

              <Field label="History" issues={fieldIssues('history')} hint="Earlier turns of the chat, sent before the question.">
                <HistoryEditor turns={form.history} onChange={(history) => set('history', history)} />
              </Field>

              <Field label="Facts" issues={fieldIssues('expectedFacts')} hint="Text the answer must contain, or /regex/flags.">
                <StringList label="Fact" noun="fact" items={form.facts} setItems={(facts) => set('facts', facts)} />
              </Field>

              {locked.expectKpis ? (
                <LockedField label="KPIs" file={entry.file} reason={locked.expectKpis}>
                  <KpiSummary entry={entry} />
                </LockedField>
              ) : (
                <Field label="KPIs" issues={fieldIssues('expectKpis')} hint="A figure the answer must show, within a relative tolerance (0.01 = 1%).">
                  <KpiEditor kpis={form.kpis} onChange={(kpis) => set('kpis', kpis)} />
                </Field>
              )}

              <Field label="Tools" issues={fieldIssues('expectTools')}>
                <div className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="repo-case-must-call" className="text-xs">
                        Must call (comma-separated)
                      </Label>
                      <Input id="repo-case-must-call" value={form.mustCall} onChange={(e) => set('mustCall', e.target.value)} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="repo-case-must-not-call" className="text-xs">
                        Must not call (comma-separated)
                      </Label>
                      <Input id="repo-case-must-not-call" value={form.mustNotCall} onChange={(e) => set('mustNotCall', e.target.value)} />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium">Order: the first call of one before the other</p>
                    <PairList pairs={form.before} onChange={(before) => set('before', before)} />
                  </div>
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium">SQL must match (a pattern per query check)</p>
                    <StringList label="SQL pattern" noun="SQL pattern" items={form.sqlMustMatch} setItems={(sqlMustMatch) => set('sqlMustMatch', sqlMustMatch)} />
                  </div>
                </div>
              </Field>

              <Field label="Rubric" htmlFor="repo-case-rubric" issues={fieldIssues('judgeRubric')} hint="What the LLM judge grades the answer on.">
                <Textarea id="repo-case-rubric" rows={3} value={form.rubric} onChange={(e) => set('rubric', e.target.value)} />
              </Field>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Weight" htmlFor="repo-case-weight" issues={fieldIssues('weight')}>
                  <Input id="repo-case-weight" type="number" min={0} max={100} step={0.5} value={form.weight} onChange={(e) => set('weight', e.target.value)} />
                </Field>
                <Field label="Pass threshold" htmlFor="repo-case-threshold" issues={fieldIssues('passThreshold')}>
                  <Input
                    id="repo-case-threshold"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={form.passThreshold}
                    onChange={(e) => set('passThreshold', e.target.value)}
                  />
                </Field>
              </div>

              {Object.entries(locked)
                .filter(([field]) => field !== 'expectKpis')
                .map(([field, reason]) => (
                  <LockedField key={field} label={LOCKED_LABEL[field] ?? field} file={entry.file} reason={reason!} />
                ))}

              <SaveStatus
                checking={checking}
                caseError={caseError}
                issues={issues.filter((i) => !OVERRIDE_FIELDS.some((f) => i.path === f || i.path.startsWith(`${f}.`)))}
                edited={edited}
                nothingToSave={nothingToSave}
                hasOverride={override !== null}
              />
            </TabsContent>
          )}

          <TabsContent value="repo" className="pt-2">
            <RepoVersion entry={entry} />
          </TabsContent>

          {override?.code && !entry.mirrorOf && (
            <TabsContent value="code" className="pt-2">
              <CopyAsCode file={entry.file} code={override.code} />
            </TabsContent>
          )}
        </Tabs>

        <DialogFooter>
          {override && !entry.mirrorOf && state !== 'stale' && state !== 'in_repo' && (
            <Button variant="outline" className="sm:mr-auto" disabled={busy} onClick={() => void discard()}>
              Discard override
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {editable ? 'Cancel' : 'Close'}
          </Button>
          {editable && (
            <Button disabled={!canSave} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save override'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const LOCKED_LABEL: Record<string, string> = { expectWidgets: 'Widget checks', referenceSql: 'Reference SQL' };

function Banner({ tone, children }: { tone?: 'warning' | 'error'; children: ReactNode }) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'space-y-2 rounded-md border p-3 text-sm',
        tone === 'error' ? 'border-destructive/40 text-destructive' : tone === 'warning' ? 'border-l-4 border-border border-l-status-waiting' : 'border-border',
      )}
    >
      {children}
    </div>
  );
}

function Field({ label, htmlFor, hint, issues, children }: { label: string; htmlFor?: string; hint?: string; issues: OverrideIssue[]; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      {htmlFor ? <Label htmlFor={htmlFor}>{label}</Label> : <h3 className="text-sm font-medium">{label}</h3>}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {children}
      <IssueList issues={issues} />
    </section>
  );
}

function IssueList({ issues }: { issues: OverrideIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul role="alert" className="list-disc space-y-0.5 pl-5 text-xs text-destructive">
      {issues.map((issue, i) => (
        <li key={i}>{issue.path ? `${issue.path}: ${issue.message}` : issue.message}</li>
      ))}
    </ul>
  );
}

function LockedField({ label, file, reason, children }: { label: string; file: string; reason: string; children?: ReactNode }) {
  return (
    <section className="space-y-1.5 rounded-md border border-dashed border-border p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{label}</h3>
        <span className="text-xs text-muted-foreground">
          Read-only: edit in <code className="break-all font-mono">{file}</code>
        </span>
      </div>
      <p className="text-xs text-muted-foreground">{reason}.</p>
      {children}
    </section>
  );
}

function SaveStatus({
  checking,
  caseError,
  issues,
  edited,
  nothingToSave,
  hasOverride,
}: {
  checking: boolean;
  caseError: string | null;
  issues: OverrideIssue[];
  edited: boolean;
  nothingToSave: boolean;
  hasOverride: boolean;
}) {
  if (checking) return <p className="text-xs text-muted-foreground">Checking…</p>;
  if (caseError) {
    return (
      <p role="alert" className="text-xs text-destructive">
        {caseError}
      </p>
    );
  }
  if (issues.length > 0) return <IssueList issues={issues} />;
  if (nothingToSave) {
    return (
      <p className="text-xs text-muted-foreground">
        No edits: the repo version runs.{hasOverride && ' Discard the override to remove it.'}
      </p>
    );
  }
  return <p className="text-xs text-muted-foreground">{edited ? 'Valid. Saving applies it to the next nightly run.' : 'No field edits; saving turns the case off.'}</p>;
}

function Switch({ labelledBy, checked, onChange }: { labelledBy: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-border transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        checked ? 'bg-primary' : 'bg-muted',
      )}
    >
      <span
        aria-hidden
        className={cn('block size-4 rounded-full shadow transition-transform', checked ? 'translate-x-4 bg-primary-foreground' : 'translate-x-0.5 bg-muted-foreground')}
      />
    </button>
  );
}

function StringList({ label, noun, items, setItems }: { label: string; noun: string; items: string[]; setItems: (items: string[]) => void }) {
  return (
    <div className="space-y-1.5">
      {items.map((item, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input aria-label={`${label} ${i + 1}`} className="font-mono text-xs" value={item} onChange={(e) => setItems(items.map((x, j) => (j === i ? e.target.value : x)))} />
          <Button variant="ghost" size="sm" aria-label={`Remove ${noun} ${i + 1}`} onClick={() => setItems(items.filter((_, j) => j !== i))}>
            Remove
          </Button>
        </div>
      ))}
      <Button variant="outline" size="xs" onClick={() => setItems([...items, ''])}>
        Add {noun}
      </Button>
    </div>
  );
}

function PairList({ pairs, onChange }: { pairs: [string, string][]; onChange: (pairs: [string, string][]) => void }) {
  const setAt = (i: number, side: 0 | 1, value: string) => onChange(pairs.map((p, j): [string, string] => (j !== i ? p : side === 0 ? [value, p[1]] : [p[0], value])));
  return (
    <div className="space-y-1.5">
      {pairs.map(([a, b], i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 text-xs">
          <Input aria-label={`Order ${i + 1}: first tool`} className="h-8 w-48 font-mono text-xs" value={a} onChange={(e) => setAt(i, 0, e.target.value)} />
          <span className="text-muted-foreground">before</span>
          <Input aria-label={`Order ${i + 1}: second tool`} className="h-8 w-48 font-mono text-xs" value={b} onChange={(e) => setAt(i, 1, e.target.value)} />
          <Button variant="ghost" size="sm" aria-label={`Remove order ${i + 1}`} onClick={() => onChange(pairs.filter((_, j) => j !== i))}>
            Remove
          </Button>
        </div>
      ))}
      <Button variant="outline" size="xs" onClick={() => onChange([...pairs, ['', '']])}>
        Add order
      </Button>
    </div>
  );
}

function HistoryEditor({ turns, onChange }: { turns: Turn[]; onChange: (turns: Turn[]) => void }) {
  const setAt = (i: number, change: Partial<Turn>) => onChange(turns.map((t, j) => (j === i ? { ...t, ...change } : t)));
  return (
    <div className="space-y-2">
      {turns.map((t, i) => (
        <div key={i} className="space-y-1.5 rounded-md border border-border p-2">
          <div className="flex items-center justify-between gap-2">
            <NativeSelect aria-label={`Turn ${i + 1} role`} className="h-8 w-36 text-xs" value={t.role} onChange={(e) => setAt(i, { role: e.target.value as Turn['role'] })}>
              <option value="user">user</option>
              <option value="assistant">assistant</option>
            </NativeSelect>
            <Button variant="ghost" size="sm" aria-label={`Remove turn ${i + 1}`} onClick={() => onChange(turns.filter((_, j) => j !== i))}>
              Remove
            </Button>
          </div>
          <Textarea aria-label={`Turn ${i + 1} content`} rows={2} value={t.content} onChange={(e) => setAt(i, { content: e.target.value })} />
        </div>
      ))}
      <Button variant="outline" size="xs" onClick={() => onChange([...turns, { role: 'user', content: '' }])}>
        Add turn
      </Button>
    </div>
  );
}

function KpiEditor({ kpis, onChange }: { kpis: KpiForm[]; onChange: (kpis: KpiForm[]) => void }) {
  const setAt = (i: number, change: Partial<KpiForm>) => onChange(kpis.map((k, j) => (j === i ? { ...k, ...change } : k)));
  return (
    <div className="space-y-2">
      {kpis.map((k, i) => (
        <div key={i} className="space-y-2 rounded-md border border-border p-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label={`KPI ${i + 1} name`} placeholder="Name" className="h-8 w-48" value={k.name} onChange={(e) => setAt(i, { name: e.target.value })} />
            <Input
              aria-label={`KPI ${i + 1} column pattern`}
              placeholder="Column, or /regex/flags"
              className="h-8 w-56 font-mono text-xs"
              value={k.column}
              onChange={(e) => setAt(i, { column: e.target.value })}
            />
            <label className="flex items-center gap-1.5 text-xs">
              Tolerance
              <Input
                type="number"
                aria-label={`KPI ${i + 1} tolerance`}
                className="h-8 w-20"
                min={0}
                max={1}
                step={0.005}
                value={k.tolerance}
                onChange={(e) => setAt(i, { tolerance: e.target.value })}
              />
            </label>
            <Button variant="ghost" size="sm" className="ml-auto" aria-label={`Remove KPI ${i + 1}`} onClick={() => onChange(kpis.filter((_, j) => j !== i))}>
              Remove
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <label className="flex items-center gap-1.5">
              <input type="radio" name={`repo-kpi-source-${i}`} checked={k.source === 'value'} onChange={() => setAt(i, { source: 'value' })} />
              Fixed value
            </label>
            <label className="flex items-center gap-1.5">
              <input type="radio" name={`repo-kpi-source-${i}`} checked={k.source === 'referenceSql'} onChange={() => setAt(i, { source: 'referenceSql' })} />
              Reference SQL
            </label>
          </div>
          {k.source === 'value' ? (
            <Input type="number" aria-label={`KPI ${i + 1} value`} className="h-8 w-48" value={k.value} onChange={(e) => setAt(i, { value: e.target.value })} />
          ) : (
            <Textarea
              aria-label={`KPI ${i + 1} reference SQL`}
              rows={3}
              className="font-mono text-xs"
              spellCheck={false}
              value={k.sql}
              onChange={(e) => setAt(i, { sql: e.target.value })}
            />
          )}
        </div>
      ))}
      <Button variant="outline" size="xs" onClick={() => onChange([...kpis, { name: '', column: '', source: 'value', value: '', sql: '', tolerance: String(DEFAULT_KPI_TOLERANCE) }])}>
        Add KPI
      </Button>
    </div>
  );
}

function KpiSummary({ entry }: { entry: RepoCaseJson }) {
  return (
    <ul className="space-y-1 text-xs">
      {(entry.expectKpis ?? []).map((k, i) => (
        <li key={i} className="space-y-0.5">
          <span className="font-medium">{k.name}</span> · <code className="font-mono">{k.column}</code>
          {k.value !== undefined && <> = {k.value}</>}
          {k.tolerance && <span className="text-muted-foreground"> (tolerance {k.tolerance.rel !== undefined ? `rel ${k.tolerance.rel}` : `abs ${k.tolerance.abs}`})</span>}
          {k.referenceSql && <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono">{k.referenceSql.sql}</pre>}
          {k.referenceSql?.extractCode && <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono">extract: {k.referenceSql.extractCode}</pre>}
        </li>
      ))}
    </ul>
  );
}

function RepoField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

const Code = ({ children }: { children: ReactNode }) => <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono text-xs">{children}</pre>;
const codeList = (items: string[]) => <Code>{items.join('\n')}</Code>;

function RepoVersion({ entry }: { entry: RepoCaseJson }) {
  const t = entry.expectTools;
  const w = entry.expectWidgets;
  return (
    <dl className="space-y-3" aria-label="Repo version">
      <RepoField label="Question">
        <p className="whitespace-pre-wrap rounded-md border bg-muted/40 p-2">{entry.prompt}</p>
      </RepoField>
      {entry.envDerived && <RepoField label="From the environment at run time">{entry.envDerived.join(', ')}</RepoField>}
      {entry.history && (
        <RepoField label="History">
          <ul className="space-y-1">
            {entry.history.map((turn, i) => (
              <li key={i} className="whitespace-pre-wrap">
                <span className="font-mono text-xs text-muted-foreground">{turn.role}:</span> {turn.content}
              </li>
            ))}
          </ul>
        </RepoField>
      )}
      {entry.expectedFacts && <RepoField label="Facts">{codeList(entry.expectedFacts)}</RepoField>}
      {entry.expectKpis && (
        <RepoField label="KPIs">
          <KpiSummary entry={entry} />
        </RepoField>
      )}
      {t && (
        <RepoField label="Tools">
          <Code>
            {[
              t.mustCall && `must call: ${t.mustCall.join(', ')}`,
              t.mustNotCall && `must not call: ${t.mustNotCall.join(', ')}`,
              ...(t.before ?? []).map(([a, b]) => `${a} before ${b}`),
              ...(t.sqlMustMatch ?? []).map((p) => `SQL must match ${p}`),
            ]
              .filter(Boolean)
              .join('\n')}
          </Code>
        </RepoField>
      )}
      {w && (
        <RepoField label="Widget checks">
          <Code>
            {[
              ...(w.sqlMustMatch ?? []).map((p) => `SQL must match ${p}`),
              ...(w.sqlMustNotMatch ?? []).map((p) => `SQL must not match ${p}`),
              ...(w.custom ?? []).map((c) => `${c.name ?? 'custom'}: ${c.code}`),
            ].join('\n')}
          </Code>
        </RepoField>
      )}
      {entry.expectWorkflow && (
        <RepoField label="Workflow checks">
          <Code>{JSON.stringify(entry.expectWorkflow, null, 2)}</Code>
        </RepoField>
      )}
      {entry.referenceSql && (
        <RepoField label="Reference SQL">
          <Code>{entry.referenceSql.sql}</Code>
          {entry.referenceSql.extractCode && <Code>extract: {entry.referenceSql.extractCode}</Code>}
        </RepoField>
      )}
      {entry.judgeRubric !== undefined && (
        <RepoField label="Rubric">
          <p className="whitespace-pre-wrap">{entry.judgeRubric}</p>
        </RepoField>
      )}
      <RepoField label="Weight · pass threshold">
        {entry.weight ?? DEFAULT_CASE_WEIGHT} · {entry.passThreshold ?? DEFAULT_PASS_THRESHOLD}
      </RepoField>
    </dl>
  );
}

function CopyAsCode({ file, code }: { file: string; code: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      toast.success('Copied');
    } catch (err) {
      console.error('[RepoCaseEditor] Copy failed:', err);
      toast.error('Failed to copy to clipboard');
    }
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        The saved override as code for <code className="break-all font-mono">{file}</code>. Once the repo matches it, the override shows as In repo and
        can be discarded.
      </p>
      <pre aria-label="Override as code" className="max-h-80 overflow-auto rounded bg-muted/50 p-2 font-mono text-xs">
        {code}
      </pre>
      <Button variant="outline" size="sm" onClick={() => void copy()}>
        Copy code
      </Button>
    </div>
  );
}
