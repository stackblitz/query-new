import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { signInAsShell } from '../main/first-run.js';
import { launchApp, lanAddress, listening, sleep, until } from './app.js';
import { Session, js } from './cdp.js';

/** @import { App, Page } from './app.js' */

// The app, started as a user starts it and used as a user uses it, on a real
// keychain, a real Postgres and a real Electron. Each test is a start and a
// quit; they share one data folder and run in order, as a user's days do.
//
//   npm run test:e2e                      this checkout (after npm run build:server)
//   QUERY_DESKTOP_E2E_APP=<folder> ...    an installed package, as CI does
//
// It uses the app's own port (4317) and, on a first start, the keychain: quit
// Query first, and expect the OS to ask about the keychain once.

const APP_DIR = process.env.QUERY_DESKTOP_E2E_APP || fileURLToPath(new URL('..', import.meta.url));
const VERSION = JSON.parse(readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version;
const PORT = 4317;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAME = 'Ada Lovelace';
// What the setup screen makes of the name: the address the app signs in as (main/setup-wizard.js).
const EMAIL = 'ada.lovelace@desktop.localhost';
const DOMAIN = 'desktop.localhost';
const LINUX = process.platform === 'linux';
// A space in the path, as a home folder may have one.
const ROOT = mkdtempSync(path.join(os.tmpdir(), 'Query E2E '));
const DATA = path.join(ROOT, 'data');

// Linux: the keyring a desktop session has (CI starts gnome-keyring), named because a
// session without a desktop gives Chromium nothing to pick it by.
const PLATFORM_ARGS = LINUX ? ['--password-store=gnome-libsecret'] : [];
// macOS: Electron.app as it is, unless asked for the bundle (CI), so a run here leaves ~/Applications alone.
const ENV = { QUERY_DESKTOP_APP_BUNDLE: process.env.QUERY_DESKTOP_E2E_BUNDLE === '1' ? '1' : '0' };

/** @type {App[]} */
const apps = [];
/** @type {(net.Server | import('node:http').Server)[]} */
const servers = [];

/**
 * Starts the app, with stand-ins in its main process for what would leave it or wait for a
 * person: links to the browser, and dialogs.
 * @param {{ userDataDir?: string; args?: string[] }} [options]
 */
async function start({ userDataDir = DATA, args = PLATFORM_ARGS } = {}) {
  const app = await launchApp({ appDir: APP_DIR, userDataDir, args, env: ENV });
  apps.push(app);
  await app.evalMain(`(() => {
    const { dialog, shell } = require('electron');
    globalThis.__e2e = { external: [], dialogs: [] };
    shell.openExternal = async (url) => void globalThis.__e2e.external.push(url);
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      globalThis.__e2e.dialogs.push({ message: options.message, detail: options.detail ?? '', buttons: options.buttons ?? [] });
      return { response: options.cancelId ?? (options.buttons?.length ?? 1) - 1 };
    };
  })()`);
  return app;
}

/** Whether a process is still there. @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/** @param {string} file @param {string} [dir] */
const read = (file, dir = DATA) => readFileSync(path.join(dir, file), 'utf8');
/** @param {string} [dir] */
const config = (dir = DATA) => JSON.parse(read('config.json', dir));
/** @param {object} changes @param {string} [dir] */
const editConfig = (changes, dir = DATA) => writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...config(dir), ...changes }, null, 2));
/** postmaster.pid's lines: PID, data directory, start time, port, socket directory, listen address. @param {string} [dir] */
const postmaster = (dir = DATA) => (existsSync(path.join(dir, 'postgres', 'postmaster.pid')) ? read(path.join('postgres', 'postmaster.pid'), dir).split(/\r?\n/) : null);
/** @param {string} file */
const tail = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-25).join('\n') : '(none)');

const isSetupScreen = (/** @type {string} */ url) => url.startsWith('file:') && url.endsWith('/setup/index.html');
const isApp = (/** @type {string} */ url) => url.startsWith(`${ORIGIN}/`);

/** The setup screen, once its page and its bridge are there. @param {App} app */
async function setupScreen(app) {
  const page = await app.page(isSetupScreen, { what: 'the setup screen', timeoutMs: 120_000 });
  await page.waitFor("document.readyState === 'complete' && typeof window.queryDesktop === 'object'", { what: 'the setup screen to load' });
  return page;
}

/** Answers the setup screen as a person does: Get started, a name, Set up Query. @param {Page} page */
async function answerSetup(page) {
  await page.click('#start');
  await page.fill('#name', ` ${NAME} `);
  await page.click('#finish');
}

/** What the setup screen's ready step shows. @param {Page} page */
const readyStep = (page) => page.evaluate("document.getElementById('step-ready').innerText");

/**
 * The app's window, once it has loaded a page of the app.
 * @param {App} app
 * @param {{ setup?: Page }} [options] setup: the setup screen, whose failing check ends the wait
 */
async function appWindow(app, { setup } = {}) {
  const page = await app.page(isApp, {
    what: "the app's window",
    timeoutMs: 240_000,
    failIf: async () => {
      if (!setup) return null;
      const title = await setup.text('#ready-title').catch(() => '');
      return title === 'Something needs fixing' || title === "Query couldn't start" ? `the setup screen says "${title}":\n${await readyStep(setup).catch(() => '')}` : null;
    },
  });
  // DevTools advertises the target URL before navigation commits. The initial
  // about:blank document also reports readyState 'complete'.
  await page.waitFor(`location.origin === ${js(ORIGIN)} && document.readyState === 'complete'`, { what: "the app's page to load", timeoutMs: 120_000 });
  return page;
}

/** @param {Page} page */
const signedInAs = (page) => page.evaluate("fetch('/api/auth/session').then((res) => res.json()).then((session) => session?.user?.email ?? null)");
/** @param {Page} page @param {string} route */
const getJson = (page, route) => page.evaluate(`fetch(${js(route)}).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }))`);

/** What the stand-ins were asked for (start). @param {App} app @returns {Promise<{ external: string[]; dialogs: { message: string; detail: string; buttons: string[] }[] }>} */
const seen = (app) => app.evalMain('({ external: globalThis.__e2e.external, dialogs: globalThis.__e2e.dialogs })');
/** The app menu's labels, flat. @param {App} app @returns {Promise<string[]>} */
const menuLabels = (app) =>
  app.evalMain(`(() => {
    const flat = (items) => items.flatMap((item) => [item.label, ...(item.submenu ? flat(item.submenu.items) : [])]);
    return flat(require('electron').Menu.getApplicationMenu().items);
  })()`);
/** Clicks the menu item whose label matches. @param {App} app @param {RegExp} label */
const clickMenu = (app, label) =>
  app.evalMain(`(() => {
    const find = (items) => { for (const item of items) { if (${label}.test(item.label)) return item; const inside = item.submenu ? find(item.submenu.items) : null; if (inside) return inside; } return null; };
    const item = find(require('electron').Menu.getApplicationMenu().items);
    if (!item) throw new Error('No menu item matches ' + ${js(String(label))});
    item.click();
  })()`);

afterEach(async (context) => {
  const failed = context.task.result?.state === 'fail';
  if (failed) {
    for (const app of apps) {
      console.log(`--- the app's output\n${app.output().slice(-6000)}`);
      console.log(`--- its windows\n${await app.windowUrls().then((urls) => urls.join('\n'), () => '(not reachable)')}`);
    }
    for (const dir of readdirSync(ROOT)) {
      const logs = path.join(ROOT, dir, 'logs');
      if (!existsSync(logs)) continue;
      console.log(`--- ${dir}: ${readdirSync(path.join(ROOT, dir)).join(' ')}`);
      for (const file of readdirSync(logs)) console.log(`--- ${dir}/logs/${file}\n${tail(path.join(logs, file))}`);
    }
  }
  // A test that failed, or one that kills, leaves the app up: nothing may outlive its test.
  for (const app of apps.splice(0)) await app.kill();
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(() => resolve(undefined)));
  if (failed) await stopLeftoverPostgres();
});

/** After a failure only: a Postgres the killed app left, by the PID in its own lock file. */
async function stopLeftoverPostgres() {
  for (const dir of readdirSync(ROOT)) {
    const pid = Number(postmaster(path.join(ROOT, dir))?.[0]);
    if (!pid) continue;
    try {
      process.kill(pid, process.platform === 'win32' ? 'SIGKILL' : 'SIGINT');
    } catch {
      // Gone already.
    }
  }
  await sleep(2_000);
}

afterAll(() => {
  try {
    rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Windows may still hold a file; the OS clears its temp folder.
  }
});

describe.sequential('the desktop app, end to end', () => {
  it('first start: the setup screen, then the guided setup, signed in, with nothing to configure', async () => {
    expect(await listening(PORT), `port ${PORT} is in use: quit Query before running these`).toBe(false);
    const app = await start();
    const setup = await setupScreen(app);
    // The screen is a web page with a bridge of two functions, and nothing of Node.
    expect(await setup.evaluate('[typeof require, typeof process, Object.keys(window.queryDesktop), Object.keys(window.queryDesktop.setup)].join(" | ")')).toBe('undefined | undefined | setup | submit,onCheck');
    expect(await setup.text('h1')).toBe('Welcome to Query');
    // It says who it is for before it asks anything, and asks for a name only.
    expect(await setup.text('#solo-note')).toContain('This app is for one person');
    expect(await setup.evaluate("[...document.querySelectorAll('#step-profile input')].map((field) => field.id).join()")).toBe('name');
    await answerSetup(setup);

    const page = await appWindow(app, { setup });
    await page.waitFor("location.pathname === '/get-started'", { what: 'the guided setup' });
    await page.waitFor("document.body.innerText.includes('Get started')", { what: "the guided setup's heading" });
    // The setup screen is gone once the app's window is there: one window.
    await until(async () => !(await app.windowUrls()).some(isSetupScreen), { what: 'the setup screen to close' });
    expect(await app.windowUrls()).toEqual([`${ORIGIN}/get-started`]);

    // The window is the web app in a sandbox: no Node, no bridge, and no sight of its own sign-in.
    expect(await page.evaluate('[typeof require, typeof process, typeof window.queryDesktop].join(" | ")')).toBe('undefined | undefined | undefined');
    expect(await page.evaluate('document.cookie')).not.toContain('session-token');
    expect(await signedInAs(page)).toBe(EMAIL);

    // The first step of the guided setup is done, with the screen's answers; the rest is the user's.
    const company = await getJson(page, '/api/admin/company');
    expect((await getJson(page, '/api/admin/branding')).body).toMatchObject({ branding: { productName: 'Query' } });
    // Only the app's own domain may sign in: no real address is admitted.
    expect(company.body).toMatchObject({ version: 2, signIn: { allowedEmailDomains: [DOMAIN], providers: [] } });
    // The guided setup says the install is for one person, where a server offers invitations.
    const extras = await page.evaluate("fetch('/get-started?step=extras').then((res) => res.text())");
    expect([extras.includes('This install is for one person'), extras.includes('Invite your teammates')]).toEqual([true, false]);
    const guided = await getJson(page, '/api/admin/setup');
    expect(guided.body.steps.map((/** @type {{ id: string; done: boolean }} */ step) => `${step.id}:${step.done}`).slice(0, 3)).toEqual(['llm:false', 'warehouse:false', 'schemas:false']);

    // The installed package must include the SQL worker and WASM on every OS.
    // Test a temporary sheet without changing the first-run configuration.
    const sheetRef = JSON.stringify({ headers: ['Item', 'Sales'], rows: [['Tea', '3.50']] });
    const test = JSON.stringify({ type: 'spreadsheet', values: {}, secrets: { sheetRef } });
    const result = await page.evaluate(`fetch('/api/admin/databases/test-connection', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${js(test)}
    }).then((res) => res.json())`);
    expect(result).toMatchObject({ ok: true });

    // What is on disk: answers and a version in the config, secrets that are not readable, files for this user only.
    expect(config()).toMatchObject({ version: 1, profile: { email: EMAIL, name: NAME }, port: PORT, lastVersion: VERSION, guidedSetupOpened: true });
    const secrets = readFileSync(path.join(DATA, 'secrets.bin'));
    for (const plain of ['authSecret', 'encryptionSecret', 'postgres', EMAIL]) expect(secrets.includes(plain), `secrets.bin holds "${plain}" in the clear`).toBe(false);
    expect(secrets.length).toBeGreaterThan(200);
    if (process.platform !== 'win32') {
      const mode = (/** @type {string} */ file) => (statSync(path.join(DATA, file)).mode & 0o777).toString(8);
      expect({ data: mode('.'), logs: mode('logs'), secrets: mode('secrets.bin'), config: mode('config.json'), log: mode(path.join('logs', 'server.log')) }).toEqual({ data: '700', logs: '700', secrets: '600', config: '600', log: '600' });
    }
    expect(read(path.join('postgres', 'PG_VERSION')).trim()).toBe('16');

    // The server and the database answer on this computer only.
    const lock = /** @type {string[]} */ (postmaster());
    const databasePort = Number(lock[3]);
    expect({ socketDirectory: lock[4], listenAddress: lock[5] }).toEqual({ socketDirectory: '', listenAddress: '127.0.0.1' });
    expect(databasePort).not.toBe(5432);
    expect(await listening(databasePort)).toBe(true);
    const lan = lanAddress();
    if (lan) expect({ app: await listening(PORT, lan), database: await listening(databasePort, lan) }).toEqual({ app: false, database: false });
    expect((await (await fetch(`${ORIGIN}/api/health`)).json()).status).toBe('ok');

    // Anyone else on this computer gets the sign-in page, whatever header they try.
    const signedOut = await fetch(`${ORIGIN}/get-started`, { redirect: 'manual' });
    expect([signedOut.status, signedOut.headers.get('location')]).toEqual([307, '/login']);
    for (const guess of ['X-Auth-Request-Email', 'X-Forwarded-Email', `X-Query-Desktop-${'0'.repeat(64)}`]) {
      await expect(signInAsShell({ appUrl: ORIGIN, header: guess, email: EMAIL }), guess).rejects.toThrow("didn't sign");
    }
    expect(await (await fetch(`${ORIGIN}/login`)).text()).not.toMatch(/x-query-desktop-[0-9a-f]{8}/i);

    // Links elsewhere open in the browser, not in the app; the app's own open as another window of it.
    await page.evaluate("void window.open('https://example.org/docs')");
    await page.evaluate("void (location.href = 'https://example.org/away')");
    await until(async () => (await seen(app)).external.length >= 2, { what: 'the links to be handed to the browser' });
    expect((await seen(app)).external.sort()).toEqual(['https://example.org/away', 'https://example.org/docs']);
    expect(await page.url()).toBe(`${ORIGIN}/get-started`);
    await page.evaluate("void window.open('/')");
    const second = await until(async () => (await app.targets()).find((target) => target.type === 'page' && target.id !== page.id && isApp(target.url)), { what: 'a second window on the app' });
    const secondPage = await Session.connect(second.webSocketDebuggerUrl);
    expect(await secondPage.evaluate('[typeof require, typeof window.queryDesktop].join(" | ")')).toBe('undefined | undefined');
    await secondPage.send('Page.close').catch(() => {});
    secondPage.close();
    await until(async () => (await app.windowUrls()).length === 1, { what: 'the second window to close' });

    // The menu has the app's two items, and the update check answers.
    const labels = await menuLabels(app);
    expect(labels).toContain('Check for Updates…');
    expect(labels).toContain('Show Data Folder');
    await clickMenu(app, /^Check for Updates/);
    const [checked] = await until(async () => ((await seen(app)).dialogs.length > 0 ? (await seen(app)).dialogs : null), { what: "the update check's answer", timeoutMs: 60_000 });
    // Until the package is published, the registry has none: all three are right answers at some time.
    expect(checked.message).toMatch(/^(Couldn't check for updates|You're up to date|Query \S+ is available)$/);

    // Quit: everything stops, and the window's place is kept.
    expect(await app.quit()).toBe(0);
    expect(postmaster()).toBeNull();
    expect({ app: await listening(PORT), database: await listening(databasePort) }).toEqual({ app: false, database: false });
    expect(config().window).toMatchObject({ width: expect.any(Number), height: expect.any(Number) });
  });

  it('later starts: straight to the app, signed in, and a second launch only brings the first forward', async () => {
    const app = await start();
    const page = await appWindow(app);
    expect(new URL(await page.url()).pathname).toBe('/');
    expect((await app.windowUrls()).some(isSetupScreen)).toBe(false);
    expect(await signedInAs(page)).toBe(EMAIL);
    // What was saved on the first start is the admin's now: kept, not saved again.
    expect((await getJson(page, '/api/admin/company')).body).toMatchObject({ version: 2, signIn: { allowedEmailDomains: [DOMAIN] } });
    // The home page lists what is left of the setup.
    await page.waitFor("document.body.innerText.includes('Finish setup')", { what: 'the home page to list what is left of the setup', timeoutMs: 60_000 });

    // A second launch, as a second click on the icon is: it ends by itself, and the first is still there.
    const again = spawn(process.execPath, [path.join(APP_DIR, 'bin', 'query-desktop.js'), ...PLATFORM_ARGS], { env: { ...process.env, QUERY_DESKTOP_USER_DATA_DIR: DATA, ...ENV }, stdio: 'ignore' });
    const ended = await Promise.race([new Promise((resolve) => again.once('exit', (code) => resolve(code))), sleep(60_000).then(() => 'still running')]);
    if (ended === 'still running') again.kill('SIGKILL');
    expect(ended).toBe(0);
    expect(await signedInAs(page)).toBe(EMAIL);
    expect(await app.windowUrls()).toHaveLength(1);

    // A newer version on the registry: the app says so, and its menu item becomes the update.
    const registry = createHttpServer((_request, response) => response.setHeader('content-type', 'application/json').end(JSON.stringify({ name: '@stackblitz/query-desktop', version: '99.0.0' })));
    servers.push(registry);
    await new Promise((resolve) => registry.listen(0, '127.0.0.1', () => resolve(undefined)));
    const { port } = /** @type {net.AddressInfo} */ (registry.address());
    await app.evalMain(`require('electron').session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://registry.npmjs.org/*'] }, (details, callback) => callback({ redirectURL: 'http://127.0.0.1:${port}/latest' }))`);
    await clickMenu(app, /^Check for Updates/);
    const [offer] = await until(async () => ((await seen(app)).dialogs.length > 0 ? (await seen(app)).dialogs : null), { what: 'the offer of the new version', timeoutMs: 60_000 });
    expect(offer.message).toBe('Query 99.0.0 is available');
    expect(offer.detail).toContain(`You have ${VERSION}.`);
    // It either can install it (npm's global install, writable) or says the command that does.
    expect(offer.buttons.join(',') === 'Update and restart,Later' || /npm i -g (--ignore-scripts )?@stackblitz\/query-desktop@99\.0\.0|npx @stackblitz\/query-desktop@99\.0\.0/.test(offer.detail), JSON.stringify(offer)).toBe(true);
    expect(await menuLabels(app)).toContain('Update to 99.0.0…');

    expect(await app.quit()).toBe(0);
    expect(postmaster()).toBeNull();
  });

  it('after a crash: the server goes with the app, and the next start recovers the database', async () => {
    const app = await start();
    const page = await appWindow(app);
    expect(await signedInAs(page)).toBe(EMAIL);
    const databasePid = Number(/** @type {string[]} */ (postmaster())[0]);
    await app.kill();
    // The server holds the port no longer, though nothing told it to stop.
    await until(async () => !(await listening(PORT)), { what: 'the server to exit with the app', timeoutMs: 30_000 });
    // The database outlives the app, or leaves its lock file behind: the next start deals with either.
    const left = postmaster() === null ? 'nothing' : alive(databasePid) ? 'stopped' : 'removed';
    console.log(`After the kill, the database (PID ${databasePid}) left: ${left === 'stopped' ? 'itself, still running' : left === 'removed' ? 'its lock file' : 'nothing'}.`);

    const next = await start();
    const recovered = await appWindow(next);
    expect(await signedInAs(recovered)).toBe(EMAIL);
    if (left !== 'nothing') expect(read(path.join('logs', 'server.log'))).toContain(`What an earlier start left of the database was cleared (${left}).`);
    expect(Number(/** @type {string[]} */ (postmaster())[0])).not.toBe(databasePid);
    expect((await getJson(recovered, '/api/admin/company')).body).toMatchObject({ version: 2, signIn: { allowedEmailDomains: [DOMAIN] } });
    expect(await next.quit()).toBe(0);
    expect(postmaster()).toBeNull();
  });

  it('a newer version copies the database aside before it opens it; an older one leaves that copy alone', async () => {
    const copy = path.join(DATA, 'postgres-before-update');
    expect(existsSync(copy)).toBe(false);
    // As if 0.0.1 had last opened this database.
    editConfig({ lastVersion: '0.0.1' });
    let app = await start();
    expect(await signedInAs(await appWindow(app))).toBe(EMAIL);
    expect(await app.quit()).toBe(0);
    const note = JSON.parse(read(path.join('postgres-before-update', 'QUERY_SNAPSHOT.json')));
    expect(note).toMatchObject({ from: '0.0.1', to: VERSION });
    expect(read(path.join('postgres-before-update', 'postgres', 'PG_VERSION')).trim()).toBe('16');
    expect(existsSync(path.join(copy, 'postgres', 'postmaster.pid'))).toBe(false);
    expect(read(path.join('logs', 'server.log'))).toContain(`Copied the database 0.0.1 left aside, before ${VERSION} opens it.`);
    expect(config().lastVersion).toBe(VERSION);

    // As if a later version had: this one is the older, and the copy is what someone going back needs.
    editConfig({ lastVersion: '99.0.0' });
    app = await start();
    expect(await signedInAs(await appWindow(app))).toBe(EMAIL);
    expect(await app.quit()).toBe(0);
    expect(JSON.parse(read(path.join('postgres-before-update', 'QUERY_SNAPSHOT.json')))).toEqual(note);
    expect(config().lastVersion).toBe(VERSION);
  });

  it('going back, as the README says: the copy opens, with what was in it', async () => {
    renameSync(path.join(DATA, 'postgres'), path.join(DATA, 'postgres-new'));
    renameSync(path.join(DATA, 'postgres-before-update', 'postgres'), path.join(DATA, 'postgres'));
    const app = await start();
    const page = await appWindow(app);
    expect(await signedInAs(page)).toBe(EMAIL);
    expect((await getJson(page, '/api/admin/company')).body).toMatchObject({ version: 2, signIn: { allowedEmailDomains: [DOMAIN] } });
    expect(await app.quit()).toBe(0);
  });

  it('first start with the port taken: says so, saves nothing, and goes on once it is free', async () => {
    const dir = path.join(ROOT, 'port taken');
    const other = net.createServer();
    servers.push(other);
    await new Promise((resolve) => other.listen(PORT, '127.0.0.1', () => resolve(undefined)));
    const app = await start({ userDataDir: dir });
    const setup = await setupScreen(app);
    await answerSetup(setup);
    await setup.waitFor("document.getElementById('ready-title').textContent === 'Something needs fixing'", { what: 'the setup screen to say what needs fixing', timeoutMs: 60_000 });
    const step = await readyStep(setup);
    expect(step).toContain(`Port ${PORT} is in use by another program`);
    expect(step).toContain('Check again');
    expect(config(dir).profile ?? null).toBeNull();
    expect(existsSync(path.join(dir, 'postgres'))).toBe(false);

    await new Promise((resolve) => other.close(() => resolve(undefined)));
    servers.splice(servers.indexOf(other), 1);
    await setup.click('#check-again');
    const page = await appWindow(app, { setup });
    await page.waitFor("location.pathname === '/get-started'", { what: 'the guided setup' });
    expect(await signedInAs(page)).toBe(EMAIL);
    expect(config(dir).profile).toEqual({ email: EMAIL, name: NAME });
    expect(await app.quit()).toBe(0);
  });

  it.runIf(LINUX)('Linux without a keyring: says what to install, and stores nothing', async () => {
    const dir = path.join(ROOT, 'no keyring');
    // What Chromium falls back to where no keyring answers: a key that is in its source code.
    const app = await start({ userDataDir: dir, args: ['--password-store=basic'] });
    const setup = await setupScreen(app);
    await answerSetup(setup);
    await setup.waitFor("document.getElementById('ready-title').textContent === 'Something needs fixing'", { what: 'the setup screen to say what needs fixing', timeoutMs: 60_000 });
    const step = await readyStep(setup);
    expect(step).toContain("Query keeps its passwords in the system keychain, which isn't available");
    expect(step).toContain('install and unlock a keyring');
    expect(existsSync(path.join(dir, 'secrets.bin'))).toBe(false);
    expect(existsSync(path.join(dir, 'postgres'))).toBe(false);
    expect(await app.quit()).toBe(0);
  });
});
