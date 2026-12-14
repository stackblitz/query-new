/**
 * Orchestration for non-Snowflake dashboard data sources.
 *
 * `coerceWidgetDataSource` unifies the legacy `query`/`queryParams` columns and
 * the new `data_source` column into one `WidgetDataSource` shape so the refresh
 * and validation paths have a single thing to branch on.
 *
 * `fetchToolWidgetData` runs a `tool` data source end-to-end: push-down → execute
 * → normalize → post-filter, returning the canonical tabular result.
 */
import type {
  ChartConfig,
  DashboardFilterDefinition,
  WidgetDataSource,
} from '@/types';
import { granularityQueries } from '@/lib/dashboards/granularity';
import { withoutReadSecrets } from '@/lib/agent/connectors/secret-redaction';
import { bindToolArgs } from './bind-args';
import { applyPostFilters } from './post-filter';
import { getDataSourceAdapter, type Tabular } from './registry';

export type { Tabular } from './registry';
export {
  DASHBOARD_DATA_SOURCES,
  DASHBOARD_DATA_SOURCE_TOOLS,
  getDataSourceAdapter,
} from './registry';

/** A widget's persisted refresh fields, as stored in the DB. */
interface WidgetRefreshFields {
  query: string | null;
  queryParams: Record<string, string> | null;
  dataSource: WidgetDataSource | null;
}

/**
 * Resolve a widget to its effective data source. Widgets with an explicit
 * `dataSource` use it; legacy widgets with only a `query` coerce to a Snowflake
 * source. Widgets with neither (inline data) return null and are not refreshed.
 */
export function coerceWidgetDataSource(
  widget: WidgetRefreshFields,
): WidgetDataSource | null {
  if (widget.dataSource) return widget.dataSource;
  if (widget.query) {
    return {
      kind: 'snowflake',
      query: widget.query,
      queryParams: widget.queryParams ?? undefined,
    };
  }
  return null;
}

type SqlWidgetDataSource = Extract<WidgetDataSource, { kind: 'sql' }>;

/**
 * The widget's query source as SQL on a connection (W.8), or null when it has
 * none (a tool source, inline data). Legacy 'snowflake' sources and bare query
 * columns run on the widget's connection column; a stored 'sql' source names
 * its own, else runs on the column's too. No id: the org's default connection.
 */
export function widgetSqlSource(
  widget: WidgetRefreshFields & { connectionId: string | null },
): SqlWidgetDataSource | null {
  const ds = coerceWidgetDataSource(widget);
  if (!ds || ds.kind === 'tool') return null;
  if (ds.kind === 'sql') {
    return ds.connectionId === undefined && widget.connectionId !== null ? { ...ds, connectionId: widget.connectionId } : ds;
  }
  return {
    kind: 'sql',
    ...(widget.connectionId !== null && { connectionId: widget.connectionId }),
    query: ds.query,
    ...(ds.queryParams !== undefined && { queryParams: ds.queryParams }),
  };
}

/**
 * Whether a refresh runs SQL for the widget, so its connection matters: its
 * query source, a grain's query or the aggregate's. The 0098 backfill selects
 * the same widgets.
 */
export function widgetHasSql(
  widget: WidgetRefreshFields & { type: string; config: unknown },
): boolean {
  const ds = coerceWidgetDataSource(widget);
  if (ds && ds.kind !== 'tool') return true;
  const config = widget.config as ChartConfig | null;
  if (!config || typeof config !== 'object') return false;
  return granularityQueries(config).length > 0 || Boolean(config.aggregate?.query);
}

/** True when the data source is rate-limited and must refresh serially. */
export function isRateLimitedSource(ds: WidgetDataSource): boolean {
  if (ds.kind !== 'tool') return false;
  return getDataSourceAdapter(ds.tool)?.rateLimited ?? false;
}

/** Fetch + normalize + post-filter a tool-backed widget. */
export async function fetchToolWidgetData(
  orgId: string,
  ds: Extract<WidgetDataSource, { kind: 'tool' }>,
  filterDefs: DashboardFilterDefinition[],
  filterValues: Record<string, unknown>,
): Promise<Tabular> {
  const adapter = getDataSourceAdapter(ds.tool);
  if (!adapter) {
    throw new Error(`Unsupported dashboard data source tool: ${ds.tool}`);
  }
  // Imported lazily: the connectors import the dashboard tools, which import this module.
  const { isToolEnabled, loadConnectorSetup } = await import('@/lib/agent/connectors/setup');
  const connectors = await loadConnectorSetup(orgId);
  if (!isToolEnabled(connectors, ds.tool)) {
    throw new Error(`${ds.tool} is not configured for this org, so this widget can't refresh`);
  }
  const args = bindToolArgs(ds.args ?? {}, ds.argBindings, adapter.pushDown, filterValues);
  // Its error reaches the widget, an editor and certification's agent: without the secrets it read.
  const raw = await withoutReadSecrets(() => adapter.execute(args, connectors));
  const tabular = adapter.normalize(raw);
  return applyPostFilters(tabular, ds.postFilters, filterDefs, filterValues);
}
