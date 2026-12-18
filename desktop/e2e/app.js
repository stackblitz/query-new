import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Session, endpointsIn, js } from './cdp.js';

/**
 * Starts the app as a user does, through its launcher (bin/query-desktop.js),
 * and drives it from outside: its windows through Chromium's DevTools endpoint,
 * its main process through Node's inspector. Nothing in the app knows it is a
 * test, and no test library sits between: Playwright's Electron launcher turns
 * the OS keychain off, which the app refuses to start without.
 */

// Node connects directly; don't allow browser origins to control the app.
export const DEBUG_ARGS = ['--remote-debugging-port=0', '--inspect=0'];

/** @param {number} ms */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits for `read` to give something, and returns it.
 * @template T
 * @param {() => Promise<T | null | undefined | false | ''> | T | null | undefined | false | ''} read
 * @param {{ timeoutMs?: number; intervalMs?: number; what: string; failIf?: () => Promise<string | null | undefined> | string | null | undefined }} options
 *   failIf: a reason to stop waiting at once
 * @returns {Promise<T>}
 */
export async function until(read, { timeoutMs = 30_000, intervalMs = 150, what, failIf }) {
  const deadline = Date.now() + timeoutMs;
  /** @type {unknown} */
  let lastError = null;
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    const reason = await failIf?.();
    if (reason) throw new Error(`Waiting for ${what}: ${reason}`);
    if (Date.now() > deadline) throw new Error(`Waited ${Math.round(timeoutMs / 1000)} s for ${what}${lastError ? ` (${lastError instanceof Error ? lastError.message : String(lastError)})` : ''}.`);
    await sleep(intervalMs);
  }
}

/** Whether something accepts connections there. @param {number} port @param {string} [host] */
export function listening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    socket.setTimeout(2_000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    for (const event of ['error', 'timeout']) {
      socket.once(event, () => {
        socket.destroy();
        resolve(false);
      });
    }
  });
}

/** An address of this computer other computers reach it by, if it has one. */
export function lanAddress() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) if (address.family === 'IPv4' && !address.internal) return address.address;
  }
  return null;
}

/** One window of the app (a DevTools "page" target). */
export class Page {
  /** @param {Session} session @param {string} id */
  constructor(session, id) {
    this.session = session;
    this.id = id;
  }

  /** @param {string} expression @returns {Promise<any>} */
  evaluate(expression) {
    return this.session.evaluate(expression);
  }

  url() {
    return this.evaluate('location.href');
  }

  /** What the page shows, for a failure's message. */
  async describe() {
    try {
      return `${await this.url()}\n${String(await this.evaluate('document.body ? document.body.innerText : ""')).slice(0, 1500)}`;
    } catch (error) {
      return `(the page can't be read: ${error instanceof Error ? error.message : String(error)})`;
    }
  }

  /**
   * Waits until an expression is truthy in the page, and returns its value.
   * @param {string} expression
   * @param {{ timeoutMs?: number; what?: string }} [options]
   */
  async waitFor(expression, { timeoutMs = 30_000, what = expression } = {}) {
    try {
      return await until(() => this.evaluate(expression), { timeoutMs, what });
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nThe page: ${await this.describe()}`);
    }
  }

  /** @param {string} selector */
  async click(selector) {
    await this.waitFor(`!!document.querySelector(${js(selector)})`, { what: `${selector} to be on the page` });
    await this.evaluate(`document.querySelector(${js(selector)}).click()`);
  }

  /**
   * Types into a field the way a framework notices too: through the element's own setter, then an input event.
   * @param {string} selector
   * @param {string} value
   */
  async fill(selector, value) {
    await this.waitFor(`!!document.querySelector(${js(selector)})`, { what: `${selector} to be on the page` });
    await this.evaluate(`(() => {
      const field = document.querySelector(${js(selector)});
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, ${js(value)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }

  /** @param {string} selector @returns {Promise<string>} */
  text(selector) {
    return this.evaluate(`document.querySelector(${js(selector)})?.textContent ?? ''`);
  }

  close() {
    this.session.close();
  }
}

/** The app, started. */
export class App {
  /**
   * @param {import('node:child_process').ChildProcess} child the launcher
   * @param {{ devtools: string; inspector: string }} endpoints
   * @param {() => string} output
   */
  constructor(child, endpoints, output) {
    this.child = child;
    this.endpoints = endpoints;
    this.output = output;
    /** @type {Promise<{ code: number | null; signal: NodeJS.Signals | null }>} */
    this.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    /** @type {Session | null} */
    this.mainSession = null;
    /** @type {Page[]} */
    this.pages = [];
    /** @type {number | null} Electron's main process, once asked for */
    this.mainPid = null;
  }

  /** Runs an expression in Electron's main process, with `require` as a debugger's console has it. @param {string} expression @returns {Promise<any>} */
  async evalMain(expression) {
    this.mainSession ??= await Session.connect(this.endpoints.inspector);
    return this.mainSession.evaluate(expression, { commandLineApi: true });
  }

  /** @returns {Promise<{ id: string; type: string; url: string; title: string; webSocketDebuggerUrl: string }[]>} */
  async targets() {
    const { host } = new URL(this.endpoints.devtools);
    const res = await fetch(`http://${host}/json/list`, { signal: AbortSignal.timeout(5_000) });
    return /** @type {any} */ (await res.json());
  }

  /** The windows open now: their URLs. */
  async windowUrls() {
    return (await this.targets()).filter((target) => target.type === 'page').map((target) => target.url);
  }

  /**
   * The window whose URL `matches`, once there is one.
   * @param {(url: string) => boolean} matches
   * @param {{ timeoutMs?: number; what: string; failIf?: () => Promise<string | null | undefined> }} options
   */
  async page(matches, { timeoutMs = 60_000, what, failIf }) {
    const target = await until(async () => (await this.targets()).find((candidate) => candidate.type === 'page' && matches(candidate.url)), {
      timeoutMs,
      what,
      failIf: async () => {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return `the app exited (${this.child.exitCode ?? this.child.signalCode}).\n${this.output().slice(-3000)}`;
        return failIf?.();
      },
    });
    const page = new Page(await Session.connect(target.webSocketDebuggerUrl), target.id);
    this.pages.push(page);
    return page;
  }

  /** Electron's main process id (the launcher is another process). */
  async pid() {
    this.mainPid ??= Number(await this.evalMain('process.pid'));
    return this.mainPid;
  }

  /** Quits as the menu's Quit does, and waits for the launcher to end. @returns {Promise<number | null>} its exit code */
  async quit({ timeoutMs = 90_000 } = {}) {
    await this.pid();
    // Capture require's result while the debugger's command-line API is in scope.
    // Return no timer object over CDP, and detach before Node waits for us on exit.
    await this.evalMain("(() => { const { app } = require('electron'); setTimeout(() => app.quit(), 100); })()");
    this.closeSessions();
    const result = await Promise.race([this.exited, sleep(timeoutMs).then(() => null)]);
    if (!result) {
      await this.kill();
      throw new Error(`The app didn't quit within ${Math.round(timeoutMs / 1000)} s.\n${this.output().slice(-3000)}`);
    }
    return result.code;
  }

  /** Ends the app at once, as a crash or kill -9 does, and waits for the launcher to end. */
  async kill() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return this.closeSessions();
    try {
      const pid = await Promise.race([this.pid(), sleep(3_000).then(() => this.mainPid)]);
      if (pid) process.kill(pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await Promise.race([this.exited, sleep(10_000)]);
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
    }
    this.closeSessions();
  }

  closeSessions() {
    this.mainSession?.close();
    this.mainSession = null;
    for (const page of this.pages.splice(0)) page.close();
  }
}

/**
 * @param {{ appDir: string; userDataDir: string; args?: string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }} options
 *   appDir: the package's folder (an installed one, or this checkout's desktop/ with its server built)
 * @returns {Promise<App>}
 */
export async function launchApp({ appDir, userDataDir, args = [], env = {}, timeoutMs = 240_000 }) {
  const child = spawn(process.execPath, [path.join(appDir, 'bin', 'query-desktop.js'), ...DEBUG_ARGS, ...args], {
    env: { ...process.env, QUERY_DESKTOP_USER_DATA_DIR: userDataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk) => (output += chunk));
  child.stderr?.on('data', (chunk) => (output += chunk));
  // The first start downloads Electron: the endpoints come after that.
  const endpoints = await until(
    () => {
      const found = endpointsIn(output);
      return found.devtools && found.inspector ? { devtools: found.devtools, inspector: found.inspector } : null;
    },
    {
      timeoutMs,
      what: 'the app to start',
      failIf: () => (child.exitCode !== null || child.signalCode !== null ? `the launcher exited (${child.exitCode ?? child.signalCode}).\n${output.slice(-4000)}` : null),
    },
  ).catch((error) => {
    child.kill('SIGKILL');
    throw new Error(`${error.message}\nOutput so far:\n${output.slice(-4000)}`);
  });
  return new App(child, endpoints, () => output);
}
