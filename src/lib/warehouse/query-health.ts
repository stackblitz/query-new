import { QueryRefusedError, WarehouseLimitError } from './query-errors';
import { configuredConnection, connectionFingerprint, recordQueryHealth, type FingerprintedConnection } from './connection-state';
import { QueryTimeoutError } from './errors';
import type { WarehouseAdapter } from './types';

// Connection health from query outcomes (W.12): withQueryLog
// (query-log.ts) hands each logged query's outcome here, and this
// decides what reaches connection_state (recordQueryHealth).
//
// What counts: a failure the connection's adapter says is not the SQL's fault
// (isInputError), i.e. sign-in, the network or the engine itself. Not counted,
// as they say nothing about the connection: the SQL's own errors, a timeout or
// a cancel (QueryTimeoutError, AbortError), and a refusal by our read-only
// guard or the org's warehouse limits. Uncounted outcomes leave health as it is.
//
// Cheap on the hot path: a success on a connection this process last recorded
// as healthy, less than HEALTHY_RECHECK_MS ago, writes nothing and reads
// nothing beyond the cached org config. Anything else is at most one upsert,
// plus the secrets' versions for the fingerprint. The recheck bounds how long
// another process's failures can go uncleared by this one's successes.
//
// The fingerprint (connectionFingerprint) is read when the query starts, as
// the test routes read it, except on a connection known healthy: there it is
// read only if the query fails, to keep the hot path free of it. A secret
// rotated during that one query can then have its failure counted for the new
// value; one failure alone never makes a connection failing.
//
// A counted failure, once recorded, tries to claim the admins' notice
// (failure-notice.ts): one read of its row, and more only while the
// connection is failing and its admins weren't told yet.

/** A success on a connection recorded healthy longer ago than this is written again. */
const HEALTHY_RECHECK_MS = 5 * 60_000;
/** More (org, connection) pairs than this and the cache starts over: it only saves writes. */
const MAX_CACHED = 10_000;

interface CacheEntry {
  /** Until when a success needs no write; 0 after a failure. */
  healthyUntil: number;
  /** Bumped by every counted failure, so a success written meanwhile doesn't mark it healthy. */
  failures: number;
}

const cache = new Map<string, CacheEntry>();

const cacheKey = (orgId: string, connectionId: string) => `${orgId}\u0000${connectionId}`;

function entry(key: string): CacheEntry {
  let found = cache.get(key);
  if (!found) {
    if (cache.size >= MAX_CACHED) cache.clear();
    found = { healthyUntil: 0, failures: 0 };
    cache.set(key, found);
  }
  return found;
}

const knownHealthy = (key: string) => (cache.get(key)?.healthyUntil ?? 0) > Date.now();

/** Whether a failed query's error says something about the connection rather than the SQL or the caller. */
export function countsAgainstHealth(error: unknown, adapter: Pick<WarehouseAdapter<unknown>, 'isInputError'>): boolean {
  if (error instanceof QueryTimeoutError || error instanceof QueryRefusedError || error instanceof WarehouseLimitError) return false;
  if (error instanceof Error && error.name === 'AbortError') return false;
  return !adapter.isInputError(error);
}

export type QueryOutcome = { ok: true } | { ok: false; error: unknown };

export interface TrackQueryHealthOptions {
  /** When the query started. Default: now. */
  at?: Date;
  /** True while the app database is too busy for a best-effort write: health is then left as it is. */
  busy?: () => boolean;
}

/**
 * Call when a query on the org's connection `connectionId` starts; call the
 * returned function once with its outcome. It resolves once that is recorded
 * and never rejects (a failure is logged), so the query need not wait for it.
 */
export function trackQueryHealth(orgId: string, connectionId: string, { at = new Date(), busy: isBusy = () => false }: TrackQueryHealthOptions = {}): (outcome: QueryOutcome) => Promise<void> {
  // Called before the query runs: a check that throws (the pool can't be read) must not fail it, and writes nothing.
  const busy = () => {
    try {
      return isBusy();
    } catch {
      return true;
    }
  };
  const key = cacheKey(orgId, connectionId);
  const connection: Promise<FingerprintedConnection | undefined> = configuredConnection(orgId, connectionId).catch((error: unknown) => {
    console.error(`[query-health] connection "${connectionId}" not read: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  });
  // connectionFingerprint never throws: null when it can't be read.
  const atStart = knownHealthy(key) || busy() ? undefined : connection.then((c) => (c ? connectionFingerprint(orgId, c) : null));
  return (outcome) =>
    record(orgId, connectionId, key, at, connection, atStart, outcome, busy).catch((error: unknown) => {
      console.error(`[query-health] outcome of a query on connection "${connectionId}" not recorded: ${error instanceof Error ? error.name : 'unknown'}`);
    });
}

async function record(
  orgId: string,
  connectionId: string,
  key: string,
  at: Date,
  pending: Promise<FingerprintedConnection | undefined>,
  atStart: Promise<string | null> | undefined,
  outcome: QueryOutcome,
  busy: () => boolean,
): Promise<void> {
  if (outcome.ok && knownHealthy(key)) return;
  const connection = await pending;
  if (!connection) return;
  let recorded: Parameters<typeof recordQueryHealth>[3] = { ok: true };
  if (!outcome.ok) {
    // Imported on use, as lookupFailure does: only the failing engine's driver loads.
    const adapter = await (await import('./connections')).ADAPTERS[connection.type]();
    if (!countsAgainstHealth(outcome.error, adapter)) return;
    const counted = entry(key);
    counted.healthyUntil = 0;
    counted.failures++;
    recorded = { ok: false, code: adapter.errorCode(outcome.error) };
  }
  if (busy()) return;
  const failuresBefore = entry(key).failures;
  const fingerprint = await (atStart ?? connectionFingerprint(orgId, connection));
  if (!fingerprint) return;
  const changed = await recordQueryHealth(orgId, connectionId, fingerprint, recorded, at);
  if (!outcome.ok && changed) {
    // Imported on use: the notices' modules load only once a query fails. It never throws.
    await (await import('./failure-notice')).notifyConnectionFailing(orgId, connectionId, fingerprint);
  }
  // A success dropped as older than a failure, or with a failure counted meanwhile, leaves the cache unhealthy.
  if (outcome.ok && changed) {
    const current = entry(key);
    if (current.failures === failuresBefore) current.healthyUntil = Date.now() + HEALTHY_RECHECK_MS;
  }
}
