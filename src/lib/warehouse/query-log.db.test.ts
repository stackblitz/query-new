import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

/**
 * Query history's connection against a real, migrated Postgres:
 * withQueryLog writes the connection a query ran on, listWarehouseQueries
 * reads it back, and a row logged before the column (an older build's
 * INSERT) reads as null. The connection filter returns only its
 * rows, page after page, and never another org's. Runs only with QUERY_LOG_DB_TESTS=1 and DATABASE_URL;
 * seeds its own org and removes it.
 */

vi.mock('@/lib/db/pg-notify', () => ({ subscribeToOrgConfigChanges: () => () => {} }));

describe.runIf(process.env.QUERY_LOG_DB_TESTS === '1')('query history connection against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { organizations } = await import('@/lib/db/schema');
  const { runWithOrg } = await import('@/lib/db/org-context');
  const { eq } = await import('drizzle-orm');
  const { listQueryLogConnectionIds, listWarehouseQueries, withQueryLog } = await import('./query-log');

  const RUN = crypto.randomUUID().slice(0, 8);
  let orgId = '';
  let otherOrgId = '';

  beforeAll(async () => {
    [{ id: orgId }] = await db.insert(organizations).values({ slug: `qlc-${RUN}`, name: 'Query log connection' }).returning({ id: organizations.id });
    // As an older build writes it: no connection_id.
    await db.execute(sql`
      INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      VALUES (${orgId}::uuid, 'download', 'select old', 'digest', 1, NOW() - INTERVAL '1 hour')
    `);
  });

  afterAll(async () => {
    for (const id of [orgId, otherOrgId].filter(Boolean)) {
      await db.execute(sql`DELETE FROM app.warehouse_query_log WHERE org_id = ${id}::uuid`);
      await db.delete(organizations).where(eq(organizations.id, id));
    }
  });

  it('records the connection a query ran on and lists it; older rows list null', async () => {
    const log = { orgId, userId: null, purpose: 'scheduled-query', connectionId: 'finance', skipLimitCheck: true } as const;
    await withQueryLog(log, 'select new', async () => [1], (r) => r.length, () => 'no code');

    const list = () => runWithOrg(orgId, () => listWarehouseQueries(orgId, {}, { limit: 10 }));
    await vi.waitFor(async () => expect((await list()).items).toHaveLength(2), { timeout: 3000 });
    const bySql = Object.fromEntries((await list()).items.map((q) => [q.sqlText, q.connectionId]));
    expect(bySql).toEqual({ 'select new': 'finance', 'select old': null });
  });

  it('stores the bytes an engine reported, and null for one that reports none', async () => {
    const log = { orgId, userId: null, purpose: 'scheduled-query', connectionId: 'finance', skipLimitCheck: true } as const;
    const ran = (bytesProcessed?: number) => async () => ({ rows: [1], usage: { durationMs: 1, ...(bytesProcessed !== undefined && { bytesProcessed }) } });
    const stored = async () =>
      (await db.execute<{ sql_text: string; bytes_processed: string | null }>(sql`
        SELECT sql_text, bytes_processed FROM app.warehouse_query_log WHERE org_id = ${orgId}::uuid AND sql_text IN ('select bytes', 'select no bytes') ORDER BY sql_text
      `)).rows.map((r) => [r.sql_text, r.bytes_processed === null ? null : Number(r.bytes_processed)]);
    // One write at a time: a write while the pool is busy with the last is skipped (poolUnderPressure).
    await withQueryLog(log, 'select bytes', ran(12_345_678_901), (r) => r.rows.length, () => 'no code', (r) => r.usage.bytesProcessed);
    await vi.waitFor(async () => expect(await stored()).toHaveLength(1), { timeout: 3000 });
    await withQueryLog(log, 'select no bytes', ran(), (r) => r.rows.length, () => 'no code', (r) => r.usage.bytesProcessed);
    await vi.waitFor(async () => expect(await stored()).toHaveLength(2), { timeout: 3000 });
    expect(await stored()).toEqual([['select bytes', 12_345_678_901], ['select no bytes', null]]);
  });

  it("filters by connection across pages, in the org only", async () => {
    [{ id: otherOrgId }] = await db.insert(organizations).values({ slug: `qlc-other-${RUN}`, name: 'Query log connection, other org' }).returning({ id: organizations.id });
    // Ledger and marketing interleaved, ledger rows 2 and 3 (and 4 and 5) at the same instant (the id breaks
    // the tie), and ledger rows in another org at the same times. The test above logged one 'finance' row.
    await db.execute(sql`
      INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, connection_id, duration_ms, created_at)
      SELECT ${orgId}::uuid, 'download', 'ledger ' || g, 'digest', 'ledger', 1, NOW() - INTERVAL '2 hours' - (g / 2) * INTERVAL '1 minute' FROM generate_series(1, 5) g
      UNION ALL
      SELECT ${orgId}::uuid, 'download', 'marketing ' || g, 'digest', 'marketing', 1, NOW() - INTERVAL '2 hours' - g * INTERVAL '1 minute' + INTERVAL '1 second' FROM generate_series(1, 3) g
      UNION ALL
      SELECT ${otherOrgId}::uuid, 'download', 'other ledger ' || g, 'digest', 'ledger', 1, NOW() - INTERVAL '2 hours' - g * INTERVAL '1 minute' FROM generate_series(1, 3) g
    `);

    const seen: { sqlText: string; createdAt: string; id: string }[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof listWarehouseQueries>> = await runWithOrg(orgId, () => listWarehouseQueries(orgId, { connectionId: 'ledger' }, { limit: 2, cursor }));
      seen.push(...page.items);
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect(seen.map((q) => q.sqlText).sort()).toEqual(['ledger 1', 'ledger 2', 'ledger 3', 'ledger 4', 'ledger 5']);
    expect(new Set(seen.map((q) => q.id)).size).toBe(5);
    // Newest first, (created_at, id) descending across the page breaks.
    const keys = seen.map((q) => [q.createdAt, q.id].join(' '));
    expect(keys).toEqual([...keys].sort().reverse());

    const marketing = await runWithOrg(orgId, () => listWarehouseQueries(orgId, { connectionId: 'marketing' }, { limit: 10 }));
    expect(marketing.items.map((q) => q.connectionId)).toEqual(['marketing', 'marketing', 'marketing']);
    expect((await runWithOrg(orgId, () => listWarehouseQueries(orgId, { connectionId: 'nope' }, { limit: 10 }))).items).toEqual([]);
  });

  it('lists the connection ids its history names, in the org only', async () => {
    // The tests above logged finance, ledger and marketing in this org, ledger in the other, and one row with none.
    expect(await runWithOrg(orgId, () => listQueryLogConnectionIds(orgId))).toEqual(['finance', 'ledger', 'marketing']);
    expect(await runWithOrg(otherOrgId, () => listQueryLogConnectionIds(otherOrgId))).toEqual(['ledger']);
  });

  it('has the connection index, built and valid', async () => {
    const { rows } = await db.execute<{ valid: boolean }>(sql`
      SELECT i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = 'idx_warehouse_query_log_org_connection_created'
    `);
    expect(rows).toEqual([{ valid: true }]);
  });
});
