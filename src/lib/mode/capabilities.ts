/**
 * The runtime mode (QN_MODE) and what it allows: one place that
 * says how the desktop app differs from a server install, so later changes
 * read a capability here instead of checking the mode themselves.
 *
 * - "server", the default (unset or blank): StackBlitz's hosted query.new and
 *   self-host. Every value below is today's behaviour, so an unset QN_MODE
 *   changes nothing.
 * - "desktop": the self-host build started by a desktop shell for one user,
 *   on an embedded Postgres. Reserved, and nothing sets it: the desktop app
 *   (desktop/) starts the server in "server" mode, so it is the self-host app
 *   unchanged.
 *
 * Nothing reads these yet beyond the start check and the root layout; each
 * area wires its own capability in a later change. Where a capability is
 * "true" in server mode, the feature works as today, under its existing
 * settings (MULTI_TENANT, EMAIL_PROVIDER, the org's Slack connector, ...);
 * "false" will turn it off whatever those say.
 */

export type QnMode = 'server' | 'desktop';

export interface Capabilities {
  mode: QnMode;
  /**
   * Whether warehouse connections may reach loopback (localhost, 127.0.0.1,
   * ::1). Server: never, for any org (the "internal" refusal of
   * src/lib/net/host-policy.ts): it is the machine query.new runs on. Desktop:
   * the user's own computer, where a local warehouse is the normal case.
   * Link-local and cloud metadata addresses stay refused in both.
   */
  allowLocalhostWarehouses: boolean;
  /**
   * Which orgs' connections may reach private networks (RFC 1918, *.internal,
   * ...). "per-org": hostPolicyForOrg (src/lib/orgs/platform.ts) decides, as
   * today: every org in a single-tenant install, only the deployment's own org
   * in a multi-tenant one. "always": every org (desktop has only one).
   */
  allowPrivateNetworkHosts: 'per-org' | 'always';
  /** The Slack bot (events webhook, run-completion DMs, the slack connector). */
  slackBot: boolean;
  /** Transactional email (src/lib/email): sign-in links, invites, notifications. */
  email: boolean;
  /** Public share links and public dashboards, viewable signed out. */
  publicSharing: boolean;
  /**
   * Multi-tenant features: acting in orgs besides the deployment's own
   * (MULTI_TENANT), the platform console, demo orgs (DEMO_ORG_PACKS) and the
   * deleted-org purge.
   */
  multiTenant: boolean;
  /**
   * "standard": the sign-in methods of getAuthSettings() (src/lib/auth/config.ts),
   * sign-up and impersonation, as today. "desktop": only the identity the
   * desktop shell vouches for with its launch token.
   */
  signInMethods: 'standard' | 'desktop';
  /** A /mcp for local clients (Claude Desktop), authenticated by a per-install token. */
  localMcp: boolean;
  /**
   * "always": the scheduler runs as long as the server does, one replica
   * taking each job (advisory locks). "while-open": only while the desktop shell
   * is running, so a sleeping laptop misses jobs.
   */
  scheduler: 'always' | 'while-open';
}

/** Today's behaviour: the default, and what the UI assumes outside a provider. */
export const SERVER_CAPABILITIES: Capabilities = Object.freeze({
  mode: 'server',
  allowLocalhostWarehouses: false,
  allowPrivateNetworkHosts: 'per-org',
  slackBot: true,
  email: true,
  publicSharing: true,
  multiTenant: true,
  signInMethods: 'standard',
  localMcp: false,
  scheduler: 'always',
});

export const DESKTOP_CAPABILITIES: Capabilities = Object.freeze({
  mode: 'desktop',
  allowLocalhostWarehouses: true,
  allowPrivateNetworkHosts: 'always',
  slackBot: false,
  email: false,
  publicSharing: false,
  multiTenant: false,
  signInMethods: 'desktop',
  localMcp: true,
  scheduler: 'while-open',
});

/**
 * QN_MODE's value as a mode. Unset or blank is "server", so a compose file's
 * empty QN_MODE= stays today's behaviour. Anything else throws rather than
 * guess: a typo for "desktop" must not start a server with desktop's sign-in
 * off and a server's on, or the reverse.
 */
export function parseQnMode(value: string | undefined): QnMode {
  if (value === undefined || value.trim() === '') return 'server';
  if (value === 'server' || value === 'desktop') return value;
  throw new Error(`QN_MODE=${JSON.stringify(value)} is not a runtime mode: use "server" (the default when unset) or "desktop".`);
}

/** The capabilities of a mode. Pure, so the UI can be handed them as props. */
export function capabilitiesFor(mode: QnMode): Capabilities {
  return mode === 'desktop' ? DESKTOP_CAPABILITIES : SERVER_CAPABILITIES;
}

/**
 * This server's capabilities, from QN_MODE. Read per call, like
 * isMultiTenant, so tests and a changed env apply without a restart; the
 * start (src/instrumentation.ts) calls it once so an invalid QN_MODE fails
 * the start rather than the first request that reads it.
 */
export function getCapabilities(): Capabilities {
  return capabilitiesFor(parseQnMode(process.env.QN_MODE));
}
