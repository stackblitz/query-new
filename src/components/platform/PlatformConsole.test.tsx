// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PlatformOrg } from '@/lib/platform/orgs';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { PlatformConsole } = await import('./PlatformConsole');

const usage = { last24h: { runs: 3, llmTokens: 1_500, warehouseQueries: 7 }, last30d: { runs: 40, llmTokens: 2_000_000, warehouseQueries: 900 } };
const org = (over: Partial<PlatformOrg>): PlatformOrg => ({
  id: '00000000-0000-4000-8000-0000000000a1',
  slug: 'acme',
  name: 'Acme',
  status: 'active',
  createdAt: '2026-11-01T10:00:00.000Z',
  deletedAt: null,
  purgeAfter: null,
  members: 12,
  usage,
  warehouseConnections: [],
  overrides: {},
  deployment: false,
  ...over,
});
const KEYS = ['maxConcurrentRuns', 'maxRunsPerHour'];

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refresh.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('PlatformConsole', () => {
  it('lists each org with its status, members, date and usage; the deployment org has no suspend action', () => {
    render(
      <PlatformConsole
        orgs={[org({}), org({ id: '00000000-0000-0000-0000-000000000001', name: 'Deploy', slug: 'deploy', deployment: true, overrides: { maxConcurrentRuns: 9 } })]}
        limitKeys={KEYS}
      />,
    );
    const acme = screen.getByText('Acme').closest('tr')!;
    expect(acme.textContent).toContain('Active');
    expect(acme.textContent).toContain('2026-11-01');
    expect(acme.textContent).toContain('3 / 40');
    expect(acme.textContent).toContain('1,500 / 2,000,000');
    expect(acme.textContent).toContain('7 / 900');
    expect(screen.getByRole('button', { name: 'Suspend Acme' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Deploy$/ })).toBeNull();
    expect(screen.getByText('Deploy').closest('tr')!.textContent).toContain('Limits (1)');
  });

  it("shows each connection's warehouse queries, query time and bytes over 30 days, bytes only where the engine reported them", () => {
    render(
      <PlatformConsole
        orgs={[
          org({
            warehouseConnections: [
              { connectionId: 'finance', queries: 800, failed: 3, durationMs: 98_050, bytesProcessed: 1536 },
              { connectionId: 'app_db', queries: 100, failed: 0, durationMs: 400, bytesProcessed: null },
            ],
          }),
        ]}
        limitKeys={KEYS}
      />,
    );
    const lines = screen.getByRole('list', { name: 'Warehouse usage by connection in Acme' }).querySelectorAll('li');
    expect([...lines].map((li) => li.textContent)).toEqual(['finance: 800 · 98.1 s · 1.5 KB', 'app_db: 100 · 0.4 s']);
  });

  it('shows a deleted org as deleted, with its deletion and purge dates, and no suspend or reactivate action', () => {
    render(
      <PlatformConsole
        orgs={[org({ status: 'deleted', deletedAt: '2026-11-10T09:00:00.000Z', purgeAfter: '2026-12-10T09:00:00.000Z' })]}
        limitKeys={KEYS}
      />,
    );
    const acme = screen.getByText('Acme').closest('tr')!;
    expect(acme.textContent).toContain('Deleted');
    expect(acme.textContent).not.toContain('Suspended');
    expect(acme.textContent).toContain('2026-11-10 · purge 2026-12-10');
    expect(screen.queryByRole('button', { name: /^(Suspend|Reactivate) Acme$/ })).toBeNull();
  });

  it('suspends after confirming, with the reason, then refreshes', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ status: 'suspended', changed: true })));
    render(<PlatformConsole orgs={[org({})]} limitKeys={KEYS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Suspend Acme' }));
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'abuse' } });
    fireEvent.click(screen.getByRole('button', { name: 'Suspend' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/platform/orgs/00000000-0000-4000-8000-0000000000a1/status', expect.objectContaining({ method: 'POST', body: JSON.stringify({ status: 'suspended', reason: 'abuse' }) }));
  });

  it("doesn't carry a cancelled reason into the next org's dialog", async () => {
    render(<PlatformConsole orgs={[org({}), org({ id: '00000000-0000-4000-8000-0000000000b2', name: 'Beta', slug: 'beta' })]} limitKeys={KEYS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Suspend Acme' }));
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'about Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Suspend Beta' }));
    expect((screen.getByLabelText(/Reason/) as HTMLInputElement).value).toBe('');
  });

  it('opens the limits, and saves only the filled-in overrides', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      new Response(
        JSON.stringify(init?.method === 'PUT' ? { overrides: { maxRunsPerHour: 100 } } : { own: { maxConcurrentRuns: 2 }, overrides: { maxConcurrentRuns: 4 }, effective: { maxConcurrentRuns: 2, maxRunsPerHour: 60 } }),
      ),
    );
    render(<PlatformConsole orgs={[org({ status: 'suspended' })]} limitKeys={KEYS} />);
    expect(screen.getByRole('button', { name: 'Reactivate Acme' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Limits' }));
    const concurrent = (await screen.findByLabelText('maxConcurrentRuns')) as HTMLInputElement;
    expect(concurrent.value).toBe('4');
    expect(screen.getByText(/Org setting: 2 · applies: 2/)).toBeTruthy();
    fireEvent.change(concurrent, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('maxRunsPerHour'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/limits$/), expect.objectContaining({ method: 'PUT', body: JSON.stringify({ limits: { maxRunsPerHour: 100 } }) }));
  });

  it('offers support access only into an active org that is not the deployment\'s', () => {
    render(
      <PlatformConsole
        orgs={[
          org({}),
          org({ id: '00000000-0000-4000-8000-0000000000b2', name: 'Paused', slug: 'paused', status: 'suspended' }),
          org({ id: '00000000-0000-0000-0000-000000000001', name: 'Deploy', slug: 'deploy', deployment: true }),
        ]}
        limitKeys={KEYS}
      />,
    );
    expect(screen.getByRole('button', { name: 'Support access to Acme' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Support access to Paused' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Support access to Deploy' })).toBeNull();
  });

  it('starts support access as a chosen member, with a required reason, then opens the app', async () => {
    localStorage.setItem('queued-prompt', 'DUMMY-A-question');
    let atNavigation: string | null | undefined;
    let href = 'http://localhost/platform';
    const location = { ...window.location, get href() { return href; }, set href(value: string) { atNavigation = localStorage.getItem('queued-prompt'); href = value; } };
    vi.stubGlobal('location', location);
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      new Response(
        JSON.stringify(
          init?.method === 'POST'
            ? { sessionId: 's-1' }
            : { members: [{ email: 'owner@acme.com', role: 'owner' }, { email: 'member@acme.com', role: 'member' }], maxMinutes: 60 },
        ),
      ),
    );
    render(<PlatformConsole orgs={[org({})]} limitKeys={KEYS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Support access to Acme' }));
    const member = await screen.findByLabelText('Act as');
    await waitFor(() => expect(screen.getByRole('option', { name: 'member@acme.com (member)' })).toBeTruthy());
    const startButton = () => screen.getByRole('button', { name: 'Start support access' }) as HTMLButtonElement;
    fireEvent.change(member, { target: { value: 'member@acme.com' } });
    expect(startButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: ' ticket 42 ' } });
    fireEvent.change(screen.getByLabelText(/Minutes/), { target: { value: '61' } });
    expect(startButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Minutes/), { target: { value: '15' } });
    // Other tabs act as the member too, and are told so their banners show it.
    const announced: Array<[string, unknown]> = [];
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor(readonly name: string) {}
        postMessage(data: unknown) {
          announced.push([this.name, data]);
        }
        close() {}
      },
    );
    fireEvent.click(startButton());
    await waitFor(() => expect(location.href).toBe('/'));
    expect(atNavigation).toBe(null);
    expect(announced).toEqual([['qn-impersonation-exit', 'start']]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/platform/orgs/00000000-0000-4000-8000-0000000000a1/support-session',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ email: 'member@acme.com', reason: 'ticket 42', minutes: 15 }) }),
    );
  });

  it("shows a disabled member as unavailable, since the server refuses them", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ members: [{ email: 'member@acme.com', role: 'member', disabled: false }, { email: 'off@acme.com', role: 'member', disabled: true }], maxMinutes: 60 })),
    );
    render(<PlatformConsole orgs={[org({})]} limitKeys={KEYS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Support access to Acme' }));
    const off = (await screen.findByRole('option', { name: 'off@acme.com (member, disabled)' })) as HTMLOptionElement;
    expect(off.disabled).toBe(true);
    expect((screen.getByRole('option', { name: 'member@acme.com (member)' }) as HTMLOptionElement).disabled).toBe(false);
  });

  it("shows the server's refusal and stays put", async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Response(JSON.stringify({ error: 'User not found' }), { status: 404 })
        : new Response(JSON.stringify({ members: [{ email: 'member@acme.com', role: 'member' }], maxMinutes: 60 })),
    );
    render(<PlatformConsole orgs={[org({})]} limitKeys={KEYS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Support access to Acme' }));
    await screen.findByRole('option', { name: 'member@acme.com (member)' });
    fireEvent.change(screen.getByLabelText('Act as'), { target: { value: 'member@acme.com' } });
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start support access' }));
    expect((await screen.findByRole('alert')).textContent).toBe('User not found');
  });
});

