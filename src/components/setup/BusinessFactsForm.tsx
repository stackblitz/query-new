'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { businessFactsMarkdown, parseBusinessFacts, withBusinessFacts } from '@/lib/setup/steps';
import { StepQuestion } from './parts';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const METRIC_FIELDS = 5;

interface Loaded {
  /** knowledge.md and the version it was read at (GET /api/admin/org-knowledge). */
  knowledge: { version: number | null; knowledgeMd: string };
  /** The sign-in form as Company & sign-in reads it (GET /api/admin/company); null when it can't be edited. */
  company: { version: number; signIn: { displayName?: string; allowedEmailDomains: string[] } & Record<string, unknown>; leftOut: string[] } | null;
}

async function fetchLoaded(): Promise<Loaded | { error: string }> {
  try {
    const [knowledgeRes, companyRes] = await Promise.all([fetch('/api/admin/org-knowledge'), fetch('/api/admin/company')]);
    const knowledge = await knowledgeRes.json();
    if (!knowledgeRes.ok) return { error: knowledge.error ?? 'Could not load your org knowledge' };
    // Without the company settings the form leaves the name out.
    const company = companyRes.ok ? await companyRes.json().catch(() => null) : null;
    return { knowledge, company: company?.version && company.signIn ? { version: company.version, signIn: company.signIn, leftOut: company.leftOut ?? [] } : null };
  } catch {
    return { error: 'Could not load your org knowledge' };
  }
}

function thisTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function timeZones(current: string): string[] {
  const all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return all.includes(current) ? all : [current, ...all];
}

/**
 * Step 4, "A few facts about your business": the company name goes
 * to Company & sign-in (PUT /api/admin/company), the rest to knowledge.md's
 * Business facts section (PUT /api/admin/org-knowledge), which every chat and
 * dashboard prompt carries. No other form holds these facts.
 */
export function BusinessFactsForm({ onSaved }: { onSaved: () => void }) {
  const id = useId();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fiscalYearStart, setFiscalYearStart] = useState('January');
  const [timezone, setTimezone] = useState(thisTimeZone);
  const [metrics, setMetrics] = useState<string[]>(() => Array(METRIC_FIELDS).fill(''));

  const apply = useCallback((got: Loaded | { error: string }) => {
    if ('error' in got) {
      setProblem(got.error);
      return;
    }
    setLoaded(got);
    setName(got.company?.signIn.displayName ?? '');
    // A saved section fills the form, to edit it.
    const saved = parseBusinessFacts(got.knowledge.knowledgeMd);
    if (saved.description) setDescription(saved.description);
    if (MONTHS.includes(saved.fiscalYearStart)) setFiscalYearStart(saved.fiscalYearStart);
    if (saved.timezone) setTimezone(saved.timezone);
    if (saved.metrics.length > 0) setMetrics([...saved.metrics, ...Array(METRIC_FIELDS).fill('')].slice(0, Math.max(METRIC_FIELDS, saved.metrics.length)));
  }, []);

  useEffect(() => {
    // State is set in the callback only, once the requests answer.
    void fetchLoaded().then(apply);
  }, [apply]);

  const named = metrics.map((m) => m.trim()).filter(Boolean);
  const canSave = Boolean(loaded?.knowledge.version) && description.trim() !== '' && named.length > 0 && !saving;

  // Stored providers the read left out would be dropped by a save that sends signIn back (as Company & sign-in warns).
  const nameLocked = (loaded?.company?.leftOut.length ?? 0) > 0;

  const save = async () => {
    if (!loaded?.knowledge.version) return;
    setSaving(true);
    setProblem(null);
    try {
      const company = loaded.company;
      if (company && !nameLocked && name.trim() !== (company.signIn.displayName ?? '')) {
        const res = await fetch('/api/admin/company', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          // The stored domains, unchanged: a consumer one among them was confirmed when it was saved.
          body: JSON.stringify({ expectedVersion: company.version, signIn: { ...company.signIn, displayName: name.trim() || undefined }, allowConsumerDomain: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error ?? 'Could not save the company name');
      }
      const section = businessFactsMarkdown({ description, fiscalYearStart, timezone, metrics: named });
      const res = await fetch('/api/admin/org-knowledge', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ knowledgeMd: withBusinessFacts(loaded.knowledge.knowledgeMd, section), version: loaded.knowledge.version }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? 'Could not save the facts');
      toast.success('Business facts saved');
      onSaved();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'Could not save');
      // A save that landed (the name) moved the versions on: read them again for the retry.
      void fetchLoaded().then((got) => {
        if (!('error' in got)) setLoaded(got);
      });
    } finally {
      setSaving(false);
    }
  };

  const zone = thisTimeZone();

  return (
    <>
      <StepQuestion
        title="A few facts about your business"
        why='questions like "last quarter" or "revenue this year" depend on them. They are saved to your org knowledge, which every answer reads.'
        recommended="this computer's time zone, and January if your fiscal year is the calendar year."
      />
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
      {!loaded ? (
        !problem && <p className="text-sm text-muted-foreground">Loading…</p>
      ) : loaded.knowledge.version === null ? (
        <p className="text-sm text-muted-foreground">Save Company &amp; sign-in first: there is no org config to add these to yet.</p>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {loaded.company && (
            <div className="space-y-2">
              <Label htmlFor={`${id}-name`}>Company name</Label>
              <Input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" className="max-w-sm" disabled={nameLocked} />
              {nameLocked && (
                <p className="text-xs text-muted-foreground">
                  Change it in{' '}
                  <Link href="/settings/admin/company" className="underline">
                    Company &amp; sign-in
                  </Link>
                  : some stored sign-in methods can&apos;t be shown here, and saving the name here would remove them.
                </p>
              )}
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor={`${id}-what`}>What does the company do?</Label>
            <Textarea
              id={`${id}-what`}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="We sell project management software to construction firms, billed monthly per seat."
              rows={3}
            />
          </div>
          <div className="flex flex-wrap gap-4">
            <div className="space-y-2">
              <Label htmlFor={`${id}-fiscal`}>Fiscal year starts in</Label>
              <select
                id={`${id}-fiscal`}
                value={fiscalYearStart}
                onChange={(e) => setFiscalYearStart(e.target.value)}
                className="h-9 rounded-md border bg-background px-2 text-sm"
              >
                {MONTHS.map((month) => (
                  <option key={month} value={month}>
                    {month === 'January' ? 'January (recommended: the calendar year)' : month}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${id}-zone`}>Time zone</Label>
              <select id={`${id}-zone`} value={timezone} onChange={(e) => setTimezone(e.target.value)} className="h-9 max-w-xs rounded-md border bg-background px-2 text-sm">
                {timeZones(timezone).map((tz) => (
                  <option key={tz} value={tz}>
                    {tz === zone ? `${tz} (recommended: this computer's)` : tz}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">The 3–5 metrics people ask about most</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {metrics.map((metric, i) => (
                <Input
                  key={i}
                  aria-label={`Metric ${i + 1}`}
                  value={metric}
                  onChange={(e) => setMetrics((prev) => prev.map((m, j) => (j === i ? e.target.value : m)))}
                  placeholder={['Monthly recurring revenue', 'Active customers', 'Churn rate', 'Average order value', 'Pipeline'][i] ?? ''}
                />
              ))}
            </div>
          </fieldset>
          <Button type="submit" disabled={!canSave}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Save facts
          </Button>
        </form>
      )}
    </>
  );
}
