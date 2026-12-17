'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { Loader2, Plus, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { isConsumerEmailDomain } from '@/lib/auth/consumer-email-domains';
import { DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import { ConsumerDomainConfirm } from './ConsumerDomainConfirm';

// Settings → Admin → Company & sign-in, over GET/PUT /api/admin/company.
// Client secrets are picked from the org secrets (Settings → Admin → Secrets)
// by reference; no value is ever typed or shown here.

type Provider = { type: string } & Record<string, string | undefined>;

interface SignInSettings {
  displayName?: string;
  allowedEmailDomains: string[];
  providers: Provider[];
}

interface Loaded {
  version: number | null;
  packOwned: boolean;
  signIn: SignInSettings | null;
  error: string | null;
  /** Stored sign-in methods the server leaves out, so not shown here: saving removes them. */
  leftOut: string[];
  /** Whether the deployment's AUTH_* methods apply with none listed: only for the deployment's own org. */
  deploymentSignIn: boolean;
  email: string;
}

interface Field {
  key: string;
  label: string;
  placeholder?: string;
  optional?: boolean;
  /** A clientSecretRef: chosen from the org secrets. */
  secret?: boolean;
}

const CLIENT_ID: Field = { key: 'clientId', label: 'Client ID' };
const CLIENT_SECRET: Field = { key: 'clientSecretRef', label: 'Client secret', secret: true };

// The sign-in methods the form offers, and the fields each one takes (see
// AuthProviderSchema in src/lib/org-config/schema.ts).
const PROVIDER_TYPES: { type: string; label: string; fields: Field[] }[] = [
  { type: 'google', label: 'Google', fields: [CLIENT_ID, CLIENT_SECRET] },
  {
    type: 'microsoft-entra-id',
    label: 'Microsoft Entra ID',
    fields: [CLIENT_ID, { key: 'tenantId', label: 'Tenant ID', placeholder: 'Your single tenant id' }, CLIENT_SECRET],
  },
  {
    type: 'oidc',
    label: 'OpenID Connect (such as Okta or Auth0)',
    fields: [
      { key: 'name', label: 'Button label', placeholder: 'SSO', optional: true },
      { key: 'issuer', label: 'Issuer URL', placeholder: 'https://acme.okta.com' },
      CLIENT_ID,
      CLIENT_SECRET,
    ],
  },
  {
    type: 'trusted-header',
    label: 'Auth proxy header',
    fields: [{ key: 'emailHeader', label: 'Email header', placeholder: 'x-forwarded-email' }],
  },
  { type: 'email-link', label: 'Email link', fields: [] },
  { type: 'dev', label: 'Email only (development)', fields: [] },
];

const TYPE_HINTS: Record<string, string> = {
  'trusted-header': 'Takes effect only when the deployment sets AUTH_TRUSTED_HEADER to the same header.',
  'email-link': 'A single-use sign-in link sent by email. Takes effect only while email is configured (Settings → Admin → Email) and the deployment sets AUTH_URL.',
  dev: 'No password. In production it takes effect only with AUTH_DEV_LOGIN=true.',
};

function providerType(type: string) {
  return PROVIDER_TYPES.find((t) => t.type === type);
}

/** A new method of `type`, keeping the client id and secret of the one it replaces. */
function blankProvider(type: string, from?: Provider): Provider {
  const next: Provider = { type };
  for (const field of providerType(type)?.fields ?? []) next[field.key] = from?.[field.key] ?? '';
  if (type === 'trusted-header' && !next.emailHeader) next.emailHeader = 'x-forwarded-email';
  return next;
}

/** What the API takes: the type's fields, without blank optional ones. */
function toRequestProvider(provider: Provider): Provider {
  const spec = providerType(provider.type);
  // A type the form doesn't know: saved back unchanged.
  if (!spec) return provider;
  const out: Provider = { type: provider.type };
  for (const field of spec.fields) {
    const value = provider[field.key]?.trim() ?? '';
    if (value || !field.optional) out[field.key] = value;
  }
  return out;
}

function parseDomains(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

function emailDomain(email: string): string {
  return email.split('@').pop()?.toLowerCase() ?? '';
}

export function CompanySignInSettings() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretsAvailable, setSecretsAvailable] = useState(true);
  const [displayName, setDisplayName] = useState('');
  const [domains, setDomains] = useState('');
  const [providers, setProviders] = useState<Provider[]>([]);
  // The admin's confirmation that a consumer domain (gmail.com, ...) may sign in: the API refuses one without it.
  const [allowConsumer, setAllowConsumer] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; issues: string[]; stale: boolean } | null>(null);
  // Set once this page saved the install's first version: the next setup steps follow.
  const [savedFirst, setSavedFirst] = useState(false);
  const id = useId();

  const load = useCallback(async () => {
    setLoadError(null);
    setSaveError(null);
    try {
      const [res, secretsRes] = await Promise.all([fetch('/api/admin/company'), fetch('/api/admin/org-secrets')]);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load sign-in settings');
      // Without the secrets list the form still works: stored references stay selectable.
      const secrets = secretsRes.ok ? await secretsRes.json().catch(() => null) : null;
      setSecretNames((secrets?.secrets ?? []).map((s: { name: string }) => s.name));
      setSecretsAvailable(secrets?.available !== false);
      setLoaded(data);
      setDisplayName(data.signIn?.displayName ?? '');
      setDomains((data.signIn?.allowedEmailDomains ?? []).join(', '));
      setProviders(data.signIn?.providers ?? []);
      setAllowConsumer(false);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load sign-in settings');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateProvider = (index: number, next: Provider) =>
    setProviders((prev) => prev.map((p, i) => (i === index ? next : p)));

  const handleSave = async () => {
    if (!loaded) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch('/api/admin/company', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: loaded.version,
          ...(allowConsumer && { allowConsumerDomain: true }),
          signIn: {
            displayName: displayName.trim() || undefined,
            allowedEmailDomains: parseDomains(domains),
            providers: providers.map(toRequestProvider),
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError({
          message: data.error ?? 'Could not save',
          issues: (data.issues ?? []).map((i: { path?: string; message: string }) => (i.path ? `${i.path}: ${i.message}` : i.message)),
          stale: res.status === 409,
        });
        return;
      }
      toast.success('Company & sign-in settings saved');
      if (loaded.version === null) setSavedFirst(true);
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

  if (!loaded.signIn) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          The stored sign-in settings don&apos;t validate, so they can&apos;t be edited here. Fix them through the org
          config import.
        </p>
        {loaded.error && <pre className="whitespace-pre-wrap text-xs text-muted-foreground">{loaded.error}</pre>}
      </div>
    );
  }

  const domainList = parseDomains(domains).map((d) => d.toLowerCase());
  const ownDomain = emailDomain(loaded.email);
  const consumerDomains = [...new Set(domainList.filter(isConsumerEmailDomain))];

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSave();
      }}
    >
      {loaded.version === null && (
        <p className="rounded-md border p-3 text-sm text-muted-foreground">
          No org config is saved yet. Saving here stores this install&apos;s first one: from then on, only these domains
          can sign in.
        </p>
      )}
      {savedFirst && (
        <p role="status" className="rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm">
          Saved. Next,{' '}
          <Link href={DATABASES_SETTINGS_PATH} className="underline underline-offset-2">
            connect a database
          </Link>
          ,{' '}
          <Link href="/settings/admin/llm" className="underline underline-offset-2">
            choose the LLM
          </Link>
          , then{' '}
          <Link href="/settings/onboarding" className="underline underline-offset-2">
            draft the rest of the config from it
          </Link>
          .
        </p>
      )}
      {loaded.packOwned && (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          This config comes from the deployment&apos;s pack. Saving makes this config admin-owned; the pack will no
          longer re-sync.
        </p>
      )}
      {loaded.leftOut.length > 0 && (
        <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          <p>
            Stored sign-in methods turned off and not shown below; saving here removes them. To keep one, add it again
            with a &quot;secret:NAME&quot; client secret.
            {providers.length === 0 &&
              (domainList.length === 0
                ? ' With no allowed domains either, saving is refused until you add an allowed domain.'
                : loaded.deploymentSignIn
                  ? " With none listed, the deployment's AUTH_* settings apply once you save."
                  : " With none listed, this organization has no sign-in method once you save: the deployment's AUTH_* settings don't apply to it.")}
          </p>
          <ul className="list-disc pl-5 text-xs">
            {loaded.leftOut.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor={`${id}-name`}>Company name</Label>
        <Input
          id={`${id}-name`}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder="Acme"
          className="max-w-sm"
        />
        <p className="text-xs text-muted-foreground">Shown on the sign-in page (&quot;Enter your Acme email&quot;).</p>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${id}-domains`}>Allowed email domains</Label>
        <Input
          id={`${id}-domains`}
          value={domains}
          onChange={(e) => {
            setDomains(e.target.value);
            // A confirmation covers the domains it was given for.
            setAllowConsumer(false);
          }}
          placeholder="acme.com, acme.io"
          className="max-w-sm"
        />
        <p className="text-xs text-muted-foreground">
          Comma-separated. Only these domains can sign in, with any method below.
        </p>
        {ownDomain && !domainList.includes(ownDomain) && (
          <p className="text-xs text-amber-600 dark:text-amber-500">
            Your own domain ({ownDomain}) isn&apos;t listed; saving would lock you out, so it will be refused.
          </p>
        )}
        <ConsumerDomainConfirm domains={consumerDomains} checked={allowConsumer} onCheckedChange={setAllowConsumer} />
      </div>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Sign-in methods</legend>
        <p className="text-xs text-muted-foreground">
          {loaded.deploymentSignIn
            ? 'With none listed, the deployment\'s AUTH_* settings apply, for the allowed domains only.'
            : 'List at least one: the deployment\'s AUTH_* settings don\'t apply to this organization.'}{' '}
          Client secrets are org secrets
          {secretsAvailable ? '.' : ', which are off on this deployment: ENCRYPTION_SECRET isn\'t set.'}
        </p>
        {providers.map((provider, index) => (
          <ProviderEditor
            key={index}
            index={index}
            provider={provider}
            secretNames={secretNames}
            onChange={(next) => updateProvider(index, next)}
            onRemove={() => setProviders((prev) => prev.filter((_, i) => i !== index))}
          />
        ))}
        <Button type="button" variant="outline" size="sm" onClick={() => setProviders((prev) => [...prev, blankProvider('google')])}>
          <Plus className="h-4 w-4" />
          Add sign-in method
        </Button>
      </fieldset>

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

      <Button type="submit" disabled={saving || (consumerDomains.length > 0 && !allowConsumer)}>
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        Save
      </Button>
    </form>
  );
}

function ProviderEditor({
  index,
  provider,
  secretNames,
  onChange,
  onRemove,
}: {
  index: number;
  provider: Provider;
  secretNames: string[];
  onChange: (next: Provider) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const spec = providerType(provider.type);
  const label = `Sign-in method ${index + 1}`;

  return (
    <div className="space-y-3 rounded-md border p-3" role="group" aria-label={label}>
      <div className="flex flex-wrap items-center gap-2">
        {spec ? (
          <select
            aria-label={`${label} type`}
            value={provider.type}
            onChange={(e) => onChange(blankProvider(e.target.value, provider))}
            className="h-9 rounded-md border bg-background px-2 text-sm"
          >
            {PROVIDER_TYPES.map((t) => (
              <option key={t.type} value={t.type}>
                {t.label}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-sm">{provider.type} (not supported yet; kept as stored)</span>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={onRemove} aria-label={`Remove ${label}`}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      {TYPE_HINTS[provider.type] && <p className="text-xs text-muted-foreground">{TYPE_HINTS[provider.type]}</p>}
      {spec?.fields.map((field) => {
        const value = provider[field.key] ?? '';
        const fieldId = `${id}-${field.key}`;
        if (field.secret) {
          const refs = secretNames.map(orgSecretRef);
          // A stored reference that isn't a listed org secret (env:NAME, or a
          // secret deleted since) stays selectable, so saving doesn't drop it.
          const options = value && !refs.includes(value) ? [value, ...refs] : refs;
          return (
            <div key={field.key} className="space-y-1">
              <Label htmlFor={fieldId}>{field.label}</Label>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  id={fieldId}
                  value={value}
                  onChange={(e) => onChange({ ...provider, [field.key]: e.target.value })}
                  className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
                >
                  <option value="">Choose a secret…</option>
                  {options.map((ref) => (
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
        }
        return (
          <div key={field.key} className="space-y-1">
            <Label htmlFor={fieldId}>
              {field.label}
              {field.optional && <span className="text-muted-foreground"> (optional)</span>}
            </Label>
            <Input
              id={fieldId}
              value={value}
              onChange={(e) => onChange({ ...provider, [field.key]: e.target.value })}
              placeholder={field.placeholder}
              autoComplete="off"
              spellCheck={false}
              className="max-w-sm"
            />
          </div>
        );
      })}
    </div>
  );
}
