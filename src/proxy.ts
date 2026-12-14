import { NextResponse, type NextRequest } from 'next/server';
import { hasSessionCookie } from '@/lib/auth/session-cookie';
import { CROSS_SITE_REFUSED, isSameOriginRequest } from '@/lib/http/same-origin';
import { SUPPORT_REQUEST_HEADER } from '@/lib/platform/support-cookie';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Passes the request on with its method and path in SUPPORT_REQUEST_HEADER,
 * for a platform support session's audit. Set on every request, so
 * a client's own value never reaches a handler.
 */
function next(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.set(SUPPORT_REQUEST_HEADER, `${request.method} ${request.nextUrl.pathname}`);
  return NextResponse.next({ request: { headers } });
}

export function proxy(request: NextRequest) {
  const hasSession = hasSessionCookie(request.cookies);

  // CSRF: the session cookie is SameSite=Lax, which a sibling
  // subdomain's page still gets attached. Ahead of the allowlist below, since
  // allowlisted APIs (dashboards, share) also act on the session. Applied
  // whether or not a session cookie is seen here: Next keeps the last of a
  // repeated cookie and Auth.js the first, so a sibling-planted empty duplicate
  // would hide a valid session from this check; non-browser clients send no
  // Origin or Sec-Fetch-Site and pass. Auth.js has its own CSRF token and its
  // IdP form_post callbacks arrive cross-site; Slack's webhook is signed (only
  // its paths are exempt).
  const path = request.nextUrl.pathname;
  // Slack's Events API (src/lib/slack/webhook.ts) carries no session; the
  // handlers verify the request's HMAC with the org's signing secret. The other
  // /api/slack routes need a session.
  const isSlackWebhook = /^\/api\/slack\/webhook(?:\/[^/]+)?$/.test(path);
  // The MCP server's OAuth endpoints (src/lib/mcp-server/oauth/)
  // that clients call: no cookie, so nothing to forge, and some MCP clients
  // call them from a browser on another origin. Their consent submit,
  // /api/oauth/authorize, is cookie-authenticated and keeps both checks.
  const isOAuthClientApi = /^\/api\/oauth\/(?:token|register|revoke)$/.test(path);
  if (
    MUTATING_METHODS.has(request.method) &&
    path.startsWith('/api/') &&
    !path.startsWith('/api/auth/') &&
    !isSlackWebhook &&
    !isOAuthClientApi &&
    !isSameOriginRequest(request)
  ) {
    return NextResponse.json({ error: CROSS_SITE_REFUSED }, { status: 403 });
  }

  // /signup: "Create an account", multi-tenant only, so a
  // single-org install routes it as before. isMultiTenant's check, inlined:
  // src/lib/orgs/platform.ts pulls the DB schema into the proxy.
  const isSignUpPage = request.nextUrl.pathname === '/signup' && process.env.MULTI_TENANT === 'true';
  const isAuthPage = request.nextUrl.pathname === '/login' ||
    request.nextUrl.pathname.startsWith('/login/') ||
    isSignUpPage;
  const isAuthApi = /^\/api\/auth(?:\/|$)/.test(path);
  const isSharePage = request.nextUrl.pathname.startsWith('/share/');
  const isShareApi = /^\/api\/share(?:\/|$)/.test(path);
  const isDashboardPage = /^\/dashboard\/[^/]+$/.test(request.nextUrl.pathname);
  // Its widget list too: GET /widgets serves a public dashboard's signed-out view.
  const isDashboardApi = /^\/api\/dashboards\/[^/]+(?:\/widgets)?$/.test(path);
  const isDashboardShare = request.nextUrl.pathname.startsWith('/dashboard/share/');
  const isDashboardShareApi = /^\/api\/dashboard-share(?:\/|$)/.test(path);
  // A public paper opens from its link signed out, like a public dashboard:
  // its page, and its API routes, which check view_access (and sign-in for
  // anything but reading) themselves.
  const isPaperPage = /^\/paper\/[^/]+$/.test(request.nextUrl.pathname);
  const isPaperApi = /^\/api\/papers\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/|$)/i.test(request.nextUrl.pathname);
  // The remote MCP server authenticates with an `Authorization: Bearer` header,
  // not a session cookie. It has to bypass this check entirely — redirecting an
  // MCP client to /login hands it a 307 and an HTML page where it expects
  // JSON-RPC, which reads as a broken server rather than an auth failure. The
  // route handler does its own token validation and 401s on its own terms.
  const isMcpEndpoint = request.nextUrl.pathname === '/mcp';
  // Its OAuth discovery documents (RFC 9728, RFC 8414): public metadata that
  // MCP clients read before anyone has signed in.
  const isOAuthMetadata = /^\/\.well-known\/(?:oauth-protected-resource|oauth-authorization-server)(?:\/|$)/.test(path);
  // Kubelet probes carry no session. The route exposes only up/down and
  // latencies — no data, no error text — except to a signed-in admin, who also
  // gets their org's connections and status. Behind an auth proxy, external uptime
  // monitors also need the proxy to exempt this path.
  const isHealthEndpoint = request.nextUrl.pathname === '/api/health';
  // The favicon (src/app/brand-icon/route.ts): the login page and link
  // unfurlers fetch it without a session.
  const isBrandIcon = request.nextUrl.pathname === '/brand-icon';
  // A first-run install's one-time setup link (src/lib/auth/setup.ts): opened
  // before anyone can sign in. The page checks the token itself.
  const isSetupPage = request.nextUrl.pathname === '/setup';
  // The product marketing page (src/app/marketing): for visitors who have no
  // account yet. Static content, no data. Signed-in users may view it too.
  const isMarketingPage = request.nextUrl.pathname === '/marketing';
  // Allow auth routes, share pages, dashboard view pages (API checks view_access), and public assets
  if (isAuthApi || isSharePage || isShareApi || isDashboardShare || isDashboardShareApi || isDashboardPage || isDashboardApi || isPaperPage || isPaperApi || isMcpEndpoint || isOAuthMetadata || isOAuthClientApi || isHealthEndpoint || isBrandIcon || isSetupPage || isMarketingPage || isSlackWebhook) {
    return next(request);
  }

  // Redirect unauthenticated users to login. An MCP client's consent page
  // comes back to itself after sign-in, or the client's flow is lost.
  if (!hasSession && !isAuthPage) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    if (request.nextUrl.pathname === '/oauth/authorize') {
      url.search = `?returnTo=${encodeURIComponent(`/oauth/authorize${request.nextUrl.search}`)}`;
    }
    return NextResponse.redirect(url);
  }

  // Redirect authenticated users away from login
  if (hasSession && isAuthPage) {
    const url = request.nextUrl.clone();
    url.pathname = '/';
    return NextResponse.redirect(url);
  }

  return next(request);
}

export const config = {
  matcher: [
    // The dbt manifest upload is left out: running the proxy buffers the body,
    // and only its first 10 MB (proxyClientMaxBodySize). The route gates on
    // requireAdmin and makes the cross-site check itself. Image paths are left
    // out only outside /api: an API path can end in .png too (an org secret's
    // name may hold dots) and still needs the cross-site check.
    '/((?!_next/static|_next/image|favicon.ico|api/admin/onboarding/manifest$|(?!api/).*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
