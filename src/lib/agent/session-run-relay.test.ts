import { describe, expect, it, vi } from 'vitest';
import { cachedCheck, createSessionRunRelay, type RelayedRunEvent, type SessionRunRelayDeps } from './session-run-relay';

const RUN = 'run-1';

function event(seq: number, type = 'text'): RelayedRunEvent {
  return { seq, type, data: { type, n: seq } };
}

/** Lets other pending promise callbacks run `ticks` times; no real timers. */
async function yieldTicks(ticks: number): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

/** A run_events table the test appends to, plus everything sent to the client. */
function harness(
  initial: RelayedRunEvent[],
  { messageTicks = 0, ...deps }: { messageTicks?: number } & Partial<SessionRunRelayDeps> = {},
) {
  const rows = [...initial];
  const sent: Record<string, unknown>[] = [];
  const access = { canView: true };
  const onAccessLost = vi.fn();
  const relay = createSessionRunRelay({
    fetchEventsAfter: async (_runId, afterSeq) => {
      // Yield so overlapping notifies interleave the way concurrent DB reads do.
      await yieldTicks(1);
      return rows.filter((r) => r.seq > afterSeq);
    },
    getRunMessage: async () => {
      await yieldTicks(messageTicks);
      return { content: 'hi', senderEmail: 'a@example.com' };
    },
    send: (e) => sent.push(e),
    canView: async () => access.canView,
    onAccessLost,
    ...deps,
  });
  const relayedSeqs = () => sent.filter((e) => e.type === 'run_event').map((e) => e.seq);
  const runStartedCount = () => sent.filter((e) => e.type === 'run_started').length;
  return { rows, sent, relay, relayedSeqs, runStartedCount, access, onAccessLost };
}

describe('createSessionRunRelay', () => {
  it('does not resend caught-up events when the next notify arrives', async () => {
    const h = harness([event(1), event(2)]);

    await h.relay.catchUp(RUN);
    h.rows.push(event(3));
    await h.relay.onRunNotify(RUN);

    expect(h.relayedSeqs()).toEqual([1, 2, 3]);
  });

  it('announces a caught-up run once', async () => {
    const h = harness([event(1)]);

    await h.relay.catchUp(RUN);
    h.rows.push(event(2));
    await h.relay.onRunNotify(RUN);

    expect(h.runStartedCount()).toBe(1);
  });

  it('relays each event once when notifies overlap', async () => {
    const h = harness([event(1), event(2)]);

    await Promise.all([h.relay.onRunNotify(RUN), h.relay.onRunNotify(RUN)]);

    expect(h.relayedSeqs()).toEqual([1, 2]);
  });

  it('relays each event once when a notify lands during catch-up', async () => {
    const h = harness([event(1), event(2)]);

    await Promise.all([h.relay.catchUp(RUN), h.relay.onRunNotify(RUN)]);

    expect(h.relayedSeqs()).toEqual([1, 2]);
  });

  it('sends run_started before any event when a notify lands during catch-up', async () => {
    // The run-message lookup outlasts the event read, as it can in prod
    const h = harness([event(1)], { messageTicks: 10 });

    await Promise.all([h.relay.catchUp(RUN), h.relay.onRunNotify(RUN)]);

    expect(h.sent.map((e) => e.type)).toEqual(['run_started', 'run_event']);
  });

  it('announces a run that starts after the client connected', async () => {
    const h = harness([event(1)]);

    await h.relay.onRunNotify(RUN);

    expect(h.runStartedCount()).toBe(1);
  });

  it('relays no new event once the client may no longer view the session', async () => {
    const h = harness([event(1)]);
    await h.relay.onRunNotify(RUN);

    h.access.canView = false;
    h.rows.push(event(2));
    await h.relay.onRunNotify(RUN);

    expect(h.relayedSeqs()).toEqual([1]);
  });

  it('reports lost access once however many runs are relayed after it', async () => {
    const h = harness([event(1)]);
    h.access.canView = false;

    await Promise.all([h.relay.onRunNotify(RUN), h.relay.onRunNotify('run-2'), h.relay.catchUp('run-3')]);

    expect(h.onAccessLost).toHaveBeenCalledTimes(1);
  });

  it('stays closed if access comes back', async () => {
    const h = harness([event(1)]);
    h.access.canView = false;
    await h.relay.onRunNotify(RUN);

    h.access.canView = true;
    await h.relay.onRunNotify(RUN);

    expect(h.sent).toEqual([]);
  });

  it("relays a run's last event when one access check throws", async () => {
    const canView = vi.fn(async () => true).mockRejectedValueOnce(new Error('db down'));
    const h = harness([event(1, 'done')], { canView });

    await h.relay.onRunNotify(RUN);

    expect(h.relayedSeqs()).toEqual([1]);
  });

  it('keeps run_started and the event when the run-message lookup throws once', async () => {
    const getRunMessage = vi
      .fn(async () => ({ content: 'hi', senderEmail: 'a@example.com' }))
      .mockRejectedValueOnce(new Error('db down'));
    const h = harness([event(1)], { getRunMessage });

    await h.relay.onRunNotify(RUN);

    expect(h.sent.map((e) => e.type)).toEqual(['run_started', 'run_event']);
  });

  it('rejects when the retried relay throws again', async () => {
    const h = harness([event(1)], {
      fetchEventsAfter: async () => {
        throw new Error('db down');
      },
    });

    await expect(h.relay.onRunNotify(RUN)).rejects.toThrow('db down');
  });

  it('sends nothing to a client denied before catch-up', async () => {
    const h = harness([event(1)]);
    h.access.canView = false;

    await h.relay.catchUp(RUN);

    expect(h.sent).toEqual([]);
  });
});

describe('createSessionRunRelay resync', () => {
  /** Like harness(), but each run has its own events. */
  function multiRun(events: Record<string, RelayedRunEvent[]>) {
    return harness([], {
      fetchEventsAfter: async (runId, afterSeq) => {
        await yieldTicks(1);
        return (events[runId] ?? []).filter((r) => r.seq > afterSeq);
      },
    });
  }
  const relayed = (sent: Record<string, unknown>[]) =>
    sent.filter((e) => e.type !== 'run_started').map((e) => `${e.runId}:${e.seq}`);

  it("sends a followed run's missed events, its done included, and nothing the client has", async () => {
    const events = { [RUN]: [event(1), event(2)] };
    const h = multiRun(events);
    await h.relay.onRunNotify(RUN);

    // Notifies for these were lost while pg_notify was down.
    events[RUN].push(event(3), event(4, 'done'));
    await h.relay.resync([]);

    expect(relayed(h.sent)).toEqual([`${RUN}:1`, `${RUN}:2`, `${RUN}:3`, `${RUN}:4`]);
    expect(h.runStartedCount()).toBe(1);
  });

  it('catches up a run caught up at connect that has emitted nothing since, though the caller no longer lists it', async () => {
    const events: Record<string, RelayedRunEvent[]> = { [RUN]: [] };
    const h = multiRun(events);
    await h.relay.catchUp(RUN);

    events[RUN].push(event(1, 'done'));
    await h.relay.resync([]);

    expect(relayed(h.sent)).toEqual([`${RUN}:1`]);
    expect(h.runStartedCount()).toBe(1);
  });

  it('announces and replays a run that started and finished during the outage', async () => {
    const h = multiRun({ 'run-2': [event(1), event(2, 'done')] });

    await h.relay.resync(['run-2']);

    expect(h.sent.map((e) => e.type)).toEqual(['run_started', 'run_event', 'run_event']);
    expect(relayed(h.sent)).toEqual(['run-2:1', 'run-2:2']);
  });

  it('does not replay a run whose done the client already has', async () => {
    const h = multiRun({ [RUN]: [event(1), event(2, 'done')] });
    await h.relay.onRunNotify(RUN);
    h.sent.length = 0;

    await h.relay.resync([RUN]);

    expect(h.sent).toEqual([]);
  });

  it('replays a run once when its done arrives in a notify queued ahead of the resync', async () => {
    const h = multiRun({ [RUN]: [event(1), event(2, 'done')] });

    await Promise.all([h.relay.onRunNotify(RUN), h.relay.resync([RUN])]);

    expect(relayed(h.sent)).toEqual([`${RUN}:1`, `${RUN}:2`]);
    expect(h.runStartedCount()).toBe(1);
  });

  it('sends nothing for a notify that arrives after done', async () => {
    const h = multiRun({ [RUN]: [event(1), event(2, 'done')] });
    await h.relay.onRunNotify(RUN);
    h.sent.length = 0;

    await h.relay.onRunNotify(RUN);

    expect(h.sent).toEqual([]);
  });

  it("relays one run's events at a time, followed runs first", async () => {
    const events = { [RUN]: [event(1)], 'run-2': [event(1), event(2)] };
    const h = multiRun(events);
    await h.relay.onRunNotify(RUN);
    events[RUN].push(event(2, 'done'));

    await h.relay.resync(['run-2', RUN]);

    expect(relayed(h.sent)).toEqual([`${RUN}:1`, `${RUN}:2`, 'run-2:1', 'run-2:2']);
  });

  it('relays nothing once the client may no longer view the session', async () => {
    const h = multiRun({ 'run-2': [event(1)] });
    h.access.canView = false;

    await h.relay.resync(['run-2']);

    expect(h.sent).toEqual([]);
    expect(h.onAccessLost).toHaveBeenCalledTimes(1);
  });
});

describe('cachedCheck', () => {
  function fakeCheck(answers: boolean[]) {
    let t = 0;
    const check = vi.fn(async () => answers.shift() ?? false);
    return { check, now: () => t, advance: (ms: number) => void (t += ms) };
  }

  it('reuses an answer until the ttl has passed', async () => {
    const c = fakeCheck([true, false]);
    const cached = cachedCheck(c.check, 30_000, { now: c.now });

    expect(await cached()).toBe(true);
    c.advance(29_999);
    expect(await cached()).toBe(true);
    expect(c.check).toHaveBeenCalledTimes(1);

    c.advance(1);
    expect(await cached()).toBe(false);
    expect(c.check).toHaveBeenCalledTimes(2);
  });

  it('reuses a seeded answer until the ttl has passed', async () => {
    const c = fakeCheck([false]);
    const cached = cachedCheck(c.check, 30_000, { now: c.now, seed: true });

    c.advance(29_999);
    expect(await cached()).toBe(true);
    expect(c.check).not.toHaveBeenCalled();

    c.advance(1);
    expect(await cached()).toBe(false);
    expect(c.check).toHaveBeenCalledTimes(1);
  });

  it('asks again after a check that threw', async () => {
    const c = fakeCheck([]);
    c.check.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(true);
    const cached = cachedCheck(c.check, 30_000, { now: c.now });

    await expect(cached()).rejects.toThrow('db down');
    expect(await cached()).toBe(true);
    expect(c.check).toHaveBeenCalledTimes(2);
  });
});
