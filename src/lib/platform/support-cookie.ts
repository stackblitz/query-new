// Platform support sessions (src/lib/platform/support.ts): the names
// the proxy needs too, kept apart so it doesn't pull in the DB client.

/** The httpOnly cookie holding a support token (src/lib/impersonation-token.ts). */
export const SUPPORT_COOKIE = 'platform-support';

/**
 * Request header the proxy sets to `<METHOD> <pathname>` on every request it
 * passes on, replacing any the client sent, so a support session can audit
 * each mutation: route handlers aren't told the method otherwise.
 */
export const SUPPORT_REQUEST_HEADER = 'x-query-support-request';

/** The longest support session, and the default. */
export const SUPPORT_SESSION_MAX_MINUTES = 60;
