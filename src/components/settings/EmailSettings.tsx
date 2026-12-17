'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import { SaveCompanyFirst } from './SaveCompanyFirst';
import { TestEmailSender } from './TestEmailSender';

// Settings → Admin → Email, over GET/PUT /api/admin/email, with the test send
// (/api/admin/test-email) under it. The Resend key and SMTP password are picked
// from the org secrets (Settings → Admin → Secrets) by reference; no credential
// is ever typed or shown here. Modelled on LlmSettings.

type Provider = 'resend' | 'smtp';

/** The stored section as GET returns it (defaults applied). */
interface StoredEmail {
  provider: Provider;
  from: string;
  replyTo?: string;
  resend?: { apiKeyRef: string };
  smtp?: { host: string; port: number; secure: boolean; username?: string; passwordRef?: string };
}

interface Loaded {
  version: number | null;
  packOwned: boolean;
  email: StoredEmail | null;
  error: string | null;
  /** Only the deployment's own org falls back to the deployment's sender. */
  deploymentDefaults: boolean;
}

interface Form {
  provider: Provider;
  from: string;
  replyTo: string;
  apiKeyRef: string;
  host: string;
  port: string;
  secure: boolean;
  username: string;
  passwordRef: string;
}

interface Problem {
  message: string;
  issues: string[];
}

function formFrom(email: StoredEmail | null): Form {
  return {
    provider: email?.provider ?? 'resend',
    from: email?.from ?? '',
    replyTo: email?.replyTo ?? '',
    apiKeyRef: email?.resend?.apiKeyRef ?? '',
    host: email?.smtp?.host ?? '',
    port: String(email?.smtp?.port ?? 587),
    secure: email?.smtp?.secure ?? false,
    username: email?.smtp?.username ?? '',
    passwordRef: email?.smtp?.passwordRef ?? '',
  };
}

const optional = (value: string) => value.trim() || undefined;

/** What the API takes: only the chosen provider's block, blank optional fields left out. */
function toRequest(form: Form) {
  const base = { provider: form.provider, from: form.from.trim(), replyTo: optional(form.replyTo) };
  if (form.provider === 'resend') return { ...base, resend: { apiKeyRef: form.apiKeyRef } };
  const port = Number(form.port.trim());
  return {
    ...base,
    smtp: {
      host: form.host.trim(),
      // A non-number goes as-is, for the schema to name.
      port: form.port.trim() && Number.isFinite(port) ? port : form.port,
      secure: form.secure,
      username: optional(form.username),
      passwordRef: optional(form.passwordRef),
    },
  };
}

function problemFrom(data: { error?: string; issues?: { path?: string; message: string }[] }, fallback: string): Problem {
  return {
    message: data.error ?? fallback,
    issues: (data.issues ?? []).map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)),
  };
}

interface EmailData {
  loaded: Loaded;
  secretNames: string[];
  secretsAvailable: boolean;
}

async function fetchEmailData(): Promise<EmailData> {
  const [res, secretsRes] = await Promise.all([fetch('/api/admin/email'), fetch('/api/admin/org-secrets')]);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'Could not load the email settings');
  // Without the secrets list the form still works: a stored reference stays selectable.
  const secrets = secretsRes.ok ? await secretsRes.json().catch(() => null) : null;
  return {
    loaded: data as Loaded,
    secretNames: (secrets?.secrets ?? []).map((s: { name: string }) => s.name),
    secretsAvailable: secrets?.available !== false,
  };
}

function loadErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Could not load the email settings';
}

export function EmailSettings() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretsAvailable, setSecretsAvailable] = useState(true);
  const [form, setForm] = useState<Form>(() => formFrom(null));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<(Problem & { stale: boolean }) | null>(null);
  const id = useId();
  // Incremented by load() so the initial-fetch effect can ignore a stale result
  // when the user triggers a reload before the first fetch settles.
  const loadGenRef = useRef(0);

  // Initial fetch: runs once on mount. Uses a `live` flag so a result that
  // arrives after unmount is silently dropped (no setState on dead component).
  // Separated from load() so the effect has no setState in its body.
  useEffect(() => {
    let live = true;
    const gen = ++loadGenRef.current;
    fetchEmailData().then(
      ({ loaded: data, secretNames: names, secretsAvailable: available }) => {
        if (!live || gen !== loadGenRef.current) return;
        setSecretNames(names);
        setSecretsAvailable(available);
        setLoaded(data);
        setForm(formFrom(data.email));
      },
      (err) => {
        if (!live || gen !== loadGenRef.current) return;
        setLoadError(loadErrorMessage(err));
      },
    );
    return () => {
      live = false;
    };
  }, []);

  // User-triggered reload: retry after a load error, and post-save reload.
  // Bumps loadGenRef so any in-flight initial fetch is ignored.
  const load = useCallback(async () => {
    setLoadError(null);
    setSaveError(null);
    const gen = ++loadGenRef.current;
    try {
      const { loaded: data, secretNames: names, secretsAvailable: available } = await fetchEmailData();
      if (gen !== loadGenRef.current) return;
      setSecretNames(names);
      setSecretsAvailable(available);
      setLoaded(data);
      setForm(formFrom(data.email));
    } catch (err) {
      if (gen !== loadGenRef.current) return;
      setLoadError(loadErrorMessage(err));
    }
  }, []);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    if (!loaded || (loaded.version === null && loaded.deploymentDefaults)) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch('/api/admin/email', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: loaded.version, email: toRequest(form) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError({ ...problemFrom(data, 'Could not save'), stale: res.status === 409 });
        return;
      }
      toast.success('Email settings saved');
      await load();
    } catch {
      setSaveError({ message: 'Could not save', issues: [], stale: false });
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

  // Another org saves its first version here (PUT /api/admin/email); the deployment's starts on Company & sign-in.
  if (loaded.version === null && loaded.deploymentDefaults) {
    return (
      <div className="space-y-6">
        <SaveCompanyFirst
          meanwhile={loaded.deploymentDefaults ? "email goes out through this deployment's sender" : 'email stays off'}
          then="set up the sender here"
        />
        <TestEmailSender />
      </div>
    );
  }

  if (loaded.error) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          The stored email settings don&apos;t validate, so they can&apos;t be edited here. Fix them through the org
          config import.
        </p>
        <pre className="whitespace-pre-wrap text-xs text-muted-foreground">{loaded.error}</pre>
      </div>
    );
  }

  const refs = secretNames.map(orgSecretRef);
  // A stored reference that isn't a listed org secret (deleted since) stays selectable, so saving doesn't drop it.
  const optionsWith = (current: string) => (current && !refs.includes(current) ? [current, ...refs] : refs);
  const secretSelect = (key: 'apiKeyRef' | 'passwordRef', label: string, placeholder: string) => (
    <div className="space-y-2">
      <Label htmlFor={`${id}-${key}`}>{label}</Label>
      <div className="flex flex-wrap items-center gap-3">
        <select
          id={`${id}-${key}`}
          value={form[key]}
          onChange={(e) => set(key, e.target.value)}
          className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
        >
          <option value="">{placeholder}</option>
          {optionsWith(form[key]).map((ref) => (
            <option key={ref} value={ref}>
              {refs.includes(ref) ? ref : `${ref} (not an org secret)`}
            </option>
          ))}
        </select>
        <Link href="/settings/admin/secrets" className="text-xs underline">
          Manage secrets
        </Link>
      </div>
    </div>
  );
  const text = (key: 'from' | 'replyTo' | 'host' | 'port' | 'username', label: string, placeholder: string, optionalField = false) => (
    <div className="space-y-2">
      <Label htmlFor={`${id}-${key}`}>
        {label} {optionalField && <span className="text-muted-foreground">(optional)</span>}
      </Label>
      <Input
        id={`${id}-${key}`}
        value={form[key]}
        onChange={(e) => set(key, e.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        className="max-w-sm"
      />
    </div>
  );

  return (
    <div className="space-y-8">
      <form
        className="space-y-6"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        {loaded.packOwned && (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            This config comes from the deployment&apos;s pack. Saving makes this config admin-owned; the pack will no
            longer re-sync.
          </p>
        )}
        {!loaded.email &&
          (loaded.deploymentDefaults ? (
            <p className="rounded-md border p-3 text-sm text-muted-foreground">
              No email settings are saved, so email goes out through this deployment&apos;s sender, if it has one.
              Saving here replaces it with the sender below.
            </p>
          ) : (
            <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
              No sender is set up, so this organization sends no email. Save the provider&apos;s key or password as an
              org secret, fill in the sender below, and save.
            </p>
          ))}

        <fieldset className="space-y-4">
          <legend className="text-sm font-medium">Sender</legend>
          <div className="space-y-2">
            <Label htmlFor={`${id}-provider`}>Provider</Label>
            <select
              id={`${id}-provider`}
              value={form.provider}
              onChange={(e) => set('provider', e.target.value as Provider)}
              className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
            >
              <option value="resend">Resend</option>
              <option value="smtp">SMTP</option>
            </select>
          </div>
          {text('from', 'From address', 'noreply@example.com')}
          <p className="text-xs text-muted-foreground">
            On a domain with SPF and DKIM set up for the provider. The product name is the sender name.
          </p>
          {text('replyTo', 'Reply-to address', 'help@example.com', true)}
        </fieldset>

        {form.provider === 'resend' ? (
          <fieldset className="space-y-4">
            <legend className="text-sm font-medium">Resend</legend>
            {secretSelect('apiKeyRef', 'API key', 'Choose an org secret…')}
          </fieldset>
        ) : (
          <fieldset className="space-y-4">
            <legend className="text-sm font-medium">SMTP</legend>
            {text('host', 'Host', 'smtp.example.com')}
            {text('port', 'Port', '587')}
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.secure} onChange={(e) => set('secure', e.target.checked)} />
              TLS from the first byte (port 465). When off, uses STARTTLS.
            </label>
            {text('username', 'Username', 'mailer', true)}
            {secretSelect('passwordRef', 'Password', 'None (no authentication)')}
            <p className="text-xs text-muted-foreground">Set the username and password together, or neither.</p>
          </fieldset>
        )}
        {!secretsAvailable && (
          <p className="text-xs text-muted-foreground">Org secrets are off on this deployment: ENCRYPTION_SECRET isn&apos;t set.</p>
        )}

        {saveError && (
          <div role="alert" className="space-y-1 text-sm text-destructive">
            <p>{saveError.message}</p>
            {saveError.issues.length > 0 && (
              <ul className="list-disc pl-5 text-xs">
                {saveError.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            )}
            {saveError.stale && (
              <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
                Reload
              </Button>
            )}
          </div>
        )}

        <Button type="submit" disabled={saving}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save
        </Button>
      </form>

      <section className="space-y-3 border-t pt-6">
        <h3 className="text-sm font-medium">Test</h3>
        {/* Remounted on each save, so it shows the sender just saved. */}
        <TestEmailSender key={loaded.version} />
      </section>
    </div>
  );
}
