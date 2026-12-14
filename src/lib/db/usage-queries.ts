import { db } from '@/lib/db';
import { sql } from 'drizzle-orm';
import type { RunSurface } from '@/lib/agent/run-surface';
import { foldSurfaceRows, type SurfaceRow, type SurfaceTrendPoint } from './usage-surface-core';
import { foldReliability, type AttemptRow, type ReliabilityStats, type ReliabilityWindow, type RunRow } from './reliability-core';
import { resolveLlmProviderConfig, servedByBedrock, tryGetLlmProviderConfig } from '@/lib/agent/provider-config';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { ZERO_SPEND, addSpend, priceTokens, type SpendBreakdown } from './usage-pricing';

// ─────────────────────────────────────────────────────────────────────────────
// Semantics of `runs.{input,output,cache_creation,cache_read}_tokens`:
//
//   Before the claude_calls cutover, `runs.*_tokens` only captured tokens from
//   the agent's main loop (one batch write at run completion). Auxiliary Claude
//   calls (memory_retriever, memory_extractor, review_analysis, deep_research)
//   were billed by Anthropic but invisible in this column.
//
//   After the cutover (see src/lib/db/usage-recorder.ts + the claude_calls
//   table), `runs.*_tokens` is atomically incremented per-call and includes
//   ALL Claude calls attributable to the run — main loop + every auxiliary
//   in-run source. Cross-deploy time-series of these columns will show a
//   step-up at the cutover that does NOT represent a real change in usage.
//
//   For per-source attribution or for periods that span the cutover, query
//   app.claude_calls (which is authoritative from the cutover forward) instead
//   of relying on the rolled-up runs columns.
// ─────────────────────────────────────────────────────────────────────────────

type TrendPeriod = 'day' | 'week' | 'month';

// GROUP BY only emits buckets that have rows, so a day with no activity was
// simply missing from a trend and the charts skipped that date instead of
// drawing a zero. Every trend query LEFT JOINs its aggregate onto this
// calendar seed so empty buckets surface as explicit zeros. The seed is
// truncated exactly like the aggregates (UTC, Postgres ISO weeks), which is
// what keeps the join keys aligned.
//
// `endOffsetDays` trims the end of the calendar: the time-saved trend passes 1
// because its nightly judge only scores settled days — seeding "today" there
// would draw a false zero for a day that simply hasn't been scored yet.
//
// Callers render the bucket with to_char(..., 'YYYY-MM-DD') rather than
// round-tripping it through a JS Date: node-postgres parses the naive UTC
// timestamp as *local* time, so on any server ahead of UTC toISOString()
// shifted every label back a day (month buckets read "05-31" instead of
// "06-01").
function trendSeries(period: TrendPeriod, range: number, endOffsetDays = 0) {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const step = sql.raw(period === 'week' ? '1 week' : period === 'month' ? '1 month' : '1 day');
  const intervalLiteral = sql.raw(`${range} days`);
  const endOffsetLiteral = sql.raw(`${endOffsetDays} days`);

  return sql`
    SELECT generate_series(
      date_trunc('${truncUnit}', (NOW() - INTERVAL '${intervalLiteral}') AT TIME ZONE 'UTC'),
      date_trunc('${truncUnit}', (NOW() - INTERVAL '${endOffsetLiteral}') AT TIME ZONE 'UTC'),
      INTERVAL '${step}'
    ) AS bucket
  `;
}

export interface UsageSummary {
  dau: number;
  wau: number;
  mau: number;
  conversationsToday: number;
  conversationsWeek: number;
  conversationsMonth: number;
  tokensToday: number;
  tokensWeek: number;
  tokensMonth: number;
}

export interface TrendPoint {
  date: string;
  count: number;
}

export interface TokenTrendPoint {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
}

export interface TopUser {
  email: string;
  runs: number;
  mcpRuns: number;
  totalTokens: number;
  avgTokensPerRun: number;
  /** Estimated USD over the same window (see getUserSpend). Absent from a pre-spend server. */
  spendUsd?: number;
}

/** Estimated USD at Anthropic list prices (see usage-pricing.ts) — Bedrock bills its own rates. */
export interface SpendSummary {
  spendToday: number;
  spendWeek: number;
  spendMonth: number;
  /** Models seen in the window with no list price; their tokens are left out of the totals. */
  unpricedModels: string[];
}

export type SpendTrendPoint = { date: string } & SpendBreakdown;

export interface SpendTrend {
  /** Spend per bucket split by token kind; includes calls outside a run (routing, nightly judge). */
  byKind: SpendTrendPoint[];
  /** Spend per bucket by surface group; only calls attributable to a run have a surface. */
  bySurface: SurfaceTrendPoint[];
  unpricedModels: string[];
}

export interface ViewerSummary {
  dav: number;
  wav: number;
  mav: number;
}

export async function getUsageSummary(orgId: string): Promise<UsageSummary> {
  // DAU/WAU/MAU and conversation counts only include completed runs (a failed
  // run isn't a "conversation" or signal of active usage), and no monitor runs
  // (a timer acting as its owner, not the owner at a screen). Token sums include
  // ALL runs — we are billed by Anthropic regardless of run outcome.
  const result = await db.execute(sql`
    SELECT
      COUNT(DISTINCT CASE WHEN r.created_at >= NOW() - INTERVAL '1 day' AND r.status = 'completed' AND r.surface <> 'monitor' THEN r.user_id END)::int AS dau,
      COUNT(DISTINCT CASE WHEN r.created_at >= NOW() - INTERVAL '7 days' AND r.status = 'completed' AND r.surface <> 'monitor' THEN r.user_id END)::int AS wau,
      COUNT(DISTINCT CASE WHEN r.created_at >= NOW() - INTERVAL '30 days' AND r.status = 'completed' AND r.surface <> 'monitor' THEN r.user_id END)::int AS mau,
      COUNT(CASE WHEN r.created_at >= NOW() - INTERVAL '1 day' AND r.status = 'completed' AND r.surface <> 'monitor' THEN 1 END)::int AS conversations_today,
      COUNT(CASE WHEN r.created_at >= NOW() - INTERVAL '7 days' AND r.status = 'completed' AND r.surface <> 'monitor' THEN 1 END)::int AS conversations_week,
      COUNT(CASE WHEN r.created_at >= NOW() - INTERVAL '30 days' AND r.status = 'completed' AND r.surface <> 'monitor' THEN 1 END)::int AS conversations_month,
      COALESCE(SUM(CASE WHEN r.created_at >= NOW() - INTERVAL '1 day' THEN r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens END), 0)::bigint AS tokens_today,
      COALESCE(SUM(CASE WHEN r.created_at >= NOW() - INTERVAL '7 days' THEN r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens END), 0)::bigint AS tokens_week,
      COALESCE(SUM(CASE WHEN r.created_at >= NOW() - INTERVAL '30 days' THEN r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens END), 0)::bigint AS tokens_month
    FROM app.runs r
    WHERE r.created_at >= NOW() - INTERVAL '30 days'
      AND r.surface <> 'eval'
      AND r.org_id = ${orgId}
  `);

  const row = result.rows[0] as Record<string, unknown>;
  return {
    dau: Number(row.dau ?? 0),
    wau: Number(row.wau ?? 0),
    mau: Number(row.mau ?? 0),
    conversationsToday: Number(row.conversations_today ?? 0),
    conversationsWeek: Number(row.conversations_week ?? 0),
    conversationsMonth: Number(row.conversations_month ?? 0),
    tokensToday: Number(row.tokens_today ?? 0),
    tokensWeek: Number(row.tokens_week ?? 0),
    tokensMonth: Number(row.tokens_month ?? 0),
  };
}

export async function getUserTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<TrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', created_at AT TIME ZONE 'UTC') AS bucket,
        COUNT(DISTINCT user_id)::int AS count
      FROM app.runs
      WHERE created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND status = 'completed'
        AND surface <> 'eval'
        AND surface <> 'monitor'
        AND org_id = ${orgId}
      GROUP BY bucket
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, COALESCE(a.count, 0)::int AS count
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      date: String(r.bucket),
      count: Number(r.count ?? 0),
    };
  });
}

// Series rows come back one per (bucket, surface), plus one row with a null
// surface for each empty bucket: the date list keeps those buckets.
function foldTrendRows(rows: unknown[], valueKey: string): SurfaceTrendPoint[] {
  const typed = rows as Array<Record<string, unknown>>;
  const dates = [...new Set(typed.map((r) => String(r.bucket)))];
  const surfaceRows: SurfaceRow[] = typed
    .filter((r) => r.surface != null)
    .map((r) => ({ date: String(r.bucket), surface: r.surface as RunSurface, value: Number(r[valueKey] ?? 0) }));
  return foldSurfaceRows(surfaceRows, dates);
}

export async function getConversationTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<SurfaceTrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  // Split by runs.surface (set at run creation, see src/lib/agent/run-surface.ts).
  // Long rows plus a separate date series; foldSurfaceRows groups them for
  // display. Eval runs are excluded: the prod nightly eval seeds runs here.
  // Monitor runs too, as in the summary's conversation counts.
  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)})
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, g.surface, COALESCE(g.count, 0)::int AS count
    FROM series s
    LEFT JOIN (
      SELECT
        date_trunc('${truncUnit}', r.created_at AT TIME ZONE 'UTC') AS bucket,
        r.surface,
        COUNT(*)::int AS count
      FROM app.runs r
      WHERE r.created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND r.status = 'completed'
        AND r.surface <> 'eval'
        AND r.surface <> 'monitor'
        AND r.org_id = ${orgId}
      GROUP BY 1, 2
    ) g ON g.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return foldTrendRows(result.rows, 'count');
}

export async function getTokenTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<TokenTrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  // Token sums include all runs (failed runs still cost us tokens at Anthropic).
  // DAU / conversation trends remain restricted to completed runs above.
  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', created_at AT TIME ZONE 'UTC') AS bucket,
        SUM(input_tokens)::bigint AS input_tokens,
        SUM(output_tokens)::bigint AS output_tokens,
        SUM(cache_creation_tokens + cache_read_tokens)::bigint AS cache_tokens
      FROM app.runs
      WHERE created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND surface <> 'eval'
        AND org_id = ${orgId}
      GROUP BY bucket
    )
    SELECT
      to_char(s.bucket, 'YYYY-MM-DD') AS bucket,
      COALESCE(a.input_tokens, 0)::bigint AS input_tokens,
      COALESCE(a.output_tokens, 0)::bigint AS output_tokens,
      COALESCE(a.cache_tokens, 0)::bigint AS cache_tokens
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      date: String(r.bucket),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cacheTokens: Number(r.cache_tokens ?? 0),
    };
  });
}

export async function getTokenSurfaceTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<SurfaceTrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  // Same surface split as getConversationTrend, but summing all four token
  // columns over ALL statuses, like getTokenTrend: failed runs still cost us
  // tokens at Anthropic.
  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)})
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, g.surface, COALESCE(g.tokens, 0)::bigint AS tokens
    FROM series s
    LEFT JOIN (
      SELECT
        date_trunc('${truncUnit}', r.created_at AT TIME ZONE 'UTC') AS bucket,
        r.surface,
        SUM(r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens)::bigint AS tokens
      FROM app.runs r
      WHERE r.created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND r.surface <> 'eval'
        AND r.org_id = ${orgId}
      GROUP BY 1, 2
    ) g ON g.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return foldTrendRows(result.rows, 'tokens');
}

const VIEWER_WINDOWS: ReadonlyArray<{ column: keyof ViewerSummary; days: number }> = [
  { column: 'dav', days: 1 },
  { column: 'wav', days: 7 },
  { column: 'mav', days: 30 },
];
// No window counts a view older than the longest one, so the scan stops there
// instead of reading the org's whole page_views history.
const VIEWER_LOOKBACK_DAYS = Math.max(...VIEWER_WINDOWS.map((w) => w.days));

export async function getViewerSummary(orgId: string): Promise<ViewerSummary> {
  const counts = VIEWER_WINDOWS.map(
    (w) => sql`COUNT(DISTINCT CASE WHEN created_at >= NOW() - INTERVAL '${sql.raw(`${w.days} days`)}' THEN user_id END)::int AS ${sql.raw(w.column)}`,
  );
  const result = await db.execute(sql`
    SELECT
      ${sql.join(counts, sql`,\n      `)}
    FROM app.page_views
    WHERE org_id = ${orgId}
      AND created_at >= NOW() - INTERVAL '${sql.raw(`${VIEWER_LOOKBACK_DAYS} days`)}'
  `);

  const row = result.rows[0] as Record<string, unknown>;
  return {
    dav: Number(row.dav ?? 0),
    wav: Number(row.wav ?? 0),
    mav: Number(row.mav ?? 0),
  };
}

export async function getViewerTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<TrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', created_at AT TIME ZONE 'UTC') AS bucket,
        COUNT(DISTINCT user_id)::int AS count
      FROM app.page_views
      WHERE created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND org_id = ${orgId}
      GROUP BY bucket
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, COALESCE(a.count, 0)::int AS count
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      date: String(r.bucket),
      count: Number(r.count ?? 0),
    };
  });
}

export interface TimeSavedSummary {
  hoursYesterday: number;
  hoursWeek: number;
  hoursMonth: number;
  hoursAllTime: number;
}

export interface HoursTrendPoint {
  date: string;
  hours: number;
}

// Analyst-hours-saved is attributed by `activity_date` (the day a conversation
// was last active). Because the nightly judge only scores *settled* sessions,
// the most recent fully-populated day is yesterday — "today" is intentionally
// absent (it hasn't settled yet). See src/lib/scheduler/time-saved-job.ts.
export async function getTimeSavedSummary(orgId: string): Promise<TimeSavedSummary> {
  const result = await db.execute(sql`
    SELECT
      COALESCE(SUM(CASE WHEN (activity_date AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date - 1 THEN hours_saved END), 0)::numeric AS yesterday,
      COALESCE(SUM(CASE WHEN (activity_date AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date - 7 THEN hours_saved END), 0)::numeric AS week,
      COALESCE(SUM(CASE WHEN (activity_date AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date - 30 THEN hours_saved END), 0)::numeric AS month,
      COALESCE(SUM(hours_saved), 0)::numeric AS all_time
    FROM app.time_saved_estimates
    WHERE org_id = ${orgId}
  `);

  const row = result.rows[0] as Record<string, unknown>;
  return {
    hoursYesterday: Number(row.yesterday ?? 0),
    hoursWeek: Number(row.week ?? 0),
    hoursMonth: Number(row.month ?? 0),
    hoursAllTime: Number(row.all_time ?? 0),
  };
}

export async function getTimeSavedTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<HoursTrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  // endOffsetDays: 1 — the nightly judge only scores settled days, so the most
  // recent fully-populated bucket is the one containing yesterday. Seeding
  // "today" would draw a false zero for a day that hasn't been scored yet.
  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range, 1)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', activity_date AT TIME ZONE 'UTC') AS bucket,
        SUM(hours_saved)::numeric AS hours
      FROM app.time_saved_estimates
      WHERE activity_date >= NOW() - INTERVAL '${intervalLiteral}'
        AND org_id = ${orgId}
      GROUP BY bucket
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, COALESCE(a.hours, 0)::numeric AS hours
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      date: String(r.bucket),
      hours: Number(r.hours ?? 0),
    };
  });
}

export interface CsatResponse {
  sessionId: string;
  sessionTitle: string | null;
  messageId: string | null;
  email: string;
  comment: string | null;
  createdAt: string;
}

export interface CsatSummary {
  // Percentage of positive ratings, 0-100; null when there's no feedback yet
  // (division by zero rather than a misleading 0%).
  score: number | null;
  positiveCount: number;
  totalCount: number;
  // Negative ratings only — this is a follow-up list ("what are people
  // unhappy about"), not a full audit trail, so positives are left out.
  // Capped independently of `totalCount`/`score`, which cover the whole
  // period.
  negativeResponses: CsatResponse[];
}

const CSAT_NEGATIVE_LIST_LIMIT = 100;

// CSAT = (thumbs up / total responses) * 100 over every message_feedback row
// in the selected period — an aggregate COUNT, not a capped row fetch, so the
// score reflects all responses in the window rather than just the most recent
// ones. The negative list is fetched separately and capped, since it exists
// for drill-down, not for weighting the score. `sessionId`/`messageId` let the
// dashboard deep-link back to the exact rated message (see `#message-{id}`
// handling in the chat page).
export async function getCsatSummary(orgId: string, days = 30): Promise<CsatSummary> {
  const intervalLiteral = sql.raw(`${days} days`);

  const [aggResult, negativeResult] = await Promise.all([
    db.execute(sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE rating = 'positive')::int AS positive
      FROM app.message_feedback
      WHERE created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND org_id = ${orgId}
    `),
    db.execute(sql`
      SELECT mf.session_id, s.title AS session_title, mf.message_id, p.email, mf.comment, mf.created_at
      FROM app.message_feedback mf
      LEFT JOIN app.sessions s ON s.id = mf.session_id
      LEFT JOIN app.profiles p ON p.id = mf.user_id
      WHERE mf.rating = 'negative' AND mf.created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND mf.org_id = ${orgId}
      ORDER BY mf.created_at DESC
      LIMIT ${CSAT_NEGATIVE_LIST_LIMIT}
    `),
  ]);

  const aggRow = aggResult.rows[0] as Record<string, unknown>;
  const totalCount = Number(aggRow?.total ?? 0);
  const positiveCount = Number(aggRow?.positive ?? 0);

  const negativeResponses: CsatResponse[] = negativeResult.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      sessionId: String(r.session_id),
      sessionTitle: r.session_title ? String(r.session_title) : null,
      messageId: r.message_id ? String(r.message_id) : null,
      email: String(r.email ?? ''),
      comment: r.comment ? String(r.comment) : null,
      createdAt: new Date(r.created_at as string).toISOString(),
    };
  });

  return {
    score: totalCount > 0 ? (positiveCount / totalCount) * 100 : null,
    positiveCount,
    totalCount,
    negativeResponses,
  };
}

// Adoption counts only invocations that delivered analysis to the caller:
// `success`, plus `timeout` — a timeout means the synchronous wait exceeded
// MCP_ANALYSIS_TIMEOUT_MS and the caller got a session id to fetch the result
// from later, but the analysis itself ran; that is real usage. Rejected and
// failed calls (`error`, `rate_limited`, `auth_failed`) and transient
// `in_progress` reservations are not adoption signal, mirroring how DAU only
// counts completed runs.
const MCP_ADOPTION_OUTCOMES = sql.raw(`('success', 'timeout')`);

export async function getMcpUserTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<TrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', created_at AT TIME ZONE 'UTC') AS bucket,
        COUNT(DISTINCT user_id)::int AS count
      FROM app.mcp_audit_log
      WHERE created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND outcome IN ${MCP_ADOPTION_OUTCOMES}
        AND org_id = ${orgId}
      GROUP BY bucket
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, COALESCE(a.count, 0)::int AS count
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      date: String(r.bucket),
      count: Number(r.count ?? 0),
    };
  });
}

export async function getMcpCallTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<TrendPoint[]> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', created_at AT TIME ZONE 'UTC') AS bucket,
        COUNT(*)::int AS count
      FROM app.mcp_audit_log
      WHERE created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND outcome IN ${MCP_ADOPTION_OUTCOMES}
        AND org_id = ${orgId}
      GROUP BY bucket
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, COALESCE(a.count, 0)::int AS count
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      date: String(r.bucket),
      count: Number(r.count ?? 0),
    };
  });
}

export async function getTopUsers(orgId: string, days = 30): Promise<TopUser[]> {
  const intervalLiteral = sql.raw(`${days} days`);

  // Token totals and run counts include all runs (we pay Anthropic regardless
  // of run outcome), except that the run count leaves out monitor runs, as the
  // active-user counts do: a timer acting as its owner is not the owner's turn.
  // Their tokens stay in the total, not the per-turn average, which covers the
  // same turns as the count. It also filters to runs that actually consumed
  // tokens — otherwise zero-token failed runs would deflate the average and
  // make heavy users look proportionally lighter than they are.
  // mcp_runs counts runs with surface = 'mcp'.
  const result = await db.execute(sql`
    SELECT
      p.email,
      COUNT(*) FILTER (WHERE r.surface <> 'monitor')::int AS runs,
      COUNT(*) FILTER (WHERE r.surface = 'mcp')::int AS mcp_runs,
      COALESCE(SUM(r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens), 0)::bigint AS total_tokens,
      COALESCE(
        AVG(r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens)
          FILTER (WHERE r.input_tokens + r.output_tokens + r.cache_creation_tokens + r.cache_read_tokens > 0 AND r.surface <> 'monitor'),
        0
      )::bigint AS avg_tokens_per_run
    FROM app.runs r
    JOIN app.profiles p ON p.id = r.user_id
    WHERE r.created_at >= NOW() - INTERVAL '${intervalLiteral}'
      AND r.surface <> 'eval'
      AND r.org_id = ${orgId}
    GROUP BY p.email
    ORDER BY total_tokens DESC
    LIMIT 25
  `);

  return result.rows.map((row) => {
    const r = row as Record<string, unknown>;
    return {
      email: String(r.email ?? ''),
      runs: Number(r.runs ?? 0),
      mcpRuns: Number(r.mcp_runs ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      avgTokensPerRun: Number(r.avg_tokens_per_run ?? 0),
    };
  });
}

export interface InferenceErrorBucket {
  date: string;
  surface: string;
  source: string;
  model: string;
  errorType: string;
  statusCode: number | null;
  retried: number;
  final: number;
}

export interface InferenceErrorRecent {
  id: string;
  createdAt: string;
  surface: string;
  source: string;
  model: string;
  statusCode: number | null;
  errorType: string | null;
  attempt: number | null;
  message: string;
  requestId: string | null;
  final: boolean;
}

export interface FailedRunGroup {
  surface: string;
  error: string;
  runs: number;
  captured: number;
  lastAt: string;
}

/** Failed-run error groups returned; the panel says so when it's hit. */
export const FAILED_RUN_GROUP_LIMIT = 25;

export interface InferenceErrorReport {
  buckets: InferenceErrorBucket[];
  recent: InferenceErrorRecent[];
  failedRuns: FailedRunGroup[];
  /** All failed runs in the window, including groups past FAILED_RUN_GROUP_LIMIT. */
  failedRunsTotal: number;
}

/** The pool or a transaction: both run raw SQL the same way. */
type Executor = Pick<typeof db, 'execute'>;
const rowsOf = (res: { rows: unknown[] }) => res.rows as Array<Record<string, unknown>>;

// Time windows for /usage/reliability: 24 UTC hours or 7 UTC days, current
// bucket included (partial). Constants only, so sql.raw is safe.
const WINDOWS: Record<ReliabilityWindow, { unit: string; back: string; step: string; label: string }> = {
  '24h': { unit: 'hour', back: '23 hours', step: '1 hour', label: 'YYYY-MM-DD HH24:00' },
  '7d': { unit: 'day', back: '6 days', step: '1 day', label: 'YYYY-MM-DD' },
};

function windowSql(window: ReliabilityWindow) {
  const w = WINDOWS[window];
  const unit = sql.raw(`'${w.unit}'`);
  const truncNow = sql`date_trunc(${unit}, NOW() AT TIME ZONE 'UTC')`;
  return {
    /** First instant of the window, as timestamptz. */
    start: sql`(${truncNow} - INTERVAL ${sql.raw(`'${w.back}'`)}) AT TIME ZONE 'UTC'`,
    /** Bucket label for a timestamptz column, matching `series`. */
    bucket: (col: ReturnType<typeof sql.raw>) => sql`to_char(date_trunc(${unit}, ${col} AT TIME ZONE 'UTC'), ${sql.raw(`'${w.label}'`)})`,
    /** Every bucket label in the window, oldest first. */
    series: sql`
      SELECT to_char(g, ${sql.raw(`'${w.label}'`)}) AS bucket
      FROM generate_series(${truncNow} - INTERVAL ${sql.raw(`'${w.back}'`)}, ${truncNow}, INTERVAL ${sql.raw(`'${w.step}'`)}) AS g
      ORDER BY g
    `,
  };
}

/**
 * Success and failure counts for the agent (main + sub-agent) over a window:
 * successes are claude_calls rows (one per successful turn), failures are
 * inference_errors rows (one per failed attempt; final = the turn failed).
 * Runs come from runs.status by completed_at. Eval runs are excluded.
 */
export async function getReliabilityStats(orgId: string, window: ReliabilityWindow, exec: Executor = db): Promise<ReliabilityStats> {
  const w = windowSql(window);
  const [seriesResult, attemptResult, runResult] = await Promise.all([
    exec.execute(w.series),
    // inference_errors has no org column: an error is in its run's org.
    exec.execute(sql`
      WITH attempts AS (
        SELECT ${w.bucket(sql.raw('c.created_at'))} AS bucket, r.surface, c.model,
               1 AS succeeded, 0 AS failed_attempts, 0 AS failed_turns
        FROM app.claude_calls c
        JOIN app.runs r ON r.id = c.run_id
        WHERE c.source IN ('main', 'subagent') AND c.created_at >= ${w.start} AND r.surface <> 'eval'
          AND c.org_id = ${orgId}
        UNION ALL
        SELECT ${w.bucket(sql.raw('e.created_at'))}, r.surface, e.model,
               0, 1, CASE WHEN e.final THEN 1 ELSE 0 END
        FROM app.inference_errors e
        JOIN app.runs r ON r.id = e.run_id
        WHERE e.created_at >= ${w.start} AND r.surface <> 'eval'
          AND r.org_id = ${orgId}
      )
      SELECT bucket, surface, model,
             SUM(succeeded)::int AS succeeded,
             SUM(failed_attempts)::int AS failed_attempts,
             SUM(failed_turns)::int AS failed_turns
      FROM attempts
      GROUP BY 1, 2, 3
    `),
    exec.execute(sql`
      SELECT ${w.bucket(sql.raw('r.completed_at'))} AS bucket, r.surface,
             COUNT(*) FILTER (WHERE r.status = 'completed')::int AS completed,
             COUNT(*) FILTER (WHERE r.status = 'failed')::int AS failed,
             COUNT(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled
      FROM app.runs r
      WHERE r.completed_at >= ${w.start} AND r.surface <> 'eval'
        AND r.org_id = ${orgId}
      GROUP BY 1, 2
    `),
  ]);

  const attempts: AttemptRow[] = rowsOf(attemptResult).map((r) => ({
    bucket: String(r.bucket),
    surface: String(r.surface ?? ''),
    model: String(r.model ?? ''),
    succeeded: Number(r.succeeded ?? 0),
    failedAttempts: Number(r.failed_attempts ?? 0),
    failedTurns: Number(r.failed_turns ?? 0),
  }));
  const runs: RunRow[] = rowsOf(runResult).map((r) => ({
    bucket: String(r.bucket),
    surface: String(r.surface ?? ''),
    completed: Number(r.completed ?? 0),
    failed: Number(r.failed ?? 0),
    cancelled: Number(r.cancelled ?? 0),
  }));
  return foldReliability(rowsOf(seriesResult).map((r) => String(r.bucket)), attempts, runs);
}

// Where and why inference fails, for /usage/reliability. inference_errors
// cascades with runs, so an inner join is safe; eval runs are excluded like
// getTopUsers. All three tables use the selected window (see windowSql).
//
// /usage is visible to every signed-in user, so failed-run errors show only
// their first line: Drizzle errors put query params (which can hold other
// users' message content) on the line after "Failed query: …". Drizzle errors
// get one fixed label: their first line is just the SQL (often empty for raw
// templates), and the pg cause isn't in runs.error anyway.
//
// "captured" = failed runs with a terminal main-agent provider error row. A
// match, not proof of cause; tool/DB errors and sweeper-failed runs show 0.
export async function getInferenceErrorReport(orgId: string, window: ReliabilityWindow, exec: Executor = db): Promise<InferenceErrorReport> {
  const w = windowSql(window);
  const [bucketResult, recentResult, failedResult] = await Promise.all([
    exec.execute(sql`
      SELECT
        ${w.bucket(sql.raw('e.created_at'))} AS bucket,
        r.surface,
        e.source,
        e.model,
        COALESCE(e.error_type, 'unknown') AS error_type,
        -- Only used to classify an unmapped type. Not grouped: a mid-stream error
        -- has no status, so grouping would split one error into look-alike rows.
        MAX(e.status_code) AS status_code,
        COUNT(*) FILTER (WHERE NOT e.final)::int AS retried,
        COUNT(*) FILTER (WHERE e.final)::int AS final
      FROM app.inference_errors e
      JOIN app.runs r ON r.id = e.run_id
      WHERE e.created_at >= ${w.start}
        AND r.surface <> 'eval'
        AND r.org_id = ${orgId}
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY 1 DESC, 8 DESC, 7 DESC
    `),
    exec.execute(sql`
      SELECT
        e.id,
        to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS created_at,
        r.surface, e.source, e.model, e.status_code, e.error_type,
        e.attempt, e.message, e.request_id, e.final
      FROM app.inference_errors e
      JOIN app.runs r ON r.id = e.run_id
      WHERE e.created_at >= ${w.start}
        AND r.surface <> 'eval'
        AND r.org_id = ${orgId}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT 20
    `),
    exec.execute(sql`
      SELECT
        r.surface,
        CASE
          WHEN r.error LIKE 'Failed query:%' THEN 'Database query failed'
          ELSE LEFT(COALESCE(NULLIF(btrim(split_part(replace(r.error, chr(13), chr(10)), chr(10), 1)), ''), 'unknown'), 200)
        END AS error,
        COUNT(*)::int AS runs,
        (SUM(COUNT(*)) OVER ())::int AS total_runs,
        COUNT(*) FILTER (
          WHERE EXISTS (
            SELECT 1 FROM app.inference_errors e
            WHERE e.run_id = r.id AND e.final AND e.source = 'main'
          )
        )::int AS captured,
        to_char(MAX(r.completed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS last_at
      FROM app.runs r
      WHERE r.status = 'failed'
        AND r.completed_at >= ${w.start}
        AND r.surface <> 'eval'
        AND r.org_id = ${orgId}
      GROUP BY 1, 2
      ORDER BY 3 DESC, 6 DESC
      LIMIT ${sql.raw(String(FAILED_RUN_GROUP_LIMIT))}
    `),
  ]);

  const strOrNull = (v: unknown) => (v == null ? null : String(v));
  const numOrNull = (v: unknown) => (v == null ? null : Number(v));

  return {
    buckets: rowsOf(bucketResult).map((r) => ({
      date: String(r.bucket),
      surface: String(r.surface ?? ''),
      source: String(r.source ?? ''),
      model: String(r.model ?? ''),
      errorType: String(r.error_type ?? 'unknown'),
      statusCode: numOrNull(r.status_code),
      retried: Number(r.retried ?? 0),
      final: Number(r.final ?? 0),
    })),
    recent: rowsOf(recentResult).map((r) => ({
      id: String(r.id),
      createdAt: String(r.created_at),
      surface: String(r.surface ?? ''),
      source: String(r.source ?? ''),
      model: String(r.model ?? ''),
      statusCode: numOrNull(r.status_code),
      errorType: strOrNull(r.error_type),
      attempt: numOrNull(r.attempt),
      message: String(r.message ?? ''),
      requestId: strOrNull(r.request_id),
      final: Boolean(r.final),
    })),
    failedRuns: rowsOf(failedResult).map((r) => ({
      surface: String(r.surface ?? ''),
      error: String(r.error ?? 'unknown'),
      runs: Number(r.runs ?? 0),
      captured: Number(r.captured ?? 0),
      lastAt: String(r.last_at ?? ''),
    })),
    failedRunsTotal: Number(rowsOf(failedResult)[0]?.total_runs ?? 0),
  };
}

/**
 * Stats and error report for /usage/reliability from one read-only snapshot.
 * NOW() is the transaction's start time, so every statement sees the same
 * window and the same rows, and the page's numbers agree with each other
 * (separate pool statements could each see a different hour and different rows).
 */
export function getReliabilityPage(orgId: string, window: ReliabilityWindow) {
  return db.transaction(
    async (tx) => {
      const asOf = await tx.execute(sql`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'HH24:MI') AS as_of`);
      return {
        asOf: String(asOf.rows[0]?.as_of ?? ''),
        stats: await getReliabilityStats(orgId, window, tx),
        report: await getInferenceErrorReport(orgId, window, tx),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Spend. Priced per model from app.claude_calls, the only table that records
// which model each call used (runs.*_tokens are summed across models). Calls
// with no run (route_prompt, time_saved_judge, Slack summaries) still cost us,
// so they count toward totals; eval runs are excluded like everywhere else.
// claude_calls starts at the 0020 cutover (2026-05), which predates every
// window the dashboard asks for.
// ─────────────────────────────────────────────────────────────────────────────

// claude_calls doesn't record the provider, so each row is priced as served by
// the provider the current config sends its model to (servedByBedrock). If the
// stored config can't be resolved, price by the env provider rather than
// failing the whole /usage page over an estimate; that env is the deployment
// org's (src/lib/orgs/platform.ts), so any other org (one with no LLM set up
// included) is priced at the direct API's rates.
async function servedOnBedrock(orgId: string): Promise<(model: string) => boolean> {
  const llm = (await tryGetLlmProviderConfig(orgId)) ?? (usesDeploymentSettings(orgId) ? resolveLlmProviderConfig(undefined, orgId) : null);
  return (model) => (llm ? servedByBedrock(model, llm) : false);
}

/** Price a row of summed token columns; adds the model to `unpriced` when it has no list price. */
function priceRow(model: string, tokens: Record<string, unknown>, prefix: string, unpriced: Set<string>, bedrock: boolean): SpendBreakdown {
  const spend = priceTokens(model, {
    input: Number(tokens[`${prefix}input_tokens`] ?? 0),
    output: Number(tokens[`${prefix}output_tokens`] ?? 0),
    cacheWrite: Number(tokens[`${prefix}cache_creation_tokens`] ?? 0),
    cacheRead: Number(tokens[`${prefix}cache_read_tokens`] ?? 0),
  }, bedrock);
  if (spend) return spend;
  unpriced.add(model);
  return ZERO_SPEND;
}

// Calls inside an eval run carry surface = 'eval', on the call itself: it
// outlives the run, which the retention purge deletes. The run's
// surface stands in for calls an older build recorded without one. Calls
// outside any run (the nightly time-saved judge scoring a conversation an
// interrupted eval left behind) can only be traced through the profile: every
// eval case runs as a throwaway `eval+<uuid>@...` profile (evals/config.ts).
const CALL_SURFACE = sql`COALESCE(cc.surface, r.surface)`;
const NOT_EVAL = sql`${CALL_SURFACE} IS DISTINCT FROM 'eval' AND (p.email IS NULL OR p.email NOT LIKE 'eval+%')`;

const TOKEN_SUMS = sql`
  SUM(cc.input_tokens)::bigint AS input_tokens,
  SUM(cc.output_tokens)::bigint AS output_tokens,
  SUM(cc.cache_creation_tokens)::bigint AS cache_creation_tokens,
  SUM(cc.cache_read_tokens)::bigint AS cache_read_tokens
`;

export async function getSpendSummary(orgId: string): Promise<SpendSummary> {
  const windows = [
    ['d1_', '1 day'],
    ['d7_', '7 days'],
    ['d30_', '30 days'],
  ] as const;
  const columns = windows.flatMap(([prefix, interval]) =>
    ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens'].map(
      (col) =>
        sql`COALESCE(SUM(cc.${sql.raw(col)}) FILTER (WHERE cc.created_at >= NOW() - INTERVAL '${sql.raw(interval)}'), 0)::bigint AS ${sql.raw(prefix + col)}`,
    ),
  );
  const result = await db.execute(sql`
    SELECT cc.model, ${sql.join(columns, sql`, `)}
    FROM app.claude_calls cc
    LEFT JOIN app.runs r ON r.id = cc.run_id
    LEFT JOIN app.profiles p ON p.id = cc.user_id
    WHERE cc.created_at >= NOW() - INTERVAL '30 days'
      AND ${NOT_EVAL}
      AND cc.org_id = ${orgId}
    GROUP BY cc.model
  `);

  const unpriced = new Set<string>();
  const bedrock = await servedOnBedrock(orgId);
  const totals = { d1_: 0, d7_: 0, d30_: 0 };
  for (const row of result.rows as Array<Record<string, unknown>>) {
    const model = String(row.model);
    for (const [prefix] of windows) totals[prefix] += priceRow(model, row, prefix, unpriced, bedrock(model)).total;
  }
  return { spendToday: totals.d1_, spendWeek: totals.d7_, spendMonth: totals.d30_, unpricedModels: [...unpriced].sort() };
}

export async function getSpendTrend(orgId: string, period: 'day' | 'week' | 'month', range: number): Promise<SpendTrend> {
  const truncUnit = sql.raw(period === 'week' ? 'week' : period === 'month' ? 'month' : 'day');
  const intervalLiteral = sql.raw(`${range} days`);

  // One row per (bucket, surface, model); empty buckets come back as a single
  // row with a null model so the series stays zero-filled.
  const result = await db.execute(sql`
    WITH series AS (${trendSeries(period, range)}),
    agg AS (
      SELECT
        date_trunc('${truncUnit}', cc.created_at AT TIME ZONE 'UTC') AS bucket,
        ${CALL_SURFACE} AS surface,
        cc.model,
        ${TOKEN_SUMS}
      FROM app.claude_calls cc
      LEFT JOIN app.runs r ON r.id = cc.run_id
      LEFT JOIN app.profiles p ON p.id = cc.user_id
      WHERE cc.created_at >= NOW() - INTERVAL '${intervalLiteral}'
        AND ${NOT_EVAL}
        AND cc.org_id = ${orgId}
      GROUP BY 1, 2, 3
    )
    SELECT to_char(s.bucket, 'YYYY-MM-DD') AS bucket, a.surface, a.model,
      a.input_tokens, a.output_tokens, a.cache_creation_tokens, a.cache_read_tokens
    FROM series s
    LEFT JOIN agg a ON a.bucket = s.bucket
    ORDER BY s.bucket ASC
  `);

  const rows = result.rows as Array<Record<string, unknown>>;
  const dates = [...new Set(rows.map((r) => String(r.bucket)))];
  const byKind = new Map<string, SpendBreakdown>(dates.map((d) => [d, ZERO_SPEND]));
  const surfaceRows: SurfaceRow[] = [];
  const unpriced = new Set<string>();
  const bedrock = await servedOnBedrock(orgId);
  for (const row of rows) {
    if (row.model == null) continue;
    const date = String(row.bucket);
    const spend = priceRow(String(row.model), row, '', unpriced, bedrock(String(row.model)));
    byKind.set(date, addSpend(byKind.get(date) ?? ZERO_SPEND, spend));
    if (row.surface != null) surfaceRows.push({ date, surface: row.surface as RunSurface, value: spend.total });
  }
  return {
    byKind: dates.map((date) => ({ date, ...byKind.get(date)! })),
    bySurface: foldSurfaceRows(surfaceRows, dates),
    unpricedModels: [...unpriced].sort(),
  };
}

/** Estimated USD per user email over the last `days`, for the top-users table. */
export async function getUserSpend(orgId: string, days = 30): Promise<Record<string, number>> {
  const intervalLiteral = sql.raw(`${days} days`);
  const result = await db.execute(sql`
    SELECT p.email, cc.model, ${TOKEN_SUMS}
    FROM app.claude_calls cc
    JOIN app.profiles p ON p.id = cc.user_id
    LEFT JOIN app.runs r ON r.id = cc.run_id
    WHERE cc.created_at >= NOW() - INTERVAL '${intervalLiteral}'
      AND ${NOT_EVAL}
      AND cc.org_id = ${orgId}
    GROUP BY p.email, cc.model
  `);
  const spend: Record<string, number> = {};
  const unpriced = new Set<string>();
  const bedrock = await servedOnBedrock(orgId);
  for (const row of result.rows as Array<Record<string, unknown>>) {
    const email = String(row.email ?? '');
    spend[email] = (spend[email] ?? 0) + priceRow(String(row.model), row, '', unpriced, bedrock(String(row.model))).total;
  }
  return spend;
}

/** Attach each top user's estimated spend. */
export function withUserSpend(users: TopUser[], spend: Record<string, number>): TopUser[] {
  return users.map((u) => ({ ...u, spendUsd: spend[u.email] ?? 0 }));
}
