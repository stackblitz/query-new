import { NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { canManageTokens } from '@/lib/mcp-server/access';
import { authorizationRedirect, parseAuthorizeRequest } from '@/lib/mcp-server/oauth/authorize-request';
import { oauthUrlsFor } from '@/lib/mcp-server/oauth/config';
import { createAuthorizationCode } from '@/lib/mcp-server/oauth/grants';
import { readForm } from '@/lib/mcp-server/oauth/http';
import { resolveOrgId } from '@/lib/orgs/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/**
 * The consent form's submit (src/app/oauth/authorize/page.tsx). Cookie
 * authenticated, so it stays behind the proxy's session and same-origin
 * checks; the request's parameters are validated again here rather than
 * trusted from the form's hidden fields.
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getAuthenticatedUser();
  if (!user) return text('Sign in, then try connecting again.', 401);

  const form = await readForm(request);
  if (!form) return text('Malformed request.', 400);

  const urls = oauthUrlsFor(request);
  const parsed = parseAuthorizeRequest((k) => form.get(k), urls.resource);
  if (!parsed.ok) return text(parsed.show, 400);
  const { clientId, client, redirectUri, state, codeChallenge } = parsed.request;

  const refuse = (description: string) =>
    NextResponse.redirect(authorizationRedirect(redirectUri, { error: 'access_denied', error_description: description, state, iss: urls.issuer }), 303);

  if (form.get('decision') !== 'approve') return refuse('The user declined');
  // The grant would outlive the impersonation and act as the member afterwards.
  if (isActingAsSomeoneElse(user)) return text('Connecting an app is not possible while acting as another user.', 403);

  // The grant acts in the org the page showed: switching org in another tab
  // between showing and approving must not move it.
  const orgId = await resolveOrgId(user);
  if (form.get('org_id') !== orgId) return text('Your organization changed. Go back to the app and connect again.', 409);
  if (!(await canManageTokens(user.email, orgId))) return refuse('MCP access is not enabled for this account');

  const code = await createAuthorizationCode({ userId: user.id, orgId, clientId, clientName: client.name, redirectUri, codeChallenge });
  await recordUserAuditEvent(user, {
    orgId,
    action: 'api_token.oauth_authorize',
    metadata: { client: client.name, redirect_host: new URL(redirectUri).host },
  });
  return NextResponse.redirect(authorizationRedirect(redirectUri, { code, state, iss: urls.issuer }), 303);
}
