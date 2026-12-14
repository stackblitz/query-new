import type { PendingQuestions } from '@/lib/ask-user';
import type { WorkflowVisibility } from '@/lib/workflow-app/visibility';
import type { DashboardViewAccess, EditAccess } from '@/lib/access/visibility';
import type { StoryBlock } from '@/lib/story/types';
// Database types
export interface Profile {
  id: string;
  email: string;
  created_at: string;
  updated_at: string;
}

export interface Session {
  id: string;
  user_id: string;
  title: string | null;
  agent_session_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  session_id: string;
  role: 'user' | 'assistant';
  content: string;
  metadata: MessageMetadata | null;
  created_at: string;
}

export interface ImageAttachment {
  id: string;
  base64: string;          // base64-encoded image data (no data: prefix)
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  name?: string;
}

export interface FileAttachment {
  id: string;
  content: string;        // base64 for PDFs, raw text for text/CSV
  mediaType: 'application/pdf' | 'text/plain' | 'text/csv';
  encoding: 'base64' | 'text';
  name: string;
}

export interface DashboardDrilldownSource {
  dashboard_id: string;
  dashboard_title: string;
  widget_id: string;
  widget_title: string | null;
}

export interface MessageMetadata {
  /**
   * Where the message came from, when it wasn't the website. Currently only
   * 'claude-mcp' (a message sent through the remote MCP server), which the
   * history UI badges as "MCP". Absent means the web app.
   */
  source?: 'claude-mcp';
  tool_calls?: ToolCall[];
  query_results?: QueryResult;
  chart_config?: ChartConfig;
  python_result?: PythonResult;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  dashboard_drilldown_source?: DashboardDrilldownSource;
  /** The run's tool steps (sub-agent steps nested), so history renders like the live stream. */
  toolActivities?: ToolActivity[];
  /** On a user message: the connections picked in the composer's Sources, so its queued run is limited to them too. Absent: every one. */
  connection_ids?: string[];
  /** On the user message that starts a certification review run (restores review mode for a queued run). */
  certification_review?: boolean;
  /** On the user message that asks query to draft a paper made from a chat: its run replays the whole history, the conversation it drafts from. */
  paper_draft?: boolean;
  /** On a user message whose content is model input (a comment's @query run): the readable text the chat shows instead. */
  display_text?: string;
  /** On the reviewer's reply: the review it submitted, rendered as the review card. */
  certification_review_id?: string;
  /** On a message the automatic certification loop sent (src/lib/dashboards/certification-loop.ts). */
  certification_loop?: { loop_id: string; round: number; kind: 'review' | 'fix' };
  /** On a user message sent into a run that was already going (src/lib/agent/run-steering.ts). */
  /** kind 'plan_revision': posted for a user's plan edit (src/lib/plans/steer.ts). */
  /** reason: why a 'discarded' steer's requeue was refused (an org limit's message, or the sender's account was deleted). */
  steer?: { runId: string; status: SteerStatus; kind?: 'plan_revision'; reason?: string };
  /** On a Slack reply: the thread its answer is posted to, and that post's progress (src/lib/slack/queued-reply.ts). */
  slack_reply?: { channel: string; thread_ts: string; state?: 'posting' | 'posted'; attempts?: number };
  /** On a reply that stopped to ask (ask_user): rendered as the clickable question card. */
  pending_questions?: PendingQuestions;
  /**
   * On an agent's reply: the connection its run's SQL ran on, which its Download CSV posts (W.8).
   * null when it ran on two or more. Absent on replies from before #657.
   */
  connection_id?: string | null;
  /** With connection_id null: each statement the reply shows and the connection it ran on, which its Download CSV posts. */
  statement_connections?: StatementConnection[];
  /** With connection_id null: each connection the run's SQL ran on and how many statements, for the answer's Sources line. */
  query_sources?: QuerySource[];
  /** On a chat monitor's messages: the slot's marker (the run's user message) or its report (the reply). */
  monitor?: { monitor_id: string; slot_number: number; kind: 'marker' | 'report' };
}

/** A statement an answer shows (by statementKey, `@/lib/artifacts/sql`) and the connection run_sql ran it on. */
export interface StatementConnection {
  sql: string;
  connection: string;
}

/** A connection an answer's SQL ran on and how many distinct statements ran there. */
export interface QuerySource {
  connection: string;
  queries: number;
}

export type SteerStatus = 'pending' | 'delivered' | 'injected' | 'requeued' | 'discarded';

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  execution_time_ms: number;
}

export interface PythonResult {
  output: string;
  data?: unknown;
  error?: string;
}

export interface Artifact {
  id: string;
  session_id: string;
  message_id: string | null;
  /** 'block': a story block drawn under a chat reply, like its charts (src/lib/story). */
  type: 'chart' | 'table' | 'kpi' | 'document' | 'block';
  title: string | null;
  data: ChartConfig | TableData | KPIConfig | DocumentData | StoryBlock;
  /** The SQL behind a chart/table artifact's rows; null when they have no single backing query. */
  query?: string | null;
  query_params?: ArtifactQueryParams | null;
  /** The org connection `query` ran on (W.8); null: none recorded, the org's default. */
  connection_id?: string | null;
  created_at: string;
}

/**
 * How an artifact's SQL is run, besides the SQL itself: run_sql's
 * row cap. Chat SQL binds no placeholders, so there are no bind params.
 */
export interface ArtifactQueryParams {
  limit: number;
}

export interface TableData {
  columns: string[];
  rows: Record<string, unknown>[];
  /**
   * Columns to expose as dropdown filters above the table. Only worth it for
   * low-cardinality columns — the options are the column's distinct values.
   * Filtering is client-side over the rows already loaded.
   */
  filterColumns?: string[];
  /** Column to expose as a free-text search box. */
  searchColumn?: string;
  /**
   * Makes one column's cells expandable, loading the full value on demand.
   * Use when the full values are too large to embed in the widget config.
   * `endpoint` must be a same-origin `/api/...` path; the row's `idColumn`
   * value is appended, and the response is expected to be `{ text: string }`.
   */
  expandable?: {
    column: string;
    idColumn: string;
    endpoint: string;
  };
}

export interface DocumentData {
  content: string;
  format: 'markdown' | 'html' | 'text';
}

export interface ShareLink {
  id: string;
  session_id: string;
  created_by: string;
  expires_at: string | null;
  is_active: boolean;
  created_at: string;
}

// Chart types
export interface ChartConfig {
  type: ChartType;
  data: ChartData[];
  xAxis: string;
  yAxis: string | string[]; // Single series or multiple series (for grouped/stacked charts)
  title?: string;
  colors?: string[];
  stacked?: boolean; // For bar/area charts: stack the series
  /**
   * The series are one measure split by a dimension (desktop / mobile, one per
   * plan), so the tooltip adds a Total row. Stacked bars imply it; set it for
   * lines and grouped bars. Never for unrelated metrics, which don't add up.
   */
  showTotal?: boolean;
  granularity?: ChartGranularity; // Time-bucket toggle (daily/weekly/monthly/...)
  sankey?: SankeyKeys; // Required when type is 'sankey'
  timeRange?: DashboardTimeRange; // Overrides the dashboard-wide range for this widget
  /**
   * Fixed y-axis bounds. Set this when two charts are meant to be read against
   * each other — side-by-side panels that each auto-scale will render a 12% bar
   * and a 40% bar at the same height, which reads as parity.
   */
  yDomain?: [number, number];
  // Draws a single-series bar chart with the categories running down the left
  // edge. Long category names are unreadable rotated under an x-axis, and there
  // is no amount of chart width that fixes 15+ of them.
  horizontal?: boolean;
  // Width in px reserved for the category labels when horizontal.
  categoryWidth?: number;
  aggregate?: ChartAggregate; // Enables the chart/number toggle
  /**
   * Explicit series-key -> colour map. Use when the same entity appears in more
   * than one chart and must keep its colour: positional palettes colour by rank,
   * so a country that is 3rd in one panel and 6th in another would change colour
   * between them. Keys not present here fall back to the positional palette.
   */
  seriesColors?: Record<string, string>;
  /**
   * Per-series drawing, for a bar + line combo and/or a right-hand y axis (two
   * measures on different scales: a count next to a rate). Only on bar and line
   * charts; a series left out of the list is drawn as the chart's own type on the
   * left axis. See src/lib/charts/series.ts.
   */
  series?: ChartSeriesSpec[];
  /** Marks that point the reader at what matters (line, area and vertical bar charts only). */
  annotations?: ChartAnnotations;
  /** One-sentence reading of the chart, shown under it. */
  takeaway?: string;
}

/** How one y column is drawn: `key` is a y_axis column name. */
export interface ChartSeriesSpec {
  key: string;
  type?: 'bar' | 'line';
  axis?: 'left' | 'right';
}

/**
 * x values are category values as they appear in the chart's rows (x-axis
 * column); y values are in the plotted measure's units.
 */
export interface ChartAnnotations {
  /** Horizontal lines: a target, a benchmark, last year's level. */
  referenceLines?: Array<{ y: number; label?: string }>;
  /** Shaded ranges: a normal range (y) or a period (x). */
  bands?: Array<{ axis: 'x' | 'y'; from: string | number; to: string | number; label?: string }>;
  /** Vertical markers at an x value: a release, an incident, a price change. */
  events?: Array<{ x: string | number; label?: string }>;
  /** Points to call out; `series` names the y column (defaults to the first). */
  highlights?: Array<{ x: string | number; series?: string; label?: string }>;
}

/**
 * A period-level summary the widget can show instead of the bars.
 *
 * `query` runs over the WHOLE window and returns a single row. It is a separate
 * query on purpose: for a rate, the period figure is sum(numerator) /
 * sum(denominator), and for a distinct count it is a fresh COUNT(DISTINCT ...)
 * over the period — neither can be recovered by averaging the plotted daily
 * values. Collapsing the bars client-side would silently produce the wrong number.
 */
export interface ChartAggregate {
  label: string;
  /** SQL returning one row; each column becomes a figure. */
  query?: string;
  /** Populated by refresh: column name -> value. Null where the SQL returned NULL. */
  values?: Record<string, number | string | null>;
  /** Appended to each figure, e.g. '%'. */
  suffix?: string;
  /** How the figure was derived — shown under it, so the method travels with it. */
  note?: string;
}

/** A resolved window. `preset` is a RANGE_PRESETS key, or 'custom'. */
export interface DashboardTimeRange {
  preset: string;
  start: string; // YYYY-MM-DD, inclusive
  end: string; // YYYY-MM-DD, inclusive
}

/**
 * Which columns of a flow result carry the edge. Sankey rows are edges
 * (source, target, value) rather than the x/y series the other chart types use,
 * so the mapping is named explicitly instead of overloading xAxis/yAxis.
 */
export interface SankeyKeys {
  sourceKey: string;
  targetKey: string;
  valueKey: string;
}

/**
 * A single time-bucket view of a chart. Each grain carries its own query and its
 * own materialized rows: uniques must be recounted inside each bucket rather than
 * summed up from a finer grain, so the grains are genuinely different queries and
 * not a client-side rollup of one dataset.
 */
export interface ChartGranularityOption {
  key: string; // stable id, e.g. 'day' | 'week' | 'month'
  label: string; // toggle label, e.g. 'Daily'
  data: ChartData[];
  query?: string; // per-grain SQL, re-run on refresh
  has_query?: boolean; // signed-out copy only, which has no query: whether this grain has one (toPublicDashboardWidget)
  description?: string; // window/definition note shown under the toggle
  xAxis?: string; // defaults to the chart's xAxis
  yAxis?: string | string[]; // defaults to the chart's yAxis
}

export interface ChartGranularity {
  active: string; // key of the grain shown by default
  options: ChartGranularityOption[];
}

export type ChartType = 'line' | 'bar' | 'pie' | 'scatter' | 'area' | 'sankey';

export interface ChartData {
  [key: string]: string | number;
}

// Snowflake types
export interface DecryptedCredentials {
  account: string;
  username: string;
  password?: string;
  /** Unencrypted PKCS#8 PEM, as snowflake-sdk takes it inline (see snowflake/private-key.ts). */
  privateKey?: string;
  token?: string;
  warehouse?: string;
  database?: string;
  schema?: string;
  role?: string;
}

export type SemanticRole = 'dimension' | 'metric' | 'fact';

// Agent types
export interface ToolActivity {
  id: string;
  toolName: string;
  label: string;
  status: 'running' | 'done' | 'error';
  errorMessage?: string;
  /** Sub-agent steps, on a `spawn` activity. */
  children?: ToolActivity[];
  /** The sub-agent's final report, on a finished `spawn` activity. */
  result?: string;
  /**
   * On a `user_note` entry (a message sent into the run, at the point the agent
   * read it): who sent it. The note's text is `label`; its id is the message id.
   */
  senderEmail?: string;
  /** On a SQL step (run_sql, describe_table, list_tables): the connection the call named, in an org with two or more. */
  connection?: string;
}

/** A message sent into a running reply that the agent hasn't read yet. Client-only. */
export interface PendingNote {
  id: string;
  content: string;
  senderEmail?: string;
}

export interface ChatMessage {
  id: string;
  /** A streamed reply's saved id, once its run ended (until a reload replaces `id` with it). */
  savedId?: string;
  role: 'user' | 'assistant';
  content: string;
  displayText?: string; // Shown instead of content (metadata.display_text); content stays the model's input
  thinking?: string; // Hidden by default, shown in collapsible dropdown
  toolActivities?: ToolActivity[];
  metadata?: MessageMetadata;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  timestamp: Date;
  isStreaming?: boolean;
  senderEmail?: string; // For multi-player: who sent this message
  certificationReviewId?: string; // Reviewer reply: render the certification review card
  steerStatus?: SteerStatus; // Sent into a running analysis rather than queued behind it
  steerReason?: string; // Why a discarded steer was not run (an org limit, or a deleted sender)
  pendingNotes?: PendingNote[]; // On a streaming reply: steers it hasn't read yet
  pendingQuestions?: PendingQuestions; // The agent stopped to ask: render the question card
  connectionId?: string | null; // The connection the reply's SQL ran on (metadata.connection_id, or the run's `done` event); null: several
  statementConnections?: StatementConnection[]; // With connectionId null: the connection each shown statement ran on (metadata.statement_connections, or `done`)
  querySources?: QuerySource[]; // With connectionId null: each connection the SQL ran on, with its statement count (metadata.query_sources, or `done`)
}

/** user_id is ORG_MEMBER_ID ('*'), and email empty, for the "Everyone at <org>" editor entry. */
export interface SessionMember {
  id: string;
  session_id: string;
  user_id: string;
  email: string;
  role: 'owner' | 'editor' | 'viewer';
  invited_by?: string;
  invited_at: string;
  accepted_at: string | null;
}

export interface StreamChunk {
  type: 'text' | 'tool_call' | 'tool_result' | 'error' | 'done';
  content?: string;
  tool?: ToolCall;
  error?: string;
}

// Collaboration types
export interface CollaborationTarget {
  artifactId?: string;
  messageId?: string;
  /** Set on the /share page: the link that grants a non-member access. */
  shareId?: string;
}

export interface ArtifactComment {
  id: string;
  artifact_id: string | null;
  message_id: string | null;
  user_id: string;
  parent_id: string | null;
  content: string;
  /** Set on a resolved thread; replies are never resolved on their own. */
  resolved_at?: string | null;
  resolved_by?: string | null;
  resolved_by_email?: string;
  /** Whether the caller may resolve or reopen this thread (top-level comments only). */
  can_resolve?: boolean;
  /** Whether the caller wrote this comment, so may edit or delete it. */
  can_edit?: boolean;
  created_at: string;
  updated_at: string;
  user_email?: string;
  replies?: ArtifactComment[];
}

export interface ArtifactReaction {
  id: string;
  artifact_id: string | null;
  message_id: string | null;
  user_id: string;
  emoji: string;
  created_at: string;
}

export interface ReactionSummary {
  emoji: string;
  count: number;
  user_ids: string[];
  has_reacted: boolean;
}

// UI State types
export interface ActiveDocument {
  type: 'chart' | 'table' | 'kpi' | 'document' | 'block';
  data: ChartConfig | TableData | KPIConfig | DocumentData | StoryBlock;
  title?: string;
  artifactId?: string;
  messageId?: string | null;
}

// Double Agent types

export interface Workflow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  system_prompt: string;
  allowed_tools: string[];
  visibility: WorkflowVisibility;
  /** Has a WebContainer app (see src/lib/workflow-app). */
  has_app?: boolean;
  /** App thumbnail (JPEG/PNG data URL), rendered by the app after a healthy build. */
  thumbnail?: string | null;
  /** Owner's email, for "by …" on shared/public cards. */
  author_email?: string | null;
  created_at: string;
  updated_at: string;
  role?: 'owner' | 'editor' | 'viewer'; // viewer = public access
  /** In the caller's My Apps by bookmark; never their own. */
  is_bookmarked?: boolean;
}

/**
 * A row of GET /api/workflows (the Apps list): no system prompt, tools or
 * inline thumbnail. The image is GET /api/workflows/[id]/thumbnail.
 */
export interface WorkflowSummary extends Omit<Workflow, 'system_prompt' | 'allowed_tools' | 'thumbnail'> {
  has_thumbnail: boolean;
}

export interface WorkflowMember {
  id: string;
  workflow_id: string;
  user_id: string;
  email: string;
  role: 'owner' | 'editor';
  invited_by?: string | null;
  invited_at: string;
}

// Dashboard types

export interface WidgetPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface KPIConfig {
  label: string;
  value: string | number;
  format?: 'number' | 'currency' | 'percent';
  prefix?: string;
  suffix?: string;
  comparisonValue?: string | number;
  comparisonLabel?: string;
  trend?: 'up' | 'down' | 'flat';
  color?: string;
  /**
   * How to reduce a data source's rows to the single KPI value on refresh.
   * Required for tool-backed KPIs, whose source returns RAW rows with no
   * aggregation step (e.g. `list_linear_issues`) — without it the KPI would
   * show the first cell of the first row, not a metric. Snowflake KPIs aggregate
   * in SQL (`SELECT COUNT(*)`) and return one row, so they omit this.
   */
  metric?: {
    aggregation: 'count' | 'sum' | 'avg' | 'min' | 'max';
    /** Row field to aggregate. Required for sum/avg/min/max; ignored for count. */
    column?: string;
  };
}

export type DashboardWidgetType = 'chart' | 'kpi' | 'table';

/**
 * How a dashboard widget refreshes its data. `snowflake` runs parameterized SQL
 * (the legacy/default path); `tool` calls a non-Snowflake data-source tool
 * (Mintlify, Front, Linear, an org pack's) via the data-source adapter registry.
 *
 * Filters are hybrid: `argBindings` push filter values down into tool arguments
 * at fetch time (e.g. a date range), while `postFilters` apply the remaining
 * predicates to the returned rows so a filter the tool can't honor at fetch time
 * is still respected.
 */
export interface WidgetDataSourceFilterBinding {
  /** Column in the returned rows to filter on. */
  column: string;
  /** Dashboard filter param_name supplying the value. */
  param: string;
  /** Comparison. Defaults to `in` for multi_select filters, otherwise `eq`. */
  op?: 'eq' | 'in' | 'gte' | 'lt';
}

export type WidgetDataSource =
  | {
      /** SQL on one of the org's connections (W.8). What a widget's SQL source reads as (widgetSqlSource). */
      kind: 'sql';
      /** The org connection the SQL runs on; absent: the org's default. */
      connectionId?: string;
      query: string;
      queryParams?: Record<string, string>;
    }
  | {
      /** Legacy: SQL on the widget's connection (dashboard_widgets.connection_id). */
      kind: 'snowflake';
      query: string;
      /** Maps filter param_name -> itself; declares which :params this widget uses. */
      queryParams?: Record<string, string>;
    }
  | {
      kind: 'tool';
      /** Dashboard-eligible tool name, e.g. 'list_linear_issues'. */
      tool: string;
      /** Static tool arguments (the call that produced the widget's data). */
      args: Record<string, unknown>;
      /** Maps tool-arg-name -> filter param_name for fetch-time push-down. */
      argBindings?: Record<string, string>;
      /** Predicates applied to the returned rows after fetch. */
      postFilters?: WidgetDataSourceFilterBinding[];
    };

export interface DashboardWidget {
  id: string;
  dashboard_id: string;
  type: DashboardWidgetType;
  title: string | null;
  config: ChartConfig | KPIConfig | TableData;
  position: WidgetPosition;
  dataset_id: string | null;
  query: string | null;
  query_params: Record<string, string> | null;
  data_source: WidgetDataSource | null;
  /**
   * The connection the widget's SQL runs on (W.8); `unbound:…` when a copy left it unbound (unbound-connection.ts).
   * In version snapshots (absent from those taken before it) and GET /api/dashboards/[id], not for a signed-out viewer.
   */
  connection_id?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  /**
   * When a refresh last wrote the shared rows, even identical ones; null: none since the column was added.
   * GET /api/dashboards/[id] only; absent from a build older than it.
   */
  data_updated_at?: string | null;
  /** Client-only: this widget failed in the viewer's private filtered refresh, so it shows shared data. */
  refresh_error?: string;
  /** Client-only: the last refresh's partial_error, so part of the widget (a grain, the aggregate) shows its previous data. */
  partial_error?: string;
  /** Client-only: the last shared refresh's error for this widget, which kept its previous data. */
  stale_error?: string;
  /** Signed-out copy only, which has no query: whether the widget has one (toPublicDashboardWidget). A granular chart also flags each grain. */
  has_query?: boolean;
}

export interface DashboardLayoutConfig {
  columns: number;
  rowHeight: number;
}

export interface DashboardFilterDefinition {
  id: string;
  label: string;
  type: 'select' | 'multi_select' | 'date_range';
  param_name: string;
  default_value: unknown;
  possible_values?: string[];
  required: boolean;
}

/**
 * A shared, org-wide tag. Anyone can create one; only `owner` (or an admin) can
 * edit or delete it, but everyone can apply it to conversations and dashboards.
 */
export interface Label {
  id: string;
  name: string;
  description: string | null;
  /** Palette token — see LabelColor in src/lib/labels/colors.ts. */
  color: string;
  owner: { id: string; email: string | null };
  created_at: string;
  updated_at: string;
}

/** A label as returned by the catalog endpoint, with usage and permission info. */
export interface LabelSummary extends Label {
  /** How many conversations carry this label. */
  session_count: number;
  /** How many dashboards carry this label. */
  dashboard_count: number;
  /** How many papers carry this label. */
  paper_count: number;
  /** True when the current user owns the label or is an admin. */
  can_manage: boolean;
}

export interface CertificationLapse {
  version_number: number;
  changed_widgets: number;
  added_widgets: number;
  removed_widgets: number;
  title_changed: boolean;
}

/**
 * How a standing certification has aged. Definition only: widgets query the
 * warehouse live, and nothing declares how fresh their data should be.
 */
export interface CertificationStaleness {
  /**
   * What certification vouches for (SQL, chart shape, filters it reads, the
   * title) that changed since the certified version, while the certification
   * stands. Edits normally revoke a review-backed certification, so this shows
   * up for certifications from before reviews, which edits don't revoke. Null
   * when nothing changed, or there is no version to compare with.
   */
  edited: CertificationLapse | null;
  /** When the org's re-certification period runs out; null when certifications never come due. */
  recertify_due_at: string | null;
  /** That moment has passed: the owner may renew the certification of the dashboard as it is, by running the review again. A review run before this moment doesn't renew it. */
  recertify_due: boolean;
}

export interface Dashboard {
  id: string;
  user_id: string;
  session_id: string;
  title: string;
  description: string | null;
  layout_config: DashboardLayoutConfig;
  filter_definitions: DashboardFilterDefinition[];
  filter_values: Record<string, unknown>;
  /** view_access 'public', kept for the UI. */
  is_public: boolean;
  /** Owner shared with everyone in the org: every signed-in user may edit. edit_access 'org', kept for the UI. */
  org_can_edit: boolean;
  /** src/lib/access/visibility.ts */
  view_access: DashboardViewAccess;
  edit_access: EditAccess;
  thumbnail: string | null;
  active_version_id: string | null;
  certified_by: string | null;
  certified_at: string | null;
  /**
   * Owner only, when the dashboard was certified and an edit has since
   * revoked it: what changed relative to the certified version, which is all
   * a re-certification reviews.
   */
  certification_lapse?: CertificationLapse | null;
  /** Signed-in viewers of a certified dashboard: whether the certification has gone stale. */
  certification_staleness?: CertificationStaleness | null;
  created_at: string;
  updated_at: string;
  widgets?: DashboardWidget[];
  bookmark_count?: number;
  is_bookmarked?: boolean;
  labels?: Label[];
}

export interface PublicDashboardSummary {
  id: string;
  title: string;
  description: string | null;
  thumbnail: string | null;
  updated_at: string;
  created_at: string;
  widget_count: number;
  author: { id: string; email: string | null };
  bookmark_count: number;
  certified_by: string | null;
  certified_at: string | null;
  is_bookmarked?: boolean;
  labels?: Label[];
}

export interface DashboardSnapshot {
  schema_version: 1;
  dashboard: {
    title: string;
    description: string | null;
    layout_config: DashboardLayoutConfig;
    filter_definitions: DashboardFilterDefinition[];
    filter_values: Record<string, unknown>;
    thumbnail: string | null;
  };
  widgets: DashboardWidget[];
}

export type DashboardVersionAuthorKind = 'agent' | 'baseline' | 'user';

export type DeckVersionAuthorKind = 'agent' | 'baseline' | 'user';

export interface DashboardVersionSummary {
  id: string;
  dashboard_id: string;
  version_number: number;
  created_at: string;
  author_kind: DashboardVersionAuthorKind;
  author_user_id: string | null;
  change_summary: string | null;
  thumbnail: string | null;
  restored_from_version_id: string | null;
  /** True when this version was certified; restoring it re-certifies the dashboard. */
  certified: boolean;
}

export interface DashboardVersion extends DashboardVersionSummary {
  snapshot: DashboardSnapshot;
  run_id: string | null;
  trigger_message_id: string | null;
}
