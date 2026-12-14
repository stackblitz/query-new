import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which orgs the hourly eval-schedule pass starts a scheduled run for:
 * due or not, already run today, a run in progress, refused by a limit or for
 * want of an admin, and one org failing among others. The real-DB side (a
 * suspended org skipped, the run itself) is eval-schedule.db.test.ts.
 */

const getLatestOrgConfigVersion = vi.hoisted(() => vi.fn());
const latestEvalRunCreatedAt = vi.hoisted(() => vi.fn());
const hasActiveEvalRun = vi.hoisted(() => vi.fn());
const insertRefusedEvalRun = vi.hoisted(() => vi.fn());
const startEvalRun = vi.hoisted(() => vi.fn());
const listUsers = vi.hoisted(() => vi.fn());
const notifyPendingEvalRegressions = vi.hoisted(() => vi.fn());
const activeOrgs = vi.hoisted(() => vi.fn());

vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion }));
vi.mock('@/lib/evals/run-store', () => ({ latestEvalRunCreatedAt, hasActiveEvalRun, insertRefusedEvalRun }));
vi.mock('@/lib/evals/runner', () => ({ startEvalRun }));
vi.mock('@/lib/roles/manage', () => ({ listUsers }));
vi.mock('@/lib/evals/regressions', () => ({ notifyPendingEvalRegressions }));
vi.mock('@/lib/db', () => ({ db: { select: () => ({ from: () => ({ where: activeOrgs }) }) } }));

const { maybeStartScheduledEvalRun, runEvalSchedules, scheduleDue, scheduledRunAs, NO_ADMIN_ERROR } = await import('./eval-schedule');

const at = (iso: string) => new Date(iso);
const FILE = (schedule: string) => `settings:\n  schedule: ${schedule}\ncases:\n  - { id: a, question: q, rubric: r }\n`;
const owner = { id: 'owner-1', role: 'owner', disabledAt: null, createdAt: '2026-01-02T00:00:00Z' };
const admin = { id: 'admin-1', role: 'admin', disabledAt: null, createdAt: '2026-01-01T00:00:00Z' };

beforeEach(() => {
  vi.resetAllMocks();
  getLatestOrgConfigVersion.mockResolvedValue({ version: 7, evalsYaml: FILE('{ nightly: true }') });
  latestEvalRunCreatedAt.mockResolvedValue(null);
  hasActiveEvalRun.mockResolvedValue(false);
  listUsers.mockResolvedValue([admin, owner]);
  startEvalRun.mockResolvedValue({ ok: true, run: { id: 'run-1' } });
  notifyPendingEvalRegressions.mockResolvedValue(0);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('scheduleDue', () => {
  const nightly = { schedule: { nightly: true, hourUtc: 4 } };
  it('is due from its UTC hour, once a UTC day', () => {
    expect(scheduleDue(nightly, null, at('2026-11-18T03:59:00Z'))).toBe(false);
    expect(scheduleDue(nightly, null, at('2026-11-18T04:00:00Z'))).toBe(true);
    expect(scheduleDue(nightly, null, at('2026-11-18T23:00:00Z'))).toBe(true);
    expect(scheduleDue(nightly, at('2026-11-18T04:01:00Z'), at('2026-11-18T09:00:00Z'))).toBe(false);
    expect(scheduleDue(nightly, at('2026-11-17T23:59:00Z'), at('2026-11-18T04:00:00Z'))).toBe(true);
  });

  it('is never due without nightly: true', () => {
    expect(scheduleDue(undefined, null, at('2026-11-18T12:00:00Z'))).toBe(false);
    expect(scheduleDue({ schedule: { nightly: false, hourUtc: 0 } }, null, at('2026-11-18T12:00:00Z'))).toBe(false);
  });
});

describe('scheduledRunAs', () => {
  it('picks the earliest active owner, else the earliest active admin', async () => {
    expect(await scheduledRunAs('org-1')).toBe('owner-1');
    listUsers.mockResolvedValue([{ ...owner, disabledAt: '2026-11-01T00:00:00Z' }, { ...admin, id: 'admin-2', createdAt: '2026-03-01T00:00:00Z' }, admin, { id: 'm', role: 'member', disabledAt: null, createdAt: null }]);
    expect(await scheduledRunAs('org-1')).toBe('admin-1');
    listUsers.mockResolvedValue([{ id: 'm', role: 'member', disabledAt: null, createdAt: null }]);
    expect(await scheduledRunAs('org-1')).toBeNull();
  });
});

describe('maybeStartScheduledEvalRun', () => {
  const now = at('2026-11-18T05:00:00Z');

  it('starts a scheduled run as the owner when due', async () => {
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('started');
    expect(startEvalRun).toHaveBeenCalledExactlyOnceWith({ orgId: 'org-1', startedBy: 'owner-1', trigger: 'scheduled' });
    expect(latestEvalRunCreatedAt).toHaveBeenCalledWith('org-1', 'scheduled');
  });

  it('does nothing without a file, a valid one, or a nightly schedule', async () => {
    getLatestOrgConfigVersion.mockResolvedValueOnce(null);
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('not_scheduled');
    getLatestOrgConfigVersion.mockResolvedValueOnce({ version: 7, evalsYaml: 'cases: 3\n' });
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('not_scheduled');
    getLatestOrgConfigVersion.mockResolvedValueOnce({ version: 7, evalsYaml: FILE('{ nightly: false }') });
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('not_scheduled');
    expect(startEvalRun).not.toHaveBeenCalled();
  });

  it('is not due before its hour, or once today\'s run exists', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 7, evalsYaml: FILE('{ nightly: true, hourUtc: 6 }') });
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('not_due');
    getLatestOrgConfigVersion.mockResolvedValue({ version: 7, evalsYaml: FILE('{ nightly: true }') });
    latestEvalRunCreatedAt.mockResolvedValue(at('2026-11-18T04:00:30Z'));
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('not_due');
    expect(startEvalRun).not.toHaveBeenCalled();
    expect(insertRefusedEvalRun).not.toHaveBeenCalled();
  });

  it('waits out a run in progress without recording anything', async () => {
    hasActiveEvalRun.mockResolvedValue(true);
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('in_progress');
    expect(startEvalRun).not.toHaveBeenCalled();
    // One that starts between the check and the insert reads the same.
    hasActiveEvalRun.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    startEvalRun.mockResolvedValue({ ok: false, status: 409, error: 'An eval run is already in progress.' });
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('in_progress');
    expect(insertRefusedEvalRun).not.toHaveBeenCalled();
  });

  it('records a run a limit refused as a failed scheduled run with the reason, once', async () => {
    startEvalRun.mockResolvedValue({ ok: false, status: 429, error: 'This organization reached its limit of 100 runs per day.' });
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('refused');
    expect(insertRefusedEvalRun).toHaveBeenCalledExactlyOnceWith({
      orgId: 'org-1',
      startedBy: 'owner-1',
      trigger: 'scheduled',
      configVersion: 7,
      error: 'This organization reached its limit of 100 runs per day.',
    });
    // The recorded run is today's: the next hour doesn't try again.
    latestEvalRunCreatedAt.mockResolvedValue(at('2026-11-18T05:00:01Z'));
    expect(await maybeStartScheduledEvalRun('org-1', at('2026-11-18T06:00:00Z'))).toBe('not_due');
    expect(startEvalRun).toHaveBeenCalledTimes(1);
  });

  it('records a refusal when the org has no active admin to run as', async () => {
    listUsers.mockResolvedValue([]);
    expect(await maybeStartScheduledEvalRun('org-1', now)).toBe('refused');
    expect(insertRefusedEvalRun).toHaveBeenCalledExactlyOnceWith({ orgId: 'org-1', startedBy: null, trigger: 'scheduled', configVersion: 7, error: NO_ADMIN_ERROR });
    expect(startEvalRun).not.toHaveBeenCalled();
  });
});

describe('runEvalSchedules', () => {
  it('sends pending regression notices, then goes through every active org', async () => {
    activeOrgs.mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }]);
    getLatestOrgConfigVersion.mockResolvedValueOnce({ version: 7, evalsYaml: FILE('{ nightly: true }') }).mockResolvedValueOnce(null);
    const now = at('2026-11-18T05:00:00Z');
    expect(await runEvalSchedules(now)).toEqual({ not_scheduled: 1, not_due: 0, in_progress: 0, started: 1, refused: 0 });
    expect(notifyPendingEvalRegressions).toHaveBeenCalledWith(now);
    expect(startEvalRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ orgId: 'org-1' }));
  });

  it('goes on past an org that fails, then rejects', async () => {
    activeOrgs.mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }]);
    getLatestOrgConfigVersion.mockRejectedValueOnce(new Error('connection reset'));
    await expect(runEvalSchedules(at('2026-11-18T05:00:00Z'))).rejects.toThrow('connection reset');
    expect(startEvalRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ orgId: 'org-2' }));
  });

  it('still starts runs when the regression sweep fails, then rejects', async () => {
    activeOrgs.mockResolvedValue([{ id: 'org-1' }]);
    notifyPendingEvalRegressions.mockRejectedValue(new Error('sweep failed'));
    await expect(runEvalSchedules(at('2026-11-18T05:00:00Z'))).rejects.toThrow('sweep failed');
    expect(startEvalRun).toHaveBeenCalledTimes(1);
  });
});
