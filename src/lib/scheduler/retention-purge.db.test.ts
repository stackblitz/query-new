import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The retention purge against a real, migrated Postgres: 12k expired rows go
 * in batches of PURGE_BATCH_SIZE (5,000, 5,000, 2,000), fresh rows and another
 * org's stay, each batch is picked by its index and deleted by a Tid Scan, and
 * the admin filters use their indexes.
 * A second, busier org (200k queries, 50k audit events, with rare purposes,
 * actors and actions) gives the planner a realistic table to choose on.
 * The unit suite has no database, so this runs only with RETENTION_DB_TESTS=1
 * and DATABASE_URL.
 */

// The retention setting comes from here; the real module would LISTEN for config saves.
const retention = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: async (orgId: string) => retention.get(orgId) }));

describe.runIf(process.env.RETENTION_DB_TESTS === '1')('retention purge against Postgres', async () => {
  const { sql, eq, inArray } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { auditEvents, orgConfigVersions, organizations, profiles, runs, sessions, warehouseQueryLog } = await import('@/lib/db/schema');
  const { EVAL_SESSION_PURGE_BATCH_SIZE, PURGE_BATCH_SIZE, RETENTION_PURGE_ACTOR, expiredBatchDelete, expiredEvalSessionsDelete, purgeOrg } = await import('./retention-purge');

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `ret-${crypto.randomUUID()}`, name: 'Retention test' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }

  /** `n` query history rows in `orgId`, `days` days old and a second apart. */
  async function seedQueries(orgId: string, n: number, days: number) {
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      SELECT ${orgId}::uuid, 'download', 'SELECT ' || g, 'digest', 1, now() - make_interval(days => ${days}) - g * interval '1 second'
      FROM generate_series(1, ${n}) g`);
  }

  async function seedAudit(orgId: string, n: number, days: number) {
    await db.execute(sql`
      INSERT INTO ${auditEvents} (org_id, actor_email, action, created_at)
      SELECT ${orgId}::uuid, 'ann@example.test', 'user.add', now() - make_interval(days => ${days}) - g * interval '1 second'
      FROM generate_series(1, ${n}) g`);
  }

  const count = async (table: typeof warehouseQueryLog | typeof auditEvents, orgId: string) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.orgId, orgId)))[0].n;

  async function plan(query: ReturnType<typeof sql>): Promise<string> {
    const res = await db.execute(sql`EXPLAIN ${query}`);
    return (res.rows as { 'QUERY PLAN': string }[]).map((r) => r['QUERY PLAN']).join('\n');
  }
  /**
   * The plan with sequential scans and sorts priced out: an index that can
   * serve the query's filter and order is then used whatever the statistics,
   * and a Seq Scan or Sort left in the plan means no index can.
   */
  async function planWithoutSeqScanOrSort(query: ReturnType<typeof sql>): Promise<string> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      await tx.execute(sql`SET LOCAL enable_sort = off`);
      const res = await tx.execute(sql`EXPLAIN ${query}`);
      return (res.rows as { 'QUERY PLAN': string }[]).map((r) => r['QUERY PLAN']).join('\n');
    });
  }

  afterAll(async () => {
    if (!orgs.length) return;
    await db.delete(warehouseQueryLog).where(inArray(warehouseQueryLog.orgId, orgs));
    await db.delete(auditEvents).where(inArray(auditEvents.orgId, orgs));
    await db.delete(runs).where(inArray(runs.orgId, orgs));
    await db.delete(sessions).where(inArray(sessions.orgId, orgs));
    await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, orgs));
    if (owner) await db.delete(profiles).where(eq(profiles.id, owner));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
    // Deletes about what beforeAll seeds, under the same parallel load.
  }, 60_000);

  let a = '';
  let busy = '';
  let owner = '';
  beforeAll(async () => {
    // Earlier runs on this database deleted ~300k rows of each table; until a
    // vacuum their dead index entries make one index look costlier than another
    // and the plans below flip.
    await db.execute(sql`VACUUM ${warehouseQueryLog}`);
    await db.execute(sql`VACUUM ${auditEvents}`);
    // Other orgs' query history ahead of ours, their ids sorting after any random one: as other
    // suites running in parallel leave the table, it brings org_id's correlation near 0, and with
    // it the planner's own choice for a's batch to a Bitmap Heap Scan and a Sort.
    const others = Array.from({ length: 10 }, (_, i) => `fffffff${i}-${crypto.randomUUID().slice(9)}`);
    await db.insert(organizations).values(others.map((id) => ({ id, slug: `ret-${id}`, name: 'Retention test, other org' })));
    orgs.push(...others);
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
      SELECT (${`{${others.join(',')}}`}::uuid[])[g % 10 + 1], 'agent-run', 'select 1', 'digest', 1, now() - g * interval '1 second'
      FROM generate_series(1, 36000) g`);
    a = await org();
    busy = await org();
    retention.set(a, { queryHistoryDays: 30, auditLogDays: 90 });
    await seedQueries(a, 12_000, 31);
    await seedQueries(a, 50, 29);
    await seedAudit(a, 30, 91);
    await seedAudit(a, 5, 89);
    // 1 in 200 queries a certification review, 1 in 200 on a second connection; 500 actors, 1 in 200 events a rare action.
    await db.execute(sql`
      INSERT INTO ${warehouseQueryLog} (org_id, purpose, connection_id, sql_text, sql_digest, duration_ms, created_at)
      SELECT ${busy}::uuid, CASE WHEN g % 200 = 0 THEN 'certification' ELSE 'agent-run' END, CASE WHEN g % 200 = 1 THEN 'finance' ELSE 'warehouse' END, 'SELECT ' || g, 'digest', 1, now() - make_interval(days => 31) - g * interval '1 second'
      FROM generate_series(1, 200000) g`);
    await db.execute(sql`
      INSERT INTO ${auditEvents} (org_id, actor_email, action, created_at)
      SELECT ${busy}::uuid, 'user' || (g % 500) || '@example.test', CASE WHEN g % 200 = 0 THEN 'api_token.revoke' ELSE 'user.add' END, now() - make_interval(days => 31) - g * interval '1 second'
      FROM generate_series(1, 50000) g`);
    // The busy org's 20k old chats, 1 in 10 an eval case's: other orgs' eval runs, which a's pass must not read.
    [{ id: owner }] = await db.insert(profiles).values({ email: `ret-${crypto.randomUUID()}@example.test` }).returning({ id: profiles.id });
    await db.execute(sql`
      WITH s AS (
        INSERT INTO ${sessions} (org_id, user_id, title, created_at)
        SELECT ${busy}::uuid, ${owner}::uuid, 's' || g, now() - make_interval(days => 31) - g * interval '1 second' FROM generate_series(1, 20000) g
        RETURNING id, created_at, title
      )
      INSERT INTO ${runs} (org_id, session_id, user_id, status, surface, created_at)
      SELECT ${busy}::uuid, id, ${owner}::uuid, 'completed', CASE WHEN substring(title from 2)::int % 10 = 0 THEN 'eval' ELSE 'chat' END, created_at FROM s`);
    await db.execute(sql`ANALYZE ${warehouseQueryLog}`);
    await db.execute(sql`ANALYZE ${auditEvents}`);
    await db.execute(sql`ANALYZE ${sessions}`);
    await db.execute(sql`ANALYZE ${runs}`);
    // ~300k rows: seeding alone can pass the default 10 s while the other DB suites run.
  }, 60_000);

  // Whether the planner picks the index for a batch depends on the table's statistics (the
  // org_id correlation, which other suites' rows move); whether the index serves the
  // batch in order, with no Sort, does not.
  it('can pick each batch by the (org_id, created_at, id) index, in order, and deletes it by ctid', async () => {
    const cutoff = new Date(Date.now() - 30 * 86_400_000);
    for (const [table, index] of [[warehouseQueryLog, 'idx_warehouse_query_log_org_created'], [auditEvents, 'idx_audit_events_org_created']] as const) {
      const explained = await planWithoutSeqScanOrSort(expiredBatchDelete(table, a, cutoff, PURGE_BATCH_SIZE));
      console.log(explained);
      expect(explained).toMatch(new RegExp(`Index (Only )?Scan using ${index}`));
      expect(explained).toMatch(/Tid Scan on (warehouse_query_log|audit_events)/);
      expect(explained).not.toMatch(/Seq Scan|\bSort\b/);
    }
  });

  // One org's eval runs, by the partial index, and the sessions by their key.
  it("finds one org's eval sessions by its own eval runs, and deletes them by ctid", async () => {
    const explained = await plan(expiredEvalSessionsDelete(a, new Date(Date.now() - 30 * 86_400_000), EVAL_SESSION_PURGE_BATCH_SIZE));
    console.log(explained);
    expect(explained).toContain('idx_runs_org_eval_created');
    expect(explained).toMatch(/Tid Scan on sessions/);
    expect(explained).not.toMatch(/Seq Scan on (runs|sessions)/);
  });

  it('serves the admin filters and the profile FK from their indexes', async () => {
    const cases: [ReturnType<typeof sql>, string][] = [
      [sql`SELECT id FROM ${warehouseQueryLog} WHERE org_id = ${busy} AND purpose = 'certification' ORDER BY created_at DESC, id DESC LIMIT 51`, 'idx_warehouse_query_log_org_purpose_created'],
      // The connection filter, past a keyset cursor.
      [sql`SELECT id FROM ${warehouseQueryLog} WHERE org_id = ${busy} AND connection_id = 'finance' AND (created_at, id) < (now() - make_interval(days => 32), 'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid) ORDER BY created_at DESC, id DESC LIMIT 51`, 'idx_warehouse_query_log_org_connection_created'],
      [sql`SELECT id FROM ${auditEvents} WHERE org_id = ${busy} AND actor_email = 'user7@example.test' ORDER BY created_at DESC, id DESC LIMIT 51`, 'idx_audit_events_org_actor_created'],
      [sql`SELECT id FROM ${auditEvents} WHERE org_id = ${busy} AND action = 'api_token.revoke' ORDER BY created_at DESC, id DESC LIMIT 51`, 'idx_audit_events_org_action_created'],
      // The shape of the ON DELETE SET NULL trigger's query.
      [sql`UPDATE ${warehouseQueryLog} SET user_id = NULL WHERE ${crypto.randomUUID()}::uuid = user_id`, 'idx_warehouse_query_log_user'],
      [sql`UPDATE ${warehouseQueryLog} SET acting_user_id = NULL WHERE ${crypto.randomUUID()}::uuid = acting_user_id`, 'idx_warehouse_query_log_acting_user'],
    ];
    for (const [query, index] of cases) {
      const explained = await plan(query);
      console.log(explained);
      expect(explained).toContain(index);
      expect(explained).not.toMatch(/Seq Scan|\bSort\b/);
    }
  });

  it('deletes 12k expired rows in batches, only past the cutoff and only in the org', async () => {
    const execute = vi.spyOn(db, 'execute');
    const result = await purgeOrg(a, new Date());
    const deletes = execute.mock.results.length;
    execute.mockRestore();

    expect(result).toEqual({ orgId: a, queryHistoryDeleted: 12_000, auditLogDeleted: 30, evalRunsDeleted: 0, evalSessionsDeleted: 0 });
    // The run starts' and Slack event claims' prunes, 5,000 + 5,000 + 2,000 for the query history, the daily totals' prune, one short batch each for the audit log, eval sessions and eval runs.
    expect(PURGE_BATCH_SIZE).toBe(5_000);
    expect(deletes).toBe(9);
    expect(await count(warehouseQueryLog, a)).toBe(50);
    expect(await count(warehouseQueryLog, busy)).toBe(200_000);

    // The 5 fresh events plus the purge's own record, which it never deletes.
    const left = await db.select({ action: auditEvents.action, actor: auditEvents.actorEmail, metadata: auditEvents.metadata }).from(auditEvents).where(eq(auditEvents.orgId, a));
    expect(left).toHaveLength(6);
    expect(left.find((e) => e.action === 'retention.purge')).toMatchObject({
      actor: RETENTION_PURGE_ACTOR,
      metadata: { queryHistoryDeleted: 12_000, auditLogDeleted: 30, evalRunsDeleted: 0, queryHistoryDays: 30, auditLogDays: 90 },
    });
    expect((await purgeOrg(a, new Date())).queryHistoryDeleted).toBe(0);
  });

  // The pack sync reads the pin recorded for the latest version, however old it is.
  it("keeps the eval pin recorded for the org's latest config version past the cutoff, and only that one", async () => {
    const o = await org();
    retention.set(o, { queryHistoryDays: 30, auditLogDays: 90 });
    const version = async (orgId = o) =>
      ((await db.execute(sql`
        INSERT INTO ${orgConfigVersions} (org_id, version) SELECT ${orgId}::uuid, coalesce(max(version), 0) + 1 FROM ${orgConfigVersions}
        RETURNING version`)).rows[0] as { version: number }).version;
    const pin = (v: number) =>
      db.insert(auditEvents).values({ orgId: o, actorEmail: 'bootstrap:pack', action: 'org_config.evals_pin', target: 'finance', metadata: { pinnedFrom: v - 1, version: v }, createdAt: new Date(Date.now() - 91 * 86_400_000) });
    const pinned = async () =>
      (await db.select({ metadata: auditEvents.metadata }).from(auditEvents).where(sql`${auditEvents.orgId} = ${o} AND ${auditEvents.action} = 'org_config.evals_pin'`)).map((r) => r.metadata);

    const v1 = await version();
    await pin(v1);
    // Another org's later version doesn't make this one's pin stale.
    await version(await org());
    await purgeOrg(o, new Date());
    expect(await pinned()).toEqual([{ pinnedFrom: v1 - 1, version: v1 }]);

    const v2 = await version();
    await pin(v2);
    await seedAudit(o, 2, 91);
    expect((await purgeOrg(o, new Date())).auditLogDeleted).toBe(3);
    expect(await pinned()).toEqual([{ pinnedFrom: v2 - 1, version: v2 }]);
  });

});
