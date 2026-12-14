import type pg from 'pg';
import { getCheckLockPool } from '@/lib/db';
import { advisoryLockKey, type AdvisoryLockOutcome } from './advisory-lock';

export const MAX_CHECK_RUNS_IN_FLIGHT = 12;
export const MAX_ORG_CHECK_RUNS = 3;
// Per schedule owner, across every org they own schedules in: one user may
// create several orgs, and the org cap alone would let four of them hold every
// global slot. A third of the deployment's slots, so one owner always leaves
// the rest to other tenants.
export const MAX_OWNER_CHECK_RUNS = 4;

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function decrement(counts: Map<string, number>, key: string): void {
  const remaining = counts.get(key)! - 1;
  if (remaining) counts.set(key, remaining);
  else counts.delete(key);
}

/** Each instance is one pod; Postgres slots enforce the same limits across pods. */
export class CheckAdmission {
  private inFlight = 0;
  private readonly orgInFlight = new Map<string, number>();
  private readonly ownerInFlight = new Map<string, number>();

  constructor(private readonly pool: () => Pick<pg.Pool, 'connect'>) {}

  /** `ownerId` is the user the check runs as (its schedule's owner). */
  async run<T>(orgId: string, ownerId: string, checkId: string, fn: () => Promise<T>, onResult?: (acquired: boolean) => void): Promise<AdvisoryLockOutcome<T>> {
    // Reserve before checkout, including pending attempts: never queue unbounded
    // manual requests on the pool or let checks borrow maintenance connections.
    if (
      this.inFlight >= MAX_CHECK_RUNS_IN_FLIGHT
      || (this.orgInFlight.get(orgId) ?? 0) >= MAX_ORG_CHECK_RUNS
      || (this.ownerInFlight.get(ownerId) ?? 0) >= MAX_OWNER_CHECK_RUNS
    ) {
      onResult?.(false);
      return { acquired: false };
    }
    this.inFlight++;
    increment(this.orgInFlight, orgId);
    increment(this.ownerInFlight, ownerId);
    let client: pg.PoolClient | undefined;
    const held: string[] = [];
    let releaseError: Error | undefined;
    try {
      client = await this.pool().connect();
      const take = async (name: string) => {
        const key = advisoryLockKey(name);
        const res = await client!.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]);
        if (res.rows[0]?.locked !== true) return false;
        held.push(key);
        return true;
      };
      const slot = async (prefix: string, count: number) => {
        for (let i = 0; i < count; i++) if (await take(`${prefix}:${i}`)) return true;
        return false;
      };
      // Same connection for every lock, released together on every exit path.
      // The check lock goes first: a retry of a running check must not hold an org slot while it fails.
      const acquired = await take(`scheduler:check:${checkId}`)
        && await slot(`scheduler:org-capacity:${orgId}`, MAX_ORG_CHECK_RUNS)
        && await slot(`scheduler:owner-capacity:${ownerId}`, MAX_OWNER_CHECK_RUNS)
        && await slot('scheduler:check-capacity', MAX_CHECK_RUNS_IN_FLIGHT);
      onResult?.(acquired);
      if (!acquired) return { acquired: false };
      return { acquired: true, result: await fn() };
    } catch (err) {
      // A query may have reached Postgres even if its response was lost.
      releaseError = err instanceof Error ? err : new Error(String(err));
      throw err;
    } finally {
      try {
        if (client && !releaseError) {
          for (const key of held.reverse()) await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
        }
      } catch (err) {
        releaseError = err instanceof Error ? err : new Error(String(err));
        console.error('[scheduler] Failed to release check admission:', releaseError.message);
      } finally {
        client?.release(releaseError);
        this.inFlight--;
        decrement(this.orgInFlight, orgId);
        decrement(this.ownerInFlight, ownerId);
      }
    }
  }
}

const g = globalThis as typeof globalThis & { __checkAdmission?: CheckAdmission };
export function withCheckAdmission<T>(orgId: string, ownerId: string, checkId: string, fn: () => Promise<T>, onResult?: (acquired: boolean) => void) {
  g.__checkAdmission ??= new CheckAdmission(getCheckLockPool);
  return g.__checkAdmission.run(orgId, ownerId, checkId, fn, onResult);
}
