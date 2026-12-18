'use client';

import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { FlaskConical, Loader2, Plus, Save } from 'lucide-react';
import { toast } from 'sonner';
import { isMap, parseDocument, stringify } from 'yaml';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { ConnectorField, ConnectorFormSpec, ConnectorSettingsIssue } from '@/lib/org-config/connector-form';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import { connectorDescription } from './connector-descriptions';
import { McpServersEditor } from './McpServersEditor';
import { OrgSecretInput } from './OrgSecretInput';
import { SaveCompanyFirst } from './SaveCompanyFirst';

// Settings → Admin → Connectors, over /api/admin/connectors. One generic form
// per integration, generated server-side from its schema; fields the form
// can't render are edited in the connector's YAML. Secrets are picked from the
// org secrets by reference, and set or rotated with OrgSecretInput; no value
// is ever shown here.

type Settings = Record<string, unknown>;

const SECRET_REF_PREFIX = 'secret:';

export interface ConnectorInfo {
  name: string;
  configured: boolean;
  settings: Settings | null;
  yaml: string;
  issues: ConnectorSettingsIssue[];
  form: ConnectorFormSpec;
  /** What to do in the service and here to set it up (connector-setup-steps.ts). */
  setupSteps: string[];
  /** Where the service sends this org's events (Slack's Event Subscriptions Request URL). */
  webhookUrl?: string;
  /** A connector an admin connects with OAuth (Bolt): its connection, never its tokens. */
  oauth?: { connected: boolean; stored: boolean; connectedBy: string | null; connectedAt: string | null };
}

interface Loaded {
  version: number | null;
  packOwned: boolean;
  error: string | null;
  connectors: ConnectorInfo[];
}

interface CheckResult {
  ok: boolean;
  issues: ConnectorSettingsIssue[];
  connectors: { type: string; status: string }[];
  secrets: { field: string; ref: string; problem: string | null }[];
}

type SaveError = { message: string; issues: string[]; stale: boolean };

type Edit = { settings: Settings } | { yaml: string };

/** The callback's outcome codes (oauth/callback). Text lives here: the query is anyone's to write. */
const BOLT_OUTCOMES: Record<string, string> = {
  denied: 'Bolt access was not allowed.',
  refused: 'Bolt refused the connection. Try again.',
  no_code: 'Bolt sent no authorization code. Try again.',
  not_started: 'That Bolt authorization was not started from this page, or was replaced by a newer one. Connect again.',
  expired: 'The Bolt authorization took too long. Connect again.',
  failed: 'Could not connect Bolt. Try again.',
  // Reconnecting runs the callback again, which retries turning it on (there is no Enable for Bolt: it has no editor until it is on).
  not_enabled: 'Bolt is connected, but turning the connector on failed. Reconnect to retry.',
  no_tools: "Bolt is connected, but listing its tools failed. Runs will retry; reconnect if it keeps failing.",
};

/** 'connected' with tools=0: the count is what a web chat run gets, after the read-only gate. */
const BOLT_NO_READ_ONLY_TOOLS = 'Bolt is connected, but it offers no read-only tools yet, so runs get none of its tools.';

/**
 * What the editor's Test does for each connector (test/route.ts): it checks the
 * settings and resolves their secrets, and never reaches the service itself.
 * MCP's per-server Test server and Bolt's Connect do.
 */
function testHelp(name: string): string {
  if (name === 'mcp') return "Test checks these settings, unsaved, and that their secrets resolve. It doesn't connect to the servers; Test server does.";
  if (name === 'bolt') return "Test checks these settings, unsaved. It doesn't call Bolt; connecting does.";
  return "Test checks these settings, unsaved, and that their secrets resolve. It doesn't call the service.";
}

function issueText(issue: { path?: string; message: string }): string {
  return issue.path ? `${issue.path}: ${issue.message}` : issue.message;
}

/** PUT /api/admin/connectors/[name]; null on success. */
async function saveConnector(name: string, expectedVersion: number, edit: Edit): Promise<SaveError | null> {
  try {
    const res = await fetch(`/api/admin/connectors/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedVersion, ...edit }),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => ({}));
    return { message: data.error ?? 'Could not save', issues: (data.issues ?? []).map(issueText), stale: res.status === 409 };
  } catch {
    return { message: 'Could not save', issues: [], stale: false };
  }
}

function enabledOf(settings: Settings | null): boolean {
  // The schema's default: a section without the key is on.
  return settings?.enabled !== false;
}

/** `only`: that connector alone, its form open (the guided setup's "Do you use dbt?"). */
export function ConnectorSettings({ only }: { only?: string } = {}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretsAvailable, setSecretsAvailable] = useState(true);
  const [editing, setEditing] = useState<string | null>(only ?? null);
  const [toAdd, setToAdd] = useState('');
  const [toggleError, setToggleError] = useState<{ name: string; error: SaveError } | null>(null);
  const [toggling, setToggling] = useState<string | null>(null);

  const loadSecrets = useCallback(async () => {
    // Without the secrets list the form still works: stored references stay selectable.
    const res = await fetch('/api/admin/org-secrets').catch(() => null);
    const secrets = res?.ok ? await res.json().catch(() => null) : null;
    setSecretNames((secrets?.secrets ?? []).map((s: { name: string }) => s.name));
    setSecretsAvailable(secrets?.available !== false);
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    setToggleError(null);
    try {
      const [res] = await Promise.all([fetch('/api/admin/connectors'), loadSecrets()]);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load connectors');
      setLoaded(data);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load connectors');
    }
  }, [loadSecrets]);

  useEffect(() => {
    void load();
  }, [load]);

  // Back from Bolt's consent page (oauth/callback): say how it went, once.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get('bolt');
    if (!outcome) return;
    const toolsParam = params.get('tools');
    const tools = toolsParam === null ? NaN : Number(toolsParam);
    if (outcome === 'connected' && tools === 0) toast.warning(BOLT_NO_READ_ONLY_TOOLS);
    else if (outcome === 'connected') toast.success(`Bolt connected${Number.isFinite(tools) ? ` (${tools} tools)` : ''}`);
    // Own keys only: ?bolt=constructor would otherwise hand the toast a function, which sonner calls to render.
    else toast.error(Object.hasOwn(BOLT_OUTCOMES, outcome) ? BOLT_OUTCOMES[outcome] : BOLT_OUTCOMES.failed);
    window.history.replaceState(null, '', window.location.pathname);
  }, []);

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

  if (loaded.version === null) {
    return (
      <SaveCompanyFirst meanwhile="connectors use this deployment's environment variables" then="manage connectors here" />
    );
  }

  if (loaded.error) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          The stored connectors can&apos;t be edited here. Fix them through the org config import.
        </p>
        <pre className="whitespace-pre-wrap text-xs text-muted-foreground">{loaded.error}</pre>
      </div>
    );
  }

  const version = loaded.version;
  const connectors = only ? loaded.connectors.filter((c) => c.name === only) : loaded.connectors;
  const configured = connectors.filter((c) => c.configured);
  const addable = connectors.filter((c) => !c.configured);
  const adding = editing !== null ? addable.find((c) => c.name === editing) : undefined;
  const editingNew = adding !== undefined;

  const toggle = async (connector: ConnectorInfo) => {
    setToggling(connector.name);
    setToggleError(null);
    const enabled = !enabledOf(connector.settings);
    const error = await saveConnector(connector.name, version, { settings: { ...connector.settings, enabled } });
    setToggling(null);
    if (error) {
      setToggleError({ name: connector.name, error });
      return;
    }
    toast.success(`${connector.name} ${enabled ? 'enabled' : 'disabled'}`);
    await load();
  };

  const editor = (connector: ConnectorInfo) => (
    <ConnectorEditor
      // Remounted on a new version, so Reload after a stale save shows (and saves over) the stored settings.
      key={`${connector.name}@${version}`}
      connector={connector}
      version={version}
      secretNames={secretNames}
      secretsAvailable={secretsAvailable}
      onSecretsChanged={loadSecrets}
      onSaved={async () => {
        setEditing(null);
        await load();
      }}
      onReload={() => void load()}
      onCancel={() => setEditing(null)}
    />
  );

  return (
    <div className="space-y-4">
      {loaded.packOwned && (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          This config comes from the deployment&apos;s pack. Saving makes this config admin-owned; the pack will no
          longer re-sync.
        </p>
      )}

      {configured.length === 0 && <p className="text-sm text-muted-foreground">No connectors are set up.</p>}

      {configured.map((connector) => {
        const enabled = enabledOf(connector.settings);
        const invalid = connector.issues.length > 0;
        return (
          <div key={connector.name} className="space-y-3 rounded-md border p-3" role="group" aria-label={connector.name}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-sm font-medium">{connector.name}</span>
              {invalid ? (
                <Badge variant="destructive">Invalid</Badge>
              ) : (
                <Badge variant={enabled ? 'default' : 'secondary'}>{enabled ? 'Enabled' : 'Disabled'}</Badge>
              )}
              <div className="ml-auto flex gap-2">
                {editing !== connector.name && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={toggling !== null}
                      onClick={() => void toggle(connector)}
                    >
                      {toggling === connector.name && <Loader2 className="h-4 w-4 animate-spin" />}
                      {enabled ? 'Disable' : 'Enable'}
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => setEditing(connector.name)}>
                      Edit
                    </Button>
                  </>
                )}
              </div>
            </div>
            <ConnectorAbout name={connector.name} />
            {connector.webhookUrl && <WebhookUrl url={connector.webhookUrl} />}
            {connector.oauth && <OAuthConnect connector={connector} onDisconnected={load} />}
            {invalid && editing !== connector.name && (
              <ul className="list-disc pl-5 text-xs text-destructive">
                {connector.issues.map((issue) => (
                  <li key={issueText(issue)}>{issueText(issue)}</li>
                ))}
              </ul>
            )}
            {toggleError?.name === connector.name && <SaveErrorView error={toggleError.error} onReload={() => void load()} />}
            {editing === connector.name && <SetupSteps steps={connector.setupSteps} open={false} />}
            {editing === connector.name && editor(connector)}
          </div>
        );
      })}

      {adding && (
        <div className="space-y-3 rounded-md border p-3" role="group" aria-label={adding.name}>
          <span className="font-mono text-sm font-medium">{adding.name}</span>
          <ConnectorAbout name={adding.name} />
          <SetupSteps steps={adding.setupSteps} open />
          {adding.webhookUrl && <WebhookUrl url={adding.webhookUrl} />}
          {/* Connecting turns it on (oauth/callback): there is nothing to fill in first. */}
          {adding.oauth ? (
            <div className="flex flex-wrap items-center gap-2">
              <OAuthConnect connector={adding} onDisconnected={load} />
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          ) : (
            editor(adding)
          )}
        </div>
      )}

      {addable.length > 0 && !editingNew && (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Connector to add"
            value={toAdd}
            onChange={(e) => setToAdd(e.target.value)}
            className="h-9 rounded-md border bg-background px-2 text-sm"
          >
            <option value="">Choose a connector…</option>
            {addable.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!toAdd}
            onClick={() => {
              setEditing(toAdd);
              setToAdd('');
            }}
          >
            <Plus className="h-4 w-4" />
            Add connector
          </Button>
          {toAdd && <p className="w-full text-xs text-muted-foreground">{connectorDescription(toAdd)?.summary}</p>}
        </div>
      )}
    </div>
  );
}

/** What the connector is and, folded, how the app uses it (connector-descriptions.ts). */
function ConnectorAbout({ name }: { name: string }) {
  const about = connectorDescription(name);
  if (!about) return null;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>
        <span className="font-medium text-foreground">{about.title}</span>: {about.summary}
      </p>
      <details>
        <summary className="cursor-pointer">How it works</summary>
        <ul className="mt-1 list-disc space-y-1 pl-5" aria-label={`How ${about.title} works`}>
          {about.howItWorks.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** Connect (or reconnect) with OAuth: POST oauth/start, then off to the service's consent page. */
function OAuthConnect({ connector, onDisconnected }: { connector: ConnectorInfo; onDisconnected: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const oauth = connector.oauth;
  if (!oauth) return null;

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/connectors/${encodeURIComponent(connector.name)}/oauth/start`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.url !== 'string') throw new Error(data.error ?? 'Could not start the connection');
      window.location.assign(data.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the connection');
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/admin/connectors/${encodeURIComponent(connector.name)}/oauth`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      setError('Could not disconnect');
      return;
    }
    toast.success(`${connector.name} disconnected`);
    await onDisconnected();
  };

  const who = oauth.connectedBy ? ` by ${oauth.connectedBy}` : '';
  const when = oauth.connectedAt ? ` on ${new Date(oauth.connectedAt).toLocaleDateString()}` : '';
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>{oauth.connected ? `Connected${who}${when}. Runs act as this account.` : 'Not connected.'}</span>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void connect()}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        {oauth.connected ? 'Reconnect' : `Connect ${connector.name === 'bolt' ? 'Bolt' : connector.name}`}
      </Button>
      {oauth.stored && (
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>
          Disconnect
        </Button>
      )}
      {error && (
        <p role="alert" className="w-full text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Open while adding a connector; folded away while editing one that is set up. */
function SetupSteps({ steps, open }: { steps: string[]; open: boolean }) {
  if (steps.length === 0) return null;
  return (
    <details open={open} className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground">Setup steps</summary>
      <ol className="mt-2 list-decimal space-y-1 pl-5">
        {steps.map((step) => (
          <li key={step}>{withCode(step)}</li>
        ))}
      </ol>
    </details>
  );
}

/** Text between backticks as code. */
function withCode(text: string): ReactNode[] {
  return text.split('`').map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className="rounded bg-muted px-1 py-0.5 font-mono">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

function WebhookUrl({ url }: { url: string }) {
  return (
    <p className="text-xs text-muted-foreground">
      Request URL (the Slack app&apos;s Event Subscriptions):{' '}
      <code className="select-all break-all rounded bg-muted px-1 py-0.5 font-mono">{url}</code>
    </p>
  );
}

function SaveErrorView({ error, onReload }: { error: SaveError; onReload: () => void }) {
  return (
    <div role="alert" className="space-y-1 text-sm text-destructive">
      <p>{error.message}</p>
      {error.issues.length > 0 && (
        <ul className="list-disc pl-5 text-xs">
          {error.issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      )}
      {error.stale && (
        <Button type="button" variant="outline" size="sm" onClick={onReload}>
          Reload
        </Button>
      )}
    </div>
  );
}

function ConnectorEditor({
  connector,
  version,
  secretNames,
  secretsAvailable,
  onSecretsChanged,
  onSaved,
  onReload,
  onCancel,
}: {
  connector: ConnectorInfo;
  version: number;
  secretNames: string[];
  secretsAvailable: boolean;
  onSecretsChanged: () => Promise<void>;
  onSaved: () => Promise<void>;
  onReload: () => void;
  onCancel: () => void;
}) {
  const [mode, setMode] = useState<'form' | 'yaml'>('form');
  const [settings, setSettings] = useState<Settings>(connector.settings ?? {});
  const [yamlText, setYamlText] = useState(connector.yaml);
  // Form edits since the YAML text was last in sync with `settings`.
  const [formDirty, setFormDirty] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<SaveError | null>(null);
  const id = useId();

  const setField = (name: string, value: unknown) => {
    setSettings((prev) => {
      const next = { ...prev };
      if (value === undefined) delete next[name];
      else next[name] = value;
      return next;
    });
    setFormDirty(true);
    setCheck(null);
  };

  const switchMode = (next: 'form' | 'yaml') => {
    setModeError(null);
    if (next === mode) return;
    if (next === 'yaml') {
      // Untouched, the stored text is kept as written (comments included).
      if (formDirty) setYamlText(Object.keys(settings).length > 0 ? stringify(settings) : '');
      setFormDirty(false);
      setMode('yaml');
      return;
    }
    const doc = parseDocument(yamlText);
    if (doc.errors.length > 0 || (doc.contents !== null && !isMap(doc.contents))) {
      setModeError(doc.errors[0]?.message ?? 'The settings must be a YAML mapping (key: value lines)');
      return;
    }
    setSettings(doc.toJS() ?? {});
    setFormDirty(false);
    setMode('form');
  };

  const edit = (): Edit => (mode === 'yaml' ? { yaml: yamlText } : { settings });
  // The mcp connector's servers have their own editor (McpServersEditor).
  const yamlOnly = connector.name === 'mcp' ? connector.form.yamlOnly.filter((name) => name !== 'servers') : connector.form.yamlOnly;

  const handleTest = async () => {
    setTesting(true);
    setCheck(null);
    setCheckError(null);
    try {
      const res = await fetch(`/api/admin/connectors/${encodeURIComponent(connector.name)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(edit()),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? 'Could not run the test');
      setCheck(data);
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : 'Could not run the test');
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveError(null);
    const error = await saveConnector(connector.name, version, edit());
    setSaving(false);
    if (error) {
      setSaveError(error);
      return;
    }
    toast.success(`${connector.name} settings saved`);
    await onSaved();
  };

  return (
    // Not a <form>: OrgSecretInput is one, and a form nested in it would submit this one too.
    <div className="space-y-4">
      <div className="flex gap-2" role="tablist" aria-label={`${connector.name} editor`}>
        {(['form', 'yaml'] as const).map((m) => (
          <Button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            variant={mode === m ? 'secondary' : 'ghost'}
            size="sm"
            onClick={() => switchMode(m)}
          >
            {m === 'form' ? 'Form' : 'YAML'}
          </Button>
        ))}
      </div>
      {modeError && (
        <p role="alert" className="text-xs text-destructive">
          Fix the YAML first: {modeError}
        </p>
      )}

      {mode === 'form' ? (
        <div className="space-y-4">
          {connector.form.fields.map((field) => (
            <FieldEditor
              key={field.name}
              id={`${id}-${field.name}`}
              field={field}
              value={settings[field.name]}
              secretNames={secretNames}
              secretsAvailable={secretsAvailable}
              onSecretsChanged={onSecretsChanged}
              onChange={(value) => setField(field.name, value)}
            />
          ))}
          {connector.name === 'mcp' && (
            <McpServersEditor
              id={`${id}-servers`}
              value={settings.servers}
              onChange={(servers) => setField('servers', servers)}
              renderSecretField={(fieldId, value, onChange) => (
                <SecretRefField
                  id={fieldId}
                  value={value}
                  secretNames={secretNames}
                  secretsAvailable={secretsAvailable}
                  onSecretsChanged={onSecretsChanged}
                  onChange={onChange}
                />
              )}
            />
          )}
          {yamlOnly.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Set {yamlOnly.map((name, i) => (
                <span key={name}>
                  {i > 0 && ', '}
                  <code>{name}</code>
                </span>
              ))}{' '}
              in the YAML tab; the form keeps whatever they are set to.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <Label htmlFor={`${id}-yaml`}>
            <span className="font-mono">integrations.{connector.name}</span>
          </Label>
          <Textarea
            id={`${id}-yaml`}
            value={yamlText}
            onChange={(e) => {
              setYamlText(e.target.value);
              setCheck(null);
            }}
            rows={10}
            spellCheck={false}
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">
            Secrets go in as references (<code>secret:NAME</code>), never as values.
          </p>
        </div>
      )}

      {check && <CheckResultView check={check} />}
      {checkError && (
        <p role="alert" className="text-sm text-destructive">
          {checkError}
        </p>
      )}
      {saveError && <SaveErrorView error={saveError} onReload={onReload} />}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={saving} onClick={() => void handleSave()}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save
        </Button>
        <Button type="button" variant="outline" disabled={testing} onClick={() => void handleTest()}>
          {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <FlaskConical className="h-4 w-4" />}
          Test
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <span className="text-xs text-muted-foreground">{testHelp(connector.name)}</span>
      </div>
    </div>
  );
}

function CheckResultView({ check }: { check: CheckResult }) {
  return (
    <div role="status" className="space-y-1 rounded-md border p-3 text-sm">
      <p className={check.ok ? 'text-green-700 dark:text-green-500' : 'text-destructive'}>
        {check.ok ? 'These settings check out.' : 'These settings have problems.'}
      </p>
      <ul className="list-disc pl-5 text-xs">
        {check.issues.map((issue) => (
          <li key={issueText(issue)} className="text-destructive">
            {issueText(issue)}
          </li>
        ))}
        {check.secrets.map((s) => (
          <li key={s.field} className={s.problem ? 'text-destructive' : undefined}>
            <code>{s.field}</code>: {s.problem ?? `${s.ref} resolves`}
          </li>
        ))}
        {check.connectors.map((c) => (
          <li key={c.type}>
            Agent tools <code>{c.type}</code>: {c.status === 'ok' ? 'on' : c.status === 'disabled' ? 'off' : 'not set up'}
          </li>
        ))}
      </ul>
    </div>
  );
}

function FieldEditor({
  id,
  field,
  value,
  secretNames,
  secretsAvailable,
  onSecretsChanged,
  onChange,
}: {
  id: string;
  field: ConnectorField;
  value: unknown;
  secretNames: string[];
  secretsAvailable: boolean;
  onSecretsChanged: () => Promise<void>;
  onChange: (value: unknown) => void;
}) {
  const help = field.description && <p className="text-xs text-muted-foreground">{field.description}</p>;
  const label = (
    <Label htmlFor={id}>
      <span className="font-mono">{field.name}</span>
    </Label>
  );

  switch (field.kind) {
    case 'boolean': {
      const checked = typeof value === 'boolean' ? value : field.defaultValue === true;
      return (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <input id={id} type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4" />
            {label}
          </div>
          {help}
        </div>
      );
    }
    case 'enum':
      return (
        <div className="space-y-1">
          {label}
          <select
            id={id}
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value || undefined)}
            className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
          >
            <option value="">{field.defaultValue !== undefined ? `Default (${String(field.defaultValue)})` : 'Not set'}</option>
            {field.options?.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          {help}
        </div>
      );
    case 'string-array':
      return (
        <div className="space-y-1">
          {label}
          <ListInput id={id} value={Array.isArray(value) ? value.map(String) : []} onChange={onChange} />
          {help}
        </div>
      );
    case 'secret':
      return (
        <div className="space-y-1">
          {label}
          <SecretRefField
            id={id}
            value={typeof value === 'string' ? value : ''}
            secretNames={secretNames}
            secretsAvailable={secretsAvailable}
            onSecretsChanged={onSecretsChanged}
            onChange={onChange}
          />
          {help}
        </div>
      );
    default:
      return (
        <div className="space-y-1">
          {label}
          <Input
            id={id}
            value={typeof value === 'string' ? value : value === undefined ? '' : String(value)}
            onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="max-w-sm"
          />
          {help}
        </div>
      );
  }
}

/** Comma-separated; its own text state so a trailing comma survives while typing. */
function ListInput({ id, value, onChange }: { id: string; value: string[]; onChange: (value: string[] | undefined) => void }) {
  const [text, setText] = useState(value.join(', '));
  return (
    <Input
      id={id}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const items = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
        onChange(items.length > 0 ? items : undefined);
      }}
      placeholder="Comma-separated"
      autoComplete="off"
      spellCheck={false}
      className="max-w-sm"
    />
  );
}

function SecretRefField({
  id,
  value,
  secretNames,
  secretsAvailable,
  onSecretsChanged,
  onChange,
}: {
  id: string;
  value: string;
  secretNames: string[];
  secretsAvailable: boolean;
  onSecretsChanged: () => Promise<void>;
  onChange: (value: string | undefined) => void;
}) {
  const [panel, setPanel] = useState<'new' | 'rotate' | null>(null);
  const refs = secretNames.map(orgSecretRef);
  // A stored reference that isn't a listed org secret (env:NAME, or a secret
  // deleted since) stays selectable, so saving doesn't drop it.
  const options = value && !refs.includes(value) ? [value, ...refs] : refs;
  const rotatable = value.startsWith(SECRET_REF_PREFIX) ? value.slice(SECRET_REF_PREFIX.length) : null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          id={id}
          value={value}
          onChange={(e) => {
            onChange(e.target.value || undefined);
            setPanel(null);
          }}
          className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
        >
          <option value="">Choose a secret…</option>
          {options.map((ref) => (
            <option key={ref} value={ref}>
              {refs.includes(ref) ? ref : `${ref} (not an org secret)`}
            </option>
          ))}
        </select>
        {secretsAvailable && (
          <>
            <Button type="button" variant="outline" size="sm" onClick={() => setPanel(panel === 'new' ? null : 'new')}>
              New secret
            </Button>
            {rotatable && (
              <Button type="button" variant="outline" size="sm" onClick={() => setPanel(panel === 'rotate' ? null : 'rotate')}>
                {secretNames.includes(rotatable) ? 'Rotate' : 'Set value'}
              </Button>
            )}
          </>
        )}
        <Link href="/settings/admin/secrets" className="text-xs underline">
          Manage secrets
        </Link>
      </div>
      {!secretsAvailable && (
        <p className="text-xs text-muted-foreground">Org secrets are off on this deployment: ENCRYPTION_SECRET isn&apos;t set.</p>
      )}
      {panel === 'new' && (
        <OrgSecretInput
          existingNames={secretNames}
          autoFocus
          onSaved={async (saved) => {
            onChange(orgSecretRef(saved.name));
            setPanel(null);
            await onSecretsChanged();
          }}
          onStale={() => void onSecretsChanged()}
          onCancel={() => setPanel(null)}
        />
      )}
      {panel === 'rotate' && rotatable && (
        <OrgSecretInput
          name={rotatable}
          existingNames={secretNames}
          autoFocus
          onSaved={async () => {
            setPanel(null);
            await onSecretsChanged();
          }}
          onCancel={() => setPanel(null)}
        />
      )}
    </div>
  );
}
