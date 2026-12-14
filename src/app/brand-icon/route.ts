import { getAuthenticatedUser } from '@/lib/db/helpers';
import { runWithOrg } from '@/lib/db/org-context';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { resolveOrgId } from '@/lib/orgs/context';
import { isMultiTenant } from '@/lib/orgs/platform';
import { BRAND_ICON_PATH, BRAND_LOGO_PATH, DEFAULT_FAVICON_SVG } from '@/lib/org-config/branding';
import type { BrandAssetKind } from '@/lib/org-config/brand-asset-ref';
import { getLatestBrandAsset } from '@/lib/org-config/brand-assets-store';
import { getBranding } from '@/lib/org-config/get-branding';

// Per request: a saved favicon must show without a rebuild.
export const dynamic = 'force-dynamic';

// Short, so a newly saved favicon reaches browsers within minutes.
const CACHE_CONTROL = 'public, max-age=300';
// Another org's: never a shared cache, and revalidated on every use (a 304 via
// the ETag), so signing out or leaving the org stops it at once.
const PRIVATE_CACHE_CONTROL = 'private, no-cache';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Served = { orgId: string; cacheControl: string };

/**
 * Whose icon: without ?org=, the deployment's, public because the sign-in page
 * shows it (until the org is resolved before sign-in). Another org's
 * (?org=<id>, src/lib/org-config/request-branding.ts) only in multi-tenant mode
 * and to a signed-in user who acts in it, the org their pages are drawn with:
 * an impersonating admin their own, never the target's, and never a suspended
 * org. Null otherwise, answered like an unknown asset.
 */
async function servedOrg(org: string | null): Promise<Served | null> {
  if (org === null || org === SINGLE_ORG_ID) return { orgId: SINGLE_ORG_ID, cacheControl: CACHE_CONTROL };
  if (!isMultiTenant() || !UUID.test(org)) return null;
  const user = await getAuthenticatedUser();
  if (!user || (await resolveOrgId(user)) !== org) return null;
  return { orgId: org, cacheControl: PRIVATE_CACHE_CONTROL };
}

/**
 * The favicon at a stable URL (BRAND_ICON_PATH): the uploaded favicon, a
 * redirect to the org's https faviconUrl, or the default mark. With
 * ?asset=logo, the uploaded logo (BRAND_LOGO_PATH). With ?org=<id>, another
 * org's (servedOrg). Exempt from the login redirect in src/proxy.ts so the
 * sign-in page, link unfurlers and connectors can fetch it.
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const asset = params.get('asset');
  const served = await servedOrg(params.get('org'));
  if (!served) return notFound();
  // In the served org (DB_RLS): signed out, the request has none.
  return runWithOrg(served.orgId, () => serve(asset, request, served));
}

async function serve(asset: string | null, request: Request, served: Served): Promise<Response> {
  const { logoUrl, faviconUrl } = await getBranding(served.orgId);

  if (asset === 'logo') {
    // Only while the config uses the uploaded logo: an upload no saved config
    // points at isn't public yet.
    if (logoUrl !== BRAND_LOGO_PATH) return notFound();
    return (await assetResponse('logo', request, served)) ?? notFound();
  }
  if (asset !== null) return notFound();

  if (faviconUrl === BRAND_ICON_PATH) {
    const response = await assetResponse('favicon', request, served);
    if (response) return response;
  } else if (faviconUrl) {
    return new Response(null, { status: 302, headers: { Location: faviconUrl, 'Cache-Control': served.cacheControl } });
  }
  return new Response(DEFAULT_FAVICON_SVG, {
    headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': served.cacheControl },
  });
}

/** The newest uploaded `kind` image (304 when the browser has it), or null with none uploaded. */
async function assetResponse(kind: BrandAssetKind, request: Request, { orgId, cacheControl }: Served): Promise<Response | null> {
  const asset = await getLatestBrandAsset(orgId, kind);
  if (!asset) return null;
  const etag = `"${asset.sha256}"`;
  const headers = { ETag: etag, 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' };
  if (ifNoneMatch(request.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(asset.content), {
    headers: { ...headers, 'Content-Type': asset.contentType, 'Content-Length': String(asset.content.byteLength) },
  });
}

function ifNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t === etag || t === `W/${etag}`;
  });
}

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
