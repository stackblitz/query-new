import { getTrustedRequestAppUrlFrom } from '@/lib/request-url';

/**
 * OAuth 2.1 for the remote MCP server, per the MCP authorization
 * spec: Claude's web, desktop and mobile apps discover the authorization
 * server from /mcp's 401, register themselves (RFC 7591), send the user to
 * /oauth/authorize to sign in and approve, and get a grant that acts as that
 * user. Personal `query_` tokens keep working alongside, for Claude Code and
 * scripts.
 *
 * The app is both the resource server (/mcp) and the authorization server,
 * so the issuer is the app's origin and the one resource is `<origin>/mcp`.
 */

/** An access token's life. Short: a revoked grant's access token is dead anyway, but a leaked one ages out. */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

/** A refresh token's life, renewed by every refresh. A grant unused this long ends. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** An authorization code's life (RFC 6749 §4.1.2 recommends at most 10 minutes). */
export const AUTHORIZATION_CODE_TTL_SECONDS = 10 * 60;

/**
 * Refresh tokens get their own prefix, so a leaked one is identifiable on
 * sight. One presented to /mcp matches no access token hash and 401s.
 */
export const REFRESH_TOKEN_PREFIX = 'query_rt_';

export interface OAuthUrls {
  issuer: string;
  /** The protected resource (RFC 8707): what clients send as `resource`. */
  resource: string;
  resourceMetadata: string;
  authorizationServerMetadata: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  revocationEndpoint: string;
}

export function oauthUrls(base: string): OAuthUrls {
  const origin = new URL(base).origin;
  return {
    issuer: origin,
    resource: `${origin}/mcp`,
    resourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
    authorizationServerMetadata: `${origin}/.well-known/oauth-authorization-server`,
    authorizationEndpoint: `${origin}/oauth/authorize`,
    tokenEndpoint: `${origin}/api/oauth/token`,
    registrationEndpoint: `${origin}/api/oauth/register`,
    revocationEndpoint: `${origin}/api/oauth/revoke`,
  };
}

/**
 * The URLs for the host this request arrived on, when it is one we serve
 * (APP_URL or TRUSTED_APP_HOSTS), else APP_URL's. Never the raw Host header:
 * the issuer and the resource are what tokens are bound to, and a forged
 * header must not choose them (src/lib/request-url.ts).
 */
export function oauthUrlsFor(request: Request): OAuthUrls {
  return oauthUrls(getTrustedRequestAppUrlFrom(request));
}
