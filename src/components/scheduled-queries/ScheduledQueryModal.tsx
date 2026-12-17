'use client';

import { useState, useEffect, useRef } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { isValidCron, normalizeCron } from '@/lib/scheduler/cron-utils';
import { MAX_CHECKS_PER_JOB, type CheckInput } from '@/lib/scheduler/scheduled-query-body';
import {
  THRESHOLD_METRICS,
  THRESHOLD_OPERATORS,
  type ThresholdMetric,
  type ThresholdOperator,
} from '@/lib/scheduler/report-mode';

interface SlackChannel {
  id: string;
  name: string;
}

/** The check fields as GET stores them; the job row mirrors check #1 in the same names. */
export interface StoredCheckFields {
  sqlQuery: string;
  cronExpression: string;
  scheduleLabel: string;
  timezone: string;
  thresholdEnabled: boolean;
  thresholdMetric: string;
  thresholdColumn: string | null;
  thresholdOperator: string;
  thresholdValue: string;
  alertMessage: string | null;
}

interface ScheduledQuery extends StoredCheckFields {
  id: string;
  name: string;
  description: string | null;
  /** Live checks by position; empty for a job reconcile hasn't given a check yet. */
  checks?: (StoredCheckFields & { id: string; label: string })[];
  notifyEmail: boolean;
  slackChannels: string[];
  slackMentionUserIds: string[];
  slackNotifyAlways: boolean;
  slackNotifyOnThreshold: boolean;
  slackThreadingEnabled: boolean;
  slackIncludeData: boolean;
  slackAttachCsv: boolean;
  analysisInstructions: string | null;
  reportSqlQuery: string | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  editing?: ScheduledQuery | null;
}

const SCHEDULE_PRESETS = [
  { label: 'Hourly', cron: '0 * * * *' },
  { label: 'Daily at 9 AM', cron: '0 9 * * *' },
  { label: 'Daily at midnight', cron: '0 0 * * *' },
  { label: 'Weekly on Mondays at 9 AM', cron: '0 9 * * 1' },
  { label: 'Monthly on the 1st at 9 AM', cron: '0 9 1 * *' },
  { label: 'Custom', cron: '' },
];

// Options come from the lists the API validates against; the Record types make tsc
// demand a label for every value.
const METRIC_LABELS: Record<ThresholdMetric, string> = {
  row_count: 'Row Count',
  first_value: 'First Value',
  sum: 'Sum',
  avg: 'Average',
};
const METRICS = THRESHOLD_METRICS.map((value) => ({ value, label: METRIC_LABELS[value] }));

const OPERATOR_LABELS: Record<ThresholdOperator, string> = {
  gt: '> Greater than',
  lt: '< Less than',
  gte: '>= Greater or equal',
  lte: '<= Less or equal',
  eq: '= Equal',
  neq: '≠ Not equal',
};
const OPERATORS = THRESHOLD_OPERATORS.map((value) => ({ value, label: OPERATOR_LABELS[value] }));

const CUSTOM_IDX = SCHEDULE_PRESETS.length - 1;
const DEFAULT_PRESET_IDX = 1; // Daily at 9am

/** A check row in the form: what the API takes, plus the schedule picker's and warnings' state. */
type CheckDraft = CheckInput & {
  key: string;
  presetIdx: number;
  customCron: string;
  cronError: string;
  unlistedMetric: string | null;
  unlistedOperator: string | null;
};

let nextDraftKey = 0;

function newDraft(label: string, thresholdEnabled: boolean): CheckDraft {
  const { cron, label: scheduleLabel } = SCHEDULE_PRESETS[DEFAULT_PRESET_IDX];
  return draftFromStored(
    { label, sqlQuery: '', cronExpression: cron, scheduleLabel, timezone: 'UTC', thresholdEnabled, thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: '0', alertMessage: null },
    false,
  );
}

function draftFromStored(stored: StoredCheckFields & { id?: string; label: string }, forceThreshold: boolean): CheckDraft {
  const preset = SCHEDULE_PRESETS.findIndex((p) => p.cron === stored.cronExpression);
  const custom = preset < 0 || preset === CUSTOM_IDX;
  const metric = listedOr(THRESHOLD_METRICS, stored.thresholdMetric);
  const operator = listedOr(THRESHOLD_OPERATORS, stored.thresholdOperator);
  return {
    key: stored.id ?? `new-${nextDraftKey++}`,
    id: stored.id,
    label: stored.label,
    sqlQuery: stored.sqlQuery,
    presetIdx: custom ? CUSTOM_IDX : preset,
    customCron: custom ? stored.cronExpression : '',
    cronExpression: stored.cronExpression,
    scheduleLabel: stored.scheduleLabel,
    timezone: stored.timezone,
    thresholdEnabled: stored.thresholdEnabled || forceThreshold,
    thresholdMetric: metric,
    thresholdColumn: stored.thresholdColumn ?? '',
    thresholdOperator: operator,
    thresholdValue: stored.thresholdValue,
    alertMessage: stored.alertMessage ?? '',
    cronError: '',
    unlistedMetric: metric === stored.thresholdMetric ? null : stored.thresholdMetric,
    unlistedOperator: operator === stored.thresholdOperator ? null : stored.thresholdOperator,
  };
}

function effectiveCron(c: CheckDraft) {
  return c.presetIdx === CUSTOM_IDX ? c.customCron : SCHEDULE_PRESETS[c.presetIdx].cron;
}

function effectiveLabel(c: CheckDraft) {
  return c.presetIdx === CUSTOM_IDX ? normalizeCron(c.customCron) || 'Custom' : SCHEDULE_PRESETS[c.presetIdx].label;
}

/** "Check N" for the new row's position, or the next N no row uses; the API refuses repeated labels. */
function nextCheckLabel(checks: CheckDraft[]) {
  const used = new Set(checks.map((c) => c.label.trim().toLowerCase()));
  let n = checks.length + 1;
  while (used.has(`check ${n}`)) n++;
  return `Check ${n}`;
}

// Rows created before the API checked metric/operator can hold other values. The select
// can't show them and PATCH refuses them, so load the first option, which the select shows,
// and tell the user (unlistedNotice) that saving will store it.
function listedOr<T extends string>(values: readonly T[], stored: string): T {
  return (values as readonly string[]).includes(stored) ? (stored as T) : values[0];
}

// clearedColumn: the stored column that saving drops, since the replacement metric has none.
function unlistedNotice(kind: string, stored: string, replacement: string, clearedColumn?: string) {
  return (
    <p className="text-xs text-amber-700 dark:text-amber-400">
      Stored {kind} &quot;{stored}&quot; is no longer supported. Saving will change it to {replacement}
      {clearedColumn ? <> and clear its column &quot;{clearedColumn}&quot;</> : null}.
    </p>
  );
}

export function ScheduledQueryModal({ open, onClose, onSaved, editing }: Props) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [checks, setChecks] = useState<CheckDraft[]>(() => [newDraft('Check 1', false)]);
  const [notifyEmail, setNotifyEmail] = useState(false);
  const [slackChannels, setSlackChannels] = useState<string[]>([]);
  const [slackMentionUserIds, setSlackMentionUserIds] = useState<string[]>([]);
  const [slackNotifyAlways, setSlackNotifyAlways] = useState(false);
  const [slackNotifyOnThreshold, setSlackNotifyOnThreshold] = useState(false);
  const [slackThreadingEnabled, setSlackThreadingEnabled] = useState(true);
  const [slackIncludeData, setSlackIncludeData] = useState(true);
  const [slackAttachCsv, setSlackAttachCsv] = useState(false);
  const [analysisInstructions, setAnalysisInstructions] = useState('');
  const [slackConfigured, setSlackConfigured] = useState(false);
  const [availableChannels, setAvailableChannels] = useState<SlackChannel[]>([]);
  const [channelSearch, setChannelSearch] = useState('');
  const [channelDropdownOpen, setChannelDropdownOpen] = useState(false);
  const channelInputRef = useRef<HTMLInputElement>(null);
  const channelDropdownRef = useRef<HTMLDivElement>(null);
  const [availableUsers, setAvailableUsers] = useState<{ id: string; name: string }[]>([]);
  const [userSearch, setUserSearch] = useState('');
  const [userDropdownOpen, setUserDropdownOpen] = useState(false);
  const userInputRef = useRef<HTMLInputElement>(null);
  const userDropdownRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [useSameQuery, setUseSameQuery] = useState(true);
  const [reportSql, setReportSql] = useState('');
  const [reportError, setReportError] = useState('');

  useEffect(() => {
    fetch('/api/slack/status')
      .then((r) => r.json())
      .then((d: { configured: boolean }) => {
        setSlackConfigured(d.configured ?? false);
        if (d.configured) {
          fetch('/api/slack/channels')
            .then((r) => r.json())
            .then((data: { channels?: SlackChannel[] }) => setAvailableChannels(data.channels ?? []))
            .catch(() => {});
          fetch('/api/slack/users')
            .then((r) => r.json())
            .then((data: { users?: { id: string; name: string }[] }) => setAvailableUsers(data.users ?? []))
            .catch(() => {});
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setDescription(editing.description ?? '');
      // A job reconcile hasn't reached yet has no checks; show its own fields as check #1.
      const stored = editing.checks?.length ? editing.checks : [{ ...editing, id: undefined, label: 'Check 1' }];
      // A report query needs every check's threshold on; keep the form from loading in a state it can't save.
      const forceThreshold = editing.reportSqlQuery != null && stored.some((c) => c.thresholdEnabled);
      setChecks(stored.map((c) => draftFromStored(c, forceThreshold)));
      setNotifyEmail(editing.notifyEmail);
      setSlackChannels(editing.slackChannels ?? []);
      setSlackMentionUserIds(editing.slackMentionUserIds ?? []);
      setChannelSearch('');
      setSlackNotifyAlways(editing.slackNotifyAlways);
      setSlackNotifyOnThreshold(editing.slackNotifyOnThreshold);
      setSlackThreadingEnabled(editing.slackThreadingEnabled);
      setSlackIncludeData(editing.slackIncludeData ?? true);
      setSlackAttachCsv(editing.slackAttachCsv ?? false);
      setAnalysisInstructions(editing.analysisInstructions ?? '');
      setUseSameQuery(editing.reportSqlQuery == null);
      setReportSql(editing.reportSqlQuery ?? '');
    } else {
      setName(''); setDescription('');
      setChecks([newDraft('Check 1', false)]);
      setNotifyEmail(false);
      setSlackChannels([]); setSlackMentionUserIds([]); setChannelSearch(''); setUserSearch('');
      setSlackNotifyAlways(false);
      setSlackNotifyOnThreshold(false); setSlackThreadingEnabled(true);
      setSlackIncludeData(true); setSlackAttachCsv(false); setAnalysisInstructions('');
      setUseSameQuery(true); setReportSql('');
    }
    setReportError('');
  }, [open, editing]);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        channelDropdownRef.current &&
        !channelDropdownRef.current.contains(e.target as Node) &&
        channelInputRef.current &&
        !channelInputRef.current.contains(e.target as Node)
      ) {
        setChannelDropdownOpen(false);
      }
      if (
        userDropdownRef.current &&
        !userDropdownRef.current.contains(e.target as Node) &&
        userInputRef.current &&
        !userInputRef.current.contains(e.target as Node)
      ) {
        setUserDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const filteredUsers = availableUsers.filter(
    (u) =>
      u.name.toLowerCase().includes(userSearch.toLowerCase()) &&
      !slackMentionUserIds.includes(u.id),
  );

  const filteredChannels = availableChannels.filter(
    (c) =>
      c.name.toLowerCase().includes(channelSearch.toLowerCase()) &&
      !slackChannels.includes(c.id),
  );

  const anyThreshold = checks.some((c) => c.thresholdEnabled);
  const reportActive = anyThreshold && !useSameQuery;

  function updateCheck(key: string, patch: Partial<CheckDraft>) {
    setChecks((prev) => prev.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  }

  // The report query runs only with a threshold on every check, so the handlers
  // that can make it active turn every threshold on.
  function setThreshold(key: string, enabled: boolean) {
    if (enabled && !useSameQuery) setChecks((prev) => prev.map((c) => ({ ...c, thresholdEnabled: true })));
    else updateCheck(key, { thresholdEnabled: enabled });
  }

  function setSameQuery(same: boolean) {
    setUseSameQuery(same);
    setReportError('');
    if (!same) setChecks((prev) => prev.map((c) => ({ ...c, thresholdEnabled: true })));
  }

  function addCheck() {
    setChecks((prev) => [...prev, newDraft(nextCheckLabel(prev), reportActive)]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    const badCron = checks.filter((c) => !isValidCron(effectiveCron(c))).map((c) => c.key);
    setChecks((prev) => prev.map((c) => ({ ...c, cronError: badCron.includes(c.key) ? 'Invalid cron expression' : '' })));
    if (badCron.length) return;

    if (reportActive && !reportSql.trim()) {
      setReportError('Enter a report query or check "Same query as above"');
      return;
    }
    setReportError('');

    setSaving(true);
    try {
      const payload = {
        name,
        description: description || null,
        // Field by field: CheckSchema refuses the draft-only keys.
        checks: checks.map((c) => ({
          id: c.id,
          label: c.label,
          sqlQuery: c.sqlQuery,
          cronExpression: effectiveCron(c),
          scheduleLabel: effectiveLabel(c),
          timezone: c.timezone,
          thresholdEnabled: c.thresholdEnabled,
          thresholdMetric: c.thresholdMetric,
          thresholdColumn: c.thresholdEnabled && c.thresholdMetric !== 'row_count' ? c.thresholdColumn : null,
          thresholdOperator: c.thresholdOperator,
          thresholdValue: !c.thresholdEnabled && c.thresholdValue === '' ? 0 : parseFloat(c.thresholdValue),
          alertMessage: c.thresholdEnabled ? c.alertMessage || null : null,
        })),
        notifyEmail,
        slackChannels,
        slackMentionUserIds,
        slackNotifyAlways,
        slackNotifyOnThreshold,
        slackThreadingEnabled,
        slackIncludeData,
        slackAttachCsv,
        analysisInstructions: analysisInstructions || null,
        reportSqlQuery: reportActive ? reportSql : null,
      };

      const url = editing
        ? `/api/scheduled-queries/${editing.id}`
        : '/api/scheduled-queries';
      const method = editing ? 'PATCH' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? (res.statusText || 'Save failed'));
      }

      onSaved();
      onClose();
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-[calc(100%-2rem)] sm:max-w-2xl max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? 'Edit Scheduled Query' : 'New Scheduled Query'}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-5 mt-2">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5 col-span-2">
              <Label htmlFor="sq-name">Name *</Label>
              <Input
                id="sq-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Daily revenue check"
                required
              />
            </div>

            <div className="space-y-1.5 col-span-2">
              <Label htmlFor="sq-desc">Description</Label>
              <Input
                id="sq-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Optional description"
              />
            </div>
          </div>

          {checks.map((c, idx) => (
            <section key={c.key} aria-label={`Check ${idx + 1}`} className="space-y-4 rounded-md border p-4">
              <div className="flex items-end gap-2">
                <div className="space-y-1.5 flex-1">
                  <Label htmlFor={`sq-label-${c.key}`}>Check label *</Label>
                  <Input
                    id={`sq-label-${c.key}`}
                    value={c.label}
                    onChange={(e) => updateCheck(c.key, { label: e.target.value })}
                    required
                  />
                </div>
                {checks.length > 1 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label={`Remove ${c.label || 'check'}`}
                    title="Remove check"
                    onClick={() => setChecks((prev) => prev.filter((p) => p.key !== c.key))}
                  >
                    −
                  </Button>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`sq-sql-${c.key}`}>SQL query *</Label>
                <Textarea
                  id={`sq-sql-${c.key}`}
                  value={c.sqlQuery}
                  onChange={(e) => updateCheck(c.key, { sqlQuery: e.target.value })}
                  placeholder="SELECT SUM(revenue) AS total FROM sales WHERE date = CURRENT_DATE"
                  className="font-mono text-sm min-h-[100px]"
                  required
                />
              </div>

              <div className="space-y-2">
                <Label>Schedule *</Label>
                <div className="flex flex-wrap gap-2">
                  {SCHEDULE_PRESETS.map((p, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => updateCheck(c.key, { presetIdx: i })}
                      className={`px-3 py-2.5 md:py-1.5 rounded-full text-sm border transition-colors ${
                        c.presetIdx === i
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'border-border hover:bg-muted'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                {c.presetIdx === CUSTOM_IDX && (
                  <div className="space-y-1">
                    <Input
                      value={c.customCron}
                      onChange={(e) => updateCheck(c.key, { customCron: e.target.value, cronError: '' })}
                      placeholder="e.g. 0 9 * * 1-5"
                      className="font-mono"
                    />
                    {c.cronError && <p className="text-xs text-destructive">{c.cronError}</p>}
                    <p className="text-xs text-muted-foreground">5-part cron: minute hour day month weekday</p>
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`sq-tz-${c.key}`}>Timezone</Label>
                <Input
                  id={`sq-tz-${c.key}`}
                  value={c.timezone}
                  onChange={(e) => updateCheck(c.key, { timezone: e.target.value })}
                  placeholder="UTC"
                />
              </div>

              <div className="space-y-3 rounded-md border p-4">
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="text-sm font-medium">Threshold alert</span>
                  <input
                    type="checkbox"
                    checked={c.thresholdEnabled}
                    disabled={reportActive}
                    onChange={(e) => setThreshold(c.key, e.target.checked)}
                    className="rounded size-5 shrink-0 md:size-4"
                  />
                </label>
                {reportActive && (
                  <p className="text-xs text-muted-foreground">Report jobs need a threshold on every check.</p>
                )}

                {c.thresholdEnabled && (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <Label>Metric</Label>
                        <select
                          className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                          value={c.thresholdMetric}
                          onChange={(e) => updateCheck(c.key, { thresholdMetric: e.target.value as ThresholdMetric, unlistedMetric: null })}
                        >
                          {METRICS.map((m) => (
                            <option key={m.value} value={m.value}>{m.label}</option>
                          ))}
                        </select>
                        {c.unlistedMetric && unlistedNotice('metric', c.unlistedMetric, METRICS[0].label, c.thresholdColumn ?? undefined)}
                      </div>

                      {c.thresholdMetric !== 'row_count' && (
                        <div className="space-y-1.5">
                          <Label htmlFor={`sq-col-${c.key}`}>Column</Label>
                          <Input
                            id={`sq-col-${c.key}`}
                            value={c.thresholdColumn ?? ''}
                            onChange={(e) => updateCheck(c.key, { thresholdColumn: e.target.value })}
                            placeholder="revenue"
                          />
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <Label>Operator</Label>
                        <select
                          className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                          value={c.thresholdOperator}
                          onChange={(e) => updateCheck(c.key, { thresholdOperator: e.target.value as ThresholdOperator, unlistedOperator: null })}
                        >
                          {OPERATORS.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                        {c.unlistedOperator && unlistedNotice('operator', c.unlistedOperator, OPERATORS[0].label)}
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor={`sq-threshold-${c.key}`}>Value</Label>
                        <Input
                          id={`sq-threshold-${c.key}`}
                          type="number"
                          value={c.thresholdValue}
                          onChange={(e) => updateCheck(c.key, { thresholdValue: e.target.value })}
                          placeholder="50000"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor={`sq-alert-msg-${c.key}`}>Custom alert message</Label>
                      <Input
                        id={`sq-alert-msg-${c.key}`}
                        value={c.alertMessage ?? ''}
                        onChange={(e) => updateCheck(c.key, { alertMessage: e.target.value })}
                        placeholder="Revenue dropped below the threshold"
                      />
                    </div>
                  </>
                )}
              </div>
            </section>
          ))}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={addCheck}
            disabled={checks.length >= MAX_CHECKS_PER_JOB}
          >
            + Add check
          </Button>

          {anyThreshold && (
            <div className="space-y-1.5 rounded-md border p-4">
              <Label>When triggered, send</Label>
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  className="rounded size-5 md:size-4"
                  checked={useSameQuery}
                  onChange={(e) => setSameQuery(e.target.checked)}
                />
                Same query as above
              </label>
              {!useSameQuery && (
                <div className="space-y-1.5">
                  <Label htmlFor="sq-report-sql">Report SQL</Label>
                  <Textarea
                    id="sq-report-sql"
                    value={reportSql}
                    onChange={(e) => { setReportSql(e.target.value); setReportError(''); }}
                    className="font-mono text-sm min-h-[100px]"
                  />
                  {reportError && <p role="alert" className="text-xs text-destructive">{reportError}</p>}
                  {(slackChannels.length === 0 || !slackConfigured) && (
                    <p className="text-xs text-muted-foreground">
                      The report only runs when it can be posted to a Slack channel.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {slackConfigured && (
            <div className="space-y-3 rounded-md border p-4">
              <p className="text-sm font-medium">Slack notifications</p>
              <p className="text-xs text-muted-foreground">
                Post run results to a Slack channel. Replies in the thread start an AI conversation visible in both Slack and the chat UI.
              </p>

              <div className="space-y-1.5">
                <Label>Slack channels</Label>
                {slackChannels.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-1">
                    {slackChannels.map((id) => {
                      const name = availableChannels.find((c) => c.id === id)?.name ?? id;
                      return (
                        <span
                          key={id}
                          className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1.5 md:py-0.5 text-xs font-medium"
                        >
                          #{name}
                          <button
                            type="button"
                            className="shrink-0 -mr-1 flex size-6 items-center justify-center text-muted-foreground hover:text-foreground"
                            aria-label="Remove channel"
                            onClick={() => setSlackChannels((prev) => prev.filter((c) => c !== id))}
                          >
                            ✕
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
                <div className="relative">
                  <Input
                    id="sq-slack-channel"
                    ref={channelInputRef}
                    value={channelSearch}
                    onChange={(e) => {
                      setChannelSearch(e.target.value);
                      setChannelDropdownOpen(true);
                    }}
                    onFocus={() => setChannelDropdownOpen(true)}
                    placeholder={availableChannels.length ? 'Search and add a channel…' : '#channel-name'}
                    autoComplete="off"
                  />
                  {channelDropdownOpen && filteredChannels.length > 0 && (
                    <div
                      ref={channelDropdownRef}
                      className="absolute z-50 mt-1 w-full max-h-52 overflow-y-auto rounded-md border bg-popover shadow-md"
                    >
                      {filteredChannels.map((ch) => (
                        <button
                          key={ch.id}
                          type="button"
                          className="w-full text-left px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setSlackChannels((prev) => [...prev, ch.id]);
                            setChannelSearch('');
                            setChannelDropdownOpen(false);
                          }}
                        >
                          #{ch.name}
                        </button>
                      ))}
                    </div>
                  )}
                  {channelDropdownOpen && availableChannels.length > 0 && filteredChannels.length === 0 && channelSearch && (
                    <div
                      ref={channelDropdownRef}
                      className="absolute z-50 mt-1 w-full rounded-md border bg-popover shadow-md px-3 py-2 text-sm text-muted-foreground"
                    >
                      No channels found
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label>Mention users</Label>
                {slackMentionUserIds.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-1">
                    {slackMentionUserIds.map((id) => {
                      const name = availableUsers.find((u) => u.id === id)?.name ?? id;
                      return (
                        <span
                          key={id}
                          className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1.5 md:py-0.5 text-xs font-medium"
                        >
                          @{name}
                          <button
                            type="button"
                            className="shrink-0 -mr-1 flex size-6 items-center justify-center text-muted-foreground hover:text-foreground"
                            aria-label="Remove user"
                            onClick={() => setSlackMentionUserIds((prev) => prev.filter((u) => u !== id))}
                          >
                            ✕
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
                <div className="relative">
                  <Input
                    ref={userInputRef}
                    value={userSearch}
                    onChange={(e) => { setUserSearch(e.target.value); setUserDropdownOpen(true); }}
                    onFocus={() => setUserDropdownOpen(true)}
                    placeholder="Search and add a user…"
                    autoComplete="off"
                  />
                  {userDropdownOpen && filteredUsers.length > 0 && (
                    <div
                      ref={userDropdownRef}
                      className="absolute z-50 mt-1 w-full max-h-52 overflow-y-auto rounded-md border bg-popover shadow-md"
                    >
                      {filteredUsers.map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          className="w-full text-left px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setSlackMentionUserIds((prev) => [...prev, u.id]);
                            setUserSearch('');
                            setUserDropdownOpen(false);
                          }}
                        >
                          @{u.name}
                        </button>
                      ))}
                    </div>
                  )}
                  {userDropdownOpen && availableUsers.length > 0 && filteredUsers.length === 0 && userSearch && (
                    <div
                      ref={userDropdownRef}
                      className="absolute z-50 mt-1 w-full rounded-md border bg-popover shadow-md px-3 py-2 text-sm text-muted-foreground"
                    >
                      No users found
                    </div>
                  )}
                </div>
              </div>

              {!reportActive && (
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    className="rounded size-5 md:size-4"
                    checked={slackNotifyAlways}
                    onChange={(e) => setSlackNotifyAlways(e.target.checked)}
                  />
                  Post every run result
                </label>
                {anyThreshold && (
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input
                      type="checkbox"
                      className="rounded size-5 md:size-4"
                      checked={slackNotifyOnThreshold}
                      onChange={(e) => setSlackNotifyOnThreshold(e.target.checked)}
                    />
                    Post only when threshold triggers
                  </label>
                )}
              </div>
              )}

              <label className="flex items-center justify-between cursor-pointer">
                <div>
                  <span className="text-sm font-medium">Include raw data table</span>
                  <p className="text-xs text-muted-foreground">
                    When off, the AI summary is still posted but the data table is omitted
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={slackIncludeData}
                  onChange={(e) => setSlackIncludeData(e.target.checked)}
                  className="rounded size-5 shrink-0 md:size-4"
                />
              </label>

              <label className="flex items-center justify-between cursor-pointer">
                <div>
                  <span className="text-sm font-medium">Attach CSV file</span>
                  <p className="text-xs text-muted-foreground">
                    Upload the full query result as a downloadable CSV file in the Slack thread
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={slackAttachCsv}
                  onChange={(e) => setSlackAttachCsv(e.target.checked)}
                  className="rounded size-5 shrink-0 md:size-4"
                />
              </label>

              <div className="space-y-1.5">
                <Label>Analysis instructions</Label>
                <p className="text-xs text-muted-foreground">
                  Custom instructions for how the AI should analyze the data (optional).{reportActive && ' When a report query is set, they apply to the report.'}
                </p>
                <Textarea
                  value={analysisInstructions}
                  onChange={(e) => setAnalysisInstructions(e.target.value)}
                  placeholder="e.g., Pull out trends, aggregate common patterns, highlight rare but important signals…"
                  rows={3}
                />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : editing ? 'Save changes' : 'Create'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
