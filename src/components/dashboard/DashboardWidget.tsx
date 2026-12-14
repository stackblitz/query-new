'use client';

import { X, Maximize2, Minimize2, ArrowLeftRight, ArrowUpDown, GripVertical, Loader2, MessageCircle, BarChart3, Sigma, TriangleAlert, Unlink } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { ChartView } from '@/components/document/ChartView';
import { ExportMenu } from '@/components/document/ExportMenu';
import { TableView } from '@/components/document/TableView';
import { KPICard } from './KPICard';
import { RebindConnection } from './RebindConnection';
import { GranularityToggle } from './GranularityToggle';
import { TimeRangePicker } from './TimeRangePicker';
import { AggregateView } from './AggregateView';
import { DashboardWidget as DashboardWidgetType, ChartConfig, DashboardTimeRange, KPIConfig, TableData, WidgetPosition } from '@/types';
import {
  hasGranularityToggle,
  resolveChartConfig,
  resolveGranularityOption,
} from '@/lib/dashboards/granularity';
import { widgetQueryText } from '@/lib/dashboards/public-dto';
import { onGrid } from '@/lib/dashboards/portable';
import { runsSql, UNKNOWN_SNOWFLAKE_DEFAULT, unboundRef, unboundWidgetConnection, widgetConnectionId } from '@/lib/dashboards/unbound-connection';
import { ConnectionBadge } from '@/components/sql/ConnectionBadge';
import { sqlFormatOptions } from '@/components/sql/sql-format';
import { useOrgConnections, type OrgConnectionInfo } from '@/hooks/useOrgConnections';
import { useState, useCallback, useRef, useEffect } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { format as formatSql } from 'sql-formatter';
import { CSS } from '@dnd-kit/utilities';
import { useIsMobile } from '@/hooks/useIsMobile';

// Width steps in grid columns (out of 12)
const WIDTH_STEPS = [3, 4, 6, 8, 12];
// Height steps in grid rows
const HEIGHT_STEPS = [1, 2, 3, 4, 6];

function nextStep(steps: number[], current: number): number {
  // Merge the current value into the step list so unusual sizes stay reachable
  const merged = steps.includes(current) ? steps : [...steps, current].sort((a, b) => a - b);
  const idx = merged.indexOf(current);
  return merged[(idx + 1) % merged.length];
}

function formatWidgetSql(query: string, connections: OrgConnectionInfo[] | null, connectionId: string | undefined): string {
  try {
    return formatSql(query, sqlFormatOptions(connections, connectionId));
  } catch (err) {
    console.warn('SQL format failed', err);
    return query;
  }
}

/**
 * The SQL view's text in its connection's dialect: asks for the org's connections only once the view is
 * open, and shows Snowflake's formatting, as before, until they load.
 */
function WidgetSqlText({ query, connectionId }: { query: string; connectionId: string | undefined }) {
  const connections = useOrgConnections();
  return formatWidgetSql(query, connections, connectionId);
}

/**
 * The database a widget's SQL runs on, on its card (W.11), by ConnectionBadge's rule: only with two or
 * more connections. One recording none (null) runs on the org's default, named once the list has loaded.
 */
function WidgetConnectionBadge({ connectionId }: { connectionId: string | null }) {
  const connections = useOrgConnections();
  const id = connectionId ?? connections?.find((c) => c.default)?.id;
  // no-capture: kept out of the thumbnail and image export, as the header's other badges.
  return <ConnectionBadge connectionId={id} verb="Runs on" className="no-capture max-w-[8rem]" />;
}

interface DashboardWidgetProps {
  widget: DashboardWidgetType;
  rowHeight: number;
  readOnly?: boolean;
  loading?: boolean;
  onRemove: (widgetId: string) => void;
  onResize: (widgetId: string, position: WidgetPosition) => void;
  /** Persist + refresh a widget that pins its own time range. */
  onTimeRangeChange?: (widgetId: string, range: DashboardTimeRange) => void;
  /** After an unbound widget is rebound to a connection; without it, none is offered. */
  onRebound?: (widgetId: string) => void;
}

function widgetHasData(widget: DashboardWidgetType): boolean {
  if (widget.type === 'chart') {
    // Resolve first: a granular chart keeps its rows on the active grain, not on
    // the base config, so reading config.data directly would read empty.
    return (resolveChartConfig(widget.config as ChartConfig).data ?? []).length > 0;
  }
  if (widget.type === 'table') {
    return ((widget.config as TableData).rows ?? []).length > 0;
  }
  if (widget.type === 'kpi') {
    const value = (widget.config as KPIConfig).value;
    return value !== undefined && value !== null;
  }
  return false;
}

/** Widget-level SQL, or the active grain's SQL for a granular chart. */
function widgetQueryFor(widget: DashboardWidgetType, grainKey?: string): string | undefined {
  if (widget.type === 'chart') {
    const config = widget.config as ChartConfig;
    if (config.granularity) {
      return resolveGranularityOption(config, grainKey)?.query ?? widgetQueryText(widget) ?? undefined;
    }
  }
  return widgetQueryText(widget) ?? undefined;
}

/**
 * Whether drill-down has SQL behind it. A signed-out viewer's copy carries no SQL,
 * only has_query flags (toPublicDashboardWidget), read the way widgetQueryFor reads SQL.
 */
function widgetHasQueryFor(widget: DashboardWidgetType, grainKey?: string): boolean {
  if (widgetQueryFor(widget, grainKey)) return true;
  return (
    !!widget.has_query ||
    (widget.type === 'chart' && !!resolveGranularityOption(widget.config as ChartConfig, grainKey)?.has_query)
  );
}

function getDrilldownDisabledReason(widget: DashboardWidgetType, grainKey?: string): string | null {
  if (!widgetHasQueryFor(widget, grainKey)) {
    return 'There is no SQL query backing this item. Please ask the data team to add the Dashboard to Chat functionality for this widget.';
  }
  if (!widgetHasData(widget)) {
    return 'This widget currently has no data to discuss.';
  }
  return null;
}

// target=_blank leaves this page open, so the button comes back for a later chat.
const DRILLDOWN_RESUBMIT_MS = 3000;

function DrilldownAction({
  widget,
  disabledReason,
}: {
  widget: DashboardWidgetType;
  disabledReason: string | null;
}) {
  // A double-click would POST twice and start two chats. The ref catches a second submit before the re-render.
  const [submitted, setSubmitted] = useState(false);
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (pending.current) {
      e.preventDefault();
      return;
    }
    pending.current = true;
    setSubmitted(true);
    timer.current = setTimeout(() => {
      pending.current = false;
      setSubmitted(false);
    }, DRILLDOWN_RESUBMIT_MS);
  };

  if (disabledReason) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 md:h-6 md:w-6"
              disabled
              aria-label="Ask about this widget"
            >
              <MessageCircle className="h-3 w-3" />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent sideOffset={4} className="max-w-64">
          {disabledReason}
        </TooltipContent>
      </Tooltip>
    );
  }

  // A POST, so a prefetch or a link can't start a chat. No noreferrer: under it the POST's Origin is
  // "null", which the proxy's cross-site check refuses where Sec-Fetch-Site isn't sent.
  return (
    <form
      method="post"
      action={`/api/dashboards/${widget.dashboard_id}/widgets/${widget.id}/chat`}
      target="_blank"
      rel="noopener"
      className="inline-flex"
      onSubmit={onSubmit}
    >
      <Button
        type="submit"
        variant="ghost"
        size="icon"
        className="h-8 w-8 md:h-6 md:w-6"
        title="Ask about this widget"
        aria-label="Ask about this widget"
        disabled={submitted}
      >
        <MessageCircle className="h-3 w-3" />
      </Button>
    </form>
  );
}

/**
 * A header flag's text (the refresh flags, the Unbound badge), the only explanation of stale data. Radix Tooltip
 * opens on hover or focus and closes on press, so a tap never showed it: a tap toggles it, as in
 * PresenceIndicator. Hover and keyboard focus still open it.
 */
function HeaderHint({ hint, children }: { hint: React.ReactNode; children: React.ReactElement }) {
  const [open, setOpen] = useState(false);
  // Whether it was open when the press began: the focus a tap can give the flag opens it, and on a second press an
  // outside-pointer dismiss closes it, both before the click, so toggling the state at click time would undo the tap.
  const openAtPress = useRef<boolean | null>(null);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        asChild
        onPointerDown={(e) => {
          openAtPress.current = open;
          // Keeps Radix from closing on press.
          e.preventDefault();
        }}
        onClick={(e) => {
          e.preventDefault();
          const wasOpen = openAtPress.current ?? open;
          openAtPress.current = null;
          setOpen(!wasOpen);
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent sideOffset={4} className="max-w-64">
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

export function DashboardWidgetCard({ widget, rowHeight, readOnly = false, loading = false, onRemove, onResize, onTimeRangeChange, onRebound }: DashboardWidgetProps) {
  const [expanded, setExpanded] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const chartRef = useRef<HTMLDivElement>(null);
  const pos = widget.position;
  // The grid's span and pixel height are inline styles, which no media query
  // can override — so the mobile sizing decision has to be made here.
  const isMobile = useIsMobile();

  const chartConfig = widget.type === 'chart' ? (widget.config as ChartConfig) : undefined;
  const [activeGrain, setActiveGrain] = useState(
    () => chartConfig?.granularity?.active ?? chartConfig?.granularity?.options?.[0]?.key ?? '',
  );
  const showGrainToggle = chartConfig ? hasGranularityToggle(chartConfig) : false;
  const resolvedChartConfig = chartConfig ? resolveChartConfig(chartConfig, activeGrain) : undefined;
  const activeGrainDescription = chartConfig?.granularity?.options.find(
    (o) => o.key === activeGrain,
  )?.description;
  const widgetRange = chartConfig?.timeRange;
  const aggregate = chartConfig?.aggregate;
  const [showAggregate, setShowAggregate] = useState(false);
  const activeQuery = widgetQueryFor(widget, activeGrain);
  const sqlConnectionId = widgetConnectionId(widget);
  // None recorded is null; a viewer from another org gets no connection ids at all (withoutConnectionIds), so their
  // SQL view can't tell its dialect and formats as before, not in the viewer's own org's default.
  const sqlConnectionKnown = sqlConnectionId !== undefined ? !unboundRef(sqlConnectionId) : widget.connection_id === null;
  // The card's badge: none for a widget that runs no SQL, an unbound one (its flag says where it came from) or one
  // whose connection is unknown here; null for the org's default.
  const cardConnectionId = runsSql(widget) && sqlConnectionKnown ? (sqlConnectionId ?? null) : undefined;
  const drilldownDisabledReason = getDrilldownDisabledReason(widget, activeGrain);
  // Only someone who can edit can act on it.
  const unbound = readOnly ? null : unboundWidgetConnection(widget);

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: widget.id, disabled: readOnly });

  const cycleWidth = useCallback(() => {
    const grid = onGrid(pos);
    onResize(widget.id, { ...grid, w: nextStep(WIDTH_STEPS, grid.w) });
  }, [widget.id, pos, onResize]);

  const cycleHeight = useCallback(() => {
    const grid = onGrid(pos);
    onResize(widget.id, { ...grid, h: nextStep(HEIGHT_STEPS, grid.h) });
  }, [widget.id, pos, onResize]);

  const GAP = 12; // matches grid gap in DashboardGrid

  const sortableStyle: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  const gridStyle: React.CSSProperties = expanded
    ? {
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 50,
      }
    : isMobile
    ? {
        // One column, so spans are meaningless, and the stored row height is
        // calibrated for a desktop cell — an `h=1` widget resolves to 80px, of
        // which the header alone eats ~37px. Let content set the height
        // against a floor instead.
        gridColumn: 'span 1',
        minHeight: 220,
        ...sortableStyle,
      }
    : {
        gridColumn: `span ${pos.w}`,
        height: `${pos.h * rowHeight + (pos.h - 1) * GAP}px`,
        ...sortableStyle,
      };

  return (
    <div
      ref={setNodeRef}
      className={`bg-card border rounded-lg overflow-hidden flex flex-col ${expanded ? 'p-4' : ''} ${isDragging ? 'ring-2 ring-primary' : ''}`}
      style={gridStyle}
    >
      {/* Widget header */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b bg-muted/30 flex-shrink-0">
        <div className="flex items-center gap-1 min-w-0">
          {!expanded && !readOnly && (
            <button
              aria-label="Drag to reorder widget"
              // `touch-none` is deliberate — it stops the handle from hijacking
              // page scroll. The negative margin gives the 14px glyph a real
              // hit box on touch without changing the header's density.
              className="cursor-grab active:cursor-grabbing text-muted-foreground hover:text-foreground touch-none -m-2 p-2 md:m-0 md:p-0"
              {...attributes}
              {...listeners}
            >
              <GripVertical className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="text-sm font-medium truncate">{widget.title ?? 'Untitled'}</span>
          {cardConnectionId !== undefined && <WidgetConnectionBadge connectionId={cardConnectionId} />}
          {unbound && (
            <HeaderHint
              hint={unbound.type === 'snowflake' && unbound.id === UNKNOWN_SNOWFLAKE_DEFAULT ? (
                  // Only an import stores it, already unbound, so no earlier version exists to restore.
                  <>
                    Unbound: it ran on its source org&apos;s default Snowflake connection, which its export didn&apos;t
                    name, and this org had no Snowflake default when it was imported, so it won&apos;t refresh.
                    Rebind it to one of this org&apos;s connections.
                  </>
                ) : (
                  <>
                    Unbound from the connection &quot;{unbound.id}&quot;{unbound.type && ` (${unbound.type})`}: this org had no
                    enabled connection matching it when it was unbound, so it won&apos;t refresh. Rebind it to one of this
                    org&apos;s connections, or, if a version saved before then exists, enable the connection and restore that
                    version.
                  </>
                )
              }
            >
              {/* Icon only: a 3-column widget's header has no room for a label beside its title.
                  no-capture: kept out of the thumbnail and image export, which viewers see. */}
              <Badge
                variant="outline"
                tabIndex={0}
                className="no-capture px-1.5 border-amber-500/50 text-amber-600 dark:text-amber-400"
              >
                <Unlink />
                <span className="sr-only">Unbound</span>
              </Badge>
            </HeaderHint>
          )}
          {widget.refresh_error && (
            <HeaderHint hint={<>Showing the dashboard&apos;s saved view, not your filters: {widget.refresh_error}</>}>
              <TriangleAlert
                className="h-3.5 w-3.5 flex-shrink-0 text-amber-500"
                tabIndex={0}
                role="img"
                aria-label="Not showing your filters"
              />
            </HeaderHint>
          )}
          {widget.partial_error && (
            <HeaderHint hint={<>Part of this widget wasn&apos;t refreshed and shows its previous data: {widget.partial_error}</>}>
              <TriangleAlert
                className="h-3.5 w-3.5 flex-shrink-0 text-amber-500"
                tabIndex={0}
                role="img"
                aria-label="Not fully refreshed"
              />
            </HeaderHint>
          )}
          {widget.stale_error && (
            <HeaderHint hint={<>This widget&apos;s last refresh failed, so it shows its previous data: {widget.stale_error}</>}>
              <TriangleAlert
                className="h-3.5 w-3.5 flex-shrink-0 text-amber-500"
                tabIndex={0}
                role="img"
                aria-label="Not refreshed"
              />
            </HeaderHint>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          {!expanded && (
            <>
              {unbound && onRebound && (
                <RebindConnection
                  widget={widget}
                  unboundType={unbound.type}
                  onRebound={onRebound}
                />
              )}
              <DrilldownAction widget={widget} disabledReason={drilldownDisabledReason} />
              {activeQuery && (
                <Button
                  variant="ghost"
                  size="icon"
                  className={`h-8 w-8 md:h-6 md:w-6 ${showSql ? 'text-primary-text' : ''}`}
                  onClick={() => setShowSql(!showSql)}
                  title="View SQL"
                >
                  <span className="text-[10px] font-mono font-bold leading-none">SQL</span>
                </Button>
              )}
              {/* Width and height cycling are inert below md — the grid is a
                  single column there and heights are content-driven — so the
                  buttons only take space away from the ones that still work. */}
              {!readOnly && (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="hidden md:inline-flex h-8 w-8 md:h-6 md:w-6"
                    onClick={cycleWidth}
                    title={`Width: ${pos.w}/12 (click to cycle)`}
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="hidden md:inline-flex h-8 w-8 md:h-6 md:w-6"
                    onClick={cycleHeight}
                    title={`Height: ${pos.h} rows (click to cycle)`}
                  >
                    <ArrowUpDown className="h-3 w-3" />
                  </Button>
                </>
              )}
            </>
          )}
          {expanded && widget.type === 'chart' && (
            <ExportMenu chartRef={chartRef} title={widget.title ?? 'Chart'} />
          )}
          {expanded && activeQuery && (
            <Button
              variant="ghost"
              size="icon"
              className={`h-8 w-8 md:h-6 md:w-6 ${showSql ? 'text-primary-text' : ''}`}
              onClick={() => setShowSql(!showSql)}
              title="View SQL"
            >
              <span className="text-[10px] font-mono font-bold leading-none">SQL</span>
            </Button>
          )}
          {expanded && (
            <DrilldownAction widget={widget} disabledReason={drilldownDisabledReason} />
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 md:h-6 md:w-6"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </Button>
          {!readOnly && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 md:h-6 md:w-6 text-muted-foreground hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Remove widget</AlertDialogTitle>
                  <AlertDialogDescription>
                    Are you sure you want to remove &quot;{widget.title ?? 'Untitled'}&quot; from the dashboard? This action cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={() => onRemove(widget.id)}
                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  >
                    Remove
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </div>

      {/* SQL overlay */}
      {showSql && activeQuery && (
        <div className="border-b bg-muted/50 px-3 py-2 flex-shrink-0 max-h-[40%] overflow-auto">
          {/* An unbound widget's header already says where it came from; its stored id names no connection here. */}
          {sqlConnectionId && !unboundRef(sqlConnectionId) && (
            <ConnectionBadge connectionId={sqlConnectionId} className="mb-1.5" />
          )}
          <pre className="text-xs font-mono text-muted-foreground whitespace-pre-wrap break-all">
            {/* An unbound id names no connection of this org: formatted as before too, without asking for the list. */}
            {sqlConnectionKnown ? (
              <WidgetSqlText query={activeQuery} connectionId={sqlConnectionId} />
            ) : (
              formatWidgetSql(activeQuery, null, sqlConnectionId)
            )}
          </pre>
        </div>
      )}

      {/* Time-bucket toggle and/or this widget's own time range */}
      {(showGrainToggle || widgetRange || aggregate) && chartConfig && (
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5 flex-shrink-0">
          {showGrainToggle && !showAggregate && (
            <GranularityToggle
              options={chartConfig.granularity!.options}
              activeKey={activeGrain}
              onChange={setActiveGrain}
            />
          )}
          {aggregate && (
            <button
              type="button"
              onClick={() => setShowAggregate((v) => !v)}
              aria-pressed={showAggregate}
              title={showAggregate ? 'Show the chart' : `Show ${aggregate.label}`}
              className="no-capture inline-flex items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {showAggregate ? <BarChart3 className="h-3 w-3" /> : <Sigma className="h-3 w-3" />}
              {showAggregate ? 'Chart' : 'Average'}
            </button>
          )}
          {widgetRange && (
            <TimeRangePicker
              range={widgetRange}
              disabled={readOnly || !onTimeRangeChange}
              onChange={(range) => onTimeRangeChange?.(widget.id, range)}
            />
          )}
          {activeGrainDescription && !showAggregate && (
            <span className="text-xs text-muted-foreground truncate">{activeGrainDescription}</span>
          )}
          {widgetRange && (
            <span className="text-xs text-muted-foreground truncate">
              own range · {widgetRange.start} → {widgetRange.end}
            </span>
          )}
        </div>
      )}

      {/* Widget content — fills remaining space */}
      <div className="flex-1 min-h-0 overflow-hidden relative">
        {widget.type === 'chart' && showAggregate && aggregate && (
          <AggregateView aggregate={aggregate} />
        )}
        {widget.type === 'chart' && !showAggregate && resolvedChartConfig && (
          <ChartView config={resolvedChartConfig} fillParent containerRef={chartRef} />
        )}
        {widget.type === 'kpi' && (
          <KPICard config={widget.config as KPIConfig} />
        )}
        {widget.type === 'table' && (
          <TableView data={widget.config as TableData} />
        )}
        {loading && (
          <div className="no-capture absolute inset-0 bg-background/50 flex items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>
    </div>
  );
}
