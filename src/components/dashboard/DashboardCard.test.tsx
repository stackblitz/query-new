// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Duplicating from a card names each widget the copy left unbound from its
 * connection before opening the copy, rather than letting it fail
 * at its next refresh.
 */

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
const toast = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { DashboardCard } = await import('./DashboardCard');

const CARD = { id: 'd1', title: 'Revenue', description: null, thumbnail: null, updated_at: '2026-11-07T11:00:00.000Z' };

function stubDuplicate(body: unknown, status = 201) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('DashboardCard duplicate', () => {
  it('names each widget the copy left unbound, then opens the copy', async () => {
    stubDuplicate({ id: 'd2', warnings: [{ widget: 'Foreign', kind: 'connection-unbound', detail: 'left unbound' }] });
    render(<DashboardCard dashboard={CARD} variant="mine" />);
    fireEvent.click(screen.getByTitle('Duplicate'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard/d2'));
    expect(toast.warning.mock.calls[0][0]).toBe('Dashboard duplicated with 1 note(s): Foreign — left unbound');
  });

  it('opens a copy without warnings quietly', async () => {
    stubDuplicate({ id: 'd2', warnings: [] });
    render(<DashboardCard dashboard={CARD} variant="mine" />);
    fireEvent.click(screen.getByTitle('Duplicate'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard/d2'));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('stays on the list after a failed duplicate', async () => {
    const fetch = stubDuplicate({ error: 'Forbidden' }, 403);
    render(<DashboardCard dashboard={CARD} variant="mine" />);
    const button = screen.getByTitle('Duplicate') as HTMLButtonElement;
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(fetch).toHaveBeenCalled();
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(push).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
