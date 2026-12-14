// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The impersonation switcher over a fake /api/admin/users and /api/admin/status. */

const { AdminUserSwitcher } = await import('./AdminUserSwitcher');

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe('AdminUserSwitcher', () => {
  it("doesn't offer to switch to a disabled member, whom impersonation refuses", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      new Response(
        JSON.stringify(
          url === '/api/admin/users'
            ? {
                users: [
                  { id: 'a', email: 'active@acme.com', disabledAt: null },
                  { id: 'd', email: 'disabled@acme.com', disabledAt: '2026-11-01T00:00:00.000Z' },
                ],
              }
            : { impersonating: null },
        ),
        { status: 200 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<AdminUserSwitcher />);

    const disabledRow = (await screen.findByText('disabled@acme.com')).parentElement!;
    const disabledButton = disabledRow.querySelector('button')!;
    expect(disabledButton.textContent).toBe('Disabled');
    expect(disabledButton.disabled).toBe(true);
    fireEvent.click(disabledButton);
    expect(fetchMock).not.toHaveBeenCalledWith('/api/admin/impersonate', expect.anything());

    const activeButton = screen.getByText('active@acme.com').parentElement!.querySelector('button')!;
    expect(activeButton.textContent).toBe('Switch');
    expect(activeButton.disabled).toBe(false);
  });

  describe("never a role above the admin's own", () => {
    const users = [
      { id: 'o', email: 'owner@acme.com', role: 'owner', disabledAt: null },
      { id: 'a', email: 'admin@acme.com', role: 'admin', disabledAt: null },
      { id: 'm', email: 'member@acme.com', role: 'member', disabledAt: null },
    ];
    const switchButton = async (email: string) => (await screen.findByText(email)).parentElement!.querySelector('button')!;

    it("doesn't offer an admin to switch to an owner, whom impersonation refuses", async () => {
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
        new Response(JSON.stringify(url === '/api/admin/users' ? { users, viewer: { email: 'admin@acme.com', role: 'admin' } } : { impersonating: null }), { status: 200 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      render(<AdminUserSwitcher />);

      const owner = await switchButton('owner@acme.com');
      expect(owner.textContent).toBe('Owner');
      expect(owner.disabled).toBe(true);
      expect(owner.title).toBe('Only an owner can impersonate an owner');
      fireEvent.click(owner);
      expect(fetchMock).not.toHaveBeenCalledWith('/api/admin/impersonate', expect.anything());
      for (const email of ['admin@acme.com', 'member@acme.com']) {
        const button = await switchButton(email);
        expect(button.textContent).toBe('Switch');
        expect(button.disabled).toBe(false);
      }
    });

    it('offers an owner to switch to anyone', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          new Response(JSON.stringify(url === '/api/admin/users' ? { users, viewer: { email: 'boss@acme.com', role: 'owner' } } : { impersonating: null }), { status: 200 }),
        ),
      );
      render(<AdminUserSwitcher />);
      for (const { email } of users) {
        const button = await switchButton(email);
        expect(button.textContent).toBe('Switch');
        expect(button.disabled).toBe(false);
      }
    });

    it("shows why a Switch was refused, e.g. a promotion since the list loaded, and doesn't navigate", async () => {
      const href = window.location.href;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url === '/api/admin/impersonate' && init?.method === 'POST') {
            return new Response(JSON.stringify({ error: 'Only an owner can impersonate an owner' }), { status: 403 });
          }
          return new Response(
            JSON.stringify(url === '/api/admin/users' ? { users: [{ ...users[1], role: 'admin' }], viewer: { email: 'me@acme.com', role: 'admin' } } : { impersonating: null }),
            { status: 200 },
          );
        }),
      );
      render(<AdminUserSwitcher />);
      fireEvent.click(await switchButton('admin@acme.com'));
      expect((await screen.findByRole('alert')).textContent).toBe('Only an owner can impersonate an owner');
      expect(window.location.href).toBe(href);
      await waitFor(() => expect((screen.getByRole('button', { name: 'Switch' }) as HTMLButtonElement).disabled).toBe(false));
    });
  });

  it('clears queued text before a successful switch navigates, but not on refusal', async () => {
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    const assign = vi.fn(() => { atNavigation = localStorage.getItem('queued-prompt'); });
    vi.stubGlobal('location', { ...window.location, assign });
    let allow = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/admin/impersonate'
        ? new Response(allow ? '{}' : '{"error":"refused"}', { status: allow ? 200 : 403 })
        : new Response(JSON.stringify(url === '/api/admin/users'
          ? { users: [{ id: 'a', email: 'member@acme.com' }] }
          : { impersonating: null }), { status: 200 }),
    ));
    render(<AdminUserSwitcher />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch' }));
    expect((await screen.findByRole('alert')).textContent).toBe('refused');
    expect(localStorage.getItem('queued-prompt')).toBe('DUMMY-A-question');
    expect(atNavigation).toBeUndefined();
    allow = true;
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/'));
    expect(atNavigation).toBeNull();
  });

  it("reloads at once on an Exit the server couldn't record, leaving the warning for AdminBanner", async () => {
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    const reload = vi.fn(() => { atNavigation = localStorage.getItem('queued-prompt'); });
    vi.stubGlobal('location', { ...window.location, reload });
    const until = '2026-11-30T13:00:00.000Z';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            url === '/api/admin/users'
              ? { users: [] }
              : url === '/api/admin/status'
                ? { impersonating: 'someone@acme.com' }
                : { success: true, stopUnrecordedUntil: until },
          ),
          { status: 200 },
        ),
      ),
    );
    render(<AdminUserSwitcher />);
    fireEvent.click(await screen.findByRole('button', { name: 'Exit' }));
    // No wait for an acknowledgement: a queue InputArea restored would send as the admin.
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(atNavigation).toBeNull();
    expect(sessionStorage.getItem('qn-unrecorded-exit-warning')).toContain(`Exit couldn't be recorded: tabs still open and any copy of this session may keep viewing as someone@acme.com until `);
  });

  it.each([
    ['a 401 from requireAdmin', () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })],
    ['a 500', () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })],
    ['a request that fails on the network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says Exit failed on %s and leaves Exit and Switch usable', async (_, failure) => {
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    const reload = vi.fn(() => { atNavigation = localStorage.getItem('queued-prompt'); });
    vi.stubGlobal('location', { ...window.location, reload });
    let deletes = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/admin/impersonate' && init?.method === 'DELETE') {
          if (deletes++ === 0) return failure();
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response(
          JSON.stringify(url === '/api/admin/users' ? { users: [{ id: 'o', email: 'other@acme.com', disabledAt: null }] } : { impersonating: 'someone@acme.com' }),
          { status: 200 },
        );
      }),
    );
    render(<AdminUserSwitcher />);
    fireEvent.click(await screen.findByRole('button', { name: 'Exit' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Exit failed, try again');
    expect(reload).not.toHaveBeenCalled();
    expect(localStorage.getItem('queued-prompt')).toBe('DUMMY-A-question');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Exit' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole('button', { name: 'Switch' }) as HTMLButtonElement).disabled).toBe(false);
    // Tried again, it goes through: the notice clears and the page reloads.
    fireEvent.click(screen.getByRole('button', { name: 'Exit' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(atNavigation).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(deletes).toBe(2);
  });
});
