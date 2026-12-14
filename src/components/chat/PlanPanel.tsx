'use client';

import { useId, useState, useSyncExternalStore } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChartLine,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleMinus,
  ListChecks,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  MAX_PLAN_STEPS,
  MAX_PURPOSE_CHARS,
  MAX_STEP_TITLE_CHARS,
  planProgress,
  type PlanStep,
  type PlanStepStatus,
  type SessionPlan,
} from '@/lib/plans/types';
import type { PlanEditInput, PlanSaveResult } from '@/hooks/usePlan';

interface PlanPanelProps {
  plan: SessionPlan;
  /** Editors only; viewers and read-only views get none of the edit controls. */
  canEdit: boolean;
  onSave?: (edit: PlanEditInput) => Promise<PlanSaveResult>;
  /** Open a step's artifact (the page's showDocument). Without it artifacts aren't linked. */
  onOpenArtifact?: (artifactId: string) => void;
  /** Labels for linked artifacts, by id (e.g. the chart title). */
  artifactTitles?: Record<string, string>;
  /** Defaults to scrolling to the message's bubble (`#message-<id>`). */
  onOpenMessage?: (messageId: string) => void;
  /**
   * The messages on screen, by any id a step may link (see messageLinkTargets),
   * to the id their bubble renders under. A step's answer is linked only once
   * its message is here: during the run that finishes it, it isn't saved yet.
   */
  messageIds?: ReadonlyMap<string, string>;
  /** Sidebars: a tighter layout. */
  compact?: boolean;
  className?: string;
}

const STATUS_LABEL: Record<PlanStepStatus, string> = {
  pending: 'Pending',
  in_progress: 'In progress',
  done: 'Done',
  skipped: 'Skipped',
};

const COLLAPSE_KEY = (sessionId: string) => `plan-collapsed:${sessionId}`;

function readCollapsed(sessionId: string): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY(sessionId)) === '1';
  } catch {
    return false;
  }
}

const collapseListeners = new Set<() => void>();

function writeCollapsed(sessionId: string, collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(COLLAPSE_KEY(sessionId), '1');
    else localStorage.removeItem(COLLAPSE_KEY(sessionId));
  } catch {
    // localStorage may be unavailable
  }
  collapseListeners.forEach((l) => l());
}

function subscribeCollapsed(listener: () => void): () => void {
  collapseListeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    collapseListeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

/** Read from localStorage after hydration; the server render is always expanded. */
function useCollapsed(sessionId: string): boolean {
  return useSyncExternalStore(subscribeCollapsed, () => readCollapsed(sessionId), () => false);
}

function scrollToMessage(messageId: string): void {
  const el = document.getElementById(`message-${messageId}`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('bg-yellow-50', 'dark:bg-yellow-900/20');
  setTimeout(() => el.classList.remove('bg-yellow-50', 'dark:bg-yellow-900/20'), 3000);
}

/** PlanPanel's `messageIds` for a message list: saved ids and own ids, to the id on screen. */
export function messageLinkTargets(messages: ReadonlyArray<{ id: string; savedId?: string }>): Map<string, string> {
  const targets = new Map<string, string>();
  for (const m of messages) {
    targets.set(m.id, m.id);
    if (m.savedId) targets.set(m.savedId, m.id);
  }
  return targets;
}

/** PlanPanel's `artifactTitles` for an artifact list. */
export function artifactTitlesOf(
  artifacts: ReadonlyArray<{ id: string; title?: string | null; data?: unknown }>,
): Record<string, string> {
  return Object.fromEntries(
    artifacts.map((a) => [a.id, a.title || (a.data as { title?: string } | null)?.title || 'Chart']),
  );
}

export function StepStatusIcon({ status, className }: { status: PlanStepStatus; className?: string }) {
  const common = cn('h-4 w-4 shrink-0', className);
  switch (status) {
    case 'in_progress':
      return <LoaderCircle aria-hidden className={cn(common, 'animate-spin text-status-running')} />;
    case 'done':
      return <CircleCheck aria-hidden className={cn(common, 'text-emerald-600 dark:text-emerald-400')} />;
    case 'skipped':
      return <CircleMinus aria-hidden className={cn(common, 'text-placeholder')} />;
    default:
      return <Circle aria-hidden className={cn(common, 'text-input')} />;
  }
}

/**
 * The working plan of a conversation, pinned above the chat: its
 * purpose, the steps and their status, and links to what each step produced.
 * Updated live as the agent works; editors can change it at any time (the
 * agent is told through a steer when it's running). Collapsed state is kept
 * per session.
 */
export function PlanPanel({
  plan,
  canEdit,
  onSave,
  onOpenArtifact,
  artifactTitles,
  onOpenMessage = scrollToMessage,
  messageIds,
  compact = false,
  className,
}: PlanPanelProps) {
  const bodyId = useId();
  const collapsed = useCollapsed(plan.sessionId);
  const [editing, setEditing] = useState(false);
  const { done, total } = planProgress(plan.steps);
  const current = plan.steps.find((s) => s.status === 'in_progress');
  const editable = canEdit && Boolean(onSave);

  const toggle = () => writeCollapsed(plan.sessionId, !collapsed);

  return (
    <section
      aria-label="Plan"
      className={cn(
        'border-b border-border bg-muted/50 flex-shrink-0',
        className,
      )}
    >
      <div className={cn('mx-auto flex items-center gap-2', compact ? 'px-3 py-1.5' : 'max-w-4xl px-4 py-2')}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-field text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {collapsed ? (
            <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <ListChecks aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Plan</span>
          <span className="text-xs tabular-nums text-muted-foreground" aria-label={`${done} of ${total} steps done`}>
            {done}/{total}
          </span>
          {collapsed && (
            <span className="min-w-0 truncate text-sm text-foreground">
              {current ? current.title : plan.purpose}
            </span>
          )}
        </button>
        {editable && !collapsed && !editing && (
          <Button variant="ghost" size="xs" onClick={() => setEditing(true)} className="text-muted-foreground">
            <Pencil aria-hidden />
            Edit
          </Button>
        )}
      </div>

      {!collapsed && (
        <div id={bodyId} className={cn('mx-auto max-h-[40vh] overflow-y-auto', compact ? 'px-3 pb-2' : 'max-w-4xl px-4 pb-3')}>
          {editing && onSave ? (
            <PlanEditor plan={plan} onSave={onSave} onDone={() => setEditing(false)} />
          ) : (
            <>
              <p className="mb-2 text-sm text-foreground">{plan.purpose}</p>
              <ol className="space-y-1.5" aria-label="Plan steps">
                {plan.steps.map((step) => (
                  <PlanStepRow
                    key={step.id}
                    step={step}
                    onOpenArtifact={onOpenArtifact}
                    artifactTitles={artifactTitles}
                    onOpenMessage={onOpenMessage}
                    messageIds={messageIds}
                  />
                ))}
              </ol>
            </>
          )}
        </div>
      )}
    </section>
  );
}

function PlanStepRow({
  step,
  onOpenArtifact,
  artifactTitles,
  onOpenMessage,
  messageIds,
}: {
  step: PlanStep;
  onOpenArtifact?: (artifactId: string) => void;
  artifactTitles?: Record<string, string>;
  onOpenMessage: (messageId: string) => void;
  messageIds?: ReadonlyMap<string, string>;
}) {
  const artifacts = onOpenArtifact ? step.artifactIds ?? [] : [];
  const messageId = step.messageId && (messageIds ? messageIds.get(step.messageId) : step.messageId);
  return (
    <li className="flex items-start gap-2 text-sm" data-status={step.status}>
      <span className="mt-0.5" title={STATUS_LABEL[step.status]}>
        <StepStatusIcon status={step.status} />
        <span className="sr-only">{STATUS_LABEL[step.status]}: </span>
      </span>
      <div className="min-w-0 flex-1">
        <span
          className={cn(
            step.status === 'skipped' && 'text-placeholder line-through',
            step.status === 'done' && 'text-muted-foreground',
            step.status === 'in_progress' && 'font-medium',
          )}
        >
          {step.title}
        </span>
        {step.note && <p className="text-xs text-muted-foreground">{step.note}</p>}
        {(artifacts.length > 0 || messageId) && (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {artifacts.map((id, i) => (
              <button
                key={id}
                type="button"
                onClick={() => onOpenArtifact?.(id)}
                className="inline-flex items-center gap-1 text-xs text-foreground underline underline-offset-4 hover:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-field"
              >
                <ChartLine aria-hidden className="h-3 w-3" />
                {artifactTitles?.[id] ?? `Chart ${i + 1}`}
              </button>
            ))}
            {messageId && (
              <button
                type="button"
                onClick={() => onOpenMessage(messageId)}
                className="inline-flex items-center gap-1 text-xs text-foreground underline underline-offset-4 hover:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-field"
              >
                <MessageSquare aria-hidden className="h-3 w-3" />
                Go to answer
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

interface DraftStep {
  /** Absent for a step added in this edit. */
  id?: string;
  key: string;
  title: string;
  status: PlanStepStatus;
  /** The status when the form was opened; sent back only if the user changed it. */
  openedStatus?: PlanStepStatus;
}

/** The form's starting point: the plan as it was when the form was opened. */
function draftFrom(plan: SessionPlan) {
  return {
    version: plan.version,
    purpose: plan.purpose,
    steps: plan.steps.map((s): DraftStep => ({ id: s.id, key: s.id, title: s.title, status: s.status, openedStatus: s.status })),
  };
}

function PlanEditor({
  plan,
  onSave,
  onDone,
}: {
  plan: SessionPlan;
  onSave: (edit: PlanEditInput) => Promise<PlanSaveResult>;
  onDone: () => void;
}) {
  const purposeId = useId();
  // Kept from when the form opened: the agent's updates to `plan` don't reach
  // an open form, and the save is checked against this version.
  const [opened] = useState(() => draftFrom(plan));
  const [baseVersion, setBaseVersion] = useState(opened.version);
  const [purpose, setPurpose] = useState(opened.purpose);
  const [steps, setSteps] = useState<DraftStep[]>(opened.steps);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const update = (key: string, change: Partial<DraftStep>) =>
    setSteps((prev) => prev.map((s) => (s.key === key ? { ...s, ...change } : s)));
  const move = (index: number, by: -1 | 1) =>
    setSteps((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(index + by, 0, item);
      return next;
    });
  const remove = (key: string) => setSteps((prev) => prev.filter((s) => s.key !== key));
  const add = () =>
    setSteps((prev) => [...prev, { key: `new-${crypto.randomUUID()}`, title: '', status: 'pending' }]);

  const valid = purpose.trim().length > 0 && steps.length > 0 && steps.every((s) => s.title.trim().length > 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    const result = await onSave({
      version: baseVersion,
      purpose: purpose.trim(),
      steps: steps.map((s) => ({
        ...(s.id && { id: s.id }),
        title: s.title.trim(),
        ...(s.status !== (s.openedStatus ?? 'pending') && { status: s.status }),
      })),
    });
    setSaving(false);
    if (result.ok) return onDone();
    setError(result.error);
    // Restart from the plan as it is now, rather than keep a form that would
    // save over what changed.
    if (result.latest) {
      const fresh = draftFrom(result.latest);
      setBaseVersion(fresh.version);
      setPurpose(fresh.purpose);
      setSteps(fresh.steps);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-2" aria-label="Edit plan">
      <div className="space-y-1">
        <label htmlFor={purposeId} className="text-xs font-medium text-muted-foreground">
          Purpose
        </label>
        <Textarea
          id={purposeId}
          value={purpose}
          maxLength={MAX_PURPOSE_CHARS}
          onChange={(e) => setPurpose(e.target.value)}
          rows={2}
          className="resize-y"
        />
      </div>
      <ol className="space-y-1" aria-label="Plan steps">
        {steps.map((step, i) => (
          <li key={step.key} className="flex items-center gap-1">
            <StepStatusIcon status={step.status} />
            <Input
              aria-label={`Step ${i + 1} title`}
              value={step.title}
              maxLength={MAX_STEP_TITLE_CHARS}
              onChange={(e) => update(step.key, { title: e.target.value })}
              className={cn('flex-1', step.status === 'skipped' && 'text-placeholder line-through')}
            />
            <Button
              type="button"
              variant="toolbar"
              size="icon-sm"
              onClick={() =>
                update(step.key, {
                  status:
                    step.status !== 'skipped'
                      ? 'skipped'
                      : step.openedStatus && step.openedStatus !== 'skipped'
                        ? step.openedStatus
                        : 'pending',
                })
              }
              aria-pressed={step.status === 'skipped'}
              aria-label={step.status === 'skipped' ? `Restore step ${i + 1}` : `Skip step ${i + 1}`}
              title={step.status === 'skipped' ? 'Restore' : 'Skip'}
            >
              <CircleMinus aria-hidden />
            </Button>
            <Button
              type="button"
              variant="toolbar"
              size="icon-sm"
              onClick={() => move(i, -1)}
              disabled={i === 0}
              aria-label={`Move step ${i + 1} up`}
            >
              <ArrowUp aria-hidden />
            </Button>
            <Button
              type="button"
              variant="toolbar"
              size="icon-sm"
              onClick={() => move(i, 1)}
              disabled={i === steps.length - 1}
              aria-label={`Move step ${i + 1} down`}
            >
              <ArrowDown aria-hidden />
            </Button>
            <Button
              type="button"
              variant="toolbar"
              size="icon-sm"
              onClick={() => remove(step.key)}
              disabled={steps.length === 1}
              aria-label={`Remove step ${i + 1}`}
            >
              <Trash2 aria-hidden />
            </Button>
          </li>
        ))}
      </ol>
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={add}
          disabled={steps.length >= MAX_PLAN_STEPS}
          className="text-muted-foreground"
        >
          <Plus aria-hidden />
          Add step
        </Button>
        <div className="ml-auto flex items-center gap-2">
          <Button type="button" variant="ghost" size="xs" onClick={onDone} className="text-muted-foreground">
            Cancel
          </Button>
          <Button type="submit" size="xs" disabled={!valid || saving}>
            {saving ? 'Saving…' : 'Save plan'}
          </Button>
        </div>
      </div>
    </form>
  );
}
