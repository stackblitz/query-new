import { z } from 'zod';
import { ToolApiError } from '@/lib/dashboards/data-sources/tool-failure';
import { linearReadTeams } from '@/lib/org-config/schema';
import { connectorSecret, declaredPackSettings } from '../connectors/settings';
import type { ConnectorSettings } from '../connectors/types';
import { cappedFetch } from './mcp-tools';

const LINEAR_API_URL = 'https://api.linear.app/graphql';

// Linear's GraphQL API is paginated at 250 nodes/page. We page through up to
// these many nodes so chartable result sets stay bounded and fast.
const MAX_ISSUES = 250;
const MAX_PROJECTS = 250;
const PAGE_SIZE = 100;

/**
 * Optional server-side team allowlist. The Linear key is usually a
 * workspace-wide personal key, so by default these tools can read every team's
 * issues — and tool-backed dashboard widgets are refreshable by any authed
 * viewer of a public dashboard. `integrations.linear.allowedTeamKeys` (with no
 * stored config, LINEAR_ALLOWED_TEAM_KEYS, comma-separated) scopes all reads
 * to those teams, like a table allowlist. Empty or "*" = no
 * restriction.
 */
export function getAllowedTeamKeys(settings: ConnectorSettings<'linear'>): Set<string> | null {
  let keys: string[];
  if (settings.source === 'org-config') {
    keys = linearReadTeams(settings.config.allowedTeamKeys);
  } else {
    const raw = process.env.LINEAR_ALLOWED_TEAM_KEYS?.trim();
    if (!raw || raw === '*') return null;
    keys = raw.split(',');
  }
  const normalized = keys.map((s) => s.trim().toUpperCase()).filter(Boolean);
  return normalized.length ? new Set(normalized) : null;
}

/** Throw if an explicit team_key is requested that the allowlist forbids. */
function assertTeamAllowed(teamKey: string | undefined, allowed: Set<string> | null): void {
  if (allowed && teamKey && !allowed.has(teamKey.toUpperCase())) {
    throw new Error(
      `Team "${teamKey}" is not in the allowed list. Allowed teams: ${[...allowed].sort().join(', ')}.`,
    );
  }
}

type GraphQLResponse<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string; userPresentableMessage?: string } }>;
};

/**
 * Execute a Linear GraphQL request. Personal API keys go in the Authorization
 * header WITHOUT a "Bearer" prefix (OAuth tokens use Bearer; API keys do not).
 * Linear returns HTTP 200 with a populated `errors` array on partial failures,
 * so we surface those explicitly.
 */
async function linearGraphQL<T>(
  query: string,
  variables: Record<string, unknown>,
  settings: ConnectorSettings<'linear'>,
): Promise<T> {
  const apiKey = await connectorSecret(settings, (c) => c.apiKeyRef, 'LINEAR_API_KEY');
  // Linear's answer is read whole: past MAX_RESPONSE_BYTES the read errors instead.
  const response = await cappedFetch(fetch)(LINEAR_API_URL, {
    method: 'POST',
    headers: {
      Authorization: apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new ToolApiError(`Linear API ${response.status}: ${body.slice(0, 500)}`, response.status);
  }

  const json = (await response.json()) as GraphQLResponse<T>;
  if (json.errors?.length) {
    const msg = json.errors
      .map((e) => e.extensions?.userPresentableMessage ?? e.message)
      .join('; ');
    // A refused key can come back as a GraphQL error rather than an HTTP 401. Its extension code, not
    // its wording, says it's a login failure, so it reaches tool-failure with the status a 401 would carry.
    if (json.errors.some((e) => e.extensions?.code === 'AUTHENTICATION_ERROR')) {
      throw new ToolApiError(`Linear GraphQL error: ${msg}`, 401);
    }
    throw new Error(`Linear GraphQL error: ${msg}`);
  }
  if (!json.data) {
    throw new Error('Linear GraphQL returned no data');
  }
  return json.data;
}

// ── Schemas ──────────────────────────────────────────────────────────

const STATE_TYPES = ['backlog', 'unstarted', 'started', 'completed', 'canceled', 'triage'] as const;

export const listLinearIssuesSchema = z.object({
  team_key: z
    .string()
    .optional()
    .describe('Team key to scope to, e.g. "ENG" (the uppercase prefix on issue identifiers like ENG-123). Use list_linear_teams to discover keys.'),
  state_types: z
    .array(z.enum(STATE_TYPES))
    .optional()
    .describe('Filter by workflow-state category. One or more of: backlog, unstarted, started, completed, canceled, triage. Omit for all.'),
  assignee_email: z
    .string()
    .optional()
    .describe('Only issues assigned to this exact email address.'),
  project_name: z
    .string()
    .optional()
    .describe('Only issues belonging to the project with this exact name.'),
  created_after: z
    .string()
    .optional()
    .describe('ISO 8601 date/timestamp lower bound (inclusive) on issue creation, e.g. "2026-01-01".'),
  created_before: z
    .string()
    .optional()
    .describe('ISO 8601 date/timestamp upper bound (inclusive) on issue creation.'),
  limit: z
    .number()
    .optional()
    .default(MAX_ISSUES)
    .describe(`Max issues to return (1-${MAX_ISSUES}). Default ${MAX_ISSUES}.`),
});

export const listLinearTeamsSchema = z.object({});

export const listLinearProjectsSchema = z.object({
  team_key: z
    .string()
    .optional()
    .describe('Only projects belonging to the team with this key, e.g. "ENG".'),
  include_completed: z
    .boolean()
    .optional()
    .default(true)
    .describe('Include completed/canceled projects. Default true.'),
  limit: z.number().optional().default(100).describe('Max projects to return (1-250). Default 100.'),
});

// create_data_team_request — the one WRITE mutation in this otherwise read-only
// module (D3). Input is deliberately just the draft_id (D28): the draft's
// title/description live server-side in the pending-draft row and are read from
// there, never retransmitted by the model. draft_id is REQUIRED — there is no
// "resolve the most recent draft" fallback (that picked the wrong draft across
// topics / sessions / collaborators), so the model must name the specific draft
// it is confirming.
export const createDataTeamRequestSchema = z.object({
  draft_id: z
    .string()
    .min(1)
    .describe(
      'The draft_id returned by check_data_availability in the same tool result as the drafted request. Reference the specific draft you are confirming — required.',
    ),
});

// ── Tool definitions ─────────────────────────────────────────────────

export const linearTools = [
  {
    name: 'list_linear_issues',
    description:
      'List issues from Linear (the issue tracker) as tabular rows. Use whenever the user asks about Linear issues, tickets, bugs, engineering throughput, backlog size, completed work, who is working on what, or issue counts by state/team/assignee. Supports filtering by team key, workflow-state category, assignee email, project, and creation date range. Returns {columns, rows} shaped identically to run_sql so the result can be charted or placed on a dashboard. Columns: identifier, title, state, state_type, priority, estimate, team, assignee, project, labels, created_at, started_at, completed_at, updated_at, url. Returns at most 250 issues, so a raw count saturates at 250 — narrow with filters (team_key, state_types, dates) before counting.',
    input_schema: {
      type: 'object' as const,
      properties: {
        team_key: { type: 'string', description: 'Team key, e.g. "ENG" (the prefix on identifiers like ENG-123). Use list_linear_teams to discover keys.' },
        state_types: {
          type: 'array',
          items: { type: 'string', enum: [...STATE_TYPES] },
          description: 'Workflow-state categories to include: backlog, unstarted, started, completed, canceled, triage. Omit for all.',
        },
        assignee_email: { type: 'string', description: 'Only issues assigned to this exact email.' },
        project_name: { type: 'string', description: 'Only issues in the project with this exact name.' },
        created_after: { type: 'string', description: 'ISO 8601 lower bound (inclusive) on createdAt, e.g. "2026-01-01".' },
        created_before: { type: 'string', description: 'ISO 8601 upper bound (inclusive) on createdAt.' },
        limit: { type: 'number', description: `Max issues (1-${MAX_ISSUES}). Default ${MAX_ISSUES}.` },
      },
      required: [],
    },
  },
  {
    name: 'list_linear_teams',
    description:
      'List Linear teams (id, key, name) plus per-team issue counts. Use this first to discover the team key to pass to list_linear_issues or list_linear_projects.',
    input_schema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'list_linear_projects',
    description:
      'List Linear projects with progress and status as tabular rows. Use when the user asks about Linear projects, roadmap, project status, % complete, or target dates. Returns {columns, rows}: name, state, progress, lead, team, start_date, target_date, completed_at, issue_count, url. progress is a 0-1 fraction.',
    input_schema: {
      type: 'object' as const,
      properties: {
        team_key: { type: 'string', description: 'Only projects for this team key, e.g. "ENG".' },
        include_completed: { type: 'boolean', description: 'Include completed/canceled projects. Default true.' },
        limit: { type: 'number', description: 'Max projects (1-250). Default 100.' },
      },
      required: [],
    },
  },
];

// Filing a data-team request is its own connector (connectors/data-requests.ts),
// on only where the org enables data requests.
export const dataRequestTools = [
  {
    name: 'create_data_team_request',
    description:
      'File a data-team request as a Linear ticket in the data team\'s triage queue. This is a WRITE action, so call it ONLY after check_data_availability has returned a data_team_request (with a draft_id) AND the user has explicitly confirmed, in a later message, that they want it filed. Pass the exact draft_id from that tool result — nothing else; the ticket title and description are taken from the server-side draft, not from you. A draft can be filed only by the user who created it, exactly once, and only from a turn after the one that created it, so you must actually surface the draft and get a real "yes" first. Returns the created ticket\'s {identifier, url}.',
    input_schema: {
      type: 'object' as const,
      properties: {
        draft_id: {
          type: 'string',
          description:
            'The draft_id returned by check_data_availability in the same tool result as the drafted request. Required.',
        },
      },
      required: ['draft_id'],
    },
  },
];

// ── Execution ────────────────────────────────────────────────────────

type IssueNode = {
  identifier: string;
  title: string;
  priorityLabel: string | null;
  estimate: number | null;
  url: string;
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  state: { name: string; type: string } | null;
  assignee: { name: string | null; email: string | null } | null;
  team: { key: string; name: string } | null;
  project: { name: string } | null;
  labels: { nodes: Array<{ name: string }> } | null;
};

const ISSUES_QUERY = `
  query ListLinearIssues($filter: IssueFilter, $first: Int!, $after: String) {
    issues(filter: $filter, first: $first, after: $after, orderBy: createdAt) {
      pageInfo { hasNextPage endCursor }
      nodes {
        identifier
        title
        priorityLabel
        estimate
        url
        createdAt
        startedAt
        completedAt
        updatedAt
        state { name type }
        assignee { name email }
        team { key name }
        project { name }
        labels { nodes { name } }
      }
    }
  }
`;

/** Build a Linear IssueFilter object from the tool args, honoring the allowlist. */
function buildIssueFilter(args: z.infer<typeof listLinearIssuesSchema>, allowed: Set<string> | null): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  assertTeamAllowed(args.team_key, allowed);
  if (args.team_key) {
    filter.team = { key: { eq: args.team_key } };
  } else if (allowed) {
    // No explicit team requested: constrain to the allowlisted teams.
    filter.team = { key: { in: [...allowed] } };
  }
  if (args.state_types?.length) filter.state = { type: { in: args.state_types } };
  if (args.assignee_email) filter.assignee = { email: { eq: args.assignee_email } };
  if (args.project_name) filter.project = { name: { eq: args.project_name } };
  if (args.created_after || args.created_before) {
    const createdAt: Record<string, string> = {};
    if (args.created_after) createdAt.gte = args.created_after;
    if (args.created_before) createdAt.lte = args.created_before;
    filter.createdAt = createdAt;
  }
  return filter;
}

const ISSUE_COLUMNS = [
  'identifier', 'title', 'state', 'state_type', 'priority', 'estimate',
  'team', 'assignee', 'project', 'labels',
  'created_at', 'started_at', 'completed_at', 'updated_at', 'url',
] as const;

export async function executeListLinearIssues(args: z.infer<typeof listLinearIssuesSchema>, settings: ConnectorSettings<'linear'>) {
  const cap = Math.max(1, Math.min(MAX_ISSUES, Math.floor(args.limit ?? MAX_ISSUES)));
  const filter = buildIssueFilter(args, getAllowedTeamKeys(settings));

  const nodes: IssueNode[] = [];
  let after: string | null = null;
  while (nodes.length < cap) {
    const pageSize = Math.min(PAGE_SIZE, cap - nodes.length);
    const data: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: IssueNode[] } } =
      await linearGraphQL(ISSUES_QUERY, {
        filter: Object.keys(filter).length ? filter : undefined,
        first: pageSize,
        after,
      }, settings);
    nodes.push(...data.issues.nodes);
    // Guard against a non-advancing cursor: if a page returns no nodes we'd
    // otherwise loop forever while hasNextPage stays true.
    if (!data.issues.nodes.length) break;
    if (!data.issues.pageInfo.hasNextPage) break;
    after = data.issues.pageInfo.endCursor;
    if (!after) break;
  }

  const rows = nodes.map((n) => [
    n.identifier,
    n.title,
    n.state?.name ?? null,
    n.state?.type ?? null,
    n.priorityLabel || 'No priority',
    n.estimate ?? null,
    n.team?.key ?? null,
    n.assignee?.name ?? n.assignee?.email ?? null,
    n.project?.name ?? null,
    n.labels?.nodes?.map((l) => l.name).join(', ') ?? '',
    n.createdAt,
    n.startedAt,
    n.completedAt,
    n.updatedAt,
    n.url,
  ]);

  return {
    columns: [...ISSUE_COLUMNS],
    rows,
    row_count: rows.length,
  };
}

const TEAMS_QUERY = `
  query ListLinearTeams {
    teams(first: 250, orderBy: createdAt) {
      nodes {
        id
        key
        name
        description
        issueCount
      }
    }
  }
`;

export async function executeListLinearTeams(_args: z.infer<typeof listLinearTeamsSchema>, settings: ConnectorSettings<'linear'>) {
  const data: { teams: { nodes: Array<{ id: string; key: string; name: string; description: string | null; issueCount: number }> } } =
    await linearGraphQL(TEAMS_QUERY, {}, settings);
  // Only surface teams the allowlist permits, so discovery never leaks keys the
  // issue/project tools would refuse to read anyway.
  const allowed = getAllowedTeamKeys(settings);
  const teams = allowed
    ? data.teams.nodes.filter((t) => allowed.has(t.key.toUpperCase()))
    : data.teams.nodes;
  return {
    teams,
    count: teams.length,
  };
}

type ProjectNode = {
  name: string;
  state: string | null;
  progress: number | null;
  startDate: string | null;
  targetDate: string | null;
  completedAt: string | null;
  url: string;
  lead: { name: string | null } | null;
  teams: { nodes: Array<{ key: string }> } | null;
  issues: { nodes: Array<unknown> } | null;
};

const PROJECTS_QUERY = `
  query ListLinearProjects($filter: ProjectFilter, $first: Int!, $after: String) {
    projects(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        state
        progress
        startDate
        targetDate
        completedAt
        url
        lead { name }
        teams { nodes { key } }
        issues(first: 250) { nodes { id } }
      }
    }
  }
`;

const PROJECT_COLUMNS = [
  'name', 'state', 'progress', 'lead', 'team',
  'start_date', 'target_date', 'completed_at', 'issue_count', 'url',
] as const;

export async function executeListLinearProjects(args: z.infer<typeof listLinearProjectsSchema>, settings: ConnectorSettings<'linear'>) {
  const cap = Math.max(1, Math.min(MAX_PROJECTS, Math.floor(args.limit ?? 100)));

  const allowed = getAllowedTeamKeys(settings);
  assertTeamAllowed(args.team_key, allowed);

  const filter: Record<string, unknown> = {};
  if (args.team_key) {
    filter.accessibleTeams = { some: { key: { eq: args.team_key } } };
  } else if (allowed) {
    filter.accessibleTeams = { some: { key: { in: [...allowed] } } };
  }
  if (args.include_completed === false) {
    filter.state = { nin: ['completed', 'canceled'] };
  }

  const nodes: ProjectNode[] = [];
  let after: string | null = null;
  while (nodes.length < cap) {
    const pageSize = Math.min(PAGE_SIZE, cap - nodes.length);
    const data: { projects: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ProjectNode[] } } =
      await linearGraphQL(PROJECTS_QUERY, {
        filter: Object.keys(filter).length ? filter : undefined,
        first: pageSize,
        after,
      }, settings);
    nodes.push(...data.projects.nodes);
    if (!data.projects.nodes.length) break;
    if (!data.projects.pageInfo.hasNextPage) break;
    after = data.projects.pageInfo.endCursor;
    if (!after) break;
  }

  const rows = nodes.map((p) => [
    p.name,
    p.state,
    p.progress ?? null,
    p.lead?.name ?? null,
    p.teams?.nodes?.map((t) => t.key).join(', ') ?? '',
    p.startDate,
    p.targetDate,
    p.completedAt,
    p.issues?.nodes?.length ?? 0,
    p.url,
  ]);

  return {
    columns: [...PROJECT_COLUMNS],
    rows,
    row_count: rows.length,
  };
}

// ── create_data_team_request (WRITE mutation) ────────────────────────
//
// The one write path in this module. Files the data-team ask drafted by
// check_data_availability as a Linear ticket, gated by the pending-draft row's
// atomic resolve-and-consume (D22/D28): the draft can be filed only by its
// owner, exactly once, and only from a run later than the one that created it —
// which forces a real turn boundary (a genuine user "yes") between drafting and
// filing. See tasks/dat-846-scope-prod-marts-tool/{plan,decisions}.md.

/** A pending-draft row after it has been atomically resolved and consumed. */
export interface ResolvedDraft {
  id: string;
  title: string;
  description: string;
}

/**
 * Atomically consume the pending-draft row and return it, or null if no
 * eligible row matched. Injectable so the executor is testable with a plain
 * fake; the default runs the single D28 UPDATE ... RETURNING statement.
 */
export type ResolveDraftFn = (params: {
  draftId: string;
  userId: string;
  runId: string;
}) => Promise<ResolvedDraft | null>;

/** Resolve a requester's email from their user id (for the attribution
 * footer). Injectable; the default reads the profiles table. */
export type LookupEmailFn = (userId: string) => Promise<string | null>;

/**
 * Executor context. `userId`/`runId` identify the caller and the current run
 * (both are threaded into the atomic resolution query — ownership and the
 * run-boundary check). `dryRunLinear` (D9/D18/D29) is set only by the eval
 * harness's own RunContext construction, never in production, and short-circuits
 * the real Linear call. `resolveDraft`/`lookupRequesterEmail` default to the
 * real DB but are injectable for tests. Mirrors research.ts's small local
 * `attribution` context rather than importing RunContext directly.
 */
export interface CreateDataTeamRequestCtx {
  userId: string;
  runId: string;
  settings: ConnectorSettings<'linear'>;
  dryRunLinear?: boolean;
  resolveDraft?: ResolveDraftFn;
  lookupRequesterEmail?: LookupEmailFn;
}

/**
 * The atomic resolve-and-consume (D22/D28). A single UPDATE ... RETURNING, not
 * a select-then-update: Postgres evaluates the whole WHERE and performs the
 * consume in one statement, so two near-simultaneous confirmations cannot both
 * pass an eligibility check before either consumes. Zero rows returned is the
 * unified refusal, covering all of:
 *   - id doesn't exist
 *   - user_id != caller (a collaborator who only SAW the id cannot file it)
 *   - already consumed (consumed_at IS NOT NULL)
 *   - expired (expires_at <= now())
 *   - same run as the current call (run_id = current) — requires a turn boundary
 */
// draft_id is bound against a Postgres `uuid` column, so a malformed value
// (a hallucinated / truncated id) would otherwise throw a raw "invalid input
// syntax for type uuid" error instead of the clean "no eligible draft" refusal.
// Guard the format up front and funnel a non-UUID id to the same zero-rows path.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const defaultResolveDraft: ResolveDraftFn = async ({ draftId, userId, runId }) => {
  // A malformed draft_id can never match a real uuid PK — treat it exactly like
  // "no eligible draft" (return null), before any DB access, so the executor
  // surfaces its unified refusal rather than a raw Postgres type error.
  if (!UUID_RE.test(draftId)) return null;
  const { db } = await import('@/lib/db');
  const { dataTeamRequestDrafts } = await import('@/lib/db/schema');
  const { and, eq, isNull, gt, ne, sql } = await import('drizzle-orm');
  const [row] = await db
    .update(dataTeamRequestDrafts)
    .set({ consumedAt: sql`now()` })
    .where(
      and(
        eq(dataTeamRequestDrafts.id, draftId),
        eq(dataTeamRequestDrafts.userId, userId),
        isNull(dataTeamRequestDrafts.consumedAt),
        gt(dataTeamRequestDrafts.expiresAt, sql`now()`),
        ne(dataTeamRequestDrafts.runId, runId),
      ),
    )
    .returning({
      id: dataTeamRequestDrafts.id,
      title: dataTeamRequestDrafts.title,
      description: dataTeamRequestDrafts.description,
    });
  return row ?? null;
};

/** Look up the requester's email for the attribution footer, mirroring
 * run-manager.ts's senderEmail resolution. Self-contained here rather than a
 * shared signature change (D20). */
const defaultLookupRequesterEmail: LookupEmailFn = async (userId) => {
  const { db } = await import('@/lib/db');
  const { profiles } = await import('@/lib/db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db
    .select({ email: profiles.email })
    .from(profiles)
    .where(eq(profiles.id, userId));
  return row?.email ?? null;
};

/** Where requests are filed: the team's key, the label they get, and the setting each came from. */
export interface DataRequestTarget {
  teamKey: string;
  label: string;
  /** Names the settings in errors. */
  teamKeySetting: string;
  labelSetting: string;
}

/**
 * The single Linear team this tool writes into and the label it puts on the
 * ticket: `integrations.linear.requestTeamKey` / `requestLabel`. With no
 * stored config, LINEAR_DATA_TEAM_KEY and the declared pack's label (there was
 * never an env var for it), unless that pack turns enableDataRequests off. REQUIRED — throws a clear config error if unset
 * (fail closed, D14), never silently defaulting to a real team. Deliberately
 * independent of the read allowlist (allowedTeamKeys), which scopes READS only
 * (D43); this is the fixed WRITE target.
 */
export function getDataRequestTarget(settings: ConnectorSettings<'linear'>): DataRequestTarget {
  if (settings.source === 'org-config') {
    const { enableDataRequests, requestTeamKey, requestLabel } = settings.config;
    if (!enableDataRequests) throw new Error('Data requests are not enabled in the org config (integrations.linear.enableDataRequests).');
    // The schema requires both when enableDataRequests is set; this is the type's view.
    if (!requestTeamKey || !requestLabel) {
      throw new Error('integrations.linear.requestTeamKey and requestLabel must be set to file data requests.');
    }
    return {
      teamKey: requestTeamKey,
      label: requestLabel,
      teamKeySetting: 'integrations.linear.requestTeamKey',
      labelSetting: 'integrations.linear.requestLabel',
    };
  }
  const declared = declaredPackSettings('linear');
  if (declared && !declared.enableDataRequests) {
    throw new Error('Data requests are not enabled in the ORG_CONFIG_PACK pack (integrations.linear.enableDataRequests).');
  }
  const teamKey = process.env.LINEAR_DATA_TEAM_KEY?.trim();
  if (!teamKey) {
    throw new Error(
      'LINEAR_DATA_TEAM_KEY environment variable is not set. Set it to the key of the Linear team this tool files data-team requests into. It is intentionally separate from LINEAR_ALLOWED_TEAM_KEYS, which scopes reads.',
    );
  }
  const label = declared?.requestLabel;
  if (!label) {
    throw new Error('No label for data requests: with no org config stored, it comes from the ORG_CONFIG_PACK pack (integrations.linear.requestLabel).');
  }
  return { teamKey, label, teamKeySetting: 'LINEAR_DATA_TEAM_KEY', labelSetting: 'integrations.linear.requestLabel' };
}

// Raw, unfiltered teams query (D14 — NOT the allowedTeamKeys read path).
// Scalar fields ONLY, deliberately: labels(first: 250) nested under
// teams(first: 250) multiplies out to ~75k query complexity against Linear's
// 10k-per-query ceiling, so every filing attempt died with
// `Linear API 400: "Query too complex."` before it could resolve a team. Labels
// are fetched in a second, team-scoped call below instead.
const DATA_TEAM_QUERY = `
  query DataTeamLookup {
    teams(first: 250) {
      nodes {
        id
        key
      }
    }
  }
`;

// Labels for the single team resolved above. Scoped to one team rather than
// paginating labels under every team, which keeps complexity ~250 instead of
// 250 × 250. Split out from DATA_TEAM_QUERY for exactly that reason — keep these
// two calls separate.
const DATA_TEAM_LABELS_QUERY = `
  query DataTeamLabels($teamId: String!) {
    team(id: $teamId) {
      labels(first: 250) { nodes { id name } }
    }
  }
`;

/**
 * Resolve the configured data team's id and the id of its request label.
 * Fails closed with a clear error if the team is not found (e.g. a misconfigured
 * key) or the label does not exist — the label is NOT auto-created (D31).
 */
async function resolveTeamAndLabel(
  { teamKey, label: labelName, teamKeySetting, labelSetting }: DataRequestTarget,
  settings: ConnectorSettings<'linear'>,
): Promise<{ teamId: string; labelId: string }> {
  const data = await linearGraphQL<{
    teams: { nodes: Array<{ id: string; key: string }> };
  }>(DATA_TEAM_QUERY, {}, settings);

  const team = data.teams.nodes.find((t) => t.key.toUpperCase() === teamKey.toUpperCase());
  if (!team) {
    throw new Error(
      `Linear team "${teamKey}" (from ${teamKeySetting}) was not found in this workspace. Check the configured team key.`,
    );
  }

  const labelData = await linearGraphQL<{
    team: { labels: { nodes: Array<{ id: string; name: string }> } } | null;
  }>(DATA_TEAM_LABELS_QUERY, { teamId: team.id }, settings);

  const label = labelData.team?.labels.nodes.find((l) => l.name === labelName);
  if (!label) {
    throw new Error(
      `The "${labelName}" label (from ${labelSetting}) does not exist on team "${teamKey}". Create it in Linear first — this tool does not auto-create labels.`,
    );
  }

  return { teamId: team.id, labelId: label.id };
}

const CREATE_ISSUE_MUTATION = `
  mutation CreateDataTeamIssue($input: IssueCreateInput!) {
    issueCreate(input: $input) {
      success
      issue { identifier url }
    }
  }
`;

/**
 * Create the Linear issue. Explicitly checks `issueCreate.success` before
 * reading identifier/url (D14) — Linear can return HTTP 200 with success:false
 * and a null issue, which linearGraphQL's ok/errors handling does not catch.
 */
async function createIssue(
  input: {
    teamId: string;
    title: string;
    description: string;
    labelIds: string[];
  },
  settings: ConnectorSettings<'linear'>,
): Promise<{ identifier: string; url: string }> {
  const data = await linearGraphQL<{
    issueCreate: { success: boolean; issue: { identifier: string; url: string } | null };
  }>(CREATE_ISSUE_MUTATION, { input }, settings);

  if (!data.issueCreate.success || !data.issueCreate.issue) {
    throw new Error(
      'Linear rejected the data-team request (issueCreate returned success: false). No ticket was created; the draft has already been consumed, so ask the user to re-run the scope check for a fresh draft.',
    );
  }
  return {
    identifier: data.issueCreate.issue.identifier,
    url: data.issueCreate.issue.url,
  };
}

/** Append the server-resolved requester attribution to the draft body (D20).
 * The dbt-not-checked caveat (D31) already lives in the draft description
 * assembled by check_data_availability, so it is carried through verbatim. */
function buildTicketDescription(draftDescription: string, requesterEmail: string | null): string {
  const footer = requesterEmail
    ? `Requested by: ${requesterEmail}`
    : 'Requested by: (unknown — requester email could not be resolved)';
  return `${draftDescription}\n\n---\n${footer}`;
}

export async function executeCreateDataTeamRequest(
  args: z.infer<typeof createDataTeamRequestSchema>,
  ctx: CreateDataTeamRequestCtx,
): Promise<{ type: 'data'; data: { identifier: string; url: string; dry_run?: boolean } }> {
  const resolveDraft = ctx.resolveDraft ?? defaultResolveDraft;

  // (1)+(2) SETUP validation FIRST, before we resolve+consume any draft. Both
  // steps are pure "where to file" config/lookups (D14/D31), independent of the
  // draft's content: getDataRequestTarget() reads the config; resolveTeamAndLabel()
  // resolves the fixed write-target team id and its request label id. Running
  // them ahead of the consume means an environment/setup problem the user did
  // NOT cause — an unset request team, a missing/misconfigured team, or
  // a not-yet-created request label (a documented go-live precondition that
  // may well be absent when the first user hits this) — fails WITHOUT burning a
  // valid draft, so the user isn't forced to re-run the whole scope check to
  // recover from a config problem.
  //
  // Skipped entirely under dryRunLinear (D9/D18/D29): the eval harness's dry-run
  // path must reach a simulated result WITHOUT calling linearGraphQL and without
  // needing any Linear config, so we neither read the team key nor hit the
  // network here when dry-running. The consume below still runs in dry-run.
  let filing: { teamId: string; labelId: string } | undefined;
  if (!ctx.dryRunLinear) {
    filing = await resolveTeamAndLabel(getDataRequestTarget(ctx.settings), ctx.settings);
  }

  // (3) Atomically resolve + consume the draft (D22/D28). A single
  // UPDATE ... RETURNING (see defaultResolveDraft): Postgres evaluates the whole
  // WHERE and performs the consume in one statement. Zero rows returned = one
  // unified "no eligible draft" refusal (not found / wrong owner / expired /
  // already consumed / same run). This now runs AFTER setup validation, so a
  // setup failure above never reaches (and never consumes) the draft.
  const draft = await resolveDraft({
    draftId: args.draft_id,
    userId: ctx.userId,
    runId: ctx.runId,
  });
  if (!draft) {
    throw new Error(
      'No eligible data-team request draft was found for this confirmation. A draft can be filed only by the user who created it, exactly once, before it expires, and only from a turn after the one that created it. Re-run check_data_availability to draft a fresh request.',
    );
  }

  // (4) Dry-run short-circuit (D9/D18/D29) — set only by the eval harness's own
  // RunContext, never in production. The draft is already consumed above, so
  // eval runs exercise the same single-use behavior; we just never touch Linear.
  // `filing` is intentionally unresolved on this path (setup validation skipped).
  if (ctx.dryRunLinear) {
    return {
      type: 'data',
      data: { identifier: 'DRY-RUN', url: 'https://linear.app/dry-run', dry_run: true },
    };
  }

  // `filing` is guaranteed set here: it is assigned whenever !dryRunLinear (the
  // only other path), and the dry-run branch has already returned.
  const { teamId, labelId } = filing!;

  // (5) Server-resolved requester attribution footer (D20). Title/description
  // come from the resolved row (D28) — never anything the model retransmitted.
  const lookupEmail = ctx.lookupRequesterEmail ?? defaultLookupRequesterEmail;
  const email = await lookupEmail(ctx.userId);
  const description = buildTicketDescription(draft.description, email);

  // (6) File the ticket; success is checked inside createIssue (D14). On a
  // genuine filing failure (issueCreate returns success:false, createIssue
  // throws) the draft STAYS consumed (D28/behavior-10): a real filing attempt
  // on a now-stale draft is not silently retriable — the user re-runs the scope
  // check for a fresh draft. Only the SETUP failures above (before the consume)
  // avoid burning a draft.
  const { identifier, url } = await createIssue({
    teamId,
    title: draft.title,
    description,
    labelIds: [labelId],
  }, ctx.settings);

  return { type: 'data', data: { identifier, url } };
}
