export const CROSS_SITE_REFUSED = 'Cross-site request refused';

/**
 * Whether a cookie-authenticated request may have come from our own pages.
 * SameSite=Lax stops cross-site POSTs, not ones from a sibling
 * subdomain, so mutating API requests are checked here:
 *
 * 1. `Sec-Fetch-Site: cross-site` is refused; `same-origin` is allowed.
 * 2. Otherwise an `Origin` header must equal the request's own origin or
 *    explicitly configured `APP_URL`'s. The header must already be a serialized origin, as
 *    browsers send it (lowercase, no default port, nothing after the host);
 *    those two sides are normalized. `Origin: null` is refused.
 * 3. No Origin: `Sec-Fetch-Site: same-site` is refused, `none` (typed into the
 *    address bar) allowed.
 * 4. Neither header: allowed. Non-browser clients and old browsers send neither,
 *    and neither is a browser CSRF vector.
 *
 * The request's own origin is built from x-forwarded-host/host, as
 * `getRequestAppUrlFrom` does, because previews have no APP_URL and per-PR
 * hostnames. That is safe here though Host is client-supplied: a victim's
 * browser sets it to the real target, and a cross-site page can't override it.
 */
export function isSameOriginRequest(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite === 'cross-site') return false;
  if (fetchSite === 'same-origin') return true;

  const origin = request.headers.get('origin');
  if (origin !== null) {
    const claimed = normalizeOrigin(origin);
    if (!claimed || claimed !== origin) return false;
    return claimed === requestOrigin(request) || claimed === normalizeOrigin(process.env.APP_URL ?? '');
  }

  if (fetchSite) return fetchSite === 'none';
  return true;
}

/** The origin the request arrived on, from x-forwarded-host/host and x-forwarded-proto. */
export function requestOrigin(request: Request): string | null {
  const url = new URL(request.url);
  const host = (request.headers.get('x-forwarded-host') ?? request.headers.get('host'))?.split(',')[0]?.trim() || url.host;
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(/:$/, '');
  return normalizeOrigin(`${proto}://${host}`);
}

/** `https://Q.example:443` → `https://q.example`; null for `null` and anything unparseable or opaque. */
function normalizeOrigin(value: string): string | null {
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}
