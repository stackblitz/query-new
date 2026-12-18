'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { CheckCircle2, Circle, Loader2 } from 'lucide-react';
import type { SetupState } from '@/app/api/admin/setup/route';
import { CompanySignInSettings } from '@/components/settings/CompanySignInSettings';
import { ConnectionEditor } from '@/components/settings/ConnectionEditor';
import { ConnectorSettings } from '@/components/settings/ConnectorSettings';
import { EngineAlias, EngineSearch } from '@/components/settings/EngineSearch';
import { KeyHelp, LlmSettings, type LlmProvider } from '@/components/settings/LlmSettings';
import { OrgConfigDrafter } from '@/components/settings/OrgConfigDrafter';
import { OrgSecretInput } from '@/components/settings/OrgSecretInput';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import {
  blockedBy,
  GET_STARTED_PATH,
  OPTIONAL_SETUP_STEPS,
  resumeAt,
  SETUP_STEP_LABELS,
  setupStepHref,
  stepAfter,
  type SetupStepId,
} from '@/lib/setup/steps';
import { cn } from '@/lib/utils';
import { CONNECTION_SPECS, type ConnectionType } from '@/lib/warehouse/settings';
import { BusinessFactsForm } from './BusinessFactsForm';
import { FirstQuestion } from './FirstQuestion';
import { SchemaPicker } from './SchemaPicker';
import { ChoiceList, StepQuestion, type Choice } from './parts';

/** An optional extra this server offers (src/app/get-started/page.tsx), drawn by the extras step. */
export interface SetupExtra {
  id: string;
  title: string;
  why: string;
  recommended?: boolean;
  content: ReactNode;
}

type View = SetupStepId | 'finished';

async function fetchSetupState(): Promise<SetupState | { error: string }> {
  try {
    const res = await fetch('/api/admin/setup');
    const data = await res.json();
    return res.ok ? data : { error: data.error ?? 'Could not load the setup' };
  } catch {
    return { error: 'Could not load the setup' };
  }
}

/**
 * The guided setup's shell over GET /api/admin/setup: the steps
 * with what's done, and one step at a time. Each step embeds the settings form
 * that does its work, so there is no second form to keep in step. Continue
 * re-reads the state and moves on once the step is done; Skip for now moves on
 * anyway, and the step stays open in the list and on the landing page.
 */
export function GuidedSetup({ requestedStep, extras }: { requestedStep: string | null; extras: SetupExtra[] }) {
  const [state, setState] = useState<SetupState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [notDone, setNotDone] = useState(false);
  const [checking, setChecking] = useState(false);

  const apply = useCallback((got: SetupState | { error: string }): SetupState | null => {
    if ('error' in got) {
      setLoadError(got.error);
      return null;
    }
    setState(got);
    setLoadError(null);
    return got;
  }, []);
  const fetchState = () => fetchSetupState().then(apply);
  const open = useCallback(
    (got: SetupState | { error: string }) => {
      const data = apply(got);
      if (data) setView(resumeAt(data.steps, requestedStep) ?? 'finished');
    },
    [apply, requestedStep],
  );

  useEffect(() => {
    // State is set in the callback only, once the request answers.
    void fetchSetupState().then(open);
  }, [open]);

  // The URL names the step, so a reload or a link resumes it; replaceState, as nothing on the server changes.
  const go = (next: View) => {
    setView(next);
    setNotDone(false);
    window.history.replaceState(null, '', next === 'finished' ? GET_STARTED_PATH : setupStepHref(next));
  };

  /** Past `from` once it's done, or as it is with `skip`. */
  const moveOn = async (from: SetupStepId, skip: boolean) => {
    setChecking(true);
    const data = await fetchState();
    setChecking(false);
    if (!data) return;
    if (!skip && !OPTIONAL_SETUP_STEPS.has(from) && data.steps.some((s) => s.id === from && !s.done)) {
      setNotDone(true);
      return;
    }
    go(stepAfter(data.steps, from) ?? 'finished');
  };

  if (!state || !view) {
    return loadError ? (
      <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
        <Button variant="outline" size="sm" onClick={() => void fetchSetupState().then(open)}>
          Retry
        </Button>
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">Loading…</p>
    );
  }

  if (state.packManaged) {
    return <p className="text-sm text-muted-foreground">This install&apos;s config comes from its pack, which sets everything up: there is nothing to do here.</p>;
  }

  const current = view === 'finished' ? null : state.steps.find((s) => s.id === view);
  const blocker = current ? blockedBy(state.steps, current.id) : null;

  return (
    <div className="flex flex-col gap-6 md:flex-row md:items-start">
      <nav aria-label="Setup steps" className="shrink-0 md:w-64">
        <ol className="space-y-1">
          {state.steps.map((step) => (
            <li key={step.id}>
              <button
                type="button"
                onClick={() => go(step.id)}
                aria-current={view === step.id ? 'step' : undefined}
                className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent', view === step.id && 'bg-accent font-medium')}
              >
                {step.done ? (
                  <CheckCircle2 aria-label="Done" className="h-4 w-4 shrink-0 text-emerald-600" />
                ) : (
                  <Circle aria-label={OPTIONAL_SETUP_STEPS.has(step.id) ? 'Optional' : 'To do'} className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                {SETUP_STEP_LABELS[step.id]}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      <section aria-label={current ? SETUP_STEP_LABELS[current.id] : 'Setup finished'} className="min-w-0 flex-1 space-y-6 rounded-lg border p-4 sm:p-6">
        {!current ? (
          <Finished />
        ) : blocker ? (
          <div className="space-y-3">
            <h2 className="text-xl font-semibold">{SETUP_STEP_LABELS[current.id]}</h2>
            <p className="text-sm text-muted-foreground">This step needs “{SETUP_STEP_LABELS[blocker]}” done first.</p>
            <Button onClick={() => go(blocker)}>Go to “{SETUP_STEP_LABELS[blocker]}”</Button>
          </div>
        ) : (
          <>
            {current.id === 'company' && <CompanyStep />}
            {current.id === 'llm' && <LlmStep />}
            {current.id === 'warehouse' && <WarehouseStep onSaved={() => void moveOn('warehouse', false)} />}
            {current.id === 'schemas' && <SchemaPicker onSaved={() => void moveOn('schemas', false)} />}
            {current.id === 'dbt' && <DbtStep />}
            {current.id === 'business' && <BusinessFactsForm onSaved={() => void moveOn('business', false)} />}
            {current.id === 'extras' && <ExtrasStep extras={extras} />}
            {current.id === 'first-question' && (
              <FirstQuestion state={state} onRated={() => void moveOn('first-question', false)} onGoTo={go} />
            )}
            <div className="flex flex-wrap items-center gap-2 border-t pt-4">
              {current.done && <Badge variant="secondary">Done</Badge>}
              <Button onClick={() => void moveOn(current.id, false)} disabled={checking}>
                {checking && <Loader2 className="h-4 w-4 animate-spin" />}
                Continue
              </Button>
              {!current.done && !OPTIONAL_SETUP_STEPS.has(current.id) && (
                <Button variant="ghost" onClick={() => void moveOn(current.id, true)} disabled={checking}>
                  Skip for now
                </Button>
              )}
              {loadError && (
                <p role="alert" className="w-full text-sm text-destructive">
                  {loadError} Try again.
                </p>
              )}
              {notDone && (
                <p role="status" className="w-full text-sm text-muted-foreground">
                  Not done yet: finish and save the form above, or skip it for now. It stays on your Finish setup list.
                </p>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function Finished() {
  return (
    <div className="space-y-3">
      <h2 className="text-xl font-semibold">You&apos;re set up</h2>
      <p className="text-sm text-muted-foreground">Every step is done or skipped. A skipped step stays in the list: open it to finish it.</p>
      <Button asChild>
        <Link href="/">Ask a question</Link>
      </Button>
    </div>
  );
}

function CompanyStep() {
  return (
    <>
      <StepQuestion
        title="Who may sign in?"
        why="nothing else can be saved until the install knows who may sign in, so this comes first."
        recommended="your company's email domain, so teammates sign in with their work address."
      />
      <CompanySignInSettings />
    </>
  );
}

type ProviderChoice = Exclude<LlmProvider, 'bolt'> | 'none';

const PROVIDERS: Choice<ProviderChoice>[] = [
  { id: 'anthropic', label: 'Anthropic API key', description: 'Claude, straight from Anthropic: the models the agent is built and tested on.', recommended: true },
  { id: 'bedrock', label: 'Amazon Bedrock', description: 'Claude through your AWS account and its billing.' },
  { id: 'openai', label: 'OpenAI-compatible endpoint', description: 'OpenAI, or a compatible service already configured by your admin.' },
  { id: 'openrouter', label: 'OpenRouter', description: "Many providers' models behind one key." },
  { id: 'none', label: "I don't have one", description: 'Get an Anthropic key: it takes a few minutes.' },
];

/** The org secret each provider's key is saved as. */
const KEY_SECRET: Record<Exclude<ProviderChoice, 'none'>, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  bedrock: 'BEDROCK_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

const ANTHROPIC_KEYS_URL = 'https://console.anthropic.com/settings/keys';

function LlmStep() {
  const [choice, setChoice] = useState<ProviderChoice | null>(null);
  const [secrets, setSecrets] = useState<string[]>([]);
  // Whether the list has answered: until then a stored key would look like none, and the form for a new one would be replaced, with what was typed, when it arrives.
  const [listed, setListed] = useState(false);
  const [refetch, setRefetch] = useState(0);
  // The keys saved here: stored before the refetch below lists them, each for its own provider only.
  const [savedKeys, setSavedKeys] = useState<string[]>([]);

  useEffect(() => {
    fetch('/api/admin/org-secrets')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { secrets?: { name: string }[] } | null) => setSecrets((data?.secrets ?? []).map((s) => s.name)))
      .catch(() => {})
      .finally(() => setListed(true));
  }, [savedKeys, refetch]);

  const provider = choice && choice !== 'none' ? choice : null;
  const secret = provider ? KEY_SECRET[provider] : null;
  const stored = secret !== null && (secrets.includes(secret) || savedKeys.includes(secret));

  return (
    <>
      <StepQuestion
        title="Which AI provider can you use?"
        why="the agent reads each question, writes the SQL and explains the result with it: nothing answers without one."
        recommended="an Anthropic API key, for the Claude models the agent is tuned for."
      />
      <ChoiceList label="AI provider" choices={PROVIDERS} value={choice} onChange={setChoice} />
      {choice === 'none' && (
        <div className="space-y-2 rounded-md border p-3 text-sm">
          <p>
            Create one in the Anthropic Console, under Settings → API keys. The account needs billing set up.{' '}
            <a href={ANTHROPIC_KEYS_URL} target="_blank" rel="noreferrer" className="underline">
              Get an Anthropic key
            </a>
          </p>
          <Button variant="outline" size="sm" onClick={() => setChoice('anthropic')}>
            I have a key now
          </Button>
        </div>
      )}
      {provider && secret && !listed && <p className="text-sm text-muted-foreground">Loading…</p>}
      {provider && secret && listed && (
        <>
          <div className="space-y-2">
            {stored ? (
              <>
                <h3 className="text-sm font-medium">1. Key saved</h3>
                <p className="text-xs text-muted-foreground">Your saved key is selected below. Go to step 2 to test it.</p>
                <details key={secret}>
                  <summary className="cursor-pointer text-sm">Replace the saved key</summary>
                  <p className="my-2 text-xs text-muted-foreground">Rotate replaces the key everywhere it is used.</p>
                  <OrgSecretInput name={secret} existingNames={secrets.includes(secret) ? secrets : [...secrets, secret]} confirmOverwrite onSaved={() => setSavedKeys((prev) => [...prev, secret])} />
                </details>
              </>
            ) : (
              <>
                <h3 className="text-sm font-medium">1. Enter the key</h3>
                <KeyHelp provider={provider} entering />
                <OrgSecretInput
                  key={secret}
                  name={secret}
                  createOnly
                  onSaved={() => setSavedKeys((prev) => [...prev, secret])}
                  // The key is stored after all (the list was out of date): read it again, and the step shows it as saved.
                  onStale={() => setRefetch((n) => n + 1)}
                />
              </>
            )}
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-medium">2. Choose a model, test it and save</h3>
            <p className="text-xs text-muted-foreground">
              {provider === 'openai' || provider === 'openrouter' ? (
                <>
                  Copy a model ID your account can use from{' '}
                  <a className="underline" target="_blank" rel="noreferrer" href={provider === 'openai' ? 'https://developers.openai.com/api/docs/models' : 'https://openrouter.ai/models'}>
                    {provider === 'openai' ? 'OpenAI models' : 'OpenRouter models'}
                  </a>{' '}
                  into Default model. {provider === 'openai' && 'For a custom endpoint, ask your admin to import its URL and key together before setup.'}
                </>
              ) : 'Start with the default model.'}{' '}
              Test makes one live call and may cost money. When it says Connected, choose Save, then Continue.
            </p>
            <LlmSettings key={`${provider}:${savedKeys.length}`} initialProvider={provider} initialKeyRef={stored ? orgSecretRef(secret) : undefined} />
          </div>
        </>
      )}
    </>
  );
}

function WarehouseStep({ onSaved }: { onSaved: () => void }) {
  const [type, setType] = useState<ConnectionType | 'unsure' | null>(null);
  const question = (
    <StepQuestion
      title="Where does your data live?"
      why="you can start with a spreadsheet or connect a database for live answers."
      recommended="upload a CSV or Excel export if you already have one. For live data, use the database behind your reports."
    />
  );

  if (type && type !== 'unsure') {
    return (
      <>
        {question}
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
          {type === 'spreadsheet' ? (
            <p className="flex-1">Preview the data, then choose Import spreadsheet. You can replace it later in Settings → Databases.</p>
          ) : (
            <p className="flex-1">
              <span className="font-medium">Recommended: connect as a read-only user or role.</span> Give it access only to the tables you need. Choose Test connection, then Add database when it passes.
            </p>
          )}
          <Button variant="ghost" size="sm" onClick={() => setType(null)}>
            Choose another source
          </Button>
        </div>
        <ConnectionEditor key={type} initialType={type} onSaved={onSaved} onUseSpreadsheet={() => setType('spreadsheet')} />
      </>
    );
  }

  return (
    <>
      {question}
      <EngineSearch
        renderEngine={(engine, alias) => (
          <button
            type="button"
            onClick={() => setType(engine)}
            className="flex h-full w-full flex-col justify-center gap-0.5 rounded-md border p-3 text-left text-sm font-medium hover:bg-accent"
          >
            {engine === 'spreadsheet' ? 'Upload spreadsheet' : CONNECTION_SPECS[engine].label}
            <EngineAlias alias={alias} />
          </button>
        )}
      />
      <Button variant="outline" onClick={() => setType('unsure')}>
        Not sure
      </Button>
      {type === 'unsure' && (
        <p role="note" className="text-sm text-muted-foreground">
          Search for the service you use. Supabase and Neon use PostgreSQL; PlanetScale uses MySQL. If you use Google Sheets,
          choose File → Download → Comma-separated values, then Upload spreadsheet. For a database on this computer,
          export the rows you want as CSV. Connections to localhost are blocked to protect other services on the computer.
        </p>
      )}
    </>
  );
}

function DbtStep() {
  const [uses, setUses] = useState<'yes' | 'no'>('no');
  return (
    <>
      <StepQuestion
        title="Do you use dbt?"
        why="descriptions help match your questions to the right tables. If you don’t recognize dbt, leave No selected."
      />
      <ChoiceList
        label="Do you use dbt?"
        value={uses}
        onChange={setUses}
        choices={[
          { id: 'no', label: 'No', description: 'Start with the table and column names in your database.' },
          { id: 'yes', label: 'Yes', description: 'Connect an existing dbt project on GitHub.' },
        ]}
      />
      {uses === 'yes' && (
        <>
          <p className="text-sm text-muted-foreground">
            In GitHub, copy the owner and project name into <code>repo</code> as <code>owner/project</code>.
            For <code>root</code>, use the folder containing{' '}
            <a href="https://docs.getdbt.com/reference/dbt_project.yml" target="_blank" rel="noreferrer" className="underline">dbt_project.yml</a>.
            Leave it blank if the file is at the top level. Use a key with read-only access to this repository.
            Use New secret beside privateKeyRef for the GitHub App key or tokenRef for a token, not both. If you’re unsure, skip this step for now.
          </p>
          <ConnectorSettings only="dbt" />
        </>
      )}
      {uses === 'no' && <OrgConfigDrafter guided />}
    </>
  );
}

function ExtrasStep({ extras }: { extras: SetupExtra[] }) {
  return (
    <>
      <StepQuestion title="Optional extras" why="none of these is needed for good answers, but each is quicker now than later." />
      {extras.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing extra on this install.</p>
      ) : (
        extras.map((extra) => (
          <section key={extra.id} aria-label={extra.title} className="space-y-2 rounded-md border p-3">
            <h3 className="flex flex-wrap items-center gap-2 font-medium">
              {extra.title}
              {extra.recommended && <Badge variant="secondary">Recommended</Badge>}
            </h3>
            <p className="text-sm text-muted-foreground">{extra.why}</p>
            {extra.content}
          </section>
        ))
      )}
    </>
  );
}
