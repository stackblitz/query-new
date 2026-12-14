// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

/**
 * An account in no org gets its welcome page for every path but a
 * paper's or a dashboard's, which it reads as a signed-out visitor does.
 */

const nav = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));
vi.mock('./NoOrgHome', () => ({ NoOrgHome: () => <p>welcome</p> }));
vi.mock('@/components/layout/AppFrame', () => ({ AppFrame: ({ children }: { children: React.ReactNode }) => <div data-testid="frame">{children}</div> }));

const { NoOrgFrame } = await import('./NoOrgFrame');
const { useInNoOrg } = await import('@/hooks/useInNoOrg');

const PAPER = '/paper/11111111-1111-4111-8111-111111111111';
const DASHBOARD = '/dashboard/22222222-2222-4222-8222-222222222222';

function InNoOrg() {
  return <i>{useInNoOrg() ? 'in no org' : 'in an org'}</i>;
}

afterEach(cleanup);

describe('NoOrgFrame', () => {
  it("draws a paper's page in the app frame", () => {
    nav.pathname = PAPER;
    render(<NoOrgFrame><main>paper</main></NoOrgFrame>);
    expect(screen.getByTestId('frame').textContent).toBe('paper');
    expect(screen.queryByText('welcome')).toBeNull();
  });

  it.each([DASHBOARD, `${DASHBOARD}/`])("draws a dashboard's page (%s) in the app frame", (pathname) => {
    nav.pathname = pathname;
    render(<NoOrgFrame><main>dashboard</main></NoOrgFrame>);
    expect(screen.getByTestId('frame').textContent).toBe('dashboard');
    expect(screen.queryByText('welcome')).toBeNull();
  });

  it.each([PAPER, DASHBOARD])('tells the page on %s that the account is in no org, so its header leaves out the bell and switcher', (pathname) => {
    nav.pathname = pathname;
    render(<NoOrgFrame><InNoOrg /></NoOrgFrame>);
    expect(screen.getByText('in no org')).toBeTruthy();
  });

  it('is not in no org outside NoOrgFrame', () => {
    render(<InNoOrg />);
    expect(screen.getByText('in an org')).toBeTruthy();
  });

  it.each(['/', '/papers', '/dashboard', '/dashboard/', '/dashboards/x', `${DASHBOARD}/edit`, '/sessions/x', `${PAPER}/history`, '/paperx/y'])('shows the welcome page on %s', (pathname) => {
    nav.pathname = pathname;
    render(<NoOrgFrame><main>page</main></NoOrgFrame>);
    expect(screen.getByText('welcome')).toBeTruthy();
    expect(screen.queryByText('page')).toBeNull();
  });

  it('shows the welcome page once a link leaves the paper, though the layout is not rendered again', () => {
    nav.pathname = PAPER;
    const { rerender } = render(<NoOrgFrame><main>paper</main></NoOrgFrame>);
    nav.pathname = '/';
    rerender(<NoOrgFrame><main>home</main></NoOrgFrame>);
    expect(screen.getByText('welcome')).toBeTruthy();
    expect(screen.queryByText('home')).toBeNull();
  });
});
