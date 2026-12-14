import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres: with query history kept 7 days,
 * the retention purge moves the days it deletes into the daily totals, so the
 * monthly warehouse budget's month to date is the same after the purge as
 * before; a re-run adds nothing; concurrent runs count each row once. A fixed
 * month ahead of the clock keeps other suites' rows out of it. Runs only with
 * RETENTION_DB_TESTS=1 and DATABASE_URL, like the retention purge's own suite.
 */

// The retention setting comes from here; the real module would LISTEN for config saves.
const retention = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: async (orgId: string) => retention.get(orgId) }));

describe.runIf(process.env.RETENTION_DB_TESTS === '1')('the monthly warehouse budget across the retention purge', async () => {
  const { sql, eq, inArray } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { auditEvents, organizations, warehouseQueryDailyUsage, warehouseQueryLog } = await import('@/lib/db/schema');
  const { purgeOrg, purgeTable, retentionCutoff } = await import('./retention-purge');
  const { getOrgWarehouseUsage } = await import('@/lib/warehouse/warehouse-limits');
  const { clearClosedDaysCache } = await import('@/lib/agent/org-run-limits');

  // July 25, 2031, 12:00 UTC: 7 days back is July 18, 12:00.
  const NOW = new Date(Date.UTC(2031, 6, 25, 12));

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `ret-month-${crypto.randomUUID()}`, name: 'Retention month budget test' }).returning({ id: organizations.id });
    orgs.push(o.id);
    retention.set(o.id, { queryHistoryDays: 7, auditLogDays: 90 });
    return o.id;
  }

  afterAll(async () => {
    if (!orgs.length) return;
    await db.delete(warehouseQueryLog).where(inArray(warehouseQueryLog.orgId, orgs));
    await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
    // Cascades to warehouse_query_daily_usage.
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  });

  const monthSeconds = async (orgId: string) => {
    clearClosedDaysCache();
    return (await getOrgWarehouseUsage(orgId, NOW.getTime())).querySecondsThisMonth;
  };
  const logRows = async (orgId: string) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(warehouseQueryLog).where(eq(warehouseQueryLog.orgId, orgId)))[0].n;
  const totals = async (orgId: string) =>
    (await db.select().from(warehouseQueryDailyUsage).where(eq(warehouseQueryDailyUsage.orgId, orgId)).orderBy(warehouseQueryDailyUsage.day))
      .map((r) => [r.day, r.queryCount, r.durationMs]);

  it('counts the same month to date after the purge, and a re-run changes nothing', async () => {
    const a = await org();
    // Every day of July to today, at 01:00, 11:00 and 21:00: July 18's first two are past the cutoff, its third isn't.
    // Day d's queries take d seconds each, so a lost or doubled day shows in the sum.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      SELECT ${a}::uuid, 'agent-run', 'select 1', 'digest', d * 1000, make_timestamptz(2031, 7, d, h, 0, 0, 'UTC')
      FROM generate_series(1, 25) d, unnest(ARRAY[1, 11, 21]) h
      WHERE make_timestamptz(2031, 7, d, h, 0, 0, 'UTC') <= ${NOW.toISOString()}::timestamptz`);
    // Refusals on a purged day, which count neither before nor after; June's last day; and April, past the two months kept.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, duration_ms, error_code, created_at) VALUES
        (${a}::uuid, 'agent-run', '[refused]', 'digest', 0, 'refused-by-limit', '2031-07-05T10:00:00Z'),
        (${a}::uuid, 'agent-run', '[refused]', 'digest', 0, 'refused', '2031-07-05T10:00:01Z'),
        (${a}::uuid, 'agent-run', 'select 1', 'digest', 50000, NULL, '2031-06-30T23:59:59Z'),
        (${a}::uuid, 'agent-run', 'select 1', 'digest', 70000, NULL, '2031-04-10T00:00:00Z')`);

    // 3 rows a day on July 1-24 at d seconds, plus July 25's 01:00 and 11:00 (25 s each, today).
    const before = await monthSeconds(a);
    expect(before).toBe(3 * (24 * 25) / 2 + 2 * 25);

    const result = await purgeOrg(a, NOW);
    // July 1-17 (51), July 18's first two, two refusals, June 30, April 10.
    expect(result.queryHistoryDeleted).toBe(51 + 2 + 2 + 2);
    // July 18 at 21:00, July 19-24, today's two.
    expect(await logRows(a)).toBe(1 + 6 * 3 + 2);
    expect(await monthSeconds(a)).toBe(before);

    const expected = [
      ['2031-06-30', 1, 50_000],
      ...Array.from({ length: 17 }, (_, i) => [`2031-07-${String(i + 1).padStart(2, '0')}`, 3, 3 * (i + 1) * 1000]),
      ['2031-07-18', 2, 2 * 18_000],
    ];
    // April's total was written by the batch and deleted by the same pass.
    expect(await totals(a)).toEqual(expected);

    expect(await purgeOrg(a, NOW)).toMatchObject({ queryHistoryDeleted: 0 });
    expect(await totals(a)).toEqual(expected);
    expect(await monthSeconds(a)).toBe(before);
  });

  // Usage per connection (W.12) reads the totals per connection, so they keep the purged rows' connection.
  it("keeps each connection apart in the totals, and a total from before ('') merges with null rows", async () => {
    const c = await org();
    // July 1-17, all past the cutoff: 'wh-a' 2 queries a day at d s, 'wh-b' 1 at 10d s, and 1 from before connections were recorded at 100d s.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, connection_id, duration_ms, created_at)
      SELECT ${c}::uuid, 'agent-run', 'select 1', 'digest', conn, d * mult * 1000, make_timestamptz(2031, 7, d, h, 0, 0, 'UTC')
      FROM generate_series(1, 17) d,
        (VALUES ('wh-a', 1, 1), ('wh-a', 1, 2), ('wh-b', 10, 3), (NULL, 100, 4)) AS q(conn, mult, h)`);
    // A total summed before the column existed (an older build's insert: '' by default), for July 1 (the purge adds that day's null row to it).
    await db.execute(sql`INSERT INTO ${warehouseQueryDailyUsage} (org_id, day, query_count, duration_ms) VALUES (${c}::uuid, '2031-07-01', 5, 7000)`);

    const perConnection = async () =>
      (await db.execute(sql`
        SELECT connection_id, sum(n)::int AS n, sum(ms)::bigint AS ms FROM (
          SELECT connection_id, count(*) AS n, sum(duration_ms) AS ms FROM ${warehouseQueryLog} WHERE org_id = ${c} GROUP BY 1
          UNION ALL
          SELECT nullif(connection_id, ''), sum(query_count), sum(duration_ms) FROM ${warehouseQueryDailyUsage} WHERE org_id = ${c} GROUP BY 1
        ) t GROUP BY 1 ORDER BY 1 NULLS FIRST`)).rows.map((r) => [r.connection_id, Number(r.n), Number(r.ms)]);
    const sum17 = (17 * 18) / 2;
    const expected = [[null, 17 + 5, 100 * sum17 * 1000 + 7000], ['wh-a', 34, 2 * sum17 * 1000], ['wh-b', 17, 10 * sum17 * 1000]];
    expect(await perConnection()).toEqual(expected);
    const before = await monthSeconds(c);

    expect((await purgeOrg(c, NOW)).queryHistoryDeleted).toBe(17 * 4);
    expect(await logRows(c)).toBe(0);
    expect(await perConnection()).toEqual(expected);
    // The org-wide budget sums every connection's totals, as before.
    expect(await monthSeconds(c)).toBe(before);

    const day = async (d: string) =>
      (await db.select().from(warehouseQueryDailyUsage).where(sql`${warehouseQueryDailyUsage.orgId} = ${c} AND ${warehouseQueryDailyUsage.day} = ${d}::date`).orderBy(sql`connection_id NULLS FIRST`))
        .map((r) => [r.connectionId, r.queryCount, r.durationMs]);
    expect(await day('2031-07-01')).toEqual([['', 6, 107_000], ['wh-a', 2, 2000], ['wh-b', 1, 10_000]]);

    expect(await purgeOrg(c, NOW)).toMatchObject({ queryHistoryDeleted: 0 });
    expect(await perConnection()).toEqual(expected);
  });

  // The Usage and platform pages read bytes per connection from the totals once rows are purged.
  it('sums the purged rows\' bytes per connection, null where none reported any, onto an older total', async () => {
    const e = await org();
    // July 1-2, past the cutoff: 'bq' 2 queries a day with bytes and 1 without (failed), 'pg' 1 without.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, connection_id, duration_ms, bytes_processed, created_at)
      SELECT ${e}::uuid, 'agent-run', 'select 1', 'digest', conn, 1000, bytes, make_timestamptz(2031, 7, d, h, 0, 0, 'UTC')
      FROM generate_series(1, 2) d,
        (VALUES ('bq', 1000000::bigint, 1), ('bq', 3000000::bigint, 2), ('bq', NULL, 3), ('pg', NULL, 4)) AS q(conn, bytes, h)`);
    // Totals an older build summed for July 1, without bytes.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryDailyUsage} (org_id, day, connection_id, query_count, duration_ms) VALUES
        (${e}::uuid, '2031-07-01', 'bq', 5, 5000), (${e}::uuid, '2031-07-01', 'pg', 5, 5000)`);

    expect((await purgeOrg(e, NOW)).queryHistoryDeleted).toBe(8);
    const bytes = async () =>
      (await db.select().from(warehouseQueryDailyUsage).where(eq(warehouseQueryDailyUsage.orgId, e)).orderBy(warehouseQueryDailyUsage.day, warehouseQueryDailyUsage.connectionId))
        .map((r) => [r.day, r.connectionId, r.queryCount, r.bytesProcessed]);
    const expected = [
      ['2031-07-01', 'bq', 8, 4_000_000],
      ['2031-07-01', 'pg', 6, null],
      ['2031-07-02', 'bq', 3, 4_000_000],
      ['2031-07-02', 'pg', 1, null],
    ];
    expect(await bytes()).toEqual(expected);
    expect(await purgeOrg(e, NOW)).toMatchObject({ queryHistoryDeleted: 0 });
    expect(await bytes()).toEqual(expected);
  });

  // A publication of a table needs its replica identity, by default the primary key, for UPDATE and DELETE.
  it('keeps a primary key, so a published totals table takes the purge\'s updates and deletes', async () => {
    const key = await db.execute(sql`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'app.warehouse_query_daily_usage'::regclass AND contype = 'p'`);
    expect(key.rows).toEqual([{ def: 'PRIMARY KEY (org_id, day, connection_id)' }]);

    const e = await org();
    // July 1 on 'wh-a' and with no connection (onto an existing total: an UPDATE), and April (its total deleted by the pass: a DELETE).
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, connection_id, duration_ms, created_at) VALUES
        (${e}::uuid, 'agent-run', 'select 1', 'digest', 'wh-a', 1000, '2031-07-01T01:00:00Z'),
        (${e}::uuid, 'agent-run', 'select 1', 'digest', NULL, 2000, '2031-07-01T02:00:00Z'),
        (${e}::uuid, 'agent-run', 'select 1', 'digest', 'wh-a', 4000, '2031-04-10T00:00:00Z')`);
    await db.execute(sql`INSERT INTO ${warehouseQueryDailyUsage} (org_id, day, query_count, duration_ms) VALUES (${e}::uuid, '2031-07-01', 5, 7000)`);
    const publication = `ret_month_${crypto.randomUUID().replaceAll('-', '')}`;
    await db.execute(sql.raw(`CREATE PUBLICATION "${publication}" FOR TABLE app.warehouse_query_daily_usage`));
    try {
      expect((await purgeOrg(e, NOW)).queryHistoryDeleted).toBe(3);
    } finally {
      await db.execute(sql.raw(`DROP PUBLICATION IF EXISTS "${publication}"`));
    }
    const rows = await db.select().from(warehouseQueryDailyUsage).where(eq(warehouseQueryDailyUsage.orgId, e)).orderBy(warehouseQueryDailyUsage.day, warehouseQueryDailyUsage.connectionId);
    expect(rows.map((r) => [r.day, r.connectionId, r.queryCount, r.durationMs])).toEqual([['2031-07-01', '', 6, 9000], ['2031-07-01', 'wh-a', 1, 1000]]);
  });

  it('counts each row once when purges run concurrently', async () => {
    const b = await org();
    // 12,000 queries every 100 s from July 1 (to about July 14), all past the cutoff: three batches.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      SELECT ${b}::uuid, 'agent-run', 'select 1', 'digest', g % 1000 + 1, '2031-07-01T00:00:00Z'::timestamptz + g * interval '100 seconds'
      FROM generate_series(1, 12000) g`);
    const before = await monthSeconds(b);
    const { rows } = await db.execute(sql`SELECT sum(duration_ms)::bigint AS ms FROM ${warehouseQueryLog} WHERE org_id = ${b}`);
    const ms = Number((rows[0] as { ms: unknown }).ms);

    // purgeOrg's batches without its config read: called concurrently, that read reached the real config module past vi.mock.
    const cutoff = retentionCutoff(7, 7, NOW);
    const deleted = await Promise.all(Array.from({ length: 4 }, () => purgeTable(warehouseQueryLog, b, cutoff)));
    expect(deleted.reduce((n, d) => n + d, 0)).toBe(12_000);
    expect(await logRows(b)).toBe(0);
    const t = await totals(b);
    expect(t.reduce((n, [, count]) => n + Number(count), 0)).toBe(12_000);
    expect(t.reduce((n, [, , d]) => n + Number(d), 0)).toBe(ms);
    expect(await monthSeconds(b)).toBe(before);
  });
});
