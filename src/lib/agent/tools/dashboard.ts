import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { db } from '@/lib/db';
import { dashboards, dashboardWidgets } from '@/lib/db/schema';
import { and, DrizzleQueryError, eq, max } from 'drizzle-orm';
import { WidgetPosition, ChartConfig, ChartGranularity, ChartGranularityOption, KPIConfig, TableData, ChartType, DashboardFilterDefinition, WidgetDataSource } from '@/types';
import { CHART_COLORS } from '@/lib/charts/config';
import { chartSeriesSpecSchema, seriesProblem } from '@/lib/charts/series';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { QueryLogContext } from '@/lib/warehouse/query-log';
import { queryDeadline } from '@/lib/warehouse/deadlines';
import { coerceWidgetDataSource, fetchToolWidgetData, widgetHasSql, widgetSqlSource, DASHBOARD_DATA_SOURCE_TOOLS } from '@/lib/dashboards/data-sources';
import { isToolInputError, TOOL_FAILED_MESSAGE, TOOL_SETTINGS_FAILED_MESSAGE, toolInfrastructureCode } from '@/lib/dashboards/data-sources/tool-failure';
import { granularityQueries, resolveGranularityOption } from '@/lib/dashboards/granularity';
import { buildWidgetConfig } from '@/lib/dashboards/widget-config';
import { canonicalChartKeys, mergeChartConfig, mergeRefreshedConfig } from '@/lib/dashboards/config-merge';
import { lintKpiQueryResult, lintWidget, type WidgetLintFinding } from '@/lib/dashboards/widget-lint';
import { bindRange, widgetTimeRange } from '@/lib/dashboards/time-range';
import { bindWidgetStatement, normalizeFilterValues, NotReadOnlyQueryError } from '@/lib/dashboards/refresh';
import { getPromptSemantic } from '@/lib/org-config/current';
import { resolveConnectionId } from '@/lib/warehouse/adapters/snowflake/resolve';
import { runSnowflakeIsAnother, type RunConnection, type RunConnections } from '@/lib/warehouse/run-connections';
import { runWholeOnOtherEngine, SavedSqlRowLimitError } from '@/lib/warehouse/saved-sql';
import { queryFailure } from '@/lib/warehouse/query-failure';
import { isQueryInputError, queryErrorCode } from '@/lib/warehouse/query-errors';
import type { ConnectionType } from '@/lib/warehouse/settings';
import { rowsInputJsonSchema, rowsInputSchema, toRowObjects } from './tabular';
import { ANNOTATION_LIMITS } from '@/lib/story/schema';
import { onRunDashboard } from './run-dashboard-scope';

// ── Schemas ──────────────────────────────────────────────────

const dataSourceFilterBindingSchema = z.object({
  column: z.string().describe('Column in the returned rows to filter on'),
  param: z.string().describe('Dashboard filter param_name supplying the value'),
  op: z.enum(['eq', 'in', 'gte', 'lt']).optional().describe('Comparison; defaults to in for multi_select filters, otherwise eq'),
});

const widgetDataSourceSchema = z.union([
  z.object({
    kind: z.literal('snowflake'),
    query: z.string(),
    queryParams: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    kind: z.literal('tool'),
    // Constrain to the registered adapter set so unknown/broader tools are
    // rejected at write time rather than failing opaquely on the next refresh.
    tool: z.enum(DASHBOARD_DATA_SOURCE_TOOLS as [string, ...string[]]).describe('Dashboard-eligible tool name'),
    args: z.record(z.string(), z.any()).describe('Static tool arguments (the call that produced the data)'),
    argBindings: z.record(z.string(), z.string()).optional().describe('Maps tool-arg-name -> filter param_name for fetch-time push-down'),
    postFilters: z.array(dataSourceFilterBindingSchema).optional().describe('Predicates applied to returned rows after fetch'),
  }),
]);

export const addDashboardWidgetSchema = z.object({
  dashboard_id: z.string().describe('UUID of the dashboard'),
  type: z.enum(['chart', 'kpi', 'table']).describe('Widget type'),
  title: z.string().describe('Widget title'),
  config: z.record(z.string(), z.any()).describe('Widget configuration (ChartConfig, KPIConfig, or TableData)'),
  data: rowsInputSchema.transform((value) => toRowObjects(value)).optional().describe('Inline data for the widget: row objects, or a run_sql result {columns, rows} as-is'),
  query: z.string().optional().describe('SQL query for refreshing the widget data'),
  query_params: z.record(z.string(), z.string()).optional().describe('Filter bindings: each key is a `:placeholder` name in `query` (no colon) and must match a filter param_name. Values are unused; repeat the name.'),
  data_source: widgetDataSourceSchema.optional().describe('Non-Snowflake data source for refresh (a tool with a dashboard data source). Use instead of query for tool-backed widgets.'),
  connection: z.string().optional().describe("With two or more connections: the connection the widget's SQL ran on. Ignored with one."),
  // Grid cells, as PATCH on a widget requires: a fraction is a tool error, not a widget its resize can't save.
  position: z.object({
    x: z.int(),
    y: z.int(),
    w: z.int(),
    h: z.int(),
  }).optional().describe('Grid position { x, y, w, h }. Auto-calculated if omitted.'),
}).refine(
  (a) => !(a.data_source && (a.query !== undefined || a.query_params !== undefined)),
  {
    // No engine named: the query runs on the widget's connection, of any engine.
    message:
      'A widget refreshes from exactly one source: provide data_source (tool-backed) OR query/query_params (SQL), not both.',
    path: ['data_source'],
  },
);

export const updateDashboardWidgetSchema = z.object({
  widget_id: z.string().describe('UUID of the widget to update'),
  title: z.string().optional().describe('New title'),
  config: z.record(z.string(), z.any()).optional().describe('Config fields to change, merged into the current config; null removes a field'),
  data: rowsInputSchema.transform((value) => toRowObjects(value)).optional().describe('Updated inline data: row objects, or a run_sql result {columns, rows} as-is'),
  query: z.string().optional().describe('Updated SQL query'),
  query_params: z.record(z.string(), z.string()).optional().describe('Filter bindings: each key is a `:placeholder` name in `query` (no colon) and must match a filter param_name, e.g. { "region": "region" }. Values are unused; repeat the name.'),
  data_source: widgetDataSourceSchema.optional().describe('Updated non-Snowflake data source for refresh'),
  connection: z.string().optional().describe("With two or more connections: the connection the edit's SQL ran on. Ignored with one."),
  // Grid cells, as PATCH on a widget requires: a fraction is a tool error, not a widget its resize can't save.
  position: z.object({
    x: z.int(),
    y: z.int(),
    w: z.int(),
    h: z.int(),
  }).optional().describe('New grid position'),
}).refine(
  (a) => !(a.data_source && (a.query !== undefined || a.query_params !== undefined)),
  {
    // No engine named: the query runs on the widget's connection, of any engine.
    message:
      'A widget refreshes from exactly one source: provide data_source (tool-backed) OR query/query_params (SQL), not both.',
    path: ['data_source'],
  },
);

export const removeDashboardWidgetSchema = z.object({
  widget_id: z.string().describe('UUID of the widget to remove'),
});

export const validateDashboardWidgetsSchema = z.object({
  dashboard_id: z.string().describe('UUID of the dashboard to validate'),
  widget_ids: z.array(z.string()).optional().describe('Optional subset of widget IDs to validate. Defaults to all widgets with queries.'),
});

export const setDashboardFiltersSchema = z.object({
  dashboard_id: z.string().describe('UUID of the dashboard'),
  filters: z.array(z.object({
    id: z.string().describe('Unique filter ID (e.g. "region", "date_range")'),
    label: z.string().describe('Display label (e.g. "Region")'),
    type: z.enum(['select', 'multi_select', 'date_range']).describe('Filter control type'),
    param_name: z.string().describe('Matches :param_name placeholders in widget queries'),
    default_value: z.any().describe('Default selection'),
    possible_values: z.array(z.string()).optional().describe('Options for select/multi_select filters'),
    required: z.boolean().default(false).describe('Whether the filter can be cleared'),
  })).describe('Filter definitions'),
});

// ── Tool Definitions ─────────────────────────────────────────

export const dashboardTools = [
  {
    name: 'add_dashboard_widget',
    description: `Add a chart, KPI card, or data table to the dashboard.

For CHARTS, config should contain:
- type: "line" | "bar" | "pie" | "scatter" | "area"
- xAxis: column name for X axis
- yAxis: column name(s) for Y axis (string or string[] for multi-series)
- title: chart title
- colors: optional hex color array
- stacked: optional boolean for stacked bar/area
- showTotal: optional boolean for line or grouped bar charts whose series split one measure by a dimension (the parts add up): the tooltip adds a Total row. Automatic for stacked bars; never for unrelated metrics
- series: optional [{ key, type?: "bar"|"line", axis?: "left"|"right" }] for bar and line charts whose yAxis columns are on different scales (a count and a rate): axis "right" adds a second y axis, type "line" draws a bar chart's series as a line. key is a yAxis column; unlisted series use the chart type on the left axis
- data: the chart data as array of objects, or a run_sql result {columns, rows} as-is
- granularity: optional time-bucket toggle, see below

TIME-BUCKET TOGGLE (daily/weekly/monthly, like Grafana or Amplitude). Instead of
building one widget per grain, give a chart a "granularity" block and the widget
renders a segmented control:
  granularity: {
    active: "day",
    options: [
      { key: "day",   label: "Daily",   query: "<SQL>", data: [...] },
      { key: "week",  label: "Weekly",  query: "<SQL>", data: [...] },
      { key: "month", label: "Monthly", query: "<SQL>", data: [...] }
    ]
  }
The grain only sets the BUCKET SIZE. The WINDOW comes from the dashboard's time
range picker: every grain's query must filter on :range_start / :range_end (see
TIME RANGE below), never on a hardcoded "last N days".
Each grain needs its OWN query and its OWN rows. Never roll a coarser grain up
from a finer one in the client: a distinct-count cannot be summed (adding seven
daily unique-user counts double-counts anyone who returned during the week), so
each grain must recount inside its own bucket. Grains may each set xAxis/yAxis
if their column names differ; otherwise they inherit the chart's.

For KPI CARDS, config should contain:
- label: metric name (e.g. "Total Revenue")
- value: the metric value
- format: "number" | "currency" | "percent"
- prefix/suffix: e.g. "$" or "%"
- comparisonValue: previous period value
- comparisonLabel: e.g. "vs last month"
- trend: "up" | "down" | "flat"

For TABLES, config should contain:
- columns: array of column names
- rows: array of row objects, or arrays in column order (a run_sql result's rows)

TIME RANGE. Every dashboard has a built-in time range picker (Last day, Last
week, ... Last year, or custom). Its bounds bind into any widget SQL that references
:range_start and :range_end (inclusive 'YYYY-MM-DD' dates, the end already being
the last complete day). They bind automatically — do NOT list them in
query_params and do NOT create your own date filter for this. Any time-series or
period-scoped widget must use them instead of a hardcoded window, or changing the
picker silently does nothing:
  WHERE date_col BETWEEN TO_DATE(:range_start) AND TO_DATE(:range_end)
Hardcode a window (DATEADD(day, -30, ...)) only when the user explicitly asks for
a fixed window that should ignore the picker, and then say so in the title.

Always provide the SQL query in the "query" field so the dashboard can refresh data.`,
    input_schema: {
      type: 'object' as const,
      properties: {
        dashboard_id: { type: 'string', description: 'Dashboard UUID' },
        type: {
          type: 'string',
          enum: ['chart', 'kpi', 'table'],
          description: 'Widget type',
        },
        title: { type: 'string', description: 'Widget title' },
        config: {
          type: 'object',
          description: 'Widget configuration object (ChartConfig, KPIConfig, or TableData)',
        },
        data: rowsInputJsonSchema('Inline data for the widget: row objects, or a run_sql result {columns, rows} passed as-is'),
        query: {
          type: 'string',
          description: 'SQL query for data refresh (Snowflake widgets only)',
        },
        query_params: {
          type: 'object',
          description: 'Declares which `:placeholder` names in `query` are bound to dashboard filters, e.g. { "region": "region" }. Each KEY is a placeholder name without the colon, and it must exactly match the param_name of a filter defined by set_dashboard_filters — the filter value is looked up by that name. Placeholders not listed here are left in the SQL untouched. The map values are not read by the runtime; repeat the name. Omit for tool-backed widgets and use data_source.argBindings/postFilters instead.',
        },
        data_source: {
          type: 'object',
          description: 'Non-Snowflake data source for refresh. For tool-backed widgets use { "kind": "tool", "tool": "<tool_name>", "args": {...}, "argBindings": { "<toolArg>": "<filterParam>" }, "postFilters": [{ "column": "...", "param": "..." }] }. Omit query/query_params when using data_source.',
        },
        position: {
          type: 'object',
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            w: { type: 'integer' },
            h: { type: 'integer' },
          },
          description: 'Grid position. Auto-calculated if omitted.',
        },
      },
      required: ['dashboard_id', 'type', 'title', 'config'],
    },
  },
  {
    name: 'update_dashboard_widget',
    description: 'Update an existing dashboard widget. Pass only the fields you want to change.',
    input_schema: {
      type: 'object' as const,
      properties: {
        widget_id: { type: 'string', description: 'Widget UUID' },
        title: { type: 'string', description: 'New title' },
        config: { type: 'object', description: 'Config fields to change, merged into the current config one level deep: top-level fields you leave out are kept (aggregate, seriesColors, annotations, granularity, ...). A field you send replaces the stored one whole, so to change part of aggregate, granularity or annotations send all of it (refreshed grain rows and aggregate values are kept while their SQL is unchanged). Set a field to null to remove it. Refreshed rows are dropped when query, query_params, data_source or timeRange changes.' },
        data: rowsInputJsonSchema('Updated data: row objects, or a run_sql result {columns, rows} passed as-is'),
        query: { type: 'string', description: 'Updated SQL query' },
        query_params: {
          type: 'object',
          description: 'Replacement filter bindings for the widget, e.g. { "model": "model" }. Each KEY is a `:placeholder` name in `query` without the colon, and must exactly match a filter param_name from set_dashboard_filters. Replaces the existing map wholesale — include every binding you want to keep. Map values are not read by the runtime; repeat the name.',
        },
        data_source: {
          type: 'object',
          description: 'Updated non-Snowflake data source for refresh (see add_dashboard_widget).',
        },
        position: {
          type: 'object',
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            w: { type: 'integer' },
            h: { type: 'integer' },
          },
          description: 'New grid position',
        },
      },
      required: ['widget_id'],
    },
  },
  {
    name: 'remove_dashboard_widget',
    description: 'Remove a widget from the dashboard.',
    input_schema: {
      type: 'object' as const,
      properties: {
        widget_id: { type: 'string', description: 'Widget UUID to remove' },
      },
      required: ['widget_id'],
    },
  },
  {
    name: 'validate_dashboard_widgets',
    description: `Run every widget's SQL query against Snowflake using the dashboard's current filter values and report which widgets return data, which are empty, and which errored.

CALL THIS TOOL AT THE END OF YOUR TURN whenever you have added, updated, or removed a widget, or changed the dashboard filters. It is the final safety check that confirms your changes did not break data flow into any chart, KPI, or table.

If any widget is empty or errored, fix the offending widget (usually by rewriting its query or query_params) and re-run validate_dashboard_widgets until all widgets pass. Only then respond to the user.

Each widget is also checked statically against the shared data rules (SQL that ignores the dashboard time range, literal dates that freeze on refresh, a tool-backed KPI without config.metric, a KPI comparisonValue typed into the config instead of returned by its query, and the semantic layer's rules for its cubes, metrics and tables, ...). Those come back as "warnings" on the widget. Fix them too, unless the user explicitly asked for that shape; in that case say so in your reply.

A chart's aggregate query runs too. A chart with grain queries (granularity) runs them instead of its query or tool, as a refresh does, and its row_count is the shown grain's. An error names each statement that failed: "query: ...", "granularity:<key>: ..." or "aggregate: ...".

Returns an array of { widget_id, title, type, status: "ok" | "empty" | "error", row_count?, error?, warnings? } — one entry per validated widget.`,
    input_schema: {
      type: 'object' as const,
      properties: {
        dashboard_id: { type: 'string', description: 'Dashboard UUID' },
        widget_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of widget IDs to validate. Defaults to all widgets with queries.',
        },
      },
      required: ['dashboard_id'],
    },
  },
  {
    name: 'set_dashboard_filters',
    description: `Define interactive filter controls for the dashboard. Filters let users interactively filter data across multiple widgets.

Each filter creates a UI control (dropdown, date range picker) in a bar above the dashboard grid. Widgets opt-in to filters by using :param_name placeholders in their SQL queries and declaring the matching param names in query_params.

Example: A "Region" filter with param_name "region" will affect any widget whose query contains :region and whose query_params includes "region".`,
    input_schema: {
      type: 'object' as const,
      properties: {
        dashboard_id: { type: 'string', description: 'Dashboard UUID' },
        filters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Unique filter ID' },
              label: { type: 'string', description: 'Display label' },
              type: { type: 'string', enum: ['select', 'multi_select', 'date_range'], description: 'Control type' },
              param_name: { type: 'string', description: 'Matches :param_name in widget queries' },
              default_value: { description: 'Default value' },
              possible_values: { type: 'array', items: { type: 'string' }, description: 'Options for select/multi_select' },
              required: { type: 'boolean', description: 'Whether the filter can be cleared' },
            },
            required: ['id', 'label', 'type', 'param_name', 'default_value'],
          },
          description: 'Filter definitions',
        },
      },
      required: ['dashboard_id', 'filters'],
    },
  },
];

// ── Auto-position Logic ──────────────────────────────────────

function getDefaultSize(type: string): { w: number; h: number } {
  switch (type) {
    case 'kpi': return { w: 3, h: 2 };
    case 'table': return { w: 6, h: 4 };
    case 'chart':
    default: return { w: 6, h: 4 };
  }
}

async function autoPosition(dashboardId: string, type: string): Promise<WidgetPosition> {
  // Layout uses CSS Grid auto-flow, so x/y are not used for positioning.
  // We just need the default size for the widget type.
  const { w, h } = getDefaultSize(type);
  return { x: 0, y: 0, w, h };
}

// ── Normalize Config ─────────────────────────────────────────

/**
 * Turn columnar data the agent passed inside a widget config (a chart's data,
 * each grain's data, a table's rows) into row objects, so stored configs keep
 * the shape the renderer and refresh read. Top-level `data` is normalized by the
 * input schema; everything else here is unchanged.
 */
export function normalizeColumnarConfig<T extends Record<string, unknown>>(type: string, config: T): T {
  if (type === 'table') {
    const { columns, rows } = config;
    if (Array.isArray(columns) && Array.isArray(rows) && rows.some(Array.isArray)) {
      // Not converted (e.g. a mix of arrays and objects): keep the rows for the widget's own validation.
      const converted = toRowObjects({ columns, rows });
      if (Array.isArray(converted)) return { ...config, rows: converted } as T;
    }
    return config;
  }
  if (type !== 'chart') return config;
  const next: Record<string, unknown> = { ...config };
  if (config.data !== undefined) next.data = toRowObjects(config.data);
  const granularity = config.granularity as { options?: unknown } | undefined;
  if (granularity && Array.isArray(granularity.options)) {
    next.granularity = {
      ...granularity,
      options: granularity.options.map((option) =>
        option && typeof option === 'object' && (option as { data?: unknown }).data !== undefined
          ? { ...option, data: toRowObjects((option as { data?: unknown }).data) }
          : option,
      ),
    };
  }
  return next as T;
}

/**
 * The ChartConfig fields normalizeChartConfig doesn't rebuild, kept as given.
 * Checked only where the agent sends them; null removes the field on update.
 */
const annotationLabel = z.string().max(ANNOTATION_LIMITS.label).optional();
const chartPassThroughSchema = z.object({
  aggregate: z.object({
    label: z.string(),
    query: z.string().optional(),
    // Refresh stores SQL NULL as null, and the agent may echo the config back.
    values: z.record(z.string(), z.union([z.number(), z.string()]).nullable()).optional(),
    suffix: z.string().optional(),
    note: z.string().optional(),
  }),
  seriesColors: z.record(z.string(), z.string()),
  series: z.array(chartSeriesSpecSchema),
  // Same caps as generate_chart's (ANNOTATION_LIMITS): the chart lays the labels out in a bounded strip.
  annotations: z.object({
    referenceLines: z.array(z.object({ y: z.number(), label: annotationLabel })).max(ANNOTATION_LIMITS.referenceLines).optional(),
    bands: z.array(z.object({ axis: z.enum(['x', 'y']), from: z.union([z.string(), z.number()]), to: z.union([z.string(), z.number()]), label: annotationLabel })).max(ANNOTATION_LIMITS.bands).optional(),
    events: z.array(z.object({ x: z.union([z.string(), z.number()]), label: annotationLabel })).max(ANNOTATION_LIMITS.events).optional(),
    highlights: z.array(z.object({ x: z.union([z.string(), z.number()]), series: z.string().optional(), label: annotationLabel })).max(ANNOTATION_LIMITS.highlights).optional(),
  }),
  takeaway: z.string(),
  sankey: z.object({ sourceKey: z.string(), targetKey: z.string(), valueKey: z.string() }),
  timeRange: z.object({ preset: z.string(), start: z.string(), end: z.string() }),
  yDomain: z.tuple([z.number(), z.number()]),
  horizontal: z.boolean(),
  categoryWidth: z.number(),
});
const CHART_PASS_THROUGH_KEYS = Object.keys(chartPassThroughSchema.shape) as (keyof typeof chartPassThroughSchema.shape)[];

function checkPassThroughFields(sent: Record<string, unknown>): void {
  for (const key of CHART_PASS_THROUGH_KEYS) {
    if (sent[key] === undefined || sent[key] === null) continue;
    const parsed = chartPassThroughSchema.shape[key].safeParse(sent[key]);
    if (!parsed.success) throw new Error(`Invalid chart config field "${key}": ${parsed.error.issues.map((i) => `${i.path.join('.') || key}: ${i.message}`).join('; ')}`);
  }
}

/** Whether the rows a refresh stored still answer the widget's SQL after an update. */
interface StoredRowsFit {
  /** query_params and data_source unchanged: every query binds and runs as before. */
  bindings: boolean;
  /** The widget's own query unchanged: its top-level rows still answer it. */
  query: boolean;
}

/**
 * Build the stored chart config from the agent's. On update `stored` is the
 * widget's current config: what the agent leaves out is kept (an aggregate from
 * the UI or a certification proposal, the rows a refresh filled in), so a
 * colour-only edit doesn't reset the chart. Refreshed rows are kept only while
 * the SQL, bindings and time range behind them are unchanged.
 */
function normalizeChartConfig(agentConfig: Record<string, unknown>, data?: Record<string, unknown>[], stored?: ChartConfig | null, fit: StoredRowsFit = { bindings: true, query: true }): ChartConfig {
  const sent = canonicalChartKeys(agentConfig);
  checkPassThroughFields(sent);
  const { config, keepRows } = mergeChartConfig(stored, sent, fit.bindings);
  const chartType = (config.type || 'bar') as ChartType;
  const xAxis = (config.xAxis || '') as string;
  const yAxis = (config.yAxis || '') as string | string[];
  // An edit that left series out can still trip over the stored list (a new
  // type, a trimmed yAxis): say how to clear it, or the agent retries the same edit.
  const seriesHint = (issue: string) => sent.series === undefined ? `${issue.replace(/\.$/, '')}; send series: null to drop the stored list.` : issue;
  const seriesIssue = seriesProblem({ type: chartType, yAxis, series: config.series as ChartConfig['series'], horizontal: config.horizontal as boolean | undefined }, 'yAxis');
  if (seriesIssue) throw new Error(`Invalid chart config field "series": ${seriesHint(seriesIssue)}`);
  const title = (config.title || '') as string;
  const colors = (config.colors as string[]) || CHART_COLORS;
  const stacked = (config.stacked as boolean) || false;
  const showTotal = Boolean(config.showTotal);
  const chartData = (sent.data as Record<string, unknown>[]) || data || (sent.data === null || !(keepRows && fit.query) ? undefined : stored?.data) || [];
  const granularity = normalizeGranularity(config.granularity, keepRows ? stored?.granularity : undefined);
  // A grain with its own yAxis draws the same series list (resolveChartConfig): its keys must be that grain's columns too.
  for (const option of granularity?.options ?? []) {
    if (!option.yAxis) continue;
    const grainIssue = seriesProblem({ type: chartType, yAxis: option.yAxis, series: config.series as ChartConfig['series'], horizontal: config.horizontal as boolean | undefined }, 'yAxis');
    if (!grainIssue) continue;
    // A grain that renames its y columns (documented for add_dashboard_widget) can't
    // share a series list keyed by name: say so, or the agent retries another key.
    const grainYs = Array.isArray(option.yAxis) ? option.yAxis : [option.yAxis];
    const chartYs = Array.isArray(yAxis) ? yAxis : [yAxis];
    const renamed = grainYs.length !== chartYs.length || grainYs.some((y) => !chartYs.includes(y));
    const issue = renamed
      ? `${grainIssue.replace(/\.$/, '')}. series needs the same y column names in every grain (the chart's: ${chartYs.join(', ')}); alias them in the grain SQL.`
      : grainIssue;
    throw new Error(`Invalid chart config field "series" for grain "${option.key}": ${seriesHint(issue)}`);
  }

  const passThrough: Partial<ChartConfig> = {};
  for (const key of CHART_PASS_THROUGH_KEYS) {
    if (config[key] !== undefined) Object.assign(passThrough, { [key]: config[key] });
  }

  return {
    type: chartType,
    data: chartData as { [key: string]: string | number }[],
    xAxis,
    yAxis,
    title,
    colors,
    stacked,
    ...(showTotal ? { showTotal } : {}),
    ...(granularity ? { granularity } : {}),
    ...passThrough,
  };
}

/**
 * Accept a grain toggle spec from the agent. Grains are dropped rather than
 * half-built if they lack a key — a grain the toggle can't address is unreachable.
 * A grain re-sent without rows keeps the stored grain's while its SQL is the same.
 */
function normalizeGranularity(raw: unknown, stored?: ChartGranularity): ChartGranularity | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const spec = raw as Record<string, unknown>;
  const rawOptions = Array.isArray(spec.options) ? spec.options : [];

  const options: ChartGranularityOption[] = rawOptions
    .map((entry) => entry as Record<string, unknown>)
    .filter((entry) => typeof entry?.key === 'string' && entry.key.length > 0)
    .map((entry) => ({
      key: entry.key as string,
      label: (entry.label as string) || (entry.key as string),
      data: ((entry.data as Record<string, unknown>[])
        ?? stored?.options?.find((o) => o.key === entry.key && o.query === entry.query)?.data
        ?? []) as { [key: string]: string | number }[],
      ...(typeof entry.query === 'string' ? { query: entry.query } : {}),
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      ...(typeof entry.x_axis === 'string' || typeof entry.xAxis === 'string'
        ? { xAxis: (entry.x_axis ?? entry.xAxis) as string }
        : {}),
      ...(entry.y_axis || entry.yAxis
        ? { yAxis: (entry.y_axis ?? entry.yAxis) as string | string[] }
        : {}),
    }));

  if (options.length === 0) return undefined;

  const requestedActive = spec.active as string | undefined;
  const active = options.some((o) => o.key === requestedActive)
    ? (requestedActive as string)
    : options[0].key;

  return { active, options };
}

// ── Tool Executors ───────────────────────────────────────────

interface PopulateResult {
  config: ChartConfig | KPIConfig | TableData;
  /** Set when the live fetch failed; surfaced to the agent so it isn't silent. */
  warning?: string;
}

/**
 * For tool-backed widgets, fetch live data from the data source and build the
 * rendered config so the widget shows data immediately on creation/update — no
 * manual refresh required. Uses the dashboard's current filter values. Falls back
 * to the agent-provided config if the live fetch fails, returning a `warning` so
 * the caller can surface that the widget was saved but is not yet populated
 * (e.g. expired credentials, access denied, unreachable API).
 */
async function populateFromToolSource(
  dashboardId: string,
  orgId: string,
  type: string,
  baseConfig: ChartConfig | KPIConfig | TableData,
  dataSource: WidgetDataSource | undefined,
): Promise<PopulateResult> {
  if (!dataSource || dataSource.kind !== 'tool') return { config: baseConfig };
  try {
    const [dashboard] = await db
      .select({
        filterDefinitions: dashboards.filterDefinitions,
        filterValues: dashboards.filterValues,
      })
      .from(dashboards)
      .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));
    const filterDefs = (dashboard?.filterDefinitions as DashboardFilterDefinition[] | null) ?? [];
    const filterValues = (dashboard?.filterValues as Record<string, unknown>) ?? {};
    const result = await fetchToolWidgetData(orgId, dataSource, filterDefs, filterValues);
    return { config: buildWidgetConfig(type, baseConfig, result) };
  } catch (err) {
    const infrastructureCode = toolInfrastructureCode(err);
    console.error(`[dashboard] auto-populate from "${dataSource.tool}" failed: ${infrastructureCode ?? queryErrorCode(err)}`);
    const appDatabase = err instanceof DrizzleQueryError;
    const detail = queryFailure(err, {
      isInputError: () => !appDatabase && infrastructureCode === undefined,
      // The app database's isn't the warehouse's either.
      failedMessage: appDatabase ? TOOL_SETTINGS_FAILED_MESSAGE : TOOL_FAILED_MESSAGE,
    }).error;
    // Nothing in the data_source args or credentials fixes the app database: its message already says to try again later.
    const advice = appDatabase ? '' : ' Run validate_dashboard_widgets to diagnose, then fix the data_source args or credentials.';
    return {
      config: baseConfig,
      warning: `Widget saved, but fetching live data from "${dataSource.tool}" failed: ${detail.replace(/\.?$/, '.')}${advice}`,
    };
  }
}

/**
 * The connection to record on a widget the agent writes SQL to: the run's (its
 * SQL tools ran the query on it, W.8). Nothing when the write sets no SQL or
 * the run's connection isn't known, so the widget keeps the one it has.
 */
/** Each SQL text (with its params) a refresh of the widget runs, as comparable strings. */
function widgetSqlKeys(widget: { config: unknown; query: string | null; queryParams: Record<string, string> | null; dataSource: WidgetDataSource | null }): string[] {
  const keys: string[] = [];
  const ds = coerceWidgetDataSource(widget);
  if (ds && ds.kind !== 'tool') {
    const params = Object.entries(ds.queryParams ?? {}).sort(([a], [b]) => a.localeCompare(b));
    keys.push(JSON.stringify(['source', ds.query, params, ds.kind === 'sql' ? ds.connectionId ?? null : null]));
  }
  const config = widget.config && typeof widget.config === 'object' ? widget.config as ChartConfig : null;
  for (const { query } of config ? granularityQueries(config) : []) keys.push(JSON.stringify(['grain', query]));
  if (config?.aggregate?.query) keys.push(JSON.stringify(['aggregate', config.aggregate.query]));
  return keys;
}

/** Whether `next` runs SQL that `current` doesn't: only that SQL ran on the run's connection. Removing SQL writes none. */
function writesNewSql(current: Parameters<typeof widgetSqlKeys>[0], next: Parameters<typeof widgetSqlKeys>[0]): boolean {
  const before = new Set(widgetSqlKeys(current));
  return widgetSqlKeys(next).some((key) => !before.has(key));
}

function writtenConnection(
  widget: { type: string; config: unknown; query: string | null; queryParams: Record<string, string> | null; dataSource: WidgetDataSource | null },
  setsSql: boolean,
  runConnectionId: string | undefined,
): { connectionId?: string } {
  return runConnectionId !== undefined && setsSql && widgetHasSql(widget) ? { connectionId: runConnectionId } : {};
}

/**
 * The connection a write's SQL ran on, which the widget is saved on: with two or more
 * connections, the one the call names (run_sql's `connection`), which must be one of the run's;
 * else the run's.
 */
function sqlRanOn(tool: string, named: string | undefined, runConnectionId: string | undefined, connections: readonly RunConnection[] | undefined): string | undefined {
  if (!connections || connections.length < 2) return runConnectionId;
  if (named === undefined) throw new Error(`connection is required when ${tool} writes SQL: the connection the SQL ran on (its run_sql \`connection\`).`);
  if (!connections.some((c) => c.id === named)) throw new Error(`No connection "${named}". Use one of: ${connections.map((c) => c.id).join(', ')}.`);
  return named;
}

type StoredWidgetSql = Parameters<typeof widgetSqlKeys>[0] & { type: string; connectionId: string | null };

/**
 * Every statement a refresh of the widget runs, labelled as widget-lint labels them: a chart with grains runs
 * each grain's and never its query or tool (refreshOne → refreshGranular), else the query; then the aggregate.
 * A grain or the aggregate binds the widget's own params.
 */
function refreshStatements(widget: StoredWidgetSql) {
  const ds = coerceWidgetDataSource(widget);
  const sqlSource = widgetSqlSource(widget);
  const chart = widget.type === 'chart' && widget.config ? (widget.config as ChartConfig) : null;
  const grains = chart ? granularityQueries(chart) : [];
  const statements: { label: string; sql: string; queryParams: unknown }[] = [
    ...(sqlSource && grains.length === 0 ? [{ label: 'query', sql: sqlSource.query, queryParams: sqlSource.queryParams }] : []),
    ...grains.map((g) => ({ label: `granularity:${g.key}`, sql: g.query, queryParams: widget.queryParams })),
    // An inline chart's aggregate isn't refreshed (refresh skips a widget with no source or grain), so it isn't run.
    ...(chart?.aggregate?.query && (ds || grains.length > 0) ? [{ label: 'aggregate', sql: chart.aggregate.query, queryParams: widget.queryParams }] : []),
  ];
  return { sqlSource, chart, grains, statements };
}

/** What add_dashboard_widget test-runs a widget's SQL with: the run's clients (ConnectorContext). */
export interface WidgetTestRun {
  snowflake?: SnowflakeClient | null;
  log?: QueryLogContext;
  /** The run's (ConnectorContext.signal): it cancels the test run. */
  signal?: AbortSignal;
}

/**
 * Test-runs a new widget's SQL before it is saved, as save_app_query does: every statement its refresh
 * runs, bound as it binds them (bindWidgetStatement, with its read-only check), on the connection the widget is
 * saved on. Otherwise SQL named on the wrong connection was saved, and only validation at the end of the turn
 * found it. Any failure throws, in validation's words, so nothing is written.
 */
async function testRunWidgetSql(
  widget: StoredWidgetSql,
  filterValues: Record<string, unknown>,
  runConnectionId: string | undefined,
  connections: Pick<RunConnections, 'list' | 'client'> | undefined,
  { snowflake, log, signal }: WidgetTestRun,
): Promise<void> {
  const { statements } = refreshStatements(widget);
  if (statements.length === 0) return;
  const on = widget.connectionId ?? undefined;
  const refused = (detail: string) => new Error(`The widget wasn't saved: its SQL failed when test-run${on === undefined ? '' : ` on "${on}"`}. ${detail}`);
  // As save_app_query picks its client: another engine's adapter; another Snowflake connection's own pooled login,
  // or the run's own when its client is the org default's in a run limited to picks without it.
  const otherEngine = connections?.list.find((c) => c.id === on && c.type !== 'snowflake');
  const otherSnowflake = !otherEngine && on !== undefined && (on !== runConnectionId || runSnowflakeIsAnother(connections?.list ?? [], on, snowflake)) ? on : undefined;
  const opened = otherEngine?.id ?? otherSnowflake;
  let other: Awaited<ReturnType<RunConnections['client']>>['client'] | undefined;
  if (opened !== undefined && connections) {
    try {
      other = (await connections.client(opened)).client;
    } catch (err) {
      // The connect error's text names hosts and logins: the connection's id, as validation words it, and its code logged.
      console.error(`[dashboard] Could not connect to "${opened}" to test-run a new widget: ${queryErrorCode(err)}`);
      throw refused(`The connection "${opened}" can't be used.`);
    }
  }
  const snowflakeClient = otherSnowflake !== undefined && other ? other as unknown as SnowflakeClient : snowflake;
  if (!(otherEngine && other) && !snowflakeClient) throw new Error("No Snowflake connection is available to test this widget's SQL, so it wasn't saved.");

  const range = bindRange(filterValues, widgetTimeRange(widget));
  const queryLog = log && on !== undefined ? { ...log, connectionId: on } : log;
  // Every statement runs, after a failed one too, so each broken one is reported at once.
  const failures: string[] = [];
  for (const statement of statements) {
    let step: Parameters<typeof validationFailure>[1] = 'input';
    try {
      const deadline = queryDeadline(log?.purpose ?? 'agent-run', signal);
      if (otherEngine && other) {
        const bound = bindWidgetStatement(statement.sql, statement.queryParams, range, otherEngine.dialect);
        step = otherEngine.type;
        await runWholeOnOtherEngine({ client: other }, bound.sql, { params: bound.binds, log: queryLog, deadline });
      } else {
        const { sql, binds } = bindWidgetStatement(statement.sql, statement.queryParams, range);
        step = 'snowflake';
        // As refresh runs it: the adapter's runQuery, capped at SAVED_SQL_MAX_ROWS.
        await runWholeOnOtherEngine({ client: snowflakeClient! }, sql, { params: binds, log: queryLog, deadline });
      }
    } catch (err) {
      const detail = err instanceof NotReadOnlyQueryError ? 'Query failed read-only validation.' : await validationFailure(err, step, 'new');
      failures.push(`${statement.label}: ${detail}`);
    }
  }
  if (failures.length > 0) throw refused(failures.join('; '));
}

export async function executeAddDashboardWidget(
  args: z.infer<typeof addDashboardWidgetSchema>,
  orgId: string,
  runConnectionId?: string,
  /** The run's connections (W.9): with two or more, the widget's SQL is saved, and test-run, on the one `args.connection` names. */
  connections?: Pick<RunConnections, 'list' | 'client'>,
  testRun: WidgetTestRun = {},
): Promise<{ widget_id: string; position: WidgetPosition; warning?: string }> {
  // Outside a dashboard run the id comes from the model: it must be a dashboard in the run's org.
  const [target] = await db
    .select({ id: dashboards.id, filterDefinitions: dashboards.filterDefinitions, filterValues: dashboards.filterValues })
    .from(dashboards)
    .where(and(eq(dashboards.id, args.dashboard_id), eq(dashboards.orgId, orgId)))
    .limit(1);
  if (!target) throw new Error(`Dashboard ${args.dashboard_id} not found`);

  const position = args.position ?? await autoPosition(args.dashboard_id, args.type);

  // Normalize config based on widget type
  const config = normalizeColumnarConfig(args.type, args.config);
  let finalConfig: ChartConfig | KPIConfig | TableData;
  if (args.type === 'chart') {
    finalConfig = normalizeChartConfig(config, args.data);
  } else {
    finalConfig = config as KPIConfig | TableData;
  }
  const stored = { type: args.type, config: finalConfig, query: args.query ?? null, queryParams: args.query_params ?? null, dataSource: args.data_source ?? null };
  const connectionId = widgetHasSql(stored) ? sqlRanOn('add_dashboard_widget', args.connection, runConnectionId, connections?.list) : undefined;
  // As the refresh route binds them: a cleared multi-select means all of its values.
  const filterDefs = (target.filterDefinitions as DashboardFilterDefinition[] | null) ?? [];
  const filterValues = normalizeFilterValues(filterDefs, (target.filterValues as Record<string, unknown>) ?? {});
  await testRunWidgetSql({ ...stored, connectionId: connectionId ?? null }, filterValues, runConnectionId, connections, testRun);

  // Tool-backed widgets: fetch live data now so the widget renders immediately.
  const populated = await populateFromToolSource(args.dashboard_id, orgId, args.type, finalConfig, args.data_source);
  finalConfig = populated.config;

  // New widgets go at the end
  const [{ maxOrder }] = await db
    .select({ maxOrder: max(dashboardWidgets.sortOrder) })
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, args.dashboard_id));
  const nextOrder = (maxOrder ?? -1) + 1;

  const [widget] = await db
    .insert(dashboardWidgets)
    .values({
      dashboardId: args.dashboard_id,
      type: args.type,
      title: args.title,
      config: finalConfig,
      position,
      sortOrder: nextOrder,
      query: args.query ?? null,
      queryParams: args.query_params ?? null,
      dataSource: args.data_source ?? null,
      ...writtenConnection({ ...stored, config: finalConfig }, true, connectionId),
    })
    .returning({ id: dashboardWidgets.id });

  return { widget_id: widget.id, position, ...(populated.warning ? { warning: populated.warning } : {}) };
}

// Both mutators take the run's dashboardId and match on it as well as the
// widget id, so an agent working on one dashboard cannot reach a widget on
// another by passing its UUID. The dashboard also has to be in the run's org,
// the same onRunDashboard check as certification: widgets have no org_id.
function widgetOnDashboard(widgetId: string, dashboardId: string, orgId: string) {
  return and(eq(dashboardWidgets.id, widgetId), onRunDashboard(dashboardWidgets.dashboardId, dashboardId, orgId));
}

export async function executeUpdateDashboardWidget(
  args: z.infer<typeof updateDashboardWidgetSchema>,
  dashboardId: string,
  orgId: string,
  runConnectionId?: string,
  /** The run's connections (W.9): with two or more, an edit's SQL is saved on the one `args.connection` names. */
  connections?: readonly RunConnection[],
): Promise<{ success: boolean; warning?: string }> {
  const [current] = await db
    .select({
      type: dashboardWidgets.type,
      config: dashboardWidgets.config,
      query: dashboardWidgets.query,
      queryParams: dashboardWidgets.queryParams,
      dataSource: dashboardWidgets.dataSource,
      connectionId: dashboardWidgets.connectionId,
    })
    .from(dashboardWidgets)
    .where(widgetOnDashboard(args.widget_id, dashboardId, orgId));

  if (!current) {
    throw new Error(`Widget ${args.widget_id} not found on this dashboard`);
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  let warning: string | undefined;

  if (args.title !== undefined) updates.title = args.title;
  if (args.position !== undefined) updates.position = args.position;
  if (args.query !== undefined) updates.query = args.query;
  if (args.query_params !== undefined) updates.queryParams = args.query_params;
  if (args.data_source !== undefined) updates.dataSource = args.data_source;

  const fit: StoredRowsFit = {
    bindings: (args.query_params === undefined || isDeepStrictEqual(args.query_params, current.queryParams))
      && (args.data_source === undefined || isDeepStrictEqual(args.data_source, current.dataSource)),
    query: args.query === undefined || args.query === current.query,
  };
  // A query or binding change with no config still makes the stored rows stale.
  const sentConfig = args.config ?? ((fit.bindings && fit.query) || !current.config ? undefined : {});
  if (sentConfig !== undefined) {
    if (current.type === 'chart') {
      updates.config = normalizeChartConfig(normalizeColumnarConfig(current.type, sentConfig), args.data, current.config as ChartConfig | null, fit);
    } else {
      // Normalized after the merge: a table's rows sent without columns take the stored ones.
      updates.config = normalizeColumnarConfig(current.type, mergeRefreshedConfig(current.type, current.config, sentConfig, fit.bindings && fit.query));
    }
  } else if (args.data !== undefined) {
    // Data update without config change — merge data into existing config
    if (current.type === 'chart') {
      const existingConfig = current.config as ChartConfig;
      updates.config = { ...existingConfig, data: args.data };
    }
  }

  // If a tool data source was set/changed, re-fetch live data so the widget
  // reflects it immediately (matches create-time behavior).
  if (args.data_source && args.data_source.kind === 'tool') {
    const base = (updates.config as ChartConfig | KPIConfig | TableData | undefined) ?? current.config;
    const populated = await populateFromToolSource(
      dashboardId,
      orgId,
      current.type,
      base,
      args.data_source,
    );
    updates.config = populated.config;
    warning = populated.warning;
  }

  const next = {
    type: current.type,
    config: updates.config ?? current.config,
    query: (updates.query as string | null | undefined) ?? current.query ?? null,
    queryParams: (updates.queryParams as Record<string, string> | undefined) ?? current.queryParams ?? null,
    dataSource: (updates.dataSource as WidgetDataSource | undefined) ?? current.dataSource ?? null,
  };
  // A config or query re-sent unchanged (a colour edit) keeps the widget's connection.
  const setsSql = writesNewSql(current, next);
  const multi = (connections?.length ?? 0) > 1;
  const ranOn = setsSql && widgetHasSql(next) ? sqlRanOn('update_dashboard_widget', args.connection, runConnectionId, connections) : runConnectionId;
  if (setsSql && ranOn !== undefined && widgetHasSql(current)) {
    // A refresh runs all of the widget's SQL on one connection, so moving it for a partial
    // edit would move SQL that never ran on the new one. Refused, as certification apply does.
    const pinned = widgetSqlSource({ ...current, connectionId: current.connectionId ?? null })?.connectionId
      ?? current.connectionId
      ?? await resolveConnectionId(orgId);
    if (pinned !== ranOn) {
      throw new Error(
        multi
          ? `Widget ${args.widget_id} runs on the connection "${pinned}"; this edit's SQL ran on "${ranOn}". ` +
            `Its SQL (query, grains, aggregate, query_params) can only be edited with SQL run on "${pinned}", naming it as connection: ` +
            `for SQL on "${ranOn}", create a new widget with add_dashboard_widget there instead. Edits that write no SQL (title, colours, position) still work.`
          : `Widget ${args.widget_id} runs on the connection "${pinned}"; this run's SQL runs on "${ranOn}". ` +
            `Its SQL (query, grains, aggregate, query_params) can't be edited here: create a new widget with add_dashboard_widget on this run's connection instead. ` +
            `Edits that write no SQL (title, colours, position) still work.`,
      );
    }
  }
  Object.assign(updates, writtenConnection(next, setsSql, ranOn));

  // org-scope: widgetOnDashboard names the run's dashboard, in the run's org.
  await db
    .update(dashboardWidgets)
    .set(updates)
    .where(widgetOnDashboard(args.widget_id, dashboardId, orgId));

  return { success: true, ...(warning ? { warning } : {}) };
}

export async function executeRemoveDashboardWidget(
  args: z.infer<typeof removeDashboardWidgetSchema>,
  dashboardId: string,
  orgId: string,
): Promise<{ success: boolean }> {
  // org-scope: widgetOnDashboard names the run's dashboard, in the run's org.
  const removed = await db
    .delete(dashboardWidgets)
    .where(widgetOnDashboard(args.widget_id, dashboardId, orgId))
    .returning({ id: dashboardWidgets.id });

  if (removed.length === 0) {
    throw new Error(`Widget ${args.widget_id} not found on this dashboard`);
  }

  return { success: true };
}

export interface WidgetValidationResult {
  widget_id: string;
  title: string;
  type: string;
  status: 'ok' | 'empty' | 'error' | 'skipped';
  row_count?: number;
  error?: string;
  note?: string;
  /** Query shapes that contradict the shared data rules (see widget-lint.ts). */
  warnings?: WidgetLintFinding[];
}

/**
 * A widget's failed check as validation reports it: to the agent, and
 * on a certification review's pre-audit (buildCertificationPreAudit). It is
 * queryFailure's answer, as refresh gives a client (#688, #689, #693): the SQL's
 * own error, a bind's or a tool's stays readable for the agent to fix, with the
 * accounts, hosts and paths it names taken out; a login, network or warehouse
 * failure is a generic message. Its code is logged, never its text.
 * `source`: what failed. 'input', a bind (the widget's to fix, as refresh reads
 * it); 'tool', a tool call, the widget's to fix unless the network or the
 * upstream's login failed (isToolInputError); an engine, its run of
 * the SQL, read by that engine's rule; 'app', anything else (the app database),
 * never shown.
 */
/**
 * The app database's failure in a validation step other than the tool's fetch (withQueryLog's admission of a
 * widget's SQL, say): ours, not the warehouse's, so it names neither it nor the database's text.
 */
export const VALIDATION_APP_FAILED_MESSAGE = 'The check failed on our side. Try again later.';

async function validationFailure(err: unknown, step: 'input' | 'tool' | 'app' | ConnectionType, widgetId: string): Promise<string> {
  // The row cap (runWholeOnOtherEngine, every engine's): the widget's to fix, in our words.
  if (err instanceof SavedSqlRowLimitError) return err.message;
  // The app database's, whatever step it failed in (a tool widget's loadConnectorSetup, withQueryLog's
  // admission): its text quotes our SQL and params, so never shown, as refresh reads it (refresh.ts:447-449).
  const appDatabase = err instanceof DrizzleQueryError;
  const source = appDatabase ? 'app' : step;
  // Imported on use, as connections.ts loads each driver: only an engine whose query failed.
  const adapter = source === 'input' || source === 'tool' || source === 'app' || source === 'snowflake' ? undefined : await (await import('@/lib/warehouse/connections')).ADAPTERS[source]();
  // Snowflake's rule is isSnowflakeInputError's; queryFailure reads a timeout before it.
  const isInputError = adapter ? (e: unknown) => adapter.isInputError(e) : source === 'snowflake' ? isQueryInputError : source === 'tool' ? isToolInputError : () => source === 'input';
  const code = adapter ? adapter.errorCode(err) : (source === 'tool' && toolInfrastructureCode(err)) || queryErrorCode(err);
  console.error(`[dashboard] validation of widget ${widgetId} failed: ${code}`);
  // The app database failing isn't the warehouse's: in a tool widget's load of the org's tool settings,
  // or in any other step.
  const failedMessage = source === 'tool' ? TOOL_FAILED_MESSAGE : appDatabase ? (step === 'tool' ? TOOL_SETTINGS_FAILED_MESSAGE : VALIDATION_APP_FAILED_MESSAGE) : undefined;
  return queryFailure(err, { isInputError, failedMessage }).error;
}

export async function executeValidateDashboardWidgets(
  args: z.infer<typeof validateDashboardWidgetsSchema>,
  snowflakeConnection: SnowflakeClient | null | undefined,
  orgId: string,
  log?: QueryLogContext,
  /** The run's connection: snowflakeConnection's, unless picks leave the org's default out; unknown: every widget's SQL runs on snowflakeConnection, as before W.8. */
  runConnectionId?: string,
  /** The run's (ConnectorContext.signal): it cancels the widget queries, as their deadline does. */
  signal?: AbortSignal,
  /**
   * The run's connections (W.9): a widget on another connection than the run's runs on its own, as
   * its refresh runs it; one of another engine through its adapter.
   */
  connections?: Pick<RunConnections, 'list' | 'client'>,
  /** Rows run in place of the stored ones with the same id: a certification proposal, tested before it is written. */
  candidates?: readonly (typeof dashboardWidgets.$inferSelect)[],
): Promise<{ dashboard_id: string; results: WidgetValidationResult[]; summary: { ok: number; empty: number; error: number; skipped: number; warnings: number } }> {
  const [dashboard] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, args.dashboard_id), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    throw new Error(`Dashboard not found: ${args.dashboard_id}`);
  }

  const filterDefs = (dashboard.filterDefinitions as DashboardFilterDefinition[] | null) ?? [];
  // As the refresh route binds them: a cleared multi-select means all of its values.
  const filterValues = normalizeFilterValues(filterDefs, (dashboard.filterValues as Record<string, unknown>) ?? {});

  const allWidgets = (await db
    .select()
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, args.dashboard_id)))
    .map((w) => candidates?.find((c) => c.id === w.id) ?? w);

  const widgets = args.widget_ids && args.widget_ids.length > 0
    ? allWidgets.filter((w) => args.widget_ids!.includes(w.id))
    : allWidgets;

  const results: WidgetValidationResult[] = [];
  const semantic = await getPromptSemantic(orgId);

  for (const widget of widgets) {
    const ds = coerceWidgetDataSource({
      query: widget.query,
      queryParams: widget.queryParams,
      dataSource: widget.dataSource,
    });

    // Every statement a refresh runs (refreshStatements), as add_dashboard_widget test-runs them.
    const { sqlSource, chart, grains, statements } = refreshStatements({ ...widget, connectionId: widget.connectionId ?? null });
    const toolSource = grains.length === 0 && ds?.kind === 'tool' ? ds : undefined;
    // The widget's rows: with grains, the grain the chart shows (its active one, else its first);
    // with none, the query's. A shown grain with no query keeps its stored rows on refresh
    // (buildGranularChartConfig), and those are what it shows.
    const shownGrain = chart && grains.length > 0 ? resolveGranularityOption(chart) : undefined;
    const rowsFrom = shownGrain ? grains.findIndex((g) => g.key === shownGrain.key) : 0;

    // All of a widget's SQL runs on one connection, as a refresh runs it (its query's, else the widget's); none recorded: the run's.
    const widgetConnectionId = sqlSource ? sqlSource.connectionId : widget.connectionId ?? undefined;
    // None recorded, a refresh runs it on the org's default: a run limited to picks that leave that out has no such connection.
    const orgDefaultLeftOut = statements.length > 0 && widgetConnectionId === undefined && connections !== undefined && connections.list.length > 0 && !connections.list.some((c) => c.default);
    const sqlConnectionId = widgetConnectionId ?? (orgDefaultLeftOut ? undefined : runConnectionId);
    const otherEngine = statements.length > 0 ? connections?.list.find((c) => c.id === sqlConnectionId && c.type !== 'snowflake') : undefined;
    // Another Snowflake connection than the run's client's, or one the run doesn't have; the run's own
    // when its client is the org default's, in a run limited to picks without it.
    const otherSnowflake = statements.length > 0 && !otherEngine && sqlConnectionId !== undefined && runConnectionId !== undefined
      && (sqlConnectionId !== runConnectionId || runSnowflakeIsAnother(connections?.list ?? [], runConnectionId, snowflakeConnection))
      ? sqlConnectionId
      : undefined;
    // Never on another database than the widget's: without the run's connections, or on one that isn't
    // among them (disabled, removed, left unbound by an import, not picked), it isn't checked; no edit can fix that.
    const elsewhere = orgDefaultLeftOut
      ? `Saved with no connection, it runs on the org's default connection, which isn't one of this run's connections (${connections.list.map((c) => c.id).join(', ')}), so it wasn't run. Editing its SQL can't move it to one of them.`
      : otherSnowflake === undefined
      ? undefined
      : !connections
        ? `Runs on the connection "${otherSnowflake}"; this run's SQL runs on "${runConnectionId}".`
        : !connections.list.some((c) => c.id === otherSnowflake)
          ? `Runs on the connection "${otherSnowflake}", which isn't one of this run's connections (${connections.list.map((c) => c.id).join(', ')}), so it wasn't run. Editing its SQL can't move it to one of them.`
          : undefined;
    // As a refresh refuses it: saved with no connection, it runs on another engine only once the one-time pin has run.
    let refusal: string | undefined;
    if (otherEngine && widgetConnectionId === undefined) {
      const { unsetSavedSqlFollowsDefault } = await import('@/lib/warehouse/pin-off-snowflake-defaults');
      if (!(await unsetSavedSqlFollowsDefault())) {
        refusal = `Saved with no connection: it doesn't run on "${otherEngine.id}" until the one-time pin of such SQL has run.`;
      }
    }
    // Lexed, and its advice written, in the dialect of the connection it runs on; refused until the one-time pin, it is Snowflake SQL.
    const dialect = otherEngine && !refusal ? otherEngine.dialect : 'snowflake';
    const warnings = lintWidget({ type: widget.type, title: widget.title, config: widget.config, dataSource: ds }, filterDefs, semantic, dialect, sqlConnectionId);
    const base = {
      widget_id: widget.id,
      title: widget.title ?? 'Untitled',
      type: widget.type,
      ...(warnings.length > 0 ? { warnings } : {}),
    };

    if (!toolSource && statements.length === 0) {
      results.push({ ...base, status: 'skipped', note: 'Widget uses inline data (no query or data source).' });
      continue;
    }

    if (!toolSource) {
      if (elsewhere) {
        results.push({ ...base, status: 'skipped', note: elsewhere });
        continue;
      }
      if (refusal) {
        results.push({ ...base, status: 'error', error: refusal });
        continue;
      }
      if (!otherEngine && otherSnowflake === undefined && !snowflakeConnection) {
        results.push({ ...base, status: 'error', error: 'No Snowflake connection available to validate query.' });
        continue;
      }
    }

    // Bound exactly as the refresh binds it (bindWidgetStatement), so a widget that validates here also refreshes.
    const range = bindRange(filterValues, widgetTimeRange(widget));
    // What the step that's running is, for validationFailure: set before each one that can fail.
    let source: Parameters<typeof validationFailure>[1] = 'app';
    const runStatement = async (statement: (typeof statements)[number], otherClient: Awaited<ReturnType<NonNullable<typeof connections>['client']>>['client'] | undefined) => {
      if (otherEngine && otherClient) {
        source = 'input';
        const bound = bindWidgetStatement(statement.sql, statement.queryParams, range, otherEngine.dialect);
        source = otherEngine.type;
        return runWholeOnOtherEngine({ client: otherClient }, bound.sql, {
          params: bound.binds,
          log: log && { ...log, connectionId: otherEngine.id },
          deadline: queryDeadline(log?.purpose ?? 'agent-run', signal),
        });
      }
      // Another Snowflake connection than the run's runs on its own client, and is logged there.
      const snowflake = otherSnowflake !== undefined && otherClient ? otherClient as unknown as SnowflakeClient : snowflakeConnection;
      if (!snowflake) throw new Error('No Snowflake connection available to validate query.');
      source = 'input';
      const { sql, binds } = bindWidgetStatement(statement.sql, statement.queryParams, range);
      const deadline = queryDeadline(log?.purpose ?? 'agent-run', signal);
      const queryLog = log && otherSnowflake !== undefined ? { ...log, connectionId: otherSnowflake } : log;
      source = 'snowflake';
      // As refresh runs it: the adapter's runQuery, the whole result up to SAVED_SQL_MAX_ROWS or
      // SavedSqlRowLimitError, under the run's deadline as before (queryDeadline by its purpose: 10 minutes).
      return runWholeOnOtherEngine({ client: snowflake }, sql, { params: binds, log: queryLog, deadline });
    };
    // The read-only refusal in validate's words; anything else as validationFailure reports it, never the driver's text.
    const failureText = async (err: unknown) =>
      err instanceof NotReadOnlyQueryError ? 'Query failed read-only validation.' : validationFailure(err, source, widget.id);

    // Every statement runs, after a failed one too, so each broken one is reported at once.
    const failures: string[] = [];
    let rowCount: number | undefined = shownGrain && rowsFrom < 0 ? (shownGrain.data ?? []).length : undefined;
    let note: string | undefined;
    let resultWarnings: WidgetLintFinding[] = [];
    if (toolSource) {
      try {
        source = 'tool';
        rowCount = (await fetchToolWidgetData(orgId, toolSource, filterDefs, filterValues)).rows.length;
      } catch (err) {
        failures.push(await failureText(err));
      }
    }
    // A tool widget's only SQL is its aggregate: the tool is still checked when that can't be.
    if (toolSource && elsewhere) note = `Its aggregate wasn't run: ${elsewhere}`;
    else if (toolSource && refusal) failures.push(`aggregate: ${refusal}`);
    else {
      // Another engine's, or another Snowflake connection's, opened once for all of the widget's statements.
      const opened = otherEngine?.id ?? otherSnowflake;
      // The connect error's text names hosts and logins: the connection's id, in refresh's words, and its code logged.
      const target = opened !== undefined && connections && statements.length > 0
        ? await connections.client(opened).catch((err: unknown) => {
          console.error(`[dashboard] Could not connect to "${opened}" to validate widget ${widget.id}: ${queryErrorCode(err)}`);
          return null;
        })
        : undefined;
      if (opened !== undefined && target === null) {
        const unusable = `The connection "${opened}" this widget runs on can't be used`;
        // Nothing of the widget's ran: that is its error, as before; a tool widget's tool did, and only its aggregate couldn't.
        if (!toolSource) {
          results.push({ ...base, status: 'error', error: unusable });
          continue;
        }
        failures.push(`aggregate: ${unusable}`);
      } else {
        for (const [i, statement] of statements.entries()) {
          try {
            const queryResult = await runStatement(statement, target?.client);
            source = 'app';
            // The widget's rows: its tool's, else rowsFrom's.
            if (!toolSource && i === rowsFrom) {
              rowCount = queryResult.rows.length;
              resultWarnings = lintKpiQueryResult(widget.type, widget.config, queryResult.columns);
            }
          } catch (err) {
            failures.push(`${statement.label}: ${await failureText(err)}`);
          }
        }
      }
    }

    const allWarnings = [...warnings, ...resultWarnings];
    results.push({
      ...base,
      ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
      ...(failures.length > 0
        ? { status: 'error' as const, error: failures.join('; ') }
        : { status: (rowCount ?? 0) > 0 ? ('ok' as const) : ('empty' as const), row_count: rowCount ?? 0 }),
      ...(note ? { note } : {}),
    });
  }

  const summary = {
    ok: results.filter((r) => r.status === 'ok').length,
    empty: results.filter((r) => r.status === 'empty').length,
    error: results.filter((r) => r.status === 'error').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    warnings: results.reduce((n, r) => n + (r.warnings?.length ?? 0), 0),
  };

  return { dashboard_id: args.dashboard_id, results, summary };
}

export async function executeSetDashboardFilters(
  args: z.infer<typeof setDashboardFiltersSchema>,
  orgId: string,
): Promise<{ success: boolean; filter_count: number }> {
  const filterDefs: DashboardFilterDefinition[] = args.filters.map((f) => ({
    id: f.id,
    label: f.label,
    type: f.type,
    param_name: f.param_name,
    default_value: f.default_value,
    possible_values: f.possible_values,
    required: f.required ?? false,
  }));

  // Initialize filter_values with defaults.
  // For multi_select, normalize non-array or empty defaults to [] — the refresh
  // route treats empty multi_select as "all data," so this is the sane default.
  const filterValues: Record<string, unknown> = {};
  for (const f of filterDefs) {
    if (f.type === 'multi_select') {
      filterValues[f.param_name] = Array.isArray(f.default_value) ? f.default_value : [];
    } else {
      filterValues[f.param_name] = f.default_value;
    }
  }

  await db
    .update(dashboards)
    .set({
      filterDefinitions: filterDefs,
      filterValues,
      updatedAt: new Date(),
    })
    .where(and(eq(dashboards.id, args.dashboard_id), eq(dashboards.orgId, orgId)));

  return { success: true, filter_count: filterDefs.length };
}
