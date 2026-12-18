import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeychainUnavailableError, SECRETS_FILE, loadSecrets } from './secrets.js';

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const userData = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qd-secrets-'));
  dirs.push(dir);
  return dir;
};

/** A keychain double: "encrypts" by XOR with a key, so the file is never the plaintext. */
function keychain({ available = true, backend = 'gnome_libsecret', key = 0x5a, shouldReEncrypt = false, tag = '' } = {}) {
  const xor = (/** @type {Buffer} */ b) => Buffer.from(b.map((byte) => byte ^ key));
  return {
    isAsyncEncryptionAvailable: vi.fn(async () => available),
    getSelectedStorageBackend: vi.fn(() => backend),
    // tag: the key's, as Chromium prefixes it (v10: the hard-coded fallback on Linux).
    encryptStringAsync: vi.fn(async (/** @type {string} */ text) => Buffer.concat([Buffer.from(tag, 'latin1'), xor(Buffer.from(text, 'utf8'))])),
    decryptStringAsync: vi.fn(async (/** @type {Buffer} */ data) => {
      const result = xor(data).toString('utf8');
      if (!result.startsWith('{')) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      return { result, shouldReEncrypt };
    }),
  };
}

describe('loadSecrets', () => {
  it('generates every secret once, on the first start, encrypted and 0600', async () => {
    const dir = userData();
    const safeStorage = keychain();
    const secrets = await loadSecrets({ userDataDir: dir, safeStorage, firstStart: true });
    expect(Object.keys(secrets).sort()).toEqual(['authSecret', 'encryptionSecret', 'postgresAppPassword', 'postgresSuperuserPassword']);
    for (const value of Object.values(secrets)) expect(value).toMatch(/^[0-9a-f]{64}$/);
    const file = path.join(dir, SECRETS_FILE);
    const raw = readFileSync(file);
    expect(raw.toString('utf8')).not.toContain(secrets.encryptionSecret);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await loadSecrets({ userDataDir: dir, safeStorage, firstStart: false })).toEqual(secrets);
  });

  it('refuses to make new secrets for an install that has data, rather than orphan it', async () => {
    const dir = userData();
    await expect(loadSecrets({ userDataDir: dir, safeStorage: keychain(), firstStart: false })).rejects.toThrow(/are missing, but this computer already has its data/);
    expect(existsSync(path.join(dir, SECRETS_FILE))).toBe(false);
  });

  it('never writes plaintext: refuses without a keychain, or with Linux basic_text', async () => {
    const dir = userData();
    await expect(loadSecrets({ userDataDir: dir, safeStorage: keychain({ available: false }), firstStart: true })).rejects.toBeInstanceOf(KeychainUnavailableError);
    await expect(loadSecrets({ userDataDir: dir, safeStorage: keychain({ backend: 'basic_text' }), firstStart: true, platform: 'linux' })).rejects.toThrow(/keyring/);
    expect(existsSync(path.join(dir, SECRETS_FILE))).toBe(false);
    // basic_text is a Linux backend: elsewhere it isn't consulted.
    await expect(loadSecrets({ userDataDir: dir, safeStorage: keychain({ backend: 'basic_text' }), firstStart: true, platform: 'darwin' })).resolves.toBeTruthy();
  });

  it("refuses on Linux when the async encryptor fell back to the hard-coded key, whatever the backend says", async () => {
    const dir = userData();
    await expect(loadSecrets({ userDataDir: dir, safeStorage: keychain({ tag: 'v10' }), firstStart: true, platform: 'linux' })).rejects.toThrow(/the keyring gave no key/);
    expect(existsSync(path.join(dir, SECRETS_FILE))).toBe(false);
    // v10 is the real keychain's tag on macOS and Windows.
    await expect(loadSecrets({ userDataDir: userData(), safeStorage: keychain({ tag: 'v10' }), firstStart: true, platform: 'darwin' })).resolves.toBeTruthy();
  });

  it("leaves a file it can't decrypt as it is", async () => {
    const dir = userData();
    await loadSecrets({ userDataDir: dir, safeStorage: keychain(), firstStart: true });
    const before = readFileSync(path.join(dir, SECRETS_FILE));
    await expect(loadSecrets({ userDataDir: dir, safeStorage: keychain({ key: 0x11 }), firstStart: false })).rejects.toThrow(/couldn't decrypt its secrets/);
    expect(readFileSync(path.join(dir, SECRETS_FILE))).toEqual(before);
  });

  it('refuses a file without the secrets this version needs', async () => {
    const dir = userData();
    const safeStorage = keychain();
    writeFileSync(path.join(dir, SECRETS_FILE), await safeStorage.encryptStringAsync(JSON.stringify({ version: 1, authSecret: 'a' })));
    await expect(loadSecrets({ userDataDir: dir, safeStorage, firstStart: false })).rejects.toThrow(/no secrets this version of Query can read/);
  });

  it.each(['linux', 'darwin'])('re-encrypts when the keychain says its key rotated (%s)', async (platform) => {
    const dir = userData();
    const first = await loadSecrets({ userDataDir: dir, safeStorage: keychain(), firstStart: true, platform });
    // Linux also encrypts a probe to check the key: count only the re-encryption.
    const steady = keychain();
    await loadSecrets({ userDataDir: dir, safeStorage: steady, firstStart: false, platform });
    const rotating = keychain({ shouldReEncrypt: true });
    expect(await loadSecrets({ userDataDir: dir, safeStorage: rotating, firstStart: false, platform })).toEqual(first);
    expect(rotating.encryptStringAsync).toHaveBeenCalledTimes(steady.encryptStringAsync.mock.calls.length + 1);
  });
});

describe('loadSecrets, with a file that decrypts to something else', () => {
  it("refuses it as holding no secrets, and doesn't write over it", async () => {
    const dir = userData();
    const safeStorage = keychain();
    const file = path.join(dir, SECRETS_FILE);
    const written = await safeStorage.encryptStringAsync('{ not json');
    writeFileSync(file, written);
    await expect(loadSecrets({ userDataDir: dir, safeStorage, firstStart: false })).rejects.toThrow(/holds no secrets this version of Query can read/);
    expect(readFileSync(file).equals(written)).toBe(true);
  });
});
