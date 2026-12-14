import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { currentOrg } from '@/lib/db/org-context';

/**
 * Per-org warehouse limits: the effective limits, the
 * verdict at each threshold, the cached usage, and that the count reads one
 * org, in that org's scope. The DB is mocked; the counting SQL is rendered so
 * its filters can be checked. warehouse-limits.db.test.ts runs it on Postgres.
 */

const dialect = new PgDialect();
const executed: Array<{ sql: string; params: unknown[]; scope: unknown }> = [];
let usageRow: Record<string, unknown> | Error = {};

vi.mock('@/lib/db', () => ({
  db: {
    execute: async (query: SQL) => {
      executed.push({ ...dialect.sqlToQuery(query), scope: currentOrg() });
      if (usageRow instanceof Error) throw usageRow;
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
  TENANT_WAREHOUSE_LIMITS,
  USAGE_TTL_MS,
  admitWarehouseQuery,
  checkWarehouseLimits,
  clearWarehouseUsageCache,
  getOrgWarehouseLimitStatus,
  getOrgWarehouseUsage,
  mergeOrgWarehouseLimits,
  noteWarehouseQueryDuration,
  warehouseLimitVerdict,
} = await import('./warehouse-limits');
const { WarehouseLimitError } = await import('./query-errors');
const { clearClosedDaysCache } = await import('@/lib/agent/org-run-limits');

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const NO_LIMITS = { warehouseQueriesPerHour: null, warehouseQuerySecondsPerDay: null, warehouseQuerySecondsPerMonth: null };
const TENANT = { ...TENANT_WAREHOUSE_LIMITS, warehouseQuerySecondsPerMonth: null };
const T0 = 1_800_000_000_000;

beforeEach(() => {
  executed.length = 0;
  usageRow = { queries_last_hour: 0, duration_ms_last_24h: '0' };
  getOrgSection.mockReset().mockResolvedValue(undefined);
  readPlatformLimitOverrides.mockReset().mockResolvedValue({});
  clearWarehouseUsageCache();
  clearClosedDaysCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('mergeOrgWarehouseLimits', () => {
  it("leaves the deployment's own org unlimited by default", () => {
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, undefined, {})).toEqual(NO_LIMITS);
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, {}, {})).toEqual(NO_LIMITS);
  });

  it("reads the deployment org's unset limits from its env, and its org.yaml over them, above the tenant defaults", () => {
    const env = { WAREHOUSE_LIMIT_QUERIES_PER_HOUR: '5000', WAREHOUSE_LIMIT_QUERY_SECONDS_PER_DAY: '86400' };
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, {}, env)).toEqual({ warehouseQueriesPerHour: 5000, warehouseQuerySecondsPerDay: 86_400, warehouseQuerySecondsPerMonth: null });
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, { warehouseQueriesPerHour: 20_000 }, env).warehouseQueriesPerHour).toBe(20_000);
  });

  it('ignores a malformed env value, leaving no limit', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, {}, { WAREHOUSE_LIMIT_QUERIES_PER_HOUR: 'lots' }).warehouseQueriesPerHour).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('gives any other org the tenant defaults, and ignores the env there', () => {
    expect(mergeOrgWarehouseLimits(ORG_A, undefined, { WAREHOUSE_LIMIT_QUERIES_PER_HOUR: '99999' })).toEqual(TENANT);
    expect(TENANT_WAREHOUSE_LIMITS).toEqual({ warehouseQueriesPerHour: 1_000, warehouseQuerySecondsPerDay: 14_400 });
  });

  it('lets another org lower its limits but not raise them', () => {
    expect(mergeOrgWarehouseLimits(ORG_A, { warehouseQueriesPerHour: 100, warehouseQuerySecondsPerDay: 600 }, {})).toEqual({ warehouseQueriesPerHour: 100, warehouseQuerySecondsPerDay: 600, warehouseQuerySecondsPerMonth: null });
    expect(mergeOrgWarehouseLimits(ORG_A, { warehouseQueriesPerHour: 1_000_000, warehouseQuerySecondsPerDay: 1_000_000 }, {})).toEqual(TENANT);
  });

  // A budget the org sets for itself, so no default and no ceiling, in any org.
  it('takes the monthly budget as set, in any org, and none when unset', () => {
    expect(mergeOrgWarehouseLimits(ORG_A, { warehouseQuerySecondsPerMonth: 10_000_000 }, {}).warehouseQuerySecondsPerMonth).toBe(10_000_000);
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, { warehouseQuerySecondsPerMonth: 60 }, {}).warehouseQuerySecondsPerMonth).toBe(60);
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, {}, {}).warehouseQuerySecondsPerMonth).toBeNull();
  });

  // The override alone sets a monthly budget, and caps the org's own.
  it("applies the lower of the org's own monthly budget and the platform override, in any org", () => {
    const overrides = { warehouseQuerySecondsPerMonth: 3_600 };
    expect(mergeOrgWarehouseLimits(ORG_A, { warehouseQuerySecondsPerMonth: 10_000 }, {}, overrides).warehouseQuerySecondsPerMonth).toBe(3_600);
    expect(mergeOrgWarehouseLimits(ORG_A, { warehouseQuerySecondsPerMonth: 60 }, {}, overrides).warehouseQuerySecondsPerMonth).toBe(60);
    expect(mergeOrgWarehouseLimits(ORG_A, undefined, {}, overrides).warehouseQuerySecondsPerMonth).toBe(3_600);
    expect(mergeOrgWarehouseLimits(SINGLE_ORG_ID, {}, {}, overrides)).toEqual({ ...NO_LIMITS, warehouseQuerySecondsPerMonth: 3_600 });
  });
});

describe('warehouseLimitVerdict', () => {
  const limits = { warehouseQueriesPerHour: 10, warehouseQuerySecondsPerDay: 60, warehouseQuerySecondsPerMonth: null };

  it('refuses at the hourly query limit, not below it', () => {
    expect(warehouseLimitVerdict(limits, { queriesLastHour: 9, querySecondsLast24h: 0 })).toBeNull();
    const refusal = warehouseLimitVerdict(limits, { queriesLastHour: 10, querySecondsLast24h: 0 });
    expect(refusal).toBeInstanceOf(WarehouseLimitError);
    expect(refusal).toMatchObject({
      refused: 'warehouseQueriesPerHour',
      message: 'Your organization has run 10 warehouse queries in the last hour, its limit of 10 an hour. Try again in a few minutes.',
    });
  });

  it('refuses at the daily query-seconds limit, not below it', () => {
    expect(warehouseLimitVerdict(limits, { queriesLastHour: 0, querySecondsLast24h: 59 })).toBeNull();
    expect(warehouseLimitVerdict(limits, { queriesLastHour: 0, querySecondsLast24h: 60 })).toMatchObject({
      refused: 'warehouseQuerySecondsPerDay',
      message: 'Your organization has used its warehouse query time for the last 24 hours (60 of 60 seconds). Queries can run again as earlier ones pass 24 hours old.',
    });
  });

  it('refuses nothing without limits', () => {
    expect(warehouseLimitVerdict(NO_LIMITS, { queriesLastHour: 1e9, querySecondsLast24h: 1e9, querySecondsThisMonth: 1e9 })).toBeNull();
  });

  it('refuses at the monthly budget, saying when it resets (UTC), and only with the month read', () => {
    const monthly = { ...NO_LIMITS, warehouseQuerySecondsPerMonth: 3_600 };
    const now = Date.UTC(2026, 11, 31, 23, 0);
    expect(warehouseLimitVerdict(monthly, { queriesLastHour: 0, querySecondsLast24h: 0, querySecondsThisMonth: 3_599 }, now)).toBeNull();
    expect(warehouseLimitVerdict(monthly, { queriesLastHour: 0, querySecondsLast24h: 0, querySecondsThisMonth: 3_600 }, now)).toMatchObject({
      refused: 'warehouseQuerySecondsPerMonth',
      message:
        'Your organization has used its monthly warehouse query time budget (3,600 of 3,600 seconds this month). Queries can run again on January 1, 2027 (UTC), when it resets.',
    });
    expect(warehouseLimitVerdict(monthly, { queriesLastHour: 0, querySecondsLast24h: 1e9 }, now)).toBeNull();
  });

  it('names the monthly budget when the daily cap is reached too: its reset date is the one that holds', () => {
    const both = { ...limits, warehouseQuerySecondsPerMonth: 3_600 };
    expect(warehouseLimitVerdict(both, { queriesLastHour: 0, querySecondsLast24h: 60, querySecondsThisMonth: 3_600 })?.refused).toBe(
      'warehouseQuerySecondsPerMonth',
    );
    expect(warehouseLimitVerdict(both, { queriesLastHour: 0, querySecondsLast24h: 60, querySecondsThisMonth: 3_599 })?.refused).toBe(
      'warehouseQuerySecondsPerDay',
    );
  });
});

describe('getOrgWarehouseUsage', () => {
  it("counts one org's queries, in that org's scope, leaving out refusals", async () => {
    usageRow = { queries_last_hour: 7, duration_ms_last_24h: '12999', duration_ms_today: '4000', duration_ms_before_today: '96500' };
    // T0 is 2027-01-15 08:00 UTC.
    expect(await getOrgWarehouseUsage(ORG_A, T0)).toEqual({ queriesLastHour: 7, querySecondsLast24h: 12, querySecondsThisMonth: 100 });
    // The days before today first, then the usage count: one connection at a time.
    const [month, { sql, params, scope }] = executed;
    expect(scope).toEqual({ orgId: ORG_A });
    expect(sql).toContain('FROM app.warehouse_query_log');
    expect(sql).toMatch(/WHERE org_id = \$2 AND created_at >= NOW\(\) - INTERVAL '24 hours'/);
    expect(sql).toContain("FILTER (WHERE created_at >= NOW() - INTERVAL '1 hour')");
    expect(sql).toContain('FILTER (WHERE created_at >= $1::timestamptz), 0)::bigint AS duration_ms_today');
    expect(sql).toContain("error_code NOT IN ('refused', $3)");
    expect(params).toEqual(['2027-01-15T00:00:00.000Z', ORG_A, 'refused-by-limit']);
    // The days before today, in the same org's scope, refusals left out too.
    expect(month.scope).toEqual({ orgId: ORG_A });
    expect(month.sql).toMatch(/WHERE org_id = \$1 AND created_at >= \$2::timestamptz AND created_at < \$3::timestamptz/);
    expect(month.sql).toContain("error_code NOT IN ('refused', $4)");
    // Plus the days the retention purge has rolled up.
    expect(month.sql).toMatch(/FROM app.warehouse_query_daily_usage\s+WHERE org_id = \$5 AND day >= \$6::date AND day < \$7::date/);
    expect(month.params).toEqual([ORG_A, '2027-01-01T00:00:00.000Z', '2027-01-15T00:00:00.000Z', 'refused-by-limit', ORG_A, '2027-01-01', '2027-01-15']);
  });
});

describe('checkWarehouseLimits', () => {
  it("reads no usage for the deployment's org without limits", async () => {
    expect(await checkWarehouseLimits(SINGLE_ORG_ID, T0)).toBeNull();
    expect(executed).toHaveLength(0);
  });

  it("refuses at the org's platform override, over a higher org.yaml value, and says the override sets it", async () => {
    getOrgSection.mockResolvedValue({ warehouseQueriesPerHour: 900 });
    readPlatformLimitOverrides.mockResolvedValue({ warehouseQueriesPerHour: 10, warehouseQuerySecondsPerDay: 50_000 });
    usageRow = { queries_last_hour: 10, duration_ms_last_24h: '0' };
    expect(await checkWarehouseLimits(ORG_A, T0)).toMatchObject({ refused: 'warehouseQueriesPerHour' });
    expect(readPlatformLimitOverrides).toHaveBeenCalledWith(ORG_A);
    expect(await getOrgWarehouseLimitStatus(ORG_A)).toMatchObject({
      // The override above the tenant default raises the other limit.
      limits: { warehouseQueriesPerHour: 10, warehouseQuerySecondsPerDay: 50_000 },
      platformBound: ['warehouseQueriesPerHour', 'warehouseQuerySecondsPerDay'],
    });
  });

  it("refuses at a platform override on the monthly budget, over a higher org.yaml value, and says the override sets it", async () => {
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerMonth: 1_000_000 });
    readPlatformLimitOverrides.mockResolvedValue({ warehouseQuerySecondsPerMonth: 3 });
    // T0 is 2027-01-15: 2 s before today and 1 s today make 3 s this month.
    usageRow = { queries_last_hour: 0, duration_ms_last_24h: '1000', duration_ms_today: '1000', duration_ms_before_today: '2000' };
    expect(await checkWarehouseLimits(ORG_A, T0)).toMatchObject({ refused: 'warehouseQuerySecondsPerMonth' });
    expect(await getOrgWarehouseLimitStatus(ORG_A)).toMatchObject({
      limits: { warehouseQuerySecondsPerMonth: 3 },
      platformBound: ['warehouseQuerySecondsPerMonth'],
    });
  });

  it('admits the query when the overrides cannot be read', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    readPlatformLimitOverrides.mockRejectedValue(new Error('connection terminated'));
    expect(await checkWarehouseLimits(ORG_A, T0)).toBeNull();
    error.mockRestore();
  });

  it("refuses the deployment's org at a limit set in its env", async () => {
    vi.stubEnv('WAREHOUSE_LIMIT_QUERIES_PER_HOUR', '5');
    usageRow = { queries_last_hour: 5, duration_ms_last_24h: '0' };
    expect(await checkWarehouseLimits(SINGLE_ORG_ID, T0)).toMatchObject({ refused: 'warehouseQueriesPerHour' });
  });

  it("refuses another org at its own lower limit, and reads that org's usage only", async () => {
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerDay: 30 });
    usageRow = { queries_last_hour: 1, duration_ms_last_24h: '30000' };
    expect(await checkWarehouseLimits(ORG_B, T0)).toMatchObject({ refused: 'warehouseQuerySecondsPerDay' });
    expect(getOrgSection).toHaveBeenCalledWith(ORG_B, 'limits');
    expect(executed).toHaveLength(1);
    expect(executed[0].params).toContain(ORG_B);
    expect(executed[0].params).not.toContain(ORG_A);
  });

  it('uses the defaults when the stored limits section is invalid', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getOrgSection.mockRejectedValue(new OrgConfigError('bad limits'));
    usageRow = { queries_last_hour: 1_000, duration_ms_last_24h: '0' };
    expect(await checkWarehouseLimits(ORG_A, T0)).toMatchObject({ refused: 'warehouseQueriesPerHour' });
    error.mockRestore();
  });

  it('admits the query when the usage cannot be read, and reads again next time', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    usageRow = new Error('connection terminated');
    expect(await checkWarehouseLimits(ORG_A, T0)).toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`limit check failed for org ${ORG_A}`), 'connection terminated');
    usageRow = { queries_last_hour: 1_000, duration_ms_last_24h: '0' };
    expect(await checkWarehouseLimits(ORG_A, T0 + 1)).toMatchObject({ refused: 'warehouseQueriesPerHour' });
    expect(executed).toHaveLength(2);
    error.mockRestore();
  });
});

describe('the usage cache', () => {
  it('does not read usage when admitting an unlimited org', async () => {
    await admitWarehouseQuery(SINGLE_ORG_ID, T0);
    expect(executed).toHaveLength(0);
  });
  it('reserves the last slot once for concurrent admissions on both cold and warm caches', async () => {
    getOrgSection.mockResolvedValue({ warehouseQueriesPerHour: 2 });
    usageRow = { queries_last_hour: 1, duration_ms_last_24h: '0' };
    for (const warm of [false, true]) {
      clearWarehouseUsageCache();
      if (warm) await checkWarehouseLimits(ORG_A, T0);
      const results = await Promise.allSettled([
        admitWarehouseQuery(ORG_A, T0),
        admitWarehouseQuery(ORG_A, T0),
        admitWarehouseQuery(ORG_A, T0),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled'), `warm=${warm}`).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected'), `warm=${warm}`).toHaveLength(2);
    }
  });
  it(`reads each org's usage at most once per ${USAGE_TTL_MS / 1000} s, sharing a read between concurrent checks`, async () => {
    await Promise.all([checkWarehouseLimits(ORG_A, T0), checkWarehouseLimits(ORG_A, T0)]);
    expect(executed).toHaveLength(1);
    await checkWarehouseLimits(ORG_A, T0 + USAGE_TTL_MS - 1);
    expect(executed).toHaveLength(1);
    await checkWarehouseLimits(ORG_B, T0);
    expect(executed).toHaveLength(2);
    await checkWarehouseLimits(ORG_A, T0 + USAGE_TTL_MS);
    expect(executed).toHaveLength(3);
  });

  it('counts admitted queries and their durations forward until the next read', async () => {
    getOrgSection.mockResolvedValue({ warehouseQueriesPerHour: 3, warehouseQuerySecondsPerDay: 10 });
    usageRow = { queries_last_hour: 1, duration_ms_last_24h: '8500' };
    await admitWarehouseQuery(ORG_A, T0);
    await admitWarehouseQuery(ORG_A, T0 + 1);
    // Two of three: the third is refused without another read.
    await expect(admitWarehouseQuery(ORG_A, T0 + 2)).rejects.toMatchObject({ refused: 'warehouseQueriesPerHour' });
    expect(executed).toHaveLength(1);

    clearWarehouseUsageCache();
    usageRow = { queries_last_hour: 0, duration_ms_last_24h: '8500' };
    await admitWarehouseQuery(ORG_A, T0);
    noteWarehouseQueryDuration(ORG_A, 700);
    noteWarehouseQueryDuration(ORG_B, 60_000); // another org's cache: none yet, nothing to add to
    expect(await checkWarehouseLimits(ORG_A, T0 + 1)).toBeNull(); // 8.5 s + 0.7 s
    noteWarehouseQueryDuration(ORG_A, 900);
    expect(await checkWarehouseLimits(ORG_A, T0 + 2)).toMatchObject({ refused: 'warehouseQuerySecondsPerDay' });
    expect(executed).toHaveLength(2);
  });

  it('a refused admission does not increment the counter', async () => {
    getOrgSection.mockResolvedValue({ warehouseQueriesPerHour: 2 });
    usageRow = { queries_last_hour: 2, duration_ms_last_24h: '0' };
    // First call: already at limit, should refuse.
    await expect(admitWarehouseQuery(ORG_A, T0)).rejects.toMatchObject({ refused: 'warehouseQueriesPerHour' });
    // Second call in the same TTL window: still at limit (no phantom increment).
    await expect(admitWarehouseQuery(ORG_A, T0 + 1)).rejects.toMatchObject({ refused: 'warehouseQueriesPerHour' });
    // Only one DB read (the two refusals share the warm cache).
    expect(executed).toHaveLength(1);
  });

  it('counts each org independently (separate org, separate counter)', async () => {
    getOrgSection.mockResolvedValue({ warehouseQueriesPerHour: 2 });
    usageRow = { queries_last_hour: 1, duration_ms_last_24h: '0' };
    // Admit one for ORG_A and one for ORG_B; each has 1 slot left.
    await admitWarehouseQuery(ORG_A, T0);
    await admitWarehouseQuery(ORG_B, T0);
    // ORG_A is now full; ORG_B admitted its own slot independently.
    await expect(admitWarehouseQuery(ORG_A, T0 + 1)).rejects.toMatchObject({ refused: 'warehouseQueriesPerHour' });
    await expect(admitWarehouseQuery(ORG_B, T0 + 1)).rejects.toMatchObject({ refused: 'warehouseQueriesPerHour' });
    // Two reads: one for each org's cold cache.
    expect(executed).toHaveLength(2);
  });

  it('is not used by the Usage page, which reads fresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    await checkWarehouseLimits(ORG_A, Date.now());
    usageRow = { queries_last_hour: 42, duration_ms_last_24h: '61000', duration_ms_today: '1000', duration_ms_before_today: '2000' };
    expect(await getOrgWarehouseLimitStatus(ORG_A)).toEqual({
      limits: TENANT,
      usage: { queriesLastHour: 42, querySecondsLast24h: 61, querySecondsThisMonth: 3 },
      platformBound: [],
    });
    vi.useRealTimers();
  });
});

// Month to date = the days before today (read once a day) + today, counted forward.
describe('the monthly budget', () => {
  const monthReads = () => executed.filter((q) => q.sql.includes('duration_ms_before_today'));

  it('reads the month only for an org with a monthly budget', async () => {
    await checkWarehouseLimits(ORG_A, T0);
    expect(monthReads()).toEqual([]);
    clearWarehouseUsageCache();
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerMonth: 100 });
    await checkWarehouseLimits(ORG_A, T0);
    expect(monthReads()).toHaveLength(1);
  });

  it("refuses the deployment's org at a monthly budget it set, its other limits unset", async () => {
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerMonth: 100 });
    usageRow = { queries_last_hour: 0, duration_ms_last_24h: '0', duration_ms_today: '40000', duration_ms_before_today: '60000' };
    await expect(admitWarehouseQuery(SINGLE_ORG_ID, T0)).rejects.toMatchObject({ refused: 'warehouseQuerySecondsPerMonth' });
    expect((await checkWarehouseLimits(SINGLE_ORG_ID, T0))?.message).toMatch(/on February 1, 2027 \(UTC\)/);
  });

  it('counts durations forward into the month, and reads the days before today once a day', async () => {
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerMonth: 100 });
    usageRow = { queries_last_hour: 0, duration_ms_last_24h: '0', duration_ms_today: '0', duration_ms_before_today: '99000' };
    await admitWarehouseQuery(ORG_A, T0);
    noteWarehouseQueryDuration(ORG_A, 1_000);
    await expect(admitWarehouseQuery(ORG_A, T0 + 1)).rejects.toMatchObject({ refused: 'warehouseQuerySecondsPerMonth' });
    // A later read the same day reuses the days before today.
    await checkWarehouseLimits(ORG_A, T0 + USAGE_TTL_MS);
    expect(monthReads()).toHaveLength(1);
    expect(executed).toHaveLength(3);
  });

  it('starts today afresh at midnight UTC, whatever the cache holds', async () => {
    getOrgSection.mockResolvedValue({ warehouseQuerySecondsPerDay: 10_000 });
    const beforeMidnight = Date.UTC(2027, 0, 15, 23, 59, 59);
    await checkWarehouseLimits(ORG_A, beforeMidnight);
    await checkWarehouseLimits(ORG_A, beforeMidnight + 2_000); // within the TTL, but the next day
    expect(executed).toHaveLength(2);
    expect(executed[1].params[0]).toBe('2027-01-16T00:00:00.000Z');
  });
});
