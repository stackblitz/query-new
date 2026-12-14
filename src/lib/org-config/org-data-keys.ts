import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { orgDataKeys, orgSecrets } from '@/lib/db/schema';
import { masterKeyProvider } from './master-key';
import {
  DATA_KEY_VERSION,
  dataKeyIdOf,
  decryptSecret,
  decryptSecretWithDataKey,
  encryptSecretWithDataKey,
  KEY_VERSION,
  OrgSecretsKeyError,
  type DataKey,
  type EncryptedSecret,
} from './secret-crypto';

// Server-only: each org's data key for the org secrets store,
// envelope encryption. A random AES-256 key per org, stored in org_data_keys
// wrapped by the master key (master-key.ts); secrets are encrypted with it as
// key version 2 (secret-crypto.ts). Every query here runs in runWithOrg of the
// org it names, so under RLS it can only ever touch that org's key.
//
// ORG_DATA_KEYS=on turns on writing v2. Off by default because builds from
// before v2 throw on a key_version they don't know: turn it on, and run the
// backfill (scripts/backfill-org-data-keys.ts), only once every build reading
// the database is one that reads v2. Reading v2 needs no flag.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DataKeyRow = typeof orgDataKeys.$inferSelect;

const DATA_KEY_BYTES = 32;

export function orgDataKeysEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const mode = env.ORG_DATA_KEYS || 'off';
  if (mode !== 'off' && mode !== 'on') throw new Error(`ORG_DATA_KEYS must be "off" or "on", got "${mode}"`);
  return mode === 'on';
}

function assertEnabled(): void {
  if (!orgDataKeysEnabled()) {
    throw new OrgSecretsKeyError('Per-org data keys are off: set ORG_DATA_KEYS=on once every build reading this database reads them');
  }
}

/**
 * Binds a wrapped key to its org and id, so a row can't be moved to another
 * org. Lowercased: Postgres returns uuids lowercase but matches any case, so a
 * caller's uppercase id must bind the same bytes the row's id will.
 */
const wrapAad = (orgId: string, id: string) => Buffer.from(`org-data-key\0${orgId.toLowerCase()}\0${id.toLowerCase()}`, 'utf8');

// Unwrapped keys, briefly, so a KMS-backed master isn't called on every read.
// Keyed by data key id and checked against the row just read (its org, master
// and wrapped bytes): the row is read on every use, so a destroyed or rewrapped
// key is never served from here. Bounded; the oldest entry goes first.
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 256;
interface CacheEntry {
  orgId: string;
  masterKeyId: string;
  wrapped: Buffer;
  key: Buffer;
  expiresAt: number;
}
const cache = new Map<string, CacheEntry>();

function evict(id: string): void {
  cache.get(id)?.key.fill(0);
  cache.delete(id);
}

function cached(row: DataKeyRow): Buffer | undefined {
  const entry = cache.get(row.id);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now() || entry.orgId !== row.orgId || entry.masterKeyId !== row.masterKeyId || !entry.wrapped.equals(row.wrappedKey)) {
    evict(row.id);
    return undefined;
  }
  return entry.key;
}

function remember(row: Pick<DataKeyRow, 'id' | 'orgId' | 'masterKeyId' | 'wrappedKey'>, key: Buffer): void {
  evict(row.id);
  while (cache.size >= CACHE_MAX_ENTRIES) evict(cache.keys().next().value!);
  // A copy: callers' buffers may be zeroed.
  cache.set(row.id, { orgId: row.orgId, masterKeyId: row.masterKeyId, wrapped: Buffer.from(row.wrappedKey), key: Buffer.from(key), expiresAt: Date.now() + CACHE_TTL_MS });
}

/** Drops this process's cached keys of `orgId`. */
export function forgetOrgDataKeys(orgId: string): void {
  for (const [id, entry] of cache) if (entry.orgId === orgId) evict(id);
}

/** For tests. */
export function dataKeyCacheSize(): number {
  return cache.size;
}

async function unwrapRow(row: DataKeyRow): Promise<DataKey> {
  const hit = cached(row);
  // A copy: eviction zeroes the cached buffer, maybe while this one is in use.
  if (hit) return { id: row.id, key: Buffer.from(hit) };
  const key = await masterKeyProvider().unwrap(row.wrappedKey, row.masterKeyId, wrapAad(row.orgId, row.id));
  remember(row, key);
  return { id: row.id, key };
}

/**
 * The org's data key, created on first use, locked FOR SHARE in `tx` so a
 * rotation or destroy waits for the caller's write to commit (and the write
 * can't land under a key that was just replaced). Two first uses at once
 * converge on one key: the second insert waits on the first's unique org_id
 * and then reads its row.
 */
export async function lockActiveDataKey(tx: Tx, orgId: string): Promise<DataKey> {
  return runWithOrg(orgId, async () => {
    const select = () => tx.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, orgId)).for('share');
    let [row] = await select();
    if (!row) {
      const id = randomUUID();
      const key = randomBytes(DATA_KEY_BYTES);
      const { wrapped, masterKeyId } = await masterKeyProvider().wrap(key, wrapAad(orgId, id));
      const [inserted] = await tx
        .insert(orgDataKeys)
        .values({ id, orgId, wrappedKey: wrapped, masterKeyId })
        .onConflictDoNothing({ target: orgDataKeys.orgId })
        .returning({ id: orgDataKeys.id });
      if (inserted) {
        remember({ id, orgId, masterKeyId, wrappedKey: wrapped }, key);
        return { id, key };
      }
      key.fill(0);
      [row] = await select();
      if (!row) throw new OrgSecretsKeyError('Org data key was destroyed while being created');
    }
    return unwrapRow(row);
  });
}

/** The org's data key with that id, or null when it doesn't exist (destroyed, rotated away, or another org's). */
async function loadDataKey(orgId: string, id: string): Promise<DataKey | null> {
  const [row] = await runWithOrg(orgId, () =>
    db.select().from(orgDataKeys).where(and(eq(orgDataKeys.orgId, orgId), eq(orgDataKeys.id, id))),
  );
  return row ? unwrapRow(row) : null;
}

/**
 * Decrypts a stored secret of `orgId`, v1 or v2. `reread` fetches the row
 * again: a v2 row whose key is gone may have been read just before a rotation
 * re-encrypted it, so it is read once more before the key is reported destroyed.
 */
export async function decryptOrgSecret(
  orgId: string,
  name: string,
  row: EncryptedSecret,
  reread: () => Promise<EncryptedSecret | undefined>,
): Promise<string> {
  if (row.keyVersion !== DATA_KEY_VERSION) return decryptSecret(name, row);
  const key = await loadDataKey(orgId, dataKeyIdOf(name, row));
  if (key) return decryptSecretWithDataKey(orgId, name, row, key);
  const again = await reread();
  if (!again) throw new OrgSecretsKeyError(`Org secret "${name}" no longer exists`);
  if (again.keyVersion !== DATA_KEY_VERSION) return decryptSecret(name, again);
  const current = await loadDataKey(orgId, dataKeyIdOf(name, again));
  if (!current) throw new OrgSecretsKeyError(`Org secret "${name}" is unreadable: its data key was destroyed or is not this organization's`);
  return decryptSecretWithDataKey(orgId, name, again, current);
}

/** Encrypts a value for the org secrets store as v2, under the org's data key (created on first use, locked in `tx`). */
export async function encryptForOrg(tx: Tx, orgId: string, name: string, plaintext: string): Promise<EncryptedSecret> {
  return encryptSecretWithDataKey(orgId, name, plaintext, await lockActiveDataKey(tx, orgId));
}

/**
 * Replaces the org's data key with a new one and re-encrypts all its secrets
 * (v1 ones too) under it, in one transaction: readers see the old key and
 * ciphertexts or the new ones, never a mix. Refuses, changing nothing, if any
 * secret doesn't decrypt.
 */
export async function rotateOrgDataKey(orgId: string): Promise<{ dataKeyId: string; reencrypted: number }> {
  assertEnabled();
  try {
    return await runWithOrg(orgId, () =>
      db.transaction(async (tx) => {
        const [old] = await tx.select().from(orgDataKeys).where(eq(orgDataKeys.orgId, orgId)).for('update');
        const oldKey = old ? await unwrapRow(old) : null;
        const rows = await tx.select().from(orgSecrets).where(eq(orgSecrets.orgId, orgId)).for('update');
        const plaintexts = rows.map((row) => {
          if (row.keyVersion !== DATA_KEY_VERSION) return decryptSecret(row.name, row);
          if (!oldKey) throw new OrgSecretsKeyError(`Org secret "${row.name}" is unreadable: its organization has no data key`);
          return decryptSecretWithDataKey(orgId, row.name, row, oldKey);
        });
        if (old) await tx.delete(orgDataKeys).where(and(eq(orgDataKeys.orgId, orgId), eq(orgDataKeys.id, old.id)));
        const fresh = await lockActiveDataKey(tx, orgId);
        for (const [i, row] of rows.entries()) {
          const encrypted = encryptSecretWithDataKey(orgId, row.name, plaintexts[i], fresh);
          await tx.update(orgSecrets).set(encrypted).where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, row.name)));
        }
        return { dataKeyId: fresh.id, reencrypted: rows.length };
      }),
    );
  } finally {
    // Also on failure: the new key's cache entry belongs to a rolled-back row.
    forgetOrgDataKeys(orgId);
  }
}

/**
 * Crypto-shreds the org's secrets (org deletion): deletes its data
 * key, so its v2 secrets can never be decrypted again, and deletes its
 * remaining v1 secrets outright, since those are under the deployment-wide key
 * and destroying the org's key would not touch them. The unreadable v2 rows
 * stay until the org's rows are deleted. Works whatever ORG_DATA_KEYS says.
 *
 * Call it once the org can no longer save secrets (in the deletion flow,
 * after it is suspended): nothing here stops a later save, which would start
 * a new data key (or, with ORG_DATA_KEYS off, write v1) for new secrets.
 */
export async function destroyOrgDataKey(orgId: string): Promise<{ dataKeysDestroyed: number; v1SecretsDeleted: number }> {
  try {
    return await runWithOrg(orgId, () =>
      db.transaction(async (tx) => {
        const keys = await tx.delete(orgDataKeys).where(eq(orgDataKeys.orgId, orgId)).returning({ id: orgDataKeys.id });
        const v1 = await tx
          .delete(orgSecrets)
          .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.keyVersion, KEY_VERSION)))
          .returning({ name: orgSecrets.name });
        return { dataKeysDestroyed: keys.length, v1SecretsDeleted: v1.length };
      }),
    );
  } finally {
    forgetOrgDataKeys(orgId);
  }
}

/**
 * Rewraps every data key not wrapped by the current master key (after
 * rotating ENCRYPTION_SECRET with the old one as ENCRYPTION_SECRET_SECONDARY).
 * The secrets themselves are untouched. Idempotent; a key changed meanwhile
 * is left for the next run. A key that fails (its master isn't configured,
 * say) is reported in `failed` and skipped, so it can't hold up every other
 * org's.
 */
export async function rewrapOrgDataKeys(): Promise<{
  rewrapped: number;
  remaining: number;
  failed: { orgId: string; dataKeyId: string; error: string }[];
}> {
  const provider = masterKeyProvider();
  const stale = await runCrossOrg('rewrap every org data key under the current master key', () =>
    // org-scope: a sweep of every org's data key; each update below runs in its own org
    db.select().from(orgDataKeys).where(ne(orgDataKeys.masterKeyId, provider.currentKeyId)),
  );
  let rewrapped = 0;
  const failed: { orgId: string; dataKeyId: string; error: string }[] = [];
  for (const row of stale) {
    const aad = wrapAad(row.orgId, row.id);
    let wrapped: { wrapped: Buffer; masterKeyId: string };
    try {
      const key = await provider.unwrap(row.wrappedKey, row.masterKeyId, aad);
      wrapped = await provider.wrap(key, aad);
      key.fill(0);
    } catch (err) {
      // The messages name a master key id at most, never key material.
      failed.push({ orgId: row.orgId, dataKeyId: row.id, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const updated = await runWithOrg(row.orgId, () =>
      db
        .update(orgDataKeys)
        .set({ wrappedKey: wrapped.wrapped, masterKeyId: wrapped.masterKeyId })
        .where(and(eq(orgDataKeys.orgId, row.orgId), eq(orgDataKeys.id, row.id), eq(orgDataKeys.masterKeyId, row.masterKeyId)))
        .returning({ id: orgDataKeys.id }),
    );
    rewrapped += updated.length;
  }
  return { rewrapped, remaining: stale.length - rewrapped - failed.length, failed };
}

/** The orgs that still have v1 secrets. */
export async function orgsWithV1Secrets(): Promise<string[]> {
  const rows = await runCrossOrg('find the orgs with secrets to move to their data key', () =>
    // org-scope: a sweep across orgs for the backfill; each org is then backfilled in its own scope
    db.selectDistinct({ orgId: orgSecrets.orgId }).from(orgSecrets).where(eq(orgSecrets.keyVersion, KEY_VERSION)),
  );
  return rows.map((r) => r.orgId);
}

/**
 * Re-encrypts the org's v1 secrets under its data key (creating it if need
 * be). Idempotent: only v1 rows are read, and each update applies only if the
 * row is still v1. A secret that doesn't decrypt fails the whole org, changing
 * nothing.
 */
export async function backfillOrgSecrets(orgId: string): Promise<number> {
  assertEnabled();
  return runWithOrg(orgId, () =>
    db.transaction(async (tx) => {
      const dataKey = await lockActiveDataKey(tx, orgId);
      const rows = await tx
        .select()
        .from(orgSecrets)
        .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.keyVersion, KEY_VERSION)))
        .for('update');
      for (const row of rows) {
        const encrypted = encryptSecretWithDataKey(orgId, row.name, decryptSecret(row.name, row), dataKey);
        await tx
          .update(orgSecrets)
          .set(encrypted)
          .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, row.name), eq(orgSecrets.keyVersion, KEY_VERSION)));
      }
      return rows.length;
    }),
  );
}
