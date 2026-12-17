'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronRight, CircleHelp, Loader2, RotateCcw, ShieldCheck, Wand2, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type {
  CertificationCriterion,
  CertificationLoopDTO,
  CertificationLoopStopReason,
  CertificationReviewDTO,
  CertificationVerdict,
  CertificationWidgetReview,
} from '@/lib/dashboards/certification-types';

interface CertificationReviewCardProps {
  dashboardId: string;
  reviewId: string;
  /** Bumped by the sidebar when the dashboard may have changed; triggers a re-read. */
  refreshKey: number;
  /** Put a fix prompt in the chat composer (not sent). */
  onApplyPrompt: (text: string) => void;
  onRerun: () => void;
  onCertified: () => void;
  /** Disable actions while a run is in progress. */
  busy?: boolean;
  /** Changes when the dashboard changes on the page; re-checks a card that offers Certify. */
  dashboardRevision?: unknown;
}

const CRITERION_LABEL: Record<CertificationCriterion, string> = {
  marts: 'Answer surface',
  simplicity: 'Simplicity',
  scope: 'Scope',
  correctness: 'Runs',
  refreshable: 'Refresh',
  time_range: 'Time range',
  title: 'Title',
};

// Why the automatic fix loop handed back. 'passed' and 'incomplete' have their own callouts.
const STOP_REASON_TEXT: Partial<Record<CertificationLoopStopReason, string>> = {
  needs_owner: 'What is left needs your answer or a change only you can make, so automatic fixing stopped here.',
  max_rounds: 'Automatic fixing ran its {max} rounds. What is left is below.',
  no_progress: 'The last automatic fix didn\'t change the result, so it stopped here.',
  owner_took_over: 'Automatic fixing stopped because a message was sent in the chat.',
  limit_reached: 'Automatic fixing stopped because your organization reached a usage limit. Try again later.',
  cancelled: 'Automatic fixing was stopped.',
  failed: 'Automatic fixing stopped because a run failed.',
};

const VERDICT_STYLE: Record<CertificationVerdict, { label: string; className: string; Icon: typeof CheckCircle2 }> = {
  pass: { label: 'Pass', className: 'text-emerald-700 dark:text-emerald-400', Icon: CheckCircle2 },
  fail: { label: 'Needs changes', className: 'text-red-700 dark:text-red-400', Icon: XCircle },
  question: { label: 'Question', className: 'text-amber-700 dark:text-amber-400', Icon: CircleHelp },
};

export function CertificationReviewCard({
  dashboardId,
  reviewId,
  refreshKey,
  onApplyPrompt,
  onRerun,
  onCertified,
  busy = false,
  dashboardRevision,
}: CertificationReviewCardProps) {
  const [review, setReview] = useState<CertificationReviewDTO | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [certifying, setCertifying] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/dashboards/${dashboardId}/certification-reviews/${reviewId}`);
      if (!res.ok) throw new Error('load failed');
      setReview(await res.json());
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [dashboardId, reviewId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // An edit outside the chat can make the offered Certify stale. Only the card
  // offering it needs the re-read; every other card's actions don't depend on it.
  const canCertify = review ? review.certify_blocker === null : false;
  useEffect(() => {
    if (canCertify) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dashboardRevision]);

  const handleCertify = useCallback(async () => {
    if (!review || certifying) return;
    setCertifying(true);
    try {
      const res = await fetch(`/api/dashboards/${dashboardId}/certify/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewId: review.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((data as { error?: string }).error ?? 'Could not certify');
      toast.success('Dashboard certified and published');
      onCertified();
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not certify');
      await load();
    } finally {
      setCertifying(false);
    }
  }, [review, certifying, dashboardId, onCertified, load]);

  if (loadError) {
    return <div className="rounded-lg border px-3 py-2 text-xs text-muted-foreground">Couldn&apos;t load the certification review.</div>;
  }
  if (!review) {
    return <div className="rounded-lg border px-3 py-2 text-xs text-muted-foreground">Loading certification review…</div>;
  }

  const failing = review.widgets.filter((w) => w.verdict !== 'pass');
  const suggestions = review.widgets.filter((w) => w.verdict === 'pass' && w.proposal);
  const passingPlain = review.widgets.filter((w) => w.verdict === 'pass' && !w.proposal);
  const loop = review.loop;

  // An earlier round of an automatic fix loop: its issues went to a fix run
  // and the next review below has the result, so one line is enough.
  if (loop?.superseded) {
    return (
      <div className="flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs text-muted-foreground">
        <Wand2 className="h-3.5 w-3.5 shrink-0" />
        <span>
          Review {loop.round + 1}: {failing.length} widget{failing.length === 1 ? '' : 's'} needed changes. Fixed automatically; the next review is below.
        </span>
      </div>
    );
  }

  // While the loop is still going, this review's changes are being made for
  // the owner, so the manual "apply" controls stay out of the way.
  const loopRunning = Boolean(loop && !loop.stop_reason && review.status === 'changes_requested');
  const stale = !review.is_current && !review.certified && !loopRunning;
  const stopText = loop?.stop_reason ? STOP_REASON_TEXT[loop.stop_reason]?.replace('{max}', String(loop.max_rounds)) : null;

  return (
    <div className="rounded-lg border bg-card text-card-foreground text-sm overflow-hidden">
      <ReviewHeader review={review} failingCount={failing.length} />

      <div className="px-3 py-3 space-y-3">
        {review.summary && <p className="text-xs text-muted-foreground leading-relaxed">{review.summary}</p>}

        {loop && loop.earlier_rounds.length > 0 && <EarlierRounds loop={loop} />}

        {loopRunning && (
          <Callout tone="neutral">
            <p className="flex items-center gap-1.5">
              <Loader2 className={cn('h-3.5 w-3.5 shrink-0', loop?.fixing && 'animate-spin')} />
              {loop?.fixing
                ? `Fixing automatically (round ${loop.round + 1} of ${loop.max_rounds}). The review runs again when the fix is done.`
                : 'Starting the automatic fix…'}
            </p>
          </Callout>
        )}

        {stopText && review.status === 'changes_requested' && (
          <Callout tone="neutral">
            <p>{stopText}</p>
          </Callout>
        )}

        {stale && review.status !== 'running' && (
          <Callout tone="neutral">
            <p>The dashboard has changed since this review ran, so it no longer applies.</p>
            <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={onRerun} disabled={busy}>
              <RotateCcw className="h-3.5 w-3.5" />
              Run the review again
            </Button>
          </Callout>
        )}

        {review.status === 'incomplete' && !stale && (
          <Callout tone="neutral">
            <p>The review didn&apos;t finish.</p>
            <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={onRerun} disabled={busy}>
              <RotateCcw className="h-3.5 w-3.5" />
              Run the review again
            </Button>
          </Callout>
        )}

        {review.status === 'passed' && review.certified && (
          <Callout tone="success">
            <p className="font-medium">Certified and published.</p>
            <p className="text-xs">Everyone at the company can find it. Changing a chart&apos;s query, title or filters removes the certification until it passes another review.</p>
          </Callout>
        )}

        {review.status === 'passed' && !review.certified && review.is_current && review.certify_blocker && (
          <p className="text-xs text-muted-foreground">{review.certify_blocker}</p>
        )}

        {review.certify_blocker === null && (
          <Callout tone="success">
            <p className="font-medium">Every widget passed. Certify this dashboard?</p>
            <p className="text-xs">Certifying also makes it public, so everyone at the company can find it.</p>
            <Button size="sm" className="h-7 gap-1.5 text-xs" onClick={handleCertify} disabled={certifying || busy}>
              <ShieldCheck className="h-3.5 w-3.5" />
              {certifying ? 'Certifying…' : 'Certify and publish'}
            </Button>
          </Callout>
        )}

        {review.dashboard_findings.length > 0 && (
          <section className="space-y-1.5">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Dashboard</h4>
            <ul className="space-y-1.5 text-xs">
              {review.dashboard_findings.map((f, i) => (
                <li key={i} className="flex gap-1.5">
                  <span className="mt-px shrink-0 rounded bg-muted px-1 py-px text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {CRITERION_LABEL[f.criterion] ?? f.criterion}
                  </span>
                  <span className="leading-relaxed">{f.message}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {review.status === 'changes_requested' && !loopRunning && review.fix_plan && review.fix_plan.steps.length > 0 && (
          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Plan to pass</h4>
            <ol className="list-decimal pl-4 space-y-1.5 text-xs">
              {review.fix_plan.steps.map((step, i) => (
                <li key={i}>
                  <span className="font-medium">{step.title}</span>
                  {step.detail && <span className="text-muted-foreground"> — {step.detail}</span>}
                </li>
              ))}
            </ol>
            {review.fix_plan.combined_prompt && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 text-xs"
                disabled={busy}
                onClick={() => onApplyPrompt(review.fix_plan!.combined_prompt)}
              >
                <Wand2 className="h-3.5 w-3.5" />
                Apply all fixes
              </Button>
            )}
            <p className="text-[11px] text-muted-foreground">
              Fixes go into the message box for you to review and send. After they&apos;re applied, select Certify again.
            </p>
          </section>
        )}

        {failing.length > 0 && (
          <section className="space-y-1.5">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Needs attention</h4>
            {failing.map((w) => (
              <WidgetReviewRow key={w.widget_id} widget={w} onApplyPrompt={onApplyPrompt} busy={busy || loopRunning} defaultOpen={failing.length <= 3} />
            ))}
          </section>
        )}

        {suggestions.length > 0 && (
          <section className="space-y-1.5">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Optional improvements</h4>
            {suggestions.map((w) => (
              <WidgetReviewRow key={w.widget_id} widget={w} onApplyPrompt={onApplyPrompt} busy={busy} />
            ))}
          </section>
        )}

        {passingPlain.length > 0 && (
          <section className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Passed</h4>
            <ul className="space-y-0.5 text-xs">
              {passingPlain.map((w) => (
                <li key={w.widget_id} className="flex items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span className="truncate">{w.title}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

function EarlierRounds({ loop }: { loop: CertificationLoopDTO }) {
  return (
    <section className="space-y-1">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Fixed automatically</h4>
      <ul className="space-y-1 text-xs">
        {loop.earlier_rounds.map((r) => (
          <li key={r.round}>
            <span className="text-muted-foreground">Round {r.round}: </span>
            {r.fixed.length === 0
              ? 'no widget changes'
              : r.fixed.map((w, i) => (
                  <span key={w.widget_id}>
                    {i > 0 && ', '}
                    {w.title}
                    {w.changes_numbers && <span className="text-amber-700 dark:text-amber-400"> (numbers changed)</span>}
                  </span>
                ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

function ReviewHeader({ review, failingCount }: { review: CertificationReviewDTO; failingCount: number }) {
  const total = review.widgets.length;
  let title: string;
  let Icon = ShieldCheck;
  let tone = 'text-foreground';
  if (review.status === 'running') {
    title = 'Certification review in progress';
  } else if (review.status === 'passed') {
    title = review.certified ? 'Certified' : 'Passed certification review';
    tone = 'text-emerald-700 dark:text-emerald-400';
  } else if (review.status === 'changes_requested') {
    title = failingCount > 0
      ? `${failingCount} of ${total} widget${total === 1 ? '' : 's'} need${failingCount === 1 ? 's' : ''} changes`
      : 'The dashboard needs changes';
    Icon = AlertTriangle;
    tone = 'text-amber-700 dark:text-amber-400';
  } else {
    title = 'Review incomplete';
    Icon = AlertTriangle;
    tone = 'text-muted-foreground';
  }
  return (
    <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2">
      <Icon className={cn('h-4 w-4 shrink-0', tone)} />
      <span className={cn('text-xs font-semibold', tone)}>{title}</span>
    </div>
  );
}

function Callout({ tone, children }: { tone: 'success' | 'neutral'; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        'rounded-md border px-3 py-2 space-y-2 text-xs',
        tone === 'success'
          ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100'
          : 'bg-muted/40',
      )}
    >
      {children}
    </div>
  );
}

function WidgetReviewRow({
  widget,
  onApplyPrompt,
  busy,
  defaultOpen = false,
}: {
  widget: CertificationWidgetReview;
  onApplyPrompt: (text: string) => void;
  busy: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const verdict = VERDICT_STYLE[widget.verdict];
  const proposal = widget.proposal;

  return (
    <div className="rounded-md border">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-2.5 py-2 text-left hover:bg-muted/50 transition-colors"
        aria-expanded={open}
      >
        <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{widget.title}</span>
        <span className={cn('flex shrink-0 items-center gap-1 text-[11px]', verdict.className)}>
          <verdict.Icon className="h-3.5 w-3.5" />
          {proposal?.optional ? 'Suggestion' : verdict.label}
        </span>
      </button>

      {open && (
        <div className="space-y-2.5 border-t px-2.5 py-2.5 text-xs">
          {widget.findings.length > 0 && (
            <ul className="space-y-1.5">
              {widget.findings.map((f, i) => (
                <li key={i} className="flex gap-1.5">
                  <span className="mt-px shrink-0 rounded bg-muted px-1 py-px text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {CRITERION_LABEL[f.criterion] ?? f.criterion}
                  </span>
                  <span className="leading-relaxed">{f.message}</span>
                </li>
              ))}
            </ul>
          )}

          {widget.questions.length > 0 && (
            <div className="space-y-1">
              <p className="font-medium">Questions for you</p>
              <ul className="list-disc pl-4 space-y-0.5">
                {widget.questions.map((q, i) => <li key={i}>{q}</li>)}
              </ul>
            </div>
          )}

          {proposal && (
            <div className="space-y-2 rounded-md bg-muted/40 p-2">
              <p className="font-medium">{proposal.optional ? 'Suggested query' : 'Proposed fix'}</p>
              <p className="leading-relaxed text-muted-foreground">{proposal.justification}</p>

              {proposal.changes_numbers && (
                <p className="flex gap-1.5 text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
                  <span>This changes the chart&apos;s numbers.</span>
                </p>
              )}

              {proposal.result_comparison && (
                <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
                  <dt className="text-muted-foreground">Now</dt>
                  <dd>{proposal.result_comparison.current_summary}</dd>
                  <dt className="text-muted-foreground">Proposed</dt>
                  <dd>{proposal.result_comparison.proposed_summary}</dd>
                  <dt className="text-muted-foreground">Why</dt>
                  <dd>{proposal.result_comparison.explanation}</dd>
                </dl>
              )}

              <details>
                <summary className="cursor-pointer text-muted-foreground hover:text-foreground">SQL</summary>
                <pre className="mt-1 max-h-64 overflow-auto rounded border bg-background p-2 text-[11px] leading-snug">
                  <code>{proposal.sql}</code>
                </pre>
              </details>

              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 text-xs"
                disabled={busy}
                onClick={() => onApplyPrompt(proposal.fix_prompt)}
              >
                <Wand2 className="h-3.5 w-3.5" />
                {proposal.optional ? 'Apply suggestion' : 'Apply fix'}
              </Button>
            </div>
          )}

          {widget.server_notes && widget.server_notes.length > 0 && (
            <p className="text-[11px] text-muted-foreground">Automatic check: {widget.server_notes.join(' ')}</p>
          )}
        </div>
      )}
    </div>
  );
}
