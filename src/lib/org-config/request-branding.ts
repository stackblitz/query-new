import { cache } from 'react';
import { cookies } from 'next/headers';
import { hasSessionCookie } from '@/lib/auth/session-cookie';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { NoOrgError, resolveOrgId } from '@/lib/orgs/context';
import { isMultiTenant } from '@/lib/orgs/platform';
import { BRAND_ICON_PATH, BRAND_LOGO_PATH, type Branding } from './branding';
import { getBranding } from './get-branding';

// Server-only: the branding a page is drawn with. Signed in, the
// org the user acts in; signed out (sign-in, public dashboards, 404s), the
// deployment's org, until the org is resolved before sign-in.

/**
 * The org whose branding draws this request, and whether the signed-in user is
 * in no org, who is drawn like a signed-out visitor. Single-tenant
 * installs, and requests without a session cookie, never look the user up.
 * Never throws: every page renders through it.
 */
export async function requestBrandingOrg(): Promise<{ orgId: string; noOrg: boolean }> {
  const deployment = { orgId: SINGLE_ORG_ID, noOrg: false };
  if (!isMultiTenant()) return deployment;
  try {
    if (!hasSessionCookie(await cookies())) return deployment;
    const user = await getAuthenticatedUser();
    return user ? { orgId: await resolveOrgId(user), noOrg: false } : deployment;
  } catch (err) {
    if (err instanceof NoOrgError) return { orgId: SINGLE_ORG_ID, noOrg: true };
    console.error("[branding] could not resolve the request's org; using the deployment's:", err);
    return deployment;
  }
}

/**
 * `url` as this org's page serves it: BRAND_ICON_PATH and BRAND_LOGO_PATH name
 * the deployment's uploads, so another org's carry `org=<id>`, which
 * src/app/brand-icon/route.ts serves to its members only. Other URLs as they are.
 */
export function brandAssetUrl(url: string | null, orgId: string): string | null {
  if (orgId === SINGLE_ORG_ID || (url !== BRAND_ICON_PATH && url !== BRAND_LOGO_PATH)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}org=${orgId}`;
}

/**
 * The request's org and its branding, with asset URLs for that org, and
 * `noOrg` (requestBrandingOrg). Once per request (the layout's metadata and
 * body share it).
 */
export const getRequestBranding = cache(async (): Promise<{ orgId: string; noOrg: boolean; branding: Branding }> => {
  const { orgId, noOrg } = await requestBrandingOrg();
  const branding = await getBranding(orgId);
  return {
    orgId,
    noOrg,
    branding: { ...branding, logoUrl: brandAssetUrl(branding.logoUrl, orgId), faviconUrl: brandAssetUrl(branding.faviconUrl, orgId) },
  };
});
