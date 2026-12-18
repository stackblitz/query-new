// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Dashboard } from '@/types';
import { RANGE_START_PARAM, RANGE_END_PARAM, RANGE_PRESET_KEY } from '@/lib/dashboards/time-range';
import { buildHashFragment, writePendingPrompt } from '@/lib/pending-prompt';

/**
 * A viewer who cannot refresh (another org's public dashboard) sees a snapshot:
 * the filter, time-range and refresh controls are off with an explanation, and
 * their handlers do nothing even if called. The page's children are stubbed to
 * capture the props it passes them.
 */

const state = vi.hoisted(() => ({
  canRefresh: true,
  canEdit: false,
  isMobile: false,
  refreshWidgets: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
  refetchDashboard: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
  grid: null as Record<string, unknown> | null,
  filterBar: null as Record<string, unknown> | null,
  picker: null as Record<string, unknown> | null,
  header: null as Record<string, unknown> | null,
  sidebar: null as Record<string, unknown> | null,
}));

const DASHBOARD = {
  id: 'd1',
  session_id: 's1',
  title: 'Revenue',
  layout_config: { columns: 12 },
  filter_definitions: [{ id: 'f1', label: 'Region', type: 'select', param_name: 'region', default_value: 'EU' }],
  filter_values: { region: 'EU' },
} as unknown as Dashboard;

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'd1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => router,
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => state.isMobile }));
vi.mock('@/hooks/useDashboardThumbnail', () => ({ useDashboardThumbnail: () => {} }));
vi.mock('@/hooks/useExportDashboardImage', () => ({ useExportDashboardImage: () => ({ exportImage: vi.fn(), exporting: false }) }));
vi.mock('@/hooks/useDashboard', () => ({
  useDashboard: () => ({
    dashboard: DASHBOARD,
    widgets: [],
    isOwner: false,
    canEdit: state.canEdit,
    canRefresh: state.canRefresh,
    loading: false,
    error: null,
    removeWidget: vi.fn(),
    updateWidgetPosition: vi.fn(),
    reorderWidgets: vi.fn(),
    updateDashboard: vi.fn(),
    refreshWidgets: state.refreshWidgets,
    refreshing: false,
    hasPrivateView: false,
    lastRefreshedAt: null,
    refetchDashboard: state.refetchDashboard,
  }),
}));
vi.mock('@/components/layout/AppShell', () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/dashboard/DashboardHeader', () => ({
  DashboardHeader: (props: Record<string, unknown>) => {
    state.header = props;
    return null;
  },
}));
vi.mock('@/components/dashboard/DashboardFilterBar', () => ({
  DashboardFilterBar: (props: Record<string, unknown>) => {
    state.filterBar = props;
    return null;
  },
}));
vi.mock('@/components/dashboard/TimeRangePicker', () => ({
  TimeRangePicker: (props: Record<string, unknown>) => {
    state.picker = props;
    return null;
  },
}));
vi.mock('@/components/dashboard/DashboardGrid', () => ({
  DashboardGrid: (props: Record<string, unknown>) => {
    state.grid = props;
    return null;
  },
}));
vi.mock('@/components/dashboard/DashboardChatSidebar', () => ({
  DashboardChatSidebar: (props: Record<string, unknown>) => {
    state.sidebar = props;
    return null;
  },
}));
vi.mock('@/components/dashboard/DashboardVersionHistory', () => ({ DashboardVersionHistory: () => null }));

const { default: DashboardViewPage } = await import('./page');

beforeEach(() => {
  state.refreshWidgets = vi.fn();
  state.refetchDashboard = vi.fn(async () => {});
  state.canEdit = false;
  state.isMobile = false;
  state.filterBar = state.picker = state.header = state.grid = state.sidebar = null;
  DASHBOARD.filter_values = SAVED_FILTER_VALUES;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const RANGE = { preset: 'custom', start: '2026-10-01', end: '2026-10-31' };
const SAVED_FILTER_VALUES = DASHBOARD.filter_values;

describe('dashboard page without refresh access', () => {
  it('keeps controls live and refreshing for a viewer who can refresh', () => {
    vi.useFakeTimers();
    state.canRefresh = true;
    render(<DashboardViewPage />);
    expect(state.picker?.disabled).toBe(false);
    expect(state.filterBar?.disabled).toBe(false);
    expect(state.header?.canRefresh).toBe(true);
    expect(screen.queryByText(/Snapshot only/)).toBeNull();

    (state.picker?.onChange as (r: unknown) => void)(RANGE);
    (state.filterBar?.onChange as (v: unknown) => void)({ region: 'US' });
    vi.advanceTimersByTime(500);
    expect(state.refreshWidgets).toHaveBeenCalled();
  });

  it('disables the controls and explains the snapshot', () => {
    state.canRefresh = false;
    render(<DashboardViewPage />);
    expect(state.picker?.disabled).toBe(true);
    expect(state.filterBar?.disabled).toBe(true);
    expect(state.header?.canRefresh).toBe(false);
    expect(screen.getByText(/Snapshot only/)).toBeTruthy();
  });

  describe('snapshot caption', () => {
    const FROZEN_NOW = new Date('2031-03-15T12:00:00Z');
    const caption = () => screen.getByText(/Snapshot only/).textContent ?? '';

    function renderSnapshot(filterValues: Record<string, unknown>) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(FROZEN_NOW);
      state.canRefresh = false;
      DASHBOARD.filter_values = filterValues;
      render(<DashboardViewPage />);
    }

    it('names no period when no range values are saved', () => {
      renderSnapshot({ region: 'EU' });
      expect(caption()).toContain('Snapshot only: showing the saved data. Refreshing');
      expect(caption()).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    });

    it('names no period when only one bound is saved', () => {
      renderSnapshot({ [RANGE_START_PARAM]: '2026-10-01' });
      expect(caption()).toContain('showing the saved data. Refreshing');
      expect(caption()).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    });

    it('names no period when a bound is not a string', () => {
      renderSnapshot({ [RANGE_START_PARAM]: '2026-10-01', [RANGE_END_PARAM]: 20261031 });
      expect(caption()).toContain('showing the saved data. Refreshing');
    });

    it.each(['', '   '])('names no period for blank saved bounds (%j)', (blank) => {
      renderSnapshot({ [RANGE_START_PARAM]: blank, [RANGE_END_PARAM]: '2026-10-31' });
      expect(caption()).toContain('showing the saved data. Refreshing');
    });

    it('names no computed period for a preset without saved bounds', () => {
      renderSnapshot({ [RANGE_PRESET_KEY]: '7d' });
      expect(caption()).toContain('showing the saved data. Refreshing');
      expect(caption()).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    });

    it('names the saved period when both bounds are saved', () => {
      renderSnapshot({ [RANGE_START_PARAM]: '2026-10-01', [RANGE_END_PARAM]: '2026-10-31', [RANGE_PRESET_KEY]: '7d' });
      expect(caption()).toContain('showing the saved data for 2026-10-01 → 2026-10-31. Refreshing');
    });
  });

  it('ignores filter and range changes that still reach the handlers', () => {
    vi.useFakeTimers();
    state.canRefresh = false;
    render(<DashboardViewPage />);
    (state.picker?.onChange as (r: unknown) => void)(RANGE);
    (state.filterBar?.onChange as (v: unknown) => void)({ region: 'US' });
    vi.advanceTimersByTime(1000);
    expect(state.refreshWidgets).not.toHaveBeenCalled();
    // the displayed range is still the saved one
    expect(state.picker?.range).not.toMatchObject({ start: RANGE.start });
  });
});

describe('dashboard page duplicate', () => {
  function duplicate(body: unknown, status = 201) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
    state.canRefresh = true;
    render(<DashboardViewPage />);
    void (state.header?.onDuplicate as () => Promise<void>)();
  }

  it('names each widget the copy left unbound instead of a plain success', async () => {
    duplicate({ id: 'd2', warnings: [{ widget: 'Foreign', kind: 'connection-unbound', detail: 'left unbound' }] });
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning.mock.calls[0][0]).toBe('Dashboard duplicated with 1 note(s): Foreign — left unbound');
    expect(toast.success).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledWith('/dashboard/d2');
  });

  it('confirms a copy that kept every widget bound', async () => {
    duplicate({ id: 'd2', warnings: [] });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Dashboard duplicated'));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledWith('/dashboard/d2');
  });

  it('reports a failed duplicate and stays on the dashboard', async () => {
    duplicate({ error: 'Forbidden' }, 403);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not duplicate dashboard'));
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });
});

// A widget rebound to a connection is reread, then refreshed so it runs there.
describe('dashboard page rebind', () => {
  it('rereads the dashboard and refreshes with the current filters after a rebind', async () => {
    state.canEdit = true;
    state.canRefresh = true;
    render(<DashboardViewPage />);
    await (state.grid?.onWidgetRebound as (id: string) => Promise<void>)('w1');
    expect(state.refetchDashboard).toHaveBeenCalled();
    expect(state.refreshWidgets).toHaveBeenCalledWith(SAVED_FILTER_VALUES);
    expect(state.refetchDashboard.mock.invocationCallOrder[0]).toBeLessThan(state.refreshWidgets.mock.invocationCallOrder[0]);
  });

  it('offers no rebind to a viewer', () => {
    state.canEdit = false;
    render(<DashboardViewPage />);
    expect(state.grid?.onWidgetRebound).toBeUndefined();
  });
});

// The home page's Sources picks reach the dashboard chat with its question.
describe('dashboard page pending prompt', () => {
  afterEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  function openWith(pending: Record<string, unknown>) {
    const nonce = writePendingPrompt({ prompt: 'Churn by plan', mode: 'dashboard', ...pending });
    window.history.replaceState(null, '', `/dashboard/d1${buildHashFragment(nonce!)}`);
    state.canEdit = true;
    state.canRefresh = true;
    render(<DashboardViewPage />);
  }

  it('hands the picks to the chat with the prompt', async () => {
    openWith({ connectionIds: ['finance'] });
    await waitFor(() => expect(state.sidebar?.initialPrompt).toBe('Churn by plan'));
    expect(state.sidebar?.initialConnectionIds).toEqual(['finance']);
  });

  it('hands none without picks', async () => {
    openWith({});
    await waitFor(() => expect(state.sidebar?.initialPrompt).toBe('Churn by plan'));
    expect(state.sidebar?.initialConnectionIds).toEqual([]);
  });

  // Below `md` the chat starts closed, and only the chat sends the prompt.
  describe('below md', () => {
    beforeEach(() => { state.isMobile = true; });

    it('keeps the chat closed without a pending prompt', () => {
      state.canEdit = true;
      render(<DashboardViewPage />);
      expect(state.sidebar).toBeNull();
      expect(state.header?.chatOpen).toBe(false);
    });

    it('opens the chat so it sends the prompt', async () => {
      openWith({});
      await waitFor(() => expect(state.sidebar?.initialPrompt).toBe('Churn by plan'));
      expect(state.header?.chatOpen).toBe(true);
    });

    it('keeps the chat open once the prompt is sent', async () => {
      openWith({});
      await waitFor(() => expect(state.sidebar?.initialPrompt).toBe('Churn by plan'));
      act(() => (state.sidebar?.onInitialPromptConsumed as () => void)());
      expect(state.sidebar?.initialPrompt).toBeUndefined();
      expect(state.header?.chatOpen).toBe(true);
    });

    // Guards the read-once hand-off, not the pin.
    it('does not hand the prompt over again after a reload', async () => {
      openWith({});
      await waitFor(() => expect(state.sidebar?.initialPrompt).toBe('Churn by plan'));
      cleanup();
      state.sidebar = null;
      render(<DashboardViewPage />);
      expect(state.sidebar).toBeNull();
      expect(state.header?.chatOpen).toBe(false);
    });
  });
});
