'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { FileText, Loader2, Pencil, Plus, RefreshCw, Save, Trash2, Upload, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ChipInput } from '@/components/ui/chip-input';
import { SqlEditor } from '@/components/sql/SqlEditor';
import { configFileHref } from '@/lib/org-config/config-files';
import { fragmentDiagnostics } from '@/lib/org-config/fragment-lint';
import type { OrgConfigIssue } from '@/lib/org-config/loader';
import { PROMPT_NOTES_MAX_CHARS } from '@/lib/org-config/schema';
import type {
  CompositeGuidanceFields,
  CubeFields,
  MetricFields,
  ReferenceQueryFields,
  RoutingRuleFields,
  SectionFields,
  SemanticFields,
  SemanticItem,
  SemanticItems,
  SemanticList,
  SemanticSectionName,
  SemanticSections,
  StringSectionName,
} from '@/lib/org-config/semantic-form';
import { semanticHint } from '@/lib/org-config/semantic-hints';
import { cn } from '@/lib/utils';
import { ConfigCodeEditor } from './ConfigCodeEditor';
import { startDraft } from './start-draft';

// Settings → Admin → Semantic layer: semantic.yaml's
// lists (cubes, metrics, routing rules, glossary, reference queries, product
// and retired tables), each item edited with a form or as YAML, and its other
// sections (composite guidance and the lists of strings), each edited whole
// the same way (GET/PUT /api/admin/semantic). Each save is one item's or
// section's edit, as a new org config version, refused if anyone saved since
// the page loaded. "View in file" opens the item in Config files.

/** One of org.yaml's connections, as GET lists them. */
interface Connection {
  id: string;
  label: string;
  type: string;
}

interface Loaded {
  version: number | null;
  packManaged: boolean;
  items: SemanticItems;
  sections: SemanticSections;
  connections: Connection[];
}

type Target = { kind: 'item'; list: SemanticList; index: number | null } | { kind: 'section'; section: SemanticSectionName };

interface Editing {
  target: Target;
  mode: 'form' | 'yaml';
  fields: SemanticFields[SemanticList] | SectionFields[SemanticSectionName];
  yaml: string;
  /** Which opening this is: keys the form, so reopening an item drops the text typed into it. */
  opened: number;
}

const LISTS: { list: SemanticList; title: string; noun: string; hint: string }[] = [
  { list: 'cubes', title: 'Cubes', noun: 'cube', hint: 'Semantic views the agent answers from, and the filters every query on one needs.' },
  { list: 'metrics', title: 'Metrics', noun: 'metric', hint: 'Metric columns: level (read at one point per period) or flow (summed), and their cube.' },
  { list: 'routingRules', title: 'Routing rules', noun: 'routing rule', hint: 'Which table or cube to use for which kind of question.' },
  { list: 'glossary', title: 'Glossary', noun: 'glossary term', hint: semanticHint('glossary') ?? '' },
  { list: 'referenceQueries', title: 'Reference queries', noun: 'reference query', hint: semanticHint('referenceQueries') ?? '' },
  { list: 'productTables', title: 'Product tables', noun: 'product table', hint: semanticHint('productTables') ?? '' },
  { list: 'retiredTables', title: 'Retired tables', noun: 'retired table', hint: semanticHint('retiredTables') ?? '' },
];

/** The lists whose form leaves some of an item's fields to its YAML. */
const PARTIAL_FORMS: SemanticList[] = ['cubes', 'metrics', 'routingRules'];

const SECTIONS: { section: SemanticSectionName; title: string; noun: string }[] = [
  { section: 'compositeGuidance', title: 'Composite guidance', noun: 'composite guidance' },
  { section: 'dashboardSourceNotes', title: 'Dashboard source notes', noun: 'dashboard source notes' },
  { section: 'siblingTables', title: 'Sibling tables', noun: 'sibling tables' },
  { section: 'metricExamples', title: 'Metric examples', noun: 'metric examples' },
  { section: 'metricsDocTopics', title: 'Metrics doc topics', noun: 'metrics doc topics' },
];

const EMPTY: SemanticFields = {
  cubes: { name: '', description: '', requiredFilters: [], inputTables: [] },
  metrics: { name: '', description: '', kind: 'unknown', cube: '', composite: null },
  routingRules: { when: '', prefer: '', avoid: [], note: '' },
  glossary: { term: '', definition: '' },
  referenceQueries: { question: '', sql: '' },
  retiredTables: { name: '', replacement: '' },
  productTables: { name: '', description: '', shortDescription: '' },
};
const NEW_YAML: Record<SemanticList, string> = {
  cubes: 'name: \n',
  metrics: 'name: \nkind: flow\n',
  routingRules: 'when: \nprefer: \n',
  glossary: 'term: \ndefinition: \n',
  referenceQueries: 'question: \nsql: |-\n  SELECT\n',
  retiredTables: 'name: \nreplacement: \n',
  productTables: 'name: \ndescription: \n',
};
const NEW_SECTION_YAML: Record<SemanticSectionName, string> = {
  compositeGuidance: 'heading: \nbody: |-\n  \n',
  dashboardSourceNotes: '- \n',
  siblingTables: '- \n',
  metricExamples: '- \n',
  metricsDocTopics: '- \n',
};

/** The fields of the lists edited as plain text fields. */
const PLAIN_FORMS: Partial<Record<SemanticList, { key: string; label: string; multiline?: boolean }[]>> = {
  glossary: [
    { key: 'term', label: 'Term' },
    { key: 'definition', label: 'Definition', multiline: true },
  ],
  productTables: [
    { key: 'name', label: 'Table' },
    { key: 'description', label: 'Description' },
    { key: 'shortDescription', label: 'Short description' },
  ],
  retiredTables: [
    { key: 'name', label: 'Table' },
    { key: 'replacement', label: 'Use instead' },
  ],
};

function issueText(issue: OrgConfigIssue): string {
  const where = [issue.path, issue.line ? `line ${issue.line}` : ''].filter(Boolean).join(', ');
  return where ? `${where}: ${issue.message}` : issue.message;
}

function Hint({ id, children }: { id?: string; children?: string }) {
  return children ? (
    <p id={id} className="text-xs text-muted-foreground">
      {children}
    </p>
  ) : null;
}

/** A list of strings as chips. */
function ListField({ label, value, onChange, hint, splitOnComma }: { label: string; value: string[]; onChange: (value: string[]) => void; hint?: string; splitOnComma?: boolean }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Hint id={`${id}-hint`}>{hint}</Hint>
      <ChipInput id={id} label={label} value={value} onChange={onChange} splitOnComma={splitOnComma} aria-describedby={hint ? `${id}-hint` : undefined} />
    </div>
  );
}

function TextField({ label, value, onChange, multiline, hint }: { label: string; value: string; onChange: (value: string) => void; multiline?: boolean; hint?: string }) {
  const id = useId();
  const describedBy = hint ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Hint id={describedBy}>{hint}</Hint>
      {multiline ? (
        <Textarea id={id} className="min-h-16 text-sm" value={value} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <Input id={id} value={value} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );
}

/**
 * An entry's connection, picked from org.yaml's: shown only with
 * two or more, since with one there is nothing to pick. Hidden, the stored
 * value rides along in the fields unchanged.
 */
function ConnectionField({ value, connections, unsetLabel, onChange, only }: { value: string; connections: Connection[]; unsetLabel: string; onChange: (value: string) => void; only?: string }) {
  const id = useId();
  if (connections.length < 2) return null;
  const options = only ? connections.filter((c) => c.type === only) : connections;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>Connection</Label>
      <NativeSelect id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{unsetLabel}</option>
        {value && !options.some((c) => c.id === value) && <option value={value}>{value}</option>}
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label} ({c.id})
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

/** How much of a prompt-text cap is used. */
function CapMeter({ length, max, label }: { length: number; max: number; label: string }) {
  const ratio = Math.min(1, length / max);
  const over = length > max;
  return (
    <div className="space-y-1">
      <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={length} className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={cn('h-full rounded-full', over ? 'bg-destructive' : ratio > 0.9 ? 'bg-amber-500' : 'bg-primary')} style={{ width: `${ratio * 100}%` }} />
      </div>
      <p className={cn('text-xs', over ? 'text-destructive' : 'text-muted-foreground')}>
        {length.toLocaleString('en-US')} / {max.toLocaleString('en-US')} characters{over && ': shorten it to save'}
      </p>
    </div>
  );
}

/** A key per row that stays with it when an earlier one is removed, so each row's typed text does too. */
function useRowKeys(count: number) {
  const nextKey = useRef(count);
  const [keys, setKeys] = useState(() => Array.from({ length: count }, (_, i) => i));
  return {
    keys,
    add: () => setKeys((k) => [...k, nextKey.current++]),
    remove: (i: number) => setKeys((k) => k.filter((_, j) => j !== i)),
  };
}

function CubeForm({ fields, connections, onChange }: { fields: CubeFields; connections: Connection[]; onChange: (fields: CubeFields) => void }) {
  const set = (patch: Partial<CubeFields>) => onChange({ ...fields, ...patch });
  const rows = useRowKeys(fields.requiredFilters.length);
  return (
    <div className="space-y-3">
      <TextField label="Name" value={fields.name} onChange={(name) => set({ name })} />
      <TextField label="Description" value={fields.description} onChange={(description) => set({ description })} multiline />
      <div className="space-y-2">
        <Label>Required filters</Label>
        <p className="text-xs text-muted-foreground">Every query on this cube must filter on these, e.g. REVENUE_SOURCE = stripe. Add each value with Enter; a value may hold a comma.</p>
        {fields.requiredFilters.map((filter, i) => (
          // Wraps in a narrow card (a tablet with the sidebar open): the values go below the column, each at full width.
          <div key={rows.keys[i]} className="flex flex-wrap items-start gap-2" data-testid={`filter-${i}`}>
            <div className="min-w-0 grow basis-40">
              <Input
                aria-label={`Filter ${i + 1} column`}
                value={filter.column}
                onChange={(e) => set({ requiredFilters: fields.requiredFilters.map((f, j) => (j === i ? { ...f, column: e.target.value } : f)) })}
              />
            </div>
            <div className="min-w-0 grow-[2] basis-56">
              <ChipInput
                label={`Filter ${i + 1} values`}
                splitOnComma={false}
                value={filter.values}
                onChange={(values) => set({ requiredFilters: fields.requiredFilters.map((f, j) => (j === i ? { ...f, values } : f)) })}
              />
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="shrink-0"
              aria-label={`Remove filter ${i + 1}`}
              onClick={() => {
                rows.remove(i);
                set({ requiredFilters: fields.requiredFilters.filter((_, j) => j !== i) });
              }}
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            rows.add();
            set({ requiredFilters: [...fields.requiredFilters, { column: '', values: [] }] });
          }}
        >
          <Plus className="h-4 w-4" />
          Add filter
        </Button>
      </div>
      <ListField label="Input tables" hint="Tables the cube is built from." value={fields.inputTables} onChange={(inputTables) => set({ inputTables })} />
      {/* A semantic view is queried through SEMANTIC_VIEW, which only Snowflake has. */}
      <ConnectionField value={fields.connection ?? ''} connections={connections} only="snowflake" unsetLabel="The default if Snowflake, else the only Snowflake one" onChange={(connection) => set({ connection })} />
    </div>
  );
}

function MetricForm({ fields, cubes, onChange }: { fields: MetricFields; cubes: string[]; onChange: (fields: MetricFields) => void }) {
  const id = useId();
  const set = (patch: Partial<MetricFields>) => onChange({ ...fields, ...patch });
  return (
    <div className="space-y-3">
      <TextField label="Name" value={fields.name} onChange={(name) => set({ name })} />
      <TextField label="Description" value={fields.description} onChange={(description) => set({ description })} multiline />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${id}-kind`}>Kind</Label>
          <NativeSelect id={`${id}-kind`} value={fields.kind} onChange={(e) => set({ kind: e.target.value as MetricFields['kind'] })}>
            <option value="level">level: read at one point per period</option>
            <option value="flow">flow: summed over the period</option>
            <option value="unknown">unknown</option>
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-cube`}>Cube</Label>
          <NativeSelect id={`${id}-cube`} value={fields.cube} onChange={(e) => set({ cube: e.target.value })}>
            <option value="">The primary cube</option>
            {fields.cube && !cubes.includes(fields.cube) && <option value={fields.cube}>{fields.cube}</option>}
            {cubes.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={fields.composite !== null} onChange={(e) => set({ composite: e.target.checked ? { of: [fields.name].filter(Boolean), rule: '' } : null })} />
        Composite: the default value combines several columns
      </label>
      {fields.composite && (
        <div className="space-y-3 pl-6">
          <ListField label="Of" hint="The columns it combines, this metric among them." value={fields.composite.of} onChange={(of) => set({ composite: { ...fields.composite!, of } })} />
          <TextField label="Rule" value={fields.composite.rule} onChange={(rule) => set({ composite: { ...fields.composite!, rule } })} />
        </div>
      )}
    </div>
  );
}

function RoutingRuleForm({ fields, connections, onChange }: { fields: RoutingRuleFields; connections: Connection[]; onChange: (fields: RoutingRuleFields) => void }) {
  const set = (patch: Partial<RoutingRuleFields>) => onChange({ ...fields, ...patch });
  return (
    <div className="space-y-3">
      <TextField label="When" value={fields.when} onChange={(when) => set({ when })} />
      <TextField label="Use" value={fields.prefer} onChange={(prefer) => set({ prefer })} />
      <ListField label="Avoid" hint="Tables not to use for it." value={fields.avoid} onChange={(avoid) => set({ avoid })} />
      <TextField label="Note" value={fields.note} onChange={(note) => set({ note })} multiline />
      <ConnectionField value={fields.connection ?? ''} connections={connections} unsetLabel="Every connection (closed-book: the default; primary cube: its connection)" onChange={(connection) => set({ connection })} />
    </div>
  );
}

/** A glossary term, product table or retired table: a few text fields. */
function PlainForm({ list, fields, connections, onChange }: { list: SemanticList; fields: Record<string, string>; connections: Connection[]; onChange: (fields: Record<string, string>) => void }) {
  return (
    <div className="space-y-3">
      {PLAIN_FORMS[list]!.map(({ key, label, multiline }) => (
        <TextField key={key} label={label} hint={semanticHint(list, key)} value={fields[key]} multiline={multiline} onChange={(value) => onChange({ ...fields, [key]: value })} />
      ))}
      {list === 'retiredTables' && (
        <ConnectionField value={fields.connection ?? ''} connections={connections} unsetLabel="Every connection" onChange={(connection) => onChange({ ...fields, connection })} />
      )}
    </div>
  );
}

function ReferenceQueryForm({ fields, connections, onChange }: { fields: ReferenceQueryFields; connections: Connection[]; onChange: (fields: ReferenceQueryFields) => void }) {
  return (
    <div className="space-y-3">
      <TextField label="Question" hint={'Shown as "Reference Query — <question>".'} value={fields.question} onChange={(question) => onChange({ ...fields, question })} />
      <div className="space-y-1">
        <p className="text-sm leading-none font-medium">SQL</p>
        <SqlEditor className="rounded-md border" ariaLabel="Reference query SQL" value={fields.sql} onChange={(sql) => onChange({ ...fields, sql })} />
      </div>
      <ConnectionField value={fields.connection ?? ''} connections={connections} unsetLabel="The primary cube's connection" onChange={(connection) => onChange({ ...fields, connection })} />
    </div>
  );
}

function CompositeGuidanceForm({ fields, onChange }: { fields: CompositeGuidanceFields; onChange: (fields: CompositeGuidanceFields) => void }) {
  const id = useId();
  return (
    <div className="space-y-3">
      <TextField label="Heading" hint={semanticHint('compositeGuidance', 'heading')} value={fields.heading} onChange={(heading) => onChange({ ...fields, heading })} />
      <div className="space-y-1">
        <Label htmlFor={id}>Body</Label>
        <Hint id={`${id}-hint`}>{semanticHint('compositeGuidance', 'body')}</Hint>
        <Textarea id={id} aria-describedby={`${id}-hint`} className="min-h-48 font-mono text-xs" value={fields.body} onChange={(e) => onChange({ ...fields, body: e.target.value })} />
        <CapMeter label="Body size" length={fields.body.length} max={PROMPT_NOTES_MAX_CHARS} />
      </div>
    </div>
  );
}

/** Markdown paragraphs, one textarea each, with their total against the cap. */
function NotesForm({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const rows = useRowKeys(value.length);
  return (
    <div className="space-y-2">
      {value.map((note, i) => (
        <div key={rows.keys[i]} className="flex items-start gap-2">
          <Textarea aria-label={`Note ${i + 1}`} className="min-h-24 font-mono text-xs" value={note} onChange={(e) => onChange(value.map((n, j) => (j === i ? e.target.value : n)))} />
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Remove note ${i + 1}`}
            onClick={() => {
              rows.remove(i);
              onChange(value.filter((_, j) => j !== i));
            }}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      ))}
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          rows.add();
          onChange([...value, '']);
        }}
      >
        <Plus className="h-4 w-4" />
        Add note
      </Button>
      <CapMeter label="Notes size" length={notesLength(value)} max={PROMPT_NOTES_MAX_CHARS} />
    </div>
  );
}

const NO_ISSUES: OrgConfigIssue[] = [];

const notesLength = (notes: string[]) => notes.reduce((n, note) => n + note.length, 0);

/** Whether the form's text is over a cap the save would be refused for. */
function overCap(editing: Editing): boolean {
  if (editing.mode !== 'form' || editing.target.kind !== 'section') return false;
  if (editing.target.section === 'compositeGuidance') return (editing.fields as CompositeGuidanceFields).body.length > PROMPT_NOTES_MAX_CHARS;
  if (editing.target.section === 'dashboardSourceNotes') return notesLength(editing.fields as string[]) > PROMPT_NOTES_MAX_CHARS;
  return false;
}

/** An item's or section's YAML, its syntax errors and the save's issues on their lines. */
function FragmentYaml({ label, value, onChange, onSave, prefix, issues }: { label: string; value: string; onChange: (value: string) => void; onSave: () => void; prefix: (string | number)[]; issues: OrgConfigIssue[] }) {
  const { diagnostics } = useMemo(() => fragmentDiagnostics(value, prefix, issues), [value, prefix, issues]);
  return (
    <div className="space-y-1">
      <ConfigCodeEditor className="h-72 rounded-md border" language="yaml" ariaLabel={label} value={value} onChange={onChange} onSave={onSave} diagnostics={diagnostics} />
      {diagnostics.length > 0 && (
        <ul className="space-y-0.5 text-xs text-destructive" aria-label={`${label} problems`}>
          {diagnostics.map((d, i) => (
            <li key={i}>
              <span className="font-mono">Line {d.line}</span>: {d.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SectionSummary({ section, loaded }: { section: SemanticSectionName; loaded: Loaded }) {
  const stored = loaded.sections[section];
  if (!stored.set) return <p className="text-sm text-muted-foreground">Not set.</p>;
  if (section === 'compositeGuidance') {
    const { heading, body } = stored.fields as CompositeGuidanceFields;
    return (
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{heading || '(no heading)'}</p>
        <p className="line-clamp-2 text-xs text-muted-foreground">{body}</p>
      </div>
    );
  }
  const entries = stored.fields as string[];
  if (section === 'dashboardSourceNotes') {
    return (
      <p className="text-sm text-muted-foreground">
        {entries.length === 1 ? '1 note' : `${entries.length} notes`}, {notesLength(entries).toLocaleString('en-US')} characters
      </p>
    );
  }
  return (
    <ul className="flex flex-wrap gap-1" aria-label={section}>
      {entries.map((entry, i) => (
        <li key={i} className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs">
          {entry}
        </li>
      ))}
    </ul>
  );
}

function ViewInFile({ line, name }: { line: number | null; name: string }) {
  if (!line) return null;
  return (
    <Button asChild size="sm" variant="ghost">
      <Link href={configFileHref('semantic.yaml', line)} aria-label={`View ${name} in semantic.yaml`} title={`semantic.yaml line ${line}`}>
        <FileText className="h-4 w-4" />
      </Link>
    </Button>
  );
}

function KeepCurrent() {
  const fileInput = useRef<HTMLInputElement>(null);
  const [starting, setStarting] = useState(false);
  const [started, setStarted] = useState(false);
  const start = async (file?: File) => {
    setStarting(true);
    try {
      const res = await startDraft('refresh', file);
      const data = await res.json();
      if (res.ok || (res.status === 409 && data.id)) {
        setStarted(true);
        toast.success(res.ok ? 'Refresh started' : 'A draft is already running');
      } else {
        toast.error(data.error ?? 'Could not start a refresh');
      }
    } catch {
      toast.error('Could not start a refresh');
    } finally {
      setStarting(false);
    }
  };
  return (
    <section className="space-y-2 rounded-md border p-3">
      <h2 className="text-sm font-semibold">Keep it current</h2>
      <p className="text-xs text-muted-foreground">
        Re-read the warehouse (and a dbt manifest) and get only what this config lacks, plus changed descriptions, to review item by item.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={starting} onClick={() => void start()}>
          {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          Check for new tables
        </Button>
        <Button size="sm" variant="outline" disabled={starting} onClick={() => fileInput.current?.click()}>
          <Upload className="h-4 w-4" />
          Upload dbt manifest
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept=".json,.gz,application/json,application/gzip"
          className="hidden"
          data-testid="semantic-manifest-file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void start(file);
          }}
        />
        {started && (
          <Link href="/settings/onboarding" className="text-sm underline">
            Review it in Draft config
          </Link>
        )}
      </div>
    </section>
  );
}

/** The semantic layer editor; see /api/admin/semantic. */
export function SemanticLayerEditor() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ message: string; issues: OrgConfigIssue[]; stale?: boolean } | null>(null);
  const opens = useRef(0);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch('/api/admin/semantic');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? 'Could not load the semantic layer');
      setLoaded(data);
      setEditing(null);
      setProblem(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load the semantic layer');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The path the save's issues for the open item or section start with; a new item goes at the end of its list.
  const issuePrefix = useMemo((): (string | number)[] => {
    if (!editing || !loaded) return [];
    const { target } = editing;
    return target.kind === 'section' ? [target.section] : [target.list, target.index ?? loaded.items.lengths[target.list]];
  }, [editing, loaded]);

  if (!loaded) {
    if (loadError) {
      return (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-destructive">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      );
    }
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  if (loaded.version === null) {
    return <p className="text-sm text-muted-foreground">No org config is saved yet. Draft or import one first; its semantic layer can then be edited here.</p>;
  }

  const begin = (target: Target, fields: Editing['fields'], yaml: string) => {
    setProblem(null);
    setConfirmDelete(false);
    setEditing({ target, mode: 'form', fields: structuredClone(fields), yaml, opened: ++opens.current });
  };
  const open = (list: SemanticList, item: SemanticItem | null) => begin({ kind: 'item', list, index: item?.index ?? null }, item ? item.fields : EMPTY[list], item?.yaml ?? NEW_YAML[list]);
  const openSection = (section: SemanticSectionName) => {
    const stored = loaded.sections[section];
    begin({ kind: 'section', section }, stored.fields, stored.set ? stored.yaml : NEW_SECTION_YAML[section]);
  };

  const save = async (edit: Record<string, unknown>) => {
    setSaving(true);
    setProblem(null);
    try {
      const res = await fetch('/api/admin/semantic', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: loaded.version, edit }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setProblem({ message: data.error ?? 'Could not save', issues: data.issues ?? [], stale: res.status === 409 });
        return;
      }
      // Only semantic.yaml changed: the connections are as loaded.
      setLoaded({ version: data.version, packManaged: false, items: data.items, sections: data.sections, connections: loaded.connections });
      setEditing(null);
      toast.success(`Saved as org config version ${data.version}`);
    } catch {
      setProblem({ message: 'Could not save', issues: [] });
    } finally {
      setSaving(false);
    }
  };

  const at = (target: Target) => (target.kind === 'section' ? { section: target.section } : { list: target.list, index: target.index });

  const submit = () => {
    if (!editing || overCap(editing)) return;
    const { target, mode } = editing;
    void save(mode === 'yaml' ? { ...at(target), yaml: editing.yaml } : { ...at(target), fields: editing.fields });
  };

  const cubeNames = loaded.items.cubes.map((c) => c.title).filter(Boolean);
  const connections = loaded.connections ?? [];

  const form = (e: Editing) => {
    const onChange = (fields: Editing['fields']) => setEditing({ ...e, fields });
    if (e.target.kind === 'section') {
      const { section } = e.target;
      if (section === 'compositeGuidance') return <CompositeGuidanceForm key={e.opened} fields={e.fields as CompositeGuidanceFields} onChange={onChange} />;
      if (section === 'dashboardSourceNotes') return <NotesForm key={e.opened} value={e.fields as string[]} onChange={onChange} />;
      const title = SECTIONS.find((s) => s.section === section)!.title;
      // Topics and table names may hold a comma ("revenue (ARR, MRR)"); metric examples are single words.
      return <ListField key={e.opened} label={title} value={e.fields as SectionFields[StringSectionName]} onChange={onChange} splitOnComma={section === 'metricExamples'} />;
    }
    const { list } = e.target;
    if (list === 'cubes') return <CubeForm key={e.opened} fields={e.fields as CubeFields} connections={connections} onChange={onChange} />;
    if (list === 'metrics') return <MetricForm key={e.opened} fields={e.fields as MetricFields} cubes={cubeNames} onChange={onChange} />;
    if (list === 'routingRules') return <RoutingRuleForm key={e.opened} fields={e.fields as RoutingRuleFields} connections={connections} onChange={onChange} />;
    if (list === 'referenceQueries') return <ReferenceQueryForm key={e.opened} fields={e.fields as ReferenceQueryFields} connections={connections} onChange={onChange} />;
    return <PlainForm key={e.opened} list={list} fields={e.fields as unknown as Record<string, string>} connections={connections} onChange={(f) => onChange(f as unknown as Editing['fields'])} />;
  };

  const editor = (noun: string) => {
    if (!editing) return null;
    const { target } = editing;
    const isNew = target.kind === 'item' ? target.index === null : !loaded.sections[target.section].set;
    const tooLong = overCap(editing);
    // In the YAML tab, the issues on its lines show there.
    const listed = problem && editing.mode === 'yaml' ? fragmentDiagnostics(editing.yaml, issuePrefix, problem.issues).unplaced : (problem?.issues ?? []);
    return (
      <div className="space-y-3 rounded-md border bg-muted/20 p-3" data-testid="semantic-editor">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold">{target.kind === 'section' ? `Edit ${noun}` : isNew ? `New ${noun}` : `Edit ${noun}`}</h3>
          <div className="ml-auto flex gap-1" role="group" aria-label="Edit as">
            {(['form', 'yaml'] as const).map((mode) => (
              <Button key={mode} size="sm" variant={editing.mode === mode ? 'default' : 'outline'} aria-pressed={editing.mode === mode} onClick={() => setEditing({ ...editing, mode })}>
                {mode === 'form' ? 'Form' : 'YAML'}
              </Button>
            ))}
          </div>
        </div>
        {editing.mode === 'yaml' ? (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">
              {target.kind === 'section'
                ? `The whole ${noun} value, as under its key in semantic.yaml. Saving replaces it with this text (blank removes it); edits in the form tab are not sent.`
                : `The whole ${noun}, every field. Saving replaces it with this text; edits in the form tab are not sent.`}
            </p>
            <FragmentYaml
              key={editing.opened}
              label={`${noun} YAML`}
              value={editing.yaml}
              onChange={(yaml) => setEditing((e) => (e ? { ...e, yaml } : e))}
              onSave={submit}
              prefix={issuePrefix}
              issues={problem?.issues ?? NO_ISSUES}
            />
          </div>
        ) : (
          form(editing)
        )}
        {editing.mode === 'form' && target.kind === 'item' && PARTIAL_FORMS.includes(target.list) && (
          <p className="text-xs text-muted-foreground">Fields not shown here are kept as they are; use YAML to change them.</p>
        )}
        {problem && (
          <div className="space-y-1 text-sm text-destructive" data-testid="semantic-problem">
            <p>{problem.message}</p>
            {listed.length > 0 && (
              <ul className="list-disc pl-5">
                {listed.map((issue, i) => (
                  <li key={i}>{issueText(issue as OrgConfigIssue)}</li>
                ))}
              </ul>
            )}
            {problem.stale && (
              <Button size="sm" variant="outline" onClick={() => void load()}>
                Reload
              </Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={saving || tooLong} onClick={submit}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Save
          </Button>
          <Button size="sm" variant="outline" disabled={saving} onClick={() => setEditing(null)}>
            <X className="h-4 w-4" />
            Cancel
          </Button>
          {!isNew &&
            (confirmDelete ? (
              <Button size="sm" variant="destructive" disabled={saving} onClick={() => void save({ ...at(target), delete: true })}>
                {target.kind === 'section' ? `Remove ${noun}` : `Delete this ${noun}`}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setConfirmDelete(true)}>
                <Trash2 className="h-4 w-4" />
                {target.kind === 'section' ? 'Remove' : 'Delete'}
              </Button>
            ))}
        </div>
      </div>
    );
  };

  const editingItem = (list: SemanticList, index: number | null) => editing?.target.kind === 'item' && editing.target.list === list && editing.target.index === index;

  return (
    <div className="space-y-6">
      {loaded.packManaged && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          This config was installed from the deployment&apos;s pack. Once you save here, later deploys no longer update it from the pack.
        </p>
      )}
      <KeepCurrent />
      {LISTS.map(({ list, title, noun, hint }) => (
        <section key={list} className="space-y-2" data-testid={`semantic-${list}`}>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold">
              {title} ({loaded.items[list].length})
            </h2>
            <Button size="sm" variant="outline" className="ml-auto" disabled={saving} onClick={() => open(list, null)}>
              <Plus className="h-4 w-4" />
              Add {noun}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{hint}</p>
          {editingItem(list, null) && editor(noun)}
          <ul className="divide-y rounded-md border">
            {loaded.items[list].length === 0 && <li className="p-3 text-sm text-muted-foreground">None yet.</li>}
            {loaded.items[list].map((item) => (
              <li key={item.index} className="space-y-2 p-3">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm">{item.title || '(unnamed)'}</p>
                    {item.description && <p className="line-clamp-2 text-xs text-muted-foreground">{item.description}</p>}
                  </div>
                  <ViewInFile line={item.line} name={item.title || noun} />
                  <Button size="sm" variant="ghost" aria-label={`Edit ${item.title}`} disabled={saving} onClick={() => open(list, item)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                </div>
                {editingItem(list, item.index) && editor(noun)}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <div className="space-y-4">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">Prompt wording</h2>
          <p className="text-xs text-muted-foreground">Org-specific text the prompts add. Each is optional; unset, the prompts use generic wording or leave it out.</p>
        </div>
        {SECTIONS.map(({ section, title, noun }) => (
          <section key={section} className="space-y-2 rounded-md border p-3" data-testid={`semantic-${section}`}>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="text-sm font-semibold">{title}</h3>
                <p className="text-xs text-muted-foreground">{semanticHint(section)}</p>
              </div>
              <ViewInFile line={loaded.sections[section].line} name={title} />
              <Button size="sm" variant="ghost" aria-label={`Edit ${noun}`} disabled={saving} onClick={() => openSection(section)}>
                <Pencil className="h-4 w-4" />
              </Button>
            </div>
            <SectionSummary section={section} loaded={loaded} />
            {editing?.target.kind === 'section' && editing.target.section === section && editor(noun)}
          </section>
        ))}
      </div>
    </div>
  );
}
