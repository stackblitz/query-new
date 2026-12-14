import { afterAll, describe, expect, it } from 'vitest';

/**
 * Queries per connection against a real, migrated Postgres: query
 * history and the purged daily totals are summed, from the window's start
 * only, in the org asked about only. The unit suite has no database, so this
 * runs only with CONNECTION_USAGE_DB_TESTS=1 and DATABASE_URL.
 */

describe.runIf(process.env.CONNECTION_USAGE_DB_TESTS === '1')('connection usage against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { inArray } = await import('drizzle-orm');
  const { organizations, warehouseQueryDailyUsage, warehouseQueryLog } = await import('@/lib/db/schema');
  const { connectionUsageByOrg, connectionUsageSince } = await import('./connection-usage');
  const { REFUSED_BY_LIMIT } = await import('./query-errors');
  const { purgeTable } = await import('@/lib/scheduler/retention-purge');
  const { runCrossOrg } = await import('@/lib/db/org-context');

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `cusage-${crypto.randomUUID()}`, name: 'Connection usage test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }
  const logged = (orgId: string, connectionId: string | null, createdAt: Date, durationMs: number, errorCode: string | null = null, bytesProcessed: number | null = null) => ({
    orgId,
    connectionId,
    purpose: 'chat',
    sqlText: 'SELECT 1',
    sqlDigest: 'abc123abc123',
    durationMs,
    bytesProcessed,
    errorCode,
    createdAt,
  });

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(warehouseQueryLog).where(inArray(warehouseQueryLog.orgId, orgs));
      await db.delete(warehouseQueryDailyUsage).where(inArray(warehouseQueryDailyUsage.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    await getPool().end();
    await getLockPool().end();
  });

  it("sums query history and purged days per connection, from the window's start, in one org", async () => {
    const [a, b] = [await org(), await org()];
    const since = new Date('2026-11-24T00:00:00Z');
    await db.insert(warehouseQueryLog).values([
      logged(a, 'finance', new Date('2026-11-25T10:00:00Z'), 1_000),
      logged(a, 'finance', new Date('2026-11-30T10:00:00Z'), 2_500, '390100'),
      logged(a, 'app_db', new Date('2026-11-26T10:00:00Z'), 40),
      // Before the window, before connections were recorded, another org's: not counted.
      logged(a, 'finance', new Date('2026-11-23T23:59:00Z'), 9_999),
      logged(a, null, new Date('2026-11-25T10:00:00Z'), 9_999),
      logged(b, 'finance', new Date('2026-11-25T10:00:00Z'), 9_999),
    ]);
    await db.insert(warehouseQueryDailyUsage).values([
      { orgId: a, day: '2026-11-24', connectionId: 'finance', queryCount: 10, durationMs: 5_000 },
      { orgId: a, day: '2026-11-23', connectionId: 'finance', queryCount: 99, durationMs: 99_000 },
      { orgId: a, day: '2026-11-24', connectionId: '', queryCount: 99, durationMs: 99_000 },
      { orgId: b, day: '2026-11-24', connectionId: 'app_db', queryCount: 99, durationMs: 99_000 },
    ]);

    const usage = await connectionUsageSince(a, since);
    expect(Object.fromEntries(usage)).toEqual({
      finance: { queries: 12, failed: 1, durationMs: 8_500, bytesProcessed: null },
      app_db: { queries: 1, failed: 0, durationMs: 40, bytesProcessed: null },
    });
    expect(Object.fromEntries(await connectionUsageSince(b, since))).toEqual({
      finance: { queries: 1, failed: 0, durationMs: 9_999, bytesProcessed: null },
      app_db: { queries: 99, failed: 0, durationMs: 99_000, bytesProcessed: null },
    });
  });

  // The Usage page (one org) and the platform console (every org) show each connection's bytes where the engine reported them.
  it('sums bytes where reported, null for a connection none of whose queries reported any, per org across orgs', async () => {
    const [a, b] = [await org(), await org()];
    const since = new Date('2026-11-24T00:00:00Z');
    await db.insert(warehouseQueryLog).values([
      logged(a, 'bq', new Date('2026-11-25T10:00:00Z'), 1_000, null, 5_000_000_000),
      // Failed, or logged before bytes were: no bytes, still a query.
      logged(a, 'bq', new Date('2026-11-26T10:00:00Z'), 200, 'reason invalidQuery'),
      logged(a, 'pg', new Date('2026-11-25T10:00:00Z'), 30),
      logged(b, 'ch', new Date('2026-11-25T10:00:00Z'), 70, null, 0),
    ]);
    await db.insert(warehouseQueryDailyUsage).values([
      { orgId: a, day: '2026-11-24', connectionId: 'bq', queryCount: 4, durationMs: 4_000, bytesProcessed: 1_000 },
      // Summed before bytes were, or by an older build.
      { orgId: a, day: '2026-11-24', connectionId: 'pg', queryCount: 2, durationMs: 20, bytesProcessed: null },
      { orgId: b, day: '2026-11-24', connectionId: 'ch', queryCount: 3, durationMs: 30, bytesProcessed: 900 },
    ]);

    expect(Object.fromEntries(await connectionUsageSince(a, since))).toEqual({
      bq: { queries: 6, failed: 1, durationMs: 5_200, bytesProcessed: 5_000_001_000 },
      pg: { queries: 3, failed: 0, durationMs: 50, bytesProcessed: null },
    });
    const both = await runCrossOrg('test: usage per connection in two orgs', () => connectionUsageByOrg([a, b], since));
    expect(Object.fromEntries(both.get(a)!)).toEqual(Object.fromEntries(await connectionUsageSince(a, since)));
    // Zero bytes reported (ClickHouse reading nothing) is not "not reported".
    expect(Object.fromEntries(both.get(b)!)).toEqual({ ch: { queries: 4, failed: 0, durationMs: 100, bytesProcessed: 900 } });
    expect(await runCrossOrg('test: no orgs', () => connectionUsageByOrg([], since))).toEqual(new Map());
  });

  // The purge leaves refusals out of the daily totals, so query history leaves them out too, or a count drops as they age out.
  it('leaves refused queries out before and after the purge', async () => {
    const a = await org();
    const since = new Date('2026-11-24T00:00:00Z');
    await db.insert(warehouseQueryLog).values([
      logged(a, 'finance', new Date('2026-11-25T10:00:00Z'), 1_000),
      logged(a, 'finance', new Date('2026-11-25T11:00:00Z'), 0, 'refused'),
      logged(a, 'finance', new Date('2026-11-25T12:00:00Z'), 0, REFUSED_BY_LIMIT),
      // Kept: the purged days don't keep failures, so this one stays in history.
      logged(a, 'finance', new Date('2026-11-30T10:00:00Z'), 2_000, '390100'),
      logged(a, 'finance', new Date('2026-11-30T11:00:00Z'), 0, REFUSED_BY_LIMIT),
    ]);
    const expected = { finance: { queries: 2, failed: 1, durationMs: 3_000, bytesProcessed: null } };
    expect(Object.fromEntries(await connectionUsageSince(a, since))).toEqual(expected);

    expect(await purgeTable(warehouseQueryLog, a, new Date('2026-11-28T00:00:00Z'))).toBe(3);
    expect(Object.fromEntries(await connectionUsageSince(a, since))).toEqual(expected);
  });
});
