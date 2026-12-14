import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Stop, shared by the Stop button and the conversation delete: each
 * run it cancelled has its certification review and fix loop closed; a run that
 * was no longer active (nothing returned by the update) is left alone. A run
 * whose process is gone (claimed, stale heartbeat) gets its stream ended by the
 * cancel, once; a live run's stream is left to its runner. For that
 * run the cancel also does the rest of the runner's cancel handling: its steers
 * (pending or delivered) are discarded and its session's next queued run is
 * started, after its plan's links to what it never saved are
 * dropped.
 */

const updated: { id: string; sessionId?: string; orphaned?: boolean | null }[][] = [];
vi.mock('@/lib/db', () => {
  const chain: object = new Proxy(() => chain, {
    get: (_t, prop) => (prop === 'then' ? (resolve: (v: unknown) => void) => resolve(updated.shift() ?? []) : chain),
  });
  return { db: chain };
});
const markReviewIncompleteIfRunning = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/dashboards/certification', () => ({ markReviewIncompleteIfRunning }));
const stopCertificationLoopForRun = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/dashboards/certification-loop', () => ({ stopCertificationLoopForRun }));
const endRunStream = vi.hoisted(() => vi.fn(async (_runId: string, _sessionId: string, _error: string) => true));
vi.mock('./run-stream-end', () => ({ endRunStream, CANCELLED_RUN_ERROR: 'Run was cancelled' }));
const order: string[] = [];
const discardUnsettledSteers = vi.hoisted(() => vi.fn(async (_runs: Array<{ id: string; sessionId: string }>) => {}));
vi.mock('./run-steering', () => ({ discardUnsettledSteers }));
const startNextQueuedRun = vi.hoisted(() => vi.fn(async (_sessionId: string, _orgId: string) => {}));
vi.mock('./zidane/run', () => ({ startNextQueuedRun }));
// Whether each session's plan changed.
const clearDeadRunLinks = vi.hoisted(() => vi.fn(async (_sessionId: string, _orgId: string): Promise<object | null> => null));
vi.mock('@/lib/plans/store', () => ({ clearDeadRunLinks }));
const notifyPlanChanged = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));
vi.mock('@/lib/plans/notify', () => ({ notifyPlanChanged }));

const { cancelRun, cancelSessionRuns } = await import('./run-cancel');

beforeEach(() => {
  updated.length = 0;
  markReviewIncompleteIfRunning.mockClear();
  stopCertificationLoopForRun.mockClear();
  endRunStream.mockReset();
  endRunStream.mockImplementation(async (runId) => {
    order.push(`end ${runId}`);
    return true;
  });
  order.length = 0;
  discardUnsettledSteers.mockReset();
  discardUnsettledSteers.mockImplementation(async (failed) => {
    order.push(`steers ${failed.map((r) => r.id).join()}`);
  });
  startNextQueuedRun.mockReset();
  startNextQueuedRun.mockImplementation(async (sessionId) => {
    order.push(`next ${sessionId}`);
  });
  clearDeadRunLinks.mockReset();
  clearDeadRunLinks.mockImplementation(async (sessionId) => {
    order.push(`plan ${sessionId}`);
    return sessionId === 's1' ? { sessionId } : null;
  });
  notifyPlanChanged.mockClear();
});

describe('run cancellation', () => {
  it("cancelSessionRuns closes each cancelled run's review and loop, and returns their ids", async () => {
    updated.push([{ id: 'r1' }, { id: 'r2' }]);

    expect(await cancelSessionRuns('s1', 'org')).toEqual(['r1', 'r2']);
    expect(markReviewIncompleteIfRunning.mock.calls).toEqual([['r1', 'The review was stopped.'], ['r2', 'The review was stopped.']]);
    expect(stopCertificationLoopForRun.mock.calls).toEqual([['r1', 'cancelled'], ['r2', 'cancelled']]);
  });

  it('cancelRun says whether the run was still active, closing nothing when it was not', async () => {
    updated.push([{ id: 'r1' }]);
    expect(await cancelRun('r1', 'org')).toBe(true);

    markReviewIncompleteIfRunning.mockClear();
    stopCertificationLoopForRun.mockClear();
    expect(await cancelRun('done', 'org')).toBe(false);
    expect(markReviewIncompleteIfRunning).not.toHaveBeenCalled();
    expect(stopCertificationLoopForRun).not.toHaveBeenCalled();
  });

  it("ends a dead-process run's stream once, with the runner's own cancel error", async () => {
    updated.push([{ id: 'r1', sessionId: 's1', orphaned: true }]);

    expect(await cancelRun('r1', 'org')).toBe(true);
    expect(endRunStream.mock.calls).toEqual([['r1', 's1', 'Run was cancelled']]);

    // A second Stop finds the run no longer active: nothing more is written.
    expect(await cancelRun('r1', 'org')).toBe(false);
    expect(endRunStream).toHaveBeenCalledTimes(1);
  });

  it('leaves a live run (fresh or pre-heartbeat) and an unclaimed run to end their own streams', async () => {
    updated.push([
      { id: 'live', sessionId: 's1', orphaned: false },
      { id: 'before-heartbeats', sessionId: 's1', orphaned: null },
      { id: 'dead', sessionId: 's1', orphaned: true },
    ]);

    expect(await cancelSessionRuns('s1', 'org')).toEqual(['live', 'before-heartbeats', 'dead']);
    expect(endRunStream.mock.calls).toEqual([['dead', 's1', 'Run was cancelled']]);
    // Their runners settle their steers and start the next run, as for any cancel.
    expect(discardUnsettledSteers.mock.calls).toEqual([[[{ id: 'dead', sessionId: 's1' }]]]);
    await vi.waitFor(() => expect(startNextQueuedRun.mock.calls).toEqual([['s1', 'org']]));
  });

  it("discards a dead-process run's steers, then starts its session's next run once the streams have ended", async () => {
    updated.push([
      { id: 'r1', sessionId: 's1', orphaned: true },
      { id: 'r2', sessionId: 's2', orphaned: true },
      { id: 'r3', sessionId: 's1', orphaned: true },
    ]);

    await cancelSessionRuns('s1', 'org');

    // Stop means stop: steers are discarded, never requeued. One start per
    // session, after every run's done, so a started run can't race a stream end.
    // The plan's links are dropped first: the next run's aren't saved yet either.
    await vi.waitFor(() =>
      expect(order).toEqual(['end r1', 'steers r1', 'end r2', 'steers r2', 'end r3', 'steers r3', 'plan s1', 'plan s2', 'next s1', 'next s2']),
    );
    expect(clearDeadRunLinks.mock.calls).toEqual([['s1', 'org'], ['s2', 'org']]);
    // Only s1's plan changed.
    expect(notifyPlanChanged.mock.calls).toEqual([['s1']]);
    expect(discardUnsettledSteers.mock.calls).toEqual([
      [[{ id: 'r1', sessionId: 's1' }]], [[{ id: 'r2', sessionId: 's2' }]], [[{ id: 'r3', sessionId: 's1' }]],
    ]);
    expect(startNextQueuedRun.mock.calls).toEqual([['s1', 'org'], ['s2', 'org']]);
  });

  it('starts nothing when no cancelled run was orphaned', async () => {
    updated.push([{ id: 'live', sessionId: 's1', orphaned: false }, { id: 'queued', sessionId: 's1', orphaned: false }]);

    await cancelSessionRuns('s1', 'org');

    await new Promise((r) => setTimeout(r, 20));
    expect(discardUnsettledSteers).not.toHaveBeenCalled();
    expect(clearDeadRunLinks).not.toHaveBeenCalled();
    expect(startNextQueuedRun).not.toHaveBeenCalled();
  });

  it("doesn't hold the Stop until the next run has started (it logs into a warehouse first)", async () => {
    startNextQueuedRun.mockImplementation(() => new Promise<void>(() => {}));
    updated.push([{ id: 'r1', sessionId: 's1', orphaned: true }]);

    expect(await cancelRun('r1', 'org')).toBe(true);
    await vi.waitFor(() => expect(startNextQueuedRun.mock.calls).toEqual([['s1', 'org']]));
  });

  it('still starts the next run when ending the stream, settling the steers or dropping the plan links fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    endRunStream.mockRejectedValueOnce(new Error('connection reset'));
    discardUnsettledSteers.mockRejectedValueOnce(new Error('connection reset'));
    clearDeadRunLinks.mockRejectedValueOnce(new Error('connection reset'));
    updated.push([{ id: 'r1', sessionId: 's1', orphaned: true }]);

    expect(await cancelRun('r1', 'org')).toBe(true);
    expect(discardUnsettledSteers).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(startNextQueuedRun.mock.calls).toEqual([['s1', 'org']]));
  });

  it('still cancels when ending the stream fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    endRunStream.mockRejectedValueOnce(new Error('connection reset'));
    updated.push([{ id: 'r1', sessionId: 's1', orphaned: true }, { id: 'r2', sessionId: 's1', orphaned: true }]);

    expect(await cancelSessionRuns('s1', 'org')).toEqual(['r1', 'r2']);
    expect(endRunStream.mock.calls.map(([id]) => id)).toEqual(['r1', 'r2']);
    expect(stopCertificationLoopForRun.mock.calls).toEqual([['r1', 'cancelled'], ['r2', 'cancelled']]);
  });
});
