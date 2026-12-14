import type { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

/**
 * The guard that keeps unit tests off the LISTEN connection: under vitest a
 * subscribe throws before any client is created, unless the eval harness opted
 * in. pg is mocked, so the opted-in case opens nothing either. Then the
 * connection's lifecycle: retried with backoff while anyone is
 * subscribed, one client at a time, every channel LISTENed again on reconnect.
 */

interface FakeClient extends EventEmitter {
  config: { query_timeout?: number; keepAlive?: boolean; keepAliveInitialDelayMillis?: number };
  // A string, or a config object (the heartbeat's own query_timeout).
  query: Mock<(sql: string | { text: string; query_timeout?: number }) => Promise<object>>;
  end: Mock<() => Promise<void>>;
}

const connect = vi.hoisted(() => vi.fn(async () => {}));
const clients = vi.hoisted(() => [] as FakeClient[]);
vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  class Client extends EventEmitter {
    connect = connect;
    query = vi.fn(async () => ({}));
    // Like pg: ending a client emits 'end'.
    end = vi.fn(async () => {
      this.emit('end');
    });
    constructor(public config: object) {
      super();
      clients.push(this as unknown as FakeClient);
    }
  }
  return { default: { Client } };
});

const GUARD = /unit tests must not open the LISTEN connection/;
const CHANNELS = ['run_events', 'session_events', 'user_notifications', 'org_config', 'profile_access', 'session_presence', 'paper_events'];
/** The longest first retry delay (jitter only shortens it). */
const FIRST_RETRY_MS = 1000;

// pg-notify keeps its connection in module state, so each test gets a fresh
// copy: a connection one test opened can't decide whether the next one connects.
let pgNotify: typeof import('./pg-notify');
let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  clients.length = 0;
  connect.mockReset();
  connect.mockImplementation(async () => {});
  vi.resetModules();
  pgNotify = await import('./pg-notify');
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Lets every pending connect and LISTEN settle. Only timers are faked, so setImmediate runs after them. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('pg-notify under vitest', () => {
  it('refuses a subscription without opening a connection', () => {
    vi.stubEnv('PG_NOTIFY_IN_VITEST', undefined);
    expect(() => pgNotify.subscribeToOrgConfigChanges(() => {})).toThrow(GUARD);
    expect(clients).toHaveLength(0);
  });

  it('connects when the eval harness opted in, and LISTENs on every channel', async () => {
    vi.stubEnv('PG_NOTIFY_IN_VITEST', '1');
    const unsubscribe = pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(clients[0].query.mock.calls.map(([sql]) => sql)).toEqual(CHANNELS.map((c) => `LISTEN ${c}`));
    unsubscribe();
  });

  it('closes the connection when the last subscriber unsubscribes', async () => {
    vi.stubEnv('PG_NOTIFY_IN_VITEST', '1');
    const unsubscribe = pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    unsubscribe();
    expect(clients[0].end).toHaveBeenCalledTimes(1);
  });

  it('keepListening opens nothing without subscribers', () => {
    pgNotify.keepListening();
    expect(clients).toHaveLength(0);
  });
});

describe('pg-notify reconnecting', () => {
  beforeEach(() => {
    vi.stubEnv('PG_NOTIFY_IN_VITEST', '1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  /** Advances the fake clock, then lets whatever the timers started settle. */
  async function advance(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  }

  it('keeps retrying a failing connect, each delay twice the last, up to 30s', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1); // no jitter: the full delay
    connect.mockRejectedValue(new Error('db down'));
    pgNotify.subscribeToProfileAccessChanges(() => {});
    await settle();
    expect(clients).toHaveLength(1);

    for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]) {
      const before = clients.length;
      await advance(delay - 1);
      expect(clients).toHaveLength(before);
      await advance(1);
      expect(clients).toHaveLength(before + 1);
    }
    // Every failed client is closed, not left half-open.
    for (const client of clients) expect(client.end).toHaveBeenCalled();
  });

  it('jitters each delay down to half of it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    connect.mockRejectedValue(new Error('db down'));
    pgNotify.subscribeToProfileAccessChanges(() => {});
    await settle();
    await advance(500);
    expect(clients).toHaveLength(2);
    await advance(1000);
    expect(clients).toHaveLength(3);
  });

  it('reconnects a lost connection, LISTENs on every channel again, and starts over from the shortest delay', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const heard: string[] = [];
    pgNotify.subscribeToSessionPresence((payload) => heard.push(payload));
    await settle();

    clients[0].emit('error', new Error('terminating connection due to administrator command'));
    connect.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
    await advance(1000 + 2000 + 4000);
    expect(clients).toHaveLength(4);
    expect(clients[3].query.mock.calls.map(([sql]) => sql)).toEqual(CHANNELS.map((c) => `LISTEN ${c}`));

    clients[3].emit('notification', { channel: 'session_presence', payload: 'hello' });
    expect(heard).toEqual(['hello']);

    // Up again, so the next loss is retried after the first delay again.
    clients[3].emit('error', new Error('gone again'));
    await advance(1000);
    expect(clients).toHaveLength(5);
  });

  it('tells the caches to drop what they hold once a lost connection is back, not on the first connect', async () => {
    const orgConfig = vi.fn();
    const profileAccess = vi.fn();
    const runEvents = vi.fn();
    pgNotify.subscribeToOrgConfigChanges(orgConfig);
    pgNotify.subscribeToProfileAccessChanges(profileAccess);
    pgNotify.subscribeToRunEvents('run-1', runEvents);
    await settle();
    expect(orgConfig).not.toHaveBeenCalled();
    expect(profileAccess).not.toHaveBeenCalled();

    clients[0].emit('error', new Error('lost'));
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    expect(orgConfig).toHaveBeenCalledTimes(1);
    expect(orgConfig).toHaveBeenCalledWith(NaN);
    expect(profileAccess).toHaveBeenCalledTimes(1);
    expect(runEvents).not.toHaveBeenCalled();
  });

  it('tells session and notification streams to catch up once a lost connection is back', async () => {
    const sessionEvents = vi.fn();
    const sessionResync = vi.fn();
    const notifications = vi.fn();
    const notificationResync = vi.fn();
    pgNotify.subscribeToSessionEvents('s1', sessionEvents, sessionResync);
    pgNotify.subscribeToUserNotifications('u1', notifications, notificationResync);
    // A subscriber without a hook is fine, and its callback isn't misused as one.
    const plainSession = vi.fn();
    pgNotify.subscribeToSessionEvents('s1', plainSession);
    await settle();
    expect(sessionResync).not.toHaveBeenCalled();
    expect(notificationResync).not.toHaveBeenCalled();

    clients[0].emit('error', new Error('lost'));
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    expect(sessionResync).toHaveBeenCalledTimes(1);
    expect(notificationResync).toHaveBeenCalledTimes(1);
    expect(sessionEvents).not.toHaveBeenCalled();
    expect(notifications).not.toHaveBeenCalled();
    expect(plainSession).not.toHaveBeenCalled();
  });

  /** Holds the given LISTEN on `client` until released. */
  function holdListen(client: FakeClient, channel: string) {
    let release!: () => void;
    const held = new Promise<object>((resolve) => (release = () => resolve({})));
    client.query.mockImplementation(async (sql) => (sql === `LISTEN ${channel}` ? held : {}));
    return release;
  }

  /** Whether `promise` has settled, after the microtasks already queued run. */
  async function isSettled(promise: Promise<unknown>) {
    let settled = false;
    void promise.then(() => (settled = true));
    await settle();
    return settled;
  }

  it.each([
    ['notification', 'user_notifications', () => pgNotify.subscribeToUserNotifications('u1', () => {}, () => {})],
    ['session', 'session_events', () => pgNotify.subscribeToSessionEvents('s1', () => {}, () => {})],
  ])('on a cold connection, a %s subscription is ready only once its channel is LISTENed', async (_name, channel, subscribe) => {
    const { ready } = subscribe();
    const release = holdListen(clients[0], channel);
    // Someone else's connect in flight doesn't make a later subscriber ready either.
    const { ready: second } = pgNotify.subscribeToUserNotifications('u2', () => {});
    expect(await isSettled(ready)).toBe(false);
    expect(await isSettled(second)).toBe(false);

    release();
    expect(await isSettled(ready)).toBe(true);
    expect(await isSettled(second)).toBe(true);
    expect(clients).toHaveLength(1);
    expect(clients[0].query.mock.calls.map(([sql]) => sql)).toEqual(CHANNELS.map((c) => `LISTEN ${c}`));
  });

  it('on a warm connection, a subscription is ready at once, opening nothing', async () => {
    pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    const order: string[] = [];
    const { ready } = pgNotify.subscribeToUserNotifications('u1', () => {});
    const readyFirst = ready.then(() => order.push('ready'));
    await Promise.resolve().then(() => order.push('next microtask'));
    await readyFirst;
    expect(order).toEqual(['ready', 'next microtask']);
    expect(clients).toHaveLength(1);
    expect(clients[0].query).toHaveBeenCalledTimes(CHANNELS.length);
  });

  it('makes a subscription ready when connecting fails, and has it catch up on the reconnect', async () => {
    connect.mockRejectedValueOnce(new Error('db down'));
    const onResync = vi.fn();
    const { ready } = pgNotify.subscribeToSessionEvents('s1', () => {}, onResync);
    expect(await isSettled(ready)).toBe(true);
    expect(onResync).not.toHaveBeenCalled();
    // And while the retry is pending.
    expect(await isSettled(pgNotify.subscribeToUserNotifications('u1', () => {}).ready)).toBe(true);
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('gives up on a LISTEN that never answers, retries, and makes the subscription ready', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const onResync = vi.fn();
    const { ready } = pgNotify.subscribeToSessionEvents('s1', () => {}, onResync);
    const silent = clients[0];
    // A socket that died silently: no reply and no error, so only pg's
    // query_timeout (modelled here as pg runs it) ends the wait.
    silent.query.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          if (silent.config.query_timeout) setTimeout(() => reject(new Error('Query read timeout')), silent.config.query_timeout);
        }),
    );
    expect(silent.config.keepAlive).toBe(true);
    expect(await isSettled(ready)).toBe(false);

    await advance(10_000);
    expect(await isSettled(ready)).toBe(true);
    expect(silent.end).toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith('[pg-notify] Failed to connect:', expect.any(Error));
    expect(onResync).not.toHaveBeenCalled();

    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1].query.mock.calls.map(([sql]) => sql)).toEqual(CHANNELS.map((c) => `LISTEN ${c}`));
    // The stream does its read on the reconnect, which it can trust.
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('probes an idle LISTEN socket after 30 s, not the OS default of hours', () => {
    pgNotify.subscribeToSessionEvents('s1', () => {});
    expect(clients[0].config).toMatchObject({ keepAlive: true, keepAliveInitialDelayMillis: 30_000 });
  });

  it('stops telling a stream to catch up once it unsubscribed', async () => {
    const kept = vi.fn();
    const gone = vi.fn();
    pgNotify.subscribeToSessionEvents('s1', () => {}, kept);
    const unsubscribe = pgNotify.subscribeToUserNotifications('u1', () => {}, gone);
    await settle();
    unsubscribe();

    clients[0].emit('error', new Error('lost'));
    await advance(FIRST_RETRY_MS);
    expect(kept).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
  });

  it('tells the caches after a first connect that failed, too', async () => {
    const profileAccess = vi.fn();
    connect.mockRejectedValueOnce(new Error('db down'));
    pgNotify.subscribeToProfileAccessChanges(profileAccess);
    await settle();
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    expect(profileAccess).toHaveBeenCalledTimes(1);
  });

  it('stops retrying once the last subscriber is gone', async () => {
    connect.mockRejectedValue(new Error('db down'));
    const unsubscribe = pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    unsubscribe();
    await advance(10 * FIRST_RETRY_MS);
    expect(clients).toHaveLength(1);
  });

  it('does not retry a lost connection with no one subscribed', async () => {
    const unsubscribe = pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    const first = clients[0];
    unsubscribe();
    first.emit('error', new Error('lost'));
    await advance(10 * FIRST_RETRY_MS);
    expect(clients).toHaveLength(1);
  });

  it('closes a connection that comes up after everyone unsubscribed', async () => {
    const unsubscribe = pgNotify.subscribeToOrgConfigChanges(() => {});
    unsubscribe();
    await settle();
    expect(clients).toHaveLength(1);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    // And the next subscriber gets a connection of its own.
    pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    expect(clients).toHaveLength(2);
  });

  it('opens one client at a time: repeated errors, end, subscribes and keepListening while down or connecting', async () => {
    pgNotify.subscribeToOrgConfigChanges(() => {});
    pgNotify.keepListening();
    pgNotify.subscribeToProfileAccessChanges(() => {});
    await settle();
    expect(clients).toHaveLength(1);

    // pg emits more than one 'error' for a dead connection, then 'end'.
    clients[0].emit('error', new Error('terminating connection'));
    clients[0].emit('error', new Error('Connection terminated unexpectedly'));
    clients[0].emit('end');
    pgNotify.keepListening();
    pgNotify.subscribeToSessionPresence(() => {});
    await settle();
    expect(clients).toHaveLength(1);

    let release!: () => void;
    connect.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    pgNotify.keepListening(); // while connecting
    pgNotify.subscribeToRunEvents('run-1', () => {});
    release();
    await settle();
    pgNotify.keepListening(); // while up
    await advance(10 * FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
  });

  it("ignores a stale client's late error once a new one is up", async () => {
    pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    clients[0].emit('error', new Error('lost'));
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    clients[0].emit('error', new Error('late'));
    await advance(10 * FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
  });

  /** The heartbeats `client` has been sent. */
  const heartbeats = (client: FakeClient) =>
    client.query.mock.calls.filter(([q]) => typeof q === 'object' && q.text === 'SELECT 1' && q.query_timeout === 10_000).length;

  it('sends a heartbeat on the idle LISTEN connection every 30 s, keeping one that answers', async () => {
    pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    expect(heartbeats(clients[0])).toBe(0);
    await advance(30_000 - 1);
    expect(heartbeats(clients[0])).toBe(0);
    await advance(1);
    expect(heartbeats(clients[0])).toBe(1);
    await advance(3 * 30_000);
    expect(heartbeats(clients[0])).toBe(4);
    expect(clients).toHaveLength(1);
    expect(clients[0].end).not.toHaveBeenCalled();
  });

  it('ends a LISTEN connection whose heartbeat never answers, LISTENs again within 41 s, and resyncs', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const orgConfig = vi.fn();
    const profileAccess = vi.fn();
    const sessionResync = vi.fn();
    pgNotify.subscribeToOrgConfigChanges(orgConfig);
    pgNotify.subscribeToProfileAccessChanges(profileAccess);
    pgNotify.subscribeToSessionEvents('s1', () => {}, sessionResync);
    await settle();
    // A socket that died silently: no reply, no error, no 'end'. Only the
    // heartbeat's own query_timeout (modelled here as pg runs it) ends the wait.
    const silent = clients[0];
    silent.query.mockImplementation(
      (q) =>
        new Promise((_resolve, reject) => {
          if (typeof q === 'object' && q.query_timeout) setTimeout(() => reject(new Error('Query read timeout')), q.query_timeout);
        }),
    );
    silent.end.mockImplementation(() => new Promise(() => {}));

    await advance(30_000);
    expect(heartbeats(silent)).toBe(1);
    await advance(10_000 - 1);
    expect(silent.end).not.toHaveBeenCalled();
    await advance(1);
    expect(silent.end).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('[pg-notify] Connection lost:', 'Query read timeout');
    expect(orgConfig).not.toHaveBeenCalled();

    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
    expect(clients[1].query.mock.calls.map(([sql]) => sql)).toEqual(CHANNELS.map((c) => `LISTEN ${c}`));
    expect(orgConfig).toHaveBeenCalledExactlyOnceWith(NaN);
    expect(profileAccess).toHaveBeenCalledTimes(1);
    expect(sessionResync).toHaveBeenCalledTimes(1);

    // The new connection has a heartbeat of its own; the lost one gets no more.
    await advance(30_000);
    expect(heartbeats(clients[1])).toBe(1);
    expect(heartbeats(silent)).toBe(1);
  });

  it('ends a LISTEN connection whose heartbeat fails, and reconnects', async () => {
    pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    clients[0].query.mockRejectedValue(new Error('Connection terminated unexpectedly'));
    await advance(30_000);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('[pg-notify] Connection lost:', 'Connection terminated unexpectedly');
    await advance(FIRST_RETRY_MS);
    expect(clients).toHaveLength(2);
  });

  it('stops the heartbeat once the last subscriber is gone', async () => {
    const unsubscribe = pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    unsubscribe();
    await advance(5 * 30_000);
    expect(heartbeats(clients[0])).toBe(0);
  });

  it('logs each failure', async () => {
    connect.mockRejectedValueOnce(new Error('db down'));
    pgNotify.subscribeToOrgConfigChanges(() => {});
    await settle();
    expect(consoleError).toHaveBeenCalledWith('[pg-notify] Failed to connect:', expect.any(Error));
    await advance(FIRST_RETRY_MS);
    clients[1].emit('error', new Error('lost'));
    expect(consoleError).toHaveBeenCalledWith('[pg-notify] Connection lost:', 'lost');
  });
});
