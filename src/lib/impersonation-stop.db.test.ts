import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The impersonation stop lookup against a real, migrated Postgres:
 * an org that ran many impersonations has many stop rows, and the lookup reads
 * the one its startId names through idx_audit_events_stop_start_id_col (on the
 * generated stop_start_id column), not every stop the org wrote.
 * Under enforced RLS: rls-enforce.test.ts. The unit suite has no database, so this runs only with
 * IMPERSONATION_STOP_DB_TESTS=1 and DATABASE_URL.
 */

describe.runIf(process.env.IMPERSONATION_STOP_DB_TESTS === '1')('impersonation stop lookup against Postgres', async () => {
  const { eq, sql } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { auditEvents, organizations } = await import('@/lib/db/schema');
  const { impersonationStopped, stopRowQuery } = await import('./impersonation-stop');
  const { recordImpersonationStop } = await import('@/lib/auth/revoked-tokens');
  const { revokedTokens } = await import('@/lib/db/schema');

  const STOPS = 500;
  const run = crypto.randomUUID().slice(0, 8);
  const startIds = Array.from({ length: STOPS }, () => crypto.randomUUID());
  let org = '';
  // An Exit whose stop row failed to write.
  const rowless = crypto.randomUUID();
  const token = (startId: string) => ({ target: 'member@acme.com', actor: 'admin@acme.com', orgId: org, sid: 'sid-1', startId, exp: Math.floor(Date.now() / 1000) + 600 });

  beforeAll(async () => {
    const [o] = await db.insert(organizations).values({ slug: `stop-lookup-${run}`, name: 'Stop lookup' }).returning({ id: organizations.id });
    org = o.id;
    // One start and one stop per impersonation the org ran.
    await db.insert(auditEvents).values(
      startIds.flatMap((startId) => [
        { orgId: org, actorEmail: 'admin@acme.com', action: 'impersonation.start', target: 'member@acme.com', metadata: { startId } },
        { orgId: org, actorEmail: 'admin@acme.com', action: 'impersonation.stop', target: 'member@acme.com', metadata: { startId } },
      ]),
    );
    await db.execute(sql`ANALYZE ${auditEvents}`);
  }, 60_000);

  afterAll(async () => {
    await db.delete(revokedTokens).where(eq(revokedTokens.tokenId, rowless));
    if (!org) return;
    await db.delete(auditEvents).where(eq(auditEvents.orgId, org));
    await db.delete(organizations).where(eq(organizations.id, org));
  });

  it('finds a stop by its startId, and none for a start not stopped', async () => {
    expect(await impersonationStopped(token(startIds[STOPS - 1]))).toBe(true);
    expect(await impersonationStopped(token(crypto.randomUUID()))).toBe(false);
    // A start row carries the same startId, but only a stop row fills stop_start_id.
    const live = crypto.randomUUID();
    await db.insert(auditEvents).values({ orgId: org, actorEmail: 'admin@acme.com', action: 'impersonation.start', target: 'member@acme.com', metadata: { startId: live } });
    expect(await impersonationStopped(token(live))).toBe(false);
  });

  it('finds a stop Exit recorded without its audit row, what streams and a copied cookie ask', async () => {
    expect(await impersonationStopped(token(rowless))).toBe(false);
    await recordImpersonationStop(rowless, Math.floor(Date.now() / 1000) + 600);
    expect(await impersonationStopped(token(rowless))).toBe(true);
    // Only that start: another one in the org is still live.
    expect(await impersonationStopped(token(crypto.randomUUID()))).toBe(false);
  });

  it('reads it through idx_audit_events_stop_start_id_col, not the org\'s every stop row', async () => {
    // Sequential scans priced out, as retention-purge.db.test.ts does: the
    // cheapest index is then chosen, and org_action would read all STOPS rows.
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const res = await tx.execute(sql`EXPLAIN ${stopRowQuery(token(startIds[0]))}`);
      return (res.rows as { 'QUERY PLAN': string }[]).map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/(Index (Only )?Scan using|Bitmap Index Scan on) idx_audit_events_stop_start_id_col\b/);
    expect(plan).toMatch(/Index Cond: \(stop_start_id = /);
  });

  it('uses it from a generic plan too, whose parameters are unknown at planning', async () => {
    // A generic plan can't see bound values: the index's WHERE stop_start_id IS
    // NOT NULL must follow from stop_start_id = $n alone.
    const { sql: text, params } = stopRowQuery(token(startIds[0])).toSQL();
    const literal = (v: unknown) => (typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
    const name = `dat_1839_${run}`;
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
      await tx.execute(sql.raw(`PREPARE ${name} AS ${text}`));
      const res = await tx.execute(sql.raw(`EXPLAIN EXECUTE ${name}(${params.map(literal).join(', ')})`));
      await tx.execute(sql.raw(`DEALLOCATE ${name}`));
      return (res.rows as { 'QUERY PLAN': string }[]).map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toMatch(/\$\d/); // generic: parameters left unbound
    expect(plan).toMatch(/(Index (Only )?Scan using|Bitmap Index Scan on) idx_audit_events_stop_start_id_col\b/);
  });
});
