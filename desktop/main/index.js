import { BrowserWindow, app, dialog, net, safeStorage, screen, shell } from 'electron';
import { spawn } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setUpAppIcon } from './app-icon.js';
import { setUpAppMenu, updateMenuItem } from './app-menu.js';
import { defaultConfig, readConfig, restoredWindow, updateConfig } from './config.js';
import { prepareFirstRun } from './first-run.js';
import { isStaleBundle } from './mac-bundle.js';
import { SchemaNewerError, migrateDatabase } from './migrate.js';
import { assertPortFree } from './port.js';
import { recoverPostmasterPid, startEmbeddedPostgres } from './postgres.js';
import { DATABASE_CHECK, runReadyChecks } from './ready-checks.js';
import { isAppUrl, isSignInUrl } from './request-policy.js';
import { KeychainUnavailableError, loadSecrets } from './secrets.js';
import { appUrlFor, migrateEnv, newTrustedHeader, serverEnv } from './server-env.js';
import { startServer, stopServer, waitForHealth } from './server-process.js';
import { setUpIfNeeded } from './setup-wizard.js';
import { SMOKE_EMAIL, SMOKE_NAME, isSmokeRun, runSmoke, smokeDir } from './smoke.js';
import { snapshotBeforeUpdate, snapshotServed } from './snapshot.js';
import { setUpUpdates } from './updates-ui.js';
import { cutOffAppSession, adoptSignIn, clearSessionCookies, createAppWindow, guardNavigation, setUpAppSession } from './window.js';

/** @import { ServerHandle } from './server-process.js' */
/** @import { EmbeddedDatabase } from './postgres.js' */
/** @import { Secrets } from './secrets.js' */

// The desktop app's main process. It is the self-host bundle without Docker:
// it starts Postgres (postgres.js), migrates it, and starts the same server
// the Docker image runs, in the same mode, on 127.0.0.1 with Electron's own
// Node, then opens a window on it. What a self-hoster does by hand, it does
// itself: the secrets of selfhost/.env are made once and kept in the OS
// keychain (secrets.js), and the first owner and Company & sign-in come from
// the setup screen (setup-wizard.js, first-run.js). Sign-in is the server's
// trusted-header method, the shell being the proxy (request-policy.js): the
// shell signs in, and its window opens with that sign-in. One app per user: a
// second launch focuses the first.
// Quitting, or closing the last window, stops the server, then Postgres.

// npm run build:server puts the server here; QUERY_DESKTOP_SERVER_DIR points elsewhere in development.
const SERVER_DIR = process.env.QUERY_DESKTOP_SERVER_DIR || fileURLToPath(new URL('../server', import.meta.url));
// The package's folder: what an update replaces (updates.js installKind).
const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
// The package's version, not app.getVersion(): that is the macOS bundle's,
// which is the older one after `npm install -g` (handOverIfStale).
const VERSION = /** @type {string} */ (JSON.parse(readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version);
const GUIDED_SETUP_PATH = '/get-started';

// Everything the app keeps is in one folder (README.md, "Where your data
// lives"), named for the package: "Query" alone could be another app's.
// QUERY_DESKTOP_USER_DATA_DIR gives a checkout a folder of its own.
app.setName('Query');
app.setPath('userData', process.env.QUERY_DESKTOP_USER_DATA_DIR || path.join(app.getPath('appData'), 'query-desktop'));

/** @type {ServerHandle | null} */
let server = null;
/** @type {EmbeddedDatabase | null} */
let postgres = null;
/** @type {Promise<void> | null} */
let stopping = null;
/** @type {Electron.BrowserWindow | null} */
let mainWindow = null;
let quitting = false;

/**
 * @param {string} title
 * @param {unknown} error
 */
function fail(title, error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[query-desktop] ${title}: ${message}`);
  if (quitting) return;
  quitting = true;
  // Before the dialog, which waits for a click: a window left open would keep asking a port
  // its server may no longer hold.
  cutOffAppSession();
  dialog.showErrorBox(title, message);
  void stopAll().finally(() => app.exit(1));
}

/** The server first, then the database it uses. Once, however many ways quitting starts. */
function stopAll() {
  stopping ??= (async () => {
    // Signed out before the next launch can reach a server again.
    await clearSessionCookies().catch(() => {});
    if (server) await stopServer(server);
    if (postgres) await postgres.stop().catch((error) => console.error('[query-desktop] Stopping Postgres failed:', error));
  })();
  return stopping;
}

/**
 * A folder for the user alone, with its log files.
 * @param {string} dir
 */
function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // An existing folder keeps its mode through mkdir; Windows has no such bits.
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

/** @param {string} file */
const logStream = (file) => createWriteStream(file, { flags: 'a', mode: 0o600 });

async function start() {
  const userData = privateDir(app.getPath('userData'));
  const logsDir = privateDir(path.join(userData, 'logs'));
  const postgresDir = path.join(userData, 'postgres');
  const { config: savedConfig, existed } = readConfig(userData);
  const firstStart = !existed && !existsSync(postgresDir);
  /** @type {Secrets | null} */
  let loadedSecrets = null;
  const ensureSecrets = async () => {
    if (loadedSecrets) return loadedSecrets;
    loadedSecrets = await loadSecrets({ userDataDir: userData, safeStorage, firstStart });
    // Secrets first: a config on disk then means its secrets were written.
    if (!existed) updateConfig(userData, {});
    return loadedSecrets;
  };
  try {
    await ensureSecrets();
  } catch (error) {
    // Before setup, a missing keychain is one of the setup screen's ready checks,
    // which says what to do and checks again.
    if (savedConfig.profile || !(error instanceof KeychainUnavailableError)) throw error;
  }
  // A first start asks the setup screen's questions; the screen stays up until
  // the app's window replaces it. Null: it was closed, and the app is quitting.
  const setup = await setUpIfNeeded({
    userDataDir: userData,
    config: savedConfig,
    readyChecks: () => runReadyChecks({ port: savedConfig.port, keychain: ensureSecrets }),
  });
  if (!setup) return;
  const secrets = await ensureSecrets();
  const { profile, config } = setup;
  await assertPortFree(config.port);

  const origin = appUrlFor(config.port);
  const header = newTrustedHeader();
  const version = VERSION;
  app.on('web-contents-created', (_event, contents) => guardNavigation(contents, origin));

  const logFile = path.join(logsDir, 'server.log');
  const log = logStream(logFile);

  setup.report({ ...DATABASE_CHECK, status: 'running' });
  let databaseUrl;
  try {
    // A newer version than the one that last opened the database: a copy first (snapshot.js),
    // of files no Postgres an earlier launch left behind still writes.
    const recovered = existsSync(postgresDir) ? await recoverPostmasterPid({ dataDir: postgresDir }) : 'none';
    if (recovered !== 'none') log.write(`[query-desktop] What an earlier start left of the database was ${recovered === 'kept' ? 'left to Postgres' : `cleared (${recovered})`}.\n`);
    const copied = snapshotBeforeUpdate({ userDataDir: userData, postgresDir, lastVersion: config.lastVersion, version });
    if (copied === 'copied') log.write(`[query-desktop] Copied the database ${config.lastVersion} left aside, before ${version} opens it.\n`);
    if (copied === 'kept') log.write(`[query-desktop] Kept the copy of the database ${config.lastVersion} left: an earlier start of ${version} made it and didn't finish.\n`);

    const postgresLog = logStream(path.join(logsDir, 'postgres.log'));
    postgres = await startEmbeddedPostgres({
      dataDir: postgresDir,
      superuserPassword: secrets.postgresSuperuserPassword,
      appPassword: secrets.postgresAppPassword,
      privateTmpDir: path.join(userData, 'tmp'),
      log: (message) => postgresLog.write(message.endsWith('\n') ? message : `${message}\n`),
      serverLogFile: path.join(logsDir, 'postgres-server.log'),
    });
    databaseUrl = postgres.databaseUrl;
    await migrateDatabase({ serverDir: SERVER_DIR, env: migrateEnv(databaseUrl), log });
    if (config.lastVersion !== version) updateConfig(userData, { lastVersion: version });
    snapshotServed({ userDataDir: userData, version });
  } catch (error) {
    setup.report({ ...DATABASE_CHECK, status: 'failed', fix: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  setup.report({ ...DATABASE_CHECK, status: 'ok' });

  const running = startServer({
    serverDir: SERVER_DIR,
    log,
    env: serverEnv({
      port: config.port,
      databaseUrl,
      authSecret: secrets.authSecret,
      encryptionSecret: secrets.encryptionSecret,
      trustedHeader: header,
      ownerEmail: profile.email,
      pyodideCacheDir: path.join(userData, 'pyodide-packages'),
    }),
  });
  server = running;

  await waitForHealth({ url: `${origin}/api/health?probe=ready`, server: running });
  void running.exited.then(({ code, signal }) => {
    // Not when quitting stopped it.
    if (stopping) return;
    fail('Query stopped', new Error(`The Query server exited (${code ?? signal}). Its log: ${logFile}\n\n${running.tail()}`));
  });

  // The shell signs in, and does the first setup step with the setup screen's answers
  // (first-run.js). Asked at every start, done once: a stored config is the admin's.
  const signedIn = await prepareFirstRun({ appUrl: origin, header, email: profile.email, log: (line) => log.write(`${line}\n`) });

  // The window opens with that sign-in. Without it (the reason is in the log), or once it
  // runs out, the server's sign-in page signs the window in: the shell is its proxy.
  setUpAppSession({ origin, header, email: profile.email });
  await clearSessionCookies();
  await adoptSignIn(origin, signedIn.cookies).catch((error) => log.write(`[query-desktop] The window signs itself in: ${error instanceof Error ? error.message : String(error)}\n`));
  // The first window opens on the guided setup, which takes it from here; later ones on the app,
  // whose home page lists what is left.
  const landing = config.guidedSetupOpened ? '' : GUIDED_SETUP_PATH;
  if (!config.guidedSetupOpened) updateConfig(userData, { guidedSetupOpened: true });
  const window = createAppWindow({
    url: `${origin}${landing}`,
    state: restoredWindow(config.window, screen.getAllDisplays().map((display) => display.workArea)),
  });
  window.on('close', () => {
    const { x, y, width, height } = window.getNormalBounds();
    try {
      updateConfig(userData, { window: { x, y, width, height, maximized: window.isMaximized() } });
    } catch (error) {
      console.error('[query-desktop] The window state was not saved:', error);
    }
  });
  window.on('closed', () => (mainWindow = null));
  window.once('ready-to-show', setup.close);
  mainWindow = window;

  // New versions: checked soon after start and daily; Update and restart quits into update-helper.mjs.
  const updates = setUpUpdates({
    userDataDir: userData,
    logsDir,
    appDir: APP_DIR,
    version,
    window: () => mainWindow,
    quit: () => app.quit(),
    log,
    // Chromium's network stack: the system's proxy settings apply.
    fetch: /** @type {typeof globalThis.fetch} */ ((url, init) => net.fetch(String(url), /** @type {RequestInit} */ (init))),
    onChange: (state) => showMenu(state),
  });
  /** @param {import('./updates.js').UpdateState} state */
  function showMenu(state) {
    setUpAppMenu({
      update: updateMenuItem(state, { check: () => void updates.checkFromMenu(), install: () => void updates.installFromMenu() }),
      showDataFolder: () => void shell.openPath(userData),
    });
  }
  showMenu(updates.state());
  window.once('ready-to-show', () => void updates.reportLastUpdate());
}

/**
 * The smoke test's first step, on real Electron: the setup screen as a first
 * start opens it (never shown here), answered through its own page, so the
 * page, its preload's bridge and main's checks all take part. No name comes
 * back with what to enter; a name is saved as the profile, with the address
 * made from it, which is the one the rest of the run signs in as.
 * @param {string} dir the smoke's folder
 */
async function setupScreenAnswers(dir) {
  const userDataDir = path.join(dir, 'setup-screen');
  const answered = setUpIfNeeded({ userDataDir, config: defaultConfig(), readyChecks: async () => [], show: false });
  const screenWindow = BrowserWindow.getAllWindows().at(-1);
  if (!screenWindow) throw new Error("The setup screen didn't open.");
  const page = screenWindow.webContents;
  if (page.isLoading()) await new Promise((resolve) => page.once('did-finish-load', () => resolve(undefined)));
  /** @param {string} name */
  const answer = (name) =>
    page.executeJavaScript(`(() => {
      document.getElementById('start').click();
      document.getElementById('name').value = ${JSON.stringify(name)};
      document.getElementById('step-profile').requestSubmit();
    })()`);
  /** @param {number} ms */
  const wait = (ms) => new Promise((resolve) => setTimeout(() => resolve(null), ms));
  try {
    await answer('   ');
    let refusal = '';
    for (const deadline = Date.now() + 15_000; refusal === '' && Date.now() < deadline; await wait(100)) {
      refusal = await page.executeJavaScript("document.getElementById('name-error').textContent");
    }
    if (!refusal.includes('Enter your name')) throw new Error(`The setup screen answered no name with ${JSON.stringify(refusal)}.`);
    await answer(` ${SMOKE_NAME} `);
    const setup = /** @type {Awaited<typeof answered>} */ (await Promise.race([answered, wait(15_000)]));
    if (!setup) throw new Error("The setup screen didn't take an answer within 15 s.");
    const saved = readConfig(userDataDir).config.profile;
    if (setup.profile.email !== SMOKE_EMAIL || saved?.email !== SMOKE_EMAIL || saved.name !== SMOKE_NAME) {
      throw new Error(`The setup screen saved ${JSON.stringify(saved)}, not ${SMOKE_NAME} as ${SMOKE_EMAIL}.`);
    }
    return 'asked again for a name, then took one and saved it';
  } finally {
    if (!screenWindow.isDestroyed()) screenWindow.destroy();
  }
}

/**
 * Opens a window that is never shown on `url` and waits for it to settle on a
 * page of the app that `arrived` takes, signed in. Resolves with that page.
 * @param {{ origin: string; url: string; arrived: (url: URL) => boolean; what: string }} options
 */
async function windowLandsOn({ origin, url, arrived, what }) {
  const window = createAppWindow({ url, state: null, show: false });
  guardNavigation(window.webContents, origin);
  try {
    for (const deadline = Date.now() + 60_000; ; ) {
      const at = window.webContents.getURL();
      const cookies = await window.webContents.session.cookies.get({ url: origin });
      const signedIn = cookies.some((cookie) => cookie.name.includes('session-token'));
      if (signedIn && !window.webContents.isLoading() && isAppUrl(at, origin) && arrived(new URL(at))) return at;
      if (Date.now() > deadline) throw new Error(`The window didn't ${what} within 60 s (it is at ${at || 'no page'}, ${signedIn ? 'signed in' : 'not signed in'}).`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    window.destroy();
  }
}

/**
 * The smoke test's last step, on real Electron, with the session setup a real
 * start makes. Both ways a window gets signed in:
 * 1. As a start opens it: with the shell's sign-in, straight on the guided setup.
 * 2. With no sign-in at all (it ran out): the server's sign-in page signs it
 *    in without a click, by the header the shell adds, and moves on.
 * @param {{ origin: string; header: string; email: string; cookies: [string, string][] }} identity
 */
async function windowSignsIn({ cookies, ...identity }) {
  const { origin } = identity;
  setUpAppSession(identity);
  await clearSessionCookies();
  await adoptSignIn(origin, cookies);
  const opened = await windowLandsOn({ origin, url: `${origin}${GUIDED_SETUP_PATH}`, arrived: (url) => url.pathname === GUIDED_SETUP_PATH, what: 'open on the guided setup with the shell\'s sign-in' });
  await clearSessionCookies();
  const signedItselfIn = await windowLandsOn({ origin, url: origin, arrived: (url) => !isSignInUrl(url.href, origin), what: 'sign itself in' });
  return `opened signed in on ${opened}, and one with no sign-in signed itself in (${signedItselfIn})`;
}

/**
 * macOS: ~/Applications/Query.app is a copy of Electron made when the launcher
 * last ran (mac-bundle.js). Started from the Dock or Spotlight after
 * `npm install -g` brought another version, it is the old Electron running the
 * new code. The launcher remakes the bundle and starts that; without a Node to
 * run it, the app says how.
 * @returns {boolean} whether this process stops here
 */
function handOverIfStale() {
  // Once: a bundle the launcher couldn't remake starts as it is.
  if (process.env.QUERY_DESKTOP_HANDED_OVER) return false;
  try {
    const electron = JSON.parse(readFileSync(path.join(APP_DIR, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
    if (!isStaleBundle({ running: { app: app.getVersion(), electron: process.versions.electron }, installed: { app: VERSION, electron } })) return false;
  } catch {
    // A layout with no electron package beside the app: nothing to compare.
    return false;
  }
  const node = process.env.QUERY_DESKTOP_NODE;
  if (node && existsSync(node)) {
    spawn(node, [path.join(APP_DIR, 'bin', 'query-desktop.js')], { detached: true, stdio: 'ignore', env: { ...process.env, QUERY_DESKTOP_HANDED_OVER: '1' } }).unref();
    app.exit(0);
  } else {
    dialog.showErrorBox('Query was updated', `To finish updating to ${VERSION}, start it once from a terminal:\n\nquery-desktop`);
    app.exit(1);
  }
  return true;
}

if (isSmokeRun(process.argv)) {
  // `query-desktop --smoke` (smoke.js): no keychain, no lock, nothing of an installed app's.
  // Electron's own profile goes in the smoke's folder too.
  const dir = smokeDir();
  app.setPath('userData', path.join(dir, 'electron'));
  // Only the run's own end ends it. Electron quits when its last window closes,
  // which the window check's do, and a run cut short there would exit 0.
  let finished = false;
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (!finished) event.preventDefault();
  });
  /** @param {number} code */
  const end = (code) => {
    finished = true;
    app.exit(code);
  };
  app
    .whenReady()
    .then(() => runSmoke({ dir, serverDir: SERVER_DIR, setupCheck: setupScreenAnswers, windowCheck: windowSignsIn }))
    .then(
      () => end(0),
      (error) => {
        console.error(`[query-desktop] ${error instanceof Error ? error.message : String(error)}`);
        end(1);
      },
    );
} else if (handOverIfStale()) {
  // The launcher starts the app again, from the bundle it remakes.
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.enableSandbox();
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => (quitting = true));
  let stopped = false;
  app.on('will-quit', (event) => {
    if (stopped) return;
    event.preventDefault();
    void stopAll().finally(() => {
      stopped = true;
      app.quit();
    });
  });
  // From a terminal, Ctrl-C quits like the menu does.
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) process.on(signal, () => app.quit());
  process.on('exit', () => server?.child.kill());

  app
    .whenReady()
    .then(() => {
      // Before the setup screen: the Dock and the windows show the Query icon, not Electron's.
      setUpAppIcon();
      return start();
    })
    .catch((error) => fail(error instanceof SchemaNewerError ? 'Update Query' : "Query couldn't start", error));
}
