import { BrowserWindow, ipcMain, session } from 'electron';
import { fileURLToPath } from 'node:url';
import { windowIcon } from './app-icon.js';
import { readConfig, updateConfig } from './config.js';

/** @import { Config, Profile } from './config.js' */
/** @import { ReadyCheck } from './ready-checks.js' */

/**
 * The first-run setup screen: before there is a database or a server, a
 * local page (setup/, not the web app) says what Query is and what setting
 * it up takes, asks who is using this computer, and shows the ready checks
 * (ready-checks.js) while the app starts. It is the desktop app's stand-in
 * for the self-host bundle's .env file and setup link: everything after it
 * (the AI provider, the data to ask about) is the web app's own guided
 * setup, the same on every install.
 *
 * Nothing is saved until the answers are sent and the checks pass. Later
 * launches, which have a profile, skip the screen. The page runs sandboxed
 * with no Node, on a session of its own that keeps nothing; its preload
 * (preload/setup.cjs) exposes queryDesktop.setup, and main validates what it
 * sends, since the page's own checks are only for show.
 *
 * The screen stays open, showing the checks, until the app's window
 * replaces it (close()): the first start runs initdb and every migration
 * with no other window to show, and closing the last window quits the app.
 */

export const SUBMIT_CHANNEL = 'query-desktop:setup:submit';
// Main to page: the database check, as the start reports it.
export const CHECK_CHANNEL = 'query-desktop:setup:check';
const PAGE = fileURLToPath(new URL('../setup/index.html', import.meta.url));
const PRELOAD = fileURLToPath(new URL('../preload/setup.cjs', import.meta.url));
const PARTITION = 'query-desktop-setup';
const MAX_EMAIL = 254;
const MAX_COMPANY = 200;

/**
 * The server's check (isEmailAddress, src/lib/auth/validation.ts), stricter
 * than config.js's: an address the server refuses would sign nobody in, at
 * every launch, with no way back to this screen.
 * @param {string} email
 */
export function isEmailAddress(email) {
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length > 0 && !/[\s<>()[\]\\,;:"]/.test(local) && /^[\p{L}\p{M}\p{N}-]+(\.[\p{L}\p{M}\p{N}-]+)+$/u.test(domain);
}

/**
 * Why the app couldn't sign in with an address the check above takes, or null:
 * - The server signs in no "+tag" address, by any method (isPlusAddressed,
 *   src/lib/auth/validation.ts).
 * - The address travels in a request header (request-policy.js), where the
 *   window and the server only agree on ASCII.
 * @param {string} email
 * @returns {string | null}
 */
export function signInProblem(email) {
  if (email.split('@')[0].includes('+')) return 'Enter your address without the + part: ada@example.com, not ada+query@example.com.';
  if (!/^[\x21-\x7e]+$/.test(email)) return "Query can't sign in with this address yet: use one without accented or non-Latin letters.";
  return null;
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * @typedef {'form' | 'email' | 'company'} Field
 * @typedef {{ ok: true; profile: Profile } | { ok: false; errors: Partial<Record<Field, string>> }} SetupAnswers
 */

/**
 * What the page sent, checked: an email address, and optionally a company or
 * team name.
 * @param {unknown} raw
 * @returns {SetupAnswers}
 */
export function validateSetupAnswers(raw) {
  const answers = typeof raw === 'object' && raw !== null ? /** @type {Record<string, unknown>} */ (raw) : {};
  /** @type {Partial<Record<Field, string>>} */
  const errors = {};
  // Lower case, as the server stores addresses: one spelling in the config, the header and the database.
  const email = typeof answers.email === 'string' ? answers.email.trim().toLowerCase() : '';
  if (email === '') errors.email = 'Enter your email address.';
  else if (email.length > MAX_EMAIL || !isEmailAddress(email)) errors.email = 'Enter an email address like ada@example.com.';
  else {
    const problem = signInProblem(email);
    if (problem) errors.email = problem;
  }
  const company = typeof answers.company === 'string' ? answers.company.trim() : '';
  if (company.length > MAX_COMPANY) errors.company = `Use a shorter name (${MAX_COMPANY} characters at most).`;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, profile: { email, ...(company !== '' && { company }) } };
}

/**
 * @typedef {object} Setup
 * @property {Profile} profile who the app signs in as
 * @property {Config} config the config to start with
 * @property {boolean} firstRun whether the setup screen just ran
 * @property {() => void} close closes the setup screen, if one is open
 * @property {(check: ReadyCheck) => void} report shows the start's own check (the database) on the screen, if open
 */

/**
 * The profile and config to start with: the config's, or the setup screen's
 * answers on a first start. Null when the screen was closed without
 * finishing: the app is quitting (no window is left).
 * @param {{ userDataDir: string; config: Config; readyChecks: () => Promise<ReadyCheck[]>; show?: boolean }} options
 *   show false: the screen is never shown (the smoke test's, which answers it itself)
 * @returns {Promise<Setup | null>}
 */
export async function setUpIfNeeded(options) {
  const { config } = options;
  if (config.profile) return { profile: config.profile, config, firstRun: false, close: () => {}, report: () => {} };
  return runSetupWizard(options);
}

/**
 * @param {{ userDataDir: string; config: Config; readyChecks: () => Promise<ReadyCheck[]>; show?: boolean }} options
 * @returns {Promise<Setup | null>}
 */
function runSetupWizard({ userDataDir, readyChecks, show = true }) {
  return new Promise((resolve) => {
    const ses = session.fromPartition(PARTITION);
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    const window = new BrowserWindow({
      width: 560,
      height: 680,
      minWidth: 420,
      minHeight: 520,
      show: false,
      title: 'Set up Query',
      ...windowIcon(),
      webPreferences: { preload: PRELOAD, partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false },
    });
    const contents = window.webContents;
    // One local page: nothing navigates, and nothing opens.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());

    /** @type {Setup | null} */
    let done = null;
    /** @type {ReadyCheck[]} */
    let doneChecks = [];
    let working = false;

    /** @param {Profile} profile */
    const finish = async (profile) => {
      const checks = await readyChecks();
      if (checks.some((check) => check.status !== 'ok')) return { ok: false, checks };
      let startConfig;
      try {
        updateConfig(userDataDir, { profile });
        startConfig = readConfig(userDataDir).config;
      } catch (error) {
        console.error('[query-desktop] The setup answers were not saved:', error);
        return { ok: false, errors: { form: `Your answers couldn't be saved: ${messageOf(error)}` } };
      }
      done = {
        profile,
        config: startConfig,
        firstRun: true,
        close: () => {
          if (!window.isDestroyed()) window.close();
        },
        report: (check) => {
          if (!window.isDestroyed()) contents.send(CHECK_CHANNEL, check);
        },
      };
      doneChecks = checks;
      resolve(done);
      return { ok: true, checks };
    };

    // This window's page only, its top frame.
    ipcMain.handle(SUBMIT_CHANNEL, async (event, raw) => {
      if (event.sender !== contents || !event.senderFrame || event.senderFrame.parent !== null) throw new Error('Not the setup screen');
      if (done) return { ok: true, checks: doneChecks };
      if (working) return { ok: false, errors: { form: 'Already setting up.' } };
      const answers = validateSetupAnswers(raw);
      if (!answers.ok) return answers;
      working = true;
      try {
        return await finish(answers.profile);
      } finally {
        working = false;
      }
    });

    window.once('closed', () => {
      ipcMain.removeHandler(SUBMIT_CHANNEL);
      if (!done) resolve(null);
    });
    if (show) window.once('ready-to-show', () => window.show());
    window.loadFile(PAGE).catch((error) => console.error('[query-desktop] The setup screen could not load:', error));
  });
}
