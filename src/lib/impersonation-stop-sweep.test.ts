import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The impersonation stop sweep's bookkeeping, without a DB: the
 * warning when a pass reads its full record limit, and which records it marks
 * as left in place, so the next pass reads them after the rest. The records,
 * their start rows (one runCrossOrg lookup per record, in order) and the audit
 * writer are mocked. impersonation-stop-sweep.db.test.ts runs it against Postgres.
 */

type StopRecord = { startId: string; expiresAt: Date; createdAt: Date };
const state = vi.hoisted(() => ({
  records: [] as { startId: string; expiresAt: Date; createdAt: Date }[],
  starts: [] as ({ orgId: string; actorEmail: string; target: string } | undefined)[],
  failWrites: new Set<string>(),
}));
const clearImpersonationStop = vi.fn(async (_startId: string) => {});
const markImpersonationStopsAttempted = vi.fn(async (_startIds: string[]) => {});

vi.mock('@/lib/auth/revoked-tokens', () => ({
  recordedImpersonationStops: async (limit: number) => state.records.slice(0, limit),
  clearImpersonationStop: (startId: string) => clearImpersonationStop(startId),
  markImpersonationStopsAttempted: (startIds: string[]) => markImpersonationStopsAttempted(startIds),
}));
vi.mock('@/lib/admin', () => ({ IMPERSONATION_MAX_AGE_SECONDS: 3600 }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/db/org-context', () => ({
  runCrossOrg: async () => [state.starts.shift()].filter(Boolean),
  runWithOrg: async (_orgId: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/impersonation-stop', () => ({ stopRowQuery: async () => [] }));
vi.mock('@/lib/audit', () => ({
  recordAuditEvent: async (event: { metadata: { startId: string } }) => {
    if (state.failWrites.has(event.metadata.startId)) throw new Error('connection reset');
  },
}));

const { writeMissingImpersonationStops } = await import('./impersonation-stop-sweep');

const NOW = new Date('2026-12-01T05:00:00.000Z');
const START = { orgId: 'org-1', actorEmail: 'admin@acme.com', target: 'member@acme.com' };
const record = (startId: string, expiresAt = new Date(NOW.getTime() + 600_000)): StopRecord => ({ startId, expiresAt, createdAt: new Date(NOW.getTime() - 60_000) });

beforeEach(() => {
  state.records = [];
  state.starts = [];
  state.failWrites.clear();
  clearImpersonationStop.mockClear();
  markImpersonationStopsAttempted.mockReset();
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('writeMissingImpersonationStops', () => {
  it('warns when a pass reads its full 500-record limit, and not below it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // No start row, token live: each is left for the next pass.
    state.records = Array.from({ length: 499 }, (_, i) => record(`s${i}`));
    await writeMissingImpersonationStops(NOW);
    expect(warn).not.toHaveBeenCalled();

    state.records = Array.from({ length: 501 }, (_, i) => record(`s${i}`));
    await writeMissingImpersonationStops(NOW);
    expect(warn).toHaveBeenCalledExactlyOnceWith('[impersonation] Stop sweep read its full 500-record limit; a backlog remains for the next pass');
    // The pass read 500 of them, and leaves those in place behind the rest.
    expect(markImpersonationStopsAttempted).toHaveBeenLastCalledWith(Array.from({ length: 500 }, (_, i) => `s${i}`));
  });

  it('marks the records it leaves in place (a failed write, a live one with no start row), not those it clears', async () => {
    state.records = [record('fails'), record('written'), record('no-start-live'), record('no-start-expired', new Date(NOW.getTime() - 1000))];
    state.starts = [START, START, undefined, undefined];
    state.failWrites.add('fails');

    expect(await writeMissingImpersonationStops(NOW)).toEqual({ written: 1, failed: 1 });
    expect(markImpersonationStopsAttempted).toHaveBeenCalledExactlyOnceWith(['fails', 'no-start-live']);
    expect(clearImpersonationStop.mock.calls.map(([id]) => id)).toEqual(['written', 'no-start-expired']);
  });

  it('logs a failed mark and still reports the pass', async () => {
    state.records = [record('fails')];
    state.starts = [START];
    state.failWrites.add('fails');
    markImpersonationStopsAttempted.mockRejectedValueOnce(new Error('connection reset'));

    expect(await writeMissingImpersonationStops(NOW)).toEqual({ written: 0, failed: 1 });
    expect(console.error).toHaveBeenCalledWith('[impersonation] Marking the stop records the sweep left failed:', 'Error');
  });
});
