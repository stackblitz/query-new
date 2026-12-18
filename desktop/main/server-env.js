import { randomBytes } from 'node:crypto';

/**
 * The server's environment. The desktop app runs the same server as the
 * self-host bundle (selfhost/docker-compose.yml), in the same mode: this file
 * is the app's compose file. What a self-hoster writes in selfhost/.env, the
 * shell makes up or reads from the keychain, and what an auth proxy would do
 * in front of the server, the shell does for its own window (below).
 */

/**
 * APP_URL: what links say, and what the window opens. The loopback address,
 * not "localhost": Chromium may resolve that name to ::1 first, where another
 * program on this computer could be listening on the same port.
 * @param {number} port
 */
export function appUrlFor(port) {
  return `http://127.0.0.1:${port}`;
}

export const TRUSTED_HEADER_PREFIX = 'X-Query-Desktop-';
const TRUSTED_HEADER = /^X-Query-Desktop-[0-9a-f]{64}$/;

/**
 * The header the shell signs its window in with (AUTH_TRUSTED_HEADER, the
 * server's trusted-header method: src/lib/auth/providers.ts). That method
 * believes whoever sends the header, so it is only safe behind a proxy every
 * request passes through. The server here listens on a loopback port any
 * program on the computer can reach, so the header's name is the secret: 32
 * random bytes, new at every launch, told only to the server the shell starts
 * (its env) and added only to the window's own requests (request-policy.js).
 */
export function newTrustedHeader() {
  return `${TRUSTED_HEADER_PREFIX}${randomBytes(32).toString('hex')}`;
}

// What the server inherits from the shell's environment. Launched from a
// terminal, the shell has the terminal's, which may hold a checkout's
// DATABASE_*, AUTH_*, ORG_CONFIG_PACK, MULTI_TENANT or LLM keys: passed on,
// they would silently change what the server is. So only what the OS and the
// network need goes through; everything else is set below.
const INHERITED = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Windows
  'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'HOMEDRIVE', 'HOMEPATH',
]);
const INHERITED_PREFIXES = ['LC_', 'XDG_'];

/**
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function inheritedEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (INHERITED.has(name) || INHERITED_PREFIXES.some((prefix) => name.startsWith(prefix))) out[name] = value;
  }
  return out;
}

/**
 * The environment of `scripts/migrate.mjs --desktop` (migrate.js): the
 * database, and nothing of the server's.
 * @param {string} databaseUrl
 * @param {Record<string, string | undefined>} [base]
 * @returns {Record<string, string>}
 */
export function migrateEnv(databaseUrl, base = process.env) {
  if (!databaseUrl) throw new Error('Migrating needs databaseUrl.');
  return { ...inheritedEnv(base), ELECTRON_RUN_AS_NODE: '1', DATABASE_URL: databaseUrl };
}

/**
 * @typedef {object} ServerSettings
 * @property {number} port
 * @property {string} databaseUrl
 * @property {string} authSecret
 * @property {string} encryptionSecret
 * @property {string} trustedHeader newTrustedHeader()
 * @property {string} ownerEmail who the window signs in as, and the install's first owner
 * @property {string} pyodideCacheDir
 */

/**
 * The server's environment, run by Electron's own binary as Node
 * (ELECTRON_RUN_AS_NODE), on 127.0.0.1 only. AUTH_URL and AUTH_TRUST_HOST as
 * the compose file sets them: sign-in callbacks and redirects go to APP_URL,
 * never to a client-sent Host. BOOTSTRAP_ADMIN_EMAIL makes the profile's
 * address the first owner when it signs in (docs/SELF_HOST.md, First owner).
 * No QN_MODE: this is a server install, with every feature of one.
 * @param {ServerSettings} settings
 * @param {Record<string, string | undefined>} [base] the shell's env, filtered by inheritedEnv
 * @returns {Record<string, string>}
 */
export function serverEnv(settings, base = process.env) {
  const { port, databaseUrl, authSecret, encryptionSecret, trustedHeader, ownerEmail, pyodideCacheDir } = settings;
  for (const [name, value] of Object.entries({ databaseUrl, authSecret, encryptionSecret, ownerEmail, pyodideCacheDir })) {
    if (typeof value !== 'string' || value === '') throw new Error(`The server needs ${name}.`);
  }
  if (!TRUSTED_HEADER.test(trustedHeader)) throw new Error('The server needs a trustedHeader from newTrustedHeader().');
  const appUrl = appUrlFor(port);
  return {
    ...inheritedEnv(base),
    ELECTRON_RUN_AS_NODE: '1',
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    APP_URL: appUrl,
    AUTH_URL: appUrl,
    AUTH_TRUST_HOST: 'true',
    AUTH_SECRET: authSecret,
    ENCRYPTION_SECRET: encryptionSecret,
    DATABASE_URL: databaseUrl,
    AUTH_TRUSTED_HEADER: trustedHeader,
    BOOTSTRAP_ADMIN_EMAIL: ownerEmail,
    PYODIDE_PACKAGE_CACHE_DIR: pyodideCacheDir,
  };
}
