// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

/**
 * The header of the pages an account in no org may open, a public
 * paper's or dashboard's (NoOrgFrame), as the root layout draws it for that
 * account: no history panel, so the header carries the app nav. Its
 * NotificationBell opened /api/notifications/stream and fetched
 * /api/notifications, both 403 for this account, and its OrgSwitcher read
 * /api/orgs, with no org to switch from. Only the network is faked.
 */

const nav = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const { SidebarProvider } = await import('@/hooks/useSidebar');
const { AppFrame } = await import('./AppFrame');
const { AppShell } = await import('./AppShell');
const { NoOrgFrame } = await import('@/components/orgs/NoOrgFrame');
const { resetOrgSwitcherCache } = await import('@/components/orgs/OrgSwitcher');

const PAPER = '/paper/11111111-1111-4111-8111-111111111111';
const DASHBOARD = '/dashboard/22222222-2222-4222-8222-222222222222';

const requests: string[] = [];
class FakeEventSource {
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(url: string) {
    requests.push(`stream ${url}`);
  }
  close() {}
}

beforeEach(() => {
  requests.length = 0;
  resetOrgSwitcherCache();
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requests.push(`fetch ${url}`);
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The root layout's tree for this account: signedIn is false (no history panel), the page in NoOrgFrame. */
const noOrgPage = () => (
  <SidebarProvider defaultOpen signedIn={false}>
    <NoOrgFrame>
      <AppShell>
        <main>page</main>
      </AppShell>
    </NoOrgFrame>
  </SidebarProvider>
);

describe('the header of a page an account in no org opens', () => {
  it.each([PAPER, DASHBOARD])('makes no notification or org request on %s, and shows no bell', async (pathname) => {
    nav.pathname = pathname;
    render(noOrgPage());
    expect(screen.getByText('page')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests.filter((r) => r.includes('/api/notifications') || r.includes('/api/orgs'))).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Notifications' })).toBeNull();
  });

  it('keeps the bell and the switcher for an account in an org, so the requests above would be seen', async () => {
    nav.pathname = PAPER;
    render(
      <SidebarProvider defaultOpen signedIn={false}>
        <AppFrame>
          <AppShell>
            <main>page</main>
          </AppShell>
        </AppFrame>
      </SidebarProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requests).toEqual(expect.arrayContaining(['stream /api/notifications/stream', 'fetch /api/orgs']));
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeTruthy();
  });
});
