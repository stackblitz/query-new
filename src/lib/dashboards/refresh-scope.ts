import type { ChartConfig, DashboardWidget, KPIConfig, TableData } from '@/types';

type FilterValues = Record<string, unknown>;

/** JSON with object keys sorted, so equal filter selections compare equal regardless of key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/**
 * Whether a refresh may write its results back to the shared widget rows.
 *
 * Widget rows are what every viewer (and the thumbnail) sees, and the filter
 * values they were computed with are the dashboard's stored ones. Only an
 * editor (the owner, or anyone when it is org-editable) may change those, so a
 * public viewer's refresh with a filter selection of their own must stay
 * private to them: otherwise their selection would silently repaint the
 * owner's dashboard on its next poll.
 */
export function shouldPersistRefresh({
  canEdit,
  explicitFilterValues,
  storedFilterValues,
}: {
  canEdit: boolean;
  explicitFilterValues: FilterValues | undefined;
  storedFilterValues: FilterValues | null;
}): boolean {
  if (canEdit || explicitFilterValues === undefined) return true;
  return canonical(explicitFilterValues) === canonical(storedFilterValues ?? {});
}

/**
 * Canonical form of the parts of a widget that decide what a refresh computes:
 * its type, sources and config, minus the fields a refresh itself rewrites
 * (see buildWidgetConfig, buildGranularChartConfig, withAggregate). Layout,
 * title and fresh data leave it unchanged, so only a real edit invalidates a
 * viewer's private refresh.
 */
export function widgetDefinitionKey({
  type,
  query,
  queryParams,
  dataSource,
  config,
}: {
  type: string;
  query: string | null;
  queryParams: unknown;
  dataSource: unknown;
  config: unknown;
}): string {
  // `?? null` so the DB row (null) and the API DTO (`?? null`) always agree.
  return canonical({
    type,
    query: query ?? null,
    queryParams: queryParams ?? null,
    dataSource: dataSource ?? null,
    config: definitionOf(type, config),
  });
}

/**
 * A widget config as authored: without the rows, figures and values a refresh
 * rewrites, so a refresh alone never changes it.
 * A grain or aggregate without a query is never re-run (granularityQueries,
 * withAggregate), so its rows and values are authored and kept.
 */
function definitionOf(type: string, config: unknown): unknown {
  if (!config || typeof config !== 'object') return config;
  if (type === 'kpi') {
    const { value: _value, comparisonValue: _comparison, ...rest } = config as KPIConfig;
    return rest;
  }
  if (type === 'table') {
    const { rows: _rows, columns: _columns, ...rest } = config as TableData;
    return rest;
  }
  if (type === 'chart') {
    const { data: _data, granularity, aggregate, ...rest } = config as ChartConfig;
    return {
      ...rest,
      granularity: granularity && {
        ...granularity,
        options: (granularity.options ?? []).map((option) => {
          if (!option.query) return option;
          const { data: _grainData, ...withoutRows } = option;
          return withoutRows;
        }),
      },
      aggregate: aggregate?.query ? (({ values: _values, ...a }) => a)(aggregate) : aggregate,
    };
  }
  return config;
}

/** widgetDefinitionKey for a widget as the API returns it. */
function definitionKeyOf(w: DashboardWidget): string {
  return widgetDefinitionKey({
    type: w.type,
    query: w.query,
    queryParams: w.query_params,
    dataSource: w.data_source,
    config: w.config,
  });
}

/**
 * A viewer's private refresh, per widget: the widget definition it was computed
 * against (widgetDefinitionKey), plus the fresh config, or the error if that
 * widget failed. Widgets with neither had nothing to refresh and keep their
 * shared config.
 */
export type PrivateView = Record<
  string,
  { version: string; config?: DashboardWidget['config']; error?: string }
>;

export function buildPrivateView({
  results,
  widget_versions,
}: {
  results: { widget_id: string; config?: DashboardWidget['config']; error?: string }[];
  widget_versions: Record<string, string>;
}): PrivateView {
  const view: PrivateView = Object.fromEntries(
    Object.entries(widget_versions).map(([id, version]) => [id, { version }]),
  );
  for (const r of results) {
    const entry = view[r.widget_id];
    if (!entry) continue;
    if (r.config) entry.config = r.config;
    else if (r.error) entry.error = r.error;
  }
  return view;
}

const CHANGED_SINCE_FILTERED =
  'this widget changed since your filters were applied and has not been reloaded with them yet';

/**
 * Lay a viewer's private refresh over the polled widgets. The 3s poll returns
 * the shared configs, so without this a viewer's filtered data would be
 * replaced by the stored-filter data within seconds. A widget added or edited
 * since the private refresh shows its shared config, flagged, until the re-run
 * (see isPrivateViewStale) lands; if that re-run fails, the flag stays.
 */
export function applyPrivateView(
  widgets: DashboardWidget[],
  view: PrivateView | null,
): DashboardWidget[] {
  if (!view) return widgets;
  return widgets.map((w) => {
    const entry = view[w.id];
    if (!entry || entry.version !== definitionKeyOf(w)) {
      return { ...w, refresh_error: CHANGED_SINCE_FILTERED };
    }
    if (entry.config) return { ...w, config: entry.config };
    if (entry.error) return { ...w, refresh_error: entry.error };
    return w;
  });
}

/**
 * Per widget, an error a refresh reported, with the definition it was computed
 * against (widgetDefinitionKey) and the row as fetched right after that refresh
 * (its updated_at, data_updated_at and data fingerprint), when known.
 */
type VersionedErrors = Record<
  string,
  { version: string; error: string } & Partial<WidgetRefreshBaseline[string]>
>;

/**
 * Each widget's row as a refresh left it, by id: its updated_at, its
 * data_updated_at (undefined from a build without it) and the fingerprint of
 * its data-bearing config (widgetDataFingerprint).
 */
export type WidgetRefreshBaseline = Record<
  string,
  { updatedAt: string; dataUpdatedAt?: string | null; fingerprint: string }
>;

/**
 * A canonical fingerprint of the data a refresh writes into a widget's config
 * (a KPI's figures, a table's rows, a chart's series). A layout move or a title
 * edit leaves it unchanged, so it tells another viewer's data write apart from a
 * move that merely bumped updated_at.
 */
export function widgetDataFingerprint(w: DashboardWidget): string {
  return canonical(w.config ?? null);
}

function buildVersionedErrors<R extends { widget_id: string }>(
  results: R[],
  widget_versions: Record<string, string>,
  errorOf: (r: R) => string | undefined,
  baseline: WidgetRefreshBaseline,
): VersionedErrors {
  const errors: VersionedErrors = {};
  for (const r of results) {
    const version = widget_versions[r.widget_id];
    const error = errorOf(r);
    if (!error || !version) continue;
    errors[r.widget_id] = { version, error, ...baseline[r.widget_id] };
  }
  return errors;
}

/**
 * Whether someone's refresh wrote the widget's rows after the one this flag
 * came from. A newer data_updated_at says so even when the rows came back the
 * same; a move or a partly failed refresh bumps only updated_at. A row an older build refreshed
 * leaves data_updated_at as it was, so a newer updated_at carrying different
 * data still counts, and a move, same data, doesn't.
 */
function rewrittenSince(w: DashboardWidget, entry: VersionedErrors[string]): boolean {
  if (entry.updatedAt === undefined) return false;
  // undefined on either side: a build without the column, so no answer from it.
  if (entry.dataUpdatedAt !== undefined && w.data_updated_at) {
    if (entry.dataUpdatedAt === null || w.data_updated_at > entry.dataUpdatedAt) return true;
  }
  return w.updated_at > entry.updatedAt && entry.fingerprint !== widgetDataFingerprint(w);
}

/**
 * Set `field` on each widget with an error, until the widget is edited or
 * another viewer's refresh has rewritten the rows this flag was about
 * (rewrittenSince). Errors aren't stored on the row.
 */
function applyVersionedErrors(
  widgets: DashboardWidget[],
  errors: VersionedErrors,
  field: 'partial_error' | 'stale_error',
): DashboardWidget[] {
  if (Object.keys(errors).length === 0) return widgets;
  return widgets.map((w) => {
    const entry = errors[w.id];
    if (!entry || entry.version !== definitionKeyOf(w) || rewrittenSince(w, entry)) return w;
    return { ...w, [field]: entry.error };
  });
}

/**
 * The last refresh's partial failures, per widget (its partial_error: a chart's
 * grains or aggregate that failed and kept their previous rows), with the
 * definition each was computed against (widgetDefinitionKey).
 */
export type PartialErrors = VersionedErrors;

export function buildPartialErrors(
  {
    results,
    widget_versions,
  }: {
    results: { widget_id: string; partial_error?: string }[];
    widget_versions: Record<string, string>;
  },
  baseline: WidgetRefreshBaseline = {},
): PartialErrors {
  return buildVersionedErrors(results, widget_versions, (r) => r.partial_error, baseline);
}

/** Flag the widgets whose last refresh failed in part, until they're edited or written again. */
export function applyPartialErrors(widgets: DashboardWidget[], errors: PartialErrors): DashboardWidget[] {
  return applyVersionedErrors(widgets, errors, 'partial_error');
}

/**
 * The widgets a shared refresh (persisted) failed whole (their `error`): nothing
 * was written, so they keep their previous rows. A private refresh's errors
 * live in its PrivateView (refresh_error) instead.
 */
export type RefreshErrors = VersionedErrors;

export function buildRefreshErrors(
  {
    results,
    widget_versions,
  }: {
    results: { widget_id: string; error?: string }[];
    widget_versions: Record<string, string>;
  },
  baseline: WidgetRefreshBaseline = {},
): RefreshErrors {
  return buildVersionedErrors(results, widget_versions, (r) => r.error, baseline);
}

/** Flag the widgets a shared refresh failed whole, until a refresh succeeds, anyone's, or they're edited. */
export function applyRefreshErrors(widgets: DashboardWidget[], errors: RefreshErrors): DashboardWidget[] {
  return applyVersionedErrors(widgets, errors, 'stale_error');
}

/** True once a widget was added or edited since the private refresh, so it needs re-running. */
export function isPrivateViewStale(widgets: DashboardWidget[], view: PrivateView | null): boolean {
  if (!view) return false;
  return widgets.some((w) => view[w.id]?.version !== definitionKeyOf(w));
}
