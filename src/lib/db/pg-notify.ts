import { AsyncResource } from 'node:async_hooks';
import pg from 'pg';
import { resolveDbConnectionConfig } from './connection-config';
import { rlsMode } from './org-context';

type EventCallback = (seq: number) => void;
type SessionEventCallback = (runId: string, seq: number) => void;
type NotificationCallback = (notifId: string) => void;
type OrgConfigCallback = (version: number) => void;
type ProfileAccessCallback = () => void;
type SessionPresenceCallback = (payload: string) => void;
type PaperEventCallback = (event: PaperEvent) => void;
type ResyncCallback = () => void;

/**
 * What changed on a paper (src/lib/paper/sync.ts). `update`: Yjs updates up to
 * `seq` are in paper_updates; `awareness` carries a client's cursor state
 * inline (a few hundred bytes, well under NOTIFY's 8000); `comments` and
 * `meta` are content-free nudges to re-read.
 */
export interface PaperEvent {
  paperId: string;
  kind: 'update' | 'awareness' | 'comments' | 'meta';
  seq?: number;
  clientId?: string;
  awareness?: string;
}

/**
 * Unsubscribes. `ready` resolves once the channel is LISTENed (at once while it
 * already is), or once connecting failed, since `onResync` then follows the
 * reconnect. A catch-up read must wait for it: a NOTIFY sent before the LISTEN
 * is lost with nothing to say so.
 */
export type Subscription = (() => void) & { ready: Promise<void> };

const runSubscribers = new Map<string, Set<EventCallback>>();
const sessionSubscribers = new Map<string, Set<SessionEventCallback>>();
const userNotificationSubscribers = new Map<string, Set<NotificationCallback>>();
const orgConfigSubscribers = new Set<OrgConfigCallback>();
const profileAccessSubscribers = new Set<ProfileAccessCallback>();
const sessionPresenceSubscribers = new Set<SessionPresenceCallback>();
const paperSubscribers = new Map<string, Set<PaperEventCallback>>();
/** Session and notification streams' catch-up hooks; each lives as long as its subscription. */
const resyncSubscribers = new Set<ResyncCallback>();
let listenClient: pg.Client | null = null;
/** The connect in progress; settles once it is up or has failed. */
let connecting: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** Failed or lost connections in a row; sets the next retry's delay. */
let failures = 0;
/** NOTIFYs may have been missed since the last connection came up: resync on the next one. */
let missedNotifies = false;
/** The next heartbeat on listenClient (sendHeartbeat). */
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
// Bounds each LISTEN (pg clears the connect timer at readyForQuery). Shorter
// than the app pool's 65s: a LISTEN answers in milliseconds, and every new
// session and notification stream waits on `ready` for its first read.
const LISTEN_TIMEOUT_MS = 10_000;
/**
 * Idle time before the OS probes the LISTEN socket. pg's default of 0 keeps the
 * OS default (7200 s on Linux), and after the LISTENs nothing is sent on this
 * connection, so a socket that died silently would look healthy for hours.
 */
const KEEPALIVE_IDLE_MS = 30_000;
/**
 * The idle LISTEN connection is sent `SELECT 1` this often, and a reply that
 * takes longer than the timeout counts as a lost connection. TCP
 * keepalive alone notices a socket that died silently (a NAT or load balancer
 * dropped it) only after the OS's probes, which Node can't tune: about 12
 * minutes on Linux, every NOTIFY meanwhile lost. With the heartbeat, a dead
 * LISTEN is noticed within interval + timeout (40 s), then reconnected and
 * resynced like any lost connection.
 */
const HEARTBEAT = { intervalMs: 30_000, timeoutMs: 10_000 };
let heartbeat = HEARTBEAT;

/** Channel a saved org config version is announced on; payload is the version number. */
export const ORG_CONFIG_CHANNEL = 'org_config';

/** Channel a change to any profile's role or disabled state is announced on; no payload. */
export const PROFILE_ACCESS_CHANNEL = 'profile_access';

/** Channel session presence heartbeats are shared between replicas on (src/lib/sessions/presence.ts). */
export const SESSION_PRESENCE_CHANNEL = 'session_presence';

/** Channel paper edits, cursors and comment nudges are shared between replicas on; payload is a JSON PaperEvent. */
export const PAPER_EVENTS_CHANNEL = 'paper_events';

/**
 * Unit tests must never open the LISTEN connection: it is a real connection to
 * Postgres, so a test that reaches it connects to whatever is on localhost, or
 * logs a connect failure depending on timing. Under vitest every subscribe
 * throws, before registering anything, so the test that reached it fails
 * instead. The eval harness, which runs the app against a real database, opts
 * back in (evals/harness/setup-env.ts).
 */
/**
 * Under DB_RLS=enforce a callback runs in its subscriber's async context, so
 * its queries carry the subscriber's org (src/lib/db/org-context.ts) rather
 * than that of whichever request happened to open the shared LISTEN client.
 * Off leaves callbacks as they were.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function inSubscriberContext<F extends (...args: any[]) => void>(callback: F): F {
  return rlsMode() === 'enforce' ? (AsyncResource.bind(callback) as unknown as F) : callback;
}

function assertListenAllowed(): void {
  if (process.env.VITEST && process.env.PG_NOTIFY_IN_VITEST !== '1') {
    throw new Error(
      '[pg-notify] unit tests must not open the LISTEN connection: mock @/lib/db/pg-notify, or the module that subscribes (e.g. @/lib/org-config/current)',
    );
  }
}

/**
 * Retries the LISTEN connection while anyone is subscribed, with capped
 * exponential backoff and jitter so replicas that lost the database together
 * don't reconnect in step. At most one retry is pending.
 */
function scheduleRetry(): void {
  if (retryTimer || !hasSubscribers()) return;
  const cap = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
  const delay = Math.round(cap / 2 + Math.random() * (cap / 2));
  failures++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void ensureListening();
  }, delay);
  retryTimer.unref();
}

/**
 * Tells the subscribers whose state is derived from NOTIFYs that some may have
 * been missed while the connection was down. The caches drop their entries;
 * session and notification streams re-read what their clients need.
 */
function resync(): void {
  for (const cb of orgConfigSubscribers) cb(NaN);
  for (const cb of profileAccessSubscribers) cb();
  for (const cb of resyncSubscribers) cb();
}

function endQuietly(client: pg.Client): void {
  client.end().catch(() => {});
}

/**
 * The first 'error', 'end' or failed heartbeat of the current client: it is
 * dropped and retried, and the reconnect resyncs. pg can emit more than one
 * event for a dead connection; a stale client's are ignored.
 */
function lost(client: pg.Client, err?: Error): void {
  if (listenClient !== client) return;
  console.error('[pg-notify] Connection lost:', err?.message ?? 'ended');
  listenClient = null;
  stopHeartbeat();
  missedNotifies = true;
  endQuietly(client);
  scheduleRetry();
}

function scheduleHeartbeat(client: pg.Client): void {
  stopHeartbeat();
  heartbeatTimer = setTimeout(() => {
    heartbeatTimer = null;
    void sendHeartbeat(client);
  }, heartbeat.intervalMs);
  heartbeatTimer.unref();
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/**
 * One heartbeat, then the next once it is answered. pg's per-query timeout
 * only stops waiting for the reply ("Query read timeout"); lost() ends the
 * client.
 */
async function sendHeartbeat(client: pg.Client): Promise<void> {
  if (listenClient !== client) return;
  try {
    // pg reads a per-query query_timeout (client.js); @types/pg's QueryConfig doesn't declare it.
    const ping: pg.QueryConfig & { query_timeout: number } = { text: 'SELECT 1', query_timeout: heartbeat.timeoutMs };
    await client.query(ping);
  } catch (err) {
    lost(client, err instanceof Error ? err : new Error(String(err)));
    return;
  }
  if (listenClient === client) scheduleHeartbeat(client);
}

// A pending retry also counts as listening: callers (keepListening on every
// presence heartbeat, a new subscribe) don't cut the backoff short, and the
// reconnect after it resyncs (missedNotifies).
function ensureListening(): Promise<void> {
  if (listenClient || retryTimer) return Promise.resolve();
  if (connecting) return connecting;
  let settled!: () => void;
  // Returned as is: a connect that fails synchronously has already cleared `connecting`.
  const attempt = new Promise<void>((resolve) => (settled = resolve));
  connecting = attempt;
  void connect(settled);
  return attempt;
}

async function connect(settled: () => void): Promise<void> {
  let client: pg.Client | undefined;
  try {
    client = openClient();
    await client.connect();
    await client.query('LISTEN run_events');
    await client.query('LISTEN session_events');
    await client.query('LISTEN user_notifications');
    await client.query(`LISTEN ${ORG_CONFIG_CHANNEL}`);
    await client.query(`LISTEN ${PROFILE_ACCESS_CHANNEL}`);
    await client.query(`LISTEN ${SESSION_PRESENCE_CHANNEL}`);
    await client.query(`LISTEN ${PAPER_EVENTS_CHANNEL}`);

    client.on('notification', (msg) => {
      if (msg.channel === 'run_events' && msg.payload) {
        // payload format: "runId:seq"
        const colonIdx = msg.payload.indexOf(':');
        if (colonIdx === -1) return;
        const runId = msg.payload.slice(0, colonIdx);
        const seq = parseInt(msg.payload.slice(colonIdx + 1), 10);
        const callbacks = runSubscribers.get(runId);
        if (callbacks) {
          for (const cb of callbacks) {
            cb(seq);
          }
        }
      } else if (msg.channel === 'session_events' && msg.payload) {
        // payload format: "sessionId:runId:seq"
        const parts = msg.payload.split(':');
        if (parts.length < 3) return;
        const sessionId = parts[0];
        const runId = parts[1];
        const seq = parseInt(parts[2], 10);
        const callbacks = sessionSubscribers.get(sessionId);
        if (callbacks) {
          for (const cb of callbacks) {
            cb(runId, seq);
          }
        }
      } else if (msg.channel === 'user_notifications' && msg.payload) {
        // payload format: "userId:notifId"
        const colonIdx = msg.payload.indexOf(':');
        if (colonIdx === -1) return;
        const userId = msg.payload.slice(0, colonIdx);
        const notifId = msg.payload.slice(colonIdx + 1);
        const callbacks = userNotificationSubscribers.get(userId);
        if (callbacks) {
          for (const cb of callbacks) {
            cb(notifId);
          }
        }
      } else if (msg.channel === ORG_CONFIG_CHANNEL) {
        // payload format: "version"
        const version = parseInt(msg.payload ?? '', 10);
        for (const cb of orgConfigSubscribers) {
          cb(version);
        }
      } else if (msg.channel === PROFILE_ACCESS_CHANNEL) {
        for (const cb of profileAccessSubscribers) {
          cb();
        }
      } else if (msg.channel === SESSION_PRESENCE_CHANNEL && msg.payload) {
        for (const cb of sessionPresenceSubscribers) {
          cb(msg.payload);
        }
      } else if (msg.channel === PAPER_EVENTS_CHANNEL && msg.payload) {
        let event: PaperEvent;
        try {
          event = JSON.parse(msg.payload) as PaperEvent;
        } catch {
          return;
        }
        const callbacks = typeof event?.paperId === 'string' ? paperSubscribers.get(event.paperId) : undefined;
        if (callbacks) {
          for (const cb of callbacks) {
            cb(event);
          }
        }
      }
    });

    connecting = null;
    failures = 0;
    // Everyone unsubscribed while this connected.
    if (!hasSubscribers()) {
      endQuietly(client);
    } else {
      listenClient = client;
      scheduleHeartbeat(client);
      if (missedNotifies) {
        missedNotifies = false;
        resync();
      }
    }
  } catch (err) {
    connecting = null;
    console.error('[pg-notify] Failed to connect:', err);
    missedNotifies = true;
    if (client) endQuietly(client);
    scheduleRetry();
  }
  settled();
}

function openClient(): pg.Client {
  // A connect or LISTEN that hangs would hold `connecting`, and with it every
  // retry and every stream's `ready`; a timeout fails into the catch above.
  // keepAlive lets the OS notice a socket that died silently once it's up, a
  // backstop to the heartbeat. The name makes the listener findable in
  // pg_stat_activity (a URL's own wins).
  const client = new pg.Client({
    ...resolveDbConnectionConfig(),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: LISTEN_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_IDLE_MS,
    application_name: 'query-pg-notify',
  });
  // Registered before connecting: an 'error' with no listener crashes the
  // process. One during setup fails the pending query instead, and the catch
  // above retries.
  client.on('error', (err) => lost(client, err));
  client.on('end', () => lost(client));
  return client;
}

/** The LISTEN connection's backend pid, or null while it is down. For pg-notify.db.test.ts. */
export function listenBackendPid(): number | null {
  // pg sets processID at connect; @types/pg doesn't declare it.
  return (listenClient as (pg.Client & { processID: number | null }) | null)?.processID ?? null;
}

/** For pg-notify.db.test.ts: a heartbeat short enough to notice a silent loss in seconds. */
export const pgNotifyForTests = {
  setHeartbeat(timing: { intervalMs: number; timeoutMs: number } = HEARTBEAT): void {
    heartbeat = timing;
  },
};

function hasSubscribers(): boolean {
  return (
    runSubscribers.size > 0 ||
    sessionSubscribers.size > 0 ||
    userNotificationSubscribers.size > 0 ||
    orgConfigSubscribers.size > 0 ||
    profileAccessSubscribers.size > 0 ||
    sessionPresenceSubscribers.size > 0 ||
    paperSubscribers.size > 0
  );
}

/**
 * Reopens the LISTEN connection if it is down, anyone is subscribed and no
 * retry is already pending. A no-op while it is up. A lost connection is
 * retried on its own; this only covers a caller that wants to be sure.
 */
export function keepListening(): void {
  if (hasSubscribers()) void ensureListening();
}

function cleanup(): void {
  if (hasSubscribers()) return;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  failures = 0;
  stopHeartbeat();
  if (listenClient) {
    const client = listenClient;
    listenClient = null;
    client.end().catch((err) => {
      console.error('[pg-notify] Error closing client:', err.message);
    });
  }
}

export function subscribeToRunEvents(
  runId: string,
  subscriber: EventCallback,
): () => void {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  let callbacks = runSubscribers.get(runId);
  if (!callbacks) {
    callbacks = new Set();
    runSubscribers.set(runId, callbacks);
  }
  callbacks.add(callback);

  ensureListening();

  return () => {
    const cbs = runSubscribers.get(runId);
    if (cbs) {
      cbs.delete(callback);
      if (cbs.size === 0) {
        runSubscribers.delete(runId);
      }
    }
    cleanup();
  };
}

/**
 * Best-effort, like subscribeToOrgConfigChanges: `onResync` is called once the
 * connection is back after an outage, since events sent meanwhile are lost.
 */
export function subscribeToSessionEvents(
  sessionId: string,
  subscriber: SessionEventCallback,
  onResync?: ResyncCallback,
): Subscription {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  let callbacks = sessionSubscribers.get(sessionId);
  if (!callbacks) {
    callbacks = new Set();
    sessionSubscribers.set(sessionId, callbacks);
  }
  callbacks.add(callback);
  const resyncCallback = onResync && inSubscriberContext(onResync);
  if (resyncCallback) resyncSubscribers.add(resyncCallback);

  const ready = ensureListening();

  const unsubscribe = () => {
    if (resyncCallback) resyncSubscribers.delete(resyncCallback);
    const cbs = sessionSubscribers.get(sessionId);
    if (cbs) {
      cbs.delete(callback);
      if (cbs.size === 0) {
        sessionSubscribers.delete(sessionId);
      }
    }
    cleanup();
  };
  return Object.assign(unsubscribe, { ready });
}

/** Best-effort, with `onResync` after an outage and `ready`, like subscribeToSessionEvents. */
export function subscribeToUserNotifications(
  userId: string,
  subscriber: NotificationCallback,
  onResync?: ResyncCallback,
): Subscription {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  let callbacks = userNotificationSubscribers.get(userId);
  if (!callbacks) {
    callbacks = new Set();
    userNotificationSubscribers.set(userId, callbacks);
  }
  callbacks.add(callback);
  const resyncCallback = onResync && inSubscriberContext(onResync);
  if (resyncCallback) resyncSubscribers.add(resyncCallback);

  const ready = ensureListening();

  const unsubscribe = () => {
    if (resyncCallback) resyncSubscribers.delete(resyncCallback);
    const cbs = userNotificationSubscribers.get(userId);
    if (cbs) {
      cbs.delete(callback);
      if (cbs.size === 0) {
        userNotificationSubscribers.delete(userId);
      }
    }
    cleanup();
  };
  return Object.assign(unsubscribe, { ready });
}

/**
 * Called with the new version number whenever an org config version is saved
 * by any process (the NOTIFY is sent inside the saving transaction, so it
 * arrives only after commit). Delivery is best-effort: one sent while the
 * listen connection is down is lost, so the subscriber is also called, with
 * NaN, once the connection is back after an outage.
 */
export function subscribeToOrgConfigChanges(subscriber: OrgConfigCallback): () => void {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  orgConfigSubscribers.add(callback);

  ensureListening();

  return () => {
    orgConfigSubscribers.delete(callback);
    cleanup();
  };
}

/**
 * Called whenever any process changes a profile's role or disabled state (the
 * NOTIFY is sent inside the changing transaction, so it arrives only after
 * commit). Best-effort, like subscribeToOrgConfigChanges, and likewise also
 * called once the connection is back after an outage.
 */
export function subscribeToProfileAccessChanges(subscriber: ProfileAccessCallback): () => void {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  profileAccessSubscribers.add(callback);

  ensureListening();

  return () => {
    profileAccessSubscribers.delete(callback);
    cleanup();
  };
}

/** Best-effort, with `onResync` after an outage and `ready`, like subscribeToSessionEvents. */
export function subscribeToPaperEvents(
  paperId: string,
  subscriber: PaperEventCallback,
  onResync?: ResyncCallback,
): Subscription {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  let callbacks = paperSubscribers.get(paperId);
  if (!callbacks) {
    callbacks = new Set();
    paperSubscribers.set(paperId, callbacks);
  }
  callbacks.add(callback);
  const resyncCallback = onResync && inSubscriberContext(onResync);
  if (resyncCallback) resyncSubscribers.add(resyncCallback);

  const ready = ensureListening();

  const unsubscribe = () => {
    if (resyncCallback) resyncSubscribers.delete(resyncCallback);
    const cbs = paperSubscribers.get(paperId);
    if (cbs) {
      cbs.delete(callback);
      if (cbs.size === 0) paperSubscribers.delete(paperId);
    }
    cleanup();
  };
  return Object.assign(unsubscribe, { ready });
}

/**
 * Called with the raw payload of every session presence message, from any
 * process; the subscriber parses it. Best-effort, like
 * subscribeToOrgConfigChanges: presence heals on the next heartbeat.
 */
export function subscribeToSessionPresence(subscriber: SessionPresenceCallback): () => void {
  assertListenAllowed();
  const callback = inSubscriberContext(subscriber);
  sessionPresenceSubscribers.add(callback);

  ensureListening();

  return () => {
    sessionPresenceSubscribers.delete(callback);
    cleanup();
  };
}
