import { BrowserWindow, ipcMain, session } from 'electron';
import { fileURLToPath } from 'node:url';
import { windowIcon } from './app-icon.js';
import { readConfig, updateConfig } from './config.js';

/** @import { Config, Profile } from './config.js' */
/** @import { ReadyCheck } from './ready-checks.js' */

/**
 * The first-run setup screen: before there is a database or a server, a
 * local page (setup/, not the web app) says what Query is and what setting
 * it up takes, asks the name of whoever is using this computer, and shows the ready checks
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
const MAX_NAME = 100;

/** The domain of the address the app signs in as. Reserved (RFC 6761): it is nobody's mailbox, and no mail can go to it. */
export const LOCAL_DOMAIN = 'desktop.localhost';

/**
 * The address the app signs in as, made from the name. The server knows people
 * by email address; a desktop install has one person and sends no mail, so
 * nobody is asked for theirs. The name's letters and digits, without accents,
 * as plain ASCII: the address travels in a request header (request-policy.js),
 * and the server takes no "+tag". A name with none of those is "me".
 * @param {string} name
 */
export function localEmail(name) {
  const local = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64)
    .replace(/\.+$/, '');
  return `${local || 'me'}@${LOCAL_DOMAIN}`;
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * @typedef {'form' | 'name'} Field
 * @typedef {{ ok: true; profile: Profile } | { ok: false; errors: Partial<Record<Field, string>> }} SetupAnswers
 */

/**
 * What the page sent, checked: a name. The profile is the name and the
 * address made from it.
 * @param {unknown} raw
 * @returns {SetupAnswers}
 */
export function validateSetupAnswers(raw) {
  const answers = typeof raw === 'object' && raw !== null ? /** @type {Record<string, unknown>} */ (raw) : {};
  // One line of text: no control or invisible characters, spaces as typed once.
  const name = typeof answers.name === 'string' ? answers.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim() : '';
  if (name === '') return { ok: false, errors: { name: 'Enter your name.' } };
  if (name.length > MAX_NAME) return { ok: false, errors: { name: `Use a shorter name (${MAX_NAME} characters at most).` } };
  return { ok: true, profile: { email: localEmail(name), name } };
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
