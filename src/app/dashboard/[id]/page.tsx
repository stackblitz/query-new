'use client';

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useParams, useSearchParams, useRouter } from 'next/navigation';
import { useDashboard } from '@/hooks/useDashboard';
import { useDashboardThumbnail } from '@/hooks/useDashboardThumbnail';
import { useExportDashboardImage } from '@/hooks/useExportDashboardImage';
import { DashboardHeader } from '@/components/dashboard/DashboardHeader';
import { DashboardFilterBar } from '@/components/dashboard/DashboardFilterBar';
import { TimeRangePicker } from '@/components/dashboard/TimeRangePicker';
import { readRange, writeRange, RANGE_START_PARAM, RANGE_END_PARAM, type ResolvedRange } from '@/lib/dashboards/time-range';
import type { ChartConfig, DashboardTimeRange } from '@/types';
import { DashboardGrid } from '@/components/dashboard/DashboardGrid';
import { DashboardChatSidebar } from '@/components/dashboard/DashboardChatSidebar';
import { DashboardVersionHistory } from '@/components/dashboard/DashboardVersionHistory';
import { toastWidgetWarnings } from '@/components/dashboard/widget-warnings';
import { AppShell } from '@/components/layout/AppShell';
import { useIsMobile } from '@/hooks/useIsMobile';
import { toast } from 'sonner';
import { parseHashFragment, readPendingPrompt } from '@/lib/pending-prompt';

export default function DashboardViewPage() {
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const dashboardId = params.id;

  const isMobile = useIsMobile();
  const chatParam = searchParams.get('chat');
  // Derived rather than an effect that corrects state after mount: on a phone
  // the chat panel is a full-screen overlay, so defaulting it open would hide
  // the dashboard the user just navigated to. `null` means "nobody has touched
  // the toggle yet", so the default tracks the viewport; the first toggle pins
  // it to the user's choice.
  const [chatOpenOverride, setChatOpenOverride] = useState<boolean | null>(null);
  const chatOpen = chatOpenOverride ?? (chatParam !== 'collapsed' && !isMobile);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Set by the header's Certify button; the chat sidebar starts the review and clears it.
  const [certifyRequested, setCertifyRequested] = useState(false);
  const handleCertifyRequestConsumed = useCallback(() => setCertifyRequested(false), []);
  const [chatBusy, setChatBusy] = useState(false);

  // Read pending prompt from localStorage (set by landing page routing)
  const [initialPrompt, setInitialPrompt] = useState<string | null>(null);
  const [initialNotifyOnComplete, setInitialNotifyOnComplete] = useState(false);
  const [initialConnectionIds, setInitialConnectionIds] = useState<string[]>([]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const nonce = parseHashFragment(window.location.hash);
    if (!nonce) return;
    const data = readPendingPrompt(nonce);
    if (data && data.mode === 'dashboard') {
      // Only the chat sidebar sends the prompt, and below `md` the chat starts
      // closed, so open it or the run never starts. Pinned rather than derived
      // from initialPrompt, which clears once sent and would close it mid-run.
      setChatOpenOverride(true);
      setInitialPrompt(data.prompt);
      setInitialNotifyOnComplete(data.notifyOnComplete === true);
      if (Array.isArray(data.connectionIds)) {
        setInitialConnectionIds(data.connectionIds.filter((id): id is string => typeof id === 'string'));
      }
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  const handleInitialPromptConsumed = useCallback(() => {
    setInitialPrompt(null);
  }, []);

  const toggleChat = useCallback(() => {
    const next = !chatOpen;
    setChatOpenOverride(next);
    const url = new URL(window.location.href);
    if (next) {
      url.searchParams.delete('chat');
    } else {
      url.searchParams.set('chat', 'collapsed');
    }
    router.replace(url.pathname + url.search, { scroll: false });
  }, [chatOpen, router]);

  // The review runs in the chat sidebar, so open it first.
  const handleRequestCertification = useCallback(() => {
    if (!chatOpen) toggleChat();
    setCertifyRequested(true);
  }, [chatOpen, toggleChat]);

  const {
    dashboard,
    widgets,
    isOwner,
    canEdit,
    canRefresh,
    loading,
    error,
    removeWidget,
    updateWidgetPosition,
    reorderWidgets,
    updateDashboard,
    refreshWidgets,
    refreshing,
    hasPrivateView,
    lastRefreshedAt,
    refreshNotice,
    refetchDashboard,
  } = useDashboard({ dashboardId });

  // Changes when the dashboard's content does (edits outside the chat included),
  // so a pending Certify gets re-checked. Built from versions, not identity:
  // the 3s poll hands back new objects every time.
  const dashboardRevision = [
    dashboard?.updated_at,
    dashboard?.certified_at,
    ...widgets.map((w) => `${w.id}@${w.updated_at}`),
  ].join('|');

  const widgetsRef = useRef(widgets);
  const isOwnerRef = useRef(isOwner);
  const initialPromptRef = useRef(initialPrompt);
  useEffect(() => { widgetsRef.current = widgets; }, [widgets]);
  useEffect(() => { isOwnerRef.current = isOwner; }, [isOwner]);
  useEffect(() => { initialPromptRef.current = initialPrompt; }, [initialPrompt]);

  useEffect(() => {
    return () => {
      if (isOwnerRef.current && widgetsRef.current.length === 0 && !initialPromptRef.current) {
        fetch(`/api/dashboards/${dashboardId}?if_empty=true`, {
          method: 'DELETE',
          keepalive: true,
        }).catch(() => {});
      }
    };
  }, [dashboardId]);

  const [localFilterValues, setLocalFilterValues] = useState<Record<string, unknown> | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Initialize local filter values from dashboard when it loads or filters change via agent
  useEffect(() => {
    if (dashboard?.filter_values && !localFilterValues) {
      setLocalFilterValues(dashboard.filter_values);
    }
    // Also sync when the agent adds new filter definitions (new keys appear)
    if (dashboard?.filter_values && localFilterValues) {
      const serverKeys = Object.keys(dashboard.filter_values);
      const localKeys = Object.keys(localFilterValues);
      if (serverKeys.some((k) => !localKeys.includes(k))) {
        setLocalFilterValues({ ...localFilterValues, ...dashboard.filter_values });
      }
    }
  }, [dashboard?.filter_values, dashboard?.filter_definitions]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resizable sidebar
  const [sidebarWidth, setSidebarWidth] = useState(380);
  const isDragging = useRef(false);
  const startX = useRef(0);
  const startWidth = useRef(380);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      // Dragging left edge: moving left increases width, moving right decreases
      const delta = startX.current - e.clientX;
      const newWidth = Math.min(800, Math.max(280, startWidth.current + delta));
      setSidebarWidth(newWidth);
    };

    const handleMouseUp = () => {
      if (isDragging.current) {
        isDragging.current = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    isDragging.current = true;
    startX.current = e.clientX;
    startWidth.current = sidebarWidth;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  }, [sidebarWidth]);

  const handleFilterChange = useCallback(
    (newValues: Record<string, unknown>) => {
      if (!canRefresh) return;
      setLocalFilterValues(newValues);

      if (debounceRef.current) clearTimeout(debounceRef.current);

      debounceRef.current = setTimeout(() => {
        refreshWidgets(newValues);
      }, 500);
    },
    [canRefresh, refreshWidgets],
  );

  const activeRange = readRange(localFilterValues ?? dashboard?.filter_values);
  // readRange falls back to a preset resolved against the viewer's clock when no
  // bounds are saved, so only explicitly saved bounds may label the snapshot's period.
  const savedStart = dashboard?.filter_values?.[RANGE_START_PARAM];
  const savedEnd = dashboard?.filter_values?.[RANGE_END_PARAM];
  const savedPeriod =
    typeof savedStart === 'string' && savedStart.trim() && typeof savedEnd === 'string' && savedEnd.trim()
      ? ` for ${savedStart} → ${savedEnd}`
      : '';

  // A widget that pins its own range persists it in its config, then refreshes so
  // only that widget's SQL re-binds.
  const handleWidgetTimeRangeChange = useCallback(
    async (widgetId: string, range: DashboardTimeRange) => {
      const widget = widgets.find((w) => w.id === widgetId);
      if (!canRefresh || !widget) return;
      const nextConfig = { ...(widget.config as ChartConfig), timeRange: range };
      await fetch(`/api/dashboards/${dashboardId}/widgets/${widgetId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: nextConfig }),
      });
      await refetchDashboard();
      refreshWidgets(localFilterValues ?? dashboard?.filter_values ?? {});
    },
    [dashboardId, widgets, canRefresh, refetchDashboard, refreshWidgets, localFilterValues, dashboard?.filter_values],
  );

  // A rebound widget is reread for its new connection, then refreshed so it runs there.
  const handleWidgetRebound = useCallback(async () => {
    await refetchDashboard();
    refreshWidgets(localFilterValues ?? dashboard?.filter_values ?? {});
  }, [refetchDashboard, refreshWidgets, localFilterValues, dashboard?.filter_values]);

  // Range changes re-run every widget's SQL, so refresh immediately rather than
  // on the filter bar's keystroke debounce.
  const handleRangeChange = useCallback(
    (range: ResolvedRange) => {
      if (!canRefresh) return;
      const newValues = writeRange(localFilterValues ?? dashboard?.filter_values, range);
      setLocalFilterValues(newValues);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      refreshWidgets(newValues);
    },
    [canRefresh, dashboard?.filter_values, localFilterValues, refreshWidgets],
  );

  const gridRef = useRef<HTMLDivElement>(null);
  const exportRef = useRef<HTMLDivElement>(null);
  const { exportImage, exporting } = useExportDashboardImage();

  const handleExport = useCallback(() => {
    if (!dashboard) return;
    exportImage({ ref: exportRef, title: dashboard.title });
  }, [dashboard, exportImage]);

  const [duplicating, setDuplicating] = useState(false);
  const handleDuplicate = useCallback(async () => {
    if (duplicating) return;
    setDuplicating(true);
    try {
      const res = await fetch(`/api/dashboards/${dashboardId}/duplicate`, { method: 'POST' });
      if (!res.ok) throw new Error('Duplicate failed');
      const copy = await res.json();
      if (!toastWidgetWarnings('Dashboard duplicated', copy.warnings)) toast.success('Dashboard duplicated');
      router.push(`/dashboard/${copy.id}`);
    } catch {
      toast.error('Could not duplicate dashboard');
      setDuplicating(false);
    }
  }, [duplicating, dashboardId, router]);

  const depsKey = useMemo(() => {
    return (
      widgets.length +
      ':' +
      widgets
        .map((w) => `${w.id}@${w.position.x},${w.position.y}x${w.position.w}h${w.position.h}`)
        .join('|')
    );
  }, [widgets]);

  // The thumbnail is a single shared field on the dashboard — whatever any
  // viewer captures is what everyone sees in the dashboard list. Below `md` the
  // grid is one tall column, so a phone would overwrite the shared thumbnail
  // with a top-cropped shot of roughly one widget. Never capture from a phone,
  // nor while a viewer is looking at their own filter selection: that view is
  // private to them, and the thumbnail is not.
  useDashboardThumbnail({
    ref: gridRef,
    dashboardId,
    enabled: widgets.length > 0 && !refreshing && !isMobile && !hasPrivateView,
    depsKey,
  });

  const togglePublic = useCallback(async () => {
    if (!dashboard) return;
    try {
      const res = await fetch(`/api/dashboards/${dashboardId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_public: !dashboard.is_public }),
      });
      if (res.ok) {
        refetchDashboard();
      }
    } catch {
      // ignore
    }
  }, [dashboard, dashboardId, refetchDashboard]);

  const toggleOrgCanEdit = useCallback(async () => {
    if (!dashboard) return;
    try {
      const res = await fetch(`/api/dashboards/${dashboardId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ org_can_edit: !dashboard.org_can_edit }),
      });
      if (res.ok) {
        refetchDashboard();
      } else {
        toast.error('Could not change sharing');
      }
    } catch {
      toast.error('Could not change sharing');
    }
  }, [dashboard, dashboardId, refetchDashboard]);

  if (loading) {
    return (
      <AppShell>
        <div className="flex-1 flex items-center justify-center">
          <p className="text-muted-foreground">Loading dashboard...</p>
        </div>
      </AppShell>
    );
  }

  if (error || !dashboard) {
    return (
      <AppShell>
        <div className="flex-1 flex items-center justify-center">
          <p className="text-destructive">{error ?? 'Dashboard not found'}</p>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <div ref={exportRef} className="flex flex-col flex-1 min-h-0">
        <DashboardHeader
          dashboard={dashboard}
          isOwner={isOwner}
          canEdit={canEdit}
          onTitleChange={(title) => updateDashboard({ title })}
          onRefresh={() => refreshWidgets(localFilterValues ?? dashboard?.filter_values ?? {})}
          canRefresh={canRefresh}
          refreshing={refreshing}
          lastRefreshedAt={lastRefreshedAt}
          onTogglePublic={togglePublic}
          onToggleOrgCanEdit={toggleOrgCanEdit}
          chatOpen={chatOpen}
          onToggleChat={toggleChat}
          onDuplicate={handleDuplicate}
          duplicating={duplicating}
          onShowHistory={canEdit ? () => setHistoryOpen(true) : undefined}
          onExport={handleExport}
          exporting={exporting}
          onDashboardChange={refetchDashboard}
          onRequestCertification={isOwner ? handleRequestCertification : undefined}
          canRequestCertification={widgets.length > 0}
          certificationBusy={chatBusy}
        />

        <div className="flex flex-wrap items-center gap-3 border-b px-4 py-2">
          <TimeRangePicker
            range={activeRange}
            disabled={refreshing || !canRefresh}
            onChange={handleRangeChange}
          />
          <span className="text-xs text-muted-foreground">
            {canRefresh
              ? `${activeRange.start} → ${activeRange.end} · applies to every chart, clamped to the latest complete day`
              : `Snapshot only: showing the saved data${savedPeriod}. Refreshing is unavailable in this view, so the time range and filters are locked.`}
          </span>
          {refreshNotice && (
            <span role="status" className="text-xs text-amber-700 dark:text-amber-400">
              Showing the last saved data: {refreshNotice}
            </span>
          )}
        </div>

        {dashboard.filter_definitions?.length > 0 && (
          <DashboardFilterBar
            filters={dashboard.filter_definitions}
            values={localFilterValues ?? dashboard.filter_values}
            onChange={handleFilterChange}
            loading={refreshing}
            disabled={!canRefresh}
          />
        )}

        {/* `relative` so the sidebar's mobile overlay resolves against this row
            rather than the viewport, keeping the app header reachable. */}
        <div className="relative flex flex-1 min-h-0">
          {/* Widget grid */}
          <div ref={gridRef} className="flex-1 min-w-0">
            <DashboardGrid
              widgets={widgets}
              layoutConfig={dashboard.layout_config}
              onRemoveWidget={removeWidget}
              onResizeWidget={updateWidgetPosition}
              onReorderWidgets={reorderWidgets}
              onWidgetTimeRangeChange={canEdit ? handleWidgetTimeRangeChange : undefined}
              onWidgetRebound={canEdit ? handleWidgetRebound : undefined}
              readOnly={!canEdit}
              filterLoading={refreshing}
            />
          </div>

          {/* Chat sidebar — owner, or anyone when shared with everyone */}
          {canEdit && chatOpen && (
            <div
              data-dashboard-chat-sidebar
              // Below md this is a full-screen overlay rather than a flex
              // sibling: as an in-flow 380px column on a 375px screen it was
              // wider than the viewport, squeezing the grid to nothing and
              // pushing the row into horizontal scroll.
              // `md:relative` is the desktop position — the drag handle below is
              // absolutely positioned against this element. Do not also add a
              // static-position utility at `md`: same specificity, and Tailwind
              // emits the relative rule first, so static would win and the
              // handle would jump to the left edge of the whole row.
              className="absolute inset-0 z-30 bg-background md:relative md:inset-auto md:z-auto md:flex-shrink-0 no-capture"
              style={isMobile ? undefined : { width: sidebarWidth }}
            >
              {/* Drag handle — pointer-only and 4px wide, so it's desktop-only.
                  There's nothing to resize in the overlay layout anyway. */}
              <div
                className="hidden md:block absolute left-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-primary/30 active:bg-primary/50 z-10"
                onMouseDown={handleResizeStart}
              />
              <DashboardChatSidebar
                sessionId={dashboard.session_id}
                dashboardId={dashboardId}
                widgetCount={widgets.length}
                onWidgetChange={refetchDashboard}
                initialPrompt={initialPrompt ?? undefined}
                initialNotifyOnComplete={initialNotifyOnComplete}
                initialConnectionIds={initialConnectionIds}
                onInitialPromptConsumed={handleInitialPromptConsumed}
                certifyRequested={certifyRequested}
                onCertifyRequestConsumed={handleCertifyRequestConsumed}
                onDashboardChange={refetchDashboard}
                onBusyChange={setChatBusy}
                dashboardRevision={dashboardRevision}
              />
            </div>
          )}
        </div>

        {canEdit && (
          <DashboardVersionHistory
            dashboardId={dashboardId}
            activeVersionId={dashboard?.active_version_id ?? null}
            open={historyOpen}
            onOpenChange={setHistoryOpen}
            onRestored={() => {
              refetchDashboard();
              refreshWidgets(localFilterValues ?? dashboard?.filter_values ?? {});
            }}
          />
        )}
      </div>
    </AppShell>
  );
}
