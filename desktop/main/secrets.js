import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './files.js';

/**
 * The app's secrets: <userData>/secrets.bin, one JSON
 * object encrypted with Electron's safeStorage, whose key lives in the OS
 * keychain (macOS Keychain, Windows DPAPI, a Linux keyring). Never written in
 * plaintext: without a keychain the app refuses to start.
 *
 * AUTH_SECRET and ENCRYPTION_SECRET are generated once per install. Losing
 * ENCRYPTION_SECRET makes every org secret stored in the database (warehouse
 * passwords, LLM keys) unreadable, and losing the Postgres passwords locks the
 * app out of its own database: README.md, "Where your data lives".
 */

export const SECRETS_FILE = 'secrets.bin';
const SECRETS_VERSION = 1;

/**
 * @typedef {object} Secrets
 * @property {string} authSecret AUTH_SECRET: signs session cookies
 * @property {string} encryptionSecret ENCRYPTION_SECRET: the org secrets store's key material
 * @property {string} postgresSuperuserPassword the embedded Postgres's superuser
 * @property {string} postgresAppPassword its app role, querynew
 */

const GENERATED = /** @type {const} */ (['authSecret', 'encryptionSecret', 'postgresSuperuserPassword', 'postgresAppPassword']);

/**
 * What the app needs of Electron's safeStorage.
 * @typedef {object} SafeStorageLike
 * @property {() => Promise<boolean>} isAsyncEncryptionAvailable
 * @property {(plainText: string) => Promise<Buffer>} encryptStringAsync
 * @property {(encrypted: Buffer) => Promise<{ result: string; shouldReEncrypt: boolean }>} decryptStringAsync
 * @property {() => string} [getSelectedStorageBackend] Linux only
 */

export class KeychainUnavailableError extends Error {
  /** @param {string} detail */
  constructor(detail) {
    super(
      `Query keeps its passwords in the system keychain, which isn't available (${detail}). ` +
        'On Linux, install and unlock a keyring (GNOME Keyring or KWallet), then start Query again. Nothing was stored.',
    );
    this.name = 'KeychainUnavailableError';
  }
}

/**
 * @param {SafeStorageLike} safeStorage
 * @param {string} platform
 */
async function assertKeychain(safeStorage, platform) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new KeychainUnavailableError('no encryption key');
  // On Linux without a keyring, Chromium "encrypts" with a key hard-coded in
  // its source: plaintext in all but name.
  const backend = platform === 'linux' ? safeStorage.getSelectedStorageBackend?.() : undefined;
  if (backend === 'basic_text' || backend === 'unknown') throw new KeychainUnavailableError(`backend ${backend}`);
  // That backend is the sync API's. The async encryptor falls back to the same
  // hard-coded key when the keyring gives it none, and tags its output v10
  // (Chromium's PosixKeyProvider; a keyring's key is v11): the output says
  // which key it got. Linux only: macOS and Windows tag their real keys v10.
  if (platform === 'linux') {
    const probe = await safeStorage.encryptStringAsync('Query');
    if (probe.subarray(0, 3).toString('latin1') === 'v10') throw new KeychainUnavailableError('the keyring gave no key');
  }
}

/** 32 random bytes in hex, as docs/SELF_HOST.md has AUTH_SECRET and ENCRYPTION_SECRET made. */
const generate = () => randomBytes(32).toString('hex');

/**
 * @param {unknown} value
 * @param {string} file
 * @returns {Secrets}
 */
function parseSecrets(value, file) {
  const ok =
    typeof value === 'object' &&
    value !== null &&
    /** @type {Record<string, unknown>} */ (value).version === SECRETS_VERSION &&
    GENERATED.every((name) => typeof (/** @type {Record<string, unknown>} */ (value)[name]) === 'string' && /** @type {Record<string, string>} */ (value)[name] !== '');
  if (!ok) throw new Error(`${file} holds no secrets this version of Query can read.`);
  const { version: _version, ...secrets } = /** @type {Secrets & { version: number }} */ (value);
  return secrets;
}

/**
 * @param {string} file
 * @param {Secrets} secrets
 * @param {SafeStorageLike} safeStorage
 */
async function writeSecrets(file, secrets, safeStorage) {
  writeFileAtomic(file, await safeStorage.encryptStringAsync(JSON.stringify({ version: SECRETS_VERSION, ...secrets })));
}

/**
 * This install's secrets: read and decrypted, or generated on its first
 * start. Generated only then (`firstStart`: no config and no database yet):
 * a missing file on an install that has data is lost, not new, and new
 * secrets would leave that data unreadable, so it is refused instead.
 * @param {{ userDataDir: string; safeStorage: SafeStorageLike; firstStart: boolean; platform?: string }} options
 * @returns {Promise<Secrets>}
 */
export async function loadSecrets({ userDataDir, safeStorage, firstStart, platform = process.platform }) {
  await assertKeychain(safeStorage, platform);
  const file = path.join(userDataDir, SECRETS_FILE);
  if (!existsSync(file)) {
    if (!firstStart) {
      throw new Error(
        `Query's secrets (${file}) are missing, but this computer already has its data: they can't be made again without losing it. ` +
          'Restore the file from a backup of this folder, on the same computer and user account.',
      );
    }
    /** @type {Secrets} */
    const secrets = { authSecret: generate(), encryptionSecret: generate(), postgresSuperuserPassword: generate(), postgresAppPassword: generate() };
    mkdirSync(userDataDir, { recursive: true });
    await writeSecrets(file, secrets, safeStorage);
    return secrets;
  }
  let decrypted;
  try {
    decrypted = await safeStorage.decryptStringAsync(readFileSync(file));
  } catch (error) {
    throw new Error(
      `Query couldn't decrypt its secrets (${file}) with the keychain's key: ${/** @type {Error} */ (error).message}. ` +
        "The file was left as it is. It opens only on the computer and user account that wrote it, with the keychain entry that came with it.",
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(decrypted.result);
  } catch {
    parsed = null;
  }
  const secrets = parseSecrets(parsed, file);
  // The keychain rotated its key: store them under the new one.
  if (decrypted.shouldReEncrypt) await writeSecrets(file, secrets, safeStorage);
  return secrets;
}
