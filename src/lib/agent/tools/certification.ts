import { z } from 'zod';
import { and, DrizzleQueryError, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { dashboardCertificationReviews, dashboards, dashboardWidgets } from '@/lib/db/schema';
import { applyProposal, mergeReview, proposalProblems } from '@/lib/dashboards/certification-audit';
import { NoSnowflakeConnectionError, normalizeFilterValues, refreshDashboardWidgets } from '@/lib/dashboards/refresh';
import { widgetSqlSource } from '@/lib/dashboards/data-sources';
import type { DashboardFilterDefinition } from '@/types';
import { computeCertificationContentHash } from '@/lib/dashboards/certification';
import type { CertificationReviewStatus } from '@/lib/dashboards/certification-types';
import { getCatalogScope } from '@/lib/org-config/catalog';
import { getPromptSemantic } from '@/lib/org-config/current';
import { savedSqlDialects } from '@/lib/warehouse/saved-sql';
import { queryFailure } from '@/lib/warehouse/query-failure';
import { queryErrorCode } from '@/lib/warehouse/query-errors';
import { agentQueryLog } from '@/lib/warehouse/query-log';
import type { SnowflakeClient } from '@/lib/warehouse/adapters/snowflake';
import type { RunConnections } from '@/lib/warehouse/run-connections';
import { executeValidateDashboardWidgets } from './dashboard';
import { onRunDashboard } from './run-dashboard-scope';

// ── Schema ───────────────────────────────────────────────────

const criterion = z.enum(['marts', 'simplicity', 'scope', 'correctness', 'refreshable', 'time_range', 'title']);

const proposalSchema = z.object({
  sql: z.string().min(1),
  granularity: z.record(z.string(), z.string().min(1)).optional(),
  aggregate: z.string().min(1).optional(),
  justification: z.string().min(1),
  changes_numbers: z.boolean(),
  result_comparison: z.object({
    matches: z.boolean(),
    current_summary: z.string(),
    proposed_summary: z.string(),
    explanation: z.string(),
  }).optional(),
  fix_prompt: z.string().min(1),
  optional: z.boolean().default(false),
});

export const submitCertificationReviewSchema = z.object({
  summary: z.string().min(1),
  dashboard_findings: z.array(z.object({ criterion, message: z.string() })).default([]),
  widgets: z.array(z.object({
    widget_id: z.string(),
    title: z.string().default(''),
    verdict: z.enum(['pass', 'fail', 'question']),
    findings: z.array(z.object({ criterion, message: z.string() })).default([]),
    questions: z.array(z.string()).default([]),
    proposal: proposalSchema.optional(),
    reopen_reason: z.string().optional(),
  })),
  fix_plan: z.object({
    steps: z.array(z.object({
      title: z.string(),
      widget_ids: z.array(z.string()).default([]),
      detail: z.string().default(''),
    })).default([]),
    combined_prompt: z.string().default(''),
  }),
});

// ── Tool definition ──────────────────────────────────────────

const CRITERIA = ['marts', 'simplicity', 'scope', 'correctness', 'refreshable', 'time_range', 'title'];

export const certificationTools = [
  {
    name: 'submit_certification_review',
    description: `Submit the certification review. Call it once, at the end, with a verdict for EVERY widget on the dashboard. If it answers "Not saved" (a proposal would fail the checks as written), fix or drop those proposals and call it again with the full review.

The server then enforces the blocking rules (a query that errors or returns nothing, static data, any table outside the marts layer, SQL that ignores the dashboard time range when the title names no timeframe, a blank or placeholder dashboard title), stores the review, and returns the final per-widget verdicts and whether the dashboard passed. The owner sees the review as a card in the chat and, if it passed, is asked whether to certify and publish.

verdict: "pass" (meets every criterion), "fail" (must change; give a proposal whenever better SQL exists), "question" (only the owner can resolve it).`,
    input_schema: {
      type: 'object' as const,
      properties: {
        summary: { type: 'string', description: 'Two or three sentences: overall result and the main issues.' },
        dashboard_findings: {
          type: 'array',
          description: 'Problems with the dashboard as a whole, e.g. { criterion: "title", message } when the title does not say what the dashboard shows. Any entry blocks certification. Empty when none.',
          items: {
            type: 'object',
            properties: {
              criterion: { type: 'string', enum: CRITERIA },
              message: { type: 'string' },
            },
            required: ['criterion', 'message'],
          },
        },
        widgets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              widget_id: { type: 'string' },
              title: { type: 'string' },
              verdict: { type: 'string', enum: ['pass', 'fail', 'question'] },
              findings: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    criterion: { type: 'string', enum: CRITERIA },
                    message: { type: 'string', description: 'What is wrong, specifically (tables, logic, scope).' },
                  },
                  required: ['criterion', 'message'],
                },
              },
              questions: { type: 'array', items: { type: 'string' }, description: 'Questions only the owner can answer.' },
              reopen_reason: {
                type: 'string',
                description: 'Only to fail a widget whose prior standing is carried or applied_proposal: the specific new evidence that the earlier judgement was wrong. Without it such a widget passes.',
              },
              proposal: {
                type: 'object',
                description: 'Better SQL you wrote AND ran. Omit when you have none.',
                properties: {
                  sql: { type: 'string', description: 'Drop-in replacement for the widget query: same output aliases and :param placeholders.' },
                  granularity: {
                    type: 'object',
                    description: 'Replacement SQL for granularity options, keyed by option key (e.g. { "week": "SELECT ..." }). Required for every grain whose query also needs the fix; grains left out keep their current query.',
                    additionalProperties: { type: 'string' },
                  },
                  aggregate: { type: 'string', description: 'Replacement for the chart\'s aggregate query, when it needs the fix too.' },
                  justification: { type: 'string', description: 'Why it is better: source mart/cube and its definition, complexity before → after, result comparison.' },
                  changes_numbers: { type: 'boolean', description: 'True when it returns different numbers from the current query.' },
                  result_comparison: {
                    type: 'object',
                    properties: {
                      matches: { type: 'boolean' },
                      current_summary: { type: 'string', description: 'e.g. "Jun total 1.42M, 12 rows"' },
                      proposed_summary: { type: 'string' },
                      explanation: { type: 'string', description: 'Why they differ, or confirmation they agree.' },
                    },
                    required: ['matches', 'current_summary', 'proposed_summary', 'explanation'],
                  },
                  fix_prompt: { type: 'string', description: 'Self-contained instruction for the dashboard agent, starting "Certification fix:".' },
                  optional: { type: 'boolean', description: 'True for a suggestion on a widget that already passes.' },
                },
                required: ['sql', 'justification', 'changes_numbers', 'fix_prompt'],
              },
            },
            required: ['widget_id', 'verdict', 'findings', 'questions'],
          },
        },
        fix_plan: {
          type: 'object',
          properties: {
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  widget_ids: { type: 'array', items: { type: 'string' } },
                  detail: { type: 'string' },
                },
                required: ['title', 'widget_ids', 'detail'],
              },
            },
            combined_prompt: { type: 'string', description: 'One message applying every non-optional proposal; empty when none.' },
          },
          required: ['steps', 'combined_prompt'],
        },
      },
      required: ['summary', 'widgets', 'fix_plan'],
    },
  },
];

// ── Executor ─────────────────────────────────────────────────

export interface SubmitCertificationReviewResult {
  status: CertificationReviewStatus;
  passed: boolean;
  dashboard_findings: { criterion: string; message: string }[];
  widgets: { widget_id: string; title: string; verdict: string; server_notes?: string[] }[];
  note: string;
}

export async function executeSubmitCertificationReview(
  args: z.infer<typeof submitCertificationReviewSchema>,
  ctx: { runId?: string; dashboardId?: string; orgId?: string; connectionId?: string; connections?: Pick<RunConnections, 'list'> },
): Promise<SubmitCertificationReviewResult> {
  if (!ctx.runId || !ctx.dashboardId || !ctx.orgId) {
    throw new Error('submit_certification_review is only available in a certification review run.');
  }

  // The review row is created with the run by POST /api/dashboards/[id]/certify;
  // its absence means this is not a review run, whatever the tool list says.
  const [review] = await db
    .select()
    .from(dashboardCertificationReviews)
    .where(and(
      eq(dashboardCertificationReviews.runId, ctx.runId),
      eq(dashboardCertificationReviews.dashboardId, ctx.dashboardId),
    ));
  if (!review) throw new Error('No certification review is open for this run.');
  if (review.status !== 'running') throw new Error('This review is already closed (submitted or stopped).');

  // The title is read now, not from the brief: the owner may have renamed the
  // dashboard mid-review (which also changes the content hash below).
  const [dashboard] = await db
    .select({ title: dashboards.title, filterDefinitions: dashboards.filterDefinitions })
    .from(dashboards)
    .where(and(eq(dashboards.id, ctx.dashboardId), eq(dashboards.orgId, ctx.orgId)));

  // A proposal is applied as written, by the owner or the fix loop. One that
  // would fail the next review's own rules just burns a round, so send it
  // back now; the review stays open for the corrected submission.
  const widgetRows = await db
    .select({
      id: dashboardWidgets.id,
      type: dashboardWidgets.type,
      title: dashboardWidgets.title,
      config: dashboardWidgets.config,
      query: dashboardWidgets.query,
      queryParams: dashboardWidgets.queryParams,
      dataSource: dashboardWidgets.dataSource,
      connectionId: dashboardWidgets.connectionId,
    })
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, ctx.dashboardId));
  const widgetById = new Map(widgetRows.map((w) => [w.id, w]));
  const filterDefs = (dashboard?.filterDefinitions ?? []) as DashboardFilterDefinition[];
  // As a refresh picks it: the query's connection, else (a chart whose SQL is only its grains) the widget's.
  const connectionOf = (widget: (typeof widgetRows)[number]) => widgetSqlSource(widget)?.connectionId ?? widget.connectionId;
  const proposed = args.widgets.flatMap((w) => {
    const widget = widgetById.get(w.widget_id);
    return w.proposal && widget ? [connectionOf(widget)] : [];
  });
  // A proposal's tables are checked against the answer surface of the connection it runs on.
  const { orgId } = ctx;
  const scopes = new Map(await Promise.all([...new Set(proposed)].map(async (id) => [id, await getCatalogScope(orgId, id)] as const)));
  const semantic = await getPromptSemantic(ctx.orgId);
  // A proposal replaces the widget's SQL on the widget's connection: checked in that connection's dialect.
  const dialectOf = args.widgets.some((w) => w.proposal) ? await savedSqlDialects(ctx.orgId) : () => 'snowflake' as const;
  // As validation resolves a widget saved with no connection (executeValidateDashboardWidgets): the run's, unless
  // the run's connections leave the org's default out; then unknown.
  const orgDefaultLeftOut = ctx.connections !== undefined && ctx.connections.list.length > 0 && !ctx.connections.list.some((c) => c.default);
  const unsetRunsOn = orgDefaultLeftOut ? undefined : ctx.connectionId;
  const rejected = args.widgets.flatMap((w) => {
    const widget = widgetById.get(w.widget_id);
    if (!w.proposal || !widget) return [];
    const connectionId = connectionOf(widget);
    const dialect = dialectOf(connectionId);
    const scope = scopes.get(connectionId)!;
    const problems = proposalProblems(widget, w.proposal, filterDefs, scope, semantic, dialect, connectionId ?? unsetRunsOn);
    return problems.length > 0 ? [`- ${widget.title ?? w.widget_id} (${w.widget_id}): ${problems.join('; ')}`] : [];
  });
  if (rejected.length > 0) {
    throw new Error(
      `Not saved: these proposals would fail the next review's checks as written. Fix the SQL (run it again) or drop the proposal, then call submit_certification_review again with the full review.\n${rejected.join('\n')}`,
    );
  }
  const merged = mergeReview(review.preAudit ?? [], args, { title: dashboard?.title ?? null });

  // Runs are serialized per session, but the owner can still edit a widget by
  // hand mid-review. A verdict on a dashboard that has since changed can't be
  // certified; record it as incomplete so the card asks for a re-run.
  const currentHash = await computeCertificationContentHash(ctx.dashboardId, ctx.orgId);
  const changed = currentHash !== review.contentHash;
  const status: CertificationReviewStatus = changed
    ? 'incomplete'
    : merged.passed ? 'passed' : 'changes_requested';

  const updated = await db
    .update(dashboardCertificationReviews)
    .set({
      status,
      dashboardFindings: merged.dashboard_findings,
      widgets: merged.widgets,
      fixPlan: merged.fix_plan,
      summary: changed
        ? `The dashboard changed while it was being reviewed. Run the review again. (${merged.summary})`
        : merged.summary,
      completedAt: new Date(),
    })
    // Guarded on 'running': a Stop or a superseding re-certify can close the
    // review between the read above and this write, and must not be undone.
    .where(and(
      eq(dashboardCertificationReviews.id, review.id),
      onRunDashboard(dashboardCertificationReviews.dashboardId, ctx.dashboardId, ctx.orgId),
      eq(dashboardCertificationReviews.status, 'running'),
    ))
    .returning({ id: dashboardCertificationReviews.id });
  if (updated.length === 0) throw new Error('This review was stopped before the result was saved.');

  return {
    status,
    passed: status === 'passed',
    dashboard_findings: merged.dashboard_findings,
    widgets: merged.widgets.map((w) => ({
      widget_id: w.widget_id,
      title: w.title,
      verdict: w.verdict,
      ...(w.server_notes ? { server_notes: w.server_notes } : {}),
    })),
    note: changed
      ? 'The dashboard changed during the review, so the result was stored as incomplete. Tell the owner to run the review again.'
      : status === 'passed'
        ? 'Every widget passed. The owner will be asked whether to certify and publish. It is NOT certified yet.'
        : 'Changes are needed before the dashboard can be certified. The owner sees the full review and the fix plan in a card.',
  };
}

// ── apply_certification_proposal (loop fix runs only) ────────

export const applyCertificationProposalSchema = z.object({
  widget_id: z.string(),
});

export const certificationFixTools = [
  {
    name: 'apply_certification_proposal',
    description: `Apply the certification reviewer's proposed SQL to a widget, exactly as the reviewer wrote and tested it: the widget's query, plus any granularity or aggregate queries the proposal replaces. Chart type, title, axes and filters are kept, and the widget's data is refreshed. Use it for every widget the fix instruction says has a proposal, instead of writing the SQL yourself. Then run validate_dashboard_widgets as usual.`,
    input_schema: {
      type: 'object' as const,
      properties: {
        widget_id: { type: 'string', description: 'The widget to fix, as named in the fix instruction.' },
      },
      required: ['widget_id'],
    },
  },
];

/**
 * The app database's failure refreshing the widget after its proposal was applied (loading the widget, the
 * dashboard's connections): ours, not the warehouse's, so it names neither it nor the database's text.
 */
export const CERTIFICATION_REFRESH_FAILED_MESSAGE = 'Refreshing the widget failed on our side. Try again later.';

/**
 * Writes the certification review `reviewId` of the run's dashboard, in the run's org:
 * dashboard_certification_reviews has no org_id, so a write by the review's id alone would reach any dashboard's
 * review, in any org. A review id of another dashboard changes nothing. False when it wrote nothing.
 */
export async function updateReviewOnRunDashboard(
  reviewId: string,
  dashboardId: string,
  orgId: string,
  values: Partial<typeof dashboardCertificationReviews.$inferInsert>,
): Promise<boolean> {
  const written = await db
    .update(dashboardCertificationReviews)
    .set(values)
    .where(and(eq(dashboardCertificationReviews.id, reviewId), onRunDashboard(dashboardCertificationReviews.dashboardId, dashboardId, orgId)))
    .returning({ id: dashboardCertificationReviews.id });
  return written.length > 0;
}

/**
 * Writes a widget of the run's dashboard, in the run's org: dashboard_widgets has no org_id, so a write by
 * the widget's id alone would reach any dashboard's widget, in any org. A widget id of another dashboard changes nothing.
 * False when it wrote nothing.
 */
export async function updateWidgetOnRunDashboard(
  widgetId: string,
  dashboardId: string,
  orgId: string,
  values: Partial<typeof dashboardWidgets.$inferInsert>,
): Promise<boolean> {
  const written = await db
    .update(dashboardWidgets)
    .set(values)
    .where(and(eq(dashboardWidgets.id, widgetId), onRunDashboard(dashboardWidgets.dashboardId, dashboardId, orgId)))
    .returning({ id: dashboardWidgets.id });
  return written.length > 0;
}

export async function executeApplyCertificationProposal(
  args: z.infer<typeof applyCertificationProposalSchema>,
  ctx: {
    runId?: string;
    dashboardId?: string;
    orgId?: string;
    connectionId?: string;
    userId?: string;
    snowflakeConnection?: SnowflakeClient;
    /** The run's connections (W.9): a widget pinned to another than the run's is tested on its own first. */
    connections?: Pick<RunConnections, 'list' | 'client'>;
    signal?: AbortSignal;
  },
): Promise<{ applied: true; widget_id: string; changes_numbers: boolean; refresh_error?: string }> {
  if (!ctx.runId || !ctx.dashboardId || !ctx.orgId) {
    throw new Error('apply_certification_proposal is only available in a certification fix run.');
  }
  // The review this run is fixing names the run as its fix_run_id.
  const [review] = await db
    .select({ widgets: dashboardCertificationReviews.widgets, requestedBy: dashboardCertificationReviews.requestedBy })
    .from(dashboardCertificationReviews)
    .where(and(
      eq(dashboardCertificationReviews.fixRunId, ctx.runId),
      eq(dashboardCertificationReviews.dashboardId, ctx.dashboardId),
    ));
  if (!review) throw new Error('No certification review is being fixed in this run.');

  const proposal = review.widgets?.find((w) => w.widget_id === args.widget_id)?.proposal;
  if (!proposal || proposal.optional) {
    throw new Error(`The review has no required proposal for widget ${args.widget_id}. Fix it as the instruction describes instead.`);
  }

  const [widget] = await db
    .select()
    .from(dashboardWidgets)
    .where(and(eq(dashboardWidgets.id, args.widget_id), eq(dashboardWidgets.dashboardId, ctx.dashboardId)));
  if (!widget) throw new Error(`Widget ${args.widget_id} is not on this dashboard.`);

  // On a widget pinned to another connection than the run's, nothing says where the reviewer ran the SQL (the
  // pre-audit validates the widget on its own): it is tested there before it is written.
  // Without the run's connections it can't be, and is refused.
  const pinned = widgetSqlSource({ ...widget, connectionId: widget.connectionId ?? null })?.connectionId ?? widget.connectionId ?? undefined;
  const elsewhere = pinned !== undefined && ctx.connectionId !== undefined && pinned !== ctx.connectionId;
  if (elsewhere && !ctx.connections) {
    throw new Error(`Widget ${args.widget_id} runs on the connection "${pinned}"; this run's SQL runs on "${ctx.connectionId}". Leave it for the owner to fix.`);
  }

  const applied = applyProposal(widget, proposal);
  if (applied.problems.length > 0) {
    throw new Error(`The proposal no longer fits this widget: ${applied.problems.join('; ')}.`);
  }

  // Write to whichever source the widget refreshes from: data_source wins
  // over the legacy query column (coerceWidgetDataSource). A tool-backed
  // widget the reviewer moved to marts becomes a Snowflake one. A 'sql'
  // source keeps its own connection (widgetSqlSource).
  const source = widget.dataSource?.kind === 'snowflake' || widget.dataSource?.kind === 'sql'
    ? { dataSource: { ...widget.dataSource, query: applied.query } }
    : { dataSource: null, query: applied.query };
  // A pinned widget keeps its connection, where it was just tested and refreshes.
  const written = { ...source, config: applied.config as typeof widget.config, ...(ctx.connectionId !== undefined && { connectionId: elsewhere ? pinned : ctx.connectionId }) };
  if (elsewhere) {
    const { results: [tested] } = await executeValidateDashboardWidgets(
      { dashboard_id: ctx.dashboardId, widget_ids: [widget.id] },
      ctx.snowflakeConnection,
      ctx.orgId,
      agentQueryLog({ orgId: ctx.orgId, userId: ctx.userId, runId: ctx.runId, dashboardId: ctx.dashboardId, connectionId: ctx.connectionId }),
      ctx.connectionId,
      ctx.signal,
      ctx.connections,
      [{ ...widget, ...written } as typeof widget],
    );
    if (!tested || tested.status === 'error' || tested.status === 'skipped') {
      throw new Error(`The proposal for widget ${args.widget_id} failed on the connection "${pinned}" it runs on, so it wasn't applied: ${(tested?.error ?? tested?.note ?? 'it was not run').replace(/\.$/, '')}. Leave it for the owner to fix.`);
    }
  }
  if (!(await updateWidgetOnRunDashboard(widget.id, ctx.dashboardId, ctx.orgId, { ...written, updatedAt: new Date() }))) {
    throw new Error(`Widget ${args.widget_id} is not on this dashboard.`);
  }

  // Fresh rows for the new SQL, so the chart shows what it now computes.
  const [dashboard] = await db
    .select({ id: dashboards.id, userId: dashboards.userId, filterDefinitions: dashboards.filterDefinitions, filterValues: dashboards.filterValues })
    .from(dashboards)
    .where(and(eq(dashboards.id, ctx.dashboardId), eq(dashboards.orgId, ctx.orgId)));
  let refreshError: string | undefined;
  try {
    const filterDefs = (dashboard?.filterDefinitions ?? []) as DashboardFilterDefinition[];
    const { results } = await refreshDashboardWidgets({
      dashboard: { id: ctx.dashboardId, userId: dashboard!.userId, orgId: ctx.orgId },
      requesterId: review.requestedBy,
      filterDefs,
      filterValues: normalizeFilterValues(filterDefs, (dashboard?.filterValues ?? {}) as Record<string, unknown>),
      persist: true,
      widgetIds: [widget.id],
      // For the agent, as the refresh route answers an editor: the run just wrote this SQL, so its own error
      // is shown, redacted; a login's, the network's or the warehouse's is generic. Refresh logs each one's code.
      clientErrors: { showInputError: true },
    });
    const result = results[0] as { error?: string; partial_error?: string } | undefined;
    refreshError = result?.error ?? result?.partial_error;
  } catch (err) {
    // The refresh refused whole: its own words when no connection can be used, a limit's or a timeout's message;
    // anything else (the app database, resolving the connection) generic. Its code is logged, never its text.
    console.error(`[certification] refresh of widget ${widget.id} after its proposal failed: ${queryErrorCode(err)}`);
    // The app database's generic message isn't the warehouse's.
    const failedMessage = err instanceof DrizzleQueryError ? CERTIFICATION_REFRESH_FAILED_MESSAGE : undefined;
    refreshError = err instanceof NoSnowflakeConnectionError ? err.message : queryFailure(err, { isInputError: () => false, failedMessage }).error;
  }

  return {
    applied: true,
    widget_id: widget.id,
    changes_numbers: proposal.changes_numbers,
    ...(refreshError ? { refresh_error: refreshError } : {}),
  };
}
