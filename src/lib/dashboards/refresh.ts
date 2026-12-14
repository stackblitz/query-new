/**
 * Re-run dashboard widgets' data sources and store the fresh rows: the
 * SQL query (every granularity option's and the aggregate too) on the
 * widget's connection, of any engine, or the tool-backed source.
 * Used by the refresh route for whole dashboards and by
 * apply_certification_proposal for the widgets whose SQL it just replaced.
 */
import { db } from '@/lib/db';
import { dashboards, dashboardWidgets } from '@/lib/db/schema';
import { and, DrizzleQueryError, eq, inArray } from 'drizzle-orm';
import type { ChartConfig, DashboardFilterDefinition, WidgetDataSource } from '@/types';
import { resolveWarehouse, type ChosenConnection } from '@/lib/warehouse/adapters/snowflake/resolve';
import { isSnowflakeInputError, pooledSnowflakeClient, type SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { QueryLogContext } from '@/lib/warehouse/query-log';
import { QUERY_DEADLINES_MS, queryDeadline } from '@/lib/warehouse/deadlines';
import { connectOtherEngine, runWholeOnOtherEngine, SavedSqlRowLimitError, type OtherEngineClient } from '@/lib/warehouse/saved-sql';
import { QUERY_FAILED_MESSAGE, queryFailure } from '@/lib/warehouse/query-failure';
import { QueryTimeoutError } from '@/lib/warehouse/errors';
import { queryErrorCode, WarehouseLimitError } from '@/lib/warehouse/query-errors';
import { checkWarehouseLimits } from '@/lib/warehouse/warehouse-limits';
import { validateReadOnlyQuery } from '@/lib/warehouse/adapters/snowflake/queries';
import { parameterizeQuery } from '@/lib/warehouse/parameterize';
import {
  coerceWidgetDataSource,
  fetchToolWidgetData,
  isRateLimitedSource,
  widgetSqlSource,
} from '@/lib/dashboards/data-sources';
import { isToolInputError, TOOL_FAILED_MESSAGE, TOOL_SETTINGS_FAILED_MESSAGE, toolInfrastructureCode } from '@/lib/dashboards/data-sources/tool-failure';
import { buildGranularChartConfig, buildWidgetConfig } from '@/lib/dashboards/widget-config';
import { granularityQueries } from '@/lib/dashboards/granularity';
import { bindRange, widgetTimeRange } from '@/lib/dashboards/time-range';
import { CONNECTION_SPECS, type ConnectionType } from '@/lib/warehouse/settings';
import { listPortableConnections } from '@/lib/warehouse/connections';
import type { QueryParams, SqlDialect } from '@/lib/warehouse/types';

/** The engines whose client is one session that runs its calls one after another (PgSession and its kin). */
const SESSION_ENGINES: ReadonlySet<ConnectionType> = new Set(['postgres', 'redshift', 'mysql', 'motherduck']);

export class NoSnowflakeConnectionError extends Error {
  constructor(message = 'No Snowflake connection found') {
    super(message);
  }
}

/** A widget's failure in refresh's own words, which any client may read. */
class RefreshError extends Error {
  /** `logged`: what the log says, when the message quotes other errors' texts. */
  constructor(
    message: string,
    readonly logged = message,
  ) {
    super(message);
  }
}

/** A widget statement whose bound SQL fails Snowflake's read-only check. */
export class NotReadOnlyQueryError extends RefreshError {
  constructor() {
    super('Invalid query');
  }
}

/**
 * One of a widget's statements (its query, a grain's or the aggregate's) bound
 * as a refresh runs it, and as validate_dashboard_widgets checks it:
 * the widget's params over the dashboard range's, in the engine's bind style,
 * left unbound when there are none. On Snowflake (no dialect) the bound SQL must
 * pass the read-only check (NotReadOnlyQueryError); another engine's runQuery
 * applies its dialect's guard. A bind's error is thrown as is.
 */
export function bindWidgetStatement(rawSql: string, queryParams: unknown, scope: ReturnType<typeof bindRange>): { sql: string; binds: (string | number | boolean | null)[] };
export function bindWidgetStatement(rawSql: string, queryParams: unknown, scope: ReturnType<typeof bindRange>, dialect: SqlDialect): { sql: string; binds?: QueryParams };
export function bindWidgetStatement(rawSql: string, queryParams: unknown, scope: ReturnType<typeof bindRange>, dialect?: SqlDialect): { sql: string; binds?: QueryParams } {
  const params = { ...scope.params, ...((queryParams as Record<string, string>) ?? {}) };
  const hasParams = Object.keys(params).length > 0;
  if (dialect) return hasParams ? parameterizeQuery(rawSql, params, scope.values, dialect) : { sql: rawSql };
  const bound = hasParams ? parameterizeQuery(rawSql, params, scope.values) : { sql: rawSql, binds: [] };
  if (!validateReadOnlyQuery(bound.sql)) throw new NotReadOnlyQueryError();
  return bound;
}

/**
 * Normalize empty multi_select values to their full possible_values list so
 * an "empty" selection means "show all data" rather than IN (NULL) (matches
 * nothing). A query-time concern only: callers persist the raw values.
 */
export function normalizeFilterValues(
  filterDefs: DashboardFilterDefinition[],
  rawFilterValues: Record<string, unknown>,
): Record<string, unknown> {
  const filterValues: Record<string, unknown> = { ...rawFilterValues };
  for (const def of filterDefs) {
    if (def.type !== 'multi_select') continue;
    const val = filterValues[def.param_name];
    const isEmpty = val === undefined || val === null || (Array.isArray(val) && val.length === 0);
    if (isEmpty) {
      filterValues[def.param_name] = def.possible_values ?? [];
    }
  }
  return filterValues;
}

export interface RefreshWidgetsArgs {
  dashboard: { id: string; userId: string; orgId: string };
  /** Who asked for the refresh: an editor, a public viewer, or the certification fix run's requester. */
  requesterId: string;
  /** The admin acting as requesterId while impersonating, for query history. */
  actingUserId?: string | null;
  filterDefs: DashboardFilterDefinition[];
  /** Already normalized (normalizeFilterValues). */
  filterValues: Record<string, unknown>;
  /** Write the fresh rows to the widget rows (false for a public viewer's private view). */
  persist: boolean;
  /** Only these widgets; all of them when omitted. */
  widgetIds?: string[];
  /**
   * The request's: it cancels the widget queries still running, as their
   * deadline (queryDeadline) does, of a private refresh only (persist: false).
   */
  signal?: AbortSignal;
  /**
   * Who reads the results: a widget's `error` and
   * `partial_error` are queryFailure's answer. Refresh's own messages, timeouts
   * and limits are kept; the SQL's own error or a tool's is shown redacted only
   * when `showInputError`; anything else (a login, the warehouse, the app
   * database) is a generic message, with its code logged. Required, so a new
   * caller can't get raw driver text by leaving it out: the refresh
   * route sets it per viewer, apply_certification_proposal as for an editor,
   * since the agent's result lands in the run's transcript.
   */
  clientErrors: { showInputError: boolean };
}

/**
 * The app database's failure writing a widget's refreshed rows (saveConfig): ours, not the warehouse's, which
 * already answered, so it names neither it nor the database's text.
 */
export const REFRESH_SAVE_FAILED_MESSAGE = "Saving the widget's new rows failed on our side. Try again later.";

/**
 * Writes a refreshed widget of `dashboard`, in the dashboard's org: dashboard_widgets has no org_id, so a
 * write by the widget's id alone would reach any dashboard's widget, in any org. A widget id of another dashboard
 * changes nothing.
 */
export async function saveRefreshedWidget(
  dashboard: { id: string; orgId: string },
  widgetId: string,
  values: Partial<typeof dashboardWidgets.$inferInsert>,
): Promise<void> {
  await db
    .update(dashboardWidgets)
    .set(values)
    .where(and(
      eq(dashboardWidgets.id, widgetId),
      eq(dashboardWidgets.dashboardId, dashboard.id),
      inArray(dashboardWidgets.dashboardId, db.select({ id: dashboards.id }).from(dashboards).where(and(eq(dashboards.id, dashboard.id), eq(dashboards.orgId, dashboard.orgId)))),
    ));
}

/**
 * The name a widget's failure gives its connection by, "Marketing (BigQuery)" (W.11), keyed by id,
 * disabled ones too: only in an org with two or more enabled, as the badge shows one. With one, or the list
 * unreadable, none: the messages are as before.
 */
async function connectionNames(orgId: string): Promise<Map<string, string>> {
  try {
    const connections = await listPortableConnections(orgId);
    if (connections.filter((c) => c.enabled).length < 2) return new Map();
    return new Map(connections.map((c) => [c.id, `${c.label} (${CONNECTION_SPECS[c.type]?.label ?? c.type})`]));
  } catch (error) {
    console.warn(`[dashboard] connections unreadable, refresh errors name none: ${queryErrorCode(error)}`);
    return new Map();
  }
}

export async function refreshDashboardWidgets({ dashboard, requesterId, actingUserId, filterDefs, filterValues, persist, widgetIds, signal, clientErrors }: RefreshWidgetsArgs) {
  // A refresh that writes the shared rows runs to its deadline: cut short, some
  // widgets would keep rows of the previous filters (or SQL) while the new ones
  // are saved, and every viewer would see numbers that don't match them.
  const cancel = persist ? undefined : signal;
  async function saveConfig(widgetId: string, config: typeof dashboardWidgets.$inferInsert['config'], { complete }: { complete: boolean }) {
    if (!persist) return;
    const now = new Date();
    // dataUpdatedAt even when the rows came back the same: it is how another
    // tab tells this refresh apart from a move and drops its flags.
    // Only when nothing failed: a partial write keeps the failed parts' old
    // rows, so it must not clear another tab's partial_error.
    await saveRefreshedWidget(dashboard, widgetId, { config, updatedAt: now, ...(complete ? { dataUpdatedAt: now } : {}) });
  }

  // Load widgets and resolve each to its effective data source (legacy query
  // columns coerce to a Snowflake source; inline-data widgets resolve to null
  // and are skipped).
  const allWidgets = await db
    .select()
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, dashboard.id));
  const widgets = widgetIds ? allWidgets.filter((w) => widgetIds.includes(w.id)) : allWidgets;

  // A granular chart carries its SQL per grain rather than on the widget row, so
  // it is refreshable even when widget.query is null.
  type Refreshable = {
    widget: (typeof widgets)[number];
    ds: WidgetDataSource | null;
    grains: { key: string; query: string }[];
    /** The connection all of the widget's SQL runs on (W.8); undefined: the org's default. */
    connectionId: string | undefined;
  };
  const refreshable: Refreshable[] = [];
  for (const widget of widgets) {
    const fields = {
      query: widget.query,
      queryParams: widget.queryParams,
      dataSource: widget.dataSource,
      connectionId: widget.connectionId,
    };
    const ds = widgetSqlSource(fields) ?? coerceWidgetDataSource(fields);
    const grains =
      widget.type === 'chart' ? granularityQueries(widget.config as ChartConfig) : [];
    const connectionId = ds?.kind === 'sql' ? ds.connectionId : widget.connectionId ?? undefined;
    if (ds || grains.length > 0) refreshable.push({ widget, ds, grains, connectionId });
  }

  const sqlItems = refreshable.filter((r) => r.ds?.kind === 'sql' || r.grains.length > 0);
  // A tool-backed chart's aggregate is SQL on the widget's connection too: without its
  // client, connectionFor failed it on any dashboard where no other widget shared the connection.
  const aggregateItems = refreshable.filter(
    (r) => !sqlItems.includes(r) && r.widget.type === 'chart' && !!(r.widget.config as ChartConfig | null)?.aggregate?.query,
  );
  const needsSql = [...sqlItems, ...aggregateItems];

  // Only resolve/require a warehouse connection when a widget actually needs
  // one, so dashboards of tool-backed widgets only can still refresh.
  // Each distinct connection the widgets name is resolved once; a connection
  // that can't be used fails only its own widgets, unless every one fails: then
  // the refresh is refused whole, as with a single connection.
  // Snowflake ones by their pooled login; another engine's by its adapter (closed when the refresh ends).
  const sqlConnections = new Map<string | undefined, SnowflakeClient | OtherEngineClient | null>();
  // The id each one resolved to (the default's, for undefined): what history records.
  const resolvedIds = new Map<string | undefined, string | undefined>();
  const opened: OtherEngineClient[] = [];
  // Any connection of another engine: a refusal then names them all, not Snowflake.
  let otherEngine = false;
  let names = new Map<string, string>();
  // Every client opened below is closed however the refresh ends.
  try {
    if (needsSql.length > 0) {
      // Refused whole, before any widget runs, so every widget keeps its stored
      // rows rather than some refreshing and the rest showing an error. Admitted
      // whole too: its queries don't check again (skipLimitCheck below), so a
      // refresh near the cap can't save some widgets and refuse the rest.
      const refusal = await checkWarehouseLimits(dashboard.orgId);
      if (refusal) throw refusal;

      const ctx = { purpose: 'dashboard-refresh', orgId: dashboard.orgId, requesterId, ownerId: dashboard.userId } as const;
      const named = connectionNames(dashboard.orgId);
      // Settles every connection before a failure propagates, so a client still connecting is in `opened` when it's closed.
      const open = async (ids: (string | undefined)[]) => {
        const settled = await Promise.allSettled(
          ids.map(async (id) => {
            const chosen: ChosenConnection = {};
            const client = pooledSnowflakeClient(await resolveWarehouse(ctx, id, chosen));
            resolvedIds.set(id, chosen.id);
            if (client || !chosen.type || chosen.type === 'snowflake' || !chosen.id) return client;
            otherEngine = true;
            try {
              const other = await connectOtherEngine(dashboard.orgId, chosen.id);
              opened.push(other);
              return other;
            } catch (error) {
              console.error(`[dashboard] Could not connect to "${chosen.id}": ${queryErrorCode(error)}`);
              return null;
            }
          }),
        );
        const failed = settled.find((s) => s.status === 'rejected');
        if (failed) throw failed.reason;
        return settled.map((s) => (s as PromiseFulfilledResult<SnowflakeClient | OtherEngineClient | null>).value);
      };
      const ids = [...new Set(needsSql.map((r) => r.connectionId))];
      const clients = await open(ids);
      // The connections the widgets' rows run on: only they can refuse the refresh whole. One only an
      // aggregate runs on fails that figure alone, and the tool's rows still refresh.
      const rowIds = new Set(sqlItems.map((r) => r.connectionId));
      const unset = needsSql.filter((r) => r.connectionId === undefined);
      if (unset.length > 0) {
        // A save that moved the default after the widgets were read pinned them to the outgoing one in the
        // same transaction (pinUnsetSavedSql), so the default just resolved may be the new one: read them again.
        const now = await db
          .select({ id: dashboardWidgets.id, connectionId: dashboardWidgets.connectionId })
          .from(dashboardWidgets)
          .where(inArray(dashboardWidgets.id, unset.map((r) => r.widget.id)));
        const pinned = new Map(now.flatMap((w) => (w.connectionId ? [[w.id, w.connectionId] as const] : [])));
        for (const item of unset) {
          item.connectionId = pinned.get(item.widget.id);
          if (sqlItems.includes(item)) rowIds.add(item.connectionId);
        }
        const added = [...new Set(pinned.values())].filter((id) => !ids.includes(id));
        ids.push(...added);
        clients.push(...(await open(added)));
      }
      ids.forEach((id, i) => sqlConnections.set(id, clients[i]));
      names = await named;

      if (rowIds.size > 0 && [...rowIds].every((id) => !sqlConnections.get(id))) {
        // Each by its label, as a widget's error names it; by id only when the org lists none.
        const unusable = [...new Set([...rowIds].map((id) => {
          const resolved = resolvedIds.get(id) ?? id;
          return (resolved !== undefined && names.get(resolved)) || `"${resolved ?? 'default'}"`;
        }))];
        throw new NoSnowflakeConnectionError(
          otherEngine || names.size > 0 ? `No connection these widgets run on can be used: ${unusable.join(', ')}` : undefined,
        );
      }
    }

    /** The widget's connection's name, the default's for undefined; none with one connection (connectionNames). */
    function nameOf(connectionId: string | undefined): string | undefined {
      const id = resolvedIds.get(connectionId) ?? connectionId;
      return id === undefined ? undefined : names.get(id);
    }

    function connectionFor(connectionId: string | undefined): SnowflakeClient | OtherEngineClient {
      const client = sqlConnections.get(connectionId);
      // resolveWarehouse logged why; the id is the user's to act on (W.10 moves a dependant).
      if (!client) {
        const name = nameOf(connectionId);
        throw new RefreshError(
          name
            ? `This widget's connection, ${name}, can't be used`
            : `${connectionId === undefined ? "The org's default connection" : `The connection "${connectionId}"`} this widget runs on can't be used`,
        );
      }
      return client;
    }

    // The dashboard-wide time range binds into any query that references
    // :range_start / :range_end, without each widget having to declare them. A
    // widget may pin its own window (config.timeRange), which wins.
    function rangeValuesFor(widget: (typeof widgets)[number]) {
      return bindRange(filterValues, widgetTimeRange(widget));
    }

    // What each failure came from (errorText): the warehouse running a widget's
    // SQL, the binding of its params, its tool's call, or the app database loading
    // that tool's settings ('tool-settings', never the input's), or the app
    // database saving the widget's new rows ('save'). Anything
    // else, the app database's other errors included, is shown to no client. A warehouse failure keeps
    // the rule of the engine that ran it: another engine's adapter's isInputError,
    // as isSnowflakeInputError reads Snowflake's codes only.
    type FailureSource = 'warehouse' | 'input' | 'tool' | 'tool-settings' | 'save';
    const failureSources = new WeakMap<object, { source: FailureSource; isInputError: (err: unknown) => boolean }>();
    function tag(err: unknown, source: FailureSource, isInputError: (err: unknown) => boolean = isSnowflakeInputError): never {
      if (typeof err === 'object' && err !== null && !failureSources.has(err)) failureSources.set(err, { source, isInputError });
      throw err;
    }
    const queryLog: Omit<QueryLogContext, 'connectionId'> = { orgId: dashboard.orgId, userId: requesterId, actingUserId, purpose: 'dashboard-refresh', dashboardId: dashboard.id, skipLimitCheck: true };

    // The end of the last call queued on each session client. Those adapters run a client's calls one after
    // another and count a call's wait for its turn against its limit: queued here instead, each query's
    // deadline, its time in the history and its warehouse-limit usage start when it does.
    const turns = new WeakMap<OtherEngineClient, Promise<unknown>>();
    // Once two widgets in a row on a client hit their limit, the queries still queued behind them fail unsent:
    // whatever stalled both (a lock, say) would most likely stall each, and the refresh would hold the
    // database for one limit after another. One slow widget alone (the role's own statement_timeout
    // included) fails only itself, and the queries behind it still run. A widget counts once however many
    // of its queries time out: a chart's grains are queued next to each other, and one slow chart is one
    // slow widget, not two.
    const consecutiveTimeouts = new WeakMap<OtherEngineClient, { count: number; widgetId?: string }>();
    function inTurn<T>(client: OtherEngineClient, widgetId: string, run: () => Promise<T>): Promise<T> {
      if (!SESSION_ENGINES.has(client.type)) return run();
      const result = (turns.get(client) ?? Promise.resolve()).then(() => {
        if ((consecutiveTimeouts.get(client)?.count ?? 0) >= 2) {
          throw new QueryTimeoutError('timeout', QUERY_DEADLINES_MS['dashboard-refresh'], { message: 'Not run: two queries before it on this connection timed out' });
        }
        return run().then(
          (value) => (consecutiveTimeouts.set(client, { count: 0 }), value),
          (err: unknown) => {
            const timedOut = err instanceof QueryTimeoutError && err.reason === 'timeout';
            const last = consecutiveTimeouts.get(client) ?? { count: 0 };
            consecutiveTimeouts.set(client, !timedOut ? { count: 0 } : last.widgetId === widgetId ? last : { count: last.count + 1, widgetId });
            throw err;
          },
        );
      });
      turns.set(client, result.catch(() => {}));
      return result;
    }

    async function runSnowflakeQuery(
      widgetId: string,
      connectionId: string | undefined,
      rawSql: string,
      queryParams: unknown,
      scope: { values: Record<string, unknown>; params: Record<string, string> },
    ) {
      const client = connectionFor(connectionId);
      const log = { ...queryLog, connectionId: resolvedIds.get(connectionId) ?? null };
      if ('dialect' in client) {
        let bound: { sql: string; binds?: QueryParams } = { sql: rawSql };
        try {
          bound = bindWidgetStatement(rawSql, queryParams, scope, client.dialect);
        } catch (err) {
          tag(err, 'input');
        }
        return inTurn(client, widgetId, () => runWholeOnOtherEngine(client, bound.sql, { params: bound.binds, log, deadline: queryDeadline('dashboard-refresh', cancel) })).catch(
          (err: unknown) => tag(err, 'warehouse', (e) => client.isInputError(e)),
        );
      }
      let bound: { sql: string; binds: (string | number | boolean | null)[] } = { sql: rawSql, binds: [] };
      try {
        bound = bindWidgetStatement(rawSql, queryParams, scope);
      } catch (err) {
        // The read-only refusal is a RefreshError: shown as refresh's own words whatever its tag.
        tag(err, 'input');
      }
      // The adapter's runQuery, as another engine's: positional rows (a repeated name is ID_2), exact
      // NUMBER, the whole result up to SAVED_SQL_MAX_ROWS or SavedSqlRowLimitError, under the same 5-minute deadline.
      return runWholeOnOtherEngine({ client }, bound.sql, { params: bound.binds, log, deadline: queryDeadline('dashboard-refresh', cancel) }).catch(
        (err: unknown) => tag(err, 'warehouse'),
      );
    }

    /**
     * Run the widget's period-level aggregate, if it declares one. This is its own
     * query over the whole window — a rate's period figure is sum(numerator) /
     * sum(denominator) and a distinct count has to be recounted, so neither can be
     * derived from the plotted buckets. A failure here leaves the previous figure
     * in place rather than failing the whole widget, and comes back as `failure`
     * (errorText's, labelled `aggregate`) for the widget's partial_error.
     */
    async function withAggregate(
      { widget, connectionId }: Refreshable,
      config: ChartConfig,
    ): Promise<{ config: ChartConfig; failure?: string }> {
      const aggregate = config.aggregate;
      if (!aggregate?.query) return { config };
      try {
        const result = await runSnowflakeQuery(
          widget.id,
          connectionId,
          aggregate.query,
          widget.queryParams,
          rangeValuesFor(widget),
        );
        const row = result.rows[0];
        if (!row) return { config };
        return {
          config: { ...config, aggregate: { ...aggregate, values: row as Record<string, number | string> } },
        };
      } catch (err) {
        return { config, failure: `aggregate: ${errorText(err, `aggregate of widget ${widget.id}`, connectionId)}` };
      }
    }

    /**
     * What a failure is logged as: refresh's own text, or the error's code, never
     * a driver's or an upstream's text (it can quote the SQL's literals, or a
     * response body).
     */
    function failureReason(err: unknown): string {
      if (err instanceof RefreshError) return err.logged;
      if (err instanceof SavedSqlRowLimitError) return err.message;
      const source = typeof err === 'object' && err !== null ? failureSources.get(err)?.source : undefined;
      if (source === 'input' && err instanceof Error) return err.message;
      const code = queryErrorCode(err);
      if (source === 'tool') return `tool error, ${toolInfrastructureCode(err) ?? code}`;
      return source === 'warehouse' ? code : `refresh error, ${code}`;
    }

    function logFailure(err: unknown, what: string) {
      // The client went away (the request's signal): nothing failed.
      if (err instanceof QueryTimeoutError && err.reason === 'aborted') {
        console.warn(`[dashboard] ${what} of dashboard ${dashboard.id} aborted`);
        return;
      }
      console.error(`[dashboard] ${what} of dashboard ${dashboard.id} failed: ${failureReason(err)}`);
    }

    /**
     * `err` as a widget result reports it: queryFailure's answer, as clientErrors allows. A failure of the
     * warehouse running the SQL on `connectionId` names that connection, when the org has several:
     * the name is the org's own label, never the driver's text.
     */
    function errorText(err: unknown, what: string, connectionId: string | undefined): string {
      const text = clientText(err, what);
      // A limit is the org's, and the row cap the widget's SQL's (clientText): neither is the connection's.
      const name = typeof err === 'object' && err !== null && !(err instanceof WarehouseLimitError) && !(err instanceof SavedSqlRowLimitError) && failureSources.get(err)?.source === 'warehouse' ? nameOf(connectionId) : undefined;
      if (!name) return text;
      return text === QUERY_FAILED_MESSAGE ? `${name} didn't answer. Try again later.` : `${name}: ${text}`;
    }

    function clientText(err: unknown, what: string): string {
      logFailure(err, what);
      // Refresh's own words, and the row cap (runWholeOnOtherEngine, every engine's): the widget's to fix.
      if (err instanceof RefreshError || err instanceof SavedSqlRowLimitError) return err.message;
      const failure = typeof err === 'object' && err !== null ? failureSources.get(err) : undefined;
      // A tool's own error, or a bind's, is the widget's to fix: shown as the SQL's is. A tool's network or upstream login failure isn't.
      const isInputError = failure?.source === 'warehouse' || failure?.source === 'tool' ? failure.isInputError : () => failure?.source === 'input';
      return queryFailure(err, {
        isInputError,
        showInputError: clientErrors.showInputError,
        failedMessage:
          failure?.source === 'tool' ? TOOL_FAILED_MESSAGE
            : failure?.source === 'tool-settings' ? TOOL_SETTINGS_FAILED_MESSAGE
              : failure?.source === 'save' ? REFRESH_SAVE_FAILED_MESSAGE
                : undefined,
      }).error;
    }

    async function refreshGranular(item: Refreshable) {
      const { widget, grains, connectionId } = item;
      const settled = await Promise.allSettled(
        grains.map((g) => runSnowflakeQuery(widget.id, connectionId, g.query, widget.queryParams, rangeValuesFor(widget))),
      );

      const resultsByKey: Record<string, { columns: string[]; rows: Record<string, unknown>[] }> = {};
      const failures: string[] = [];
      settled.forEach((outcome, i) => {
        const key = grains[i].key;
        if (outcome.status === 'fulfilled') {
          resultsByKey[key] = outcome.value;
        } else {
          failures.push(`${key}: ${errorText(outcome.reason, `grain ${key} of widget ${widget.id}`, connectionId)}`);
        }
      });

      // Every grain failing is a widget-level failure; a partial failure keeps the
      // stale rows for the broken grains and reports which ones.
      if (Object.keys(resultsByKey).length === 0) {
        // The client went away: the widget was cancelled, as a flat one is (logged as aborted, not failed).
        const reasons = settled.map((outcome) => (outcome.status === 'rejected' ? outcome.reason : undefined));
        if (reasons.every((reason) => reason instanceof QueryTimeoutError && reason.reason === 'aborted')) throw reasons[0];
        // Each grain's text is errorText's already, and each grain logged its own reason.
        throw new RefreshError(`All grains failed — ${failures.join('; ')}`, 'all grains failed');
      }

      const { config: newConfig, failure } = await withAggregate(item, buildGranularChartConfig(widget.config as ChartConfig, resultsByKey));
      if (failure) failures.push(failure);
      // The rows came back: a failed write is the app database's, not the warehouse's.
      await saveConfig(widget.id, newConfig, { complete: failures.length === 0 }).catch((err: unknown) => tag(err, 'save'));

      return {
        widget_id: widget.id,
        config: newConfig,
        ...(failures.length > 0 ? { partial_error: failures.join('; ') } : {}),
      };
    }

    async function refreshOne(item: Refreshable) {
      const { widget, ds, grains, connectionId } = item;
      if (grains.length > 0) {
        return refreshGranular(item);
      }
      if (!ds) {
        throw new RefreshError(`Widget ${widget.id} has no data source`);
      }

      let queryResult: { columns: string[]; rows: Record<string, unknown>[] };

      if (ds.kind === 'sql' || ds.kind === 'snowflake') {
        queryResult = await runSnowflakeQuery(widget.id, connectionId, ds.query, ds.queryParams, rangeValuesFor(widget));
      } else {
        // The app database's errors (loading the org's connectors) are not the tool's, nor the warehouse's.
        queryResult = await fetchToolWidgetData(dashboard.orgId, ds, filterDefs, filterValues).catch((err: unknown) =>
          err instanceof DrizzleQueryError ? tag(err, 'tool-settings') : tag(err, 'tool', isToolInputError),
        );
      }

      let newConfig = buildWidgetConfig(widget.type, widget.config, queryResult);
      let failure: string | undefined;
      if (widget.type === 'chart') {
        ({ config: newConfig, failure } = await withAggregate(item, newConfig as ChartConfig));
      }
      // The rows came back: a failed write is the app database's, not the warehouse's.
      await saveConfig(widget.id, newConfig, { complete: !failure }).catch((err: unknown) => tag(err, 'save'));

      return { widget_id: widget.id, config: newConfig, ...(failure ? { partial_error: failure } : {}) };
    }

    async function runItem(item: Refreshable) {
      try {
        return await refreshOne(item);
      } catch (err) {
        return {
          widget_id: item.widget.id,
          error: errorText(err, `widget ${item.widget.id}`, item.connectionId),
        };
      }
    }

    // Rate-limited sources (e.g. Front) refresh serially to respect their
    // process-global request spacing; everything else refreshes concurrently.
    const serialItems = refreshable.filter((r) => r.ds && isRateLimitedSource(r.ds));
    const parallelItems = refreshable.filter((r) => !(r.ds && isRateLimitedSource(r.ds)));

    const parallelResults = await Promise.all(parallelItems.map(runItem));
    const serialResults: Array<Awaited<ReturnType<typeof runItem>>> = [];
    for (const item of serialItems) {
      serialResults.push(await runItem(item));
    }

    return { results: [...parallelResults, ...serialResults], widgets };
  } finally {
    await Promise.allSettled(opened.map((o) => o.client.close()));
  }
}
