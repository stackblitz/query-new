import nodeCron from 'node-cron';
import { getLockPool } from '@/lib/db';
import { executeCheck } from './execute-scheduled-query';
import { dueChecksQuery, reconcileChecks } from './claim-check';
import { sendRunToSlack, sendPendingSlackNotifications } from '@/lib/slack/send-run-result';
import { runNightlyTimeSavedJob } from './time-saved-job';
import { sendRecertificationReminders } from './recertification-reminders';
import { withAdvisoryLock } from './advisory-lock';
import { withCheckAdmission } from './check-admission';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { runRetentionPurge } from './retention-purge';
import { runOrgDeletionPurge } from '@/lib/orgs/deletion';
import { runPendingAuditRewrites } from '@/lib/roles/account-deletion';
import { runEvalSchedules } from './eval-schedule';
import { writeMissingImpersonationStops } from '@/lib/impersonation-stop-sweep';
import { sendQueuedThreadDms } from '@/lib/comments/notify-thread';

const g = globalThis as typeof globalThis & {
  __schedulerStarted?: boolean;
  // UTC date (YYYY-MM-DD) the time-saved job last claimed, so the per-minute
  // tick runs it once per day, recovering it after a restart; a failed pass
  // hands the date back so a later tick retries.
  __timeSavedRanUtcDate?: string;
  // Epoch ms before which a failed time-saved pass isn't retried.
  __timeSavedRetryAt?: number;
  // Same, for the dashboard re-certification reminders.
  __recertificationRemindersRanUtcDate?: string;
  // Epoch ms before which a failed re-certification pass isn't retried.
  __recertificationRemindersRetryAt?: number;
  // UTC hour (YYYY-MM-DDTHH) the retention purge last claimed, and its retry time.
  __retentionPurgeRanUtcHour?: string;
  __retentionPurgeRetryAt?: number;
  // Same, for the purge of deleted orgs past their window.
  __orgDeletionPurgeRanUtcHour?: string;
  __orgDeletionPurgeRetryAt?: number;
  // Same, for the account deletions' pending audit log rewrites.
  __auditRewriteSweepRanUtcHour?: string;
  __auditRewriteSweepRetryAt?: number;
  // Same, for the orgs' scheduled eval runs.
  __evalSchedulesRanUtcHour?: string;
  __evalSchedulesRetryAt?: number;
  // Same, for the impersonation stop rows Exit couldn't write.
  __impersonationStopSweepRanUtcHour?: string;
  __impersonationStopSweepRetryAt?: number;
};

type PeriodSlot = '__timeSavedRanUtcDate' | '__recertificationRemindersRanUtcDate' | '__retentionPurgeRanUtcHour' | '__orgDeletionPurgeRanUtcHour' | '__auditRewriteSweepRanUtcHour' | '__evalSchedulesRanUtcHour' | '__impersonationStopSweepRanUtcHour';
type RetryAtSlot = '__timeSavedRetryAt' | '__recertificationRemindersRetryAt' | '__retentionPurgeRetryAt' | '__orgDeletionPurgeRetryAt' | '__auditRewriteSweepRetryAt' | '__evalSchedulesRetryAt' | '__impersonationStopSweepRetryAt';

// A failed daily pass is retried after this long, not on every minute tick, so
// a lasting outage logs a few errors an hour rather than one a minute.
const DAILY_PASS_RETRY_MS = 15 * 60 * 1000;

/** The UTC day, once it is `hourUtc` or later: a pass that runs once a day from then. */
const dailyFrom = (hourUtc: number) => (now: Date) => (now.getUTCHours() < hourUtc ? null : now.toISOString().slice(0, 10));
/** The UTC hour: a pass that runs once an hour. */
const hourly = (now: Date) => now.toISOString().slice(0, 13);

/**
 * Run `pass` once per period, on the first tick in it: `periodOf` names the
 * tick's period (null = not due yet). Driven off
 * the per-minute tick (not a fire-once nodeCron timer) so that if the process
 * isn't alive at the exact tick — deploy, restart, autoscale — the next tick
 * after it comes back still fires it. Mirrors how scheduled queries recover.
 * A failed pass is retried no sooner than DAILY_PASS_RETRY_MS later, tracked
 * in `retryAtSlot`.
 */
async function runPeriodicPass(opts: {
  now: Date;
  periodOf: (now: Date) => string | null;
  slot: PeriodSlot;
  lockName: string;
  label: string;
  retryAtSlot: RetryAtSlot;
  pass: (period: string) => Promise<void>;
}): Promise<void> {
  const { now, periodOf, slot, lockName, label, retryAtSlot, pass } = opts;
  const period = periodOf(now);
  if (period === null) return;
  if (g[slot] === period) return;
  const retryAt = g[retryAtSlot];
  if (retryAt !== undefined && now.getTime() < retryAt) return;
  // Claim the period's slot before awaiting so overlapping ticks don't double-fire.
  g[slot] = period;
  let outcome;
  try {
    // The slot is per process; the advisory lock is what stops a second
    // replica running the same pass concurrently.
    outcome = await withAdvisoryLock(getLockPool(), lockName, () => pass(period));
  } catch (err) {
    // Hand the period's slot back so a later tick retries, instead of a transient
    // error costing a period. The passes are idempotent, so a retry after a
    // partial pass doesn't redo finished work.
    if (g[slot] === period) {
      g[slot] = undefined;
      g[retryAtSlot] = now.getTime() + DAILY_PASS_RETRY_MS;
    }
    throw err;
  }
  if (!outcome.acquired) {
    console.log(`[scheduler] ${label} for ${period}: running on another replica, skipping`);
  }
}

// Run the time-saved judge at/after this UTC hour, once per UTC day.
const TIME_SAVED_HOUR_UTC = 3;

export async function maybeRunTimeSavedJob(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: dailyFrom(TIME_SAVED_HOUR_UTC),
    slot: '__timeSavedRanUtcDate',
    lockName: 'scheduler:time-saved-job',
    label: 'time-saved job',
    retryAtSlot: '__timeSavedRetryAt',
    pass: async (todayUtc) => {
      console.log(`[scheduler] Firing time-saved job for ${todayUtc}`);
      await runNightlyTimeSavedJob();
    },
  });
}

// Re-certification reminders go out at/after this UTC hour (morning in the
// Americas, afternoon in Europe), once per UTC day.
const RECERTIFICATION_REMINDERS_HOUR_UTC = 14;

export async function maybeSendRecertificationReminders(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: dailyFrom(RECERTIFICATION_REMINDERS_HOUR_UTC),
    slot: '__recertificationRemindersRanUtcDate',
    lockName: 'scheduler:recertification-reminders',
    label: 're-certification reminders',
    retryAtSlot: '__recertificationRemindersRetryAt',
    pass: async (todayUtc) => {
      const sent = await sendRecertificationReminders(now);
      if (sent > 0) console.log(`[scheduler] Sent ${sent} re-certification reminder(s) for ${todayUtc}`);
    },
  });
}

/** Deletes query history and audit events past each org's retention, once per UTC hour. */
export async function maybeRunRetentionPurge(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: hourly,
    slot: '__retentionPurgeRanUtcHour',
    lockName: 'scheduler:retention-purge',
    label: 'retention purge',
    retryAtSlot: '__retentionPurgeRetryAt',
    pass: async () => {
      await runRetentionPurge(now);
    },
  });
}

/** Hard-deletes orgs deleted more than ORG_DELETION_RETENTION_DAYS ago, once per UTC hour. */
export async function maybeRunOrgDeletionPurge(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: hourly,
    slot: '__orgDeletionPurgeRanUtcHour',
    lockName: 'scheduler:org-deletion-purge',
    label: 'org deletion purge',
    retryAtSlot: '__orgDeletionPurgeRetryAt',
    pass: async () => {
      await runOrgDeletionPurge(now);
    },
  });
}

/** Finishes account deletions' audit log rewrites that failed or never ran, once per UTC hour. */
export async function maybeRunAuditRewriteSweep(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: hourly,
    slot: '__auditRewriteSweepRanUtcHour',
    lockName: 'scheduler:audit-rewrite-sweep',
    label: 'audit rewrite sweep',
    retryAtSlot: '__auditRewriteSweepRetryAt',
    pass: async () => {
      await runPendingAuditRewrites(now);
    },
  });
}

/**
 * Starts the scheduled eval runs that are due (evals.yaml settings.schedule) and
 * sends the regression notices a restart cut short, once per UTC hour:
 * each org picks its own hour, so the pass looks every hour.
 */
export async function maybeRunEvalSchedules(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: hourly,
    slot: '__evalSchedulesRanUtcHour',
    lockName: 'scheduler:eval-schedules',
    label: 'eval schedules',
    retryAtSlot: '__evalSchedulesRetryAt',
    pass: async () => {
      await runEvalSchedules(now);
    },
  });
}

/** Writes the impersonation.stop rows of Exits that could only record their stop in revoked_tokens, once per UTC hour. */
export async function maybeRunImpersonationStopSweep(now: Date = new Date()): Promise<void> {
  await runPeriodicPass({
    now,
    periodOf: hourly,
    slot: '__impersonationStopSweepRanUtcHour',
    lockName: 'scheduler:impersonation-stop-sweep',
    label: 'impersonation stop sweep',
    retryAtSlot: '__impersonationStopSweepRetryAt',
    pass: async () => {
      await writeMissingImpersonationStops(now);
    },
  });
}

export function startScheduler(): void {
  if (g.__schedulerStarted) return;
  g.__schedulerStarted = true;

  console.log('[scheduler] Starting cron runner');
  nodeCron.schedule('* * * * *', () => schedulerTick());
}



/**
 * One per-minute tick. Only the sweeps that find work span orgs (DB_RLS:
 * runCrossOrg); each due check runs in its job's org, and the
 * daily passes scope their own work the same way. `now` drives the daily
 * passes.
 */
export async function schedulerTick(now: Date = new Date()): Promise<void> {
  try {
    // Old pods write only the job row during a deploy or after a rollback; copy that onto check #1 first.
    try {
      await withAdvisoryLock(getLockPool(), 'scheduler:reconcile-checks', reconcileChecks);
    } catch (err) {
      console.error('[scheduler] reconcile checks error:', err);
    }

    // org-scope: the tick finds due checks in every org; each runs in its job's org.
    const due = await runCrossOrg('scheduler tick: due checks of every org', () => dueChecksQuery());
    console.log(`[scheduler] tick at ${new Date().toISOString()}, ${due.length} check(s) due`);
    for (const { checkId, orgId, ownerId } of due) {
      console.log(`[scheduler] firing check ${checkId}`);
      // Waits for the lock attempt only, not the run: a check another pod holds takes no slot.
      await new Promise<void>((lockSettled) => {
        withCheckAdmission(orgId, ownerId, checkId, () => runWithOrg(orgId, async () => {
          const payload = await executeCheck(checkId, orgId);
          if (payload) {
            await sendRunToSlack(payload.sq, payload.run, {
              thresholdTriggered: payload.thresholdTriggered,
              thresholdActualValue: payload.thresholdActualValue,
              allRows: payload.allRows,
            });
          }
        }), (acquired) => {
          if (!acquired) console.log(`[scheduler] check ${checkId} is busy or at capacity, skipping`);
          lockSettled();
        }).catch((err) => {
          console.error(`[scheduler] Unhandled error for check ${checkId}:`, err);
        }).finally(() => {
          lockSettled();
        });
      });
    }

    // Send Slack notifications for runs completed by any process (incl. instrumentation worker)
    void sendPendingSlackNotifications();

    // Comment threads: DM each person a thread's new comments once it has gone quiet.
    void sendQueuedThreadDms(now);

    // Estimate analyst-hours saved (powers the "Hours Saved" chart on /usage).
    // Fires once per UTC day at/after 03:00; self-heals after a restart. Kept
    // off the tick's await chain so a slow judge run can't delay scheduled
    // queries or Slack delivery.
    void maybeRunTimeSavedJob(now).catch((err) =>
      console.error('[scheduler] time-saved job error:', err),
    );

    // Remind owners of certified dashboards that are due for re-certification.
    void maybeSendRecertificationReminders(now).catch((err) =>
      console.error('[scheduler] re-certification reminders error:', err),
    );

    // Retention: delete query history and audit events past each org's setting, once an hour.
    void maybeRunRetentionPurge(now).catch((err) =>
      console.error('[scheduler] retention purge error:', err),
    );

    // Org deletion: purge the orgs whose 30-day restore window has passed, once an hour.
    void maybeRunOrgDeletionPurge(now).catch((err) =>
      console.error('[scheduler] org deletion purge error:', err),
    );

    // Account deletion: finish the audit log rewrites that didn't complete, once an hour.
    void maybeRunAuditRewriteSweep(now).catch((err) =>
      console.error('[scheduler] audit rewrite sweep error:', err),
    );

    // Evals: start the orgs' scheduled eval runs that are due, once an hour.
    void maybeRunEvalSchedules(now).catch((err) =>
      console.error('[scheduler] eval schedules error:', err),
    );

    // Impersonation: write the stop rows of Exits that recorded only a fallback, once an hour.
    void maybeRunImpersonationStopSweep(now).catch((err) =>
      console.error('[scheduler] impersonation stop sweep error:', err),
    );
  } catch (err) {
    console.error('[scheduler] Tick error:', err);
  }
}
