import type Anthropic from '@anthropic-ai/sdk';
import type { OrgConfig, OrgYaml, SecretRef, SemanticYaml } from '@/lib/org-config/schema';
import type { DataSourceAdapter } from '@/lib/dashboards/data-sources/adapter';
import type { ChartConfig } from '@/types';
import type { HostPolicy } from '@/lib/net/host-policy';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { RunConnections } from '@/lib/warehouse/run-connections';
import type { McpRunSessions } from '../tools/mcp';

// A connector is one integration (or one group of built-in tools): the tools it
// gives the agent and everything else that is derived per tool. registry.ts
// lists them; tool lists, dispatch, dashboard data sources and parallel-safety
// are generated from that list. Adding a tool to a connector touches the
// connector and its label in activity-labels.ts (browser-safe, so kept apart);
// a new connector also needs a ConnectorType here, an entry in analysis.ts or
// registry.ts, and surfaces.ts for any run mode besides chat. A connector only
// one org has lives in its pack (packs/<org>/connectors: connectors/pack.ts),
// which adds its type to PackConnectorTypes.
//
// Kept free of runtime imports: activity-labels.ts (bundled for the browser)
// imports ConnectorType from here.

/**
 * The connector types of the org pack connectors (connectors/pack.ts), as keys:
 * each pack adds its own with
 * `declare module '@/lib/agent/connectors/types' { interface PackConnectorTypes { ... } }`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- extended by the packs
export interface PackConnectorTypes {}

export type ConnectorType = BuiltInConnectorType | keyof PackConnectorTypes;

export type BuiltInConnectorType =
  | 'snowflake'
  | 'charts'
  | 'python'
  | 'dbt'
  | 'dbt-lineage'
  | 'github'
  | 'research'
  | 'web'
  | 'front'
  | 'mintlify'
  | 'linear'
  | 'data-requests'
  | 'sentry'
  | 'incident-io'
  | 'stripe'
  | 'scoping'
  | 'dashboard'
  | 'certification'
  | 'workflow-builder'
  | 'paper'
  | 'bolt'
  | 'mcp';

// `data` is the raw result every consumer stores and shows (run_events, the
// UI, eval traces); `modelData`, when a tool sets it, is the smaller view the
// model reads instead (see formatToolResult).
export type ToolResult =
  | { type: 'data'; data: unknown; modelData?: unknown }
  | { type: 'chart'; chart: ChartConfig }
  | { type: 'error'; error: string };

/** org.yaml's `integrations` section. */
export type IntegrationsSection = OrgYaml['integrations'];

/**
 * The stored org.yaml sections connectors read (setup.ts): `integrations`, and
 * `warehouse` and `catalog` for the SQL and scope-check tools, which fall back
 * to env without them. An org.yaml parsed by the loader fits as is.
 */
export type ConnectorSections = Pick<OrgYaml, 'integrations'> & Partial<Pick<OrgYaml, 'warehouse' | 'connections' | 'catalog'>>;

/** A key of org.yaml's `integrations` section. */
export type IntegrationKey = keyof IntegrationsSection;

/** Resolves a secret reference ("env:NAME" / "secret:NAME") to its value. */
export type SecretResolver = (ref: SecretRef) => Promise<string>;

/**
 * The org settings a run's connectors work under: resolved once per run
 * (setup.ts) and passed to every tool call.
 */
export interface ConnectorSetup {
  /**
   * The stored sections connectors read; undefined while no org config is
   * stored, when the tools read env. Never undefined for an org that may not
   * use the deployment's env (src/lib/orgs/platform.ts): empty sections then.
   */
  config: ConnectorSections | undefined;
  /** Whether the org may use the deployment's env: only the deployment's own org (src/lib/orgs/platform.ts). */
  deploymentEnv: boolean;
  /** Resolves the secret references in `config`. */
  secrets: SecretResolver;
  /** Which hosts the URLs in `config` may reach: hostPolicyForOrg(orgId). Unset = TENANT_HOST_POLICY (no private networks). */
  hostPolicy?: HostPolicy;
  /** The connectors whose tools and prompt text the run gets. */
  enabled: ReadonlySet<ConnectorType>;
}

/**
 * One integration's settings as its tools read them (settings.ts): its
 * org-config section, or, while no org config is stored, the env vars.
 */
export type ConnectorSettings<K extends IntegrationKey> =
  | { source: 'org-config'; config: NonNullable<IntegrationsSection[K]>; secrets: SecretResolver; hostPolicy?: HostPolicy }
  | { source: 'env' };

/** What a tool call runs with: the run it belongs to. */
export interface ConnectorContext {
  connectors: ConnectorSetup;
  snowflakeConnection?: SnowflakeClient;
  /** The org connection snowflakeConnection is (the run's default, W.8): what SQL saved from this run records. */
  connectionId?: string;
  /** Every connection the run's SQL tools reach, of any engine (W.9); unset, they run on snowflakeConnection. */
  connections?: RunConnections;
  /** semantic.yaml's retired tables, from the config the run's prompt renders from: list_tables and describe_table mark them. */
  retiredTables?: SemanticYaml['retiredTables'];
  userId?: string;
  /** The admin who started the run while impersonating userId (runs.acting_user_id): audit events name them. Never an authority: tools act as userId. */
  actingUserId?: string;
  /** The run's org: dashboard, workflow and certification tools act in it. */
  orgId?: string;
  dashboardId?: string;
  /** A paper-surface run's paper (src/lib/agent/tools/paper.ts). */
  paperId?: string;
  /** The run's session: save_chat_as_paper turns it into a paper. */
  sessionId?: string;
  /**
   * The host the run was started from (a preview's own, not production's), for
   * links tools write. Unset (a queued run): links are paths, which work in the app.
   */
  appUrl?: string;
  runId?: string;
  dryRunLinear?: boolean;
  /** The run's surface (run-surface.ts): Bolt's tools check it on every call (connectors/bolt.ts, boltAccess). */
  surface?: string;
  /** The tool call's abort signal (the run's: Stop, MAX_RUNTIME_MS, a deleted session): it cancels the call's warehouse queries. */
  signal?: AbortSignal;
  /** The run's MCP server sessions (tools/mcp.ts), closed when the run ends; unset, each MCP call connects for itself. */
  mcpSessions?: McpRunSessions;
}

/** What Connector.loadTools knows of the run it lists tools for. */
export interface RuntimeToolsContext {
  /** The run's surface (run-surface.ts); unset: none that gets surface-gated tools. */
  surface?: string;
}

/** The label a running tool call shows in the activity list. */
export type ActivityLabel = (toolInput?: Record<string, unknown>) => string;

/**
 * Whether a connector is set up under a config. A configuration check, not a
 * liveness probe: it reads no secret and calls no API.
 */
export interface ConnectorHealth {
  status: 'ok' | 'disabled' | 'unconfigured';
  /** Where the answer came from: the org config section, the env fallback, or nothing to configure. */
  source: 'org-config' | 'env' | 'builtin';
  /** For 'unconfigured': the settings that are missing. */
  missing?: string[];
}

export interface Connector {
  type: ConnectorType;
  /** Model-facing definitions, in the order the model sees them. */
  tools: readonly Anthropic.Tool[];
  /**
   * Tools zidane may run side by side when the model issues several in one
   * turn, and the only tools sub-agents get. Read-only and safe to interleave.
   */
  concurrencySafe?: readonly string[];
  /**
   * Prompt text this connector contributes under `cfg`. Every connector
   * returns undefined for now: its prompt text still lives in
   * src/lib/agent/prompts/, which is being converted to functions of OrgConfig.
   */
  promptSection(cfg: OrgConfig): string | undefined;
  /** Runs one of `tools`. Throws on invalid input; executeTool turns that into an error result. */
  execute(name: string, args: Record<string, unknown>, ctx: ConnectorContext): Promise<ToolResult>;
  /**
   * For a connector whose tools come from its service at run time (Bolt's
   * tools/list) rather than `tools`: whether it runs `name`.
   */
  ownsTool?(name: string): boolean;
  /**
   * The run-time tools of such a connector, for a run of `orgId` with the
   * connector enabled. Empty, never a throw, when the service can't list them.
   */
  loadTools?(setup: ConnectorSetup, orgId: string, run: RuntimeToolsContext): Promise<Anthropic.Tool[]>;
  /** Tools whose results can back a refreshable dashboard widget. */
  dataSources?: readonly DataSourceAdapter[];
  /**
   * `stored`: the stored config's connector sections (setup.ts: loadConnectorSetup),
   * undefined while no config is stored, when the env decides. `deploymentEnv`
   * false: the org may not use the deployment's env (src/lib/orgs/platform.ts),
   * so only `stored` decides.
   */
  health(stored: ConnectorSections | undefined, deploymentEnv: boolean): Promise<ConnectorHealth>;
}

export function unknownTool(name: string): ToolResult {
  return { type: 'error', error: `Unknown tool: ${name}` };
}
