import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * New versions of the app. It is an npm package, not a signed installer, so
 * Electron's autoUpdater doesn't apply: the check asks the npm registry for
 * the latest release, and the update is `npm install`, run by
 * update-helper.mjs after the app has quit (Windows can't replace a running
 * Electron), once it has checked that the release was built by this
 * project's release workflow (README.md, "Updates").
 */

export const PACKAGE_NAME = '@stackblitz/query-desktop';
/** The latest release's manifest: the public registry's, whatever registry the user's npm is set to. */
export const LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME.replace('/', '%2f')}/latest`;
/** Set by bin/query-desktop.js: the Node that started the app, and npm's CLI next to it. */
export const NODE_ENV_KEY = 'QUERY_DESKTOP_NODE';
export const NPM_CLI_ENV_KEY = 'QUERY_DESKTOP_NPM_CLI';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15_000;
const NPM_TIMEOUT_MS = 30_000;

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/**
 * Semver order of two x.y.z[-pre] versions: a release is newer than its prereleases.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareVersions(a, b) {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (!pa || !pb) throw new Error(`Not a version: ${pa ? b : a}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  if (pa[4] === pb[4]) return 0;
  if (pa[4] === undefined) return 1;
  if (pb[4] === undefined) return -1;
  const x = pa[4].split('.');
  const y = pb[4].split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    if (x[i] === y[i]) continue;
    const nx = /^\d+$/.test(x[i]);
    const ny = /^\d+$/.test(y[i]);
    if (nx && ny) return Number(x[i]) > Number(y[i]) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

/**
 * The newest release (dist-tag latest), from the registry itself.
 * @param {{ fetch?: typeof globalThis.fetch }} [options]
 */
export async function latestVersion({ fetch = globalThis.fetch } = {}) {
  let res;
  try {
    res = await fetch(LATEST_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  } catch {
    throw new Error("Couldn't reach the npm registry. Check your connection.");
  }
  if (res.status === 404) throw new Error(`${PACKAGE_NAME} isn't on the npm registry.`);
  if (!res.ok) throw new Error(`The npm registry answered HTTP ${res.status}.`);
  const manifest = /** @type {{ version?: unknown }} */ (await res.json().catch(() => ({})));
  if (typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) throw new Error(`The npm registry named no version for ${PACKAGE_NAME}.`);
  return manifest.version;
}

/**
 * The npm that installs the update: the CLI next to the Node that started the
 * app, run by that Node. Null when the launcher found neither (a start it
 * didn't make): the app then shows the command instead of running it.
 * @typedef {{ node: string; cli: string }} Npm
 * @param {Record<string, string | undefined>} env
 * @returns {Npm | null}
 */
export function npmFromEnv(env = process.env) {
  const node = env[NODE_ENV_KEY];
  const cli = env[NPM_CLI_ENV_KEY];
  return node && cli ? { node, cli } : null;
}

/**
 * @typedef {(command: string, args: string[], options: import('node:child_process').ExecFileOptions,
 *   callback: (error: Error | null, stdout: string, stderr: string) => void) => unknown} ExecFileFn
 * @param {Npm} npm
 * @param {{ execFileFn?: ExecFileFn; env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<string | null>} npm's global node_modules folder, or null when npm can't say
 */
export function globalRoot(npm, { execFileFn = /** @type {ExecFileFn} */ (/** @type {unknown} */ (execFile)), env = process.env } = {}) {
  return new Promise((resolve) => {
    try {
      execFileFn(npm.node, [npm.cli, 'root', '--global'], { env, timeout: NPM_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        resolve(error ? null : String(stdout).trim() || null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Whether this npm can say where a release was built: `npm audit signatures
 * --include-attestations`, which the update needs (update-helper.mjs) and
 * older npm versions lack (npm 10, which Node 22 ships, among them). Asked
 * when a new version is found, so the app offers the terminal command instead
 * of quitting for an update that could only fail.
 * @param {Npm} npm
 * @param {{ execFileFn?: ExecFileFn; env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<boolean>}
 */
export function canVerifyReleases(npm, { execFileFn = /** @type {ExecFileFn} */ (/** @type {unknown} */ (execFile)), env = process.env } = {}) {
  return new Promise((resolve) => {
    try {
      execFileFn(npm.node, [npm.cli, 'audit', 'signatures', '--help'], { env, timeout: NPM_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        resolve(!error && String(stdout).includes('--include-attestations'));
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Whether this app is npm's global install, and whether npm can replace it.
 * Anything else (npx's cache, a checkout) updates the way it was started.
 * @param {{ appDir: string; globalRoot: string | null; canWrite?: (dir: string) => boolean; real?: (p: string) => string }} options
 * @returns {'global' | 'global-read-only' | 'other'}
 */
export function installKind({ appDir, globalRoot: root, canWrite = writable, real = realpath }) {
  if (!root) return 'other';
  const installed = path.join(root, ...PACKAGE_NAME.split('/'));
  if (!existsSync(installed) || real(installed) !== real(appDir)) return 'other';
  return canWrite(root) && canWrite(installed) ? 'global' : 'global-read-only';
}

/** @param {string} dir */
function writable(dir) {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} p */
function realpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The command that updates this install by hand.
 * @param {'global' | 'global-read-only' | 'other'} kind
 * @param {string} version
 * @param {NodeJS.Platform} platform
 */
export function manualCommand(kind, version, platform = process.platform) {
  if (kind === 'other') return `npx ${PACKAGE_NAME}@${version}`;
  // As root, no package's install script runs: the app needs none.
  return kind === 'global-read-only' && platform !== 'win32' ? `sudo npm i -g --ignore-scripts ${PACKAGE_NAME}@${version}` : `npm i -g ${PACKAGE_NAME}@${version}`;
}

/**
 * @typedef {object} UpdateState what the menu and the dialogs show
 * @property {'idle' | 'checking' | 'current' | 'available' | 'error'} status
 * @property {string} current
 * @property {string | null} latest
 * @property {boolean} canInstall whether "Update and restart" can do it
 * @property {string | null} command the terminal command, when the app can't
 * @property {string | null} message an error to show
 * @property {string | null} checkedAt ISO time of the last finished check
 */

/** @param {string} current @returns {UpdateState} */
export function initialState(current) {
  return { status: 'idle', current, latest: null, canInstall: false, command: null, message: null, checkedAt: null };
}

/**
 * One check: the latest release against this one, and how this install can take it.
 * @param {{ current: string; npm: Npm | null; appDir: string; fetch?: typeof globalThis.fetch; execFileFn?: ExecFileFn; now?: Date;
 *   kindOf?: (globalRoot: string | null) => 'global' | 'global-read-only' | 'other'; platform?: NodeJS.Platform }} options
 * @returns {Promise<UpdateState>}
 */
export async function checkForUpdate({ current, npm, appDir, fetch, execFileFn, now = new Date(), kindOf, platform = process.platform }) {
  const checkedAt = now.toISOString();
  try {
    const latest = await latestVersion({ fetch });
    if (compareVersions(latest, current) <= 0) return { ...initialState(current), status: 'current', latest, checkedAt };
    const root = npm ? await globalRoot(npm, { execFileFn }) : null;
    const kind = kindOf ? kindOf(root) : installKind({ appDir, globalRoot: root });
    const canInstall = kind === 'global' && npm !== null && (await canVerifyReleases(npm, { execFileFn }));
    // Without the launcher's npm, or when it names no global folder, the app can't tell how it was installed: the global command is the likely one.
    const command = canInstall ? null : manualCommand(root ? kind : 'global', latest, platform);
    return { status: 'available', current, latest, canInstall, command, message: null, checkedAt };
  } catch (error) {
    return { ...initialState(current), status: 'error', message: error instanceof Error ? error.message : String(error), checkedAt };
  }
}

/** What "Update and restart" does, said before it does it. @param {string} latest */
const whatUpdatingDoes = (latest) =>
  `Query quits, checks that ${latest} is the release this project published, installs it and opens again. ` +
  `Your data is copied aside before ${latest} first opens it, because it may update the database, and an older version can't open it after that.`;

/**
 * The confirmation before the menu's "Update to <version>…".
 * @param {{ current: string; latest: string }} versions
 * @returns {Electron.MessageBoxOptions}
 */
export function confirmUpdatePrompt({ current, latest }) {
  return { type: 'question', buttons: ['Update and restart', 'Cancel'], defaultId: 0, cancelId: 1, message: `Update Query from ${current} to ${latest}?`, detail: whatUpdatingDoes(latest) };
}

/**
 * The dialog when a check finds a new version (once per version) or the menu's check ends.
 * Its "Update and restart" is the confirmation too: it says what confirmUpdatePrompt says.
 * @param {UpdateState} state
 * @returns {Electron.MessageBoxOptions}
 */
export function resultPrompt(state) {
  if (state.status === 'available' && state.latest) {
    return state.canInstall
      ? { type: 'info', buttons: ['Update and restart', 'Later'], defaultId: 0, cancelId: 1, message: `Query ${state.latest} is available`, detail: `You have ${state.current}. ${whatUpdatingDoes(state.latest)}` }
      : { type: 'info', buttons: ['OK'], message: `Query ${state.latest} is available`, detail: `You have ${state.current}. To update, quit Query and run:\n\n${state.command}` };
  }
  if (state.status === 'current') return { type: 'info', buttons: ['OK'], message: "You're up to date", detail: `Query ${state.current} is the latest version.` };
  return { type: 'warning', buttons: ['OK'], message: "Couldn't check for updates", detail: state.message ?? '' };
}
