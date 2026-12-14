import { afterAll, describe, expect, it } from 'vitest';

/**
 * The platform console's 30-day warehouse total against a real, migrated
 * Postgres: with query history kept 7 days, it counts the days the
 * retention purge moved into the daily totals, so it matches the sum of the
 * org's connections before and after the purge, refusals in neither, and
 * another org's queries in neither. The unit suite has no database, so this
 * runs only with PLATFORM_ORGS_DB_TESTS=1 and DATABASE_URL.
 */

describe.runIf(process.env.PLATFORM_ORGS_DB_TESTS === '1')('platform console usage against Postgres', async () => {
  const { sql, inArray } = await import('drizzle-orm');
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { organizations, warehouseQueryDailyUsage, warehouseQueryLog } = await import('@/lib/db/schema');
  const { purgeTable, retentionCutoff } = await import('@/lib/scheduler/retention-purge');
  const { REFUSED_BY_LIMIT } = await import('@/lib/warehouse/query-errors');
  const { listPlatformOrgs } = await import('./orgs');

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `platform-usage-${crypto.randomUUID()}`, name: 'Platform usage test org' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  afterAll(async () => {
    if (orgs.length) {
      await db.delete(warehouseQueryLog).where(inArray(warehouseQueryLog.orgId, orgs));
      await db.delete(warehouseQueryDailyUsage).where(inArray(warehouseQueryDailyUsage.orgId, orgs));
      await db.delete(organizations).where(inArray(organizations.id, orgs));
    }
    await getPool().end();
    await getLockPool().end();
  });

  /** Query history rows in `orgId`: [connection, days old, error code]. */
  async function seed(orgId: string, rows: Array<[string, number, string | null]>) {
    for (const [connectionId, days, errorCode] of rows) {
      await db.execute(sql`
        INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, connection_id, duration_ms, error_code, created_at)
        VALUES (${orgId}::uuid, 'chat', 'SELECT 1', 'digest', ${connectionId}, 100, ${errorCode}, now() - make_interval(days => ${days}))`);
    }
  }

  async function usage(orgId: string) {
    const listed = (await listPlatformOrgs()).orgs.find((o) => o.id === orgId);
    if (!listed) throw new Error('test org not listed');
    return { total: listed.usage.last30d.warehouseQueries, connections: listed.warehouseConnections.reduce((n, c) => n + c.queries, 0) };
  }

  it('counts purged days in the 30-day total, which matches the sum of its connections, with 7-day retention', async () => {
    const [a, b] = [await org(), await org()];
    await seed(a, [
      ['wh-a', 20, null],
      ['wh-a', 10, '390100'],
      ['wh-a', 2, null],
      ['wh-b', 15, null],
      ['wh-a', 12, 'refused'],
      ['wh-b', 3, REFUSED_BY_LIMIT],
    ]);
    await seed(b, [['wh-a', 20, null], ['wh-a', 9, null]]);

    expect(await usage(a)).toEqual({ total: 4, connections: 4 });
    const cutoff = retentionCutoff(7, 7, new Date());
    expect(await purgeTable(warehouseQueryLog, a, cutoff)).toBe(4);
    expect(await purgeTable(warehouseQueryLog, b, cutoff)).toBe(2);
    expect(await usage(a)).toEqual({ total: 4, connections: 4 });
    expect(await usage(b)).toEqual({ total: 2, connections: 2 });
  });
});
