/**
 * What the window may load and who the shell says it is. The server's
 * trusted-header sign-in (src/lib/auth/providers.ts) is made for an auth
 * proxy that sets the header on every request it lets through. Here the
 * shell is that proxy, for its own window only: the header (a secret name,
 * server-env.js) and the profile's email go on requests to the app's own
 * origin, made by the app's own frames, and on no other request. Everything
 * else the window would open goes to the system browser.
 */

/** @param {string} url */
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * @param {string} url
 * @param {string} origin the app's (server-env.js appUrlFor)
 */
export function isAppUrl(url, origin) {
  return originOf(url) === origin;
}

/**
 * Whether a URL is the app's sign-in page: where the server sends a window
 * that isn't signed in yet, and where the page signs it in without a click
 * (the shell's header is on its request) and moves on.
 * @param {string} url
 * @param {string} origin
 */
export function isSignInUrl(url, origin) {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && parsed.pathname === '/login';
  } catch {
    return false;
  }
}

/**
 * The URL to hand the system browser, or null for one it must not get:
 * shell.openExternal opens any scheme an app registered (file:, custom
 * handlers), so only web and mail links leave the app.
 * @param {string} url
 */
export function externalUrl(url) {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * @typedef {object} FrameLike
 * @property {string} origin
 * @property {FrameLike | null} parent
 */

/**
 * @typedef {object} RequestLike
 * @property {string} url
 * @property {number} [webContentsId]
 * @property {FrameLike | null} [frame]
 * @property {Record<string, string>} requestHeaders
 */

/**
 * Whether a request is the app's own: to its origin, from a frame of one of
 * the app's windows. webRequest filters by URL, not by who asks, so a
 * third-party frame in the window (an embed, a WebContainer preview) asking
 * for the app's origin matches too, and must not be signed in. Top frames are
 * the app's: the navigation guards (window.js) keep them on its origin.
 * Requests with no frame (service workers, the browser itself) get nothing.
 * @param {RequestLike} details
 * @param {string} origin
 */
export function isAppRequest(details, origin) {
  if (!isAppUrl(details.url, origin) || details.webContentsId === undefined) return false;
  try {
    const frame = details.frame;
    if (!frame) return false;
    return frame.parent === null || frame.origin === origin;
  } catch {
    // A frame disposed mid-request throws on access.
    return false;
  }
}

/** Whether two URLs name the same host, whatever the scheme and port. @param {string} url @param {string} origin */
function sameHost(url, origin) {
  try {
    return new URL(url).hostname === new URL(origin).hostname;
  } catch {
    return false;
  }
}

/**
 * The request's headers as the proxy sends them on: the sign-in header set on
 * the app's own requests, and removed from every other one, as a proxy must
 * (a header that arrives twice is refused by the server, and a page that
 * somehow learned the name still couldn't send it anywhere). The sign-in
 * cookie is removed from requests to another port of the app's host.
 * @param {RequestLike} details
 * @param {{ origin: string; header: string; email: string }} identity
 * @returns {Record<string, string>}
 */
export function signInHeaders(details, { origin, header, email }) {
  const ours = header.toLowerCase();
  // Cookies are kept by host, not by port: a request to another port of this computer would
  // carry the app's sign-in to whichever program listens there.
  const otherPort = !isAppUrl(details.url, origin) && sameHost(details.url, origin);
  /** @type {Record<string, string>} */
  const headers = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lower = name.toLowerCase();
    if (lower !== ours && !(otherPort && lower === 'cookie')) headers[name] = value;
  }
  if (isAppRequest(details, origin)) headers[header] = email;
  return headers;
}
