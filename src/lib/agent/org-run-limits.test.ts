import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * Per-org run limits: how the effective limits come from org.yaml,
 * the env and the org, the verdict on a usage, and that the counts read one
 * org only. The DB is mocked; the counting SQL is rendered so its filters can
 * be checked. Its plans on a real DB are in the PR description.
 */

const dialect = new PgDialect();
const executed: Array<{ sql: string; params: unknown[]; scope: unknown }> = [];
let usageRow: Record<string, unknown> = {};
let warehouseReadError: Error | null = null;

vi.mock('@/lib/db', () => ({
  db: {
    execute: async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      const { currentOrg } = await import('@/lib/db/org-context');
      executed.push({ ...rendered, scope: currentOrg() });
      if (warehouseReadError && rendered.sql.includes('app.warehouse_query_log')) throw warehouseReadError;
      return { rows: [usageRow] };
    },
  },
}));

class OrgConfigError extends Error {}
const getOrgSection = vi.hoisted(() => vi.fn(async (_orgId: string, _name: string): Promise<unknown> => undefined));
vi.mock('@/lib/org-config/current', () => ({ getOrgSection }));
vi.mock('@/lib/org-config/loader', () => ({ OrgConfigError }));
const readPlatformLimitOverrides = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<Record<string, number>> => ({})));
vi.mock('@/lib/platform/limits', () => ({ readPlatformLimitOverrides }));

const {
  CLOSED_DAYS_SETTLE_MS,
  TENANT_RUN_LIMITS,
  checkOrgRunLimits,
  clearClosedDaysCache,
  closedDaysThisMonth,
  getOrgRunLimitStatus,
  monthlyResetText,
  utcMonth,
  getOrgRunUsage,
  mergeOrgRunLimits,
  orgLimitVerdict,
  orgRunHeadroom,
  resolveOrgRunLimits,
} = await import('./org-run-limits');
const { clearWarehouseUsageCache } = await import('@/lib/warehouse/warehouse-limits');

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const NO_LIMITS = { maxConcurrentRuns: null, maxRunsPerHour: null, dailyLlmTokens: null, monthlyLlmTokens: null };
const IDLE = { activeRuns: 0, runsLastHour: 0, llmTokensLast24h: 0 };

beforeEach(() => {
  executed.length = 0;
  usageRow = { active_runs: 0, runs_last_hour: 0, llm_tokens: '0', queries_last_hour: 0, duration_ms_last_24h: '0' };
  getOrgSection.mockReset().mockResolvedValue(undefined);
  readPlatformLimitOverrides.mockReset().mockResolvedValue({});
  clearWarehouseUsageCache();
  clearClosedDaysCache();
  warehouseReadError = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mergeOrgRunLimits', () => {
  it("leaves the deployment's own org unlimited by default", () => {
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, undefined, {})).toEqual(NO_LIMITS);
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, {}, {})).toEqual(NO_LIMITS);
  });

  it("reads the deployment org's unset limits from its env, and its org.yaml over them", () => {
    const env = { RUN_LIMIT_MAX_CONCURRENT_RUNS: '20', RUN_LIMIT_MAX_RUNS_PER_HOUR: '500', RUN_LIMIT_DAILY_LLM_TOKENS: '900000000' };
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, {}, env)).toEqual({ maxConcurrentRuns: 20, maxRunsPerHour: 500, dailyLlmTokens: 900_000_000, monthlyLlmTokens: null });
    // The deployment's own org may go above the tenant defaults.
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, { maxConcurrentRuns: 50 }, env).maxConcurrentRuns).toBe(50);
  });

  it('ignores a malformed env value, leaving no limit', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const raw of ['0', '-3', '1.5', 'lots']) {
      expect(mergeOrgRunLimits(SINGLE_ORG_ID, {}, { RUN_LIMIT_MAX_RUNS_PER_HOUR: raw }).maxRunsPerHour).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('gives any other org the tenant defaults, and ignores the env there', () => {
    expect(mergeOrgRunLimits(ORG_A, undefined, { RUN_LIMIT_MAX_CONCURRENT_RUNS: '99' })).toEqual({ ...TENANT_RUN_LIMITS, monthlyLlmTokens: null });
    expect(TENANT_RUN_LIMITS).toEqual({ maxConcurrentRuns: 5, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000 });
  });

  // The limits guard shared capacity, so an org's own admin can only tighten them.
  it("lets another org's org.yaml lower a limit but not raise it", () => {
    expect(mergeOrgRunLimits(ORG_A, { maxConcurrentRuns: 2, maxRunsPerHour: 1000, dailyLlmTokens: 1_000_000 }, {})).toEqual({
      maxConcurrentRuns: 2,
      maxRunsPerHour: 60,
      dailyLlmTokens: 1_000_000,
      monthlyLlmTokens: null,
    });
  });

  // A budget the org sets for itself, so no default and no ceiling, in any org.
  it('takes the monthly LLM budget as set, in any org, and none when unset', () => {
    expect(mergeOrgRunLimits(ORG_A, { monthlyLlmTokens: 9_000_000_000 }, {}).monthlyLlmTokens).toBe(9_000_000_000);
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, { monthlyLlmTokens: 5 }, {}).monthlyLlmTokens).toBe(5);
    expect(mergeOrgRunLimits(ORG_A, {}, {}).monthlyLlmTokens).toBeNull();
  });
});

// Platform admins' per-org overrides, outside the org config.
describe('mergeOrgRunLimits with platform overrides', () => {
  it("applies the lower of the org's own setting and the override", () => {
    expect(mergeOrgRunLimits(ORG_A, { maxConcurrentRuns: 2, maxRunsPerHour: 40 }, {}, { maxConcurrentRuns: 3, maxRunsPerHour: 10 })).toEqual({
      maxConcurrentRuns: 2,
      maxRunsPerHour: 10,
      dailyLlmTokens: 50_000_000,
      monthlyLlmTokens: null,
    });
  });

  it("stands in for the tenant default as the most another org may set, so it can raise a limit", () => {
    const overrides = { maxConcurrentRuns: 20, dailyLlmTokens: 200_000_000 };
    expect(mergeOrgRunLimits(ORG_A, undefined, {}, overrides)).toEqual({
      maxConcurrentRuns: 20,
      maxRunsPerHour: 60,
      dailyLlmTokens: 200_000_000,
      monthlyLlmTokens: null,
    });
    // The org's own value above the override still counts as the override.
    expect(mergeOrgRunLimits(ORG_A, { maxConcurrentRuns: 500 }, {}, overrides).maxConcurrentRuns).toBe(20);
    expect(mergeOrgRunLimits(ORG_A, { maxConcurrentRuns: 8 }, {}, overrides).maxConcurrentRuns).toBe(8);
  });

  it("caps the deployment org's own value and env, and limits it when it has none", () => {
    const env = { RUN_LIMIT_MAX_RUNS_PER_HOUR: '500' };
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, { maxConcurrentRuns: 50 }, env, { maxConcurrentRuns: 10, maxRunsPerHour: 100, dailyLlmTokens: 7 })).toEqual({
      maxConcurrentRuns: 10,
      maxRunsPerHour: 100,
      dailyLlmTokens: 7,
      monthlyLlmTokens: null,
    });
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, { maxConcurrentRuns: 3 }, env, { maxConcurrentRuns: 10 })).toMatchObject({ maxConcurrentRuns: 3, maxRunsPerHour: 500 });
  });

  // The monthly budget has no default: the override alone sets one, and caps the org's own.
  it("applies the lower of the org's own monthly LLM budget and the override, in any org", () => {
    expect(mergeOrgRunLimits(ORG_A, { monthlyLlmTokens: 9_000 }, {}, { monthlyLlmTokens: 1_000 }).monthlyLlmTokens).toBe(1_000);
    expect(mergeOrgRunLimits(ORG_A, { monthlyLlmTokens: 500 }, {}, { monthlyLlmTokens: 1_000 }).monthlyLlmTokens).toBe(500);
    expect(mergeOrgRunLimits(ORG_A, {}, {}, { monthlyLlmTokens: 1_000 }).monthlyLlmTokens).toBe(1_000);
    expect(mergeOrgRunLimits(SINGLE_ORG_ID, undefined, {}, { monthlyLlmTokens: 7 }).monthlyLlmTokens).toBe(7);
  });

  it('leaves the limits as they were with no overrides', () => {
    expect(mergeOrgRunLimits(ORG_A, { maxConcurrentRuns: 2 }, {}, {})).toEqual(mergeOrgRunLimits(ORG_A, { maxConcurrentRuns: 2 }, {}));
  });
});

describe('orgLimitVerdict', () => {
  const limits = { maxConcurrentRuns: 5, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000, monthlyLlmTokens: null };

  it('admits usage under every limit', () => {
    expect(orgLimitVerdict(limits, { activeRuns: 4, runsLastHour: 59, llmTokensLast24h: 49_999_999 })).toBeNull();
  });

  it('refuses at the concurrency limit, counting running and queued runs', () => {
    expect(orgLimitVerdict(limits, { ...IDLE, activeRuns: 5 })).toEqual({
      refused: 'maxConcurrentRuns',
      message: 'Your organization already has 5 analyses running or queued, its limit of 5 at once. Try again when one finishes.',
    });
  });

  it('refuses at the hourly rate limit', () => {
    expect(orgLimitVerdict(limits, { ...IDLE, runsLastHour: 60 })).toEqual({
      refused: 'maxRunsPerHour',
      message: 'Your organization has started 60 analyses in the last hour, its limit of 60 an hour. Try again in a few minutes.',
    });
  });

  it('refuses once the daily token budget is used', () => {
    expect(orgLimitVerdict(limits, { ...IDLE, llmTokensLast24h: 50_000_123 })).toEqual({
      refused: 'dailyLlmTokens',
      message:
        'Your organization has used its LLM token budget for the last 24 hours (50,000,123 of 50,000,000 tokens). New analyses can start as earlier usage passes 24 hours old.',
    });
  });

  it('never refuses on a limit that is unset', () => {
    expect(orgLimitVerdict(NO_LIMITS, { activeRuns: 1e6, runsLastHour: 1e6, llmTokensLast24h: 1e12 })).toBeNull();
  });

  it('checks only the limits asked for', () => {
    const usage = { activeRuns: 99, runsLastHour: 999, llmTokensLast24h: 0 };
    expect(orgLimitVerdict(limits, usage, ['dailyLlmTokens'])).toBeNull();
    expect(orgLimitVerdict(limits, { ...usage, llmTokensLast24h: 6e7 }, ['dailyLlmTokens'])?.refused).toBe('dailyLlmTokens');
  });

  it('refuses once the monthly budget is used, saying when it resets (UTC)', () => {
    const now = Date.UTC(2026, 10, 30, 23, 59); // Nov 30, 23:59 UTC: still November
    const monthly = { ...NO_LIMITS, monthlyLlmTokens: 1_000_000 };
    expect(orgLimitVerdict(monthly, { ...IDLE, llmTokensThisMonth: 1_000_000 }, undefined, now)).toEqual({
      refused: 'monthlyLlmTokens',
      message:
        'Your organization has used its monthly LLM token budget (1,000,000 of 1,000,000 tokens this month). New analyses can start again on December 1, 2026 (UTC), when it resets.',
    });
    expect(orgLimitVerdict(monthly, { ...IDLE, llmTokensThisMonth: 999_999 }, undefined, now)).toBeNull();
    // Without the month read, there is nothing to judge it by.
    expect(orgLimitVerdict(monthly, IDLE, undefined, now)).toBeNull();
    expect(orgLimitVerdict(monthly, { ...IDLE, llmTokensThisMonth: 2e6 }, ['dailyLlmTokens'], now)).toBeNull();
  });

  it('names the monthly budget when the daily one is used up too: its reset date is the one that holds', () => {
    const both = { ...limits, monthlyLlmTokens: 1_000_000 };
    const usage = { ...IDLE, llmTokensLast24h: 6e7, llmTokensThisMonth: 1_000_000 };
    expect(orgLimitVerdict(both, usage)?.refused).toBe('monthlyLlmTokens');
    // Under the month, the daily budget still refuses.
    expect(orgLimitVerdict(both, { ...usage, llmTokensThisMonth: 999_999 })?.refused).toBe('dailyLlmTokens');
  });
});

describe('the UTC month', () => {
  it('starts on the 1st at 00:00 UTC and resets on the next 1st, across a year', () => {
    expect(utcMonth(Date.UTC(2026, 11, 31, 23, 59, 59))).toEqual({
      monthStart: new Date('2026-12-01T00:00:00Z'),
      dayStart: new Date('2026-12-31T00:00:00Z'),
      resetsAt: new Date('2027-01-01T00:00:00Z'),
    });
    expect(monthlyResetText(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('January 1, 2027 (UTC)');
    expect(monthlyResetText(Date.UTC(2027, 0, 1, 0, 0, 0))).toBe('February 1, 2027 (UTC)');
  });
});

describe('closedDaysThisMonth', () => {
  const read = vi.fn(async (_from: Date, _to: Date) => 42);
  beforeEach(() => read.mockClear());

  it('reads the month before today once a day, sharing the read', async () => {
    const noon = Date.UTC(2026, 10, 16, 12);
    const [a, b] = await Promise.all([closedDaysThisMonth('k', noon, read), closedDaysThisMonth('k', noon + 3_600_000, read)]);
    expect([a, b]).toEqual([42, 42]);
    expect(read).toHaveBeenCalledExactlyOnceWith(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-16T00:00:00Z'));
    // The next day reads again, up to that day.
    await closedDaysThisMonth('k', Date.UTC(2026, 10, 17, 0, 0, 1), read);
    expect(read).toHaveBeenLastCalledWith(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-17T00:00:00Z'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads nothing on the 1st: no day of the month is over yet', async () => {
    expect(await closedDaysThisMonth('k', Date.UTC(2026, 11, 1, 8), read)).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  // A row's created_at is its transaction's start: one begun before midnight can commit just after it.
  it('reads again once after the first minutes of the day, in case it missed late commits of yesterday', async () => {
    const midnight = Date.UTC(2026, 10, 16);
    await closedDaysThisMonth('k', midnight + 60_000, read);
    await closedDaysThisMonth('k', midnight + CLOSED_DAYS_SETTLE_MS - 1, read);
    expect(read).toHaveBeenCalledTimes(1);
    await closedDaysThisMonth('k', midnight + CLOSED_DAYS_SETTLE_MS, read);
    await closedDaysThisMonth('k', midnight + 3_600_000, read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    read.mockRejectedValueOnce(new Error('connection terminated'));
    const noon = Date.UTC(2026, 10, 16, 12);
    await expect(closedDaysThisMonth('k', noon, read)).rejects.toThrow('connection terminated');
    expect(await closedDaysThisMonth('k', noon, read)).toBe(42);
  });
});

describe('orgRunHeadroom', () => {
  const limits = { maxConcurrentRuns: 5, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000, monthlyLlmTokens: null };

  it('admits as many as fit under the tightest limit, refusing the rest by it', () => {
    const { admit, refusal } = orgRunHeadroom(limits, { ...IDLE, activeRuns: 3, runsLastHour: 10 }, 4);
    expect(admit).toBe(2);
    expect(refusal?.refused).toBe('maxConcurrentRuns');
    expect(refusal?.message).toMatch(/already has 5 analyses/);
    expect(orgRunHeadroom(limits, { ...IDLE, runsLastHour: 59 }, 3)).toMatchObject({ admit: 1, refusal: { refused: 'maxRunsPerHour' } });
  });

  it('admits all that fit, with no refusal', () => {
    expect(orgRunHeadroom(limits, IDLE, 3)).toEqual({ admit: 3, refusal: null });
    expect(orgRunHeadroom(NO_LIMITS, { activeRuns: 1e6, runsLastHour: 1e6, llmTokensLast24h: 1e12 }, 3)).toEqual({ admit: 3, refusal: null });
  });

  it('admits none once the token budget is used: runs add no tokens until they run', () => {
    expect(orgRunHeadroom(limits, { ...IDLE, llmTokensLast24h: 5e7 }, 2)).toMatchObject({ admit: 0, refusal: { refused: 'dailyLlmTokens' } });
  });
});

describe('checkOrgRunLimits', () => {
  // Production behaviour unchanged: with nothing set, admission reads nothing extra.
  it("reads no usage for the deployment's org with no limits", async () => {
    expect(await checkOrgRunLimits(SINGLE_ORG_ID)).toBeNull();
    expect(getOrgSection).toHaveBeenCalledWith(SINGLE_ORG_ID, 'limits');
    expect(executed).toEqual([]);
  });

  it("refuses by the org's stored limits", async () => {
    getOrgSection.mockResolvedValue({ maxRunsPerHour: 3 });
    usageRow = { active_runs: 0, runs_last_hour: 3, llm_tokens: '10' };
    expect((await checkOrgRunLimits(ORG_A))?.refused).toBe('maxRunsPerHour');
  });

  it('reads the env limits of the deployment org per call', async () => {
    vi.stubEnv('RUN_LIMIT_MAX_CONCURRENT_RUNS', '1');
    usageRow = { active_runs: 1, runs_last_hour: 1, llm_tokens: '0' };
    expect((await checkOrgRunLimits(SINGLE_ORG_ID))?.refused).toBe('maxConcurrentRuns');
  });

  it('uses the defaults when the stored section is invalid, instead of refusing everything', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getOrgSection.mockRejectedValue(new OrgConfigError('Invalid org config'));
    expect(await resolveOrgRunLimits(ORG_A)).toEqual({ ...TENANT_RUN_LIMITS, monthlyLlmTokens: null });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("refuses by the org's platform override, read for that org, over a higher org.yaml value", async () => {
    getOrgSection.mockResolvedValue({ maxRunsPerHour: 1000 });
    readPlatformLimitOverrides.mockResolvedValue({ maxRunsPerHour: 4 });
    usageRow = { active_runs: 0, runs_last_hour: 4, llm_tokens: '0' };
    const refusal = await checkOrgRunLimits(ORG_A);
    expect(refusal?.refused).toBe('maxRunsPerHour');
    expect(refusal?.message).toContain('its limit of 4 an hour');
    expect(readPlatformLimitOverrides).toHaveBeenCalledWith(ORG_A);
  });

  it('reports which limits the platform override sets, for the Usage page', async () => {
    getOrgSection.mockResolvedValue({ maxConcurrentRuns: 2, maxRunsPerHour: 50 });
    readPlatformLimitOverrides.mockResolvedValue({ maxConcurrentRuns: 3, maxRunsPerHour: 10 });
    const status = await getOrgRunLimitStatus(ORG_A);
    expect(status.limits).toEqual({ maxConcurrentRuns: 2, maxRunsPerHour: 10, dailyLlmTokens: 50_000_000, monthlyLlmTokens: null });
    expect(status.platformBound).toEqual(['maxRunsPerHour']);
  });

  it('rejects on a DB error reading the overrides', async () => {
    readPlatformLimitOverrides.mockRejectedValue(new Error('connection terminated'));
    await expect(checkOrgRunLimits(ORG_A)).rejects.toThrow('connection terminated');
  });

  it('rejects on a DB error reading the config', async () => {
    getOrgSection.mockRejectedValue(new Error('connection terminated'));
    await expect(checkOrgRunLimits(ORG_A)).rejects.toThrow('connection terminated');
  });
});

// Month to date = the days before today (read once a day) + today.
describe('checkOrgRunLimits and the monthly LLM budget', () => {
  const NOW = Date.UTC(2026, 10, 16, 12);
  const monthReads = () => executed.filter((q) => q.sql.includes('llm_tokens_before_today'));
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    usageRow = { ...usageRow, llm_tokens_today: '600', llm_tokens_before_today: '400' };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses once the month to date reaches the budget, until the 1st (UTC)', async () => {
    getOrgSection.mockResolvedValue({ monthlyLlmTokens: 1_000 });
    const refusal = await checkOrgRunLimits(ORG_A);
    expect(refusal?.refused).toBe('monthlyLlmTokens');
    expect(refusal?.message).toMatch(/\(1,000 of 1,000 tokens this month\)\. New analyses can start again on December 1, 2026 \(UTC\)/);

    // The days before today: one org, from the 1st to today's midnight (UTC).
    const [closed] = monthReads();
    expect(closed.params).toEqual([ORG_A, '2026-11-01T00:00:00.000Z', '2026-11-16T00:00:00.000Z']);
    expect(closed.sql).toMatch(/WHERE org_id = \$1 AND created_at >= \$2::timestamptz AND created_at < \$3::timestamptz/);
    // Today's part: one org, from midnight.
    const today = executed.find((q) => q.sql.includes('llm_tokens_today'))!;
    expect(today.sql).toMatch(/WHERE org_id = \$\d+ AND created_at >= \$\d+::timestamptz\)::bigint AS llm_tokens_today/);
    expect(today.params).toContain('2026-11-16T00:00:00.000Z');
  });

  it("refuses by a platform override on the monthly budget, over a higher org.yaml value, and the Usage page says the override sets it", async () => {
    getOrgSection.mockResolvedValue({ monthlyLlmTokens: 1_000_000 });
    readPlatformLimitOverrides.mockResolvedValue({ monthlyLlmTokens: 1_000 });
    expect((await checkOrgRunLimits(ORG_A))?.refused).toBe('monthlyLlmTokens');
    const status = await getOrgRunLimitStatus(ORG_A);
    expect(status.limits.monthlyLlmTokens).toBe(1_000);
    expect(status.platformBound).toEqual(['monthlyLlmTokens']);
  });

  it('reads the days before today once a day, not at every check', async () => {
    getOrgSection.mockResolvedValue({ monthlyLlmTokens: 10_000 });
    for (let i = 0; i < 3; i++) expect(await checkOrgRunLimits(ORG_A)).toBeNull();
    expect(monthReads()).toHaveLength(1);
  });

  it('names the monthly budget over the daily one when both are used up, as the scheduled Slack summary asks', async () => {
    getOrgSection.mockResolvedValue({ dailyLlmTokens: 500, monthlyLlmTokens: 1_000 });
    usageRow = { ...usageRow, llm_tokens: '1000' };
    // send-run-result.ts picks its note from `refused`.
    expect((await checkOrgRunLimits(ORG_A, ['dailyLlmTokens', 'monthlyLlmTokens']))?.refused).toBe('monthlyLlmTokens');
    expect((await checkOrgRunLimits(ORG_A))?.refused).toBe('monthlyLlmTokens');
  });

  it("reads the days before today in the org's own scope, whatever the caller's, since every caller shares the read", async () => {
    getOrgSection.mockResolvedValue({ monthlyLlmTokens: 10_000 });
    await checkOrgRunLimits(ORG_A);
    expect(monthReads().map((q) => q.scope)).toEqual([{ orgId: ORG_A }]);
  });

  it('reads no month for an org without a monthly budget', async () => {
    expect(await checkOrgRunLimits(ORG_A)).toBeNull();
    expect(monthReads()).toEqual([]);
    expect(executed.some((q) => q.sql.includes('llm_tokens_today'))).toBe(false);
  });

  it('gives the Usage page the month to date, budget or not', async () => {
    const { usage } = await getOrgRunLimitStatus(ORG_A);
    expect(usage.llmTokensThisMonth).toBe(1_000);
  });

  it("counts it on the caller's connection when given one, one query at a time", async () => {
    let inFlight = 0;
    let most = 0;
    const tx = {
      execute: vi.fn(async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setImmediate(r));
        inFlight--;
        return { rows: [usageRow] };
      }),
    };
    expect((await getOrgRunUsage(ORG_B, tx as never, { month: true, now: NOW })).llmTokensThisMonth).toBe(1_000);
    expect(tx.execute).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
    expect(executed).toEqual([]);
  });
});

// A run over a warehouse cap would only have its queries refused one
// by one, after spending LLM tokens, so admission refuses it up front.
describe('checkOrgRunLimits and the warehouse caps', () => {
  const warehouseReads = () => executed.filter((q) => q.sql.includes('app.warehouse_query_log'));

  it("refuses at the hourly query cap with the cap's own message", async () => {
    usageRow = { ...usageRow, queries_last_hour: 1_000 };
    expect(await checkOrgRunLimits(ORG_A)).toEqual({
      refused: 'warehouseQueriesPerHour',
      message: 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.',
    });
    expect(warehouseReads()[0].params).toContain(ORG_A);
  });

  it("refuses at the daily query-time cap, saying when it frees up", async () => {
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerDay: 60 });
    usageRow = { ...usageRow, duration_ms_last_24h: '61000' };
    const refusal = await checkOrgRunLimits(ORG_A);
    expect(refusal?.refused).toBe('warehouseQuerySecondsPerDay');
    expect(refusal?.message).toMatch(/\(61 of 60 seconds\)\. Queries can run again as earlier ones pass 24 hours old\./);
  });

  it('only reads usage: a check takes no query slot', async () => {
    getOrgSection.mockResolvedValue({ warehouseQueriesPerHour: 2 });
    usageRow = { ...usageRow, queries_last_hour: 1 };
    for (let i = 0; i < 3; i++) expect(await checkOrgRunLimits(ORG_A)).toBeNull();
    // One read, cached, and never counted forward.
    expect(warehouseReads()).toHaveLength(1);
  });

  it('names a run limit first when both refuse, without reading warehouse usage', async () => {
    usageRow = { ...usageRow, runs_last_hour: 60, queries_last_hour: 1_000 };
    expect((await checkOrgRunLimits(ORG_A))?.refused).toBe('maxRunsPerHour');
    expect(warehouseReads()).toEqual([]);
  });

  it("reads no warehouse usage for an org with no caps, even with run limits set", async () => {
    vi.stubEnv('RUN_LIMIT_MAX_RUNS_PER_HOUR', '10');
    usageRow = { ...usageRow, queries_last_hour: 1_000_000 };
    expect(await checkOrgRunLimits(SINGLE_ORG_ID)).toBeNull();
    expect(executed).toHaveLength(1);
    expect(warehouseReads()).toEqual([]);
  });

  it('skips the caps when asked for run limits only (a scheduled summary)', async () => {
    usageRow = { ...usageRow, queries_last_hour: 1_000 };
    expect(await checkOrgRunLimits(ORG_A, ['dailyLlmTokens'])).toBeNull();
    expect(warehouseReads()).toEqual([]);
  });

  it('admits when warehouse usage cannot be read, as a query would be', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    warehouseReadError = new Error('connection terminated');
    expect(await checkOrgRunLimits(ORG_A)).toBeNull();
    expect(warehouseReads()).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('admitting the query'), 'connection terminated');
    error.mockRestore();
  });

  it('checks only the caps named, and reads no usage when none of them is set', async () => {
    usageRow = { ...usageRow, queries_last_hour: 1_000, duration_ms_last_24h: String(14_400_000) };
    expect((await checkOrgRunLimits(ORG_A, ['warehouseQuerySecondsPerDay']))?.refused).toBe('warehouseQuerySecondsPerDay');
    expect(await checkOrgRunLimits(SINGLE_ORG_ID, ['warehouseQueriesPerHour'])).toBeNull();
    vi.stubEnv('WAREHOUSE_LIMIT_QUERY_SECONDS_PER_DAY', '10');
    clearWarehouseUsageCache();
    executed.length = 0;
    // The deployment org's daily cap is set, its hourly one isn't: asking for the hourly one reads nothing.
    expect(await checkOrgRunLimits(SINGLE_ORG_ID, ['warehouseQueriesPerHour'])).toBeNull();
    expect(warehouseReads()).toEqual([]);
  });
});

describe('getOrgRunUsage org scoping', () => {
  // One org's runs and tokens never count toward another's.
  it('filters every count by the one org, and by an index-friendly time window', async () => {
    usageRow = { active_runs: 2, runs_last_hour: 7, llm_tokens: '123456789' };
    expect(await getOrgRunUsage(ORG_B)).toEqual({ activeRuns: 2, runsLastHour: 7, llmTokensLast24h: 123_456_789 });

    const [{ sql, params }] = executed;
    expect(params).toEqual([ORG_B, ORG_B, ORG_B]);
    expect(sql.match(/WHERE org_id = \$\d AND created_at >= NOW\(\) - INTERVAL/g)).toHaveLength(2);
    // The hourly run count reads the starts, which outlive a deleted conversation's runs.
    expect(sql).toMatch(/FROM app\.run_starts\s+WHERE org_id = \$\d AND started_at >= NOW\(\) - INTERVAL '1 hour'/);
    expect(sql).toContain("status IN ('running', 'queued')");
    expect(sql).toContain("INTERVAL '7200 seconds'");
    expect(sql).toContain('FROM app.claude_calls');
  });
});
