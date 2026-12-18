import { beforeEach, describe, expect, it, vi } from 'vitest';

// Electron's session, window and shell, as far as window.js uses them.
const electron = vi.hoisted(() => {
  /** @type {Record<string, Function>} */
  const handlers = {};
  const cookies = { set: vi.fn(async (/** @type {unknown} */ _cookie) => {}) };
  const ses = {
    cookies,
    clearStorageData: vi.fn(async () => {}),
    webRequest: {
      onBeforeSendHeaders: vi.fn((/** @type {Function} */ listener) => void (handlers.beforeSendHeaders = listener)),
      onBeforeRequest: vi.fn((/** @type {Function} */ listener) => void (handlers.beforeRequest = listener)),
    },
    setPermissionRequestHandler: vi.fn((/** @type {Function} */ handler) => void (handlers.permissionRequest = handler)),
    setPermissionCheckHandler: vi.fn((/** @type {Function} */ handler) => void (handlers.permissionCheck = handler)),
  };
  /** @type {any[]} */
  const windows = [];
  const state = { loadFails: false };
  class BrowserWindow {
    /** @param {unknown} options */
    constructor(options) {
      this.options = options;
      /** @type {Record<string, Function>} */
      this.listeners = {};
      this.maximize = vi.fn();
      this.show = vi.fn();
      this.loadURL = vi.fn(async () => {
        if (state.loadFails) throw new Error('ERR_CONNECTION_REFUSED');
      });
      this.destroy = vi.fn();
      /** @type {{ session: unknown }} */
      this.webContents = { session: ses };
      windows.push(this);
    }
    static getAllWindows() {
      return windows;
    }
    /** @param {string} event @param {Function} listener */
    once(event, listener) {
      this.listeners[event] = listener;
    }
  }
  return { handlers, ses, cookies, windows, state, BrowserWindow, fromPartition: vi.fn(() => ses), openExternal: vi.fn(async (/** @type {string} */ _url) => {}) };
});
vi.mock('electron', () => ({ app: {}, BrowserWindow: electron.BrowserWindow, session: { fromPartition: electron.fromPartition }, shell: { openExternal: electron.openExternal } }));

const { PARTITION, adoptSignIn, clearSessionCookies, createAppWindow, cutOffAppSession, guardNavigation, setUpAppSession, webPreferences } = await import('./window.js');

const origin = 'http://127.0.0.1:4317';
const header = `X-Query-Desktop-${'ab'.repeat(32)}`;
const identity = { origin, header, email: 'ada@example.com' };

beforeEach(() => {
  vi.clearAllMocks();
  electron.windows.length = 0;
  electron.state.loadFails = false;
});

describe('webPreferences', () => {
  it('gives the page a sandbox, its own world, and nothing of the shell: no preload, no Node, no webview', () => {
    expect(webPreferences()).toEqual({ partition: 'persist:query-desktop', contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false });
    expect(webPreferences()).not.toHaveProperty('preload');
    expect(PARTITION).toBe('persist:query-desktop');
  });
});

describe("the session's sign-in", () => {
  it('clears cookies, and only cookies: what the web app keeps in the browser stays', async () => {
    await clearSessionCookies();
    expect(electron.fromPartition).toHaveBeenCalledWith(PARTITION);
    expect(electron.ses.clearStorageData).toHaveBeenCalledWith({ storages: ['cookies'] });
  });

  it("adopts the shell's sign-in as the server set it: for the app's origin, out of the page's reach", async () => {
    await adoptSignIn(origin, [
      ['authjs.csrf-token', 'csrf%7Chash'],
      ['authjs.session-token', 'jwt'],
    ]);
    expect(electron.cookies.set.mock.calls.map(([cookie]) => cookie)).toEqual([
      { url: origin, name: 'authjs.csrf-token', value: 'csrf%7Chash', path: '/', httpOnly: true, sameSite: 'lax' },
      { url: origin, name: 'authjs.session-token', value: 'jwt', path: '/', httpOnly: true, sameSite: 'lax' },
    ]);
    electron.cookies.set.mockClear();
    await adoptSignIn(origin, []);
    expect(electron.cookies.set).not.toHaveBeenCalled();
  });
});

describe('setUpAppSession', () => {
  const top = { origin, parent: null };
  /** @param {object} details */
  const sent = (details) => {
    const callback = vi.fn();
    electron.handlers.beforeSendHeaders({ webContentsId: 1, frame: top, requestHeaders: { Accept: '*/*' }, ...details }, callback);
    return callback.mock.calls[0][0].requestHeaders;
  };

  it("adds the sign-in header to the app's own requests, and takes it off every other one", () => {
    setUpAppSession(identity);
    expect(electron.ses.webRequest.onBeforeSendHeaders).toHaveBeenCalledTimes(1);
    // No URL filter: every request passes through the listener.
    expect(electron.ses.webRequest.onBeforeSendHeaders.mock.calls[0]).toHaveLength(1);
    expect(sent({ url: `${origin}/api/auth/callback/trusted-header` })).toEqual({ Accept: '*/*', [header]: 'ada@example.com' });
    expect(sent({ url: 'https://api.example/collect', requestHeaders: { Accept: '*/*', [header.toLowerCase()]: 'mallory@example.com' } })).toEqual({ Accept: '*/*' });
    expect(sent({ url: `${origin}/api/landing`, frame: { origin: 'https://preview.example', parent: top } })).toEqual({ Accept: '*/*' });
  });

  it("grants permissions to the app's origin only", () => {
    setUpAppSession(identity);
    /** @param {string} requestingUrl */
    const asked = (requestingUrl) => {
      const callback = vi.fn();
      electron.handlers.permissionRequest({}, 'media', callback, { requestingUrl });
      return callback.mock.calls[0][0];
    };
    expect(asked(`${origin}/chat/1`)).toBe(true);
    expect(asked('https://preview.example/')).toBe(false);
    // The check handler gets an origin, written as a URL.
    expect(electron.handlers.permissionCheck({}, 'clipboard-read', `${origin}/`)).toBe(true);
    expect(electron.handlers.permissionCheck({}, 'clipboard-read', 'https://preview.example/')).toBe(false);
    expect(electron.handlers.permissionCheck(null, 'notifications', '')).toBe(false);
  });

  it('grants the app the few permissions it uses, and no other to anyone', () => {
    setUpAppSession(identity);
    /** @param {string} permission */
    const asked = (permission) => {
      const callback = vi.fn();
      electron.handlers.permissionRequest({}, permission, callback, { requestingUrl: `${origin}/chat/1` });
      return callback.mock.calls[0][0];
    };
    for (const permission of ['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']) expect(asked(permission), permission).toBe(true);
    // openExternal would start another program from a frame, past the navigation guards.
    for (const permission of ['openExternal', 'geolocation', 'display-capture', 'fileSystem', 'usb', 'serial', 'hid', 'midiSysex', 'pointerLock', 'unknown']) {
      expect(asked(permission), permission).toBe(false);
      expect(electron.handlers.permissionCheck({}, permission, `${origin}/`), permission).toBe(false);
    }
  });
});

describe('cutOffAppSession', () => {
  it("cancels every request, closes the app's windows and drops the sign-in", () => {
    setUpAppSession(identity);
    const appWindow = createAppWindow({ url: origin, state: null });
    const other = createAppWindow({ url: origin, state: null });
    /** @type {any} */ (other).webContents = { session: {} };
    cutOffAppSession();
    for (const listener of [electron.handlers.beforeRequest, electron.handlers.beforeSendHeaders]) {
      const callback = vi.fn();
      listener({ url: `${origin}/api/notifications/stream`, webContentsId: 1, frame: { origin, parent: null }, requestHeaders: {} }, callback);
      // Cancelled: no header, no cookie, no request.
      expect(callback).toHaveBeenCalledExactlyOnceWith({ cancel: true });
    }
    expect(appWindow.destroy).toHaveBeenCalledOnce();
    // A window of another session (the setup screen) stays: it shows what went wrong.
    expect(other.destroy).not.toHaveBeenCalled();
    expect(electron.ses.clearStorageData).toHaveBeenCalledWith({ storages: ['cookies'] });
  });
});

describe('guardNavigation', () => {
  function contents() {
    /** @type {Record<string, Function>} */
    const listeners = {};
    /** @type {{ open?: Function }} */
    const handler = {};
    const fake = {
      setWindowOpenHandler: vi.fn((/** @type {Function} */ fn) => void (handler.open = fn)),
      on: vi.fn((/** @type {string} */ event, /** @type {Function} */ listener) => void (listeners[event] = listener)),
    };
    guardNavigation(/** @type {any} */ (fake), origin);
    /** @param {string} name @param {object} event */
    const emit = (name, event) => {
      const full = { preventDefault: vi.fn(), ...event };
      listeners[name](full);
      return full.preventDefault.mock.calls.length > 0;
    };
    return { open: (/** @type {string} */ url) => /** @type {Function} */ (handler.open)({ url }), emit };
  }

  it("opens the app's own URLs as another app window, with the same preferences", () => {
    expect(contents().open(`${origin}/dashboard/1`)).toEqual({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: webPreferences() } });
    expect(electron.openExternal).not.toHaveBeenCalled();
  });

  it('hands every other web or mail link to the system browser, and nothing else to anything', () => {
    const { open } = contents();
    expect(open('https://console.anthropic.com/settings/keys')).toEqual({ action: 'deny' });
    expect(open('mailto:ada@example.com')).toEqual({ action: 'deny' });
    expect(electron.openExternal.mock.calls.map(([url]) => url)).toEqual(['https://console.anthropic.com/settings/keys', 'mailto:ada@example.com']);
    electron.openExternal.mockClear();
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'vscode://file/x', 'not a url']) expect(open(url), url).toEqual({ action: 'deny' });
    expect(electron.openExternal).not.toHaveBeenCalled();
  });

  it('keeps the top frame on the app: a link or a redirect elsewhere opens in the browser instead', () => {
    const { emit } = contents();
    expect(emit('will-navigate', { url: `${origin}/settings` })).toBe(false);
    expect(emit('will-navigate', { url: 'https://example.org/' })).toBe(true);
    expect(emit('will-redirect', { url: 'https://idp.example/authorize', isMainFrame: true })).toBe(true);
    expect(electron.openExternal.mock.calls.map(([url]) => url)).toEqual(['https://example.org/', 'https://idp.example/authorize']);
    // A frame inside the page may go elsewhere (an embed); the page's own redirects stay.
    expect(emit('will-redirect', { url: 'https://preview.example/next', isMainFrame: false })).toBe(false);
    expect(emit('will-redirect', { url: `${origin}/login`, isMainFrame: true })).toBe(false);
  });

  it('attaches no webview', () => {
    expect(contents().emit('will-attach-webview', {})).toBe(true);
  });
});

describe('createAppWindow', () => {
  it('opens hidden on the URL, and shows once there is something to show', () => {
    const window = /** @type {any} */ (createAppWindow({ url: `${origin}/get-started`, state: null }));
    expect(window.options).toMatchObject({ width: 1280, height: 820, minWidth: 720, minHeight: 480, show: false, title: 'Query', webPreferences: webPreferences() });
    expect(window.options).not.toHaveProperty('x');
    expect(window.loadURL).toHaveBeenCalledWith(`${origin}/get-started`);
    expect(window.show).not.toHaveBeenCalled();
    window.listeners['ready-to-show']();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.maximize).not.toHaveBeenCalled();
  });

  it("restores the last window's place and size, maximized if it was", () => {
    const placed = /** @type {any} */ (createAppWindow({ url: origin, state: { x: 40, y: 60, width: 1000, height: 700, maximized: true } }));
    expect(placed.options).toMatchObject({ x: 40, y: 60, width: 1000, height: 700 });
    expect(placed.maximize).toHaveBeenCalledOnce();
    // A size without a place (its display is gone): the OS places it.
    const sized = /** @type {any} */ (createAppWindow({ url: origin, state: { width: 900, height: 600, maximized: false } }));
    expect(sized.options).toMatchObject({ width: 900, height: 600 });
    expect(sized.options).not.toHaveProperty('x');
  });

  it("never shows the smoke test's window", () => {
    const window = /** @type {any} */ (createAppWindow({ url: origin, state: null, show: false }));
    expect(window.listeners).not.toHaveProperty('ready-to-show');
    expect(window.loadURL).toHaveBeenCalledWith(origin);
  });

  it("says so, and throws nothing, when the app can't be loaded", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    electron.state.loadFails = true;
    try {
      expect(() => createAppWindow({ url: origin, state: null })).not.toThrow();
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith('[query-desktop] The window could not load the app:', expect.objectContaining({ message: 'ERR_CONNECTION_REFUSED' })));
    } finally {
      error.mockRestore();
    }
  });
});
