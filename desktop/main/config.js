import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './files.js';
import { DEFAULT_PORT, parsePort } from './port.js';

/**
 * The app's local config: <userData>/config.json, what the app needs before
 * its database is reachable and nothing secret (secrets.js holds the
 * passwords). Versioned and validated on read: a file a newer app wrote
 * (higher version) is refused rather than misread, keys this version doesn't
 * know are ignored and kept when it writes.
 */

export const CONFIG_FILE = 'config.json';
export const CONFIG_VERSION = 1;

/**
 * @typedef {{ email: string; company?: string }} Profile who the app signs in as, and the
 *   company or team name the setup screen was given (first-run.js saves it once)
 * @typedef {{ x?: number; y?: number; width: number; height: number; maximized: boolean }} WindowState
 * @typedef {object} Config
 * @property {1} version
 * @property {Profile | null} profile null until set up
 * @property {number} port
 * @property {WindowState | null} window
 * @property {string} [lastVersion] the app version that last migrated the database: another one
 *   copies it aside first (snapshot.js)
 * @property {true} [guidedSetupOpened] the first window opened on the guided setup; later ones open the app
 * @property {{ dismissedVersion: string }} [updates] the new version whose dialog got "Later":
 *   automatic checks don't show it again; the menu's check still does
 */

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const MAX_COMPANY = 200;

/** @returns {Config} */
export function defaultConfig() {
  return { version: CONFIG_VERSION, profile: null, port: DEFAULT_PORT, window: null };
}

/** @param {unknown} value */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @param {unknown} raw the parsed JSON
 * @param {string} file for messages
 * @returns {Config}
 */
export function parseConfig(raw, file) {
  /** @param {string} problem */
  const invalid = (problem) => new Error(`${file} is not a valid Query config: ${problem}.`);
  if (!isObject(raw)) throw invalid('it must hold a JSON object');
  const config = /** @type {Record<string, unknown>} */ (raw);
  if (config.version !== CONFIG_VERSION) {
    if (Number.isInteger(config.version) && /** @type {number} */ (config.version) > CONFIG_VERSION) {
      throw new Error(`${file} was written by a newer version of Query: update Query to continue.`);
    }
    throw invalid(`"version" must be ${CONFIG_VERSION}`);
  }

  /** @type {Config['profile']} */
  let profile = null;
  if (config.profile !== undefined && config.profile !== null) {
    if (!isObject(config.profile)) throw invalid('"profile" must be an object');
    const { email, company } = /** @type {Record<string, unknown>} */ (config.profile);
    if (typeof email !== 'string' || !EMAIL.test(email)) throw invalid('"profile.email" must be an email address');
    if (company !== undefined && (typeof company !== 'string' || company.length > MAX_COMPANY)) throw invalid('"profile.company" must be a name');
    profile = { email, ...(typeof company === 'string' && company.trim() !== '' && { company: company.trim() }) };
  }

  let port;
  try {
    port = parsePort(config.port);
  } catch (error) {
    throw invalid(`"port": ${/** @type {Error} */ (error).message}`);
  }

  /** @type {Config['window']} */
  let window = null;
  // Window state is a convenience: a bad one is dropped, not a reason to refuse the start.
  if (isObject(config.window)) {
    const { x, y, width, height, maximized } = /** @type {Record<string, unknown>} */ (config.window);
    if (Number.isInteger(width) && Number.isInteger(height)) {
      window = { width: /** @type {number} */ (width), height: /** @type {number} */ (height), maximized: maximized === true };
      if (Number.isInteger(x) && Number.isInteger(y)) Object.assign(window, { x, y });
    }
  }

  // Conveniences, like the window state: anything else is dropped.
  const dismissed = isObject(config.updates) ? /** @type {Record<string, unknown>} */ (config.updates).dismissedVersion : undefined;
  return {
    version: CONFIG_VERSION,
    profile,
    port,
    window,
    ...(typeof config.lastVersion === 'string' && config.lastVersion !== '' && { lastVersion: config.lastVersion }),
    ...(config.guidedSetupOpened === true && { guidedSetupOpened: /** @type {const} */ (true) }),
    ...(typeof dismissed === 'string' && { updates: { dismissedVersion: dismissed } }),
  };
}

/**
 * @param {string} userDataDir
 * @returns {{ config: Config; file: string; existed: boolean }}
 */
export function readConfig(userDataDir) {
  const file = path.join(userDataDir, CONFIG_FILE);
  if (!existsSync(file)) return { config: defaultConfig(), file, existed: false };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${/** @type {Error} */ (error).message}`);
  }
  return { config: parseConfig(raw, file), file, existed: true };
}

/**
 * Sets top-level keys of the config file, keeping the ones this version
 * doesn't know. Validated before it is written.
 * @param {string} userDataDir
 * @param {Partial<Omit<Config, 'version'>>} changes
 */
export function updateConfig(userDataDir, changes) {
  const file = path.join(userDataDir, CONFIG_FILE);
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : defaultConfig();
  const next = { ...current, ...changes, version: CONFIG_VERSION };
  parseConfig(next, file);
  mkdirSync(userDataDir, { recursive: true });
  writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n');
}

/**
 * The saved window bounds to open with: the size always, the position only
 * while enough of the window lands on a display that is still connected
 * (an unplugged monitor would otherwise open it off-screen).
 * @param {WindowState | null} saved
 * @param {{ x: number; y: number; width: number; height: number }[]} workAreas
 * @returns {{ x?: number; y?: number; width: number; height: number; maximized: boolean } | null}
 */
export function restoredWindow(saved, workAreas) {
  if (!saved) return null;
  const width = Math.max(720, saved.width);
  const height = Math.max(480, saved.height);
  const { x, y } = saved;
  if (x === undefined || y === undefined) return { width, height, maximized: saved.maximized };
  const visible = workAreas.some((area) => {
    const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
    const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
    return overlapX >= 100 && overlapY >= 100;
  });
  return visible ? { x, y, width, height, maximized: saved.maximized } : { width, height, maximized: saved.maximized };
}
