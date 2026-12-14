import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

// AES-256-GCM for the org secrets store. Two key versions:
//   - v1: the key is derived with HKDF-SHA256 from ENCRYPTION_SECRET
//     (a deployment secret), one key
//     for every org. Still read; written only while ORG_DATA_KEYS is off.
//   - v2: the org's own data key (org-data-keys.ts). The ciphertext
//     starts with the version byte and the data key's id, and the org id is
//     bound into the associated data with the name.
// No variable is ever preferred over ENCRYPTION_SECRET for encrypting: one
// would silently switch keys the day it got set. ENCRYPTION_SECRET_SECONDARY is
// only tried when decrypting, for rotating ENCRYPTION_SECRET (docs/SECURITY.md).
// Builds from before v2 throw on any key_version but 1.

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
// Pinned so decrypt rejects truncated tags (Node otherwise accepts 4-16 bytes).
const AUTH_TAG_BYTES = 16;
const HKDF_SALT = 'query-new/org-secrets';
const HKDF_INFO = 'aes-256-gcm/v1';

export const KEY_VERSION = 1;
export const DATA_KEY_VERSION = 2;
const DATA_KEY_ID_BYTES = 16;
const V2_PREFIX_BYTES = 1 + DATA_KEY_ID_BYTES;

export class OrgSecretsKeyError extends Error {
  constructor(message = 'Org secrets need ENCRYPTION_SECRET to be set') {
    super(message);
    this.name = 'OrgSecretsKeyError';
  }
}

export interface EncryptedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyVersion: number;
}

/** Validates the active key; legacy secondary keys remain decrypt-only for migration. */
export function assertEncryptionSecret(material: string | undefined): asserts material is string {
  if (!material) throw new OrgSecretsKeyError();
  if (material.length < 32) {
    throw new OrgSecretsKeyError('ENCRYPTION_SECRET must be at least 32 characters; generate with openssl rand -hex 32. To keep existing secrets readable, retain the old key as ENCRYPTION_SECRET_SECONDARY and follow docs/SECURITY.md#secrets before removing it.');
  }
}

/** False when unset; a weak configured key is a configuration error. */
export function orgSecretsAvailable(): boolean {
  if (!process.env.ENCRYPTION_SECRET) return false;
  assertEncryptionSecret(process.env.ENCRYPTION_SECRET);
  return true;
}

function deriveKey(material = process.env.ENCRYPTION_SECRET, legacy = false): Buffer {
  if (!legacy) assertEncryptionSecret(material);
  if (!material) throw new OrgSecretsKeyError();
  return Buffer.from(hkdfSync('sha256', material, HKDF_SALT, HKDF_INFO, 32));
}

/** Encrypts `plaintext`, binding it to `name` as associated data. */
export function encryptSecret(name: string, plaintext: string): EncryptedSecret {
  const key = deriveKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion: KEY_VERSION };
}

/** Decrypts a stored secret. Throws when the data, tag, name or key don't match. */
export function decryptSecret(name: string, secret: EncryptedSecret): string {
  if (secret.keyVersion !== KEY_VERSION) {
    throw new OrgSecretsKeyError(`Org secret "${name}" uses unknown key version ${secret.keyVersion}`);
  }
  const keys = [deriveKey()];
  const secondary = process.env.ENCRYPTION_SECRET_SECONDARY;
  if (secondary) keys.push(deriveKey(secondary, true));
  for (const key of keys) {
    const plaintext = gcmDecrypt(key, Buffer.from(name, 'utf8'), secret.ciphertext, secret);
    if (plaintext !== null) return plaintext;
  }
  // Node's message ("Unsupported state or unable to authenticate data") says
  // nothing about which secret; never include the data itself.
  throw new Error(`Org secret "${name}" failed to decrypt: wrong key or tampered data`);
}

/** The plaintext, or null when the key, data or tag don't authenticate. */
function gcmDecrypt(key: Buffer, aad: Buffer, ciphertext: Buffer, secret: Pick<EncryptedSecret, 'iv' | 'authTag'>): string | null {
  if (secret.authTag.length !== AUTH_TAG_BYTES) return null;
  const decipher = createDecipheriv(ALGORITHM, key, secret.iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(secret.authTag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** An org's unwrapped data key. `key` never leaves the server and is never logged. */
export interface DataKey {
  id: string;
  key: Buffer;
}

function uuidBytes(id: string): Buffer {
  const bytes = Buffer.from(id.replace(/-/g, ''), 'hex');
  if (bytes.length !== DATA_KEY_ID_BYTES) throw new Error('Org data key id is not a uuid');
  return bytes;
}

function bytesUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The prefix is authenticated too, so the key id can't be swapped. The org id
// is lowercased: Postgres returns uuids lowercase, callers may pass any case.
function v2Aad(prefix: Buffer, orgId: string, name: string): Buffer {
  return Buffer.concat([prefix, Buffer.from(`${orgId.toLowerCase()}\0${name}`, 'utf8')]);
}

/** Encrypts `plaintext` under the org's data key, binding it to the org and `name`. */
export function encryptSecretWithDataKey(orgId: string, name: string, plaintext: string, dataKey: DataKey): EncryptedSecret {
  const prefix = Buffer.concat([Buffer.from([DATA_KEY_VERSION]), uuidBytes(dataKey.id)]);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, dataKey.key, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(v2Aad(prefix, orgId, name));
  const ciphertext = Buffer.concat([prefix, cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyVersion: DATA_KEY_VERSION };
}

/** The id of the data key a v2 secret was encrypted with. */
export function dataKeyIdOf(name: string, secret: EncryptedSecret): string {
  if (secret.keyVersion !== DATA_KEY_VERSION || secret.ciphertext.length < V2_PREFIX_BYTES || secret.ciphertext[0] !== DATA_KEY_VERSION) {
    throw new Error(`Org secret "${name}" is not encrypted with an org data key`);
  }
  return bytesUuid(secret.ciphertext.subarray(1, V2_PREFIX_BYTES));
}

/** Decrypts a v2 secret with the org's data key (the one dataKeyIdOf names). */
export function decryptSecretWithDataKey(orgId: string, name: string, secret: EncryptedSecret, dataKey: DataKey): string {
  if (dataKeyIdOf(name, secret) !== dataKey.id) {
    throw new Error(`Org secret "${name}" failed to decrypt: encrypted with another data key`);
  }
  const prefix = secret.ciphertext.subarray(0, V2_PREFIX_BYTES);
  const plaintext = gcmDecrypt(dataKey.key, v2Aad(prefix, orgId, name), secret.ciphertext.subarray(V2_PREFIX_BYTES), secret);
  if (plaintext === null) throw new Error(`Org secret "${name}" failed to decrypt: wrong key or tampered data`);
  return plaintext;
}
