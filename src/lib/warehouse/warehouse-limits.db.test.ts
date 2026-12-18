import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

/**
 * The warehouse limits' usage count against a real, migrated Postgres: what it
 * counts (one org, the last hour and day, no refusals) and that its plan is a
 * range scan of idx_warehouse_query_log_org_created. The unit suite has no
 * database, so this runs only with WAREHOUSE_LIMITS_DB_TESTS=1 and
 * DATABASE_URL. It seeds its own orgs and removes them.
 */

// Run admission reads the org's config, which would subscribe to its changes.
vi.mock('@/lib/db/pg-notify', () => ({ subscribeToOrgConfigChanges: () => () => {} }));

describe.runIf(process.env.WAREHOUSE_LIMITS_DB_TESTS === '1')('warehouse limit usage against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { organizations } = await import('@/lib/db/schema');
  const { getOrgWarehouseUsage, monthDurationQuery, usageQuery, warehouseLimitVerdict, TENANT_WAREHOUSE_LIMITS } = await import('./warehouse-limits');
  const { getOrgRunUsage, monthTokensQuery } = await import('@/lib/agent/org-run-limits');
  const NO_MONTH = { warehouseQuerySecondsPerMonth: null };
  const { inArray } = await import('drizzle-orm');

  const RUN = crypto.randomUUID().slice(0, 8);
  const orgs: string[] = [];

  beforeAll(async () => {
    // 20 orgs, 1,200 rows each over two days, so the planner sees a table where one org is a small slice.
    const rows = await db
      .insert(organizations)
      .values(Array.from({ length: 20 }, (_, i) => ({ slug: `wl-${RUN}-${i}`, name: `Warehouse limits ${i}` })))
      .returning({ id: organizations.id });
    orgs.push(...rows.map((r) => r.id));
    await db.execute(sql`
      INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      SELECT o.id, 'agent-run', 'select 1', 'digest', 1000, NOW() - ((g - 0.5) * INTERVAL '144 seconds')
      FROM unnest(${`{${orgs.join(',')}}`}::uuid[]) AS o(id), generate_series(1, 1200) AS g
    `);
    // Org 0 also has refusals in the last hour, which must not count.
    await db.execute(sql`
      INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, error_code, created_at)
      SELECT ${orgs[0]}::uuid, 'download', '[refused statement not stored]', 'digest', 0, code, NOW() - INTERVAL '1 minute'
      FROM unnest(ARRAY['refused', 'refused-by-limit']) AS code, generate_series(1, 50)
    `);
    await db.execute(sql`ANALYZE app.warehouse_query_log`);
    // The same spread of LLM calls, for the monthly token budget's plan.
    await db.execute(sql`
      INSERT INTO app.claude_calls (org_id, source, model, input_tokens, output_tokens, created_at)
      SELECT o.id, 'main', 'model', 100, 10, NOW() - ((g - 0.5) * INTERVAL '144 seconds')
      FROM unnest(${`{${orgs.join(',')}}`}::uuid[]) AS o(id), generate_series(1, 1200) AS g
    `);
    await db.execute(sql`ANALYZE app.claude_calls`);
    // The purged days' totals the month budget adds, two months of them as the
    // purge keeps: with only other suites' few rows in its statistics, a Seq
    // Scan of the one page is the cheaper plan.
    await db.execute(sql`
      INSERT INTO app.warehouse_query_daily_usage (org_id, day, query_count, duration_ms)
      SELECT o.id, current_date - 3 - g, 1, 1000
      FROM unnest(${`{${orgs.join(',')}}`}::uuid[]) AS o(id), generate_series(1, 60) AS g
    `);
    await db.execute(sql`ANALYZE app.warehouse_query_daily_usage`);
  }, 60_000);

  afterAll(async () => {
    if (!orgs.length) return;
    await db.execute(sql`DELETE FROM app.warehouse_query_log WHERE org_id = ANY(${`{${orgs.join(',')}}`}::uuid[])`);
    await db.execute(sql`DELETE FROM app.claude_calls WHERE org_id = ANY(${`{${orgs.join(',')}}`}::uuid[])`);
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  });

  it("counts one org's queries of the last hour and seconds of the last 24 hours, without refusals", async () => {
    // A row every 144 s, from 72 s ago: 25 in the hour, 600 in the day, 1 s each.
    expect(await getOrgWarehouseUsage(orgs[0])).toMatchObject({ queriesLastHour: 25, querySecondsLast24h: 600 });
    expect(await getOrgWarehouseUsage(orgs[1])).toMatchObject({ queriesLastHour: 25, querySecondsLast24h: 600 });
    expect(await getOrgWarehouseUsage(crypto.randomUUID())).toEqual({ queriesLastHour: 0, querySecondsLast24h: 0, querySecondsThisMonth: 0 });
  });

  it('refuses at the threshold from the real counts', async () => {
    const usage = await getOrgWarehouseUsage(orgs[0]);
    expect(warehouseLimitVerdict({ ...TENANT_WAREHOUSE_LIMITS, ...NO_MONTH, warehouseQueriesPerHour: 25 }, usage)).toMatchObject({ refused: 'warehouseQueriesPerHour' });
    expect(warehouseLimitVerdict({ ...TENANT_WAREHOUSE_LIMITS, ...NO_MONTH, warehouseQueriesPerHour: 26, warehouseQuerySecondsPerDay: 600 }, usage)).toMatchObject({ refused: 'warehouseQuerySecondsPerDay' });
    expect(warehouseLimitVerdict({ warehouseQueriesPerHour: 26, warehouseQuerySecondsPerDay: 601, ...NO_MONTH }, usage)).toBeNull();
  });

  // Run admission reads the same counts, through the org's stored config.
  it('refuses a run at admission for an org at its hourly query cap, and admits the others', async () => {
    const { checkOrgRunLimits } = await import('@/lib/agent/org-run-limits');
    const [busy] = await db
      .insert(organizations)
      .values({ slug: `wl-${RUN}-busy`, name: 'Warehouse limits busy' })
      .returning({ id: organizations.id });
    orgs.push(busy.id);
    await db.execute(sql`
      INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      SELECT ${busy.id}::uuid, 'agent-run', 'select 1', 'digest', 10, NOW() - INTERVAL '5 minutes'
      FROM generate_series(1, ${TENANT_WAREHOUSE_LIMITS.warehouseQueriesPerHour})
    `);
    expect(await checkOrgRunLimits(busy.id)).toMatchObject({
      refused: 'warehouseQueriesPerHour',
      message: expect.stringMatching(/run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour/),
    });
    expect(await checkOrgRunLimits(orgs[1])).toBeNull();
  });

  // Sequential scans priced out, as retention-purge.db.test.ts does: on a table this small, whether a Seq Scan wins
  // turns on what earlier runs and suites left in it (dead rows, statistics), so the plan flipped on a reused
  // database. The index that can serve the range is then used, and a Seq Scan left in the plan means none can.
  const explain = async (name: string, query: ReturnType<typeof sql>) => {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return tx.execute(sql`EXPLAIN ${query}`);
    });
    const plan = result.rows.map((r) => String((r as Record<string, unknown>)['QUERY PLAN'])).join('\n');
    console.info(`[warehouse-limits.db.test] EXPLAIN of ${name}:\n${plan}`);
    return plan;
  };

  it('scans idx_warehouse_query_log_org_created for the org', async () => {
    const plan = await explain('the usage count', usageQuery(orgs[0]));
    expect(plan).toMatch(/Index (Only )?Scan using idx_warehouse_query_log_org_created|Bitmap Index Scan on idx_warehouse_query_log_org_created/);
    expect(plan).toMatch(/Index Cond: \(\(org_id = .*\) AND \(created_at >= /);
    expect(plan).not.toContain('Seq Scan');
  });

  // The month before today is a range of the same (org_id, created_at) indexes, bounded both ends.
  it('reads the month before today as an index range of the one org, for both budgets', async () => {
    const monthStart = new Date(Date.now() - 2 * 86_400_000);
    const dayStart = new Date(Date.now() - 3_600_000);
    const warehouse = await explain('the month before today (warehouse)', monthDurationQuery(orgs[0], monthStart, dayStart));
    expect(warehouse).toMatch(/Index (Only )?Scan using idx_warehouse_query_log_org_created|Bitmap Index Scan on idx_warehouse_query_log_org_created/);
    expect(warehouse).toMatch(/Index Cond: \(\(org_id = .*\) AND \(created_at >= .*\) AND \(created_at < /);
    expect(warehouse).toMatch(/Index (Only )?Scan using warehouse_query_daily_usage_org_id_day_connection_id_pk|Bitmap Index Scan on warehouse_query_daily_usage_org_id_day_connection_id_pk/);
    expect(warehouse).toMatch(/Index Cond: \(\(org_id = .*\) AND \(day >= .*\) AND \(day < /);
    expect(warehouse).not.toContain('Seq Scan');
    const tokens = await explain('the month before today (LLM tokens)', monthTokensQuery(orgs[0], monthStart, dayStart));
    expect(tokens).toMatch(/Index (Only )?Scan using idx_claude_calls_org_created|Bitmap Index Scan on idx_claude_calls_org_created/);
    expect(tokens).toMatch(/Index Cond: \(\(org_id = .*\) AND \(created_at >= .*\) AND \(created_at < /);
    expect(tokens).not.toContain('Seq Scan');
  });

  it('sums the calendar month (UTC) to date: the days before today plus today, nothing before the 1st', async () => {
    const [org] = await db
      .insert(organizations)
      .values({ slug: `wl-${RUN}-month`, name: 'Warehouse limits month' })
      .returning({ id: organizations.id });
    orgs.push(org.id);
    // A fixed month ahead of the clock, so the rows of every other test stay out of it.
    const now = Date.UTC(2031, 4, 20, 12);
    const at = [
      ['2031-04-30T23:59:59Z', 1_000_000], // last month: not counted
      ['2031-05-01T00:00:00Z', 1_000], // the 1st, 00:00 UTC
      ['2031-05-19T23:59:59Z', 2_000], // yesterday
      ['2031-05-20T00:00:00Z', 4_000], // today
    ] as const;
    for (const [createdAt, ms] of at) {
      await db.execute(sql`
        INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
        VALUES (${org.id}::uuid, 'agent-run', 'select 1', 'digest', ${ms}, ${createdAt}::timestamptz)`);
      await db.execute(sql`
        INSERT INTO app.claude_calls (org_id, source, model, input_tokens, created_at)
        VALUES (${org.id}::uuid, 'main', 'model', ${ms}, ${createdAt}::timestamptz)`);
    }
    expect((await getOrgWarehouseUsage(org.id, now)).querySecondsThisMonth).toBe(7);
    expect((await getOrgRunUsage(org.id, db, { month: true, now })).llmTokensThisMonth).toBe(7_000);
  });
});
