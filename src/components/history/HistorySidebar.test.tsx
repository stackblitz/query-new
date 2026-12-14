// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * The history panel's status bars: one per row by status, over the
 * selection; the tooltip and screen-reader text; and the status polling's
 * cadence, pause while hidden, and merge. fetch is stubbed per URL.
 */

const nav = vi.hoisted(() => ({ pathname: '/' }));
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push }),
}));
const sidebar = vi.hoisted(() => ({ isOpen: true, statusVersion: 0, askQuery: (() => {}) as (prompt: string) => void }));
vi.mock('@/hooks/useSidebar', () => ({
  useSidebar: () => ({ isOpen: sidebar.isOpen, isMobile: false, setOpen: () => {}, width: 288, setWidth: () => {}, sessionsVersion: 0, statusVersion: sidebar.statusVersion, askQuery: sidebar.askQuery }),
}));
vi.mock('@/components/labels/LabelFilter', () => ({ LabelFilter: () => null }));
vi.mock('@/components/notifications/NotificationsNavItem', () => ({ NotificationsNavItem: () => null }));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
// Records its props; renders the fallback (as for a user who may not switch
// orgs) unless a test says the user may.
const orgSwitcher = vi.hoisted(() => ({ canSwitch: false, props: [] as { collapsed?: boolean }[] }));
vi.mock('@/components/orgs/OrgSwitcher', () => ({
  OrgSwitcher: (props: { collapsed?: boolean; fallback?: React.ReactNode }) => {
    orgSwitcher.props.push(props);
    return orgSwitcher.canSwitch ? <button type="button">Organization switcher</button> : (props.fallback ?? null);
  },
}));
vi.mock('@/components/labels/LabelChip', () => ({ LabelChipList: () => null }));

const { HistorySidebar, ACTIVE_POLL_MS, IDLE_POLL_MS } = await import('./HistorySidebar');
const { BrandingProvider } = await import('@/hooks/useBranding');
const { DEFAULT_BRANDING } = await import('@/lib/org-config/branding');
type Branding = import('@/lib/org-config/branding').Branding;

type Row = Record<string, unknown> & { id: string };
// Relative to now: All lists the last two months, and older rows hide.
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const row = (id: string, over: Record<string, unknown> = {}): Row => ({
  id,
  title: `Session ${id}`,
  created_at: daysAgo(2),
  updated_at: daysAgo(2),
  is_owner: true,
  labels: [],
  via_mcp: false,
  status: null,
  status_seen: false,
  error_summary: null,
  ...over,
});

let list: Row[] = [];
let statuses: Row[] | null = null;
let visibility: DocumentVisibilityState = 'visible';
/** Overrides the stub for the URLs it answers (returns a promise), per test. */
let respond: ((url: string) => Promise<Response> | undefined) | null = null;
const fetchMock = vi.fn(async (url: string) => {
  const custom = respond?.(url);
  if (custom) return custom;
  const ids = url.startsWith('/api/sessions/status') ? new URL(url, 'http://localhost').searchParams.get('ids')?.split(',') ?? [] : [];
  const body = url.startsWith('/api/sessions/status')
    ? { sessions: (statuses ?? list).filter((s) => ids.includes(s.id)), hasNewer: list.some((s) => !ids.includes(s.id)) }
    : { sessions: list, listedAt: '2026-12-04T00:00:00.000Z' };
  return { ok: true, json: async () => body } as Response;
});
const calls = (prefix: string) => fetchMock.mock.calls.filter(([u]) => String(u).startsWith(prefix)).length;
const statusCalls = () => calls('/api/sessions/status');
const listCalls = () => fetchMock.mock.calls.filter(([u]) => String(u) === '/api/sessions' || String(u).startsWith('/api/sessions?')).length;

beforeEach(() => {
  nav.pathname = '/';
  sidebar.isOpen = true;
  sidebar.statusVersion = 0;
  list = [];
  statuses = null;
  respond = null;
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  fetchMock.mockClear();
  push.mockClear();
  toast.error.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderPanel() {
  const view = render(<HistorySidebar />);
  await act(async () => {});
  return view;
}
const link = (id: string) => screen.getByText(`Session ${id}`).closest('a')!;
const bar = (id: string) => link(id).querySelector('[data-testid="session-status-bar"]');

describe('HistorySidebar status bars', () => {
  it.each([
    ['running', {}, 'bg-status-running', 'Running'],
    ['waiting', {}, 'bg-status-waiting', 'Waiting for your answer'],
    ['failed', { error_summary: 'Snowflake timed out' }, 'bg-status-error', 'Failed: Snowflake timed out'],
    ['unread', {}, 'bg-status-unread', 'New result'],
  ])('renders %s with its bar, tooltip and screen-reader text', async (status, extra, barClass, label) => {
    list = [row('a', { status, ...extra })];
    await renderPanel();
    expect(bar('a')?.className).toContain(barClass);
    expect(link('a').getAttribute('title')).toBe(label);
    expect(screen.getByText(label).className).toContain('sr-only');
  });

  it('pulses only the running bar, and only with motion allowed', async () => {
    list = [row('a', { status: 'running' }), row('b', { status: 'unread' })];
    await renderPanel();
    expect(bar('a')?.className).toContain('motion-safe:animate-status-pulse');
    expect(bar('b')?.className).not.toContain('animate');
  });

  it('tells running from unread by shape, not only hue, with motion reduced', async () => {
    list = [row('a', { status: 'running' }), row('b', { status: 'unread' })];
    await renderPanel();
    // The shapes that remain when motion-safe: drops the pulse.
    const icons = (id: string) => [...link(id).querySelectorAll('[data-testid="session-status-icon"]')];
    expect(icons('a')).toEqual([]);
    expect(icons('b').map((s) => s.getAttribute('class'))).toEqual([expect.stringContaining('lucide-circle-dot')]);
    expect(icons('b')[0].getAttribute('aria-hidden')).toBe('true');
  });

  it('says a shared session waits for "an" answer rather than "your" answer', async () => {
    list = [row('a', { status: 'waiting', is_owner: false })];
    await renderPanel();
    expect(link('a').getAttribute('title')).toBe('Waiting for an answer');
  });

  it('shows no bar, tooltip or status text on an idle row', async () => {
    list = [row('a')];
    await renderPanel();
    expect(bar('a')).toBeNull();
    expect(link('a').hasAttribute('title')).toBe(false);
    expect(link('a').hasAttribute('aria-current')).toBe(false);
  });

  it('mutes a failure the user has seen', async () => {
    list = [row('a', { status: 'failed', status_seen: true }), row('b', { status: 'failed' })];
    await renderPanel();
    expect(bar('a')?.className).toContain('opacity-40');
    expect(bar('b')?.className).not.toContain('opacity-40');
  });

  it('marks the open session current and keeps its status bar over the selection', async () => {
    nav.pathname = '/chat/a';
    list = [row('a', { status: 'running' })];
    await renderPanel();
    expect(link('a').getAttribute('aria-current')).toBe('page');
    expect(link('a').className).toContain('bg-sidebar-accent');
    expect(bar('a')?.className).toContain('bg-status-running');
  });

  it('marks the open session by its fill alone when it has no status', async () => {
    nav.pathname = '/chat/a';
    list = [row('a')];
    await renderPanel();
    expect(link('a').className).toContain('bg-sidebar-accent');
    expect(bar('a')).toBeNull();
  });

  it('never shows the open session as a new result, and its failure as seen', async () => {
    nav.pathname = '/chat/a';
    list = [row('a', { status: 'unread' })];
    const view = await renderPanel();
    expect(bar('a')).toBeNull();
    expect(screen.queryByText('New result')).toBeNull();
    view.unmount();

    nav.pathname = '/chat/b';
    list = [row('b', { status: 'failed' })];
    await renderPanel();
    expect(bar('b')?.className).toContain('opacity-40');
  });
});

describe('HistorySidebar status polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('polls every ACTIVE_POLL_MS while a session runs', async () => {
    list = [row('a', { status: 'running' })];
    await renderPanel();
    expect(statusCalls()).toBe(0);
    await advance(ACTIVE_POLL_MS);
    expect(statusCalls()).toBe(1);
    expect(String(fetchMock.mock.calls.find(([u]) => String(u).startsWith('/api/sessions/status'))?.[0])).toContain('ids=a');
    await advance(ACTIVE_POLL_MS);
    expect(statusCalls()).toBe(2);
  });

  it('backs off to IDLE_POLL_MS once nothing runs', async () => {
    list = [row('a', { status: 'running' })];
    await renderPanel();
    statuses = [row('a', { status: 'unread' })];
    await advance(ACTIVE_POLL_MS);
    expect(statusCalls()).toBe(1);
    expect(bar('a')?.className).toContain('bg-status-unread');
    await advance(ACTIVE_POLL_MS);
    expect(statusCalls()).toBe(1);
    await advance(IDLE_POLL_MS - ACTIVE_POLL_MS);
    expect(statusCalls()).toBe(2);
  });

  it('pauses while the tab is hidden and polls at once when it returns', async () => {
    list = [row('a', { status: 'running' })];
    await renderPanel();
    visibility = 'hidden';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await advance(IDLE_POLL_MS * 2);
    expect(statusCalls()).toBe(0);
    visibility = 'visible';
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    // focus usually follows; one poll serves both
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(statusCalls()).toBe(1);
  });

  it('does not poll while collapsed', async () => {
    sidebar.isOpen = false;
    list = [row('a', { status: 'running' })];
    await renderPanel();
    await advance(IDLE_POLL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops polling on unmount', async () => {
    list = [row('a', { status: 'running' })];
    const view = await renderPanel();
    view.unmount();
    await advance(IDLE_POLL_MS * 2);
    expect(statusCalls()).toBe(0);
  });

  it('drops a session deleted mid-poll', async () => {
    list = [row('a', { status: 'running' }), row('b')];
    await renderPanel();
    statuses = [row('a', { status: 'running' })];
    await advance(ACTIVE_POLL_MS);
    expect(screen.queryByText('Session b')).toBeNull();
    expect(screen.getByText('Session a')).toBeTruthy();
  });

  it('refetches the list when a session started elsewhere appears', async () => {
    list = [row('a', { status: 'running' })];
    await renderPanel();
    const before = listCalls();
    list = [row('slack', { status: 'running' }), row('a', { status: 'running' })];
    statuses = [row('a', { status: 'running' })];
    await advance(ACTIVE_POLL_MS);
    expect(listCalls()).toBe(before + 1);
    expect(screen.getByText('Session slack')).toBeTruthy();
  });

  it('keeps a list that replaced the one a poll asked about', async () => {
    list = [row('a', { status: 'running' })];
    const view = await renderPanel();
    let answer: (r: Response) => void = () => {};
    respond = (url) => (url.startsWith('/api/sessions/status') ? new Promise<Response>((resolve) => { answer = resolve; }) : undefined);
    await advance(ACTIVE_POLL_MS);
    list = [row('b')];
    nav.pathname = '/chat/b';
    view.rerender(<HistorySidebar />);
    await act(async () => {});
    expect(screen.getByText('Session b')).toBeTruthy();
    await act(async () => { answer({ ok: true, json: async () => ({ sessions: [row('a')], hasNewer: false }) } as Response); });
    expect(screen.getByText('Session b')).toBeTruthy();
  });

  it('polls an empty list and shows a first session started elsewhere', async () => {
    await renderPanel();
    await advance(IDLE_POLL_MS);
    const url = String(fetchMock.mock.calls.find(([u]) => String(u).startsWith('/api/sessions/status'))?.[0]);
    expect(url).not.toContain('ids=');
    expect(url).toContain('since=2026-12-04T00%3A00%3A00.000Z');
    list = [row('slack')];
    await advance(IDLE_POLL_MS);
    expect(screen.getByText('Session slack')).toBeTruthy();
  });

  it('re-checks statuses at once when the open session is marked viewed', async () => {
    list = [row('a')];
    const view = await renderPanel();
    sidebar.statusVersion = 1;
    view.rerender(<HistorySidebar />);
    await act(async () => {});
    expect(statusCalls()).toBe(1);
  });
});

describe('HistorySidebar sections and rail', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));

  it('lists pinned sessions under Pinned and the rest under All', async () => {
    list = [row('a', { pinned: true }), row('b')];
    await renderPanel();
    const pinned = document.getElementById('history-pinned-list')!;
    const all = document.getElementById('history-all-list')!;
    expect(pinned.textContent).toContain('Session a');
    expect(pinned.textContent).not.toContain('Session b');
    expect(all.textContent).toContain('Session b');
    expect(all.textContent).not.toContain('Session a');
  });

  it('says so when nothing is pinned', async () => {
    list = [row('a')];
    await renderPanel();
    expect(screen.getByText('No pinned conversations yet')).toBeTruthy();
  });

  it('collapses a section from its header', async () => {
    list = [row('a')];
    await renderPanel();
    const header = screen.getByRole('button', { name: 'All' });
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById('history-all-list')!.hidden).toBe(true);
  });

  it('pins from the row menu, for the caller', async () => {
    list = [row('a')];
    await renderPanel();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Conversation options' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/a/pin', { method: 'PUT' });
    expect(document.getElementById('history-pinned-list')!.textContent).toContain('Session a');
  });

  it("offers no rename or delete on someone else's session", async () => {
    list = [row('a', { is_owner: false })];
    await renderPanel();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Conversation options' }), { key: 'Enter' });
    await screen.findByRole('menuitem', { name: 'Pin' });
    expect(screen.queryByRole('menuitem', { name: 'Edit name' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('keeps a rail of the menu when collapsed, without the list', async () => {
    sidebar.isOpen = false;
    list = [row('a')];
    await renderPanel();
    expect(screen.getByRole('link', { name: 'New chat' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('link', { name: 'Dashboards' }).getAttribute('href')).toBe('/dashboard');
    expect(screen.getByRole('button', { name: 'Open history' })).toBeTruthy();
    expect(screen.queryByText('Session a')).toBeNull();
    expect(document.getElementById('chat-history')!.hasAttribute('inert')).toBe(false);
  });

  it('keeps Settings in the footer for a user who may not switch orgs, expanded and in the rail', async () => {
    const view = await renderPanel();
    expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/settings');
    sidebar.isOpen = false;
    view.rerender(<HistorySidebar />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('href')).toBe('/settings');
  });

  it('gives the footer to the switcher when the user may switch, collapsed with the rail', async () => {
    orgSwitcher.canSwitch = true;
    try {
      const view = await renderPanel();
      expect(screen.getByRole('button', { name: 'Organization switcher' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
      expect(orgSwitcher.props.at(-1)?.collapsed).toBe(false);
      sidebar.isOpen = false;
      view.rerender(<HistorySidebar />);
      await act(async () => {});
      expect(orgSwitcher.props.at(-1)?.collapsed).toBe(true);
    } finally {
      orgSwitcher.canSwitch = false;
    }
  });

  it('keeps chats older than two months behind "Show older chats"', async () => {
    list = [row('a'), row('old', { updated_at: daysAgo(90) })];
    await renderPanel();
    expect(screen.queryByText('Session old')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show older chats' }));
    expect(screen.getByText('Session old')).toBeTruthy();
  });

  it("searches in the dialog only, leaving the panel's list unfiltered", async () => {
    list = [row('a', { title: 'Revenue by region' }), row('b')];
    respond = (url) =>
      url.startsWith('/api/sessions?search=')
        ? Promise.resolve({ ok: true, json: async () => ({ sessions: [] }) } as Response)
        : undefined;
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search conversations' }), { target: { value: 'zzz' } });
    expect(await screen.findByRole('button', { name: /No matches/ })).toBeTruthy();
    const all = document.getElementById('history-all-list')!;
    expect(all.textContent).toContain('Revenue by region');
    expect(all.textContent).toContain('Session b');
  });

  it("opens a section's list beside the rail from its icon", async () => {
    sidebar.isOpen = false;
    list = [row('a', { pinned: true }), row('b')];
    await renderPanel();
    expect(screen.queryByText('Session b')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const entry = await screen.findByRole('link', { name: 'Session b' });
    expect(entry.getAttribute('href')).toBe('/chat/b');
    expect(screen.queryByRole('link', { name: 'Session a' })).toBeNull();
  });

  it("lists chats older than two months in the rail's popover", async () => {
    sidebar.isOpen = false;
    list = [row('old', { updated_at: daysAgo(90) })];
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(await screen.findByRole('link', { name: 'Session old' })).toBeTruthy();
  });

  it('shows the caret at rest while a section is collapsed', async () => {
    list = [row('a')];
    await renderPanel();
    const header = screen.getByRole('button', { name: 'All' });
    const caret = () => header.querySelector('.lucide-chevron-down')!.getAttribute('class')!.split(/\s+/);
    expect(caret()).toContain('opacity-0');
    fireEvent.click(header);
    expect(caret()).toEqual(expect.arrayContaining(['opacity-100', '-rotate-90']));
  });

  it('puts the row back and says so when pinning fails', async () => {
    list = [row('a')];
    await renderPanel();
    respond = (url) => (url.endsWith('/pin') ? Promise.resolve({ ok: false, status: 500 } as Response) : undefined);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Conversation options' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    await act(async () => {});
    expect(document.getElementById('history-pinned-list')!.textContent).not.toContain('Session a');
    expect(document.getElementById('history-all-list')!.textContent).toContain('Session a');
    expect(toast.error).toHaveBeenCalledWith('Could not pin the conversation');
  });

  it('keeps the old title and says so when the server refuses a rename', async () => {
    list = [row('a')];
    await renderPanel();
    respond = (url) => (url === '/api/sessions' ? Promise.resolve({ ok: false, status: 400 } as Response) : undefined);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Conversation options' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit name' }));
    const input = await screen.findByRole('textbox', { name: 'Conversation name' });
    fireEvent.change(input, { target: { value: 'Refused name' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions', expect.objectContaining({ method: 'PATCH' }));
    expect(screen.queryByText('Refused name')).toBeNull();
    expect(screen.getByText('Session a')).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith('Could not rename the conversation');
  });

  it('caps the rename field at the 200 characters the server takes', async () => {
    list = [row('a')];
    await renderPanel();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Conversation options' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit name' }));
    const input = await screen.findByRole('textbox', { name: 'Conversation name' });
    expect(input.getAttribute('maxlength')).toBe('200');
  });

  it("moves focus to the row's menu button in its new section after pinning", async () => {
    list = [row('a'), row('b')];
    await renderPanel();
    const trigger = document.querySelector<HTMLElement>('[data-session-id="a"] [data-row-menu-trigger]')!;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('#history-pinned-list [data-session-id="a"] [data-row-menu-trigger]'),
      ),
    );
  });

  it("moves focus to the section's header when it is collapsed", async () => {
    list = [row('a')];
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }));
    const trigger = document.querySelector<HTMLElement>('[data-session-id="a"] [data-row-menu-trigger]')!;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Pinned' })));
  });

  it("doesn't open a rail tooltip for a row only focused while expanded", async () => {
    const view = await renderPanel();
    const dashboards = screen.getByRole('link', { name: 'Dashboards' });
    fireEvent.focus(dashboards);
    fireEvent.blur(dashboards);
    sidebar.isOpen = false;
    view.rerender(<HistorySidebar />);
    await act(async () => {});
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('keeps focus on a menu row when the rail toggles', async () => {
    const view = await renderPanel();
    const dashboards = screen.getByRole('link', { name: 'Dashboards' });
    dashboards.focus();
    sidebar.isOpen = false;
    view.rerender(<HistorySidebar />);
    await act(async () => {});
    expect(screen.getByRole('link', { name: 'Dashboards' })).toBe(dashboards);
    expect(document.activeElement).toBe(dashboards);
  });
});

describe('HistorySidebar brand', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));

  const renderBranded = async (over: Partial<Branding>) => {
    render(
      <BrandingProvider value={{ ...DEFAULT_BRANDING, source: 'org-config', ...over }}>
        <HistorySidebar />
      </BrandingProvider>
    );
    await act(async () => {});
  };
  const brandLink = () => document.querySelector<HTMLAnchorElement>('#chat-history a[href="/"]')!;

  it("shows the org's logo in place of the Query wordmark", async () => {
    await renderBranded({ productName: 'Acme Insights', logoUrl: 'https://acme.example/logo.svg' });
    const logo = screen.getByRole('img', { name: 'Acme Insights' });
    expect(logo.getAttribute('src')).toBe('https://acme.example/logo.svg');
    expect(brandLink().contains(logo)).toBe(true);
    expect(brandLink().textContent).toBe('');
  });

  it('shows the Query wordmark without a logo, even for a renamed product', async () => {
    await renderBranded({ productName: 'Acme Insights', logoUrl: null });
    expect(brandLink().querySelector('img')).toBeNull();
    const mark = screen.getByRole('img', { name: 'Acme Insights' });
    expect(mark.tagName.toLowerCase()).toBe('svg');
    expect(brandLink().contains(mark)).toBe(true);
    expect(brandLink().textContent).toBe('');
  });
});

describe('HistorySidebar loading and search', () => {
  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));

  it('holds both sections with skeleton rows, not a spinner, while the list loads', async () => {
    respond = (url) => (url.startsWith('/api/sessions') ? new Promise<Response>(() => {}) : undefined);
    await renderPanel();
    expect(screen.getByRole('status', { name: 'Loading pinned conversations' })).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Loading conversations' })).toBeTruthy();
    expect(document.querySelector('#chat-history .animate-spin')).toBeNull();
    expect(screen.queryByText('No pinned conversations yet')).toBeNull();
  });

  it('starts a new conversation with the search text when nothing matches', async () => {
    const asked: string[] = [];
    sidebar.askQuery = (prompt) => asked.push(prompt);
    try {
      respond = (url) =>
        url.startsWith('/api/sessions?search=')
          ? Promise.resolve({ ok: true, json: async () => ({ sessions: [] }) } as Response)
          : undefined;
      await renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      fireEvent.change(await screen.findByRole('textbox', { name: 'Search conversations' }), { target: { value: '  churn by plan ' } });
      const cta = await screen.findByRole('button', { name: /No matches/ });
      expect(cta.textContent).toBe(`No matches. Ask ${DEFAULT_BRANDING.productName} about “churn by plan” →`);
      fireEvent.click(cta);
      expect(asked).toEqual(['churn by plan']);
      // The landing at "/" sends it.
      expect(push).toHaveBeenCalledWith('/');
      expect(screen.queryByRole('textbox', { name: 'Search conversations' })).toBeNull();
    } finally {
      sidebar.askQuery = () => {};
    }
  });

  it('reopens empty, on the recents, after asking', async () => {
    list = [row('a')];
    respond = (url) =>
      url.startsWith('/api/sessions?search=')
        ? Promise.resolve({ ok: true, json: async () => ({ sessions: [] }) } as Response)
        : undefined;
    await renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search conversations' }), { target: { value: 'zzz' } });
    fireEvent.click(await screen.findByRole('button', { name: /No matches/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const input = await screen.findByRole('textbox', { name: 'Search conversations' });
    expect((input as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: /No matches/ })).toBeNull();
    expect(await screen.findByText('Recent')).toBeTruthy();
  });

  it("doesn't offer to ask about text whose search hasn't answered yet", async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    respond = (url) =>
      url === '/api/sessions?search=zz'
        ? Promise.resolve({ ok: true, json: async () => ({ sessions: [] }) } as Response)
        : url.startsWith('/api/sessions?search=')
          ? new Promise<Response>(() => {})
          : undefined;
    render(<HistorySearchDialog open onOpenChange={() => {}} formatDate={() => 'Today'} onNavigate={() => {}} onAsk={() => {}} />);
    const input = screen.getByRole('textbox', { name: 'Search conversations' });
    fireEvent.change(input, { target: { value: 'zz' } });
    expect(await screen.findByRole('button', { name: /No matches/ }, { timeout: 1000 })).toBeTruthy();
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.queryByRole('button', { name: /No matches/ })).toBeNull();
    expect(screen.getByLabelText('Searching')).toBeTruthy();
  });

  it("says a failed search failed, rather than offering to ask", async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    respond = (url) =>
      url.startsWith('/api/sessions?search=') ? Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response) : undefined;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<HistorySearchDialog open onOpenChange={() => {}} formatDate={() => 'Today'} onNavigate={() => {}} onAsk={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search conversations' }), { target: { value: 'zz' } });
    expect((await screen.findByRole('alert', {}, { timeout: 1000 })).textContent).toBe("Couldn't load conversations. Try again.");
    expect(screen.queryByRole('button', { name: /No matches/ })).toBeNull();
    consoleError.mockRestore();
  });

  it("flags rows kept from the last search when the next one fails, without calling them Recent", async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    let failRecents = false;
    respond = (url) =>
      url === '/api/sessions?search=fo'
        ? Promise.resolve({ ok: true, json: async () => ({ sessions: [row('fo')] }) } as Response)
        : url === '/api/sessions?search=foo' || (url === '/api/sessions?limit=5' && failRecents)
          ? Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response)
          : undefined;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<HistorySearchDialog open onOpenChange={() => {}} formatDate={() => 'Today'} onNavigate={() => {}} onAsk={() => {}} />);
    const input = screen.getByRole('textbox', { name: 'Search conversations' });
    fireEvent.change(input, { target: { value: 'fo' } });
    await screen.findByText('Session fo', {}, { timeout: 1000 });
    fireEvent.change(input, { target: { value: 'foo' } });
    expect((await screen.findByRole('alert', {}, { timeout: 1000 })).textContent).toBe("Couldn't load conversations. Try again.");
    expect(screen.getByText('Session fo')).toBeTruthy();
    failRecents = true;
    fireEvent.change(input, { target: { value: '' } });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Session fo')).toBeTruthy();
    expect(screen.queryByText('Recent')).toBeNull();
    consoleError.mockRestore();
  });

  it('keeps the latest results when an earlier search answers last', async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    let answerFirst!: () => void;
    respond = (url) =>
      url === '/api/sessions?search=re'
        ? new Promise<Response>((resolve) => {
            answerFirst = () => resolve({ ok: true, json: async () => ({ sessions: [row('stale')] }) } as Response);
          })
        : url === '/api/sessions?search=rev'
          ? Promise.resolve({ ok: true, json: async () => ({ sessions: [row('fresh')] }) } as Response)
          : undefined;
    render(<HistorySearchDialog open onOpenChange={() => {}} formatDate={() => 'Today'} onNavigate={() => {}} onAsk={() => {}} />);
    const input = screen.getByRole('textbox', { name: 'Search conversations' });
    fireEvent.change(input, { target: { value: 're' } });
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
    fireEvent.change(input, { target: { value: 'rev' } });
    await screen.findByText('Session fresh', {}, { timeout: 1000 });
    await act(async () => { answerFirst(); });
    expect(screen.queryByText('Session stale')).toBeNull();
  });

  it('lists only the five most recent conversations before anything is typed', async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    list = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => row(id));
    render(<HistorySearchDialog open onOpenChange={() => {}} formatDate={() => 'Today'} onNavigate={() => {}} onAsk={() => {}} />);
    await act(async () => {});
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(
      ['a', 'b', 'c', 'd', 'e'].map((id) => `Session ${id}Today`),
    );
    // Asked of the server too, so a long history isn't loaded for five rows.
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual(['/api/sessions?limit=5']);
  });

  it("says when the panel's label filter narrows the search, and clears it", async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    const onClear = vi.fn();
    const props = {
      open: true,
      onOpenChange: () => {},
      formatDate: () => 'Today',
      onNavigate: () => {},
      onAsk: () => {},
    };
    const { rerender } = render(<HistorySearchDialog {...props} />);
    expect(screen.queryByText(/selected label/)).toBeNull();
    rerender(<HistorySearchDialog {...props} labelIds={['l1', 'l2']} onClearLabelFilter={onClear} />);
    expect(screen.getByText('Only conversations with all 2 selected labels')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(onClear).toHaveBeenCalledOnce();
  });

  it("doesn't offer to ask once the label filter is cleared, until the unfiltered search answers", async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    respond = (url) =>
      url === '/api/sessions?search=churn&labels=l1'
        ? Promise.resolve({ ok: true, json: async () => ({ sessions: [] }) } as Response)
        : url === '/api/sessions?search=churn'
          ? new Promise<Response>(() => {})
          : undefined;
    const props = { open: true, onOpenChange: () => {}, formatDate: () => 'Today', onNavigate: () => {}, onAsk: () => {} };
    const { rerender } = render(<HistorySearchDialog {...props} labelIds={['l1']} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search conversations' }), { target: { value: 'churn' } });
    expect(await screen.findByRole('button', { name: /No matches/ }, { timeout: 1000 })).toBeTruthy();
    rerender(<HistorySearchDialog {...props} labelIds={[]} />);
    expect(screen.queryByRole('button', { name: /No matches/ })).toBeNull();
    expect(screen.getByLabelText('Searching')).toBeTruthy();
  });

  it('shows skeleton result rows while the first list loads', async () => {
    const { HistorySearchDialog } = await import('./HistorySearchDialog');
    respond = (url) => (url.startsWith('/api/sessions') ? new Promise<Response>(() => {}) : undefined);
    render(<HistorySearchDialog open onOpenChange={() => {}} formatDate={() => 'Today'} onNavigate={() => {}} onAsk={() => {}} />);
    expect(screen.getByRole('status', { name: 'Loading conversations' })).toBeTruthy();
    expect(screen.queryByText('No conversations yet')).toBeNull();
  });
});
