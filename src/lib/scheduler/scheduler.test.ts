import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * When the scheduler tick runs its daily passes: the re-certification
 * reminders (maybeSendRecertificationReminders) at/after 14:00 UTC and the
 * time-saved job (maybeRunTimeSavedJob) at/after 03:00 UTC; each once per UTC
 * day, and retried 15 minutes after a pass fails. And the hourly retention
 * purge (maybeRunRetentionPurge), org deletion purge (maybeRunOrgDeletionPurge),
 * audit rewrite sweep (maybeRunAuditRewriteSweep) and impersonation stop sweep
 * (maybeRunImpersonationStopSweep).
 */

const send = vi.hoisted(() => vi.fn(async (_now: Date) => 0));
const runTimeSaved = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./recertification-reminders', () => ({ sendRecertificationReminders: send }));
const takeLock = async (_pool: unknown, _name: string, fn: () => Promise<unknown>) => ({ acquired: true, result: await fn() });
const withAdvisoryLock = vi.hoisted(() => vi.fn());
vi.mock('./advisory-lock', () => ({ withAdvisoryLock }));
const withCheckAdmission = vi.hoisted(() => vi.fn());
vi.mock('./check-admission', () => ({ withCheckAdmission }));
vi.mock('@/lib/db', () => ({ db: {}, getLockPool: () => ({}) }));
vi.mock('@/lib/comments/notify-thread', () => ({ sendQueuedThreadDms: vi.fn() }));
vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
const executeCheck = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('./execute-scheduled-query', () => ({ executeCheck }));
const dueChecksQuery = vi.hoisted(() => vi.fn(async () => [] as { checkId: string; orgId: string; ownerId: string }[]));
const reconcileChecks = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./claim-check', () => ({ dueChecksQuery, reconcileChecks }));
vi.mock('@/lib/slack/send-run-result', () => ({ sendRunToSlack: vi.fn(), sendPendingSlackNotifications: vi.fn() }));
vi.mock('./time-saved-job', () => ({ runNightlyTimeSavedJob: runTimeSaved }));
const purge = vi.hoisted(() => vi.fn(async (_now: Date) => []));
vi.mock('./retention-purge', () => ({ runRetentionPurge: purge }));
const orgPurge = vi.hoisted(() => vi.fn(async (_now: Date) => []));
vi.mock('@/lib/orgs/deletion', () => ({ runOrgDeletionPurge: orgPurge }));
const rewriteSweep = vi.hoisted(() => vi.fn(async (_now: Date) => ({ finished: 0, failed: 0 })));
vi.mock('@/lib/roles/account-deletion', () => ({ runPendingAuditRewrites: rewriteSweep }));
const evalSchedules = vi.hoisted(() => vi.fn(async (_now: Date) => ({})));
vi.mock('./eval-schedule', () => ({ runEvalSchedules: evalSchedules }));
const stopSweep = vi.hoisted(() => vi.fn(async (_now: Date) => ({ written: 0, failed: 0 })));
vi.mock('@/lib/impersonation-stop-sweep', () => ({ writeMissingImpersonationStops: stopSweep }));

const { schedulerTick, maybeRunAuditRewriteSweep, maybeRunEvalSchedules, maybeRunImpersonationStopSweep, maybeRunOrgDeletionPurge, maybeRunRetentionPurge, maybeRunTimeSavedJob, maybeSendRecertificationReminders } = await import('./scheduler');

const g = globalThis as {
  __recertificationRemindersRanUtcDate?: string;
  __recertificationRemindersRetryAt?: number;
  __timeSavedRanUtcDate?: string;
  __timeSavedRetryAt?: number;
  __retentionPurgeRanUtcHour?: string;
  __retentionPurgeRetryAt?: number;
  __orgDeletionPurgeRanUtcHour?: string;
  __orgDeletionPurgeRetryAt?: number;
  __auditRewriteSweepRanUtcHour?: string;
  __auditRewriteSweepRetryAt?: number;
  __evalSchedulesRanUtcHour?: string;
  __evalSchedulesRetryAt?: number;
  __impersonationStopSweepRanUtcHour?: string;
  __impersonationStopSweepRetryAt?: number;
};
const at = (iso: string) => new Date(iso);

function resetSlot() {
  delete g.__recertificationRemindersRanUtcDate;
  delete g.__recertificationRemindersRetryAt;
  delete g.__timeSavedRanUtcDate;
  delete g.__timeSavedRetryAt;
  delete g.__retentionPurgeRanUtcHour;
  delete g.__retentionPurgeRetryAt;
  delete g.__orgDeletionPurgeRanUtcHour;
  delete g.__orgDeletionPurgeRetryAt;
  delete g.__auditRewriteSweepRanUtcHour;
  delete g.__auditRewriteSweepRetryAt;
  delete g.__evalSchedulesRanUtcHour;
  delete g.__evalSchedulesRetryAt;
  delete g.__impersonationStopSweepRanUtcHour;
  delete g.__impersonationStopSweepRetryAt;
}

beforeEach(() => {
  resetSlot();
  send.mockReset();
  send.mockResolvedValue(0);
  runTimeSaved.mockReset();
  runTimeSaved.mockResolvedValue(undefined);
  purge.mockReset();
  purge.mockResolvedValue([]);
  orgPurge.mockReset();
  orgPurge.mockResolvedValue([]);
  rewriteSweep.mockReset();
  rewriteSweep.mockResolvedValue({ finished: 0, failed: 0 });
  stopSweep.mockReset();
  stopSweep.mockResolvedValue({ written: 0, failed: 0 });
  evalSchedules.mockReset();
  executeCheck.mockClear();
  withCheckAdmission.mockReset().mockImplementation(async (_orgId, _ownerId, _checkId, fn, onResult) => {
    onResult?.(true);
    return { acquired: true, result: await fn() };
  });
  withAdvisoryLock.mockReset();
  withAdvisoryLock.mockImplementation(takeLock);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  resetSlot();
  vi.restoreAllMocks();
});

describe('maybeSendRecertificationReminders', () => {
  it('sends nothing before 14:00 UTC', async () => {
    await maybeSendRecertificationReminders(at('2026-11-07T13:59:00.000Z'));
    expect(send).not.toHaveBeenCalled();
  });

  it('sends at 14:00 UTC, as of the tick', async () => {
    const now = at('2026-11-07T14:00:00.000Z');
    await maybeSendRecertificationReminders(now);
    expect(send).toHaveBeenCalledExactlyOnceWith(now);
  });

  it('sends once per UTC day however many ticks follow', async () => {
    await maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z'));
    await maybeSendRecertificationReminders(at('2026-11-07T14:01:00.000Z'));
    await maybeSendRecertificationReminders(at('2026-11-07T23:59:00.000Z'));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends again on the next UTC day', async () => {
    await maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z'));
    await maybeSendRecertificationReminders(at('2026-11-08T14:00:00.000Z'));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('rethrows a failed pass', async () => {
    send.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z'))).rejects.toThrow('connection reset');
  });

  it('does not retry a failed pass on the next minute tick', async () => {
    send.mockRejectedValueOnce(new Error('connection reset'));
    await maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z')).catch(() => {});
    await maybeSendRecertificationReminders(at('2026-11-07T14:14:59.000Z'));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retries a failed pass the same day, 15 minutes later', async () => {
    send.mockRejectedValueOnce(new Error('connection reset'));
    await maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z')).catch(() => {});
    await maybeSendRecertificationReminders(at('2026-11-07T14:15:00.000Z'));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips the rest of the day when another replica holds the lock', async () => {
    withAdvisoryLock.mockResolvedValueOnce({ acquired: false });
    await maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z'));
    await maybeSendRecertificationReminders(at('2026-11-07T14:01:00.000Z'));
    expect(send).not.toHaveBeenCalled();
  });

  it('logs that another replica holds the lock', async () => {
    withAdvisoryLock.mockResolvedValueOnce({ acquired: false });
    await maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z'));
    expect(console.log).toHaveBeenCalledWith('[scheduler] re-certification reminders for 2026-11-07: running on another replica, skipping');
  });
});

describe('maybeRunTimeSavedJob', () => {
  it('runs nothing before 03:00 UTC', async () => {
    await maybeRunTimeSavedJob(at('2026-11-07T02:59:00.000Z'));
    expect(runTimeSaved).not.toHaveBeenCalled();
  });

  it('runs at 03:00 UTC', async () => {
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z'));
    expect(runTimeSaved).toHaveBeenCalledTimes(1);
  });

  it('runs once per UTC day however many ticks follow', async () => {
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z'));
    await maybeRunTimeSavedJob(at('2026-11-07T03:01:00.000Z'));
    await maybeRunTimeSavedJob(at('2026-11-07T23:59:00.000Z'));
    expect(runTimeSaved).toHaveBeenCalledTimes(1);
  });

  it('runs again on the next UTC day', async () => {
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z'));
    await maybeRunTimeSavedJob(at('2026-11-08T03:00:00.000Z'));
    expect(runTimeSaved).toHaveBeenCalledTimes(2);
  });

  it('rethrows a failed run', async () => {
    runTimeSaved.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z'))).rejects.toThrow('connection reset');
  });

  it('does not retry a failed run on the next minute tick', async () => {
    runTimeSaved.mockRejectedValueOnce(new Error('connection reset'));
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z')).catch(() => {});
    await maybeRunTimeSavedJob(at('2026-11-07T03:14:59.000Z'));
    expect(runTimeSaved).toHaveBeenCalledTimes(1);
  });

  it('retries a failed run the same day, 15 minutes later', async () => {
    runTimeSaved.mockRejectedValueOnce(new Error('connection reset'));
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z')).catch(() => {});
    await maybeRunTimeSavedJob(at('2026-11-07T03:15:00.000Z'));
    expect(runTimeSaved).toHaveBeenCalledTimes(2);
  });

  it('skips the rest of the day when another replica holds the lock', async () => {
    withAdvisoryLock.mockResolvedValueOnce({ acquired: false });
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z'));
    await maybeRunTimeSavedJob(at('2026-11-07T03:01:00.000Z'));
    expect(runTimeSaved).not.toHaveBeenCalled();
  });

  it('logs that another replica holds the lock', async () => {
    withAdvisoryLock.mockResolvedValueOnce({ acquired: false });
    await maybeRunTimeSavedJob(at('2026-11-07T03:00:00.000Z'));
    expect(console.log).toHaveBeenCalledWith('[scheduler] time-saved job for 2026-11-07: running on another replica, skipping');
  });

  it('keeps its slot when the reminders fail the same day', async () => {
    send.mockRejectedValueOnce(new Error('connection reset'));
    await maybeRunTimeSavedJob(at('2026-11-07T14:00:00.000Z'));
    await expect(maybeSendRecertificationReminders(at('2026-11-07T14:00:00.000Z'))).rejects.toThrow('connection reset');
    await maybeRunTimeSavedJob(at('2026-11-07T14:01:00.000Z'));
    expect(runTimeSaved).toHaveBeenCalledTimes(1);
  });
});

describe('maybeRunRetentionPurge', () => {
  it('purges once per UTC hour, as of the tick, under its advisory lock', async () => {
    const now = at('2026-11-07T05:00:00.000Z');
    await maybeRunRetentionPurge(now);
    await maybeRunRetentionPurge(at('2026-11-07T05:01:00.000Z'));
    await maybeRunRetentionPurge(at('2026-11-07T05:59:00.000Z'));
    expect(purge).toHaveBeenCalledExactlyOnceWith(now);
    expect(withAdvisoryLock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'scheduler:retention-purge', expect.any(Function));
    await maybeRunRetentionPurge(at('2026-11-07T06:00:00.000Z'));
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it('skips the hour when another replica holds the lock', async () => {
    withAdvisoryLock.mockResolvedValueOnce({ acquired: false });
    await maybeRunRetentionPurge(at('2026-11-07T05:00:00.000Z'));
    await maybeRunRetentionPurge(at('2026-11-07T05:01:00.000Z'));
    expect(purge).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith('[scheduler] retention purge for 2026-11-07T05: running on another replica, skipping');
  });

  it('retries a failed purge 15 minutes later', async () => {
    purge.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeRunRetentionPurge(at('2026-11-07T05:00:00.000Z'))).rejects.toThrow('connection reset');
    await maybeRunRetentionPurge(at('2026-11-07T05:14:00.000Z'));
    expect(purge).toHaveBeenCalledTimes(1);
    await maybeRunRetentionPurge(at('2026-11-07T05:15:00.000Z'));
    expect(purge).toHaveBeenCalledTimes(2);
  });
});

describe('maybeRunOrgDeletionPurge', () => {
  it('purges once per UTC hour, under its own advisory lock, apart from the retention purge', async () => {
    const now = at('2026-11-07T05:00:00.000Z');
    await maybeRunOrgDeletionPurge(now);
    await maybeRunOrgDeletionPurge(at('2026-11-07T05:30:00.000Z'));
    expect(orgPurge).toHaveBeenCalledExactlyOnceWith(now);
    expect(withAdvisoryLock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'scheduler:org-deletion-purge', expect.any(Function));
    await maybeRunRetentionPurge(now);
    expect(purge).toHaveBeenCalledOnce();
    await maybeRunOrgDeletionPurge(at('2026-11-07T06:00:00.000Z'));
    expect(orgPurge).toHaveBeenCalledTimes(2);
  });

  it('retries a failed purge 15 minutes later', async () => {
    orgPurge.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeRunOrgDeletionPurge(at('2026-11-07T05:00:00.000Z'))).rejects.toThrow('connection reset');
    await maybeRunOrgDeletionPurge(at('2026-11-07T05:14:00.000Z'));
    expect(orgPurge).toHaveBeenCalledTimes(1);
    await maybeRunOrgDeletionPurge(at('2026-11-07T05:15:00.000Z'));
    expect(orgPurge).toHaveBeenCalledTimes(2);
  });
});

describe('maybeRunAuditRewriteSweep', () => {
  it('sweeps once per UTC hour, as of the tick, under its own advisory lock', async () => {
    const now = at('2026-11-07T05:00:00.000Z');
    await maybeRunAuditRewriteSweep(now);
    await maybeRunAuditRewriteSweep(at('2026-11-07T05:30:00.000Z'));
    expect(rewriteSweep).toHaveBeenCalledExactlyOnceWith(now);
    expect(withAdvisoryLock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'scheduler:audit-rewrite-sweep', expect.any(Function));
    await maybeRunAuditRewriteSweep(at('2026-11-07T06:00:00.000Z'));
    expect(rewriteSweep).toHaveBeenCalledTimes(2);
  });

  it('retries a failed sweep 15 minutes later', async () => {
    rewriteSweep.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeRunAuditRewriteSweep(at('2026-11-07T05:00:00.000Z'))).rejects.toThrow('connection reset');
    await maybeRunAuditRewriteSweep(at('2026-11-07T05:14:00.000Z'));
    expect(rewriteSweep).toHaveBeenCalledTimes(1);
    await maybeRunAuditRewriteSweep(at('2026-11-07T05:15:00.000Z'));
    expect(rewriteSweep).toHaveBeenCalledTimes(2);
  });
});

// Each org picks its own hour, so the pass looks every hour.
describe('maybeRunEvalSchedules', () => {
  it('runs once per UTC hour, as of the tick, under its own advisory lock', async () => {
    const now = at('2026-11-07T04:00:00.000Z');
    await maybeRunEvalSchedules(now);
    await maybeRunEvalSchedules(at('2026-11-07T04:59:00.000Z'));
    expect(evalSchedules).toHaveBeenCalledExactlyOnceWith(now);
    expect(withAdvisoryLock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'scheduler:eval-schedules', expect.any(Function));
    await maybeRunEvalSchedules(at('2026-11-07T05:00:00.000Z'));
    expect(evalSchedules).toHaveBeenCalledTimes(2);
  });

  it('retries a failed pass 15 minutes later', async () => {
    evalSchedules.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeRunEvalSchedules(at('2026-11-07T04:00:00.000Z'))).rejects.toThrow('connection reset');
    await maybeRunEvalSchedules(at('2026-11-07T04:14:00.000Z'));
    expect(evalSchedules).toHaveBeenCalledTimes(1);
    await maybeRunEvalSchedules(at('2026-11-07T04:15:00.000Z'));
    expect(evalSchedules).toHaveBeenCalledTimes(2);
  });
});

describe('schedulerTick', () => {
  it('reconciles checks, then runs each due check in its org under its own lock, even when reconcile fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    reconcileChecks.mockRejectedValueOnce(new Error('deadlock'));
    dueChecksQuery.mockResolvedValueOnce([{ checkId: 'c1', orgId: 'o1', ownerId: 'u1' }, { checkId: 'c2', orgId: 'o2', ownerId: 'u2' }]);
    await schedulerTick(at('2026-11-07T10:00:00.000Z'));
    expect(withAdvisoryLock.mock.calls[0][1]).toBe('scheduler:reconcile-checks');
    expect(error).toHaveBeenCalledWith('[scheduler] reconcile checks error:', expect.objectContaining({ message: 'deadlock' }));
    await vi.waitFor(() => expect(executeCheck).toHaveBeenCalledTimes(2));
    expect(executeCheck.mock.calls).toEqual([['c1', 'o1'], ['c2', 'o2']]);
    expect(withCheckAdmission.mock.calls.map((c) => c.slice(0, 3))).toEqual([['o1', 'u1', 'c1'], ['o2', 'u2', 'c2']]);
  });

  it('continues past an org at capacity so its old backlog cannot block another org', async () => {
    let activeA = 0;
    let finish!: () => void;
    const held = new Promise<void>((r) => { finish = r; });
    withCheckAdmission.mockImplementation(async (orgId, _ownerId, _checkId, fn, onResult) => {
      const acquired = orgId !== 'A' || activeA < 3;
      if (acquired && orgId === 'A') activeA++;
      onResult?.(acquired);
      if (!acquired) return { acquired: false };
      const result = await fn();
      if (orgId === 'A') await held;
      return { acquired: true, result };
    });
    dueChecksQuery.mockResolvedValueOnce([
      ...Array.from({ length: 20 }, (_, i) => ({ checkId: `a${i}`, orgId: 'A', ownerId: 'ua' })),
      { checkId: 'b', orgId: 'B', ownerId: 'ub' },
    ]);
    await schedulerTick(at('2026-11-07T10:00:00.000Z'));
    expect(executeCheck).toHaveBeenCalledWith('b', 'B');
    expect(executeCheck).toHaveBeenCalledTimes(4);
    expect(activeA).toBe(3);
    finish();
  });

  it('never executes checks when admission refuses', async () => {
    withCheckAdmission.mockImplementation(async (_orgId, _ownerId, _checkId, _fn, onResult) => {
      onResult?.(false);
      return { acquired: false };
    });
    dueChecksQuery.mockResolvedValueOnce([{ checkId: 'threshold-enabled', orgId: 'A', ownerId: 'ua' }]);
    await schedulerTick(at('2026-11-07T10:00:00.000Z'));
    expect(executeCheck).not.toHaveBeenCalled();
  });
});

// The stop rows of Exits that could only record their stop in revoked_tokens.
describe('maybeRunImpersonationStopSweep', () => {
  it('sweeps once per UTC hour, as of the tick, under its own advisory lock', async () => {
    const now = at('2026-11-07T05:00:00.000Z');
    await maybeRunImpersonationStopSweep(now);
    await maybeRunImpersonationStopSweep(at('2026-11-07T05:30:00.000Z'));
    expect(stopSweep).toHaveBeenCalledExactlyOnceWith(now);
    expect(withAdvisoryLock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'scheduler:impersonation-stop-sweep', expect.any(Function));
    await maybeRunImpersonationStopSweep(at('2026-11-07T06:00:00.000Z'));
    expect(stopSweep).toHaveBeenCalledTimes(2);
  });

  it('retries a failed sweep 15 minutes later', async () => {
    stopSweep.mockRejectedValueOnce(new Error('connection reset'));
    await expect(maybeRunImpersonationStopSweep(at('2026-11-07T05:00:00.000Z'))).rejects.toThrow('connection reset');
    await maybeRunImpersonationStopSweep(at('2026-11-07T05:14:00.000Z'));
    expect(stopSweep).toHaveBeenCalledTimes(1);
    await maybeRunImpersonationStopSweep(at('2026-11-07T05:15:00.000Z'));
    expect(stopSweep).toHaveBeenCalledTimes(2);
  });
});
