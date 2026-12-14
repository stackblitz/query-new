import { PACK_CONNECTOR_CONFIG } from '#org-pack/connector-config';
import type { ConnectorType } from './types';

// Which connectors' tools each run mode gets, in the order the model sees
// them. Plain data, so the dashboard data-source registry can read it without
// importing the connectors that depend on it. The org pack places its own
// (PackConnectorConfig.dashboardSurface).

/** A connector's tools, or only the named ones (kept in the connector's order). */
export type SurfaceEntry = ConnectorType | { connector: ConnectorType; only: string[] };

/**
 * Of the paper tools (connectors/paper.ts), what plain chat (web and Slack)
 * and workflows get: reading a paper the user names and suggesting edits to
 * it, and save_chat_as_paper, which run.ts leaves to the web chat. Finding,
 * creating, adding blocks to and commenting on papers are for a paper's own
 * chat (PAPER_SURFACE_PAPER_TOOLS), as the dashboard tools are for the
 * dashboard. MCP clients have their own paper tools.
 */
export const CHAT_PAPER_TOOLS = { connector: 'paper', only: ['read_paper', 'edit_paper', 'save_chat_as_paper'] } as const satisfies SurfaceEntry;

/** A paper's own chat: every paper tool, on top of everything chat has. */
export const PAPER_SURFACE_PAPER_TOOLS = 'paper' as const satisfies SurfaceEntry;

function entryConnector(entry: SurfaceEntry): ConnectorType {
  return typeof entry === 'string' ? entry : entry.connector;
}

// generate_chart is deliberately excluded — the agent must use
// add_dashboard_widget to place charts on the dashboard grid.
const BUILT_IN_DASHBOARD_SURFACE: readonly SurfaceEntry[] = [
  'snowflake',
  // get_metrics_docs + dbt lineage: the dashboard prompt shares chat's
  // "metrics docs first" discovery rule, so it needs the same tools.
  'dbt',
  'dbt-lineage',
  'research',
  'web',
  // Non-Snowflake data sources that can back refreshable dashboard widgets.
  'mintlify',
  'front',
  'linear',
  'data-requests',
  'dashboard',
  'scoping',
];

for (const { connector, after } of PACK_CONNECTOR_CONFIG.dashboardSurface) {
  if (!BUILT_IN_DASHBOARD_SURFACE.some((entry) => entryConnector(entry) === after)) {
    throw new Error(`Pack connector ${connector} follows ${after} on the dashboard surface, which does not have it`);
  }
}

export const DASHBOARD_SURFACE: readonly SurfaceEntry[] = BUILT_IN_DASHBOARD_SURFACE.flatMap((entry) => [
  entry,
  ...PACK_CONNECTOR_CONFIG.dashboardSurface.filter((p) => p.after === entryConnector(entry)).map((p) => p.connector),
]);

/**
 * A certification loop fix run: the dashboard tools plus the tool that applies
 * the reviewer's proposed SQL verbatim.
 */
export const CERTIFICATION_FIX_SURFACE: readonly SurfaceEntry[] = [
  ...DASHBOARD_SURFACE,
  { connector: 'certification', only: ['apply_certification_proposal'] },
];

/**
 * Certification review: read-only schema/SQL/dbt lookup plus the submit tool.
 * No dashboard mutators — the reviewer proposes fixes, the owner applies them
 * through the dashboard agent.
 */
export const CERTIFICATION_REVIEW_SURFACE: readonly SurfaceEntry[] = [
  'snowflake',
  'dbt',
  'dbt-lineage',
  { connector: 'certification', only: ['submit_certification_review'] },
];

/**
 * A monitor run: a scheduled update nobody watches, run as the
 * chat's owner. Warehouse SQL and schema, Python, charts, dbt and metrics
 * docs, lineage and the analysis review; everything else is off: nothing that
 * asks, schedules, writes outside the chat, reaches out, or spawns. run.ts
 * adds render_block when the owner's story setting is on.
 */
export const MONITOR_SURFACE: readonly SurfaceEntry[] = ['snowflake', 'python', 'charts', 'dbt', 'dbt-lineage', { connector: 'research', only: ['review_analysis'] }];

/**
 * The builder (double-agent) Claude: warehouse discovery so it can design the
 * app's saved queries against real tables, plus the app workbench tools.
 */
export const BUILDER_SURFACE: readonly SurfaceEntry[] = [
  'snowflake',
  { connector: 'dbt', only: ['get_metrics_docs'] },
  'workflow-builder',
];

export function surfaceConnectorTypes(surface: readonly SurfaceEntry[]): ConnectorType[] {
  return surface.map(entryConnector);
}
