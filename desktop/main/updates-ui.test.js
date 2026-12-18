import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
vi.mock('electron', () => ({ dialog: { showMessageBox: electron.showMessageBox } }));
// A helper that starts: its 'spawn' event comes, as a real child's does.
const child = vi.hoisted(() => ({
  spawn: vi.fn(() => ({ unref: vi.fn(), once: (/** @type {string} */ event, /** @type {() => void} */ listener) => void (event === 'spawn' && queueMicrotask(listener)) })),
  execFile: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({ ...(await importOriginal()), spawn: child.spawn, execFile: child.execFile }));

const { UPDATE_RESULT_FILE, setUpUpdates, takeUpdateResult } = await import('./updates-ui.js');
const { readConfig, updateConfig } = await import('./config.js');

/** @type {string} */
let dir;
beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(path.join(tmpdir(), 'qd-updates-ui-'));
  updateConfig(dir, {});
  electron.showMessageBox.mockReset().mockResolvedValue({ response: 1 });
  child.spawn.mockClear();
  child.execFile.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** @param {string} version */
const registry = (version) => vi.fn(async () => new Response(JSON.stringify({ version }), { status: 200 }));

/** @param {{ latest?: string; env?: NodeJS.ProcessEnv; appDir?: string }} [options] */
function updates({ latest = '0.2.0', env = {}, appDir = '/g/app' } = {}) {
  const quit = vi.fn();
  const onChange = vi.fn();
  const api = setUpUpdates({ userDataDir: dir, logsDir: dir, appDir, version: '0.1.0', window: () => null, quit, env, fetch: /** @type {any} */ (registry(latest)), onChange });
  return { api, quit, onChange };
}

/** An app that is npm's global install, started by the launcher: one that can update itself. */
function globalInstall() {
  const root = path.join(dir, 'lib', 'node_modules');
  const appDir = path.join(root, '@stackblitz', 'query-desktop');
  mkdirSync(appDir, { recursive: true });
  // npm's global folder, and an npm that says where a release was built.
  child.execFile.mockImplementation((_command, args, _options, callback) => callback(null, args.includes('root') ? `${root}\n` : '[--include-attestations]', ''));
  const npm = { node: '/n/bin/node', cli: '/n/lib/node_modules/npm/bin/npm-cli.js' };
  return { appDir, npm, env: { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', QUERY_DESKTOP_NODE: npm.node, QUERY_DESKTOP_NPM_CLI: npm.cli } };
}

/** What the last spawn was given: the helper's copy and its job, removed again as the helper would. */
function handedOver() {
  const [command, [helper, jobFile], options] = /** @type {[string, string[], import('node:child_process').SpawnOptions]} */ (/** @type {unknown} */ (child.spawn.mock.calls.at(-1)));
  const job = JSON.parse(readFileSync(jobFile, 'utf8'));
  const helperSource = readFileSync(helper, 'utf8');
  rmSync(path.dirname(jobFile), { recursive: true, force: true });
  return { command, helper, jobFile, options, job, helperSource };
}

describe('takeUpdateResult', () => {
  it("reads the last update's outcome once", () => {
    writeFileSync(path.join(dir, UPDATE_RESULT_FILE), JSON.stringify({ from: '0.1.0', version: '0.2.0', ok: false, message: 'no' }));
    expect(takeUpdateResult(dir)).toMatchObject({ version: '0.2.0', ok: false });
    expect(takeUpdateResult(dir)).toBeNull();
    writeFileSync(path.join(dir, UPDATE_RESULT_FILE), 'not json');
    expect(takeUpdateResult(dir)).toBeNull();
    expect(existsSync(path.join(dir, UPDATE_RESULT_FILE))).toBe(false);
  });
});

describe('setUpUpdates', () => {
  it('checks soon after start, tells the menu, and shows a new version once', async () => {
    const { api, onChange } = updates();
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(api.state()).toMatchObject({ status: 'available', latest: '0.2.0', canInstall: false });
    expect(onChange).toHaveBeenLastCalledWith(api.state());
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    expect(electron.showMessageBox.mock.calls[0][0]).toMatchObject({ message: 'Query 0.2.0 is available' });
    // Seen: the next day's check keeps quiet about the same version.
    expect(readConfig(dir).config.updates).toEqual({ dismissedVersion: '0.2.0' });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it("keeps quiet when there is nothing new, unless the menu asked", async () => {
    const { api } = updates({ latest: '0.1.0' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    await api.checkFromMenu();
    expect(electron.showMessageBox.mock.calls[0][0]).toMatchObject({ message: "You're up to date" });
  });

  it("shows the command, and starts nothing, when the launcher's npm isn't known", async () => {
    const { api, quit } = updates();
    await api.checkFromMenu();
    await api.installFromMenu();
    expect(electron.showMessageBox.mock.calls.at(-1)?.[0]).toMatchObject({ message: "Query couldn't update", detail: 'Update from a terminal: npm i -g @stackblitz/query-desktop@0.2.0' });
    expect(child.spawn).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('Update and restart hands the update to the helper, outside the package it replaces, and quits', async () => {
    const { appDir, npm, env } = globalInstall();
    const { api, quit } = updates({ env, appDir });
    // The offer's own button: no second question.
    electron.showMessageBox.mockResolvedValue({ response: 0 });
    await api.checkFromMenu();
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
    expect(electron.showMessageBox.mock.calls[0][0]).toMatchObject({ message: 'Query 0.2.0 is available', buttons: ['Update and restart', 'Later'] });

    expect(child.spawn).toHaveBeenCalledTimes(1);
    const { command, helper, jobFile, options, job, helperSource } = handedOver();
    expect(command).toBe(npm.node);
    expect(path.dirname(helper)).toBe(path.dirname(jobFile));
    expect(path.relative(appDir, helper).startsWith('..')).toBe(true);
    expect(helperSource).toBe(readFileSync(new URL('./update-helper.mjs', import.meta.url), 'utf8'));
    expect(job).toEqual({
      parentPid: process.pid,
      npm,
      packageName: '@stackblitz/query-desktop',
      from: '0.1.0',
      version: '0.2.0',
      bin: path.join(appDir, 'bin', 'query-desktop.js'),
      logFile: path.join(dir, 'update.log'),
      resultFile: path.join(dir, UPDATE_RESULT_FILE),
      workDir: path.join(dir, 'tmp'),
    });
    // In the app's own data folder, which is the user's alone: not the system's temp folder.
    expect(path.dirname(path.dirname(helper))).toBe(path.join(dir, 'tmp'));
    // Detached, so it outlives the app; as plain Node, not as Electron's.
    expect(options).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(options).not.toHaveProperty('shell');
    expect(options.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');

    expect(quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(quit).toHaveBeenCalledTimes(1);
    // A second click while it quits starts no second helper.
    await api.installFromMenu();
    expect(child.spawn).toHaveBeenCalledTimes(1);
    expect(electron.showMessageBox.mock.calls.at(-1)?.[0]).toMatchObject({ detail: 'The update is already being installed.' });
  });

  it("the menu's Update to… asks first, and Cancel or Later starts nothing", async () => {
    const { appDir, env } = globalInstall();
    const { api, quit } = updates({ env, appDir });
    // Later, on the automatic check: remembered, and nothing starts.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(readConfig(dir).config.updates).toEqual({ dismissedVersion: '0.2.0' });
    // The menu item stays: it asks, and Cancel leaves the app as it is.
    await api.installFromMenu();
    expect(electron.showMessageBox.mock.calls.at(-1)?.[0]).toMatchObject({ message: 'Update Query from 0.1.0 to 0.2.0?', buttons: ['Update and restart', 'Cancel'] });
    expect(child.spawn).not.toHaveBeenCalled();
    electron.showMessageBox.mockResolvedValue({ response: 0 });
    await api.installFromMenu();
    expect(child.spawn).toHaveBeenCalledTimes(1);
    expect(handedOver().job).toMatchObject({ from: '0.1.0', version: '0.2.0' });
    await vi.advanceTimersByTimeAsync(200);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('says once, on the next start, that an update failed', async () => {
    writeFileSync(path.join(dir, UPDATE_RESULT_FILE), JSON.stringify({ from: '0.1.0', version: '0.2.0', ok: false, message: "It wasn't this project's release." }));
    const { api } = updates();
    await api.reportLastUpdate();
    expect(electron.showMessageBox.mock.calls[0][0]).toMatchObject({ message: "Query couldn't update to 0.2.0", detail: "You're still on 0.1.0. It wasn't this project's release." });
    await api.reportLastUpdate();
    expect(electron.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it('keeps a successful update to itself', async () => {
    writeFileSync(path.join(dir, UPDATE_RESULT_FILE), JSON.stringify({ from: '0.1.0', version: '0.2.0', ok: true, message: null }));
    await updates().api.reportLastUpdate();
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(readFileSync(path.join(dir, 'config.json'), 'utf8')).toContain('"version": 1');
  });
});

describe('setUpUpdates, when something goes wrong', () => {
  it("says the update didn't start when the helper can't be started, and stays open", async () => {
    const { appDir, env } = globalInstall();
    const { api, quit } = updates({ env, appDir });
    electron.showMessageBox.mockResolvedValue({ response: 0 });
    child.spawn.mockImplementationOnce(() => {
      throw new Error('spawn EACCES');
    });
    await api.checkFromMenu();
    expect(electron.showMessageBox.mock.calls.at(-1)?.[0]).toMatchObject({ message: "Query couldn't update", detail: "The update didn't start: spawn EACCES" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quit).not.toHaveBeenCalled();
    // And it can be tried again.
    await api.installFromMenu();
    expect(child.spawn).toHaveBeenCalledTimes(2);
    handedOver();
  });

  it('has nothing to install before a check found something', async () => {
    const { api } = updates({ latest: '0.1.0' });
    await api.installFromMenu();
    expect(electron.showMessageBox.mock.calls.at(-1)?.[0]).toMatchObject({ detail: 'There is no update to install. Check again.' });
    expect(child.spawn).not.toHaveBeenCalled();
  });

  it('keeps a failed automatic check to the log, and a failed manual one in front of the user', async () => {
    const quit = vi.fn();
    const log = { write: vi.fn() };
    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const api = setUpUpdates({ userDataDir: dir, logsDir: dir, appDir: '/g/app', version: '0.1.0', window: () => null, quit, env: {}, fetch: /** @type {any} */ (offline), log: /** @type {any} */ (log) });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(log.write).toHaveBeenCalledWith("[updates] Couldn't reach the npm registry. Check your connection.\n");
    await api.checkFromMenu();
    expect(electron.showMessageBox.mock.calls[0][0]).toMatchObject({ type: 'warning', message: "Couldn't check for updates", detail: "Couldn't reach the npm registry. Check your connection." });
  });

  it("puts its dialogs on the app's window while there is one", async () => {
    const live = { isDestroyed: () => false };
    /** @type {{ isDestroyed: () => boolean } | null} */
    let current = live;
    const api = setUpUpdates({ userDataDir: dir, logsDir: dir, appDir: '/g/app', version: '0.1.0', window: () => /** @type {any} */ (current), quit: vi.fn(), env: {}, fetch: /** @type {any} */ (registry('0.1.0')) });
    await api.checkFromMenu();
    expect(electron.showMessageBox.mock.calls[0][0]).toBe(live);
    expect(electron.showMessageBox.mock.calls[0][1]).toMatchObject({ message: "You're up to date" });
    // Closed since: a dialog of its own.
    current = { isDestroyed: () => true };
    await api.checkFromMenu();
    expect(electron.showMessageBox.mock.calls[1][0]).toMatchObject({ message: "You're up to date" });
  });

  it('runs one check at a time, however often it is asked', async () => {
    const fetch = registry('0.1.0');
    const api = setUpUpdates({ userDataDir: dir, logsDir: dir, appDir: '/g/app', version: '0.1.0', window: () => null, quit: vi.fn(), env: {}, fetch: /** @type {any} */ (fetch) });
    await Promise.all([api.checkFromMenu(), api.checkFromMenu()]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await api.checkFromMenu();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
