import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { runWithOrg } from '@/lib/db/org-context';
import { getOrgSection } from '@/lib/org-config/current';
import { OrgConfigError } from '@/lib/org-config/loader';
import type { LimitsSection } from '@/lib/org-config/schema';
import { usesDeploymentSettings } from '@/lib/orgs/platform';
import { readPlatformLimitOverrides } from '@/lib/platform/limits';
// warehouse-limits imports this module too; each side only calls the other
// inside functions, so neither reads the other while it loads.
import { checkWarehouseLimits, type WarehouseLimitName } from '@/lib/warehouse/warehouse-limits';
import { MAX_RUNTIME_MS } from './run-limits';

/**
 * Per-org limits on agent runs, so one org can't use up capacity
 * and LLM spend the orgs share. Every run creator checks them before writing
 * anything (run-admission.ts), together with the org's warehouse caps
 * (warehouse-limits.ts), since a run over them would spend LLM tokens on
 * queries that are all refused; a scheduled query's LLM summary checks the
 * token budgets. A run already admitted, running or queued, is never stopped.
 * The monthly budget is one an org sets for itself, per calendar
 * month in UTC; the others are rolling windows.
 *
 * These are capacity and runaway guards, not billing, which accepts a gap: the
 * counts and the run insert that follows aren't one transaction (and the
 * insert comes after the warehouse connect), so a burst of simultaneous starts
 * can pass a limit by the few that raced, rather than serialising every run
 * start in an org behind a lock.
 *
 * Deleting a conversation cascades away its runs, but lowers neither the hourly
 * run count, which reads run_starts, nor the token counts, which
 * read claude_calls (run_id is set null).
 */

/** The run limits with a platform default: rolling windows, a runaway guard. */
type RollingLimitName = 'maxConcurrentRuns' | 'maxRunsPerHour' | 'dailyLlmTokens';
/** Plus the monthly LLM budget, which an org sets for itself and has no default. */
export type OrgLimitName = RollingLimitName | 'monthlyLlmTokens';

/** null = no limit. */
export type OrgRunLimits = Record<OrgLimitName, number | null>;

export interface OrgRunUsage {
  /** Runs running or queued now. */
  activeRuns: number;
  /** Runs created in the last hour, whatever became of them, deleted ones included. */
  runsLastHour: number;
  /** claude_calls tokens of the last 24 hours, every kind, with or without a run. */
  llmTokensLast24h: number;
  /** The same, this calendar month (UTC); read only when asked for (getOrgRunUsage). */
  llmTokensThisMonth?: number;
}

/** Every limit a run's admission checks: the run limits and the warehouse caps. */
export type RunLimitName = OrgLimitName | WarehouseLimitName;

/** Why a run was not admitted. `message` is shown as written: in the chat, to an MCP client, in Slack. */
export interface RunRefusal {
  refused: RunLimitName;
  message: string;
}

export function isRunRefusal(value: unknown): value is RunRefusal {
  return typeof value === 'object' && value !== null && 'refused' in value;
}

/**
 * Defaults for every org but the deployment's own, and the most such an org
 * may set. Sized to stop a runaway (a script looping on MCP, a team pasting
 * one prompt into dozens of tabs), not normal use:
 * - 5 at once: a busy team's afternoon rarely has more than two or three going.
 * - 60 an hour: one a minute, sustained, is far past a person and well inside a loop.
 * - 50M tokens a day: an agent run is roughly 0.5-1M tokens, most of them cache
 *   reads, so about 50-100 runs; tens of dollars at list prices.
 */
export const TENANT_RUN_LIMITS: Readonly<Record<RollingLimitName, number>> = {
  maxConcurrentRuns: 5,
  maxRunsPerHour: 60,
  dailyLlmTokens: 50_000_000,
};

/** The deployment's own org reads unset limits from its env, like its other settings (platform.ts). */
const DEPLOYMENT_ENV: Readonly<Record<RollingLimitName, string>> = {
  maxConcurrentRuns: 'RUN_LIMIT_MAX_CONCURRENT_RUNS',
  maxRunsPerHour: 'RUN_LIMIT_MAX_RUNS_PER_HOUR',
  dailyLlmTokens: 'RUN_LIMIT_DAILY_LLM_TOKENS',
};

const LIMIT_NAMES: readonly OrgLimitName[] = [...(Object.keys(TENANT_RUN_LIMITS) as RollingLimitName[]), 'monthlyLlmTokens'];
// Spelled out, not read from warehouse-limits: that module may not have loaded yet (the import cycle above).
const WAREHOUSE_LIMIT_NAMES: readonly WarehouseLimitName[] = [
  'warehouseQueriesPerHour',
  'warehouseQuerySecondsPerDay',
  'warehouseQuerySecondsPerMonth',
];
const ADMISSION_LIMITS: readonly RunLimitName[] = [...LIMIT_NAMES, ...WAREHOUSE_LIMIT_NAMES];

const isOrgLimitName = (name: RunLimitName): name is OrgLimitName => (LIMIT_NAMES as readonly string[]).includes(name);
const isWarehouseLimitName = (name: RunLimitName): name is WarehouseLimitName => !isOrgLimitName(name);

/**
 * Oldest a running or queued run may be and still count as active. The reaper
 * (run-cleanup.ts) fails runs stuck past their lifetime, but only while some
 * process runs it; without a bound a few stranded rows would refuse every run
 * in the org. It also keeps the count on the (org_id, created_at) index.
 * It can under-count: startNextQueuedRun drains a session's queue one run at a
 * time, so a run queued behind several others can wait, or be running, past
 * this age and no longer count. That errs towards admitting, which is
 * acceptable for a runaway guard: a session's queue is still one run at a time.
 */
const ACTIVE_RUN_CEILING_MS = 2 * MAX_RUNTIME_MS;

function positiveInt(raw: string | undefined, name: string): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  console.warn(`[org-run-limits] Ignoring ${name}=${JSON.stringify(raw)}: expected a positive integer. No limit.`);
  return null;
}

/**
 * Effective limits from the stored section, the env, the org and its platform
 * overrides (src/lib/platform/limits.ts). Pure. The deployment's org takes its
 * set value, else its env, else none; any other org the lower of its set value
 * and the tenant default, or the override in the default's place. Either way
 * the lower of that and the override applies.
 */
export function mergeLimits<N extends string>(
  orgId: string,
  section: Partial<Record<N, number>> | undefined,
  tenantDefaults: Readonly<Record<N, number>>,
  deploymentEnv: Readonly<Record<N, string>>,
  env: Record<string, string | undefined>,
  overrides: Partial<Record<N, number>> = {},
): Record<N, number | null> {
  const deployment = usesDeploymentSettings(orgId);
  const limits = {} as Record<N, number | null>;
  for (const name of Object.keys(tenantDefaults) as N[]) {
    const set = section?.[name];
    const override = overrides[name];
    if (deployment) {
      const own = set ?? positiveInt(env[deploymentEnv[name]], deploymentEnv[name]);
      limits[name] = override === undefined ? own : Math.min(own ?? override, override);
    } else {
      const ceiling = override ?? tenantDefaults[name];
      limits[name] = Math.min(set ?? ceiling, ceiling);
    }
  }
  return limits;
}

/**
 * A monthly budget (no default, no env): the lower of the org's own value and
 * its platform override, whichever are set; null for neither. Pure.
 */
export function mergeBudget(set: number | undefined, override: number | undefined): number | null {
  if (set === undefined || override === undefined) return set ?? override ?? null;
  return Math.min(set, override);
}

/** The limits a platform override sets: the ones whose effective value is the override's. Pure. */
export function platformBoundLimits<N extends string>(
  limits: Record<N, number | null>,
  overrides: Partial<Record<string, number>>,
): N[] {
  return (Object.keys(limits) as N[]).filter((name) => overrides[name] !== undefined && limits[name] === overrides[name]);
}

/** The effective limits from the stored section, the env, the org and its platform overrides. Pure. */
export function mergeOrgRunLimits(
  orgId: string,
  section: LimitsSection | undefined,
  env: Record<string, string | undefined> = process.env,
  overrides: LimitsSection = {},
): OrgRunLimits {
  return {
    ...mergeLimits(orgId, section, TENANT_RUN_LIMITS, DEPLOYMENT_ENV, env, overrides),
    monthlyLlmTokens: mergeBudget(section?.monthlyLlmTokens, overrides.monthlyLlmTokens),
  };
}

/** The calendar month (UTC) `now` falls in: its start, the start of today, and the start of the next. */
export function utcMonth(now: number): { monthStart: Date; dayStart: Date; resetsAt: Date } {
  const d = new Date(now);
  const [y, m] = [d.getUTCFullYear(), d.getUTCMonth()];
  return {
    monthStart: new Date(Date.UTC(y, m, 1)),
    dayStart: new Date(Date.UTC(y, m, d.getUTCDate())),
    resetsAt: new Date(Date.UTC(y, m + 1, 1)),
  };
}

/** When a monthly budget refused at `now` frees up, for its message: "December 1, 2026 (UTC)". */
export function monthlyResetText(now: number): string {
  const date = utcMonth(now).resetsAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return `${date} (UTC)`;
}

const closedDays = new Map<string, { dayStart: number; settled: boolean; total: Promise<number> }>();

/**
 * How long after UTC midnight a read of the days before today may still miss
 * some of yesterday: a row's created_at is its transaction's start, so one
 * begun before midnight can commit after it. A read in that window is used,
 * then taken again once after it.
 */
export const CLOSED_DAYS_SETTLE_MS = 5 * 60_000;

/** Forget every cached month-before-today sum. For tests. */
export function clearClosedDaysCache(): void {
  closedDays.clear();
}

/**
 * A monthly budget's use on this month's days before today (UTC), from
 * `read(monthStart, dayStart)`, read once a day per key in each process: those
 * days are over, so a check only reads today's part fresh, never a month of
 * rows. Concurrent callers share one read; a failed one is not kept. A row
 * deleted after the read still counts until the next day's read. Also behind
 * the Usage page, so its month to date is this cache plus a fresh today.
 */
export function closedDaysThisMonth(
  key: string,
  now: number,
  read: (monthStart: Date, dayStart: Date) => Promise<number>,
): Promise<number> {
  const { monthStart, dayStart } = utcMonth(now);
  if (monthStart.getTime() === dayStart.getTime()) return Promise.resolve(0);
  const sinceMidnight = now - dayStart.getTime();
  const hit = closedDays.get(key);
  if (hit && hit.dayStart === dayStart.getTime() && (hit.settled || sinceMidnight < CLOSED_DAYS_SETTLE_MS)) return hit.total;
  const entry = { dayStart: dayStart.getTime(), settled: sinceMidnight >= CLOSED_DAYS_SETTLE_MS, total: read(monthStart, dayStart) };
  closedDays.set(key, entry);
  entry.total.catch(() => {
    if (closedDays.get(key) === entry) closedDays.delete(key);
  });
  return entry.total;
}

const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;
const TOKENS = sql.raw('input_tokens + output_tokens + cache_creation_tokens + cache_read_tokens');

/**
 * The org's stored `limits` section. One this build can't read counts as
 * unset, so the org gets the defaults instead of being unable to start any
 * run or query; a DB error rejects.
 */
export async function readLimitsSection(orgId: string): Promise<LimitsSection | undefined> {
  try {
    return await getOrgSection(orgId, 'limits');
  } catch (err) {
    if (!(err instanceof OrgConfigError)) throw err;
    console.error(`[org-run-limits] Invalid limits section in org ${orgId}; using the defaults:`, err.message);
    return undefined;
  }
}

export interface LimitSettings {
  /** The org's own org.yaml `limits`. */
  section: LimitsSection | undefined;
  /** Its platform admins' overrides; {} for none. */
  overrides: LimitsSection;
}

/** What every limit, run or warehouse, is resolved from: the org's own section and its platform overrides. */
export async function readLimitSettings(orgId: string): Promise<LimitSettings> {
  const [section, overrides] = await Promise.all([readLimitsSection(orgId), readPlatformLimitOverrides(orgId)]);
  return { section, overrides };
}

/** The org's effective limits (readLimitSettings). */
export async function resolveOrgRunLimits(orgId: string): Promise<OrgRunLimits> {
  const { section, overrides } = await readLimitSettings(orgId);
  return mergeOrgRunLimits(orgId, section, process.env, overrides);
}

/** claude_calls tokens of the org's days this month before today: a range scan of idx_claude_calls_org_created. Exported for its EXPLAIN test. */
export function monthTokensQuery(orgId: string, monthStart: Date, dayStart: Date) {
  return sql`
    SELECT COALESCE(SUM(${TOKENS}), 0)::bigint AS llm_tokens_before_today
    FROM app.claude_calls
    WHERE org_id = ${orgId} AND created_at >= ${ts(monthStart)} AND created_at < ${ts(dayStart)}
  `;
}

/**
 * The org's usage that the limits count, in one round trip (plus, with
 * `month`, the month before today once a day: closedDaysThisMonth). Each
 * count is a range scan of an (org_id, time) index: idx_runs_org_created,
 * idx_run_starts_org_started and idx_claude_calls_org_created. `exec` lets a caller count on its own
 * transaction's connection.
 */
export async function getOrgRunUsage(
  orgId: string,
  exec: Pick<typeof db, 'execute'> = db,
  { month = false, now = Date.now() }: { month?: boolean; now?: number } = {},
): Promise<OrgRunUsage> {
  const activeCutoff = sql.raw(`${ACTIVE_RUN_CEILING_MS / 1000} seconds`);
  const { dayStart } = utcMonth(now);
  // One query at a time: never a second pooled connection, nor two at once on a caller's transaction.
  // The read is cached for the day across callers, so on the pool it runs in
  // the org's own scope: an unscoped first caller would cache 0 under RLS.
  const closed = month
    ? await closedDaysThisMonth(`llm:${orgId}`, now, async (from, to) => {
        const query = monthTokensQuery(orgId, from, to);
        const r = await (exec === db ? runWithOrg(orgId, () => db.execute(query)) : exec.execute(query));
        return Number((r.rows[0] as Record<string, unknown> | undefined)?.llm_tokens_before_today ?? 0);
      })
    : null;
  const result = await exec.execute(sql`
      SELECT
        (SELECT COUNT(*) FROM app.runs
          WHERE org_id = ${orgId} AND created_at >= NOW() - INTERVAL '${activeCutoff}'
            AND status IN ('running', 'queued'))::int AS active_runs,
        (SELECT COUNT(*) FROM app.run_starts
          WHERE org_id = ${orgId} AND started_at >= NOW() - INTERVAL '1 hour')::int AS runs_last_hour,
        (SELECT COALESCE(SUM(${TOKENS}), 0)
          FROM app.claude_calls
          WHERE org_id = ${orgId} AND created_at >= NOW() - INTERVAL '24 hours')::bigint AS llm_tokens${
        month
          ? sql`,
        (SELECT COALESCE(SUM(${TOKENS}), 0)
          FROM app.claude_calls
          WHERE org_id = ${orgId} AND created_at >= ${ts(dayStart)})::bigint AS llm_tokens_today`
          : sql``
      }
    `);
  const row = (result.rows[0] ?? {}) as Record<string, unknown>;
  return {
    activeRuns: Number(row.active_runs ?? 0),
    runsLastHour: Number(row.runs_last_hour ?? 0),
    llmTokensLast24h: Number(row.llm_tokens ?? 0),
    ...(closed !== null ? { llmTokensThisMonth: closed + Number(row.llm_tokens_today ?? 0) } : {}),
  };
}

const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * The first limit `usage` has reached, among `checked`, or null. Pure. The
 * monthly budget counts only when the usage has the month (getOrgRunUsage's
 * `month`); `now` dates its reset.
 */
export function orgLimitVerdict(
  limits: OrgRunLimits,
  usage: OrgRunUsage,
  checked: readonly OrgLimitName[] = LIMIT_NAMES,
  now = Date.now(),
): RunRefusal | null {
  const { maxConcurrentRuns, maxRunsPerHour, dailyLlmTokens, monthlyLlmTokens } = limits;
  if (checked.includes('maxConcurrentRuns') && maxConcurrentRuns !== null && usage.activeRuns >= maxConcurrentRuns) {
    return {
      refused: 'maxConcurrentRuns',
      message: `Your organization already has ${fmt(usage.activeRuns)} analyses running or queued, its limit of ${fmt(maxConcurrentRuns)} at once. Try again when one finishes.`,
    };
  }
  if (checked.includes('maxRunsPerHour') && maxRunsPerHour !== null && usage.runsLastHour >= maxRunsPerHour) {
    return {
      refused: 'maxRunsPerHour',
      message: `Your organization has started ${fmt(usage.runsLastHour)} analyses in the last hour, its limit of ${fmt(maxRunsPerHour)} an hour. Try again in a few minutes.`,
    };
  }
  // Monthly before daily: with both used up, the month is what holds runs back, and its reset date is the one to show.
  const month = usage.llmTokensThisMonth;
  if (checked.includes('monthlyLlmTokens') && monthlyLlmTokens !== null && month !== undefined && month >= monthlyLlmTokens) {
    return {
      refused: 'monthlyLlmTokens',
      message: `Your organization has used its monthly LLM token budget (${fmt(month)} of ${fmt(monthlyLlmTokens)} tokens this month). New analyses can start again on ${monthlyResetText(now)}, when it resets.`,
    };
  }
  if (checked.includes('dailyLlmTokens') && dailyLlmTokens !== null && usage.llmTokensLast24h >= dailyLlmTokens) {
    return {
      refused: 'dailyLlmTokens',
      message: `Your organization has used its LLM token budget for the last 24 hours (${fmt(usage.llmTokensLast24h)} of ${fmt(dailyLlmTokens)} tokens). New analyses can start as earlier usage passes 24 hours old.`,
    };
  }
  return null;
}

/** Whether any limit is set; with none, there is nothing to count. */
export function hasOrgRunLimits(limits: OrgRunLimits): boolean {
  return LIMIT_NAMES.some((name) => limits[name] !== null);
}

/**
 * How many of `wanted` new runs fit under the limits from `usage`, each one
 * counting as active and as started this hour, and the refusal for the rest
 * (null when all fit). Pure.
 */
export function orgRunHeadroom(
  limits: OrgRunLimits,
  usage: OrgRunUsage,
  wanted: number,
): { admit: number; refusal: RunRefusal | null } {
  const after = (n: number): OrgRunUsage => ({
    ...usage,
    activeRuns: usage.activeRuns + n,
    runsLastHour: usage.runsLastHour + n,
  });
  let admit = 0;
  while (admit < wanted && !orgLimitVerdict(limits, after(admit))) admit++;
  return { admit, refusal: admit < wanted ? orgLimitVerdict(limits, after(admit)) : null };
}

export interface OrgRunLimitStatus {
  limits: OrgRunLimits;
  usage: OrgRunUsage;
  /** The limits set by a platform override rather than the org's own setting or the default. */
  platformBound: OrgLimitName[];
}

/**
 * The org's limits and its usage against them, month to date included, for
 * its admins (the Usage page). The month's days before today come from
 * closedDaysThisMonth's once-a-day read; the rest is read now.
 */
export async function getOrgRunLimitStatus(orgId: string): Promise<OrgRunLimitStatus> {
  const [{ section, overrides }, usage] = await Promise.all([readLimitSettings(orgId), getOrgRunUsage(orgId, db, { month: true })]);
  const limits = mergeOrgRunLimits(orgId, section, process.env, overrides);
  return { limits, usage, platformBound: platformBoundLimits(limits, overrides) };
}

/**
 * Whether the org is at a warehouse cap now, as a run refusal with the cap's
 * own message. Read-only: it takes no query slot, since the run's queries are
 * admitted one by one as they run. Fails open, and reads no usage for an org
 * without caps among `checked` (checkWarehouseLimits).
 */
export async function checkWarehouseCaps(
  orgId: string,
  checked: readonly WarehouseLimitName[] = WAREHOUSE_LIMIT_NAMES,
): Promise<RunRefusal | null> {
  const refusal = await checkWarehouseLimits(orgId, Date.now(), checked);
  return refusal && { refused: refusal.refused, message: refusal.message };
}

/**
 * Whether the org may start another run now, by the limits in `checked`: by
 * default every run limit, then the warehouse caps. With none of them set
 * (the deployment's org by default) it reads no usage.
 */
export async function checkOrgRunLimits(
  orgId: string,
  checked: readonly RunLimitName[] = ADMISSION_LIMITS,
): Promise<RunRefusal | null> {
  const runChecked = checked.filter(isOrgLimitName);
  if (runChecked.length > 0) {
    const limits = await resolveOrgRunLimits(orgId);
    if (runChecked.some((name) => limits[name] !== null)) {
      const month = runChecked.includes('monthlyLlmTokens') && limits.monthlyLlmTokens !== null;
      const refusal = orgLimitVerdict(limits, await getOrgRunUsage(orgId, db, { month }), runChecked);
      if (refusal) return refusal;
    }
  }
  const warehouseChecked = checked.filter(isWarehouseLimitName);
  return warehouseChecked.length > 0 ? checkWarehouseCaps(orgId, warehouseChecked) : null;
}
