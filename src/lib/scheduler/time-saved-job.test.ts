import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which failures runNightlyTimeSavedJob passes up to the scheduler (which then
 * retries 15 minutes later) and which it absorbs: an unreadable candidate list
 * rejects, a session that fails to score is logged and skipped.
 */

const execute = vi.hoisted(() => vi.fn());
const judgeSession = vi.hoisted(() => vi.fn());
const llmSetupRefusal = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({
  db: {
    execute,
    select: () => ({ from: () => ({ where: async () => [{ id: 'org-a' }, { id: 'org-b' }] }) }),
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
  },
}));
vi.mock('@/lib/agent/time-saved-judge', () => ({ judgeSession }));
vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  llmSetupRefusal,
}));

const { runNightlyTimeSavedJob } = await import('./time-saved-job');
const { LlmNotConfiguredError } = await import('@/lib/agent/provider-config');

const candidate = { session_id: 's1', user_id: 'u1', activity_date: '2026-11-06' };

beforeEach(() => {
  execute.mockReset();
  judgeSession.mockReset();
  llmSetupRefusal.mockReset().mockResolvedValue(null);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runNightlyTimeSavedJob', () => {
  it('rejects when the candidate sessions cannot be read', async () => {
    execute.mockRejectedValueOnce(new Error('connection reset'));
    await expect(runNightlyTimeSavedJob()).rejects.toThrow('connection reset');
  });

  it('resolves when a session fails to score', async () => {
    execute.mockResolvedValueOnce({ rows: [candidate] });
    judgeSession.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(runNightlyTimeSavedJob()).resolves.toBeUndefined();
  });

  it('logs a session that fails to score and counts it as skipped', async () => {
    execute.mockResolvedValueOnce({ rows: [candidate] });
    judgeSession.mockRejectedValueOnce(new Error('provider unavailable'));
    await runNightlyTimeSavedJob();
    expect(console.error).toHaveBeenCalledWith('[time-saved-job] Failed to evaluate session s1:', 'provider unavailable');
    expect(console.log).toHaveBeenCalledWith('[time-saved-job] Done: 0 evaluated, 1 skipped, 0.0h saved');
  });

  // An org with no LLM set up is skipped with a note, not logged as a failure.
  it('skips a session of an org with no LLM set up, with a warning rather than an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    execute.mockResolvedValueOnce({ rows: [{ ...candidate, org_id: 'org-b' }] });
    judgeSession.mockRejectedValueOnce(new LlmNotConfiguredError());
    await expect(runNightlyTimeSavedJob()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[time-saved-job] Skipped session s1: org org-b has no LLM set up');
    expect(console.error).not.toHaveBeenCalledWith('[time-saved-job] Failed to evaluate session s1:', expect.anything());
    expect(console.log).toHaveBeenCalledWith('[time-saved-job] Done: 0 evaluated, 1 skipped (1 in orgs with no LLM set up), 0.0h saved');
    // Not the provider-failure alarm.
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('evaluated 0 of'));
  });

  it('still raises the alarm when the other sessions all fail, counting only those', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    execute.mockResolvedValueOnce({ rows: [{ ...candidate, org_id: 'org-b' }, { ...candidate, session_id: 's2', org_id: 'org-a' }] });
    judgeSession.mockRejectedValueOnce(new LlmNotConfiguredError()).mockRejectedValueOnce(new Error('provider unavailable'));
    await runNightlyTimeSavedJob();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('evaluated 0 of 2 candidate session(s)'));
  });

  it('selects no session when no org has an LLM set up', async () => {
    llmSetupRefusal.mockResolvedValue('No LLM is set up for this organization.');
    await runNightlyTimeSavedJob();
    expect(execute).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith('[time-saved-job] No settled sessions to evaluate');
  });
});
