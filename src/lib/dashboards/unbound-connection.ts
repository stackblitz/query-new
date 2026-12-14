import type { ChartConfig, DashboardWidget } from '@/types';
import { granularityQueries } from './granularity';

// Apart from portable.ts so the dashboard page can read an unbound id without
// bundling portable's zod schemas.

/**
 * The prefix of the connection id an import stores on a widget it couldn't
 * bind. A colon is never in a connection id (CONNECTION_ID_PATTERN), so it
 * never resolves, now or after the org adds a connection: the widget fails
 * naming it rather than running on the org's default.
 *
 * The stored value is `unbound:<type>:<id>` when the manifest named a type,
 * else `unbound:<id>`.
 */
export const UNBOUND_CONNECTION_PREFIX = 'unbound:';

export const UNBOUND_TYPE_PATTERN = /^[a-z0-9_]{1,40}$/;

/**
 * The id, in `unbound:snowflake:(default)`, an import stores for SQL that ran on
 * its org's Snowflake default with no record of which connection. It
 * names no connection, so the badge can't name one either.
 */
export const UNKNOWN_SNOWFLAKE_DEFAULT = '(default)';

/**
 * The ref an unbound widget was imported with, so a re-export can bind back to
 * the original org. It keeps the manifest's type rather than the importing
 * org's same-id connection's: that connection is often the one refused for its
 * type, and borrowing its type would let a re-import bind the SQL to it.
 */
export function unboundRef(id: string): { id: string; type?: string } | null {
  if (!id.startsWith(UNBOUND_CONNECTION_PREFIX)) return null;
  const rest = id.slice(UNBOUND_CONNECTION_PREFIX.length);
  const colon = rest.indexOf(':');
  const type = rest.slice(0, colon);
  return colon > 0 && UNBOUND_TYPE_PATTERN.test(type) ? { id: rest.slice(colon + 1), type } : { id: rest };
}

/**
 * The connection id a widget's SQL names, as refresh reads it (refresh.ts): a
 * 'sql' data source's own connectionId shadows the column. Undefined when it
 * names none (the org's default), or the stored value isn't a string.
 */
export function widgetConnectionId(widget: Pick<DashboardWidget, 'connection_id' | 'data_source'>): string | undefined {
  const own = widget.data_source?.kind === 'sql' ? widget.data_source.connectionId : undefined;
  // Any own id but a missing one shadows the column, as in widgetSqlSource. data_source is stored jsonb: a legacy
  // import may hold a null or non-string id (unbind-foreign-connections.ts skips those).
  const effective = own !== undefined ? own : widget.connection_id;
  return typeof effective === 'string' ? effective : undefined;
}

/**
 * The connection a widget was left unbound from, or null when it runs on one
 * (or names none). Read as refresh reads it (refresh.ts): a 'sql' data
 * source's own connectionId shadows the column, and a widget whose refresh runs
 * no SQL (widgetHasSql, which the client can't import) uses no connection.
 */
export function unboundWidgetConnection(
  widget: Pick<DashboardWidget, 'config' | 'query' | 'connection_id' | 'data_source'>,
): { id: string; type?: string } | null {
  if (!runsSql(widget)) return null;
  const effective = widgetConnectionId(widget);
  return effective !== undefined ? unboundRef(effective) : null;
}

// widgetHasSql's test (data-sources/index.ts), on the client's widget shape.
export function runsSql(widget: Pick<DashboardWidget, 'config' | 'query' | 'data_source'>): boolean {
  const ds = widget.data_source ?? (widget.query ? { kind: 'snowflake' as const } : null);
  if (ds && ds.kind !== 'tool') return true;
  const config = widget.config as ChartConfig | null;
  if (!config || typeof config !== 'object') return false;
  return granularityQueries(config).length > 0 || Boolean(config.aggregate?.query);
}
