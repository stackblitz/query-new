import { and, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { db, getLockPool } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { ORG_CONFIG_CHANNEL, PROFILE_ACCESS_CHANNEL } from '@/lib/db/pg-notify';
import { auditEvents, orgDataKeys, organizations, orgMemberships, profiles, SINGLE_ORG_ID } from '@/lib/db/schema';
import { invalidateProfileAccessCache } from '@/lib/admin';
import { normalizeEmail } from '@/lib/auth/validation';
import { invalidateOrgConfigCache } from '@/lib/org-config/current';
import { destroyOrgDataKey } from '@/lib/org-config/org-data-keys';
import { ROLE_LOCK_KEY } from '@/lib/roles/bootstrap';
import { advisoryLockKey, withAdvisoryLock } from '@/lib/scheduler/advisory-lock';
import { clearWarehouseUsageCache } from '@/lib/warehouse/warehouse-limits';

// Org deletion. An owner deletes the org: it becomes 'deleted' at
// once, which every entry point already refuses (they admit only 'active'
// orgs), and stays restorable for ORG_DELETION_RETENTION_DAYS. Then
// the hourly purge (runOrgDeletionPurge) crypto-shreds its secrets
// (destroyOrgDataKey), deletes its rows from every table with org_id, read
// from the database's catalog so a new table is never missed, deletes the org
// row (its memberships, domains and invites cascade), and drops what each
// process caches about it. The deployment's own org can never be deleted.
//
// The org's own audit log goes with it, so each step is also recorded in the
// deployment org's audit log, which outlives the purge.

export const ORG_DELETION_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Rows per DELETE, to start with. Each statement also deletes its rows'
 * cascaded children (a session's messages, runs, run events...), so a batch
 * that hits the pool's statement_timeout is halved and retried, down to one row.
 */
export const ORG_PURGE_BATCH_SIZE = 100;
/** Who the purge's audit event names as the actor. */
export const ORG_PURGE_ACTOR = 'system:org-purge';
/** Who a deletion re-applied after a backup restore (scripts/reapply-deletions.ts) is audited as. */
export const DELETION_REAPPLY_ACTOR = 'system:deletion-reapply';

export class OrgDeletionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
    this.name = 'OrgDeletionError';
  }
}

/**
 * ORG_DELETION_PURGE=paused stops the hourly purge: set it before a recovered
 * database's app starts, until scripts/reapply-deletions.ts has run
 * (docs/DATA_DELETION.md). Read per call, so a changed env applies without a restart.
 * Any non-blank value pauses: a typo then pauses, which is harmless, rather
 * than purging, which can't be undone.
 */
export function isOrgDeletionPurgePaused(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.ORG_DELETION_PURGE?.trim();
}

/** When an org deleted at `deletedAt` is purged. */
export function purgeAfter(deletedAt: Date): Date {
  return new Date(deletedAt.getTime() + ORG_DELETION_RETENTION_DAYS * DAY_MS);
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The lock a purge holds on the org for its whole run, and a restore takes for
 * its transaction: a restore can't land halfway through a purge.
 */
const purgeLockName = (orgId: string) => `org-purge:${orgId}`;

/** An audit row in the deployment's org: the record that survives the purge. */
async function recordPlatformEvent(tx: Tx, event: { actorEmail: string; action: string; target: string; metadata: Record<string, unknown> }) {
  await runWithOrg(SINGLE_ORG_ID, () => tx.insert(auditEvents).values({ orgId: SINGLE_ORG_ID, ...event }));
}

/**
 * The owner's deletion of their org. `confirmSlug` must be the org's slug,
 * typed by them. Owner-only, checked here under the row's lock (an owner
 * demoted meanwhile is refused). Audited in the org and the deployment's org.
 */
export async function requestOrgDeletion(input: { orgId: string; actorEmail: string; confirmSlug: string }): Promise<{ deletedAt: Date; purgeAfter: Date }> {
  const { orgId } = input;
  const actorEmail = normalizeEmail(input.actorEmail);
  if (orgId === SINGLE_ORG_ID) throw new OrgDeletionError("This deployment's own organization can't be deleted", 400);

  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ slug: organizations.slug, status: organizations.status })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .for('update')
      .limit(1);
    if (!org) throw new OrgDeletionError('Organization not found', 404);
    const [actor] = await tx
      .select({ role: orgMemberships.role })
      .from(orgMemberships)
      .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
      .where(and(eq(orgMemberships.orgId, orgId), eq(profiles.email, actorEmail), isNull(profiles.disabledAt)))
      .limit(1);
    if (actor?.role !== 'owner') throw new OrgDeletionError('Only an owner can delete the organization', 403);
    if (org.status !== 'active') throw new OrgDeletionError("This organization isn't active", 409);
    if (input.confirmSlug.trim() !== org.slug) throw new OrgDeletionError(`Type the organization's slug, ${org.slug}, to confirm`, 400);

    const deletedAt = new Date();
    await tx.update(organizations).set({ status: 'deleted', deletedAt }).where(eq(organizations.id, orgId));
    const metadata = { slug: org.slug, purgeAfter: purgeAfter(deletedAt).toISOString() };
    await runWithOrg(orgId, () => tx.insert(auditEvents).values({ orgId, actorEmail, action: 'org.delete', target: org.slug, metadata }));
    await recordPlatformEvent(tx, { actorEmail, action: 'org.delete', target: orgId, metadata });
    return { deletedAt, purgeAfter: purgeAfter(deletedAt) };
  });
}

/**
 * Deletes an org again after a backup restore undid it: status 'deleted' with
 * the original `deletedAt`, so its window and purge run from the first
 * deletion. No owner check: the owner's request is in the audit trail. Waits
 * for a purge of it that is running. Audited like requestOrgDeletion, as
 * DELETION_REAPPLY_ACTOR. 'unchanged' when it already is deleted at that time.
 */
export async function reapplyOrgDeletion(input: { orgId: string; deletedAt: Date }): Promise<'deleted' | 'unchanged' | 'not-found'> {
  const { orgId, deletedAt } = input;
  if (orgId === SINGLE_ORG_ID) throw new OrgDeletionError("This deployment's own organization can't be deleted", 400);
  return runWithOrg(orgId, () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${advisoryLockKey(purgeLockName(orgId))}::bigint)`);
      const [org] = await tx
        .select({ slug: organizations.slug, status: organizations.status, deletedAt: organizations.deletedAt })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .for('update')
        .limit(1);
      if (!org) return 'not-found';
      if (org.status === 'deleted' && org.deletedAt?.getTime() === deletedAt.getTime()) return 'unchanged';
      await tx.update(organizations).set({ status: 'deleted', deletedAt }).where(eq(organizations.id, orgId));
      const metadata = { slug: org.slug, purgeAfter: purgeAfter(deletedAt).toISOString(), reapplied: true, previousStatus: org.status };
      await tx.insert(auditEvents).values({ orgId, actorEmail: DELETION_REAPPLY_ACTOR, action: 'org.delete', target: org.slug, metadata });
      await recordPlatformEvent(tx, { actorEmail: DELETION_REAPPLY_ACTOR, action: 'org.delete', target: orgId, metadata });
      return 'deleted';
    }),
  );
}

/**
 * Restores an org again after a backup restore undid its restore: the
 * recovered database has it 'deleted' with its old `deleted_at`, and the
 * hourly purge would destroy it. restoreOrg's checks, but not its window:
 * the restore it re-applies was made within the window (restoreOrg refused
 * otherwise), so the backup can't hold a half-purged org. The recovered
 * database's own purge may have started on it since, though, once past the
 * window: then it is restored only while its data key, which the purge
 * destroys first, is still there. Waits for a purge of it that is running.
 * With `apply` false, checks and writes nothing. Throws OrgDeletionError
 * when it would refuse. Audited as DELETION_REAPPLY_ACTOR.
 */
export async function reapplyOrgRestore(input: {
  orgId: string;
  restoredAt: Date;
  apply: boolean;
}): Promise<{ outcome: 'restored' | 'unchanged' | 'not-found'; deletedAt: Date | null }> {
  const { orgId } = input;
  return runWithOrg(orgId, () =>
    db.transaction(async (tx) => {
      // As restoreOrg: the role lock first, so the owner check can't interleave with an account deletion.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${advisoryLockKey(purgeLockName(orgId))}::bigint)`);
      const [org] = await tx
        .select({ slug: organizations.slug, status: organizations.status, deletedAt: organizations.deletedAt })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .for('update')
        .limit(1);
      if (!org) return { outcome: 'not-found', deletedAt: null };
      if (org.status !== 'deleted') return { outcome: 'unchanged', deletedAt: null };
      const unlessRestored = org.deletedAt
        ? `it stays deleted, and the purge destroys it from ${purgeAfter(org.deletedAt).toISOString()}`
        : 'it stays deleted';
      if (!org.deletedAt || purgeAfter(org.deletedAt) <= new Date()) {
        const [key] = await tx.select({ id: orgDataKeys.id }).from(orgDataKeys).where(eq(orgDataKeys.orgId, orgId)).limit(1);
        if (!key) {
          throw new OrgDeletionError(
            `Past its window with no data key: a purge may have started on it since the recovery (or it never had a key). Check its rows and restore it by hand; ${unlessRestored}`,
            409,
          );
        }
      }
      const [owner] = await tx
        .select({ id: profiles.id })
        .from(orgMemberships)
        .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner'), isNull(profiles.disabledAt)))
        .limit(1);
      if (!owner) throw new OrgDeletionError(`It has no active owner left, so it can't be restored: ${unlessRestored}. Make someone owner and rerun`, 409);
      if (!input.apply) return { outcome: 'restored', deletedAt: org.deletedAt };
      await tx.update(organizations).set({ status: 'active', deletedAt: null }).where(eq(organizations.id, orgId));
      const metadata = { slug: org.slug, deletedAt: org.deletedAt?.toISOString() ?? null, restoredAt: input.restoredAt.toISOString(), reapplied: true };
      await tx.insert(auditEvents).values({ orgId, actorEmail: DELETION_REAPPLY_ACTOR, action: 'org.restore', target: org.slug, metadata });
      await recordPlatformEvent(tx, { actorEmail: DELETION_REAPPLY_ACTOR, action: 'org.restore', target: orgId, metadata });
      return { outcome: 'restored', deletedAt: org.deletedAt };
    }),
  );
}

/**
 * Purges one deleted org now if its window has passed, as the hourly pass
 * would (under its purge lock, in its scope). Null when another process holds
 * the lock: that one is purging it.
 */
export async function purgeOrgNow(orgId: string, now: Date = new Date()): Promise<OrgPurgeResult | null> {
  const outcome = await withAdvisoryLock(getLockPool(), purgeLockName(orgId), () => runWithOrg(orgId, () => purgeDeletedOrg(orgId, now)));
  return outcome.acquired ? outcome.result : null;
}

export interface DeletedOrg {
  id: string;
  slug: string;
  name: string;
  deletedAt: Date;
  purgeAfter: Date;
}

/** Orgs waiting for their purge, oldest deletion first: for the platform admins. */
export async function listDeletedOrgs(): Promise<DeletedOrg[]> {
  const rows = await db
    .select({ id: organizations.id, slug: organizations.slug, name: organizations.name, deletedAt: organizations.deletedAt })
    .from(organizations)
    .where(eq(organizations.status, 'deleted'))
    .orderBy(organizations.deletedAt);
  return rows.map((row) => ({ ...row, deletedAt: row.deletedAt!, purgeAfter: purgeAfter(row.deletedAt!) }));
}

/**
 * Undoes a deletion within its window: the org is active again, with
 * everything it had. A platform admin's action (src/lib/platform/admins.ts):
 * the org's owners can't sign in to it while it's deleted. Refused once the
 * window has passed (a purge may have started), while a purge of it is
 * running, and when no active owner is left to run it.
 */
export async function restoreOrg(input: { orgId: string; actorEmail: string }): Promise<void> {
  const { orgId } = input;
  const actorEmail = normalizeEmail(input.actorEmail);
  await db.transaction(async (tx) => {
    // The owner check below must not interleave with an owner deleting their account (deleteOwnAccount
    // passes an org that is still 'deleted'): the role lock serializes them, and the later one sees the
    // other's commit. First, as every role write takes it, and before the org row's lock: account
    // deletion's audit insert into the org takes a key-share lock on that row while holding this one.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROLE_LOCK_KEY}))`);
    const [{ locked }] = (
      await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${advisoryLockKey(purgeLockName(orgId))}::bigint) AS locked`)
    ).rows;
    if (!locked) throw new OrgDeletionError('This organization is being purged and can no longer be restored', 409);
    const [org] = await tx
      .select({
        slug: organizations.slug,
        status: organizations.status,
        deletedAt: organizations.deletedAt,
        // The database's clock, read after the locks: the restore may have waited on them, or on a
        // connection, across the window's end (now() would be the transaction's start).
        now: sql<Date>`clock_timestamp()`.mapWith(organizations.deletedAt),
      })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .for('update')
      .limit(1);
    if (!org || org.status !== 'deleted') throw new OrgDeletionError('No deleted organization with this id', 404);
    // From here a purge may have run and failed part way: its first step destroys the data key,
    // and the org stays 'deleted' until its last, so the status can't tell an untouched org from one
    // half purged. Past the window the next pass finishes it instead.
    if (!org.deletedAt || purgeAfter(org.deletedAt) <= org.now) {
      throw new OrgDeletionError('This organization is past its restore window and is being purged', 409);
    }
    // Its sole owner may have deleted their account since; the org would come back with nobody to run it.
    const [owner] = await runWithOrg(orgId, () =>
      tx
        .select({ id: profiles.id })
        .from(orgMemberships)
        .innerJoin(profiles, eq(profiles.id, orgMemberships.profileId))
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, 'owner'), isNull(profiles.disabledAt)))
        .limit(1),
    );
    if (!owner) throw new OrgDeletionError('This organization has no active owner left, so it can no longer be restored', 409);
    await tx.update(organizations).set({ status: 'active', deletedAt: null }).where(eq(organizations.id, orgId));
    const metadata = { slug: org.slug, deletedAt: org.deletedAt?.toISOString() ?? null };
    await runWithOrg(orgId, () => tx.insert(auditEvents).values({ orgId, actorEmail, action: 'org.restore', target: org.slug, metadata }));
    await recordPlatformEvent(tx, { actorEmail, action: 'org.restore', target: orgId, metadata });
  });
}

export interface ForeignKey {
  /** The referencing table. */
  child: string;
  /** The referenced table. */
  parent: string;
}

/**
 * The order to delete an org's rows from `tables` in: a table before every
 * table it references, so no row is deleted while another org-table row still
 * points at it (an org_id FK, or any RESTRICT one, would refuse; a cascading
 * one would delete the child uncounted). A reference cycle, which the schema
 * doesn't have today, is left in name order: the purge then relies on its
 * cascades, and fails loudly if one restricts.
 */
export function purgeOrder(tables: string[], foreignKeys: ForeignKey[]): string[] {
  const pending = new Set(tables);
  const parentsOf = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]));
  const childrenOf = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]));
  for (const { child, parent } of foreignKeys) {
    if (child === parent || !pending.has(child) || !pending.has(parent)) continue;
    parentsOf.get(child)!.add(parent);
    childrenOf.get(parent)!.add(child);
  }
  const order: string[] = [];
  while (pending.size > 0) {
    // Tables nothing pending references any more: their referencing rows are gone.
    const ready = [...pending].filter((t) => [...childrenOf.get(t)!].every((c) => !pending.has(c))).sort();
    const next = ready.length > 0 ? ready : [...pending].sort();
    for (const t of next) {
      order.push(t);
      pending.delete(t);
    }
  }
  return order;
}

/**
 * Every table in the app schema with an org_id column, in purgeOrder, read
 * from the catalog at purge time: like the RLS completeness test, so a table
 * added later is purged without anyone listing it here.
 */
export async function orgDataTables(q: Pick<typeof db, 'execute'> = db): Promise<string[]> {
  const tables = await q.execute<{ table: string }>(sql`
    SELECT c.relname AS "table" FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p') AND a.attname = 'org_id' AND NOT a.attisdropped`);
  const fks = await q.execute<{ child: string; parent: string }>(sql`
    SELECT cc.relname AS child, pc.relname AS parent FROM pg_constraint con
      JOIN pg_class cc ON cc.oid = con.conrelid
      JOIN pg_class pc ON pc.oid = con.confrelid
      JOIN pg_namespace n ON n.oid = cc.relnamespace
     WHERE con.contype = 'f' AND n.nspname = 'app'`);
  return purgeOrder(
    tables.rows.map((r) => r.table),
    fks.rows,
  );
}

/** Deletes up to `limit` of `orgId`'s rows from `table`; returns how many. */
async function deleteOrgBatch(table: string, orgId: string, limit: number): Promise<number> {
  const t = sql`${sql.identifier('app')}.${sql.identifier(table)}`;
  const result = await db.execute(sql`
    DELETE FROM ${t} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${t} WHERE org_id = ${orgId}::uuid LIMIT ${limit}))`);
  return result.rowCount ?? 0;
}

/** Postgres' query_canceled, which statement_timeout raises; drizzle wraps it as the cause. */
function isStatementTimeout(err: unknown): boolean {
  const codeOf = (e: unknown) => (typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined);
  return codeOf(err) === '57014' || (err instanceof Error && codeOf(err.cause) === '57014');
}

/**
 * Deletes all of `orgId`'s rows from `table`, a batch at a time, halving the
 * batch whenever one times out. `onDeleted` hears each committed batch.
 */
export async function purgeOrgTable(
  table: string,
  orgId: string,
  onDeleted: (n: number) => void,
  deleteBatch: (table: string, orgId: string, limit: number) => Promise<number> = deleteOrgBatch,
): Promise<void> {
  let size = ORG_PURGE_BATCH_SIZE;
  for (;;) {
    let n: number;
    try {
      n = await deleteBatch(table, orgId, size);
    } catch (err) {
      if (!isStatementTimeout(err) || size === 1) throw err;
      size = Math.max(1, Math.floor(size / 2));
      console.warn(`[org-purge] org ${orgId}: a batch of ${table} timed out; retrying ${size} at a time`);
      continue;
    }
    if (n > 0) onDeleted(n);
    if (n < size) return;
  }
}

export interface OrgPurgeResult {
  orgId: string;
  /** Rows deleted per table, cascaded children not counted. */
  deleted: Record<string, number>;
  dataKeysDestroyed: number;
  /** Set when the org was left alone: restored, or not due, since it was listed. */
  skipped?: true;
}

/**
 * Hard-deletes a deleted org whose window has passed. Run it in the org's
 * scope (DB_RLS) and under its purge lock: runOrgDeletionPurge does. Each
 * step can be re-run: a purge that fails part way is finished by the next.
 */
export async function purgeDeletedOrg(orgId: string, now: Date): Promise<OrgPurgeResult> {
  const result: OrgPurgeResult = { orgId, deleted: {}, dataKeysDestroyed: 0 };
  if (orgId === SINGLE_ORG_ID) throw new Error('[org-purge] refusing to purge the deployment org');
  // Checked again under the lock: a restore may have landed since the org was listed.
  const [org] = await db
    .select({ slug: organizations.slug, status: organizations.status, deletedAt: organizations.deletedAt })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!org || org.status !== 'deleted' || !org.deletedAt || purgeAfter(org.deletedAt) > now) return { ...result, skipped: true };

  // First, so the secrets are unreadable even if a later step fails.
  result.dataKeysDestroyed = (await destroyOrgDataKey(orgId)).dataKeysDestroyed;
  let failedTable: string | null = null;
  try {
    for (const table of await orgDataTables()) {
      failedTable = table;
      await purgeOrgTable(table, orgId, (n) => (result.deleted[table] = (result.deleted[table] ?? 0) + n));
    }
    failedTable = 'organizations';
    await db.transaction(async (tx) => {
      // Memberships, domains, invites and the data key cascade; profiles.active_org_id is set null.
      await tx.delete(organizations).where(and(eq(organizations.id, orgId), eq(organizations.status, 'deleted')));
      await tx.execute(sql`SELECT pg_notify(${ORG_CONFIG_CHANNEL}, '0')`);
      await tx.execute(sql`SELECT pg_notify(${PROFILE_ACCESS_CHANNEL}, '')`);
      await recordPlatformEvent(tx, {
        actorEmail: ORG_PURGE_ACTOR,
        action: 'org.purge',
        target: orgId,
        metadata: { slug: org.slug, deletedAt: org.deletedAt!.toISOString(), deleted: result.deleted, dataKeysDestroyed: result.dataKeysDestroyed },
      });
    });
    failedTable = null;
  } finally {
    if (failedTable) {
      console.error(`[org-purge] org ${orgId}: failed on ${failedTable} after deleting ${JSON.stringify(result.deleted)}; the next pass resumes`);
    }
    // This process's own caches; the NOTIFYs above reach the others.
    invalidateOrgConfigCache();
    invalidateProfileAccessCache();
    clearWarehouseUsageCache();
  }
  console.log(`[org-purge] org ${orgId} (${org.slug}): purged ${JSON.stringify(result.deleted)}`);
  return result;
}

/**
 * Every deleted org past its window. Each runs under its own purge lock (a
 * restore can't interleave) and in its own org's scope; one failing doesn't
 * hold up the others, and the pass rejects afterwards so the scheduler retries.
 * `only`, for tests sharing the database: just these orgs, if due.
 */
export async function runOrgDeletionPurge(now: Date = new Date(), only?: string[]): Promise<OrgPurgeResult[]> {
  if (isOrgDeletionPurgePaused()) {
    console.warn(`[org-purge] paused (ORG_DELETION_PURGE=${process.env.ORG_DELETION_PURGE}): no org is purged until it is unset`);
    return [];
  }
  const cutoff = new Date(now.getTime() - ORG_DELETION_RETENTION_DAYS * DAY_MS);
  const due = await runCrossOrg('org purge: lists the deleted orgs of every tenant', () =>
    db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.status, 'deleted'), lte(organizations.deletedAt, cutoff), only === undefined ? undefined : inArray(organizations.id, only))),
  );
  const results: OrgPurgeResult[] = [];
  let failure: unknown;
  for (const { id } of due) {
    try {
      const result = await purgeOrgNow(id, now);
      if (result) results.push(result);
    } catch (err) {
      console.error(`[org-purge] purge failed for org ${id}:`, err);
      failure ??= err;
    }
  }
  if (failure !== undefined) throw failure;
  return results;
}
