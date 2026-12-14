'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, Loader2, Plus, Save, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { isConsumerEmailDomain } from '@/lib/auth/consumer-email-domains';
import type { CompanyDetails, DraftSection, ReviewIssue, SectionDecision } from '@/lib/onboarding/review';
import { orgSecretRef } from '@/lib/org-config/secret-names';
import { ConsumerDomainConfirm } from './ConsumerDomainConfirm';
import { OrgSecretInput } from './OrgSecretInput';

// Settings → Onboarding, once a draft is ready: accept, edit or
// reject each drafted section, set the company details (name, email domains,
// sign-in methods), check the result and save it as the org config.

interface Review {
  version: number | null;
  packOwned: boolean;
  sections: DraftSection[];
  details: CompanyDetails;
}

type Provider = Record<string, unknown>;
type Action = SectionDecision['action'];

const DETAILS = 'details';

/** The sign-in methods this form edits, with their fields besides clientSecretRef. */
const PROVIDER_TYPES: { type: string; label: string; fields: { key: string; label: string; optional?: boolean }[]; secret: boolean }[] = [
  { type: 'google', label: 'Google', fields: [{ key: 'clientId', label: 'Client ID' }], secret: true },
  {
    type: 'microsoft-entra-id',
    label: 'Microsoft Entra ID',
    fields: [
      { key: 'clientId', label: 'Client ID' },
      { key: 'tenantId', label: 'Tenant ID' },
    ],
    secret: true,
  },
  {
    type: 'oidc',
    label: 'OIDC',
    fields: [
      { key: 'name', label: 'Button label', optional: true },
      { key: 'issuer', label: 'Issuer URL' },
      { key: 'clientId', label: 'Client ID' },
    ],
    secret: true,
  },
  { type: 'trusted-header', label: 'Trusted header (auth proxy)', fields: [{ key: 'emailHeader', label: 'Email header', optional: true }], secret: false },
  { type: 'dev', label: 'Email-only (development)', fields: [], secret: false },
];

function parseDomains(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/** Providers as the schema expects them: empty optional fields left out rather than sent as "". */
function cleanProviders(providers: Provider[]): Provider[] {
  return providers.map((p) => {
    const spec = PROVIDER_TYPES.find((t) => t.type === p.type);
    if (!spec) return p;
    const optional = new Set(spec.fields.filter((f) => f.optional).map((f) => f.key));
    return Object.fromEntries(Object.entries(p).filter(([key, value]) => !(optional.has(key) && value === '')));
  });
}

interface DetailsForm {
  displayName: string;
  domains: string;
  providers: Provider[];
}

/** Each company detail as a save sends it, so a reformatted field (or reordered provider keys) doesn't count as edited. */
function sentDetails({ displayName, domains, providers }: DetailsForm) {
  const sorted = cleanProviders(providers).map((p) => Object.fromEntries(Object.entries(p).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  return { displayName, domains: JSON.stringify(parseDomains(domains)), providers: JSON.stringify(sorted) };
}

function issueText(issue: ReviewIssue): string {
  const where = [issue.line ? `line ${issue.line}` : '', issue.path].filter(Boolean).join(', ');
  return where ? `${where}: ${issue.message}` : issue.message;
}

function Issues({ issues, testId }: { issues: ReviewIssue[]; testId: string }) {
  if (issues.length === 0) return null;
  return (
    <ul className="list-disc pl-5 text-sm text-destructive" data-testid={testId}>
      {issues.map((issue, i) => (
        <li key={i}>{issueText(issue)}</li>
      ))}
    </ul>
  );
}

function SectionCard({
  section,
  decision,
  editText,
  issues,
  onDecide,
  onEdit,
}: {
  section: DraftSection;
  decision: Action | undefined;
  editText: string;
  issues: ReviewIssue[];
  onDecide: (action: Action) => void;
  onEdit: (text: string) => void;
}) {
  const id = useId();
  const title = section.key === null ? 'knowledge.md' : `${section.file}: ${section.key}`;
  return (
    <section className="space-y-2 rounded-md border p-3" data-testid={`section-${section.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        {section.guesses.length > 0 && <Badge variant="outline">{section.guesses.length} guessed, confirm</Badge>}
        <span className="text-xs text-muted-foreground">{section.current === null ? 'New' : 'Replaces the current one'}</span>
      </div>
      {section.guesses.length > 0 && (
        <ul className="list-disc pl-5 text-xs text-muted-foreground">
          {section.guesses.map((g) => (
            <li key={g.path.join('.')}>
              <code>{g.path.join('.')}</code> ({g.source}){g.note ? `: ${g.note}` : ''}
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2" role="group" aria-label={`Decision for ${title}`}>
        {(['accept', 'edit', 'reject'] as const).map((action) => (
          <Button key={action} size="sm" variant={decision === action ? 'default' : 'outline'} aria-pressed={decision === action} onClick={() => onDecide(action)}>
            {action === 'accept' ? 'Accept' : action === 'edit' ? 'Edit' : 'Reject'}
          </Button>
        ))}
      </div>
      {decision === 'edit' ? (
        <div className="space-y-1">
          <Label htmlFor={`${id}-edit`}>Edited {title}</Label>
          <Textarea id={`${id}-edit`} className="min-h-48 font-mono text-xs" value={editText} onChange={(e) => onEdit(e.target.value)} spellCheck={false} />
        </div>
      ) : (
        <pre className="max-h-[24rem] overflow-auto rounded-md border bg-muted/40 p-3 text-xs">{section.draft}</pre>
      )}
      {section.current !== null && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Current version</summary>
          <pre className="mt-1 max-h-[24rem] overflow-auto rounded-md border p-3">{section.current}</pre>
        </details>
      )}
      <Issues issues={issues} testId={`issues-${section.id}`} />
    </section>
  );
}

function ProviderRow({
  index,
  provider,
  secretNames,
  secretsAvailable,
  onChange,
  onRemove,
  onSecretSaved,
}: {
  index: number;
  provider: Provider;
  secretNames: string[];
  secretsAvailable: boolean;
  onChange: (provider: Provider) => void;
  onRemove: () => void;
  onSecretSaved: () => void;
}) {
  const id = useId();
  const [storing, setStoring] = useState(false);
  const spec = PROVIDER_TYPES.find((t) => t.type === provider.type);
  const value = (key: string) => (typeof provider[key] === 'string' ? (provider[key] as string) : '');
  const ref = value('clientSecretRef');
  const refs = secretNames.map(orgSecretRef);

  return (
    <div className="space-y-2 rounded-md border p-3" data-testid={`provider-${index}`}>
      <div className="flex items-end gap-2">
        <div className="flex-1 space-y-1">
          <Label htmlFor={`${id}-type`}>Sign-in method {index + 1}</Label>
          {spec ? (
            <NativeSelect id={`${id}-type`} value={spec.type} onChange={(e) => onChange({ type: e.target.value })}>
              {PROVIDER_TYPES.map((t) => (
                <option key={t.type} value={t.type}>
                  {t.label}
                </option>
              ))}
            </NativeSelect>
          ) : (
            // email-link, or a type this form doesn't know: kept as configured.
            <p id={`${id}-type`} className="text-sm">
              {String(provider.type)} (kept as configured)
            </p>
          )}
        </div>
        <Button size="sm" variant="ghost" aria-label={`Remove sign-in method ${index + 1}`} onClick={onRemove}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      {spec?.fields.map((field) => (
        <div key={field.key} className="space-y-1">
          <Label htmlFor={`${id}-${field.key}`}>
            {field.label}
            {field.optional ? ' (optional)' : ''}
          </Label>
          <Input id={`${id}-${field.key}`} value={value(field.key)} onChange={(e) => onChange({ ...provider, [field.key]: e.target.value })} />
        </div>
      ))}
      {spec?.secret && (
        <div className="space-y-1">
          <Label htmlFor={`${id}-secret`}>Client secret</Label>
          <NativeSelect id={`${id}-secret`} value={ref} onChange={(e) => onChange({ ...provider, clientSecretRef: e.target.value })}>
            <option value="">Choose a secret…</option>
            {ref && !refs.includes(ref) && <option value={ref}>{ref}</option>}
            {refs.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </NativeSelect>
          {secretsAvailable &&
            (storing ? (
              <OrgSecretInput
                existingNames={secretNames}
                onStale={onSecretSaved}
                onCancel={() => setStoring(false)}
                onSaved={({ name }) => {
                  setStoring(false);
                  onSecretSaved();
                  onChange({ ...provider, clientSecretRef: orgSecretRef(name) });
                }}
              />
            ) : (
              <Button size="sm" variant="link" className="px-0" onClick={() => setStoring(true)}>
                Store a new secret
              </Button>
            ))}
        </div>
      )}
    </div>
  );
}

/**
 * Reviews the ready draft draftId against the current org config
 * (GET/POST /api/admin/onboarding/drafts/[id]/review) and saves it
 * (POST .../apply). Only org secret references go through this form; values
 * are stored by OrgSecretInput. A new `reloadKey` re-reads the review (another
 * version was saved), keeping the decisions, edits and details made so far.
 * Details not edited here take the reloaded values. When someone else changed
 * a detail edited here too, or the current text of a section accepted or
 * edited here, the save stays on the earlier version (refused with a 409) and
 * the form says so up front.
 */
export function OrgConfigReview({ draftId, onApplied, reloadKey = 0 }: { draftId: string; onApplied: () => void; reloadKey?: number }) {
  const id = useId();
  const [review, setReview] = useState<Review | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Record<string, Action>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [displayName, setDisplayName] = useState('');
  const [domains, setDomains] = useState('');
  const [allowConsumer, setAllowConsumer] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [secretNames, setSecretNames] = useState<string[]>([]);
  const [secretsAvailable, setSecretsAvailable] = useState(true);
  const [issues, setIssues] = useState<ReviewIssue[] | null>(null);
  const [error, setError] = useState<{ message: string; stale?: boolean } | null>(null);
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);
  // The version the form was loaded from, and its details and each section's current text then: a save is checked against it.
  const [expectedVersion, setExpectedVersion] = useState<number | null>(null);
  const loadedDetails = useRef<DetailsForm | null>(null);
  const loadedCurrent = useRef<Record<string, string | null>>({});
  // Only the latest load applies, so an earlier response landing last can't regress the form.
  const loadSeq = useRef(0);
  // The latest load that has finished: behind loadSeq while a reload is in flight.
  const settledSeq = useRef(0);
  const form = useRef<DetailsForm>({ displayName, domains, providers });
  const decisionsRef = useRef(decisions);
  // Whether a conflict is up now, set where one is raised or cleared, for a check that lands before the next render.
  const staleRef = useRef(false);
  useEffect(() => {
    form.current = { displayName, domains, providers };
    decisionsRef.current = decisions;
  });

  const loadSecrets = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/org-secrets');
      const data = await res.json();
      if (!res.ok) return;
      setSecretsAvailable(data.available !== false);
      setSecretNames((data.secrets ?? []).map((s: { name: string }) => s.name));
    } catch {
      // The pickers then offer only the current references; the form still works.
    }
  }, []);

  const load = useCallback(async (keepForm = false) => {
    const seq = ++loadSeq.current;
    staleRef.current = false;
    setError(null);
    setIssues(null);
    try {
      const res = await fetch(`/api/admin/onboarding/drafts/${draftId}/review`);
      const data = await res.json();
      if (seq !== loadSeq.current) return;
      if (!res.ok) throw new Error(data.error ?? 'Could not load the review');
      setReview(data);
      setLoadError(null);
      const ids = new Set((data.sections as DraftSection[]).map((s) => s.id));
      const drafted = Object.fromEntries(data.sections.map((s: DraftSection) => [s.id, s.draft]));
      const current: Record<string, string | null> = Object.fromEntries(data.sections.map((s: DraftSection) => [s.id, s.current]));
      const fresh: DetailsForm = {
        displayName: data.details.displayName,
        domains: data.details.allowedEmailDomains.join(', '),
        providers: data.details.providers,
      };
      if (keepForm && loadedDetails.current) {
        // Of the sections still there.
        setDecisions((prev) => Object.fromEntries(Object.entries(prev).filter(([sectionId]) => ids.has(sectionId))));
        setEdits((prev) => ({ ...drafted, ...Object.fromEntries(Object.entries(prev).filter(([sectionId]) => ids.has(sectionId))) }));
        const was = sentDetails(loadedDetails.current);
        const now = sentDetails(form.current);
        const next = sentDetails(fresh);
        const keys = ['displayName', 'domains', 'providers'] as const;
        const decided = decisionsRef.current;
        // Someone else changed a detail edited here too, or a section accepted or edited here: keep the version
        // the form was loaded from, so the save is refused (409) rather than overwriting theirs.
        const detailClash = keys.some((k) => now[k] !== was[k] && next[k] !== was[k] && next[k] !== now[k]);
        const sectionClash = Object.entries(decided).some(
          ([sectionId, action]) => action !== 'reject' && sectionId in current && sectionId in loadedCurrent.current && current[sectionId] !== loadedCurrent.current[sectionId],
        );
        if (detailClash || sectionClash) {
          staleRef.current = true;
          setError({ message: 'Someone else changed what you are editing here since you opened this review. Saving would overwrite it: reload to see their changes.', stale: true });
          return;
        }
        // Details not edited here take the reloaded values, so the newer version doesn't carry old ones back.
        if (now.displayName === was.displayName) setDisplayName(fresh.displayName);
        if (now.domains === was.domains && next.domains !== was.domains) {
          setDomains(fresh.domains);
          setAllowConsumer(false);
        }
        if (now.providers === was.providers) setProviders(fresh.providers);
        loadedDetails.current = fresh;
        loadedCurrent.current = current;
        setExpectedVersion(data.version);
        return;
      }
      setDecisions({});
      setEdits(drafted);
      setDisplayName(fresh.displayName);
      setDomains(fresh.domains);
      setAllowConsumer(false);
      setProviders(fresh.providers);
      loadedDetails.current = fresh;
      loadedCurrent.current = current;
      setExpectedVersion(data.version);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setLoadError(err instanceof Error ? err.message : 'Could not load the review');
    } finally {
      if (seq === loadSeq.current) settledSeq.current = seq;
    }
  }, [draftId]);

  useEffect(() => {
    void load();
    void loadSecrets();
  }, [load, loadSecrets]);

  const loadedKey = useRef(reloadKey);
  useEffect(() => {
    if (loadedKey.current === reloadKey) return;
    loadedKey.current = reloadKey;
    void load(true);
  }, [load, reloadKey]);

  if (loadError) return <p className="text-sm text-destructive">{loadError}</p>;
  if (!review) return <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading the review" />;

  const body = () => ({
    expectedVersion,
    ...(allowConsumer && { allowConsumerDomain: true }),
    decisions: Object.fromEntries(
      Object.entries(decisions).map(([sectionId, action]) => [sectionId, action === 'edit' ? { action, text: edits[sectionId] ?? '' } : { action }]),
    ),
    details: { displayName, allowedEmailDomains: parseDomains(domains), providers: cleanProviders(providers) },
  });

  const send = async (kind: 'check' | 'save') => {
    setBusy(kind);
    // A check passing against a load that has since been replaced, or was still in flight, says nothing about the form now.
    const seq = loadSeq.current;
    const settled = settledSeq.current === seq;
    // A check doesn't resolve a conflict (only Reload does), so its stale message stays up through one.
    const keepStale = (next: { message: string; stale?: boolean } | null) => (prev: typeof error) => (kind === 'check' && prev?.stale ? prev : next);
    setError(keepStale(null));
    if (kind === 'save') staleRef.current = false;
    try {
      const res = await fetch(`/api/admin/onboarding/drafts/${draftId}/${kind === 'check' ? 'review' : 'apply'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body()),
      });
      const data = await res.json();
      if (kind === 'check' && res.ok) {
        setIssues(data.issues);
        // A passing check doesn't make a conflicted form savable, so it says nothing while one is up.
        if (data.ok && settled && seq === loadSeq.current && !staleRef.current) toast.success(data.changed ? 'Ready to save' : 'Valid, but nothing would change');
        return;
      }
      if (res.ok) {
        setIssues([]);
        toast.success(`Saved as org config version ${data.version}`);
        onApplied();
        return;
      }
      setIssues(data.issues ?? null);
      if (res.status === 409) staleRef.current = true;
      setError(keepStale({ message: data.error ?? 'Could not save', stale: res.status === 409 }));
    } catch {
      setError(keepStale({ message: kind === 'check' ? 'Could not check the review' : 'Could not save' }));
    } finally {
      setBusy(null);
    }
  };

  const issuesFor = (section: string) => (issues ?? []).filter((i) => i.section === section);
  const known = new Set([DETAILS, ...review.sections.map((s) => s.id)]);
  // CONFIG and anything else not shown with a section or the details.
  const otherIssues = (issues ?? []).filter((i) => !known.has(i.section));
  const undecided = review.sections.filter((s) => !decisions[s.id]).length;
  const consumerDomains = [...new Set(parseDomains(domains).map((d) => d.toLowerCase()).filter(isConsumerEmailDomain))];

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Company details</h2>
        <div className="space-y-1">
          <Label htmlFor={`${id}-name`}>Company name</Label>
          <Input id={`${id}-name`} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-domains`}>Allowed email domains</Label>
          <p className="text-xs text-muted-foreground">Who may sign in, e.g. acme.com. Separate with commas. Your own domain must stay on the list.</p>
          <Input
            id={`${id}-domains`}
            value={domains}
            onChange={(e) => {
              setDomains(e.target.value);
              // A confirmation covers the domains it was given for.
              setAllowConsumer(false);
            }}
          />
          <ConsumerDomainConfirm domains={consumerDomains} checked={allowConsumer} onCheckedChange={setAllowConsumer} />
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Sign-in methods</h3>
          <p className="text-xs text-muted-foreground">
            None listed: the deployment&apos;s AUTH_* settings apply. At least one method you can use must remain.
          </p>
          {providers.map((provider, i) => (
            <ProviderRow
              key={i}
              index={i}
              provider={provider}
              secretNames={secretNames}
              secretsAvailable={secretsAvailable}
              onChange={(next) => setProviders(providers.map((p, j) => (j === i ? next : p)))}
              onRemove={() => setProviders(providers.filter((_, j) => j !== i))}
              onSecretSaved={() => void loadSecrets()}
            />
          ))}
          <Button size="sm" variant="outline" onClick={() => setProviders([...providers, { type: 'google', clientId: '', clientSecretRef: '' }])}>
            <Plus className="h-4 w-4" />
            Add sign-in method
          </Button>
        </div>
        <Issues issues={issuesFor(DETAILS)} testId="issues-details" />
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Drafted sections</h2>
        <p className="text-sm text-muted-foreground">
          {review.version === null
            ? 'Nothing is saved yet: saving writes the first org config from the company details and the sections you keep.'
            : 'Saving replaces only the sections you accept or edit; the rest of the current config stays as written.'}
        </p>
        {review.packOwned && (
          <p className="text-sm text-muted-foreground" data-testid="pack-owned">
            The current config comes from the deployment&apos;s pack. Once you save, it is yours: later pack updates no longer apply.
          </p>
        )}
        {review.sections.length === 0 && <p className="text-sm text-muted-foreground">The draft has no sections to review.</p>}
        {review.sections.map((section) => (
          <SectionCard
            key={section.id}
            section={section}
            decision={decisions[section.id]}
            editText={edits[section.id] ?? section.draft}
            issues={issuesFor(section.id)}
            onDecide={(action) => setDecisions({ ...decisions, [section.id]: action })}
            onEdit={(text) => setEdits({ ...edits, [section.id]: text })}
          />
        ))}
      </section>

      <Issues issues={otherIssues} testId="issues-config" />
      {error && (
        <div className="space-y-1 text-sm text-destructive" data-testid="review-error">
          <p>{error.message}</p>
          {error.stale && (
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Reload
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => void send('check')} disabled={busy !== null}>
          {busy === 'check' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
          Check
        </Button>
        <Button onClick={() => void send('save')} disabled={busy !== null || undecided > 0 || (consumerDomains.length > 0 && !allowConsumer)}>
          {busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save as org config
        </Button>
        {undecided > 0 && <span className="text-xs text-muted-foreground">{undecided} section(s) still need a decision</span>}
      </div>
    </div>
  );
}
