'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { Loader2, Plug, Plus, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BOLT_HELPER_MODEL, BUILTIN_DEFAULT_MODEL, BUILTIN_FAST_MODEL, BUILTIN_JUDGE_MODEL } from '@/lib/agent/models';
import { firstPartyLlmProvider } from '@/lib/org-config/schema';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import { SaveCompanyFirst } from './SaveCompanyFirst';

// Settings → Admin → LLM, over GET/PUT /api/admin/llm and POST
// /api/admin/llm/test. The API key is picked from the org secrets (Settings →
// Admin → Secrets) by reference; no key is ever typed or shown here.

type Provider = 'anthropic' | 'bedrock' | 'bolt' | 'openai' | 'openrouter';

export type LlmProvider = Provider;

interface ModelRow {
  id: string;
  /** Model id sent; '' = id. */
  model: string;
  /** An llm.providers[] id; '' = the primary provider. */
  provider: string;
  label: string;
  description: string;
  adminOnly: boolean;
  enabled: boolean;
  workspaceId: string;
  /** Catalog ids to fail over to, in order. */
  fallbacks: string[];
}

/** Where a provider's requests go: the primary one (the top-level fields) or an llm.providers[] entry. */
interface EndpointFields {
  provider: Provider;
  apiKeyRef: string;
  region: string;
  baseUrl: string;
  inferenceProfile: string;
}

interface ProviderRow extends EndpointFields {
  id: string;
  /**
   * The id this row's models name: its last id that was set and no other row's.
   * Not sent. The id itself passes through '' (the primary's) and other rows'
   * ids while it is retyped, and the models must not follow it there.
   */
  modelsId: string;
}

interface StoredEndpoint {
  provider: Provider;
  apiKeyRef?: string;
  region?: string;
  baseUrl?: string;
  inferenceProfile?: string;
}

/** The stored section as GET returns it (defaults applied). */
interface StoredLlm extends StoredEndpoint {
  providers?: (StoredEndpoint & { id: string })[];
  models: {
    id: string;
    model?: string;
    provider?: string;
    label?: string;
    description?: string;
    adminOnly: boolean;
    enabled: boolean;
    workspaceId?: string;
    fallbacks?: string[];
  }[];
  defaultModel: string;
  fastModel?: string;
  judgeModel?: string;
}

interface Loaded {
  version: number | null;
  packOwned: boolean;
  llm: StoredLlm | null;
  error: string | null;
  /** Only the deployment's own org falls back to the deployment's env and key. */
  deploymentDefaults: boolean;
}

interface Form extends EndpointFields {
  providers: ProviderRow[];
  models: ModelRow[];
  defaultModel: string;
  fastModel: string;
  judgeModel: string;
}

interface TestResult {
  ok: boolean;
  outcome: string;
  message: string;
}

interface Problem {
  message: string;
  issues: string[];
}

const OUTCOME_LABELS: Record<string, string> = {
  ok: 'Connected',
  auth_failed: 'Authentication failed',
  model_not_found: 'Model not found',
  timeout: 'Timed out',
  unreachable: 'Unreachable',
  config: 'Settings problem',
  error: 'Error',
};

// Bolt has no deployment key: its key is always an org secret.
const DEFAULT_KEY_REF: Partial<Record<Provider, string>> = {
  anthropic: 'env:ANTHROPIC_API_KEY',
  bedrock: 'env:AWS_BEARER_TOKEN_BEDROCK',
  openai: 'env:OPENAI_API_KEY',
  openrouter: 'env:OPENROUTER_API_KEY',
};

// Shared by the key entry step and the provider settings.
const KEY_HELP: Record<Provider, { text: string; href?: string; link?: string }> = {
  anthropic: {
    text: 'An Anthropic API key (it starts with sk-ant-), from the Anthropic Console → Settings → API keys.',
    href: 'https://console.anthropic.com/settings/keys',
    link: 'Get an Anthropic key',
  },
  bedrock: {
    text: 'An Amazon Bedrock API key, from the AWS console → Amazon Bedrock → API keys, in the region set here.',
    href: 'https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html',
    link: 'Bedrock API keys',
  },
  bolt: { text: 'A Bolt API token with the inference scope, from Bolt → Settings → General → API tokens. Tokens expire after 30 days: save a new one to the same secret.' },
  openai: {
    text: "The endpoint's API key; for OpenAI itself, from the OpenAI Platform → API keys.",
    href: 'https://platform.openai.com/api-keys',
    link: 'Get an OpenAI key',
  },
  openrouter: {
    text: 'An OpenRouter API key (it starts with sk-or-), from OpenRouter → Settings → API keys.',
    href: 'https://openrouter.ai/settings/keys',
    link: 'Get an OpenRouter key',
  },
};

export function KeyHelp({ provider, entering = false }: { provider: Provider; entering?: boolean }) {
  const { text, href, link } = KEY_HELP[provider];
  return (
    <p className="text-xs text-muted-foreground">
      {text} {entering ? 'Paste it below and choose Save. Never put a key in chat.' : 'Save it as an org secret, then pick it here.'}
      {href && (
        <>
          {' '}
          <a href={href} target="_blank" rel="noreferrer" className="underline">
            {link}
          </a>
        </>
      )}
    </p>
  );
}

const PROVIDER_LABELS: Record<Provider, string> = {
  anthropic: 'Anthropic API',
  bedrock: 'Amazon Bedrock',
  bolt: 'Bolt',
  openai: 'OpenAI-compatible',
  openrouter: 'OpenRouter',
};

const MODEL_PLACEHOLDERS: Record<Provider, { id: string; label: string }> = {
  anthropic: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  bedrock: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  bolt: { id: 'max', label: 'Max' },
  openai: { id: 'gpt-4.1', label: 'GPT-4.1' },
  openrouter: { id: 'anthropic/claude-opus-5.5', label: 'Opus 5.5' },
};

const BASE_URL_PLACEHOLDER: Record<Provider, string> = {
  anthropic: 'https://api.anthropic.com',
  bedrock: 'Derived from the region and profile',
  bolt: 'https://bolt.new/api/inference',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

// Model ids one family takes and the others refuse: Claude ids (Anthropic,
// Bedrock), Bolt's tier aliases, OpenRouter's slugs, and whatever an OpenAI-compatible endpoint serves.
const modelFamily = (provider: Provider) => (provider === 'bolt' || provider === 'openai' || provider === 'openrouter' ? provider : 'claude');

const DEFAULT_MODEL_FOR: Record<ReturnType<typeof modelFamily>, string> = {
  claude: BUILTIN_DEFAULT_MODEL,
  bolt: BOLT_HELPER_MODEL,
  // No default to offer: the admin names the model the endpoint serves.
  openai: '',
  openrouter: '',
};

const BLANK_MODEL: ModelRow = { id: '', model: '', provider: '', label: '', description: '', adminOnly: false, enabled: true, workspaceId: '', fallbacks: [] };

const BLANK_PROVIDER: ProviderRow = { id: '', modelsId: '', provider: 'anthropic', apiKeyRef: '', region: '', baseUrl: '', inferenceProfile: '' };

function endpointFrom(e: StoredEndpoint | null | undefined): EndpointFields {
  return {
    provider: e?.provider ?? 'anthropic',
    apiKeyRef: e?.apiKeyRef ?? '',
    region: e?.region ?? '',
    baseUrl: e?.baseUrl ?? '',
    inferenceProfile: e?.inferenceProfile ?? '',
  };
}

function formFrom(llm: StoredLlm | null): Form {
  return {
    ...endpointFrom(llm),
    providers: (llm?.providers ?? []).map((p) => ({ id: p.id, modelsId: p.id, ...endpointFrom(p) })),
    models: (llm?.models ?? []).map((m) => ({
      id: m.id,
      model: m.model ?? '',
      provider: m.provider ?? '',
      label: m.label ?? '',
      description: m.description ?? '',
      adminOnly: m.adminOnly,
      enabled: m.enabled,
      workspaceId: m.workspaceId ?? '',
      fallbacks: m.fallbacks ?? [],
    })),
    defaultModel: llm?.defaultModel ?? BUILTIN_DEFAULT_MODEL,
    fastModel: llm?.fastModel ?? '',
    judgeModel: llm?.judgeModel ?? '',
  };
}

const optional = (value: string) => value.trim() || undefined;

/**
 * A provider's endpoint after switching it to `provider`. The previous
 * provider's own endpoint and its deployment key would be sent this provider's
 * requests (the save refuses the endpoint), so both go back to the new
 * provider's defaults. A gateway base URL and an org secret are kept.
 */
function withEndpointProvider<T extends EndpointFields>(e: T, provider: Provider): T {
  if (provider === e.provider) return e;
  const endpoint = firstPartyLlmProvider(e.baseUrl.trim());
  return {
    ...e,
    provider,
    baseUrl: endpoint && endpoint !== provider ? '' : e.baseUrl,
    apiKeyRef: e.apiKeyRef === DEFAULT_KEY_REF[e.provider] ? '' : e.apiKeyRef,
  };
}

/**
 * The form after switching the primary provider to `provider`
 * ({@link withEndpointProvider}). Bolt takes only its tier aliases and an
 * OpenAI-compatible endpoint its own models, which no other provider takes, so
 * a switch to or from either also starts the primary's models over; models on
 * another provider stay, with the fallbacks among them.
 */
function withProvider(form: Form, provider: Provider): Form {
  if (provider === form.provider) return form;
  const next = withEndpointProvider(form, provider);
  if (modelFamily(provider) === modelFamily(form.provider)) return next;
  const kept = form.models.filter((m) => m.provider);
  const keptIds = new Set(kept.map((m) => m.id.trim()));
  const keep = (id: string) => (keptIds.has(id.trim()) ? id : '');
  return {
    ...next,
    models: kept.map((m) => ({ ...m, fallbacks: m.fallbacks.filter((f) => keptIds.has(f)) })),
    defaultModel: keep(form.defaultModel) || DEFAULT_MODEL_FOR[modelFamily(provider)],
    fastModel: keep(form.fastModel),
    judgeModel: keep(form.judgeModel),
  };
}

/** An endpoint as the API takes it: blank fields left out, the Bedrock-only region and profile only on Bedrock. */
function endpointRequest(e: EndpointFields) {
  const bedrock = e.provider === 'bedrock';
  return {
    provider: e.provider,
    apiKeyRef: optional(e.apiKeyRef),
    region: bedrock ? optional(e.region) : undefined,
    baseUrl: optional(e.baseUrl),
    inferenceProfile: bedrock ? optional(e.inferenceProfile) : undefined,
  };
}

/** What the API takes: blank optional fields and empty lists left out (unset). */
function toRequest(form: Form) {
  return {
    ...endpointRequest(form),
    providers: form.providers.length > 0 ? form.providers.map((p) => ({ id: p.id.trim(), ...endpointRequest(p) })) : undefined,
    models: form.models.map((m) => ({
      id: m.id.trim(),
      model: optional(m.model),
      provider: optional(m.provider),
      label: optional(m.label),
      description: optional(m.description),
      adminOnly: m.adminOnly,
      enabled: m.enabled,
      workspaceId: optional(m.workspaceId),
      fallbacks: m.fallbacks.length > 0 ? m.fallbacks : undefined,
    })),
    defaultModel: form.defaultModel.trim(),
    fastModel: optional(form.fastModel),
    judgeModel: optional(form.judgeModel),
  };
}

function problemFrom(data: { error?: string; issues?: { path?: string; message: string }[] }, fallback: string): Problem {
  return {
    message: data.error ?? fallback,
    issues: (data.issues ?? []).map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)),
  };
}

/**
 * `initialProvider` and `initialKeyRef`: what the guided setup's "Which AI
 * provider can you use?" picked and the key it just saved, applied
 * over the stored settings once loaded, for the admin to test and save.
 */
export function LlmSettings({ initialProvider, initialKeyRef }: { initialProvider?: Provider; initialKeyRef?: string } = {}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretsAvailable, setSecretsAvailable] = useState(true);
  const [form, setForm] = useState<Form>(() => formFrom(null));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<(Problem & { stale: boolean }) | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testError, setTestError] = useState<Problem | null>(null);
  const id = useId();

  const load = useCallback(async () => {
    setLoadError(null);
    setSaveError(null);
    setTestResult(null);
    setTestError(null);
    try {
      const [res, secretsRes] = await Promise.all([fetch('/api/admin/llm'), fetch('/api/admin/org-secrets')]);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load LLM settings');
      // Without the secrets list the form still works: a stored reference stays selectable.
      const secrets = secretsRes.ok ? await secretsRes.json().catch(() => null) : null;
      setSecretNames((secrets?.secrets ?? []).map((s: { name: string }) => s.name));
      setSecretsAvailable(secrets?.available !== false);
      setLoaded(data);
      const stored = formFrom(data.llm);
      const picked = initialProvider ? withProvider(stored, initialProvider) : stored;
      setForm(initialKeyRef ? { ...picked, apiKeyRef: initialKeyRef } : picked);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load LLM settings');
    }
  }, [initialProvider, initialKeyRef]);

  useEffect(() => {
    void load();
  }, [load]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((prev) => ({ ...prev, [key]: value }));
  // A renamed model stays every fallback list's entry for it.
  const updateModel = (index: number, next: ModelRow) =>
    setForm((prev) => {
      const before = prev.models[index].id;
      return {
        ...prev,
        models: prev.models.map((m, i) =>
          i === index ? next : before !== next.id ? { ...m, fallbacks: m.fallbacks.map((f) => (f === before ? next.id : f)) } : m,
        ),
      };
    });
  const removeModel = (index: number) =>
    setForm((prev) => {
      const gone = prev.models[index].id;
      return { ...prev, models: prev.models.filter((_, i) => i !== index).map((m) => ({ ...m, fallbacks: m.fallbacks.filter((f) => f !== gone) })) };
    });
  // A renamed provider keeps its models; a removed one's models go to the primary provider, where the form shows them.
  // A provider without an id yet has no models: '' is the primary provider's, so naming a new one moves nothing.
  // Models follow a rename only to an id that is set and no other row's (see ProviderRow.modelsId).
  const updateProvider = (index: number, next: ProviderRow) =>
    setForm((prev) => {
      const before = prev.providers[index].modelsId;
      const free = next.id !== '' && !prev.providers.some((p, i) => i !== index && (p.id === next.id || p.modelsId === next.id));
      const modelsId = free ? next.id : before;
      const renamed = before !== '' && before !== modelsId;
      return {
        ...prev,
        providers: prev.providers.map((p, i) => (i === index ? { ...next, modelsId } : p)),
        models: renamed ? prev.models.map((m) => (m.provider === before ? { ...m, provider: modelsId } : m)) : prev.models,
      };
    });
  const removeProvider = (index: number) =>
    setForm((prev) => {
      const gone = prev.providers[index].modelsId;
      return {
        ...prev,
        providers: prev.providers.filter((_, i) => i !== index),
        models: gone === '' ? prev.models : prev.models.map((m) => (m.provider === gone ? { ...m, provider: '' } : m)),
      };
    });

  const handleSave = async () => {
    if (!loaded?.version) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch('/api/admin/llm', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: loaded.version, llm: toRequest(form) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError({ ...problemFrom(data, 'Could not save'), stale: res.status === 409 });
        return;
      }
      toast.success('LLM settings saved');
      await load();
    } catch {
      setSaveError({ message: 'Could not save', issues: [], stale: false });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await fetch('/api/admin/llm/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ llm: toRequest(form) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) setTestError(problemFrom(data, 'Could not run the test'));
      else setTestResult(data);
    } catch {
      setTestError({ message: 'Could not run the test', issues: [] });
    } finally {
      setTesting(false);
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

  if (loaded.version === null) {
    return (
      <SaveCompanyFirst
        meanwhile={loaded.deploymentDefaults ? "the LLM uses this deployment's defaults" : 'LLM features stay off'}
        then="edit the LLM settings here"
      />
    );
  }

  if (loaded.error) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          The stored LLM settings don&apos;t validate, so they can&apos;t be edited here. Fix them through the org config
          import.
        </p>
        <pre className="whitespace-pre-wrap text-xs text-muted-foreground">{loaded.error}</pre>
      </div>
    );
  }

  const bedrock = form.provider === 'bedrock';
  // Bolt takes a tier alias as the model (standard, max or forge), never a model id.
  const bolt = form.provider === 'bolt';
  // OpenAI-compatible and OpenRouter: Chat Completions, models named by the endpoint.
  const openai = form.provider === 'openai' || form.provider === 'openrouter';
  const defaultKeyRef = loaded.deploymentDefaults ? DEFAULT_KEY_REF[form.provider] : undefined;
  const refs = secretNames.map(orgSecretRef);
  // A stored reference that isn't a listed org secret (env:NAME, or a secret
  // deleted since) stays selectable, so saving doesn't drop it.
  const keyOptions = form.apiKeyRef && !refs.includes(form.apiKeyRef) ? [form.apiKeyRef, ...refs] : refs;
  const modelIds = form.models.map((m) => m.id.trim()).filter(Boolean);
  // What each model runs on: the primary provider, or the llm.providers[] entry it names.
  const providerType = (providerId: string): Provider => form.providers.find((p) => p.id === providerId)?.provider ?? form.provider;
  const servedByOptions = [
    { value: '', label: `Primary (${PROVIDER_LABELS[form.provider]})` },
    ...form.providers.filter((p) => p.id.trim()).map((p) => ({ value: p.id, label: `${p.id} (${PROVIDER_LABELS[p.provider]})` })),
  ];
  const keyChoices = (value: string) => (value && !refs.includes(value) ? [value, ...refs] : refs);
  const defaultOptions = form.defaultModel && !modelIds.includes(form.defaultModel) ? [form.defaultModel, ...modelIds] : modelIds;

  return (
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
      {!loaded.llm && !initialKeyRef &&
        (loaded.deploymentDefaults ? (
          <p className="rounded-md border p-3 text-sm text-muted-foreground">
            No LLM settings are saved, so runs use this deployment&apos;s environment settings. Saving here replaces them
            with the settings below.
          </p>
        ) : (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            No LLM is set up, so chat and every other LLM feature are off. Save the API key as an org secret, pick it
            below, and save.
          </p>
        ))}

      <fieldset className="space-y-4">
        <legend className="text-sm font-medium">Provider</legend>
        <div className="space-y-2">
          <Label htmlFor={`${id}-provider`}>Provider</Label>
          <select
            id={`${id}-provider`}
            value={form.provider}
            disabled={initialProvider !== undefined}
            onChange={(e) => setForm((prev) => withProvider(prev, e.target.value as Provider))}
            className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
          >
            <option value="anthropic">Anthropic API</option>
            <option value="bedrock">Amazon Bedrock</option>
            <option value="bolt">Bolt</option>
            <option value="openai">OpenAI-compatible</option>
            <option value="openrouter">OpenRouter</option>
          </select>
        </div>

        {bedrock && (
          <>
            <div className="space-y-2">
              <Label htmlFor={`${id}-region`}>
                Region <span className="text-muted-foreground">(optional)</span>
              </Label>
              <Input
                id={`${id}-region`}
                value={form.region}
                onChange={(e) => set('region', e.target.value)}
                placeholder="us-east-1"
                autoComplete="off"
                spellCheck={false}
                className="max-w-sm"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${id}-profile`}>
                Inference profile <span className="text-muted-foreground">(optional)</span>
              </Label>
              <Input
                id={`${id}-profile`}
                value={form.inferenceProfile}
                onChange={(e) => set('inferenceProfile', e.target.value)}
                placeholder="global, us, eu…"
                autoComplete="off"
                spellCheck={false}
                className="max-w-sm"
              />
              <p className="text-xs text-muted-foreground">
                Cross-region inference through bedrock-runtime. Unset uses the in-region Mantle endpoint.
              </p>
            </div>
          </>
        )}

        <div className="space-y-2">
          <Label htmlFor={`${id}-base-url`}>
            Base URL <span className="text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id={`${id}-base-url`}
            value={form.baseUrl}
            onChange={(e) => set('baseUrl', e.target.value)}
            placeholder={BASE_URL_PLACEHOLDER[form.provider]}
            autoComplete="off"
            spellCheck={false}
            className="max-w-sm"
          />
          <p className="text-xs text-muted-foreground">
            {openai ? 'Any OpenAI-compatible endpoint, without /chat/completions.' : 'Without /v1/messages.'} A host other
            than Anthropic, OpenAI, OpenRouter or Bedrock receives the API key, so it can only be set through the org config import;
            here you can keep the stored one.
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor={`${id}-key`}>API key</Label>
          <div className="flex flex-wrap items-center gap-3">
            <select
              id={`${id}-key`}
              value={form.apiKeyRef}
              onChange={(e) => set('apiKeyRef', e.target.value)}
              className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
            >
              <option value="">{defaultKeyRef ? `Deployment default (${defaultKeyRef})` : 'Choose an org secret…'}</option>
              {keyOptions.map((ref) => (
                <option key={ref} value={ref}>
                  {refs.includes(ref) ? ref : `${ref} (not an org secret)`}
                </option>
              ))}
            </select>
            <Link href="/settings/admin/secrets" className="text-xs underline">
              Manage secrets
            </Link>
          </div>
          {initialProvider !== form.provider && <KeyHelp provider={form.provider} />}
          {!secretsAvailable && (
            <p className="text-xs text-muted-foreground">Org secrets are off on this deployment: ENCRYPTION_SECRET isn&apos;t set.</p>
          )}
        </div>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">More providers</legend>
        <p className="text-xs text-muted-foreground">
          Other providers, each with its own endpoint and key. A model runs on one when it names it under Models; the
          rest run on the provider above.
        </p>
        {form.providers.map((row, index) => (
          <ProviderEditor
            key={index}
            index={index}
            row={row}
            keyOptions={keyChoices(row.apiKeyRef)}
            secretRefs={refs}
            defaultKeyRef={loaded.deploymentDefaults ? DEFAULT_KEY_REF[row.provider] : undefined}
            onChange={(next) => updateProvider(index, next)}
            onRemove={() => removeProvider(index)}
          />
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setForm((prev) => ({ ...prev, providers: [...prev.providers, { ...BLANK_PROVIDER }] }))}
        >
          <Plus className="h-4 w-4" />
          Add provider
        </Button>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Models</legend>
        <p className="text-xs text-muted-foreground">
          The models users may pick. With none listed, everyone uses the default model.
          {bolt && ' Bolt takes a tier alias as the model ID: standard, max or forge.'}
        </p>
        {form.models.map((model, index) => (
          <ModelEditor
            key={index}
            index={index}
            model={model}
            showWorkspace={providerType(model.provider) === 'bedrock' || Boolean(model.workspaceId)}
            placeholders={MODEL_PLACEHOLDERS[providerType(model.provider)]}
            servedByOptions={form.providers.length > 0 || model.provider ? servedByOptions : null}
            fallbackOptions={modelIds.filter((m) => m !== model.id.trim())}
            onChange={(next) => updateModel(index, next)}
            onRemove={() => removeModel(index)}
          />
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setForm((prev) => ({ ...prev, models: [...prev.models, { ...BLANK_MODEL }] }))}
        >
          <Plus className="h-4 w-4" />
          Add model
        </Button>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="text-sm font-medium">Defaults</legend>
        <div className="space-y-2">
          <Label htmlFor={`${id}-default`}>Default model</Label>
          {modelIds.length > 0 ? (
            <select
              id={`${id}-default`}
              value={form.defaultModel}
              onChange={(e) => set('defaultModel', e.target.value)}
              className="h-9 w-full max-w-sm rounded-md border bg-background px-2 text-sm"
            >
              {!form.defaultModel && <option value="">Choose a model…</option>}
              {defaultOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <Input
              id={`${id}-default`}
              value={form.defaultModel}
              onChange={(e) => set('defaultModel', e.target.value)}
              placeholder={bolt ? BOLT_HELPER_MODEL : form.provider === 'openrouter' ? MODEL_PLACEHOLDERS.openrouter.id : openai ? 'Model ID the endpoint serves' : BUILTIN_DEFAULT_MODEL}
              autoComplete="off"
              spellCheck={false}
              className="max-w-sm"
            />
          )}
          <p className="text-xs text-muted-foreground">Every run uses it unless the user picks another. Test sends one request to it.</p>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-fast`}>
            Fast model <span className="text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id={`${id}-fast`}
            value={form.fastModel}
            onChange={(e) => set('fastModel', e.target.value)}
            placeholder={bolt ? BOLT_HELPER_MODEL : openai ? 'Default model' : BUILTIN_FAST_MODEL}
            autoComplete="off"
            spellCheck={false}
            className="max-w-sm"
          />
          <p className="text-xs text-muted-foreground">Lightweight helper calls: routing, memory, research, Slack summaries.</p>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-judge`}>
            Judge model <span className="text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id={`${id}-judge`}
            value={form.judgeModel}
            onChange={(e) => set('judgeModel', e.target.value)}
            placeholder={bolt ? BOLT_HELPER_MODEL : openai ? 'Default model' : BUILTIN_JUDGE_MODEL}
            autoComplete="off"
            spellCheck={false}
            className="max-w-sm"
          />
          <p className="text-xs text-muted-foreground">Grading calls: the time-saved judge and report summaries.</p>
        </div>
      </fieldset>

      {testResult && (
        <div role="status" className={testResult.ok ? 'text-sm text-green-700 dark:text-green-500' : 'text-sm text-destructive'}>
          <p className="font-medium">{OUTCOME_LABELS[testResult.outcome] ?? testResult.outcome}</p>
          <p className="text-xs">{testResult.message}</p>
        </div>
      )}
      {testError && <ProblemAlert problem={testError} />}
      {saveError && (
        <ProblemAlert problem={saveError}>
          {saveError.stale && (
            <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
              Reload
            </Button>
          )}
        </ProblemAlert>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={testing} onClick={() => void handleTest()}>
          {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
          Test
        </Button>
        <Button type="submit" disabled={saving}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save
        </Button>
      </div>
    </form>
  );
}

function ProblemAlert({ problem, children }: { problem: Problem; children?: React.ReactNode }) {
  return (
    <div role="alert" className="space-y-1 text-sm text-destructive">
      <p>{problem.message}</p>
      {problem.issues.length > 0 && (
        <ul className="list-disc pl-5 text-xs">
          {problem.issues.map((issue) => (
            <li key={issue}>{issue}</li>
          ))}
        </ul>
      )}
      {children}
    </div>
  );
}

function ModelEditor({
  index,
  model,
  showWorkspace,
  placeholders,
  servedByOptions,
  fallbackOptions,
  onChange,
  onRemove,
}: {
  index: number;
  model: ModelRow;
  showWorkspace: boolean;
  placeholders: { id: string; label: string };
  /** The providers it may run on; null = only the primary one is set up. */
  servedByOptions: { value: string; label: string }[] | null;
  /** The other listed models it may fall back to. */
  fallbackOptions: string[];
  onChange: (next: ModelRow) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const label = `Model ${index + 1}`;
  // Checked fallbacks keep their order; a newly checked one goes last.
  const toggleFallback = (fallback: string, on: boolean) =>
    onChange({ ...model, fallbacks: on ? [...model.fallbacks.filter((f) => f !== fallback), fallback] : model.fallbacks.filter((f) => f !== fallback) });
  const text = (key: 'id' | 'model' | 'label' | 'description' | 'workspaceId', title: string, placeholder?: string) => (
    <div className="space-y-1">
      <Label htmlFor={`${id}-${key}`}>{title}</Label>
      <Input
        id={`${id}-${key}`}
        value={model[key]}
        onChange={(e) => onChange({ ...model, [key]: e.target.value })}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  );

  return (
    <div className="space-y-3 rounded-md border p-3" role="group" aria-label={label}>
      <div className="grid gap-3 sm:grid-cols-2">
        {text('id', 'Model ID', placeholders.id)}
        {text('label', 'Label (optional)', placeholders.label)}
        {text('description', 'Description (optional)')}
        {showWorkspace && text('workspaceId', 'Bedrock project (optional)', 'proj_…')}
        {servedByOptions && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-provider`}>Served by</Label>
            <select
              id={`${id}-provider`}
              value={model.provider}
              onChange={(e) => onChange({ ...model, provider: e.target.value })}
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            >
              {servedByOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
              {model.provider && !servedByOptions.some((o) => o.value === model.provider) && <option value={model.provider}>{model.provider} (not set up)</option>}
            </select>
          </div>
        )}
        {(servedByOptions || model.model) && text('model', 'Model ID sent (optional)', model.id || placeholders.id)}
      </div>
      {(fallbackOptions.length > 0 || model.fallbacks.length > 0) && (
        <div className="space-y-1 text-sm" role="group" aria-label={`${label} fallbacks`}>
          <p className="text-xs text-muted-foreground">
            Falls back to, in this order, when its provider is down or overloaded:{' '}
            {model.fallbacks.length > 0 ? model.fallbacks.join(' → ') : 'none'}
          </p>
          <div className="flex flex-wrap gap-4">
            {[...new Set([...fallbackOptions, ...model.fallbacks])].map((f) => (
              <label key={f} className="flex items-center gap-2">
                <input type="checkbox" checked={model.fallbacks.includes(f)} onChange={(e) => toggleFallback(f, e.target.checked)} />
                {f}
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={model.enabled} onChange={(e) => onChange({ ...model, enabled: e.target.checked })} />
          Enabled
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={model.adminOnly} onChange={(e) => onChange({ ...model, adminOnly: e.target.checked })} />
          Admins only
        </label>
        <Button type="button" variant="ghost" size="sm" onClick={onRemove} aria-label={`Remove ${label}`}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

function ProviderEditor({
  index,
  row,
  keyOptions,
  secretRefs,
  defaultKeyRef,
  onChange,
  onRemove,
}: {
  index: number;
  row: ProviderRow;
  keyOptions: string[];
  secretRefs: string[];
  defaultKeyRef: string | undefined;
  onChange: (next: ProviderRow) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const label = `Provider ${index + 1}`;
  const bedrock = row.provider === 'bedrock';
  const text = (key: 'id' | 'region' | 'baseUrl' | 'inferenceProfile', title: string, placeholder: string) => (
    <div className="space-y-1">
      <Label htmlFor={`${id}-${key}`}>{title}</Label>
      <Input
        id={`${id}-${key}`}
        value={row[key]}
        onChange={(e) => onChange({ ...row, [key]: e.target.value })}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  );

  return (
    <div className="space-y-3 rounded-md border p-3" role="group" aria-label={label}>
      <div className="grid gap-3 sm:grid-cols-2">
        {text('id', 'Provider ID', 'bedrock-us')}
        <div className="space-y-1">
          <Label htmlFor={`${id}-type`}>Type</Label>
          <select
            id={`${id}-type`}
            value={row.provider}
            onChange={(e) => onChange(withEndpointProvider(row, e.target.value as Provider))}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
          >
            {(Object.keys(PROVIDER_LABELS) as Provider[]).map((p) => (
              <option key={p} value={p}>
                {PROVIDER_LABELS[p]}
              </option>
            ))}
          </select>
        </div>
        {bedrock && text('region', 'Region (optional)', 'us-east-1')}
        {bedrock && text('inferenceProfile', 'Inference profile (optional)', 'global, us, eu…')}
        {text('baseUrl', 'Base URL (optional)', BASE_URL_PLACEHOLDER[row.provider])}
        <div className="space-y-1">
          <Label htmlFor={`${id}-key`}>API key</Label>
          <select
            id={`${id}-key`}
            value={row.apiKeyRef}
            onChange={(e) => onChange({ ...row, apiKeyRef: e.target.value })}
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
          >
            <option value="">{defaultKeyRef ? `Deployment default (${defaultKeyRef})` : 'Choose an org secret…'}</option>
            {keyOptions.map((ref) => (
              <option key={ref} value={ref}>
                {secretRefs.includes(ref) ? ref : `${ref} (not an org secret)`}
              </option>
            ))}
          </select>
          <KeyHelp provider={row.provider} />
        </div>
      </div>
      <Button type="button" variant="ghost" size="sm" onClick={onRemove} aria-label={`Remove ${label}`}>
        <Trash2 className="h-4 w-4" />
      </Button>
    </div>
  );
}
