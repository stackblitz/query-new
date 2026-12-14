import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrandingProvider } from '@/hooks/useBranding';
import { CapabilitiesProvider } from '@/hooks/useCapabilities';
import { DESKTOP_CAPABILITIES, SERVER_CAPABILITIES } from '@/lib/mode/capabilities';
import { BRAND_ICON_PATH, brandingStyleSheet, resolveBranding, type Branding } from '@/lib/org-config/branding';
import { parseOrgConfigFiles } from '@/lib/org-config/loader';

// The root layout is where getBranding() reaches the page: the tab title and
// icon, the theme <style> and the client components' BrandingProvider.

const acme = resolveBranding(
  parseOrgConfigFiles({
    orgYaml: [
      'org: { displayName: Acme }',
      'branding:',
      '  productName: Acme Insights',
      '  faviconUrl: https://cdn.acme.com/favicon.png',
      '  theme: { light: { primary: "#0B5FFF" } }',
    ].join('\n'),
  }),
);

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const globex = resolveBranding(
  parseOrgConfigFiles({
    orgYaml: ['org: { displayName: Globex }', 'branding:', '  productName: Globex Data', '  faviconUrl: asset:favicon'].join('\n'),
  }),
);
const getBranding = vi.fn(async (orgId: string) => structuredClone(orgId === OTHER_ORG ? globex : acme));
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding }));
// Signed out unless a test signs in; resolveOrgId puts a signed-in user in OTHER_ORG.
let user: { id: string; email: string } | null = null;
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => user }));
class NoOrgError extends Error {}
let inNoOrg = false;
vi.mock('@/lib/orgs/context', () => ({
  NoOrgError,
  resolveOrgId: async () => {
    if (inNoOrg) throw new NoOrgError();
    return OTHER_ORG;
  },
}));
vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-geist-sans' }),
  Geist_Mono: () => ({ variable: 'font-geist-mono' }),
}));
// A session cookie only when a test signs in, as in the browser.
vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => (user && name === 'authjs.session-token' ? { value: 'token' } : undefined) }) }));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  connection: async () => {},
}));

const { default: RootLayout, generateMetadata } = await import('./layout');
const { NoOrgFrame } = await import('@/components/orgs/NoOrgFrame');
const { AppFrame } = await import('@/components/layout/AppFrame');
const { AdminBanner } = await import('@/components/admin/AdminBanner');
const { SidebarProvider } = await import('@/hooks/useSidebar');

/** Every element in the tree RootLayout returns, without rendering client components. */
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children as ReactNode)];
}

describe('RootLayout', () => {
  afterEach(() => {
    user = null;
    inNoOrg = false;
    vi.unstubAllEnvs();
  });

  it('names the product and points at the brand icon in the page metadata', async () => {
    const metadata = await generateMetadata();
    expect(metadata.title).toBe('Acme Insights');
    expect(metadata.description).toBe(acme.description);
    expect(metadata.icons).toEqual({ icon: BRAND_ICON_PATH });
  });

  it("inlines the org's theme and hands its branding to client components", async () => {
    const tree = await RootLayout({ children: createElement('main') });
    const all = elements(tree);

    const styles = all.filter((el) => el.type === 'style');
    expect(styles).toHaveLength(1);
    expect((styles[0].props.dangerouslySetInnerHTML as { __html: string }).__html).toBe(brandingStyleSheet(acme));
    expect(brandingStyleSheet(acme)).toContain('--primary: #0B5FFF;');

    const providers = all.filter((el) => el.type === BrandingProvider);
    expect(providers).toHaveLength(1);
    expect(providers[0].props.value as Branding).toEqual(acme);
    // The page itself renders inside the provider.
    expect(elements(providers[0].props.children as ReactNode).some((el) => el.type === 'main')).toBe(true);
  });

  it('hands the capabilities of QN_MODE to client components, server when unset', async () => {
    const providers = (all: ReactElement<Record<string, unknown>>[]) => all.filter((el) => el.type === CapabilitiesProvider);
    const unset = providers(elements(await RootLayout({ children: createElement('main') })));
    expect(unset).toHaveLength(1);
    expect(unset[0].props.value).toBe(SERVER_CAPABILITIES);
    expect(elements(unset[0].props.children as ReactNode).some((el) => el.type === 'main')).toBe(true);

    vi.stubEnv('QN_MODE', 'desktop');
    expect(providers(elements(await RootLayout({ children: createElement('main') })))[0].props.value).toBe(DESKTOP_CAPABILITIES);
  });

  it("draws a signed-in user's pages with the branding of the org they act in", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    user = { id: 'p-1', email: 'me@example.com' };
    const metadata = await generateMetadata();
    expect(metadata.title).toBe('Globex Data');
    expect(metadata.icons).toEqual({ icon: `${BRAND_ICON_PATH}?org=${OTHER_ORG}` });

    const providers = elements(await RootLayout({ children: createElement('main') })).filter((el) => el.type === BrandingProvider);
    expect((providers[0].props.value as Branding).productName).toBe('Globex Data');
    expect((providers[0].props.value as Branding).faviconUrl).toBe(`${BRAND_ICON_PATH}?org=${OTHER_ORG}`);
  });

  // NoOrgFrame shows its welcome page for every path but a paper's, which it
  // reads as signed out (NoOrgFrame.test.tsx).
  it('leaves an account in no org to NoOrgFrame, with no history panel or admin banner', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    user = { id: 'p-1', email: 'new@gmail.com' };
    inNoOrg = true;
    const all = elements(await RootLayout({ children: createElement('main') }));
    const frames = all.filter((el) => el.type === NoOrgFrame);
    expect(frames).toHaveLength(1);
    expect(elements(frames[0].props.children as ReactNode).some((el) => el.type === 'main')).toBe(true);
    expect(all.some((el) => el.type === AppFrame)).toBe(false);
    expect(all.some((el) => el.type === AdminBanner)).toBe(false);
    // The history panel lists an org's conversations: drawn as for a signed-out visitor.
    expect(all.find((el) => el.type === SidebarProvider)?.props.signedIn).toBe(false);
    expect(getBranding).toHaveBeenLastCalledWith('00000000-0000-0000-0000-000000000001');
  });

  it('renders the page, not the welcome page, for a member', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    user = { id: 'p-1', email: 'me@example.com' };
    const all = elements(await RootLayout({ children: createElement('main') }));
    expect(all.some((el) => el.type === NoOrgFrame)).toBe(false);
    expect(all.some((el) => el.type === 'main')).toBe(true);
    expect(all.find((el) => el.type === SidebarProvider)?.props.signedIn).toBe(true);
  });

  it("keeps the deployment's branding for a signed-in user in single-tenant mode", async () => {
    user = { id: 'p-1', email: 'me@example.com' };
    expect((await generateMetadata()).title).toBe('Acme Insights');
    expect(getBranding).toHaveBeenLastCalledWith('00000000-0000-0000-0000-000000000001');
  });
});
