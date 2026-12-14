import snowflake from 'snowflake-sdk';
import { DecryptedCredentials } from '@/types';
import { createConnection, destroyConnection } from './connection';
import { cleanupStaleRuns } from '@/lib/agent/run-cleanup';
import { failStaleEvalRuns } from '@/lib/evals/run-store';
import { runCrossOrg } from '@/lib/db/org-context';
import { MAX_RUNTIME_MS } from '@/lib/agent/run-limits';
import { POOLED_LOGIN_TIMEOUT_MS, type QueryDeadline } from '@/lib/warehouse/deadlines';
import { QueryTimeoutError } from '@/lib/warehouse/errors';

interface CachedConnection {
  connection: snowflake.Connection;
  lastUsed: number;
  credentials: DecryptedCredentials;
}

// In-memory connection cache. Keyed by warehouseConnectionId() (resolve.ts) for
// the deployment's warehouse connection; the health check and eval harness use
// keys of their own.
const connectionCache = new Map<string, CachedConnection>();

// Connection timeout: 30 minutes of inactivity
const CONNECTION_TIMEOUT_MS = 30 * 60 * 1000;

// Cleanup interval: check every 5 minutes
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

// A connection replaced after a credential change may still be serving a run
// that resolved it at start (runs execute detached and keep that connection), so
// it is closed only after the longest a run can last, plus one cleanup tick.
const RETIRED_GRACE_MS = MAX_RUNTIME_MS + CLEANUP_INTERVAL_MS;

const retiredConnections: { sessionId: string; connection: snowflake.Connection; retiredAt: number }[] = [];

// Logins in progress, so concurrent first callers of a key share one login
// instead of each opening one and all but the last being dropped unclosed.
// A login stays here until the SDK settles it, past the callers that gave up
// on it, so an unreachable account has one login going, not one per 30s.
const connecting = new Map<string, { credentials: DecryptedCredentials; promise: Promise<snowflake.Connection> }>();

function sameCredentials(a: DecryptedCredentials, b: DecryptedCredentials): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof DecryptedCredentials>;
  return [...keys].every((key) => a[key] === b[key]);
}

/**
 * `login`, or a failure after POOLED_LOGIN_TIMEOUT_MS, or sooner at the
 * caller's deadline (a QueryTimeoutError, as its query would end) or when its
 * signal aborts. The login itself goes on for the other callers.
 */
function waitForLogin(login: Promise<snowflake.Connection>, deadline: Partial<QueryDeadline> = {}): Promise<snowflake.Connection> {
  const { timeoutMs, signal } = deadline;
  const ms = Math.max(1, Math.ceil(timeoutMs ?? POOLED_LOGIN_TIMEOUT_MS));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    const byDeadline = ms < POOLED_LOGIN_TIMEOUT_MS;
    timer = setTimeout(
      () => reject(byDeadline ? new QueryTimeoutError('timeout', ms) : new Error(`Failed to connect to Snowflake: no answer within ${POOLED_LOGIN_TIMEOUT_MS / 1000}s`)),
      byDeadline ? ms : POOLED_LOGIN_TIMEOUT_MS,
    );
    onAbort = () => reject(new QueryTimeoutError('aborted', ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([login, stopped]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort!);
  });
}

/**
 * Get an existing connection from the cache or create a new one.
 * The connection is associated with a session ID and will be reused
 * for subsequent requests in the same session, as long as it was built
 * from the same credentials. A login is waited on until `deadline` (the
 * caller's query deadline, so the login counts against it) or its signal, at
 * most POOLED_LOGIN_TIMEOUT_MS.
 */
export async function getOrCreateConnection(
  sessionId: string,
  credentials: DecryptedCredentials,
  deadline?: Partial<QueryDeadline>,
): Promise<snowflake.Connection> {
  const cached = connectionCache.get(sessionId);

  if (cached) {
    if (sameCredentials(cached.credentials, credentials)) {
      // Update last used timestamp
      cached.lastUsed = Date.now();
      return cached.connection;
    }
    // The warehouse config (or a secret it references) changed since this
    // connection logged in. Rebuild so the change applies on the next query;
    // the old login is closed once queries already on it have had time to end.
    retireCached(sessionId);
  }

  // Stopped already: start no login that nobody would wait on.
  if (deadline?.signal?.aborted) throw new QueryTimeoutError('aborted', deadline.timeoutMs ?? POOLED_LOGIN_TIMEOUT_MS);

  const inFlight = connecting.get(sessionId);
  if (inFlight && sameCredentials(inFlight.credentials, credentials)) return waitForLogin(inFlight.promise, deadline);

  // No SDK `timeout` option: it is the HTTP timeout of every request the
  // connection sends, statements included, not only the login's.
  const promise = createConnection(credentials)
    .then((connection) => {
      // Only the newest login for this key becomes the cached one. A login that
      // was superseded (other credentials asked for after it started) or whose
      // key was retired while it was in flight is retired itself, so it's
      // closed after the grace period instead of replacing a newer connection.
      if (connecting.get(sessionId)?.promise !== promise) {
        retiredConnections.push({ sessionId, connection, retiredAt: Date.now() });
        return connection;
      }
      retireCached(sessionId);
      connectionCache.set(sessionId, {
        connection,
        lastUsed: Date.now(),
        credentials,
      });
      return connection;
    })
    .finally(() => {
      if (connecting.get(sessionId)?.promise === promise) connecting.delete(sessionId);
    });
  connecting.set(sessionId, { credentials, promise });
  return waitForLogin(promise, deadline);
}

/**
 * Stop handing out the connection cached under `sessionId` and close it after
 * the same grace period as a credential change: runs that already resolved it
 * keep using it. A login still in flight for the key is retired when it lands.
 * No-op when there is neither.
 */
export function retireConnection(sessionId: string): void {
  connecting.delete(sessionId);
  retireCached(sessionId);
}

function retireCached(sessionId: string): void {
  const cached = connectionCache.get(sessionId);
  if (!cached) return;
  connectionCache.delete(sessionId);
  retiredConnections.push({ sessionId, connection: cached.connection, retiredAt: Date.now() });
}

/**
 * Check if a connection exists for the given session ID.
 */
export function hasConnection(sessionId: string): boolean {
  return connectionCache.has(sessionId);
}

/**
 * Explicitly close and remove a connection for a session.
 * Call this when a session ends or user logs out.
 */
export async function closeSessionConnection(sessionId: string): Promise<void> {
  const cached = connectionCache.get(sessionId);

  if (cached) {
    try {
      await destroyConnection(cached.connection);
    } catch (error) {
      console.error(`Error closing connection for session ${sessionId}:`, error);
    }
    connectionCache.delete(sessionId);
  }
}

/**
 * Close all cached connections.
 * Useful for graceful shutdown.
 */
export async function closeAllConnections(): Promise<void> {
  const closePromises = Array.from(connectionCache.entries()).map(
    async ([sessionId, cached]) => {
      try {
        await destroyConnection(cached.connection);
      } catch (error) {
        console.error(`Error closing connection for session ${sessionId}:`, error);
      }
    }
  );

  const retired = retiredConnections.splice(0).map(async ({ sessionId, connection }) => {
    try {
      await destroyConnection(connection);
    } catch (error) {
      console.error(`Error closing retired connection for session ${sessionId}:`, error);
    }
  });

  await Promise.allSettled([...closePromises, ...retired]);
  connectionCache.clear();
}

/**
 * Get statistics about cached connections.
 */
export function getConnectionStats(): {
  activeConnections: number;
  sessionIds: string[];
} {
  return {
    activeConnections: connectionCache.size,
    sessionIds: Array.from(connectionCache.keys()),
  };
}

// Cleanup stale connections and stale runs periodically
function cleanupStaleConnections(): void {
  const now = Date.now();

  for (const [sessionId, cached] of connectionCache) {
    if (now - cached.lastUsed > CONNECTION_TIMEOUT_MS) {
      destroyConnection(cached.connection).catch((error) => {
        console.error(`Error destroying stale connection for session ${sessionId}:`, error);
      });
      connectionCache.delete(sessionId);
    }
  }

  for (let i = retiredConnections.length - 1; i >= 0; i--) {
    const { sessionId, connection, retiredAt } = retiredConnections[i];
    if (now - retiredAt < RETIRED_GRACE_MS) continue;
    retiredConnections.splice(i, 1);
    destroyConnection(connection).catch((error) => {
      console.error(`Error destroying retired connection for session ${sessionId}:`, error);
    });
  }

  // Also clean up stale runs: a sweep of every org (DB_RLS).
  runCrossOrg('stale run reaper', () => cleanupStaleRuns()).catch((error) => {
    console.error('Error cleaning up stale runs:', error);
  });
  // And eval runs whose process went away: their agent runs are the sweep's above.
  runCrossOrg('stale eval run reaper', () => failStaleEvalRuns()).catch((error) => {
    console.error('Error failing stale eval runs:', error);
  });
}

// Start the cleanup interval
// Note: In serverless environments, this may not work as expected
// Consider using external session management for production
let cleanupInterval: ReturnType<typeof setInterval> | null = null;

export function startConnectionCleanup(): void {
  if (!cleanupInterval) {
    cleanupInterval = setInterval(cleanupStaleConnections, CLEANUP_INTERVAL_MS);
  }
}

export function stopConnectionCleanup(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
}

// Auto-start cleanup on module load (only in Node.js environment)
if (typeof process !== 'undefined' && process.env.NODE_ENV !== 'test') {
  startConnectionCleanup();
}
