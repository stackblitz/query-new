import { hashToken, identifyTokenForAudit, looksLikeApiToken, resolveToken, ResolvedToken } from './tokens';
import { shouldRecordAuthFailure } from './auth-failure-throttle';
import { recordInvocation } from './audit';
import { clientInfoFrom } from './client-info';
import { DEFAULT_BRANDING } from '@/lib/org-config/branding';
import { runWithOrg } from '@/lib/db/org-context';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { oauthUrlsFor } from './oauth/config';

/**
 * Query-string parameter names that would carry a credential. The MCP
 * authorization spec forbids credentials in the URL — they leak through access
 * logs, proxies, and browser history — so a request that tries it is rejected
 * outright rather than quietly ignored (RFC §7.1, constraint 3).
 */
const CREDENTIAL_QUERY_PARAMS = ['token', 'access_token', 'api_key', 'apikey', 'auth', 'authorization'];

export type AuthResult =
  | { ok: true; auth: ResolvedToken }
  | { ok: false; response: Response };

/** JSON-RPC error response, since MCP clients parse the body even on failures. */
function jsonRpcError(status: number, code: number, message: string, headers?: HeadersInit): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }),
    { status, headers: { 'Content-Type': 'application/json', ...headers } },
  );
}

function unauthorized(message: string, realm: string, resourceMetadata: string): Response {
  // Header values must be Latin-1 without CR/LF, or Headers throws and the 401
  // becomes a 500: a product name like "Acme’s Insights" or "数据" is kept to
  // printable ASCII, minus the quote and backslash of the quoted-string.
  const safeRealm = realm.replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '') || 'mcp';
  // WWW-Authenticate is what tells a spec-compliant MCP client that it is
  // looking at an auth failure rather than a broken endpoint, and
  // resource_metadata (RFC 9728 §5.1) where to sign in: an OAuth client starts
  // its flow from it, and an expired access token is refreshed on this 401.
  // The URL comes from a trusted origin (oauthUrlsFor), so it needs no escaping.
  return jsonRpcError(401, -32001, message, {
    'WWW-Authenticate': `Bearer realm="${safeRealm}", error="invalid_token", resource_metadata="${resourceMetadata}"`,
  });
}

/**
 * Record a rejected credential, so a leaked token leaves a trail before it is
 * ever used successfully.
 *
 * Two gates, and both are load-bearing. `looksLikeApiToken` drops random junk
 * that was never a credible attempt. The throttle then bounds what remains:
 * /mcp bypasses any auth proxy and may lack an edge rate limit, and this write
 * happens before any per-token limit can apply, so the shape check alone —
 * which `query_` plus twenty characters satisfies — left an unauthenticated
 * INSERT endpoint behind a regex. Nothing below runs for a throttled caller,
 * the token lookup included, which is the point: a repeat probe must cost no
 * query at all.
 *
 * Fire-and-forget on purpose: this is on the 401 path, and the response must
 * not wait on (or fail with) the audit write.
 */
function recordAuthFailure(request: Request, presented: string | null): void {
  if (!presented || !looksLikeApiToken(presented)) return;

  const { ip, userAgent } = clientInfoFrom(request);

  if (!shouldRecordAuthFailure(ip, hashToken(presented))) return;

  void identifyTokenForAudit(presented)
    // Written in the org it is recorded in (DB_RLS): the token's, or the default
    // one for a credential that names none. No request org exists yet.
    .then((known) => known?.expiredGrant ? undefined : runWithOrg(known?.orgId ?? SINGLE_ORG_ID, () =>
      recordInvocation({
        userId: known?.userId ?? null,
        tokenId: known?.tokenId ?? null,
        orgId: known?.orgId ?? null,
        toolName: 'auth',
        outcome: 'auth_failed',
        // No token material here, ever — only whether we recognised it.
        errorMessage: known ? 'revoked or unusable token' : 'unrecognised token',
        ip,
        userAgent,
      }),
    ))
    .catch((err) => console.error('[mcp-auth] Failed to record auth failure:', err));
}

/**
 * Authenticates an MCP request from its `Authorization: Bearer` header.
 *
 * The resolved user is the *only* source of identity for everything
 * downstream: tools are bound to it server-side and never accept a user id as
 * a tool argument (RFC §6). The credential is a personal token or an OAuth
 * grant's access token (src/lib/mcp-server/oauth/): both are
 * api_tokens rows, resolved alike. Anything else is a 401.
 */
export async function authenticateMcpRequest(
  request: Request,
  // The product named in the 401 challenge. Defaults to the generic one: before
  // a token resolves there is no org whose branding could be used.
  realm: string = DEFAULT_BRANDING.productName,
): Promise<AuthResult> {
  const url = new URL(request.url);
  const leaked = CREDENTIAL_QUERY_PARAMS.find((param) => url.searchParams.has(param));
  if (leaked) {
    return {
      ok: false,
      response: jsonRpcError(
        400,
        -32000,
        `Credentials must not be sent in the URL (found "?${leaked}="). Send the token as an "Authorization: Bearer <token>" header instead.`,
      ),
    };
  }

  const { resourceMetadata } = oauthUrlsFor(request);
  const header = request.headers.get('authorization');
  if (!header) {
    return { ok: false, response: unauthorized('Missing Authorization header. Sign in, or send "Authorization: Bearer <token>".', realm, resourceMetadata) };
  }

  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return { ok: false, response: unauthorized('Malformed Authorization header. Expected "Bearer <token>".', realm, resourceMetadata) };
  }

  const presented = match[1].trim();
  const auth = await resolveToken(presented);
  if (!auth) {
    recordAuthFailure(request, presented);
    // Deliberately one message for unknown / revoked / malformed: telling a
    // caller which one it was is a probing oracle.
    return { ok: false, response: unauthorized(`Invalid, expired or revoked token. Sign in again, or generate a new one in Settings → Connect to ${realm}.`, realm, resourceMetadata) };
  }

  return { ok: true, auth };
}
