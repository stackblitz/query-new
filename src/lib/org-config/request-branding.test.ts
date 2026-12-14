import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { BRAND_ICON_PATH, BRAND_LOGO_PATH } from './branding';

// Which org's branding draws a page, against stubbed auth and org resolution.

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
let sessionCookie: string | undefined = 'token';
vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => (name === 'authjs.session-token' && sessionCookie ? { value: sessionCookie } : undefined) }) }));
const getAuthenticatedUser = vi.fn();
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser }));
const resolveOrgId = vi.fn();
class NoOrgError extends Error {}
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId, NoOrgError }));
const getBranding = vi.fn();
vi.mock('./get-branding', () => ({ getBranding }));

const { brandAssetUrl, getRequestBranding, requestBrandingOrg } = await import('./request-branding');

beforeEach(() => {
  vi.unstubAllEnvs();
  sessionCookie = 'token';
  vi.stubEnv('MULTI_TENANT', 'true');
  getAuthenticatedUser.mockReset().mockResolvedValue({ id: 'p-1', email: 'me@example.com' });
  resolveOrgId.mockReset().mockResolvedValue(OTHER_ORG);
  getBranding.mockReset();
});

describe('requestBrandingOrg', () => {
  it("is the deployment's org without a session cookie, without calling auth", async () => {
    sessionCookie = undefined;
    expect(await requestBrandingOrg()).toEqual({ orgId: SINGLE_ORG_ID, noOrg: false });
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
  });

  it('is the org a signed-in user acts in', async () => {
    expect(await requestBrandingOrg()).toEqual({ orgId: OTHER_ORG, noOrg: false });
    expect(resolveOrgId).toHaveBeenCalledWith({ id: 'p-1', email: 'me@example.com' });
  });

  it("is the deployment's org signed out", async () => {
    getAuthenticatedUser.mockResolvedValue(null);
    expect(await requestBrandingOrg()).toEqual({ orgId: SINGLE_ORG_ID, noOrg: false });
  });

  it("is the deployment's org in single-tenant mode, without looking the user up", async () => {
    vi.stubEnv('MULTI_TENANT', '');
    expect(await requestBrandingOrg()).toEqual({ orgId: SINGLE_ORG_ID, noOrg: false });
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
  });

  it("falls back to the deployment's org when the lookup fails", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getAuthenticatedUser.mockRejectedValue(new Error('db down'));
    expect(await requestBrandingOrg()).toEqual({ orgId: SINGLE_ORG_ID, noOrg: false });
  });

  it("marks an account in no org, drawn with the deployment's branding like a visitor", async () => {
    resolveOrgId.mockRejectedValue(new NoOrgError());
    expect(await requestBrandingOrg()).toEqual({ orgId: SINGLE_ORG_ID, noOrg: true });
  });
});

describe('brandAssetUrl', () => {
  it("leaves the deployment's asset URLs as they are", () => {
    expect(brandAssetUrl(BRAND_ICON_PATH, SINGLE_ORG_ID)).toBe(BRAND_ICON_PATH);
    expect(brandAssetUrl(BRAND_LOGO_PATH, SINGLE_ORG_ID)).toBe(BRAND_LOGO_PATH);
  });

  it("names another org on its uploads' URLs", () => {
    expect(brandAssetUrl(BRAND_ICON_PATH, OTHER_ORG)).toBe(`/brand-icon?org=${OTHER_ORG}`);
    expect(brandAssetUrl(BRAND_LOGO_PATH, OTHER_ORG)).toBe(`/brand-icon?asset=logo&org=${OTHER_ORG}`);
  });

  it('leaves https URLs and null alone', () => {
    expect(brandAssetUrl('https://cdn.acme.com/logo.png', OTHER_ORG)).toBe('https://cdn.acme.com/logo.png');
    expect(brandAssetUrl(null, OTHER_ORG)).toBeNull();
  });
});

describe('getRequestBranding', () => {
  it("returns the request org's branding, with that org's asset URLs", async () => {
    getBranding.mockResolvedValue({ productName: 'Acme Insights', logoUrl: BRAND_LOGO_PATH, faviconUrl: BRAND_ICON_PATH });
    expect(await getRequestBranding()).toEqual({
      orgId: OTHER_ORG,
      noOrg: false,
      branding: {
        productName: 'Acme Insights',
        logoUrl: `/brand-icon?asset=logo&org=${OTHER_ORG}`,
        faviconUrl: `/brand-icon?org=${OTHER_ORG}`,
      },
    });
    expect(getBranding).toHaveBeenCalledWith(OTHER_ORG);
  });
});
