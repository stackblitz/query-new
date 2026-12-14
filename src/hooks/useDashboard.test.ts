// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useDashboard } from './useDashboard';
import { widgetDefinitionKey } from '@/lib/dashboards/refresh-scope';

/**
 * A viewer outside the dashboard's org gets can_refresh false: the refresh
 * route would 404 them, so the hook must not post one (initial load, the
 * header button or a filter change) and must not report a refresh that never ran.
 */

const WIDGET = { id: 'w1', dashboard_id: 'd1', query: 'SELECT 1', data_source: null, updated_at: '2026-11-30T00:00:00.000Z', sort_order: 0 };

let refreshPosts = 0;
/** The widget row the dashboard GET (load and poll) answers. */
let polledWidget: { id: string; updated_at: string; config?: unknown; [k: string]: unknown } = WIDGET;
/** What the next refresh POSTs answer (or throw), in order; then a plain success. */
let refreshAnswers: (Response | Error)[] = [];

function stubFetch(canRefresh: boolean) {
  refreshPosts = 0;
  refreshAnswers = [];
  polledWidget = WIDGET;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/refresh') && init?.method === 'POST') {
        refreshPosts++;
        const next = refreshAnswers.shift() ?? new Response(JSON.stringify({ results: [], persisted: true }), { status: 200 });
        if (!(next instanceof Response)) throw next;
        // Mirror the server's saveConfig (refresh.ts): a persisted result that
        // wrote a new config bumps the widget row's updated_at, and its
        // data_updated_at on a row that has one unless it failed in part.
        const body = await next.clone().json().catch(() => null);
        if (body?.persisted) {
          for (const r of body.results ?? []) {
            if (r.widget_id === polledWidget.id && r.config !== undefined) {
              const bumped = new Date(Date.parse(polledWidget.updated_at) + 1000).toISOString();
              polledWidget = { ...polledWidget, config: r.config, updated_at: bumped, ...('data_updated_at' in polledWidget && !r.partial_error && { data_updated_at: bumped }) };
            }
          }
        }
        return next;
      }
      // Mirror the widget PATCH (a move or reorder): it bumps updated_at only.
      if (url.endsWith(`/widgets/${polledWidget.id}`) && init?.method === 'PATCH') {
        const bumped = new Date(Date.parse(polledWidget.updated_at) + 1000).toISOString();
        polledWidget = { ...polledWidget, ...JSON.parse(String(init.body)), updated_at: bumped };
        return new Response(JSON.stringify(polledWidget), { status: 200 });
      }
      return new Response(
        JSON.stringify({ id: 'd1', widgets: [polledWidget], is_owner: false, can_edit: false, can_refresh: canRefresh }),
        { status: 200 },
      );
    }),
  );
}

beforeEach(() => vi.useRealTimers());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useDashboard canRefresh', () => {
  it('refreshes on load and on request for a same-org viewer who cannot edit', async () => {
    stubFetch(true);
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(refreshPosts).toBe(1));
    expect(result.current.canRefresh).toBe(true);
    expect(result.current.canEdit).toBe(false);

    await waitFor(() => expect(result.current.refreshing).toBe(false));
    await act(async () => {
      await result.current.refreshWidgets({ region: 'US' });
    });
    expect(refreshPosts).toBe(2);
    expect(result.current.lastRefreshedAt).not.toBeNull();
  });

  it('never posts a refresh for a snapshot-only viewer', async () => {
    stubFetch(false);
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets).toHaveLength(1));
    expect(result.current.canRefresh).toBe(false);

    await act(async () => {
      await result.current.refreshWidgets({ region: 'US' });
      await result.current.refreshWidgets();
    });
    expect(refreshPosts).toBe(0);
    expect(result.current.lastRefreshedAt).toBeNull();
    expect(result.current.refreshing).toBe(false);
  });
});

// A chart's failing aggregate or grain keeps its previous figure, flagged.
describe("useDashboard and a widget's partial_error", () => {
  const version = widgetDefinitionKey({ type: undefined as never, query: WIDGET.query, queryParams: undefined, dataSource: WIDGET.data_source, config: undefined });
  const answer = (results: object[], persisted: boolean) =>
    new Response(JSON.stringify({ results, persisted, widget_versions: { w1: version } }), { status: 200 });

  it.each([
    ['a shared', true],
    ['a private', false],
  ])('flags the widget after %s refresh until a refresh succeeds whole', async (_, persisted) => {
    stubFetch(true);
    refreshAnswers = [answer([{ widget_id: 'w1', partial_error: 'aggregate: boom' }], persisted), answer([{ widget_id: 'w1' }], persisted)];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.partial_error).toBe('aggregate: boom'));

    await waitFor(() => expect(result.current.refreshing).toBe(false));
    await act(async () => {
      await result.current.refreshWidgets();
    });
    expect(result.current.widgets[0].partial_error).toBeUndefined();
  });
});

// A widget whose query fails on a shared refresh keeps its stored rows, flagged.
describe("useDashboard and a widget a shared refresh failed", () => {
  const version = widgetDefinitionKey({ type: undefined as never, query: WIDGET.query, queryParams: undefined, dataSource: WIDGET.data_source, config: undefined });
  const answer = (results: object[], persisted: boolean) =>
    new Response(JSON.stringify({ results, persisted, widget_versions: { w1: version } }), { status: 200 });

  async function afterFailedSharedRefresh() {
    stubFetch(true);
    refreshAnswers = [answer([{ widget_id: 'w1', error: 'The query failed. Someone who can edit it can see why.' }], true)];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.stale_error).toBe('The query failed. Someone who can edit it can see why.'));
    expect(result.current.widgets[0].refresh_error).toBeUndefined();
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    return result;
  }

  it('flags the widget until the next refresh succeeds', async () => {
    const result = await afterFailedSharedRefresh();
    refreshAnswers = [answer([{ widget_id: 'w1', config: { label: 'n', value: 2 } }], true)];
    await act(async () => {
      await result.current.refreshWidgets();
    });
    expect(result.current.widgets[0].stale_error).toBeUndefined();
  });

  it('keeps the flag through a refresh the warehouse limit refused, which ran nothing', async () => {
    const result = await afterFailedSharedRefresh();
    refreshAnswers = [new Response(JSON.stringify({ error: 'limit', warehouse_limit: true }), { status: 429 })];
    await act(async () => {
      await result.current.refreshWidgets();
    });
    expect(result.current.widgets[0].stale_error).toBe('The query failed. Someone who can edit it can see why.');
  });

  it('drops the flag once a private refresh replaces the shared rows', async () => {
    const result = await afterFailedSharedRefresh();
    refreshAnswers = [answer([{ widget_id: 'w1', config: { label: 'n', value: 2 } }], false)];
    await act(async () => {
      await result.current.refreshWidgets({ region: 'US' });
    });
    expect(result.current.widgets[0].stale_error).toBeUndefined();
  });

  // The widget's definition is unchanged here (no fresh config), so only the reset clears the shared flag.
  it('drops the flag once a private refresh runs, even one that failed too', async () => {
    const result = await afterFailedSharedRefresh();
    refreshAnswers = [answer([{ widget_id: 'w1', error: 'boom' }], false)];
    await act(async () => {
      await result.current.refreshWidgets({ region: 'US' });
    });
    expect(result.current.widgets[0].refresh_error).toBe('boom');
    expect(result.current.widgets[0].stale_error).toBeUndefined();
  });

  it("leaves a private refresh's error to the private view's flag", async () => {
    stubFetch(true);
    refreshAnswers = [answer([{ widget_id: 'w1', error: 'boom' }], false)];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.refresh_error).toBe('boom'));
    expect(result.current.widgets[0].stale_error).toBeUndefined();
  });
});

// Errors aren't stored on the row, so another viewer's refresh shows
// only as a newer updated_at carrying different data.
describe("useDashboard and another viewer's refresh", () => {
  // A kpi widget whose figure (config.value) is its data: a refresh rewrites it
  // without changing the definition key, so a newer row with a different value
  // is another viewer's write, while a move keeps it.
  const WIDGET_KPI = { ...WIDGET, type: 'kpi', config: { label: 'n', value: 1 } };
  const version = widgetDefinitionKey({ type: 'kpi', query: WIDGET.query, queryParams: undefined, dataSource: WIDGET.data_source, config: { label: 'n', value: 1 } });
  const answer = (results: object[]) =>
    new Response(JSON.stringify({ results, persisted: true, widget_versions: { w1: version } }), { status: 200 });

  it.each([
    // A whole failure writes nothing: this refresh leaves the stored row untouched.
    { field: 'stale_error', result: { error: 'The query failed. Someone who can edit it can see why.' } },
    // A partial failure writes the row (bumping its updated_at): the baseline is that bumped row.
    { field: 'partial_error', result: { config: { label: 'n', value: 2 }, partial_error: 'aggregate: boom' } },
  ] as const)('drops $field once a newer row with different data replaces what this refresh left', async ({ field, result: failure }) => {
    stubFetch(true);
    polledWidget = WIDGET_KPI;
    refreshAnswers = [answer([{ widget_id: 'w1', ...failure }])];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.[field]).toBeDefined());
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    // The tab's own refetch sees the row exactly as its refresh left it: flag stays,
    // even for the partial failure whose own write bumped updated_at.
    await act(async () => {
      await result.current.refetchDashboard();
    });
    expect(result.current.widgets[0][field]).toBeDefined();

    // Another viewer's refresh wrote a newer row with different data: flag drops.
    polledWidget = { ...WIDGET_KPI, updated_at: '2026-11-30T01:00:00.000Z', config: { label: 'n', value: 99 } };
    await act(async () => {
      await result.current.refetchDashboard();
    });
    expect(result.current.widgets[0][field]).toBeUndefined();
    expect(refreshPosts).toBe(1);
  });
});

// Another viewer's refresh that returns the same rows changes no
// data, only the row's data_updated_at; a reorder bumps only its updated_at.
describe("useDashboard and another viewer's refresh that returns the same rows", () => {
  const WIDGET_KPI = { ...WIDGET, type: 'kpi', config: { label: 'n', value: 1 }, data_updated_at: '2026-11-29T00:00:00.000Z' };
  const version = widgetDefinitionKey({ type: 'kpi', query: WIDGET.query, queryParams: undefined, dataSource: WIDGET.data_source, config: { label: 'n', value: 1 } });
  const answer = (results: object[]) =>
    new Response(JSON.stringify({ results, persisted: true, widget_versions: { w1: version } }), { status: 200 });

  it.each([
    { field: 'stale_error', result: { error: 'The query failed. Someone who can edit it can see why.' } },
    // A partial write leaves data_updated_at: the baseline is that row as it is.
    { field: 'partial_error', result: { config: { label: 'n', value: 2 }, partial_error: 'aggregate: boom' } },
  ] as const)('keeps $field through a reorder and drops it once that refresh lands', async ({ field, result: failure }) => {
    stubFetch(true);
    polledWidget = WIDGET_KPI;
    refreshAnswers = [answer([{ widget_id: 'w1', ...failure }])];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.[field]).toBeDefined());
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    const before = polledWidget.updated_at;
    await act(async () => {
      await result.current.reorderWidgets(['w1']);
      await result.current.refetchDashboard();
    });
    expect(polledWidget.updated_at > before).toBe(true);
    expect(result.current.widgets[0][field]).toBeDefined();

    // Another viewer's complete refresh: same rows (config unchanged), newer data_updated_at.
    const later = '2026-11-30T03:00:00.000Z';
    polledWidget = { ...polledWidget, updated_at: later, data_updated_at: later };
    await act(async () => {
      await result.current.refetchDashboard();
    });
    expect(result.current.widgets[0][field]).toBeUndefined();
    expect(refreshPosts).toBe(1);
  });

  it("keeps partial_error through another viewer's partial refresh that returns the same rows", async () => {
    stubFetch(true);
    polledWidget = WIDGET_KPI;
    refreshAnswers = [answer([{ widget_id: 'w1', config: { label: 'n', value: 2 }, partial_error: 'aggregate: boom' }])];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.partial_error).toBeDefined());
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(polledWidget.data_updated_at).toBe(WIDGET_KPI.data_updated_at);

    // The same failure for another viewer: same rows, a newer updated_at, data_updated_at left as it was.
    polledWidget = { ...polledWidget, updated_at: '2026-11-30T03:00:00.000Z' };
    await act(async () => {
      await result.current.refetchDashboard();
    });
    expect(result.current.widgets[0].partial_error).toBeDefined();
  });
});

// A private refresh writes no shared row, so another viewer's write must not drop its flags.
describe("useDashboard and a private refresh's partial_error", () => {
  const WIDGET_KPI = { ...WIDGET, type: 'kpi', config: { label: 'n', value: 1 } };
  const version = widgetDefinitionKey({ type: 'kpi', query: WIDGET.query, queryParams: undefined, dataSource: WIDGET.data_source, config: { label: 'n', value: 1 } });

  it("keeps the flag when another viewer's newer shared write lands", async () => {
    stubFetch(true);
    polledWidget = WIDGET_KPI;
    // persisted: false — the viewer's own filtered refresh, failing in part; it writes no shared row.
    refreshAnswers = [
      new Response(
        JSON.stringify({ results: [{ widget_id: 'w1', config: { label: 'n', value: 7 }, partial_error: 'aggregate: boom' }], persisted: false, widget_versions: { w1: version } }),
        { status: 200 },
      ),
    ];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.widgets[0]?.partial_error).toBe('aggregate: boom'));
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    // Another viewer's shared refresh bumps the row with different data; our private partial still failed.
    polledWidget = { ...WIDGET_KPI, updated_at: '2026-11-30T02:00:00.000Z', config: { label: 'n', value: 99 } };
    await act(async () => {
      await result.current.refetchDashboard();
    });
    expect(result.current.widgets[0].partial_error).toBe('aggregate: boom');
  });
});

describe('useDashboard over a warehouse limit', () => {
  it("keeps the stored widgets and shows the limit's notice until a refresh runs again", async () => {
    stubFetch(true);
    const message = 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.';
    refreshAnswers = [new Response(JSON.stringify({ error: message, warehouse_limit: true }), { status: 429 })];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.refreshNotice).toBe(message));
    expect(result.current.widgets).toEqual([WIDGET]);
    expect(result.current.lastRefreshedAt).toBeNull();

    await waitFor(() => expect(result.current.refreshing).toBe(false));
    await act(async () => {
      await result.current.refreshWidgets();
    });
    expect(result.current.refreshNotice).toBeNull();
    expect(result.current.lastRefreshedAt).not.toBeNull();
  });
});

// A refresh the route refused or failed whole keeps the stored rows, with a notice.
describe('useDashboard and a refresh that fails whole', () => {
  it.each([
    ['a 400 with its error', new Response(JSON.stringify({ error: 'No connection these widgets run on can be used.' }), { status: 400 }), 'No connection these widgets run on can be used.'],
    ['a 500 with its error', new Response(JSON.stringify({ error: 'boom' }), { status: 500 }), 'boom'],
    ['a 500 without a JSON body', new Response('Internal Server Error', { status: 500 }), 'The refresh failed.'],
    ['a 401 after the session lapsed', new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }), 'Sign in again to refresh.'],
    // Offline or a reset connection never reaches the route.
    ['a request that fails on the network', new TypeError('Failed to fetch'), "The refresh couldn't reach the server. Check your connection and try again."],
  ])('shows a notice for %s and keeps the stored widgets until a refresh runs again', async (_, failure, notice) => {
    stubFetch(true);
    refreshAnswers = [failure];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.refreshNotice).toBe(notice));
    expect(result.current.widgets).toEqual([WIDGET]);
    expect(result.current.lastRefreshedAt).toBeNull();

    await waitFor(() => expect(result.current.refreshing).toBe(false));
    await act(async () => {
      await result.current.refreshWidgets();
    });
    expect(result.current.refreshNotice).toBeNull();
    expect(result.current.lastRefreshedAt).not.toBeNull();
  });

  // A 200 the route didn't write (a captive portal's page) or a result the hook can't read is no network failure.
  it.each([
    ['a 200 whose body is not JSON', new Response('<html>Sign in to the network</html>', { status: 200 })],
    // No results or widget_versions: buildPrivateView throws a TypeError, which must not read as the network.
    ['a 200 the hook throws on building the view from', new Response(JSON.stringify({ persisted: false }), { status: 200 })],
  ])('shows the generic notice and logs for %s', async (_, answer) => {
    stubFetch(true);
    refreshAnswers = [answer];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(result.current.refreshNotice).toBe('The refresh failed.'));
    expect(logged).toHaveBeenCalledOnce();
    expect(result.current.widgets).toEqual([WIDGET]);
    expect(result.current.lastRefreshedAt).toBeNull();
    logged.mockRestore();
  });

  it('shows no notice for an aborted request', async () => {
    stubFetch(true);
    refreshAnswers = [new DOMException('The user aborted a request.', 'AbortError')];
    const { result } = renderHook(() => useDashboard({ dashboardId: 'd1' }));
    await waitFor(() => expect(refreshPosts).toBe(1));
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.refreshNotice).toBeNull();
    expect(result.current.widgets).toEqual([WIDGET]);
  });
});
