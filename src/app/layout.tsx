import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { Geist, Geist_Mono } from "next/font/google";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/useTheme";
import { SidebarProvider } from "@/hooks/useSidebar";
import { SIDEBAR_COOKIE_NAME, SIDEBAR_WIDTH_COOKIE_NAME, clampSidebarWidth } from "@/lib/sidebar";
import { hasSessionCookie } from "@/lib/auth/session-cookie";
import { AppFrame } from "@/components/layout/AppFrame";
import { ChartRenderModeProvider } from "@/hooks/useChartRenderMode";
import { RoutingModeProvider } from "@/hooks/useRoutingMode";
import { ModelModeProvider } from "@/hooks/useModelMode";
import { CustomFontsProvider } from "@/hooks/useCustomFonts";
import { FONT_BOOT_SCRIPT } from "@/lib/fonts/css";
import AuthSessionProvider from "@/components/providers/SessionProvider";
import { Toaster } from "sonner";
import { AdminBanner } from "@/components/admin/AdminBanner";
import { DatabaseUnreachableBanner } from "@/components/layout/DatabaseUnreachableBanner";
import { PageViewTracker } from "@/components/tracking/PageViewTracker";
import { BrandingProvider } from "@/hooks/useBranding";
import { CapabilitiesProvider } from "@/hooks/useCapabilities";
import { getCapabilities } from "@/lib/mode/capabilities";
import { NoOrgFrame } from "@/components/orgs/NoOrgFrame";
import { BRAND_ICON_PATH, brandingStyleSheet } from "@/lib/org-config/branding";
import { brandAssetUrl, getRequestBranding } from "@/lib/org-config/request-branding";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Per request, so a saved org config renames the tab without a rebuild. The
// layout's cookies() already keeps every route off the build's prerender;
// connection() keeps that true here if the cookie read ever moves.
export async function generateMetadata(): Promise<Metadata> {
  await connection();
  // Signed in, the org the user acts in; signed out, the deployment's (src/lib/org-config/request-branding.ts).
  const { orgId, branding } = await getRequestBranding();
  return {
    title: branding.productName,
    description: branding.description,
    icons: { icon: brandAssetUrl(BRAND_ICON_PATH, orgId) ?? BRAND_ICON_PATH },
  };
}

// Next injects `width=device-width, initial-scale=1` by default; declaring it
// explicitly pins the contract. `maximumScale: 5` keeps pinch-zoom available —
// disabling it is an accessibility failure, not a mobile fix.
//
// No `viewportFit: 'cover'` on purpose: with the default, iOS already keeps the
// layout inside the safe area, so there's nothing to inset manually, and `cover`
// would also make us handle the landscape notch. The corollary is that
// `env(safe-area-inset-*)` resolves to `0px` everywhere in this app — don't
// reach for it, it silently does nothing.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Read on the server so the panel's initial state arrives with the page
  // rather than being corrected after hydration. Import the cookie name from a
  // plain module, never from the `'use client'` hook: client-module exports
  // become client references here, and `get()` on one silently finds nothing.
  const cookieStore = await cookies();
  const sidebarOpen = cookieStore.get(SIDEBAR_COOKIE_NAME)?.value !== 'closed';
  const sidebarWidth = clampSidebarWidth(cookieStore.get(SIDEBAR_WIDTH_COOKIE_NAME)?.value);
  // Signed-out viewers reach public dashboards and 404s, where the history
  // panel has nothing to load.
  const signedIn = hasSessionCookie(cookieStore);
  // As in generateMetadata. An account in no org gets only its
  // welcome page, whatever the URL: every other page reads an org's data. But
  // a paper's or a dashboard's, which it reads as signed out (NoOrgFrame),
  // so with no history panel: that lists an org's conversations.
  const { branding, noOrg } = await getRequestBranding();
  const brandingCss = brandingStyleSheet(branding);
  // What QN_MODE allows (src/lib/mode/capabilities.ts), for client components to read.
  const capabilities = getCapabilities();

  return (
    // The font variables go on <html>: globals.css resolves Tailwind's
    // --default-font-family (the preflight html/body font) at :root, so on
    // <body> they'd leave it unset and plain text in the system font.
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function() {
              var theme = localStorage.getItem('query-new-theme');
              if (theme === 'system') theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
              if (theme === 'dark') document.documentElement.classList.add('dark');
              else if (theme === 'vibe') document.documentElement.classList.add('vibe');
            })();`,
          }}
        />
        {/* Replays the last generated @font-face stylesheet before paint so a
            font chosen in Settings doesn't flash to Geist on every load. */}
        <script dangerouslySetInnerHTML={{ __html: FONT_BOOT_SCRIPT }} />
        {brandingCss && <style dangerouslySetInnerHTML={{ __html: brandingCss }} />}
      </head>
      <body
        className="antialiased"
      >
        <BrandingProvider value={branding}>
        <CapabilitiesProvider value={capabilities}>
        <AuthSessionProvider>
          {!noOrg && <PageViewTracker />}
          <ThemeProvider>
            <ChartRenderModeProvider>
              <RoutingModeProvider>
                <ModelModeProvider>
                  <CustomFontsProvider>
                    <TooltipProvider>
                      <SidebarProvider defaultOpen={sidebarOpen} defaultWidth={sidebarWidth} signedIn={signedIn && !noOrg}>
                        {/* This column owns the viewport height (`dvh`, so the
                            composer isn't parked under mobile Safari's chrome)
                            and `AppFrame` takes what's left via `flex-1
                            min-h-0`. The banner is a sibling rather than an
                            overlay so its 36px comes out of the frame's height
                            instead of pushing the composer off-screen. */}
                        <div className="flex flex-col h-dvh">
                          {/* Development only: the app's database doesn't answer. */}
                          <DatabaseUnreachableBanner />
                          {noOrg ? (
                            <NoOrgFrame>{children}</NoOrgFrame>
                          ) : (
                            <>
                              <AdminBanner />
                              <AppFrame>{children}</AppFrame>
                            </>
                          )}
                        </div>
                      </SidebarProvider>
                      <Toaster position="bottom-center" />
                    </TooltipProvider>
                  </CustomFontsProvider>
                </ModelModeProvider>
              </RoutingModeProvider>
            </ChartRenderModeProvider>
          </ThemeProvider>
        </AuthSessionProvider>
        </CapabilitiesProvider>
        </BrandingProvider>
      </body>
    </html>
  );
}
