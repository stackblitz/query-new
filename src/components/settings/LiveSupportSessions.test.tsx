// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** The owners' list of live platform support sessions over a fake API. */

const { LiveSupportSessions } = await import('./LiveSupportSessions');

const SESSION = '11111111-1111-4111-8111-111111111111';
const live = { sessionId: SESSION, adminEmail: 'ops@example.com', target: 'member@acme.com', reason: 'ticket 42', expiresAt: '2026-11-17T13:00:00.000Z' };

/** Each list load answers with the next of `lists`; `null` fails that load. */
function api(lists: (unknown[] | null)[], endStatus = 200) {
  let call = 0;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') return new Response(JSON.stringify(endStatus === 200 ? { ended: true } : { error: 'Nope' }), { status: endStatus });
    const list = lists[Math.min(call++, lists.length - 1)];
    if (!list) return new Response(JSON.stringify({ error: 'Load failed' }), { status: 500 });
    return new Response(JSON.stringify({ sessions: list }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LiveSupportSessions', () => {
  it('ends a live session with the reason given, then reloads the list', async () => {
    const fetchMock = api([[live], []]);
    render(<LiveSupportSessions />);
    expect((await screen.findByText('ops@example.com')).parentElement!.textContent).toMatch(/^ops@example.com is acting as member@acme.com until .+ \(ticket 42\)$/);
    fireEvent.change(screen.getByRole('textbox', { name: "Reason for ending ops@example.com's session" }), { target: { value: 'not expected' } });
    fireEvent.click(screen.getByRole('button', { name: 'End session' }));
    expect(await screen.findByText("Platform support isn't acting in this organization.")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(`/api/admin/support-sessions/${SESSION}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'not expected' }),
    });
  });

  it('picks up a session that started while the page was open, on focus', async () => {
    api([[], [live]]);
    render(<LiveSupportSessions />);
    expect(await screen.findByText("Platform support isn't acting in this organization.")).toBeTruthy();
    fireEvent.focus(window);
    expect(await screen.findByText('ops@example.com')).toBeTruthy();
  });

  it('clears a load error once a later refresh succeeds', async () => {
    api([null, [live]]);
    render(<LiveSupportSessions />);
    expect((await screen.findByRole('alert')).textContent).toBe('Load failed');
    fireEvent.focus(window);
    expect(await screen.findByText('ops@example.com')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps an ended session off the list when an older load lands after the reload', async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    let finishFocusLoad!: (res: Response) => void;
    const loads = [
      () => Promise.resolve(json({ sessions: [live] })),
      // Started on focus, read before the end row, answers last.
      () => new Promise<Response>((r) => (finishFocusLoad = r)),
      () => Promise.resolve(json({ sessions: [] })),
    ];
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'DELETE' ? json({ ended: true }) : loads[call++]())));
    render(<LiveSupportSessions />);
    await screen.findByText('ops@example.com');
    fireEvent.focus(window);
    fireEvent.click(screen.getByRole('button', { name: 'End session' }));
    expect(await screen.findByText("Platform support isn't acting in this organization.")).toBeTruthy();

    finishFocusLoad(json({ sessions: [live] }));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('ops@example.com')).toBeNull();
  });

  it('shows why an end failed and keeps the session listed', async () => {
    api([[live]], 500);
    render(<LiveSupportSessions />);
    fireEvent.click(await screen.findByRole('button', { name: 'End session' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Nope');
    await waitFor(() => expect(screen.getByRole('button', { name: 'End session' })).toBeTruthy());
  });
});
