/**
 * Where /login may send a user after sign-in, from its `?returnTo=`: only
 * the MCP server's OAuth consent page (src/app/oauth/authorize),
 * whose client's flow is lost if sign-in lands on '/'. Anything else is null,
 * so the parameter can't become an open redirect, not even within the app.
 */
export function signInReturnTo(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/oauth/authorize')) return null;
  // Backslashes and control characters are where browsers and URL parsers disagree.
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  const base = 'http://return-to.invalid';
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.origin !== base || url.pathname !== '/oauth/authorize') return null;
  return `${url.pathname}${url.search}`;
}
