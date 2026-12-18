import { BrowserWindow, session, shell } from 'electron';
import { windowIcon } from './app-icon.js';
import { externalUrl, isAppUrl, signInHeaders } from './request-policy.js';

/**
 * The app's session. Persistent, so what the web app keeps in the browser
 * (theme, sidebar, the last model picked) survives a restart as it does in a
 * browser tab. Its cookies don't: clearSessionCookies runs at every start and
 * quit, so the sign-in an earlier launch left is gone before the server is
 * reachable again, and each start signs in afresh (adoptSignIn).
 */
export const PARTITION = 'persist:query-desktop';

/** What the app's own pages may be granted: the microphone (voice input), notifications, the clipboard, full screen. Nothing else, to anyone. */
const PERMISSIONS = new Set(['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);

/** No preload and no IPC: the page is the same web app a browser gets, and can ask the shell for nothing. */
export function webPreferences() {
  return { partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false };
}

export function clearSessionCookies() {
  return session.fromPartition(PARTITION).clearStorageData({ storages: ['cookies'] });
}

/**
 * Signs the app's session in with the cookies the server gave the shell
 * (first-run.js), so a window opens on the app and not on the sign-in page.
 * Set as the server sets them: for the app's origin, out of the page's reach.
 * @param {string} origin
 * @param {[name: string, value: string][]} cookies
 */
export async function adoptSignIn(origin, cookies) {
  const jar = session.fromPartition(PARTITION).cookies;
  for (const [name, value] of cookies) await jar.set({ url: origin, name, value, path: '/', httpOnly: true, sameSite: 'lax' });
}

/**
 * Makes the shell the server's auth proxy for this session (request-policy.js):
 * a window that isn't signed in, or whose sign-in ran out, is signed in by the
 * server's sign-in page without a click. Grants the permissions in PERMISSIONS
 * to the app's origin only. No URL filter: every
 * request passes through, so the sign-in header is also taken off requests
 * that must not carry it.
 * @param {{ origin: string; header: string; email: string }} identity
 */
export function setUpAppSession(identity) {
  const ses = session.fromPartition(PARTITION);
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ requestHeaders: signInHeaders(details, identity) });
  });
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => callback(PERMISSIONS.has(permission) && isAppUrl(details.requestingUrl, identity.origin)));
  // requestingOrigin arrives as a URL ("http://127.0.0.1:4317/"), so it is parsed, not compared.
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin) => PERMISSIONS.has(permission) && isAppUrl(requestingOrigin, identity.origin));
}

/**
 * Ends the session's use of the server: every request is cancelled, the app's
 * windows are closed and the sign-in is dropped. For a server that stopped
 * while the app runs: its port is free again, another program could take it,
 * and a page still open would send that program the sign-in header and cookie
 * with its next request.
 */
export function cutOffAppSession() {
  const ses = session.fromPartition(PARTITION);
  ses.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
  ses.webRequest.onBeforeSendHeaders((_details, callback) => callback({ cancel: true }));
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.webContents.session === ses) window.destroy();
  }
  void clearSessionCookies().catch(() => {});
}

/** @param {string} url */
function openOutside(url) {
  const external = externalUrl(url);
  if (external) void shell.openExternal(external);
}

/**
 * Keeps every window's top frame on the app: links and redirects elsewhere,
 * and new windows for other origins, open in the system browser instead,
 * where nothing signs them in. A new window for the app's own URL opens as
 * another app window.
 * @param {Electron.WebContents} contents
 * @param {string} origin
 */
export function guardNavigation(contents, origin) {
  contents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url, origin)) return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: webPreferences() } };
    openOutside(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    if (isAppUrl(event.url, origin)) return;
    event.preventDefault();
    openOutside(event.url);
  });
  contents.on('will-redirect', (event) => {
    if (!event.isMainFrame || isAppUrl(event.url, origin)) return;
    event.preventDefault();
    openOutside(event.url);
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/**
 * @param {{ url: string; state: { x?: number; y?: number; width: number; height: number; maximized: boolean } | null; show?: boolean }} options
 *   state: the last window's, from config.js's restoredWindow; show false: never shown (the smoke test's)
 */
export function createAppWindow({ url, state, show = true }) {
  const window = new BrowserWindow({
    width: state?.width ?? 1280,
    height: state?.height ?? 820,
    ...(state?.x !== undefined && state.y !== undefined && { x: state.x, y: state.y }),
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Query',
    ...windowIcon(),
    webPreferences: webPreferences(),
  });
  if (state?.maximized) window.maximize();
  if (show) window.once('ready-to-show', () => window.show());
  window.loadURL(url).catch((error) => console.error('[query-desktop] The window could not load the app:', error));
  return window;
}
