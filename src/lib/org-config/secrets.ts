import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { auditEvents, orgSecrets } from '@/lib/db/schema';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { isDeniedEnvSecretName, SECRET_REF_PATTERN } from './schema';
import { decryptOrgSecret, encryptForOrg, orgDataKeysEnabled } from './org-data-keys';
import { encryptSecret } from './secret-crypto';
import { SHEET_MAX_BYTES } from '@/lib/warehouse/spreadsheet';
import { isReservedOrgSecretName, ORG_SECRET_NAME_PATTERN, orgSecretNameError, orgSecretValueError } from './secret-names';

// Server-only: the org secrets store behind "secret:NAME" references. Values
// go in encrypted and only come out through resolveSecretRef; nothing here
// logs or returns them otherwise.

export class OrgSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgSecretError';
  }
}

function assertName(name: string): void {
  const error = orgSecretNameError(name);
  if (error) throw new OrgSecretError(error);
}

/**
 * Raised by setOrgSecret when the name can't be saved: the org's own secret
 * with `createOnly`, or another org's at any time. Names no value.
 */
export class OrgSecretExistsError extends Error {
  constructor(message = 'A secret with that name already exists. Rotate it from the list to replace its value.') {
    super(message);
    this.name = 'OrgSecretExistsError';
  }
}

/**
 * Stores `value` under `name`, encrypted, and records who did it in
 * audit_events (name only, never the value) in the same transaction. With
 * `createOnly` an existing secret is left alone and OrgSecretExistsError is
 * thrown, so a stale or still-loading list in the UI can't turn "add" into a
 * silent overwrite.
 *
 * Saves and lookups go by (org_id, name). The name-only primary key stays until
 * step 2 of per-org secret names (older builds on the shared preview database upsert on
 * it), so a name another org holds is refused, without saying another org has it.
 *
 * With ORG_DATA_KEYS=on the value is encrypted under the org's own data key
 * (org-data-keys.ts), which moves a v1 secret to it whenever it is set.
 *
 * `tx` writes it in that transaction instead of one of its own, so it is
 * stored only if the transaction commits (an org config save that refers to it).
 */
export async function setOrgSecret(
  orgId: string,
  name: string,
  value: string,
  actor: string,
  opts: { createOnly?: boolean; tx?: SecretTx; spreadsheet?: boolean } = {},
): Promise<{ name: string; updatedAt: Date }> {
  assertName(name);
  return storeOrgSecret(orgId, name, value, actor, opts);
}

/**
 * setOrgSecret for a secret the app manages itself under a reserved name
 * (RESERVED_ORG_SECRET_PREFIXES: Bolt's OAuth connection), which the admin
 * API refuses. Takes only reserved names, so it can't be used to get around
 * the other name rules.
 */
export async function setInternalOrgSecret(
  orgId: string,
  name: string,
  value: string,
  actor: string,
  opts: { tx?: SecretTx } = {},
): Promise<{ name: string; updatedAt: Date }> {
  if (!isReservedOrgSecretName(name) || !ORG_SECRET_NAME_PATTERN.test(name)) throw new OrgSecretError('Not a reserved secret name');
  return storeOrgSecret(orgId, name, value, actor, opts);
}

async function storeOrgSecret(
  orgId: string,
  name: string,
  value: string,
  actor: string,
  opts: { createOnly?: boolean; tx?: SecretTx; spreadsheet?: boolean },
): Promise<{ name: string; updatedAt: Date }> {
  // Only the database save transaction, after validating the snapshot. The
  // normal secret APIs (even for the same name) keep their smaller limit.
  const sheet = opts.spreadsheet && opts.tx && /^DB_[A-Z0-9_]+_SHEET(_[2-5])?$/.test(name);
  const valueError = sheet && value && Buffer.byteLength(value) <= SHEET_MAX_BYTES ? null : orgSecretValueError(value);
  if (valueError) throw new OrgSecretError(valueError);
  const v1 = orgDataKeysEnabled() ? null : encryptSecret(name, value);
  try {
    return await saveOrgSecret(orgId, name, value, actor, v1, opts);
  } catch (err) {
    if (isNameKeyClash(err)) throw new OrgSecretExistsError(NAME_UNAVAILABLE);
    throw err;
  }
}

const NAME_UNAVAILABLE = "That name can't be used. Choose a different one.";

// The upsert's arbiter is (org_id, name), so another org's row of the same
// name is a unique violation on the name-only primary key, or, once step 2
// drops that, on org_secrets_v1_name_key when both rows are v1.
// Drizzle wraps the pg error in `cause`. One refusal is misleading: after step
// 2 with ORG_DATA_KEYS turned off again before the backfill finishes, an org
// rotating a name it holds as v2 writes v1, and if another org holds that name
// as v1 the index refuses it, so the org is told its own secret's name can't
// be used. Turning the flag back on (or finishing the backfill) clears it.
const NAME_KEYS = new Set(['org_secrets_pkey', 'org_secrets_v1_name_key']);

function isNameKeyClash(err: unknown): boolean {
  const pgError = (e: unknown) => e as { code?: string; constraint?: string } | null;
  return [pgError(err), pgError((err as { cause?: unknown } | null)?.cause)].some(
    (e) => e?.code === '23505' && NAME_KEYS.has(e.constraint ?? ''),
  );
}

type SecretTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function saveOrgSecret(
  orgId: string,
  name: string,
  value: string,
  actor: string,
  v1: ReturnType<typeof encryptSecret> | null,
  opts: { createOnly?: boolean; tx?: SecretTx },
): Promise<{ name: string; updatedAt: Date }> {
  const inTx = (fn: (tx: SecretTx) => Promise<{ name: string; updatedAt: Date }>) => (opts.tx ? fn(opts.tx) : db.transaction(fn));
  return inTx(async (tx) => {
    const encrypted = v1 ?? (await encryptForOrg(tx, orgId, name, value));
    const insert = tx.insert(orgSecrets).values({ orgId, name, ...encrypted, updatedBy: actor });
    const returning = { name: orgSecrets.name, updatedAt: orgSecrets.updatedAt };
    const [row] = opts.createOnly
      ? await insert.onConflictDoNothing().returning(returning)
      : await insert
          .onConflictDoUpdate({
            target: [orgSecrets.orgId, orgSecrets.name],
            set: { ...encrypted, updatedBy: actor, updatedAt: sql`now()` },
          })
          .returning(returning);
    if (!row) {
      // Only createOnly gets here. The org's own: in its list, to rotate.
      // Otherwise another org holds the name (the name-only key until step 2,
      // then org_secrets_v1_name_key for a v1 row).
      const [own] = await tx
        .select({ name: orgSecrets.name })
        .from(orgSecrets)
        .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name)));
      throw own ? new OrgSecretExistsError() : new OrgSecretExistsError(NAME_UNAVAILABLE);
    }
    await tx.insert(auditEvents).values({ orgId, actorEmail: actor, action: 'org_secret.set', target: name, metadata: null });
    return row;
  });
}

// Any name the store could ever have held, including ones this version's
// rules refuse (a key-like name saved through the API before), so it can still
// be deleted.
const DELETABLE_NAME = /^[A-Za-z0-9_.-]+$/;

/**
 * Returns false when no secret had that name. Audited like setOrgSecret. A
 * reserved name is refused: its connection has its own Disconnect, and the
 * secrets list hides it, so its delete would skip the in-use check. `tx`
 * deletes it in that transaction, so it goes only if the transaction commits
 * (an org config save that stops referring to it).
 */
export async function deleteOrgSecret(orgId: string, name: string, actor: string, opts: { tx?: SecretTx } = {}): Promise<boolean> {
  if (!DELETABLE_NAME.test(name)) throw new OrgSecretError(orgSecretNameError(name) ?? 'Invalid secret name');
  if (isReservedOrgSecretName(name)) throw new OrgSecretError(orgSecretNameError(name)!);
  const inTx = (fn: (tx: SecretTx) => Promise<boolean>) => (opts.tx ? fn(opts.tx) : db.transaction(fn));
  return inTx(async (tx) => {
    const deleted = await tx
      .delete(orgSecrets)
      .where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name)))
      .returning({ name: orgSecrets.name });
    if (deleted.length === 0) return false;
    await tx.insert(auditEvents).values({ orgId, actorEmail: actor, action: 'org_secret.delete', target: name, metadata: null });
    return true;
  });
}

/** The org's secrets, without the ones the app manages under reserved names (no admin set them, none may reference them). */
export async function listOrgSecretNames(orgId: string): Promise<{ name: string; updatedAt: Date }[]> {
  const rows = await db
    .select({ name: orgSecrets.name, updatedAt: orgSecrets.updatedAt })
    .from(orgSecrets)
    .where(eq(orgSecrets.orgId, orgId))
    .orderBy(asc(orgSecrets.name));
  return rows.filter((row) => !isReservedOrgSecretName(row.name));
}

/** The message an "env:" reference gets in an org that may not read the deployment's env. Names the ref only. */
export function envRefRefusal(ref: string): string {
  return `Secret reference "${ref}": only secret: references can be used in this organization`;
}

function splitRef(ref: string): { kind: string; name: string } {
  if (!SECRET_REF_PATTERN.test(ref)) {
    throw new OrgSecretError('Invalid secret reference: expected "env:NAME" or "secret:NAME"');
  }
  const colon = ref.indexOf(':');
  return { kind: ref.slice(0, colon), name: ref.slice(colon + 1) };
}

/**
 * Resolves an "env:NAME" reference from process.env, for the deployment's own
 * org only (src/lib/orgs/platform.ts): every other org's is refused, the LLM's
 * code-default apiKeyRef included. Same checks and errors as resolveSecretRef.
 */
export function resolvePlatformEnvRef(ref: string, orgId: string): string {
  const { kind, name } = splitRef(ref);
  if (kind !== 'env') throw new OrgSecretError(`Secret reference "${ref}": not an env: reference`);
  if (!usesDeploymentSettings(orgId)) throw new OrgSecretError(envRefRefusal(ref));
  // Checked here too, not only by SecretRefSchema, in case a ref reaches
  // this without going through config validation.
  if (isDeniedEnvSecretName(name)) {
    throw new OrgSecretError(`Secret reference "${ref}": ${name} is a deploy-level secret and can't be referenced`);
  }
  const value = process.env[name];
  if (!value) throw new OrgSecretError(`Secret reference "${ref}": environment variable ${name} is not set`);
  return value;
}

/**
 * Resolves "env:NAME" from process.env and "secret:NAME" from `orgId`'s
 * secrets in the encrypted store. Throws OrgSecretError when the reference is malformed (without
 * echoing it, in case a raw secret was pasted), names a deploy-level secret,
 * or resolves to nothing (naming the reference, never a value). The env is the
 * deployment org's (src/lib/orgs/platform.ts): any other org's "env:" ref is refused.
 */
export async function resolveSecretRef(ref: string, orgId: string): Promise<string> {
  const { kind, name } = splitRef(ref);

  if (kind === 'env') return resolvePlatformEnvRef(ref, orgId);

  const read = async () => (await db.select().from(orgSecrets).where(and(eq(orgSecrets.orgId, orgId), eq(orgSecrets.name, name))))[0];
  const row = await read();
  if (!row) throw new OrgSecretError(`Secret reference "${ref}": no org secret named "${name}"`);
  return decryptOrgSecret(orgId, name, row, read);
}
