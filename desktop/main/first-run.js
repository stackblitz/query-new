/**
 * The first setup step, answered for the user. A new install has no owner and
 * no sign-in policy: a self-hoster opens the setup link from the server's log,
 * then fills in Settings → Admin → Company & sign-in (docs/SELF_HOST.md, Set
 * up). The setup screen already asked the name of whoever is using this computer, so the shell
 * does both, through the same routes a browser would use:
 *
 * 1. It signs in as the profile with the server's trusted-header method, which
 *    makes that address the install's first owner (BOOTSTRAP_ADMIN_EMAIL).
 * 2. While nothing is stored, it saves Company & sign-in: the domain of the
 *    profile's address (the app's own, so no real address is ever admitted) and
 *    no sign-in methods, so the deployment's own (the shell's header) keeps
 *    applying.
 *
 * Plain HTTP from the main process to the loopback server, before the window
 * opens. The sign-in the server gives is then the window's (window.js
 * adoptSignIn), so it opens on the app and not on the sign-in page. A failure
 * here is logged, not fatal: the sign-in page signs the window in itself
 * (request-policy.js), and the guided setup asks the question.
 */

const SIGN_IN_PATH = '/api/auth/callback/trusted-header';
const TIMEOUT_MS = 15_000;

/**
 * @typedef {(url: string, init?: RequestInit) => Promise<Response>} FetchFn
 * @typedef {{ request: (path: string, init?: RequestInit) => Promise<Response> }} ShellSession
 * @typedef {[name: string, value: string][]} SignInCookies the cookies of a sign-in, as the server set them
 */

/** The domain the first config allows: what follows the last at sign, lower case, as the server compares it. @param {string} email */
export function emailDomain(email) {
  return email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase();
}

/**
 * A session with the server, as the shell: cookies kept in memory, the
 * sign-in header on every request (the shell is the proxy).
 * @param {{ appUrl: string; header: string; email: string; fetch?: FetchFn }} options
 * @returns {Promise<ShellSession & { cookies: () => SignInCookies }>}
 */
export async function signInAsShell({ appUrl, header, email, fetch = globalThis.fetch }) {
  /** @type {Map<string, string>} */
  const jar = new Map();
  /** @param {Response} res */
  const keep = (res) => {
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const at = pair.indexOf('=');
      if (at < 1) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (value === '' || /;\s*max-age=0/i.test(cookie)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  /** @param {string} path @param {RequestInit} [init] */
  const request = async (path, init = {}) =>
    keep(
      await fetch(`${appUrl}${path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...init,
        headers: { ...init.headers, [header]: email, cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; ') },
      }),
    );
  // Auth.js's form post: its CSRF token, and the answer as JSON instead of a redirect.
  const { csrfToken } = /** @type {{ csrfToken?: string }} */ (await (await request('/api/auth/csrf')).json());
  if (typeof csrfToken !== 'string') throw new Error('The server gave no sign-in token.');
  const res = await request(SIGN_IN_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-auth-return-redirect': '1' },
    body: new URLSearchParams({ csrfToken, callbackUrl: `${appUrl}/` }).toString(),
  });
  const session = /** @type {{ user?: { email?: string } } | null} */ (await (await request('/api/auth/session')).json());
  if (session?.user?.email?.toLowerCase() !== email.toLowerCase()) {
    throw new Error(`The server didn't sign ${email} in (HTTP ${res.status}).`);
  }
  return { request, cookies: () => [...jar] };
}

/**
 * Saves Company & sign-in while nothing is stored: "saved". Once anything is
 * (this start's or an admin's), it is the admin's: "kept".
 * @param {{ session: ShellSession; email: string }} options
 * @returns {Promise<'saved' | 'kept'>}
 */
export async function saveCompanyIfUnset({ session, email }) {
  const current = await session.request('/api/admin/company');
  if (!current.ok) throw new Error(`Company & sign-in couldn't be read (HTTP ${current.status}).`);
  const { version } = /** @type {{ version: number | null }} */ (await current.json());
  if (version !== null) return 'kept';
  const saved = await session.request('/api/admin/company', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      expectedVersion: null,
      signIn: { allowedEmailDomains: [emailDomain(email)], providers: [] },
    }),
  });
  if (saved.ok) {
    // Match the Dock on a brand-new install. Use the version we just created,
    // never a later one: a custom name or a concurrent edit always wins.
    const { version: created } = await saved.json();
    await session.request('/api/admin/branding', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: created, branding: { productName: 'Query', theme: {} } }),
    }).catch(() => undefined); // Cosmetic only: the sign-in is already saved.
    return 'saved';
  }
  // 409: saved meanwhile (another window of a second launch can't exist; a retry of this one can).
  if (saved.status === 409) return 'kept';
  const body = /** @type {{ error?: string }} */ (await saved.json().catch(() => ({})));
  throw new Error(`Company & sign-in wasn't saved (HTTP ${saved.status}${body.error ? `: ${body.error}` : ''}).`);
}

/**
 * Both steps, never throwing: "failed" leaves the question to the guided
 * setup. `cookies` is the sign-in for the window to open with; none when the
 * shell couldn't sign in, and the sign-in page then signs the window in.
 * @param {{ appUrl: string; header: string; email: string; fetch?: FetchFn; log?: (line: string) => void }} options
 * @returns {Promise<{ outcome: 'saved' | 'kept' | 'failed'; cookies: SignInCookies }>}
 */
export async function prepareFirstRun({ appUrl, header, email, fetch, log = () => {} }) {
  /** @param {unknown} error */
  const failed = (error) => log(`[query-desktop] The first setup step wasn't done for you: ${error instanceof Error ? error.message : String(error)}`);
  let session;
  try {
    session = await signInAsShell({ appUrl, header, email, fetch });
  } catch (error) {
    failed(error);
    return { outcome: 'failed', cookies: [] };
  }
  try {
    const outcome = await saveCompanyIfUnset({ session, email });
    if (outcome === 'saved') log(`[query-desktop] Saved Company & sign-in for ${emailDomain(email)}.`);
    return { outcome, cookies: session.cookies() };
  } catch (error) {
    failed(error);
    return { outcome: 'failed', cookies: session.cookies() };
  }
}
