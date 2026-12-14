/**
 * Absolute base URL for links we hand to somebody outside the browser — Slack
 * DMs, MCP tool results.
 *
 * APP_URL first, the deployment's public URL (selfhost/.env, a Kubernetes
 * overlay). Then QN_DEFAULT_APP_URL: a base for links only, for a deployment
 * that doesn't set APP_URL because APP_URL also names an origin requests are
 * accepted from (src/lib/http/same-origin.ts), as a preview deployment does.
 * Then localhost, which is only ever right on a dev machine: a
 * deployed instance that emits a localhost link sends the reader nowhere, so
 * in production (NODE_ENV=production) that fallback is warned about once. The app names no
 * deployment's host of its own. Never has a trailing slash.
 */
let warned = false;

export function getAppUrl(): string {
  const configured = process.env.APP_URL?.trim() || process.env.QN_DEFAULT_APP_URL?.trim();
  if (configured) return configured.replace(/\/$/, '');
  if (process.env.NODE_ENV === 'production' && !warned) {
    warned = true;
    console.warn('[app-url] APP_URL is not set, so links sent outside the browser (Slack, notifications, MCP) point at localhost. Set it to the public base URL.');
  }
  return `http://localhost:${process.env.PORT?.trim() || 3000}`;
}
