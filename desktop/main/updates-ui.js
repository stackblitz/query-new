import { dialog } from 'electron';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, updateConfig } from './config.js';
import { CHECK_INTERVAL_MS, PACKAGE_NAME, checkForUpdate, confirmUpdatePrompt, initialState, npmFromEnv, resultPrompt } from './updates.js';

/** @import { UpdateState } from './updates.js' */
/** @import { Writable } from 'node:stream' */

/**
 * The Electron side of updates: a check soon after start and once a day, a
 * dialog once per new version, the menu's Check for Updates…, and Update and
 * restart, which hands over to update-helper.mjs and quits. Native dialogs
 * and the menu only: the web app is the same one a server install shows, and
 * knows nothing of the shell.
 */

export const UPDATE_RESULT_FILE = 'update-result.json';
const FIRST_CHECK_DELAY_MS = 15_000;
const HELPER = fileURLToPath(new URL('./update-helper.mjs', import.meta.url));

/**
 * The previous update's outcome, once: read and removed at start.
 * @param {string} userDataDir
 * @returns {{ from: string; version: string; ok: boolean; message: string | null } | null}
 */
export function takeUpdateResult(userDataDir) {
  const file = path.join(userDataDir, UPDATE_RESULT_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * @param {{
 *   userDataDir: string;
 *   logsDir: string;
 *   appDir: string;
 *   version: string;
 *   window: () => Electron.BrowserWindow | null;
 *   quit: () => void;
 *   log?: Writable;
 *   env?: NodeJS.ProcessEnv;
 *   fetch?: typeof globalThis.fetch;
 *   onChange?: (state: UpdateState) => void;
 * }} context
 *   fetch: the session's, so the check follows the system's proxy settings; onChange: each new state, for the menu (app-menu.js updateMenuItem)
 */
export function setUpUpdates(context) {
  const { userDataDir, logsDir, appDir, version, window, quit, log, env = process.env, fetch, onChange } = context;
  const npm = npmFromEnv(env);
  /** @type {UpdateState} */
  let state = initialState(version);
  /** @type {Promise<UpdateState> | null} */
  let running = null;
  let installing = false;

  /** @param {UpdateState} next */
  const setState = (next) => {
    state = next;
    onChange?.(state);
  };

  /** @param {Electron.MessageBoxOptions} options */
  const ask = (options) => {
    const win = window();
    return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  };

  const check = () => {
    running ??= (async () => {
      setState({ ...state, status: 'checking' });
      setState(await checkForUpdate({ current: version, npm, appDir, fetch }));
      if (state.status === 'error') log?.write(`[updates] ${state.message}\n`);
      return state;
    })().finally(() => (running = null));
    return running;
  };

  /**
   * @param {{ confirmed?: boolean }} [options] confirmed: the dialog that offered the update was the confirmation
   * @returns {Promise<{ status: 'restarting' } | { status: 'canceled' } | { status: 'error'; message: string }>}
   */
  const install = async ({ confirmed = false } = {}) => {
    if (installing) return { status: 'error', message: 'The update is already being installed.' };
    if (state.status !== 'available' || !state.latest) return { status: 'error', message: 'There is no update to install. Check again.' };
    if (!state.canInstall || !npm) return { status: 'error', message: `Update from a terminal: ${state.command}` };
    const latest = state.latest;
    if (!confirmed) {
      const { response } = await ask(confirmUpdatePrompt({ current: version, latest }));
      if (response !== 0) return { status: 'canceled' };
    }
    if (installing) return { status: 'error', message: 'The update is already being installed.' };
    installing = true;
    try {
      // A folder of its own (0700) in the app's data folder, not the system's temp folder, which is
      // shared on Linux: the helper removes it when it is done.
      const workDir = path.join(userDataDir, 'tmp');
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const work = mkdtempSync(path.join(workDir, 'query-desktop-helper-'));
      const helper = path.join(work, 'update-helper.mjs');
      copyFileSync(HELPER, helper);
      const job = path.join(work, 'job.json');
      writeFileSync(
        job,
        JSON.stringify({
          parentPid: process.pid,
          npm,
          packageName: PACKAGE_NAME,
          from: version,
          version: latest,
          bin: path.join(appDir, 'bin', 'query-desktop.js'),
          logFile: path.join(logsDir, 'update.log'),
          resultFile: path.join(userDataDir, UPDATE_RESULT_FILE),
          workDir,
        }),
      );
      const childEnv = { ...env };
      delete childEnv.ELECTRON_RUN_AS_NODE;
      const child = spawn(npm.node, [helper, job], { detached: true, stdio: 'ignore', cwd: os.homedir(), env: childEnv, windowsHide: true });
      // Quit only once the helper runs: without it nothing would start the app again.
      await new Promise((resolve, reject) => {
        child.once('spawn', () => resolve(undefined));
        child.once('error', reject);
      });
      child.unref();
      setTimeout(quit, 200);
      return { status: 'restarting' };
    } catch (error) {
      installing = false;
      return { status: 'error', message: `The update didn't start: ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  /**
   * Install, saying in a dialog what went wrong.
   * @param {{ confirmed?: boolean }} [options]
   */
  const installAndTell = async (options) => {
    const outcome = await install(options);
    if (outcome.status === 'error') await ask({ type: 'warning', buttons: ['OK'], message: "Query couldn't update", detail: outcome.message });
  };

  /**
   * A finished check's dialog. Automatic checks show a version once (Later,
   * or OK on one to update from a terminal, remembers it) and keep quiet about
   * everything else; the menu's always answers.
   * @param {{ interactive: boolean }} options
   */
  const checkAndTell = async ({ interactive }) => {
    const result = await check();
    if (!interactive && (result.status !== 'available' || readConfig(userDataDir).config.updates?.dismissedVersion === result.latest)) return;
    const { response } = await ask(resultPrompt(result));
    if (result.status !== 'available') return;
    if (result.canInstall && response === 0) {
      await installAndTell({ confirmed: true });
    } else if (!interactive && result.latest) {
      updateConfig(userDataDir, { updates: { dismissedVersion: result.latest } });
    }
  };

  const quietly = () => void checkAndTell({ interactive: false }).catch((error) => log?.write(`[updates] ${error instanceof Error ? error.message : String(error)}\n`));
  const first = setTimeout(quietly, FIRST_CHECK_DELAY_MS);
  const daily = setInterval(quietly, CHECK_INTERVAL_MS);
  first.unref?.();
  daily.unref?.();

  return {
    /** The menu's Check for Updates…. */
    checkFromMenu: () => checkAndTell({ interactive: true }),
    /** The menu's Update to <version>…. */
    installFromMenu: () => installAndTell(),
    state: () => state,
    /** What the last update did, said once on the start after it. */
    reportLastUpdate: async () => {
      const result = takeUpdateResult(userDataDir);
      if (!result || result.ok) return;
      await ask({ type: 'warning', buttons: ['OK'], message: `Query couldn't update to ${result.version}`, detail: `You're still on ${version}. ${result.message ?? ''}` });
    },
  };
}
