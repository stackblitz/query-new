// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/** Dismissed refresh proposals over a fake /api/admin/onboarding/dismissed. */

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { DismissedProposals } = await import('./DismissedProposals');

const CUBE = { id: 'semantic.yaml:cubes+SV_RENTALS', label: 'New cube ANALYTICS.MARTS.SV_RENTALS' };
const METRIC = { id: 'semantic.yaml:metrics+RENTALS', label: 'New metric RENTALS' };

let listed: { version: number | null; dismissed: { id: string; label: string }[] };
let reply: { status: number; body: unknown };
let posts: unknown[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeApi(_input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (init?.method === 'POST') {
    posts.push(JSON.parse(String(init.body)));
    return json(reply.body, reply.status);
  }
  return json(listed);
}

beforeEach(() => {
  listed = { version: 4, dismissed: [CUBE, METRIC] };
  reply = { status: 200, body: { version: 5, dismissed: [METRIC] } };
  posts = [];
  vi.stubGlobal('fetch', vi.fn(fakeApi));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('DismissedProposals', () => {
  it('shows nothing when the first load finds no proposal dismissed', async () => {
    const res = json({ version: 4, dismissed: [] });
    const read = vi.spyOn(res, 'json');
    vi.mocked(fetch).mockResolvedValueOnce(res);
    const { container } = render(<DismissedProposals />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    // Loading and empty both render null, so this relies on load() setting its state right after
    // `await res.json()` (DismissedProposals.tsx:28-31): this await is queued after the component's,
    // so the state is set before act flushes. If load() gains another await after json(), rework this.
    await act(() => read.mock.results[0].value);
    expect(container.textContent).toBe('');
  });

  it('says why when the list cannot be loaded', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: 'Forbidden' }, 403));
    render(<DismissedProposals />);
    expect((await screen.findByRole('alert')).textContent).toBe('Forbidden');
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  it('lists the dismissed proposals', async () => {
    render(<DismissedProposals />);
    expect(await screen.findByText('Dismissed proposals (2)')).toBeTruthy();
    expect(screen.getByText('New cube ANALYTICS.MARTS.SV_RENTALS')).toBeTruthy();
    expect(screen.getByText('New metric RENTALS')).toBeTruthy();
  });

  it('brings one back against the loaded version and shows what is left', async () => {
    render(<DismissedProposals />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New cube ANALYTICS.MARTS.SV_RENTALS' }));
    await screen.findByText('Dismissed proposals (1)');
    expect(posts).toEqual([{ expectedVersion: 4, ids: [CUBE.id] }]);
    expect(toast.success).toHaveBeenCalledWith('Saved as org config version 5; the next refresh proposes it again');
  });

  it('brings every one back at once', async () => {
    reply = { status: 200, body: { version: 5, dismissed: [] } };
    render(<DismissedProposals />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bring all back' }));
    await waitFor(() => expect(screen.queryByTestId('dismissed-proposals')).toBeNull());
    expect(posts).toEqual([{ expectedVersion: 4, all: true }]);
  });

  it('tells the page after it saved', async () => {
    const onChanged = vi.fn();
    render(<DismissedProposals onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New cube ANALYTICS.MARTS.SV_RENTALS' }));
    await screen.findByText('Dismissed proposals (1)');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('does not tell the page when the save is refused', async () => {
    const onChanged = vi.fn();
    reply = { status: 409, body: { error: 'The org config was saved by someone else since you opened this page.' } };
    render(<DismissedProposals onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New metric RENTALS' }));
    await screen.findByRole('alert');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('lists the issues of a refused save, with where each is', async () => {
    const message = 'llm.baseUrl resolves to a private address (10.0.0.5), which this org may not use';
    reply = { status: 400, body: { error: 'Invalid org config', issues: [{ file: 'org.yaml', path: 'llm.baseUrl', line: 3, message }] } };
    render(<DismissedProposals />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New metric RENTALS' }));
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('p')?.textContent).toBe('Invalid org config');
    expect([...alert.querySelectorAll('li')].map((li) => li.textContent)).toEqual([`org.yaml:3 llm.baseUrl: ${message}`]);
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  it('offers a reload when someone saved since the list loaded', async () => {
    reply = { status: 409, body: { error: 'The org config was saved by someone else since you opened this page.' } };
    render(<DismissedProposals />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bring back New metric RENTALS' }));
    expect((await screen.findByRole('alert')).textContent).toContain('saved by someone else');
    listed = { version: 5, dismissed: [CUBE] };
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await screen.findByText('Dismissed proposals (1)');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
