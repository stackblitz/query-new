'use client';

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, CircleHelp, ClipboardPaste, FileUp, Loader2, PlugZap, Save, Sparkles, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ChipInput } from '@/components/ui/chip-input';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { SpreadsheetInput } from './SpreadsheetInput';
import { ConnectionHelp, ConnectionSetupGuide } from './ConnectionSetupGuide';
import {
  CONNECTION_ID_PATTERN,
  LEGACY_WAREHOUSE_CONNECTION_ID,
  LEGACY_WAREHOUSE_CONNECTION_TYPE,
  LEGACY_WAREHOUSE_TYPE_MESSAGE,
} from '@/lib/org-config/connections-schema';
import { COMPANY_SETTINGS_PATH, DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';
import { isLocalOnly } from '@/lib/app-url';
import { ORG_SECRET_MAX_BYTES, orgSecretRef } from '@/lib/org-config/secret-names';
import {
  CONNECTION_FORMS,
  connectionSecretName,
  initialFormValues,
  isFieldShown,
  PASTED_SECRET_KEY,
  type ConnectionFormDefinition,
  type ConnectionFormField,
  type FormValue,
  type FormValues,
} from '@/lib/warehouse/forms';
import { CONNECTION_SPECS, type ConnectionType } from '@/lib/warehouse/settings';
import type { ConnectionTestResult } from '@/lib/warehouse/types';
import { EngineAlias, EngineSearch } from './EngineSearch';

type SecretMode = 'typed' | 'stored';

interface Issue {
  path: string;
  message: string;
}

interface Problem {
  message: string;
  issues?: Issue[];
  stale?: boolean;
}

interface Loaded {
  version: number | null;
  /** A new connection is the org's first: it becomes the default. */
  first: boolean;
  /** Queries run on the SNOWFLAKE_* env today, as connection "warehouse": the first one added keeps that id. */
  envFallback: boolean;
  /** The org's connections with no description: adding one makes two, and each then needs one. */
  undescribed: { id: string; label: string }[];
}

const STATUS_ICON = {
  pass: <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" aria-label="Passed" />,
  fail: <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-label="Failed" />,
  unknown: <CircleHelp className="h-4 w-4 shrink-0 text-muted-foreground" aria-label="Not known" />,
};

/** The add flow's steps below the `sm` breakpoint; wider screens show them all on one page. */
const STEPS = [
  { id: 'engine', label: 'Engine' },
  { id: 'connect', label: 'Connect' },
  { id: 'test', label: 'Test' },
  { id: 'describe', label: 'Describe' },
] as const;
type Step = (typeof STEPS)[number]['id'];

const DESCRIBE_KEYS = ['id', 'label', 'description', 'healthCheck'];

// Narrower than Tailwind's `sm` (40rem), written like MOBILE_QUERY.
const NARROW_QUERY = 'not all and (min-width: 40rem)';

function subscribeNarrow(callback: () => void) {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener('change', callback);
  return () => query.removeEventListener('change', callback);
}

/** Below `sm`? JS rather than CSS because the stepper changes what the buttons do, not only what shows. */
function useNarrow() {
  return useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia(NARROW_QUERY).matches,
    () => false
  );
}

// What file.text() puts where bytes aren't valid UTF-8: a binary key file would be stored mangled.
const NOT_TEXT = '\uFFFD';

/** "Marketing (GA4)" → "marketing_ga4": a connection id, as CONNECTION_ID_PATTERN takes it. */
export function slugFromLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize('NFKD')
    // é → e: drop the combining marks NFKD splits off.
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (/^[a-z]/.test(slug) ? slug : slug ? `db_${slug}` : '').slice(0, 40).replace(/_+$/, '');
}

/** The question the toast after adding a database suggests asking first: one only that database answers. */
export function suggestedFirstQuestion(label: string): string {
  return `What's in ${label.trim()}? Show me its main tables and a few questions they can answer.`;
}

const isUnset = (value: FormValue) => value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/** One line on the whole test: a role that can change data doesn't stop the connection working. */
function summary(result: ConnectionTestResult): string {
  if (result.ok) return 'Connection works.';
  const failed = result.checks.filter((c) => c.status === 'fail');
  return failed.every((c) => c.id === 'readOnly') ? 'Connection works, but the user can change data.' : 'Connection has problems.';
}

/** What "Draft from schema" filled in: the description it replaced, for Undo, and what the snapshot read. */
interface DescriptionDrafted {
  previous: string;
  tables: number;
  notes: string[];
}

interface OrgSecretList {
  available: boolean;
  names: string[];
}

/** The org's secret names for the pickers; null when they can't be read. */
async function fetchOrgSecrets(): Promise<OrgSecretList | null> {
  try {
    const res = await fetch('/api/admin/org-secrets');
    const data = await res.json();
    if (!res.ok) return null;
    return { available: data.available !== false, names: (data.secrets ?? []).map((s: { name: string }) => s.name) };
  } catch {
    return null;
  }
}

interface SavedConnection {
  connection: { id: string; type: ConnectionType; label: string; description?: string; healthCheck?: boolean };
  values: FormValues;
}

/** What the form starts from: a saved connection (edit), or the org's version and whether it has none yet (add). */
async function fetchEditorData(connectionId: string | undefined): Promise<{ loaded: Loaded; saved?: SavedConnection } | { error: string }> {
  try {
    if (connectionId !== undefined) {
      const res = await fetch(`/api/admin/databases/${encodeURIComponent(connectionId)}`);
      const data = await res.json();
      if (!res.ok) return { error: data.error ?? 'Could not load the connection' };
      return { loaded: { version: data.version, first: false, envFallback: false, undescribed: [] }, saved: { connection: data.connection, values: data.values } };
    }
    const res = await fetch('/api/admin/databases');
    const data = await res.json();
    if (!res.ok) return { error: data.error ?? 'Could not load the databases' };
    const connections: { id: string; label: string; description?: string }[] = data.connections;
    return {
      loaded: {
        version: data.version,
        first: connections.length === 0,
        envFallback: data.envFallback === true,
        undescribed: connections.filter((c) => !c.description).map(({ id, label }) => ({ id, label })),
      },
    };
  } catch {
    return { error: connectionId !== undefined ? 'Could not load the connection' : 'Could not load the databases' };
  }
}

/** A secret reference picker: the current reference, or any stored org secret. */
function SecretRefSelect({ id, value, names, onChange }: { id: string; value: string; names: string[]; onChange: (ref: string) => void }) {
  const refs = names.map(orgSecretRef);
  return (
    <NativeSelect id={id} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose a secret…</option>
      {value && !refs.includes(value) && <option value={value}>{value}</option>}
      {refs.map((ref) => (
        <option key={ref} value={ref}>
          {ref}
        </option>
      ))}
    </NativeSelect>
  );
}

/** The engines this build connects to, to pick one for a new connection. */
function EnginePicker({ onPick }: { onPick: (type: ConnectionType) => void }) {
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">Choose the engine</p>
      <EngineSearch
        renderEngine={(type, alias) => (
          <Button variant="outline" className="h-full w-full flex-col items-start justify-center gap-0.5" onClick={() => onPick(type)}>
            {type === 'spreadsheet' ? 'Upload spreadsheet' : CONNECTION_SPECS[type].label}
            <EngineAlias alias={alias} />
          </Button>
        )}
      />
    </div>
  );
}

/**
 * Settings → Databases' add and edit form (W.10): every engine's
 * fields come from its form definition (CONNECTION_FORMS), so there is no
 * per-engine UI. "Test connection" runs on the unsaved values
 * (POST /api/admin/databases/test-connection); Save is enabled after a passing
 * test, or through "Save without a passing test".
 *
 * A secret typed in is sent with the test or the save only, and stored as an
 * org secret named after the connection (connectionSecretName) by the save;
 * the form never gets a secret back. Its input is uncontrolled, like
 * OrgSecretInput's, so the value never lands in the DOM's value attribute.
 *
 * Below `sm` the add flow is a stepper: Engine, Connect, Test,
 * Describe. The steps not shown stay mounted, hidden, so what was entered
 * (typed secrets included) survives moving back and forth, and a refusal
 * sends the admin to the step with the field at fault.
 *
 * The engine's setup guide sits beside the Connect fields, folded
 * under them below `sm`, its SQL naming what the fields hold (setupGuideFor).
 *
 * A new connection's fields can be filled from a pasted connection string,
 * URL or key file (the form's `parse`): the secret in it becomes the
 * typed secret, never a field's value, and the box is cleared once read.
 */
export function ConnectionEditor({
  connectionId,
  initialType,
  onUseSpreadsheet,
  versionBump,
  onSaved,
}: {
  connectionId?: string;
  initialType?: ConnectionType | null;
  onUseSpreadsheet?: () => void;
  /**
   * A save made beside the form (the edit page's Danger zone: enable or
   * disable, which the form doesn't edit) that replaced version `from` with
   * `to`. The form saves on `to` only when it loaded `from`, so it never
   * skips anyone else's save.
   */
  versionBump?: { from: number; to: number } | null;
  /** After a save, instead of going back to Settings → Databases: the guided setup moves on. */
  onSaved?: () => void;
}) {
  const router = useRouter();
  const uid = useId();
  const editing = connectionId !== undefined;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [type, setType] = useState<ConnectionType | null>(initialType ?? null);
  const [label, setLabel] = useState('');
  const [id, setId] = useState(connectionId ?? '');
  const [idEdited, setIdEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [otherDescriptions, setOtherDescriptions] = useState<Record<string, string>>({});
  const [healthCheck, setHealthCheck] = useState(true);
  const [values, setValues] = useState<FormValues>(() => (initialType ? initialFormValues(CONNECTION_FORMS[initialType]) : {}));
  const [secretModes, setSecretModes] = useState<Record<string, SecretMode>>({});
  const typedSecrets = useRef<Record<string, string>>({});
  const [typedPresent, setTypedPresent] = useState<Record<string, boolean>>({});
  const [loadedFiles, setLoadedFiles] = useState<Record<string, string>>({});
  const [savedRefs, setSavedRefs] = useState<FormValues>({});
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretsAvailable, setSecretsAvailable] = useState(true);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [drafted, setDrafted] = useState<DescriptionDrafted | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  // Uncontrolled, like the secret inputs: what is pasted may hold a password.
  const pasteRef = useRef<HTMLTextAreaElement>(null);
  const [pasteNote, setPasteNote] = useState<{ ok: boolean; message: string } | null>(null);
  // Bumped to remount a typed secret's input empty when a paste fills its value.
  const [secretInputRounds, setSecretInputRounds] = useState<Record<string, number>>({});
  const [step, setStep] = useState<Step>(initialType ? 'connect' : 'engine');
  const narrow = useNarrow();
  const spreadsheet = type === 'spreadsheet';
  const guided = Boolean(onSaved);
  const stepper = narrow && !editing && !spreadsheet && !guided;
  // Bumped by every test and every edit: a test's answer is shown only if nothing changed since it was sent.
  const testRun = useRef(0);

  const form: ConnectionFormDefinition | null = type ? CONNECTION_FORMS[type] : null;

  const applySecrets = useCallback((secrets: OrgSecretList | null) => {
    // Without the list the pickers offer only the current reference; typing a secret still works.
    if (!secrets) return;
    setSecretsAvailable(secrets.available);
    setSecretNames(secrets.names);
  }, []);

  const applyLoaded = useCallback((got: Awaited<ReturnType<typeof fetchEditorData>>) => {
    // A test still on its way is about what is being replaced.
    testRun.current++;
    if ('error' in got) {
      setLoadError(got.error);
      return;
    }
    setLoadError(null);
    setProblem(null);
    setResult(null);
    setLoaded(got.loaded);
    if (!got.saved) return;
    const { connection, values } = got.saved;
    setType(connection.type);
    setLabel(connection.label);
    setDescription(connection.description ?? '');
    setDrafted(null);
    setDraftError(null);
    setHealthCheck(connection.healthCheck !== false);
    setValues(values);
    setSavedRefs(values);
    // A saved secret field keeps its reference until the admin types a new value.
    const form = CONNECTION_FORMS[connection.type];
    setSecretModes(Object.fromEntries(form.fields.filter((f) => f.kind === 'secret').map((f) => [f.key, values[f.key] ? 'stored' : 'typed'])));
  }, []);

  const load = useCallback(() => fetchEditorData(connectionId).then(applyLoaded), [connectionId, applyLoaded]);

  useEffect(() => {
    // State is set in the callbacks only, once the requests answer.
    void fetchEditorData(connectionId).then(applyLoaded);
    void fetchOrgSecrets().then(applySecrets);
  }, [connectionId, applyLoaded, applySecrets]);

  /** Any edit: a test result is about the values it tested, including one still on its way. */
  const changed = () => {
    setResult(null);
    testRun.current++;
  };

  const setValue = (key: string, value: FormValue) => {
    setValues((v) => ({ ...v, [key]: value }));
    changed();
  };

  const pickType = (picked: ConnectionType) => {
    setType(picked);
    setValues(initialFormValues(CONNECTION_FORMS[picked]));
    setSecretModes({});
    typedSecrets.current = {};
    setTypedPresent({});
    setLoadedFiles({});
    setPasteNote(null);
    // The stepper keeps the Connect step mounted across engines, the box with it.
    if (pasteRef.current) pasteRef.current.value = '';
    changed();
    setStep('connect');
  };

  const modeOf = (key: string): SecretMode => (secretsAvailable ? (secretModes[key] ?? 'typed') : 'stored');

  const setTyped = (key: string, value: string, file?: string) => {
    typedSecrets.current[key] = value;
    setTypedPresent((p) => ({ ...p, [key]: value.length > 0 }));
    setLoadedFiles((f) => {
      const { [key]: _was, ...rest } = f;
      return file ? { ...rest, [key]: file } : rest;
    });
    changed();
  };

  const handleFile = async (key: string, file: File | undefined) => {
    if (!file) return;
    if (file.size > ORG_SECRET_MAX_BYTES) {
      setProblem({ message: `The file is larger than ${ORG_SECRET_MAX_BYTES} bytes.` });
      return;
    }
    const text = await file.text().catch(() => null);
    if (text === null || text.includes(NOT_TEXT)) {
      setProblem({ message: "This file isn't text. Load a PEM, JSON or other text file." });
      return;
    }
    setTyped(key, text, file.name);
  };

  /** Fills the fields from the paste box. A message never quotes the pasted text: it may hold a password. */
  const applyPaste = () => {
    if (!form || !type) return;
    const box = pasteRef.current;
    if (!box) return;
    const pasted = box.value;
    // Emptied whether or not it reads: it may hold a password, in plain text.
    box.value = '';
    const parsed = pasted.trim() ? form.parse(pasted) : null;
    if (!parsed) {
      setPasteNote({ ok: false, message: `That isn't a ${CONNECTION_SPECS[type].label} connection string, URL or key file this form can read.` });
      return;
    }
    // The form's own fields only, and no secret field: a pasted secret goes in as typed, below.
    const fillable = new Set(form.fields.filter((f) => f.kind !== 'secret').map((f) => f.key));
    const filled = Object.fromEntries(Object.entries(parsed.values).filter(([key]) => fillable.has(key)));
    const next = { ...values, ...filled };
    setValues(next);
    changed();
    const labels = form.fields.filter((f) => f.key in filled && isFieldShown(f, next)).map((f) => f.label);
    let note = '';
    const secretField = form.fields.find((f) => f.key === PASTED_SECRET_KEY);
    if (parsed.secret && secretField) {
      if (secretsAvailable) {
        setSecretModes((m) => ({ ...m, [PASTED_SECRET_KEY]: 'typed' }));
        setTyped(PASTED_SECRET_KEY, parsed.secret, 'the pasted text');
        setSecretInputRounds((r) => ({ ...r, [PASTED_SECRET_KEY]: (r[PASTED_SECRET_KEY] ?? 0) + 1 }));
        labels.push(secretField.label);
      } else {
        note = ` Org secrets can't be stored here: choose the stored secret for ${secretField.label}.`;
      }
    }
    setPasteNote({ ok: true, message: `Filled ${labels.join(', ')} from the pasted text.${note}` });
  };

  // Saved SQL names the env connection "warehouse" (POST /api/admin/databases refuses another id).
  const keepsLegacyId = !editing && loaded?.first === true && loaded.envFallback;
  const effectiveId = editing ? connectionId : keepsLegacyId ? LEGACY_WAREHOUSE_CONNECTION_ID : idEdited ? id : slugFromLabel(label);
  // It takes the env connection's place, so it is the same engine (POST /api/admin/databases refuses another).
  const notLegacyType = keepsLegacyId && type !== null && type !== LEGACY_WAREHOUSE_CONNECTION_TYPE;
  const shown = form ? form.fields.filter((f) => isFieldShown(f, values)) : [];

  // Issues name a form field, or (from the whole config's validation) its org.yaml path.
  const prefix = `connections.${effectiveId}.`;
  const fieldOf = (path: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);

  // The other connections' descriptions this add asks for, by the org.yaml path a refusal names them with.
  const undescribed = editing ? [] : (loaded?.undescribed ?? []);
  const otherDescriptionKey = (other: string) => `connections.${other}.description`;
  const otherDescriptionKeys = undescribed.map((u) => otherDescriptionKey(u.id));

  /** The step of the earliest field a refusal names, or null when it names none of the form's. */
  const stepOf = (issues: Issue[] | undefined): Step | null => {
    const fields = (issues ?? []).map((i) => fieldOf(i.path));
    const names = (keys: string[]) => fields.some((f) => keys.some((k) => f === k || f.startsWith(`${k}.`)));
    if (names(['type'])) return 'engine';
    if (names(shown.map((f) => f.key))) return 'connect';
    if (names([...DESCRIBE_KEYS, ...otherDescriptionKeys])) return 'describe';
    return null;
  };
  const goToIssues = (issues: Issue[] | undefined) => {
    const to = stepOf(issues);
    if (to) setStep(to);
  };

  /** What the test and the save send: references in `values`, typed secrets apart. */
  const request = () => {
    const out: FormValues = {};
    const secrets: Record<string, string> = {};
    for (const field of shown) {
      if (field.kind === 'secret' && modeOf(field.key) === 'typed') {
        const typed = typedSecrets.current[field.key];
        if (typed) secrets[field.key] = typed;
        continue;
      }
      const value = values[field.key];
      if (!isUnset(value)) out[field.key] = value;
    }
    return { values: out, ...(Object.keys(secrets).length > 0 && { secrets }) };
  };

  const complete =
    form !== null &&
    shown.every((field) => {
      if (!field.required) return true;
      if (field.kind === 'secret' && modeOf(field.key) === 'typed') return typedPresent[field.key] === true;
      return !isUnset(values[field.key] ?? field.default);
    });
  const othersDescribed = undescribed.every((u) => (otherDescriptions[u.id] ?? '').trim() !== '');
  const canSave = complete && othersDescribed && !notLegacyType && label.trim() !== '' && CONNECTION_ID_PATTERN.test(effectiveId ?? '') && loaded?.version != null;

  const handleTest = async () => {
    if (!type) return;
    const run = ++testRun.current;
    setTesting(true);
    setProblem(null);
    setResult(null);
    try {
      const res = await fetch('/api/admin/databases/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, ...(editing && { connection: connectionId }), ...request() }),
      });
      const data = await res.json().catch(() => ({}));
      if (run !== testRun.current) return;
      if (!res.ok) {
        setProblem({ message: data.error ?? 'Could not test the connection', issues: data.issues });
        goToIssues(data.issues);
        return;
      }
      setResult(data);
      return data.ok === true;
    } catch {
      if (run === testRun.current) setProblem({ message: 'Could not test the connection' });
    } finally {
      setTesting(false);
    }
  };

  /** Fills the description from the saved connection's schema; nothing is saved until the form is. */
  const handleDraftDescription = async () => {
    if (!editing) return;
    setDrafting(true);
    setDraftError(null);
    setDrafted(null);
    try {
      const res = await fetch(`/api/admin/databases/${encodeURIComponent(connectionId)}/draft-description`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.description !== 'string') {
        setDraftError(data.error ?? 'Could not draft a description');
        return;
      }
      setDrafted({ previous: description, tables: data.tables ?? 0, notes: data.notes ?? [] });
      setDescription(data.description);
    } catch {
      setDraftError('Could not draft a description');
    } finally {
      setDrafting(false);
    }
  };

  const handleSave = async () => {
    if (!type || !loaded?.version) return;
    const expectedVersion = versionBump && versionBump.from === loaded.version ? versionBump.to : loaded.version;
    setSaving(true);
    setProblem(null);
    try {
      if (spreadsheet && !(await handleTest())) return;
      const common = { expectedVersion, label, ...(description.trim() && { description }), ...(!healthCheck && { healthCheck: false }), ...request() };
      const descriptions = Object.fromEntries(undescribed.map((u) => [u.id, otherDescriptions[u.id] ?? '']));
      const res = editing
        ? await fetch(`/api/admin/databases/${encodeURIComponent(connectionId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(common),
          })
        : await fetch('/api/admin/databases', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...common, id: effectiveId, type, ...(undescribed.length > 0 && { descriptions }) }),
          });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setProblem({ message: data.error ?? 'Could not save', issues: data.issues, stale: res.status === 409 });
        goToIssues(data.issues);
        return;
      }
      typedSecrets.current = {};
      if (spreadsheet) toast.success(editing ? 'Spreadsheet saved.' : 'Spreadsheet imported.');
      else if (editing) toast.success(`Saved "${label.trim()}". It applies from the next query.`);
      else toast.success(`Added "${label.trim()}".`, { description: `Try asking: "${suggestedFirstQuestion(label)}"` });
      if (onSaved) onSaved();
      else router.push(DATABASES_SETTINGS_PATH);
    } catch {
      setProblem({ message: 'Could not save' });
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!loaded) return <p className="text-sm text-muted-foreground">Loading…</p>;

  // Wide screens, and the edit page, show every section: `at` is true for all of them.
  const current: Step = type ? step : 'engine';
  const at = (s: Step) => !stepper || current === s;
  const index = STEPS.findIndex((s) => s.id === current);
  const steps = stepper && (
    <ol aria-label="Steps" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      {STEPS.map((s, i) => (
        <li key={s.id} aria-current={s.id === current ? 'step' : undefined} className={s.id === current ? 'font-medium' : 'text-muted-foreground'}>
          {i + 1}. {s.label}
        </li>
      ))}
    </ol>
  );

  if (!form || !type) {
    if (!stepper) return <EnginePicker onPick={pickType} />;
    return (
      <div className="space-y-6">
        {steps}
        <EnginePicker onPick={pickType} />
      </div>
    );
  }

  const minimal = guided || spreadsheet;
  const advanced = (field: ConnectionFormField) => guided && (['ssl.mode', 'ssl.caRef', 'runAs'].includes(field.key) || (field.kind === 'select' && field.options?.length === 1));
  const ownKeys = new Set([...DESCRIBE_KEYS, ...otherDescriptionKeys, ...shown.map((f) => f.key)]);
  const issuesFor = (key: string) => (problem?.issues ?? []).filter((i) => fieldOf(i.path) === key || fieldOf(i.path).startsWith(`${key}.`));
  const otherIssues = (problem?.issues ?? []).filter((i) => ![...ownKeys].some((k) => fieldOf(i.path) === k || fieldOf(i.path).startsWith(`${k}.`)));

  const fieldIssues = (field: string) =>
    issuesFor(field).map((issue, i) => (
      <p key={i} role="alert" className="text-xs text-destructive">
        {issue.message}
      </p>
    ));

  const renderField = (field: ConnectionFormField) => {
    const inputId = `${uid}-${field.key}`;
    const value = values[field.key];
    let control: React.ReactNode;
    if (field.kind === 'secret') {
      const mode = modeOf(field.key);
      const name = CONNECTION_ID_PATTERN.test(effectiveId ?? '') ? connectionSecretName(effectiveId!, field.key, values) : null;
      const replaces = name !== null && savedRefs[field.key] === orgSecretRef(name);
      control = (
        <div className="space-y-2">
          {secretsAvailable && (!guided || mode === 'stored') && (
            <NativeSelect
              aria-label={`${field.label}: where the value comes from`}
              value={mode}
              onChange={(e) => {
                setSecretModes((m) => ({ ...m, [field.key]: e.target.value as SecretMode }));
                // The typed input remounts empty: a value typed before must not be sent unseen.
                setTyped(field.key, '');
              }}
            >
              <option value="typed">{editing && savedRefs[field.key] ? 'Enter a new value' : 'Enter the value'}</option>
              <option value="stored">Use a stored secret</option>
            </NativeSelect>
          )}
          {mode === 'typed' ? (
            <>
              <div className="flex flex-wrap gap-2">
                <Input
                  key={secretInputRounds[field.key] ?? 0}
                  id={inputId}
                  type="password"
                  className="w-64"
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder={loadedFiles[field.key] ? `Loaded from ${loadedFiles[field.key]}` : 'Value'}
                  onChange={(e) => setTyped(field.key, e.target.value)}
                />
                {(!guided || field.key !== 'auth.secretRef' || type === 'snowflake' || type === 'bigquery') && <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-3 text-sm hover:bg-accent" title="For multi-line values such as PEM keys and JSON key files">
                  <FileUp className="h-4 w-4" />
                  Load from file
                  <input
                    type="file"
                    className="hidden"
                    aria-label={`${field.label} file`}
                    onChange={(e) => {
                      void handleFile(field.key, e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                </label>}
              </div>
              <p className="text-xs text-muted-foreground">
                {guided ? 'Saved encrypted. You won’t see it again.' : name === null
                  ? 'Stored as an org secret named after the connection when you save.'
                  : replaces
                    ? `Saving replaces the value of the org secret ${name}.`
                    : `Stored as the org secret ${name} when you save. It is never shown again.`}
              </p>
            </>
          ) : (
            <SecretRefSelect id={inputId} value={typeof value === 'string' ? value : ''} names={secretNames} onChange={(ref) => setValue(field.key, ref || undefined)} />
          )}
        </div>
      );
    } else if (field.kind === 'select') {
      control = (
        <NativeSelect id={inputId} value={String(value ?? field.default ?? '')} onChange={(e) => setValue(field.key, e.target.value || undefined)}>
          {field.default === undefined &&
            (field.required ? (
              // Without it the browser shows the first option while the value stays unset.
              <option value="" disabled>
                Choose…
              </option>
            ) : (
              <option value="">Not set</option>
            ))}
          {field.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </NativeSelect>
      );
    } else if (field.kind === 'boolean') {
      control = <input id={inputId} type="checkbox" checked={Boolean(value ?? field.default)} onChange={(e) => setValue(field.key, e.target.checked)} />;
    } else if (field.list) {
      control = (
        <ChipInput id={inputId} label={field.label} value={Array.isArray(value) ? value : []} placeholder={field.placeholder} onChange={(next) => setValue(field.key, next)} />
      );
    } else {
      control = (
        <Input
          id={inputId}
          type={field.kind === 'number' ? 'number' : 'text'}
          value={value === undefined ? '' : String(value)}
          placeholder={field.placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            const raw = e.target.value;
            setValue(field.key, raw === '' ? undefined : field.kind === 'number' ? Number(raw) : raw);
          }}
        />
      );
    }
    return (
      <div key={field.key} className="space-y-1.5">
        <Label htmlFor={inputId}>
          {field.label}
          {!field.required && <span className="font-normal text-muted-foreground">(optional)</span>}
        </Label>
        {control}
        {field.key === 'host' && typeof value === 'string' && (value === '::1' || isLocalOnly('http://' + value.replace(/\.$/, ''))) ? (
          <p role="note" className="text-sm text-muted-foreground">
            Localhost is blocked to protect services on this computer. Export a table as CSV instead of exposing your database to the internet.{' '}
            {!editing && <Button type="button" size="sm" variant="outline" onClick={onUseSpreadsheet ?? (() => pickType('spreadsheet'))}>Upload spreadsheet</Button>}
          </p>
        ) : guided && field.key === 'auth.secretRef' && values['auth.mode'] === 'password' ? null : (
          <p className="text-xs text-muted-foreground">{field.help}</p>
        )}
        {fieldIssues(field.key)}
      </div>
    );
  };

  return (
    <div className="@container space-y-6">
      {loaded.version === null && (
        <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          No org config is saved yet, so this connection can be tested but not saved. Save{' '}
          <Link href={COMPANY_SETTINGS_PATH} className="underline underline-offset-2">
            Company &amp; sign-in
          </Link>{' '}
          first.
        </p>
      )}

      {steps}
      {stepper && current === 'engine' ? (
        // Picking the same engine again keeps what was entered for it.
        <EnginePicker onPick={(picked) => (picked === type ? setStep('connect') : pickType(picked))} />
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">{CONNECTION_SPECS[type].label}</span>
          {!editing && !guided && (
            <Button variant="link" size="sm" className="h-auto p-0" disabled={saving} onClick={() => (stepper ? setStep('engine') : setType(null))}>
              {spreadsheet ? 'Choose another source' : 'Change engine'}
            </Button>
          )}
          {!editing && !spreadsheet && loaded.first && <span className="text-muted-foreground">· The first database becomes the default.</span>}
        </div>
      )}
      {notLegacyType && (
        <p role="alert" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          {LEGACY_WAREHOUSE_TYPE_MESSAGE}
        </p>
      )}

      {spreadsheet && (
        <>
          {secretsAvailable ? (
            <SpreadsheetInput editing={editing} disabled={saving} onChange={(value, name) => {
              setSecretModes({ sheetRef: 'typed' });
              setTyped('sheetRef', value);
              if (!editing && name && !label) setLabel(slugFromLabel(name) ? name.slice(0, 80) : 'Spreadsheet');
            }} />
          ) : (
            <p role="alert">Encrypted storage is required to save a spreadsheet. Set up encryption before uploading.</p>
          )}
          {fieldIssues('sheetRef')}
        </>
      )}
      <section className="space-y-4" aria-label="Describe" hidden={!at('describe')}>
        <div className="space-y-1.5">
          <Label htmlFor={`${uid}-label`}>{minimal ? 'Name for this data' : 'Label'}</Label>
          <Input id={`${uid}-label`} value={label} placeholder="Sales" autoComplete="off" disabled={saving} onChange={(e) => setLabel(e.target.value)} />
          {!editing && !minimal && <p className="text-xs text-muted-foreground">Pick a name you’ll recognize, like Sales. The id fills itself in.</p>}
          {fieldIssues('label')}
        </div>
        <details className="space-y-4" open={!minimal || !loaded.first || editing || Boolean(label && !effectiveId) || Boolean(issuesFor('id').length || issuesFor('description').length || issuesFor('healthCheck').length)}>
          <summary className="cursor-pointer text-sm font-medium">{spreadsheet ? 'Description and ID' : 'Description, ID and health checks'}</summary>
          <div className="space-y-1.5">
            <Label htmlFor={`${uid}-id`}>id</Label>
            <Input
              id={`${uid}-id`}
              value={effectiveId ?? ''}
              disabled={editing || keepsLegacyId}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setIdEdited(true);
                setId(e.target.value);
              }}
            />
            <p className="text-xs text-muted-foreground">
              Used in SQL references as <code>{effectiveId || '…'}</code>.{' '}
              {editing
                ? 'Fixed once saved.'
                : keepsLegacyId
                  ? 'Saved dashboards and scheduled queries already name the SNOWFLAKE_* connection this way, so the first database keeps it.'
                  : "Can't be changed after the first save."}
            </p>
            {fieldIssues('id')}
          </div>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={`${uid}-description`}>Description</Label>
              {editing && !spreadsheet && (
                <Button variant="outline" size="sm" onClick={() => void handleDraftDescription()} disabled={drafting}>
                  {drafting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  Draft from schema
                </Button>
              )}
            </div>
            <Textarea
              id={`${uid}-description`}
              value={description}
              rows={3}
              readOnly={drafting}
              placeholder="What lives here and when to use it, e.g. GA4 events and ad spend by campaign. No revenue."
              onChange={(e) => {
                setDescription(e.target.value);
                setDrafted(null);
              }}
            />
            <p className="text-xs text-muted-foreground">
              The agent picks a database by its description. Required once there are two or more.
              {editing && !spreadsheet && ' "Draft from schema" reads the saved connection, not unsaved changes to it.'}
            </p>
            {drafting && (
              <p role="status" className="text-xs text-muted-foreground">
                Reading the schema and drafting a description. This can take a few minutes.
              </p>
            )}
            {drafted && (
              <div role="status" className="space-y-1 text-xs text-muted-foreground">
                <p>
                  Drafted from {drafted.tables} {drafted.tables === 1 ? 'table' : 'tables'}. Review it, then save.{' '}
                  {drafted.previous.trim() && (
                    <Button
                      variant="link"
                      size="sm"
                      className="h-auto p-0 text-xs"
                      onClick={() => {
                        setDescription(drafted.previous);
                        setDrafted(null);
                      }}
                    >
                      Undo
                    </Button>
                  )}
                </p>
                {drafted.notes.map((note) => (
                  <p key={note}>{note}</p>
                ))}
              </div>
            )}
            {draftError && (
              <p role="alert" className="text-xs text-destructive">
                {draftError}
              </p>
            )}
            {fieldIssues('description')}
          </div>
          {!spreadsheet && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <input id={`${uid}-healthCheck`} type="checkbox" checked={healthCheck} onChange={(e) => setHealthCheck(e.target.checked)} />
                <Label htmlFor={`${uid}-healthCheck`}>Include in the health check</Label>
              </div>
              <p className="text-xs text-muted-foreground">
                {guided ? 'Checking a sleeping database can wake it and incur charges. Turn this off to skip automatic connection checks.' : <>
                  The health check (<code>/api/health</code>) connects to the default database. Turn this off when any connection resumes billed compute and the
                  host doesn&apos;t show it, such as Aurora Serverless v2 with auto-pause, or a custom domain in front of Neon, ClickHouse Cloud or Redshift
                  Serverless. The check then reports the database as skipped.
                </>}
              </p>
              {fieldIssues('healthCheck')}
            </div>
          )}
        </details>
        {undescribed.map((u) => (
          <div key={u.id} className="space-y-1.5">
            <Label htmlFor={`${uid}-description-${u.id}`}>Description of &ldquo;{u.label}&rdquo;</Label>
            <Textarea
              id={`${uid}-description-${u.id}`}
              value={otherDescriptions[u.id] ?? ''}
              rows={3}
              placeholder="What lives there and when to use it."
              onChange={(e) => setOtherDescriptions((d) => ({ ...d, [u.id]: e.target.value }))}
            />
            <p className="text-xs text-muted-foreground">
              &ldquo;{u.label}&rdquo; has no description yet. With two databases the agent picks one by its description, so each needs one. Saved with this
              database.
            </p>
            {fieldIssues(otherDescriptionKey(u.id))}
          </div>
        ))}
      </section>

      {!spreadsheet && !editing && at('connect') && <ConnectionHelp type={type} />}
      {!spreadsheet && <div className={guided ? 'grid gap-4' : 'grid gap-6 @xl:grid-cols-2'} hidden={!at('connect')}>
        <section className="grid content-start gap-4 sm:grid-cols-2 @xl:grid-cols-1" aria-label="Connect" hidden={!at('connect')}>
          {!editing && form.pasteHint && (
            <div className="col-span-full space-y-1.5">
              <Label htmlFor={`${uid}-paste`}>Paste a connection string, URL or key file</Label>
              <div className="flex flex-wrap items-start gap-2">
                <Textarea
                  id={`${uid}-paste`}
                  ref={pasteRef}
                  rows={2}
                  className="min-w-0 flex-1 font-mono text-xs md:text-xs"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={() => setPasteNote(null)}
                />
                <Button variant="outline" size="sm" onClick={applyPaste}>
                  <ClipboardPaste className="h-4 w-4" />
                  Fill in
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{form.pasteHint}. A password, token or key in it goes to the secret field only.</p>
              {pasteNote && (
                <p role={pasteNote.ok ? 'status' : 'alert'} className={`text-xs ${pasteNote.ok ? 'text-muted-foreground' : 'text-destructive'}`}>
                  {pasteNote.message}
                </p>
              )}
            </div>
          )}
          {shown.filter((field) => !advanced(field)).map(renderField)}
          {shown.some(advanced) && (
            <details className="col-span-full space-y-3" open={Boolean(values['ssl.mode'] && values['ssl.mode'] !== 'verify-full') || shown.some((field) => advanced(field) && issuesFor(field.key).length > 0)}>
              <summary className="cursor-pointer text-sm font-medium">Advanced connection settings</summary>
              {shown.filter(advanced).map(renderField)}
            </details>
          )}
        </section>
        <ConnectionSetupGuide type={type} values={values} folded={guided || narrow} />
      </div>}

      <div className="flex flex-wrap gap-2">
        {stepper && index > 0 && (
          <Button variant="outline" onClick={() => setStep(STEPS[index - 1].id)}>
            Back
          </Button>
        )}
        {!spreadsheet && at('test') && (
          <Button variant="outline" onClick={() => void handleTest()} disabled={!complete || testing}>
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlugZap className="h-4 w-4" />}
            Test connection
          </Button>
        )}
        {at('describe') && (
          <Button onClick={() => void handleSave()} disabled={!canSave || saving || (!spreadsheet && !result?.ok)}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {spreadsheet ? (editing ? 'Save spreadsheet' : 'Import spreadsheet') : editing ? 'Save' : 'Add database'}
          </Button>
        )}
        {!minimal && at('describe') && !result?.ok && (
          <Button variant="ghost" onClick={() => void handleSave()} disabled={!canSave || saving || testing}>
            Save without a passing test
          </Button>
        )}
        {stepper && index < STEPS.length - 1 && (
          // The test needs every required field, so Connect leads on only once they are filled.
          <Button onClick={() => setStep(STEPS[index + 1].id)} disabled={current === 'connect' && !complete}>
            Next
          </Button>
        )}
        {!guided && <Button variant="ghost" asChild>
          <Link href={DATABASES_SETTINGS_PATH}>Cancel</Link>
        </Button>}
      </div>

      {testing && at('test') && (
        <p role="status" className="text-sm text-muted-foreground">
          {spreadsheet ? 'Checking the spreadsheet…' : 'Testing read-only access. This can take up to a minute and a half.'}
        </p>
      )}

      {problem && (
        <div role="alert" className="space-y-1 text-sm text-destructive">
          <p>{problem.message}</p>
          {otherIssues.length > 0 && (
            <ul className="list-disc pl-5">
              {otherIssues.map((issue, i) => (
                <li key={i}>{issue.path ? `${issue.path}: ${issue.message}` : issue.message}</li>
              ))}
            </ul>
          )}
          {problem.stale && (
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Reload
            </Button>
          )}
        </div>
      )}

      {result && at('test') && (
        <div className="space-y-2">
          <p className="text-sm font-medium">{summary(result)}</p>
          <ul className="divide-y rounded-md border" aria-label="Connection checks">
            {result.checks.map((check) => (
              <li key={check.id} className="flex items-start gap-3 p-3 text-sm">
                {STATUS_ICON[check.status]}
                <div className="min-w-0 space-y-1">
                  <p className="font-medium">{check.label}</p>
                  <p className="text-muted-foreground">{check.message}</p>
                  {check.notes?.map((note) => (
                    <p key={note} className="text-xs text-muted-foreground">
                      {note}
                    </p>
                  ))}
                  {check.fix && check.status !== 'pass' && (
                    <details>
                      <summary className="cursor-pointer text-xs">How to fix</summary>
                      <pre className="mt-1 overflow-x-auto rounded bg-muted p-2 text-xs">{check.fix}</pre>
                    </details>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
