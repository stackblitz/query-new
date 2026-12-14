'use client';

import { usePathname } from 'next/navigation';
import { AppFrame } from '@/components/layout/AppFrame';
import { InNoOrgProvider } from '@/hooks/useInNoOrg';
import { NoOrgHome } from './NoOrgHome';

/**
 * A paper's or a dashboard's page: the pages a signed-out visitor may open too
 * (src/proxy.ts), with the public view.
 */
const PUBLIC_PAGE = /^\/(?:paper|dashboard)\/[^/]+\/?$/;

/**
 * The app for an account in no org: its welcome page in place of
 * every page but a paper's or a dashboard's, which it reads as a signed-out
 * visitor does: a public one's public view, or "doesn't
 * exist" for any other. Decided here by path, not in the root layout: the
 * layout isn't rendered again on a client navigation, so a link out of the
 * page still lands on the welcome page.
 */
export function NoOrgFrame({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? '';
  return PUBLIC_PAGE.test(pathname) ? (
    <InNoOrgProvider>
      <AppFrame>{children}</AppFrame>
    </InNoOrgProvider>
  ) : (
    <NoOrgHome />
  );
}
