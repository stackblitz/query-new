// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

/** The impersonation banner over a fake /api/admin/status. */

const { AdminBanner } = await import('./AdminBanner');
const { AdminUserSwitcher } = await import('./AdminUserSwitcher');

function status(body: unknown) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    new Response(JSON.stringify(url === '/api/admin/status' ? body : { ended: true }), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** BroadcastChannel as browsers deliver it: to every other open channel of the name, never the sender. */
class FakeBroadcastChannel {
  static open = new Set<FakeBroadcastChannel>();
  private listeners = new Set<(event: MessageEvent) => void>();
  constructor(readonly name: string) {
    FakeBroadcastChannel.open.add(this);
  }
  addEventListener(_type: 'message', listener: (event: MessageEvent) => void) {
    this.listeners.add(listener);
  }
  postMessage(data: unknown) {
    for (const other of FakeBroadcastChannel.open) {
      if (other !== this && other.name === this.name) queueMicrotask(() => other.listeners.forEach((l) => l(new MessageEvent('message', { data }))));
    }
  }
  close() {
    FakeBroadcastChannel.open.delete(this);
  }
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  FakeBroadcastChannel.open.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AdminBanner', () => {
  it("names a platform admin's support session and ends it on its org's route", async () => {
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    let href = 'http://localhost/';
    const location = { ...window.location, get href() { return href; }, set href(value: string) { atNavigation = localStorage.getItem('queued-prompt'); href = value; } };
    vi.stubGlobal('location', location);
    const ORG = '00000000-0000-4000-8000-0000000000a1';
    const fetchMock = status({ isAdmin: false, impersonating: 'member@acme.com', support: { orgId: ORG, orgName: 'Acme', expiresAt: '2026-11-17T13:00:00.000Z' } });
    render(<AdminBanner />);
    expect((await screen.findByText('member@acme.com')).parentElement!.textContent).toMatch(/^Support access to Acme, recorded in its audit log: acting as member@acme.com until /);
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    await waitFor(() => expect(location.href).toBe('/platform'));
    expect(atNavigation).toBe(null);
    expect(fetchMock).toHaveBeenCalledWith(`/api/platform/orgs/${ORG}/support-session`, { method: 'DELETE' });
  });

  it("says the org ended the session, by whom and why, and leaves it on its org's route", async () => {
    const location = { ...window.location, href: 'http://localhost/' };
    vi.stubGlobal('location', location);
    const ORG = '00000000-0000-4000-8000-0000000000a1';
    const fetchMock = status({
      isAdmin: false,
      impersonating: 'member@acme.com',
      support: { orgId: ORG, orgName: 'Acme', expiresAt: '2026-11-17T13:00:00.000Z', stopped: { why: 'ended-by-org', by: 'owner@acme.com', reason: 'not expected' } },
    });
    render(<AdminBanner />);
    expect((await screen.findByText('owner@acme.com')).parentElement!.textContent).toBe(
      'Support access to Acme as member@acme.com was ended by the organization: owner@acme.com (not expected)',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(location.href).toBe('/platform'));
    expect(fetchMock).toHaveBeenCalledWith(`/api/platform/orgs/${ORG}/support-session`, { method: 'DELETE' });
  });

  it.each([
    ['org-suspended', 'the organization was suspended'],
    ['org-deleted', 'the organization was deleted'],
    ['member-removed', 'member@acme.com was removed from the organization'],
    ['account-deleted', 'member@acme.com deleted their account'],
    ['account-disabled', "member@acme.com's account was disabled"],
  ])("says why a session stopped server-side (%s), and leaves it on its org's route", async (why, says) => {
    const location = { ...window.location, href: 'http://localhost/' };
    vi.stubGlobal('location', location);
    const ORG = '00000000-0000-4000-8000-0000000000a1';
    const fetchMock = status({ isAdmin: false, impersonating: 'member@acme.com', support: { orgId: ORG, orgName: 'Acme', expiresAt: '2026-11-17T13:00:00.000Z', stopped: { why } } });
    render(<AdminBanner />);
    expect((await screen.findByText(says)).parentElement!.textContent).toBe(`Support access to Acme as member@acme.com stopped: ${says}`);
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(location.href).toBe('/platform'));
    expect(fetchMock).toHaveBeenCalledWith(`/api/platform/orgs/${ORG}/support-session`, { method: 'DELETE' });
  });

  it('keeps the banner through a failed check and follows the next good one', async () => {
    const answers = [
      new Response(JSON.stringify({ isAdmin: true, impersonating: 'someone@acme.com' }), { status: 200 }),
      new Response(JSON.stringify({ error: 'Impersonation status unavailable' }), { status: 503 }),
      new Response(JSON.stringify({ isAdmin: true, impersonating: null }), { status: 200 }),
    ];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answers.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    const addListener = vi.spyOn(window, 'addEventListener');
    render(<AdminBanner />);
    await screen.findByText('someone@acme.com');
    // The banner commits before its polling effect runs: a focus fired in between reaches no listener.
    await waitFor(() => expect(addListener).toHaveBeenCalledWith('focus', expect.any(Function)));
    fireEvent.focus(window);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // Let the failed answer settle before looking.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.getByText('someone@acme.com')).toBeTruthy();
    // Still polling: the next check is made, and its answer applies.
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByText('someone@acme.com')).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps checking after a failed first check and shows the banner once it answers', async () => {
    const answers = [
      new Response(JSON.stringify({ error: 'Impersonation status unavailable' }), { status: 503 }),
      new Response(JSON.stringify({ isAdmin: true, impersonating: 'someone@acme.com' }), { status: 200 }),
    ];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answers.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    render(<AdminBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Let the failed answer settle before looking.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByText('someone@acme.com')).toBeNull();
    fireEvent.focus(window);
    expect((await screen.findByText('someone@acme.com')).parentElement!.textContent).toBe('Admin Mode: Viewing as someone@acme.com');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps an org admin's impersonation as it was", async () => {
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    const reload = vi.fn(() => { atNavigation = localStorage.getItem('queued-prompt'); });
    vi.stubGlobal('location', { ...window.location, reload });
    const fetchMock = status({ isAdmin: true, impersonating: 'someone@acme.com' });
    render(<AdminBanner />);
    expect((await screen.findByText('someone@acme.com')).parentElement!.textContent).toBe('Admin Mode: Viewing as someone@acme.com');
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(atNavigation).toBe(null);
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/impersonate', { method: 'DELETE' });
  });

  it("reloads at once on an Exit the server couldn't record, then warns it stays live elsewhere", async () => {
    // A queue InputArea restored must not survive to send as the admin: the reload drops it.
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    const reload = vi.fn(() => { atNavigation = localStorage.getItem('queued-prompt'); });
    vi.stubGlobal('location', { ...window.location, reload });
    const until = '2026-11-30T13:00:00.000Z';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      new Response(
        JSON.stringify(
          url === '/api/admin/impersonate' && init?.method === 'DELETE'
            ? { success: true, stopUnrecordedUntil: until }
            : { isAdmin: true, impersonating: 'someone@acme.com' },
        ),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<AdminBanner />);
    await screen.findByText('someone@acme.com');
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(atNavigation).toBeNull();
    // The reloaded page's banner shows the warning once, until acknowledged.
    cleanup();
    render(<AdminBanner />);
    const time = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const warning = await screen.findByText(
      `Exit couldn't be recorded: tabs still open and any copy of this session may keep viewing as someone@acme.com until ${time}. Close your other tabs.`,
    );
    expect(warning.closest('[role="alert"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(reload).toHaveBeenCalledOnce();
    cleanup();
    render(<AdminBanner />);
    await screen.findByText('someone@acme.com');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("shows the warning after an AdminUserSwitcher Exit the server couldn't record reloads", async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            url === '/api/admin/users'
              ? { users: [] }
              : url === '/api/admin/status'
                ? { isAdmin: true, impersonating: 'someone@acme.com' }
                : { success: true, stopUnrecordedUntil: '2026-11-30T13:00:00.000Z' },
          ),
          { status: 200 },
        ),
      ),
    );
    render(<AdminUserSwitcher />);
    fireEvent.click(await screen.findByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    cleanup();
    render(<AdminBanner />);
    expect((await screen.findByRole('alert')).textContent).toContain("Exit couldn't be recorded: tabs still open and any copy of this session may keep viewing as someone@acme.com until ");
  });

  it('still tells other tabs when the Exit it warns about was not recorded', async () => {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    let impersonating: string | null = 'someone@acme.com';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/admin/impersonate' && init?.method === 'DELETE') {
          impersonating = null;
          return new Response(JSON.stringify({ success: true, stopUnrecordedUntil: '2026-11-30T13:00:00.000Z' }), { status: 200 });
        }
        return new Response(JSON.stringify({ isAdmin: true, impersonating }), { status: 200 });
      }),
    );
    render(
      <>
        <div data-testid="this-tab"><AdminBanner /></div>
        <div data-testid="other-tab"><AdminBanner /></div>
      </>,
    );
    await waitFor(() => expect(screen.getAllByText('someone@acme.com')).toHaveLength(2));
    await waitFor(() => expect(FakeBroadcastChannel.open.size).toBe(2));
    fireEvent.click(within(screen.getByTestId('this-tab')).getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByTestId('other-tab').textContent).toBe(''));
  });

  it.each([
    ['a 401 from requireAdmin', () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })],
    ['a 500', () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })],
    ['a request that fails on the network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says Exit failed on %s, keeps the banner and lets Exit be tried again', async (_, failure) => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    let deletes = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/admin/impersonate' && init?.method === 'DELETE') {
        if (deletes++ === 0) return failure();
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ isAdmin: true, impersonating: 'someone@acme.com' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<AdminBanner />);
    await screen.findByText('someone@acme.com');
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Exit failed, try again');
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText('someone@acme.com')).toBeTruthy();
    // Tried again, it goes through: the notice clears and the page reloads.
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(deletes).toBe(2);
  });

  it('drops the banner in other tabs when one exits', async () => {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    let impersonating: string | null = 'someone@acme.com';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/admin/impersonate' && init?.method === 'DELETE') impersonating = null;
        return new Response(JSON.stringify({ isAdmin: true, impersonating }), { status: 200 });
      }),
    );
    // Two tabs of one browser: one cookie, one status.
    render(
      <>
        <div data-testid="this-tab"><AdminBanner /></div>
        <div data-testid="other-tab"><AdminBanner /></div>
      </>,
    );
    await waitFor(() => expect(screen.getAllByText('someone@acme.com')).toHaveLength(2));
    // Both tabs listening: the banners commit before the effects that open their channels.
    await waitFor(() => expect(FakeBroadcastChannel.open.size).toBe(2));
    fireEvent.click(within(screen.getByTestId('this-tab')).getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    // Not focused, and long before the minute's re-check.
    await waitFor(() => expect(screen.getByTestId('other-tab').textContent).toBe(''));
  });

  /** Two tabs of one browser, one on the switcher: one cookie, one status, which a POST to /api/admin/impersonate sets. */
  function tabsWithSwitcher(initial: string | null) {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const location = { ...window.location, href: 'http://localhost/settings/admin/users', assign: vi.fn((path: string) => { location.href = path; }) };
    vi.stubGlobal('location', location);
    let impersonating = initial;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/admin/users') return new Response(JSON.stringify({ users: [{ id: 'a', email: 'first@acme.com' }, { id: 'b', email: 'second@acme.com' }] }), { status: 200 });
        if (url === '/api/admin/impersonate' && init?.method === 'POST') {
          impersonating = (JSON.parse(String(init.body)) as { email: string }).email;
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ isAdmin: true, impersonating }), { status: 200 });
      }),
    );
    render(
      <>
        <div data-testid="this-tab"><AdminUserSwitcher /></div>
        <div data-testid="other-tab"><AdminBanner /></div>
      </>,
    );
    return location;
  }

  it("shows the new target's banner in other tabs when one starts impersonating", async () => {
    const location = tabsWithSwitcher(null);
    const switchButton = (await screen.findByText('first@acme.com')).parentElement!.querySelector('button')!;
    // The other tab checked, found no impersonation, and listens all the same.
    await waitFor(() => expect(FakeBroadcastChannel.open.size).toBe(1));
    expect(screen.getByTestId('other-tab').textContent).toBe('');
    fireEvent.click(switchButton);
    await waitFor(() => expect(location.href).toBe('/'));
    // Not focused, and no banner was showing, so nothing polled.
    const banner = await within(screen.getByTestId('other-tab')).findByText('first@acme.com');
    expect(banner.parentElement!.textContent).toBe('Admin Mode: Viewing as first@acme.com');
  });

  it("moves other tabs' banners to the new target when one switches", async () => {
    const location = tabsWithSwitcher('first@acme.com');
    await within(screen.getByTestId('other-tab')).findByText('first@acme.com');
    const switchButton = screen.getByText('second@acme.com').parentElement!.querySelector('button')!;
    await waitFor(() => expect(FakeBroadcastChannel.open.size).toBe(1));
    fireEvent.click(switchButton);
    await waitFor(() => expect(location.href).toBe('/'));
    const banner = await within(screen.getByTestId('other-tab')).findByText('second@acme.com');
    expect(banner.parentElement!.textContent).toBe('Admin Mode: Viewing as second@acme.com');
  });
});
