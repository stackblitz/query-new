'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Dashboard, DashboardWidget, WidgetPosition } from '@/types';
import {
  applyPartialErrors,
  applyPrivateView,
  applyRefreshErrors,
  buildPartialErrors,
  buildPrivateView,
  buildRefreshErrors,
  isPrivateViewStale,
  widgetDataFingerprint,
  type PartialErrors,
  type PrivateView,
  type RefreshErrors,
} from '@/lib/dashboards/refresh-scope';

const AUTO_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

interface UseDashboardOptions {
  dashboardId: string;
}

export function useDashboard({ dashboardId }: UseDashboardOptions) {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [widgets, setWidgets] = useState<DashboardWidget[]>([]);
  const [isOwner, setIsOwner] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  // False until loaded, and for a viewer outside the dashboard's org, whose
  // refresh the server refuses: they see the saved snapshot only.
  const [canRefresh, setCanRefresh] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);
  // Why the last refresh didn't run (the org's warehouse limit, no usable connection, a server error); the widgets keep their stored rows.
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoRefreshRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const refreshInFlightRef = useRef(false);
  const initialRefreshDoneRef = useRef(false);
  const lastRefreshedAtRef = useRef<number | null>(null);
  // A public viewer's refresh with their own filters isn't saved server-side,
  // so its results live here, over the polled shared configs, and later
  // arg-less refreshes (auto-refresh, tab re-focus) reuse the same filters.
  const [privateView, setPrivateView] = useState<PrivateView | null>(null);
  // The widgets the last refresh refreshed only in part (a chart's grain or aggregate failed).
  const [partialErrors, setPartialErrors] = useState<PartialErrors>({});
  // The widgets the last shared refresh failed whole, which kept their stored rows.
  const [refreshErrors, setRefreshErrors] = useState<RefreshErrors>({});
  const privateFilterValuesRef = useRef<Record<string, unknown> | null>(null);

  /** The loaded widgets, or null when the load failed. */
  const fetchDashboard = useCallback(async (): Promise<DashboardWidget[] | null> => {
    try {
      const res = await fetch(`/api/dashboards/${dashboardId}`);
      if (!res.ok) throw new Error('Failed to load dashboard');
      const data = await res.json();
      setDashboard(data as Dashboard);
      setWidgets(data.widgets ?? []);
      setIsOwner(data.is_owner ?? false);
      setCanEdit(data.can_edit ?? data.is_owner ?? false);
      setCanRefresh(data.can_refresh ?? true);
      setError(null);
      return data.widgets ?? [];
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard');
      return null;
    } finally {
      setLoading(false);
    }
  }, [dashboardId]);

  useEffect(() => {
    fetchDashboard();
  }, [fetchDashboard]);

  // Poll for updates every 3s while dashboard is open
  // Fetches the full dashboard (including filter_definitions) + widgets
  useEffect(() => {
    pollRef.current = setInterval(async () => {
      try {
        const res = await fetch(`/api/dashboards/${dashboardId}`);
        if (res.ok) {
          const data = await res.json();
          setDashboard(data as Dashboard);
          setWidgets(data.widgets ?? []);
        }
      } catch {
        // ignore polling errors
      }
    }, 3000);

    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [dashboardId]);

  const updateWidgetPosition = useCallback(
    async (widgetId: string, position: WidgetPosition) => {
      // Optimistic update
      setWidgets((prev) =>
        prev.map((w) => (w.id === widgetId ? { ...w, position } : w)),
      );

      try {
        await fetch(`/api/dashboards/${dashboardId}/widgets/${widgetId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ position }),
        });
      } catch {
        // Revert on error
        fetchDashboard();
      }
    },
    [dashboardId, fetchDashboard],
  );

  const removeWidget = useCallback(
    async (widgetId: string) => {
      setWidgets((prev) => prev.filter((w) => w.id !== widgetId));

      try {
        await fetch(`/api/dashboards/${dashboardId}/widgets/${widgetId}`, {
          method: 'DELETE',
        });
      } catch {
        fetchDashboard();
      }
    },
    [dashboardId, fetchDashboard],
  );

  const updateDashboard = useCallback(
    async (updates: Partial<Pick<Dashboard, 'title' | 'description'>>) => {
      try {
        const res = await fetch(`/api/dashboards/${dashboardId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates),
        });
        if (res.ok) {
          const data = await res.json();
          setDashboard(data);
        }
      } catch {
        // ignore
      }
    },
    [dashboardId],
  );

  const reorderWidgets = useCallback(
    async (orderedIds: string[]) => {
      // Assign sequential sort_order based on the new order
      const updated = widgets.map((w) => {
        const newOrder = orderedIds.indexOf(w.id);
        return { ...w, sort_order: newOrder === -1 ? w.sort_order : newOrder };
      });

      // Optimistic update
      setWidgets(updated);

      try {
        // Persist all sort_orders so the poll doesn't revert
        await Promise.all(
          updated.map((w) =>
            fetch(`/api/dashboards/${dashboardId}/widgets/${w.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sort_order: w.sort_order }),
            }),
          ),
        );
      } catch {
        fetchDashboard();
      }
    },
    [dashboardId, widgets, fetchDashboard],
  );

  const refreshWidgets = useCallback(
    async (filterValues?: Record<string, unknown>) => {
      if (!canRefresh || refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      setRefreshing(true);
      let answered = false;
      try {
        const body: Record<string, unknown> = {};
        const effectiveFilterValues = filterValues ?? privateFilterValuesRef.current;
        if (effectiveFilterValues) {
          body.filter_values = effectiveFilterValues;
        }
        const res = await fetch(`/api/dashboards/${dashboardId}/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        answered = true;
        if (!res.ok) {
          if (res.status === 401) {
            // The session lapsed since load; the raw "Unauthorized" tells the viewer nothing to do.
            setRefreshNotice('Sign in again to refresh.');
          } else {
            // An unhandled server error comes back without a JSON body.
            const data = await res.json().catch(() => null);
            setRefreshNotice(typeof data?.error === 'string' ? data.error : 'The refresh failed.');
          }
        } else {
          setRefreshNotice(null);
          const data = await res.json();
          const fresh = await fetchDashboard();
          if (data.persisted === false) {
            privateFilterValuesRef.current = effectiveFilterValues;
            setPrivateView(buildPrivateView(data));
            // A private refresh writes no shared row, so its flags aren't tied to
            // one: keep them until the widget is edited, not dropped by anyone's
            // shared write. The private view replaces the shared rows, and flags
            // its own failures.
            setPartialErrors(buildPartialErrors(data));
            setRefreshErrors({});
          } else {
            // The rows as this refresh left them: a later poll that finds one
            // with a newer data_updated_at, or newer with different
            // data, means someone else's refresh rewrote it (not a move that only
            // bumped updated_at), so its flag goes.
            const baseline = Object.fromEntries(
              (fresh ?? []).map((w) => [
                w.id,
                { updatedAt: w.updated_at, dataUpdatedAt: w.data_updated_at, fingerprint: widgetDataFingerprint(w) },
              ]),
            );
            privateFilterValuesRef.current = null;
            setPrivateView(null);
            setPartialErrors(buildPartialErrors(data, baseline));
            setRefreshErrors(buildRefreshErrors(data, baseline));
          }
          const now = new Date();
          lastRefreshedAtRef.current = now.getTime();
          setLastRefreshedAt(now);
        }
      } catch (err) {
        // Guard for a future abort signal (none is passed today): a page leaving mid-refresh is not a failure to report.
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          // fetch rejects with a TypeError when the request never reaches the server. A TypeError
          // after a response came back is a bug in handling it (a malformed body), not the network.
          if (err instanceof TypeError && !answered) {
            setRefreshNotice("The refresh couldn't reach the server. Check your connection and try again.");
          } else {
            console.error('Dashboard refresh failed', err);
            setRefreshNotice('The refresh failed.');
          }
        }
      } finally {
        refreshInFlightRef.current = false;
        setRefreshing(false);
      }
    },
    [dashboardId, fetchDashboard, canRefresh],
  );

  // Refresh widget data on initial load once the dashboard has loaded with widgets.
  // Uses server-stored filter values (no explicit filter_values in the POST body).
  useEffect(() => {
    if (initialRefreshDoneRef.current) return;
    if (loading || !dashboard || widgets.length === 0) return;

    const hasRefreshableWidgets = widgets.some(
      (w) => w.query || w.data_source,
    );
    if (!hasRefreshableWidgets) return;

    initialRefreshDoneRef.current = true;
    refreshWidgets();
  }, [loading, dashboard, widgets, refreshWidgets]);

  // Auto-refresh widget data periodically, pausing when the tab is hidden.
  useEffect(() => {
    function startAutoRefresh() {
      if (autoRefreshRef.current) clearInterval(autoRefreshRef.current);
      autoRefreshRef.current = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        refreshWidgets();
      }, AUTO_REFRESH_INTERVAL_MS);
    }

    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') {
        // Only refresh on tab re-focus if data is older than the interval,
        // so re-opening the dashboard doesn't trigger costly refreshes repeatedly.
        const last = lastRefreshedAtRef.current;
        if (last === null || Date.now() - last >= AUTO_REFRESH_INTERVAL_MS) {
          refreshWidgets();
        }
        startAutoRefresh();
      }
    }

    startAutoRefresh();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (autoRefreshRef.current) clearInterval(autoRefreshRef.current);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refreshWidgets]);

  // The owner (or their agent) edited or added a widget since the private
  // refresh: re-run it with the viewer's filters rather than mix their view
  // with shared data. The arg-less call reuses privateFilterValuesRef.
  // The poll hands back a new array every 3s, so try each widget-version set
  // once: a refresh that keeps failing must not re-query Snowflake every poll.
  const staleAttemptRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isPrivateViewStale(widgets, privateView) || refreshInFlightRef.current) return;
    const versions = widgets.map((w) => `${w.id}@${w.updated_at}`).join('|');
    if (staleAttemptRef.current === versions) return;
    staleAttemptRef.current = versions;
    refreshWidgets();
  }, [widgets, privateView, refreshWidgets]);

  const visibleWidgets = useMemo(
    () => applyRefreshErrors(applyPartialErrors(applyPrivateView(widgets, privateView), partialErrors), refreshErrors),
    [widgets, privateView, partialErrors, refreshErrors],
  );

  return {
    dashboard,
    widgets: visibleWidgets,
    isOwner,
    canEdit,
    canRefresh,
    loading,
    error,
    updateWidgetPosition,
    removeWidget,
    reorderWidgets,
    updateDashboard,
    refreshWidgets,
    refreshing,
    hasPrivateView: privateView !== null,
    lastRefreshedAt,
    refreshNotice,
    refetchDashboard: fetchDashboard,
  };
}
