import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Electron's window, session and ipcMain, as far as the setup screen uses them.
const electron = vi.hoisted(() => {
  /** @type {any[]} */
  const windows = [];
  /** @type {Record<string, Function>} */
  const ipc = {};
  /** @type {Record<string, Function>} */
  const permissions = {};
  const ses = {
    setPermissionRequestHandler: vi.fn((/** @type {Function} */ handler) => void (permissions.request = handler)),
    setPermissionCheckHandler: vi.fn((/** @type {Function} */ handler) => void (permissions.check = handler)),
  };
  class BrowserWindow {
    /** @param {unknown} options */
    constructor(options) {
      this.options = options;
      /** @type {Record<string, Function>} */
      this.listeners = {};
      /** @type {Record<string, Function>} */
      const contentsListeners = {};
      this.destroyed = false;
      this.webContents = {
        listeners: contentsListeners,
        /** @type {Function | null} */
        openHandler: null,
        setWindowOpenHandler: vi.fn((/** @type {Function} */ handler) => void (this.webContents.openHandler = handler)),
        on: vi.fn((/** @type {string} */ event, /** @type {Function} */ listener) => void (contentsListeners[event] = listener)),
        send: vi.fn(),
      };
      this.show = vi.fn();
      this.loadFile = vi.fn(async () => {});
      this.close = vi.fn(() => {
        this.destroyed = true;
        this.listeners.closed?.();
      });
      windows.push(this);
    }
    /** @param {string} event @param {Function} listener */
    once(event, listener) {
      this.listeners[event] = listener;
    }
    isDestroyed() {
      return this.destroyed;
    }
  }
  const ipcMain = {
    handle: vi.fn((/** @type {string} */ channel, /** @type {Function} */ handler) => void (ipc[channel] = handler)),
    removeHandler: vi.fn((/** @type {string} */ channel) => void delete ipc[channel]),
  };
  return { windows, ipc, permissions, ses, BrowserWindow, ipcMain, fromPartition: vi.fn(() => ses) };
});
vi.mock('electron', () => ({ app: {}, BrowserWindow: electron.BrowserWindow, ipcMain: electron.ipcMain, session: { fromPartition: electron.fromPartition } }));

const { CHECK_CHANNEL, SUBMIT_CHANNEL, isEmailAddress, setUpIfNeeded, signInProblem, validateSetupAnswers } = await import('./setup-wizard.js');
const { defaultConfig, readConfig } = await import('./config.js');

const read = (/** @type {string} */ relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

describe('isEmailAddress', () => {
  it('takes what the server takes for an address', () => {
    for (const email of ['ada@example.com', 'ada.lovelace+notes@mail.example.co.uk', 'ada@münchen.example']) expect(isEmailAddress(email), email).toBe(true);
  });

  it('refuses what the server would refuse', () => {
    for (const email of ['', 'ada', 'ada@', '@example.com', 'ada@localhost', 'ada@@example.com', 'ada lovelace@example.com', 'ada,bob@example.com', 'ada@exa mple.com']) {
      expect(isEmailAddress(email), email).toBe(false);
    }
  });
});

describe('signInProblem', () => {
  it('is nothing for an address the app can sign in with', () => {
    for (const email of ['ada@example.com', 'ada.lovelace@mail.example.co.uk', "o'brien_1-2@xn--mnchen-3ya.example"]) expect(signInProblem(email), email).toBeNull();
  });

  it("says what to enter instead of a +tag, which the server signs in by no method", () => {
    expect(signInProblem('ada+query@example.com')).toBe('Enter your address without the + part: ada@example.com, not ada+query@example.com.');
    // Only the local part: the server's rule.
    expect(signInProblem('ada@a+b.example')).toBeNull();
  });

  it("refuses letters a request header doesn't carry the same way from the window as from the shell", () => {
    for (const email of ['ada@münchen.example', 'zoë@example.com', '用户@example.com']) expect(signInProblem(email), email).toContain('without accented or non-Latin letters');
  });
});

describe('validateSetupAnswers', () => {
  it('takes an email, lower-cased and trimmed, and an optional company', () => {
    expect(validateSetupAnswers({ email: '  Ada@Example.com ', company: ' Analytical Engines ' })).toEqual({
      ok: true,
      profile: { email: 'ada@example.com', company: 'Analytical Engines' },
    });
    expect(validateSetupAnswers({ email: 'ada@example.com', company: '  ' })).toEqual({ ok: true, profile: { email: 'ada@example.com' } });
    expect(validateSetupAnswers({ email: 'ada@example.com' })).toEqual({ ok: true, profile: { email: 'ada@example.com' } });
  });

  it('says what to fix, on its field', () => {
    expect(validateSetupAnswers({})).toEqual({ ok: false, errors: { email: 'Enter your email address.' } });
    expect(validateSetupAnswers({ email: 'ada' })).toEqual({ ok: false, errors: { email: 'Enter an email address like ada@example.com.' } });
    expect(validateSetupAnswers({ email: `${'a'.repeat(250)}@example.com` })).toMatchObject({ ok: false, errors: { email: expect.any(String) } });
    expect(validateSetupAnswers({ email: 'ada@example.com', company: 'x'.repeat(201) })).toEqual({ ok: false, errors: { company: 'Use a shorter name (200 characters at most).' } });
    // An address the server would never sign in must not get past this screen: there is no way back to it.
    expect(validateSetupAnswers({ email: 'Ada+Query@example.com' })).toEqual({ ok: false, errors: { email: 'Enter your address without the + part: ada@example.com, not ada+query@example.com.' } });
    expect(validateSetupAnswers({ email: 'zoë@example.com' })).toMatchObject({ ok: false, errors: { email: expect.stringContaining("can't sign in with this address yet") } });
  });

  it("trusts nothing about the page's answer", () => {
    for (const raw of [null, 'ada@example.com', 7, [], { email: { toString: () => 'ada@example.com' } }, { email: ['ada@example.com'] }]) {
      expect(validateSetupAnswers(raw).ok, JSON.stringify(raw)).toBe(false);
    }
  });
});

describe('setUpIfNeeded', () => {
  it('skips the screen once there is a profile', async () => {
    const config = { version: /** @type {const} */ (1), profile: { email: 'ada@example.com' }, port: 4317, window: null };
    const readyChecks = vi.fn();
    const setup = await setUpIfNeeded({ userDataDir: '/nowhere', config, readyChecks });
    expect(setup).toMatchObject({ profile: { email: 'ada@example.com' }, config, firstRun: false });
    expect(readyChecks).not.toHaveBeenCalled();
    expect(electron.windows).toHaveLength(0);
    // Nothing to close, nothing to report to.
    setup?.close();
    setup?.report({ id: 'database', label: 'The database on this computer starts', status: 'ok' });
  });
});

describe('the setup screen', () => {
  /** @type {string} */
  let userDataDir;
  beforeEach(() => {
    vi.clearAllMocks();
    electron.windows.length = 0;
    for (const channel of Object.keys(electron.ipc)) delete electron.ipc[channel];
    userDataDir = mkdtempSync(path.join(tmpdir(), 'qd-wizard-'));
  });
  afterEach(() => rmSync(userDataDir, { recursive: true, force: true }));

  const passing = [{ id: /** @type {const} */ ('keychain'), label: 'The system keychain is available', status: /** @type {const} */ ('ok') }];
  /** @param {{ readyChecks?: () => Promise<any[]>; show?: boolean; dir?: string }} [options] */
  function open({ readyChecks = vi.fn(async () => passing), show, dir = userDataDir } = {}) {
    const answered = setUpIfNeeded({ userDataDir: dir, config: defaultConfig(), readyChecks, ...(show !== undefined && { show }) });
    const [window] = electron.windows;
    const page = { sender: window.webContents, senderFrame: { parent: null } };
    /** @param {unknown} answers @param {object} [event] */
    const submit = (answers, event = page) => electron.ipc[SUBMIT_CHANNEL](event, answers);
    return { answered, window, submit, readyChecks };
  }
  const good = { email: 'Ada@Example.com', company: 'Analytical Engines' };

  it('is a sandboxed window on a session of its own that keeps nothing and may do nothing', () => {
    const { window } = open();
    expect(window.options).toMatchObject({ show: false, title: 'Set up Query' });
    expect(window.options.webPreferences).toMatchObject({ partition: 'query-desktop-setup', contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false });
    // In memory: no "persist:" prefix.
    expect(electron.fromPartition).toHaveBeenCalledWith('query-desktop-setup');
    expect(path.basename(window.options.webPreferences.preload)).toBe('setup.cjs');
    expect(existsSync(window.options.webPreferences.preload)).toBe(true);
    const request = vi.fn();
    electron.permissions.request({}, 'media', request);
    expect(request).toHaveBeenCalledWith(false);
    expect(electron.permissions.check()).toBe(false);
  });

  it('loads its one local page, which goes nowhere and opens nothing', () => {
    const { window } = open();
    const [page] = window.loadFile.mock.calls[0];
    expect(path.basename(page)).toBe('index.html');
    expect(existsSync(page)).toBe(true);
    expect(window.webContents.openHandler({ url: 'https://example.org/' })).toEqual({ action: 'deny' });
    for (const event of ['will-navigate', 'will-attach-webview']) {
      const preventDefault = vi.fn();
      window.webContents.listeners[event]({ preventDefault, url: 'https://example.org/' });
      expect(preventDefault, event).toHaveBeenCalledOnce();
    }
  });

  it("shows once it is ready, unless it is the smoke test's", () => {
    const shown = open().window;
    shown.listeners['ready-to-show']();
    expect(shown.show).toHaveBeenCalledOnce();
    electron.windows.length = 0;
    const hidden = open({ show: false }).window;
    expect(hidden.listeners).not.toHaveProperty('ready-to-show');
  });

  it("takes answers from its own page's top frame only", async () => {
    const { window, submit, readyChecks } = open();
    await expect(submit(good, { sender: {}, senderFrame: { parent: null } })).rejects.toThrow('Not the setup screen');
    await expect(submit(good, { sender: window.webContents, senderFrame: { parent: {} } })).rejects.toThrow('Not the setup screen');
    await expect(submit(good, { sender: window.webContents, senderFrame: null })).rejects.toThrow('Not the setup screen');
    expect(readyChecks).not.toHaveBeenCalled();
    expect(readConfig(userDataDir).existed).toBe(false);
  });

  it('sends an answer it refuses back with what to fix, before it checks or saves anything', async () => {
    const { submit, readyChecks } = open();
    expect(await submit({ email: 'ada+query@example.com' })).toEqual({ ok: false, errors: { email: expect.stringContaining('without the + part') } });
    expect(readyChecks).not.toHaveBeenCalled();
    expect(readConfig(userDataDir).existed).toBe(false);
  });

  it('saves nothing while a ready check fails, and can be asked again', async () => {
    const failing = [...passing, { id: 'port', label: 'Port 4317 is free', status: 'failed', fix: 'Port 4317 is in use by another program.' }];
    const readyChecks = vi.fn(async () => failing);
    const { answered, submit } = open({ readyChecks });
    expect(await submit(good)).toEqual({ ok: false, checks: failing });
    expect(readConfig(userDataDir).existed).toBe(false);
    // Fixed, and "Check again".
    readyChecks.mockResolvedValue(passing);
    expect(await submit(good)).toEqual({ ok: true, checks: passing });
    const setup = await answered;
    expect(setup).toMatchObject({ profile: { email: 'ada@example.com', company: 'Analytical Engines' }, firstRun: true });
    expect(setup?.config.profile).toEqual({ email: 'ada@example.com', company: 'Analytical Engines' });
    expect(readConfig(userDataDir).config.profile).toEqual({ email: 'ada@example.com', company: 'Analytical Engines' });
  });

  it('answers a second click the same way, and does the work once', async () => {
    /** @type {(value: any[]) => void} */
    let finishChecks = () => {};
    const readyChecks = vi.fn(() => new Promise((resolve) => void (finishChecks = resolve)));
    const { answered, submit } = open({ readyChecks: /** @type {any} */ (readyChecks) });
    const first = submit(good);
    // While the first is still checking.
    expect(await submit(good)).toEqual({ ok: false, errors: { form: 'Already setting up.' } });
    finishChecks(passing);
    expect(await first).toEqual({ ok: true, checks: passing });
    await answered;
    // Once done: the same answer, no second save, no second check.
    expect(await submit({ email: 'someone-else@example.com' })).toEqual({ ok: true, checks: passing });
    expect(readyChecks).toHaveBeenCalledTimes(1);
    expect(readConfig(userDataDir).config.profile?.email).toBe('ada@example.com');
  });

  it("says so on the form when the answers can't be saved, and stays open", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A file where the folder should be.
    const blocked = path.join(userDataDir, 'not-a-folder');
    writeFileSync(blocked, '');
    try {
      const { submit, window } = open({ dir: blocked });
      const result = await submit(good);
      expect(result).toEqual({ ok: false, errors: { form: expect.stringContaining("Your answers couldn't be saved: ") } });
      expect(window.close).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("stays up, showing the start's database check, until the app's window replaces it", async () => {
    const { answered, window, submit } = open();
    await submit(good);
    const setup = await answered;
    const check = { id: /** @type {const} */ ('database'), label: 'The database on this computer starts', status: /** @type {const} */ ('running') };
    setup?.report(check);
    expect(window.webContents.send).toHaveBeenCalledWith(CHECK_CHANNEL, check);
    expect(window.close).not.toHaveBeenCalled();
    setup?.close();
    expect(window.close).toHaveBeenCalledOnce();
    expect(electron.ipcMain.removeHandler).toHaveBeenCalledWith(SUBMIT_CHANNEL);
    // Closed: nothing more is sent to it, and closing again does nothing.
    setup?.report({ ...check, status: 'ok' });
    setup?.close();
    expect(window.webContents.send).toHaveBeenCalledTimes(1);
    expect(window.close).toHaveBeenCalledOnce();
  });

  it('is nothing to start with when it is closed before it is answered: the app quits', async () => {
    const { answered, window } = open();
    window.close();
    expect(await answered).toBeNull();
    expect(electron.ipc).not.toHaveProperty(SUBMIT_CHANNEL);
    expect(readConfig(userDataDir).existed).toBe(false);
  });
});

describe('the setup page', () => {
  const html = read('../setup/index.html');
  const preload = read('../preload/setup.cjs');

  it('loads only its own files, with no inline code', () => {
    expect(html).toContain("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("has every element its script looks up, and an error line for every field main can refuse", () => {
    const script = read('../setup/setup.js');
    for (const [, id] of script.matchAll(/byId\('([a-z-]+)'\)/g)) expect(html, id).toContain(`id="${id}"`);
    for (const field of ['form', 'email', 'company']) expect(html).toContain(`id="${field}-error"`);
  });

  it("uses main's channels in its preload, which can't import them", () => {
    expect(preload).toContain(`const SUBMIT_CHANNEL = '${SUBMIT_CHANNEL}';`);
    expect(preload).toContain(`const CHECK_CHANNEL = '${CHECK_CHANNEL}';`);
  });

  it("shows the repository's own wordmark", () => {
    // A Windows checkout gives the repository's copy CRLF line ends; desktop/ is always LF (.gitattributes).
    const lf = (/** @type {string} */ text) => text.replace(/\r\n/g, '\n');
    expect(lf(read('../setup/wordmark.svg'))).toBe(lf(read('../../docs/assets/brand/query-wordmark-black.svg')));
  });
});
