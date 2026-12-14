import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * The retention purge over a fake DB: each DELETE is rendered, and the fake
 * "deletes" up to its LIMIT from the queued backlog of the table and org its
 * SQL and params name, counting only rows older than its cutoff.
 */

const { currentOrg } = await import('@/lib/db/org-context');
const dialect = new PgDialect();
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-13T12:00:00.000Z');

const fake = vi.hoisted(() => ({
  orgs: [] as string[],
  // created_at of the rows each table holds per org.
  rows: { warehouse_query_log: new Map<string, Date[]>(), audit_events: new Map<string, Date[]>(), eval_runs: new Map<string, Date[]>() },
  // How many eval sessions each org has due.
  evalSessions: new Map<string, number>(),
  deletes: [] as { table: string; sql: string; params: unknown[]; scope: unknown }[],
  listScope: undefined as unknown,
  failOrg: null as string | null,
  // Fail the nth DELETE (1-based) on this table.
  failAt: null as { table: string; n: number } | null,
}));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: async () => {
        fake.listScope = currentOrg();
        return fake.orgs.map((id) => ({ id }));
      },
    }),
    execute: async (query: SQL) => {
      const { sql, params } = dialect.sqlToQuery(query);
      const table = sql.match(/DELETE FROM "app"\."(\w+)"/)?.[1] as keyof typeof fake.rows | 'warehouse_query_daily_usage' | 'run_starts' | 'slack_event_claims' | 'sessions';
      fake.deletes.push({ table, sql, params, scope: currentOrg() });
      // The audit log's batch has the kept pin's two params before its LIMIT.
      const [orgId, cutoff] = params as [string, string];
      const limit = params[table === 'audit_events' ? 4 : 2] as number;
      if (orgId === fake.failOrg) throw new Error('connection reset');
      if (fake.failAt?.table === table && fake.deletes.filter((d) => d.table === table).length === fake.failAt.n) throw new Error('statement timeout');
      if (table === 'warehouse_query_daily_usage' || table === 'run_starts' || table === 'slack_event_claims') return { rowCount: 0, rows: [] };
      if (table === 'sessions') {
        const due = fake.evalSessions.get(orgId) ?? 0;
        const n = Math.min(due, params.at(-1) as number);
        fake.evalSessions.set(orgId, due - n);
        return { rowCount: n, rows: [] };
      }
      const rows = fake.rows[table].get(orgId) ?? [];
      const expired = rows.filter((d) => d < new Date(cutoff)).sort((a, b) => a.getTime() - b.getTime()).slice(0, limit);
      fake.rows[table].set(orgId, rows.filter((d) => !expired.includes(d)));
      // The query history's batch is a WITH … SELECT count(*) AS deleted: one row.
      return table === 'warehouse_query_log' ? { rowCount: 1, rows: [{ deleted: expired.length }] } : { rowCount: expired.length, rows: [] };
    },
  },
}));
const audit = vi.hoisted(() => ({ recordAuditEvent: vi.fn(async (_e: unknown) => {}) }));
vi.mock('@/lib/audit', () => audit);
const retention = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (orgId: string, name: string) => {
    expect(name).toBe('retention');
    const value = retention.get(orgId);
    if (value instanceof Error) throw value;
    return value;
  },
}));

const { EVAL_SESSION_PURGE_BATCH_SIZE, PURGE_BATCH_SIZE, PURGE_MAX_BATCHES, RETENTION_PURGE_ACTOR, purgeOrg, retentionCutoff, runRetentionPurge } = await import('./retention-purge');
const { OrgConfigError } = await import('@/lib/org-config/loader');

/** `n` rows `days` days old (each a millisecond apart, so they are distinct). */
const aged = (n: number, days: number) => Array.from({ length: n }, (_, i) => new Date(NOW.getTime() - days * DAY - i));

function seed(table: keyof typeof fake.rows, orgId: string, ...groups: Date[][]) {
  fake.rows[table].set(orgId, groups.flat());
}

beforeEach(() => {
  fake.orgs = [];
  fake.rows.warehouse_query_log.clear();
  fake.rows.audit_events.clear();
  fake.rows.eval_runs.clear();
  fake.evalSessions.clear();
  fake.deletes = [];
  fake.failOrg = null;
  fake.failAt = null;
  retention.clear();
  audit.recordAuditEvent.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('retentionCutoff', () => {
  it('is `days` back, never later than the minimum', () => {
    expect(retentionCutoff(90, 7, NOW)).toEqual(new Date(NOW.getTime() - 90 * DAY));
    expect(retentionCutoff(1, 7, NOW)).toEqual(new Date(NOW.getTime() - 7 * DAY));
  });
});

describe('purgeOrg', () => {
  it('deletes only rows past the defaults (90 / 400 days) with nothing saved', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 91), aged(2, 89));
    seed('audit_events', 'org-a', aged(4, 401), aged(1, 399));
    expect(await purgeOrg('org-a', NOW)).toEqual({ orgId: 'org-a', queryHistoryDeleted: 3, auditLogDeleted: 4, evalRunsDeleted: 0, evalSessionsDeleted: 0 });
    expect(fake.rows.warehouse_query_log.get('org-a')).toHaveLength(2);
    expect(fake.rows.audit_events.get('org-a')).toHaveLength(1);
  });

  it("uses the org's setting, and only that org's rows", async () => {
    retention.set('org-a', { queryHistoryDays: 30, auditLogDays: 120 });
    seed('warehouse_query_log', 'org-a', aged(5, 31), aged(1, 29));
    seed('warehouse_query_log', 'org-b', aged(7, 31));
    seed('audit_events', 'org-a', aged(2, 121), aged(1, 119));
    await purgeOrg('org-a', NOW);
    expect(fake.rows.warehouse_query_log.get('org-a')).toHaveLength(1);
    expect(fake.rows.warehouse_query_log.get('org-b')).toHaveLength(7);
    expect(fake.rows.audit_events.get('org-a')).toHaveLength(1);
    for (const d of fake.deletes) {
      expect(d.params[0]).toBe('org-a');
      if (d.table === 'warehouse_query_daily_usage' || d.table === 'run_starts' || d.table === 'slack_event_claims' || d.table === 'sessions') continue;
      // Picked by the (org_id, created_at, id) index, deleted by ctid. The audit log keeps the latest config version's eval pin.
      const audit = d.table === 'audit_events';
      const kept = audit ? String.raw` AND \("app"\."audit_events"\."action" <> \$3 OR "app"\."audit_events"\."metadata"->>'version' IS DISTINCT FROM \(\s*SELECT max\("app"\."org_config_versions"\."version"\)::text FROM "app"\."org_config_versions" WHERE "app"\."org_config_versions"\."org_id" = \$4\)\)` : '';
      expect(d.sql).toMatch(
        new RegExp(String.raw`WHERE ctid = ANY\(ARRAY\(\s*SELECT ctid FROM "app"\."\w+"\s*WHERE "app"\."\w+"\."org_id" = \$1 AND "app"\."\w+"\."created_at" < \$2::timestamptz${kept}\s*ORDER BY "app"\."\w+"\."created_at"\s*LIMIT [$]${audit ? 5 : 3}`),
      );
      if (audit) expect(d.params.slice(2, 4)).toEqual(['org_config.evals_pin', 'org-a']);
    }
    expect(fake.deletes.find((d) => d.table === 'warehouse_query_log')?.params[1]).toBe(new Date(NOW.getTime() - 30 * DAY).toISOString());
  });

  // The monthly warehouse budget still counts purged queries.
  it('adds each query history batch to the daily totals in its own statement, and keeps the totals for two months', async () => {
    seed('warehouse_query_log', 'org-a', aged(2, 91));
    seed('audit_events', 'org-a', aged(1, 401));
    await purgeOrg('org-a', NOW);
    expect(fake.deletes.map((d) => d.table)).toEqual(['run_starts', 'slack_event_claims', 'warehouse_query_log', 'warehouse_query_daily_usage', 'audit_events', 'sessions', 'eval_runs']);
    const [, , batch, totals, auditBatch] = fake.deletes;
    expect(batch.sql).toMatch(/^\s*WITH deleted AS \(\s*DELETE FROM "app"."warehouse_query_log"[\s\S]*RETURNING created_at, duration_ms, error_code, connection_id, bytes_processed\)/);
    expect(batch.sql).toContain(`INSERT INTO "app"."warehouse_query_daily_usage" AS u (org_id, day, connection_id, query_count, duration_ms, bytes_processed)`);
    // Per connection: W.12's usage per connection still counts a purged day.
    expect(batch.sql).toMatch(/GROUP BY 2, 3\s+[\s\S]*ORDER BY 2, 3/);
    expect(batch.sql).toContain("(created_at AT TIME ZONE 'UTC')::date, coalesce(connection_id, '')");
    expect(batch.sql).toContain("error_code NOT IN ('refused', $5)");
    expect(batch.sql).toMatch(/ON CONFLICT \(org_id, day, connection_id\) DO UPDATE\s+SET query_count = u.query_count \+ excluded.query_count, duration_ms = u.duration_ms \+ excluded.duration_ms,/);
    // Bytes summed as reported; a total stays null only while neither side reported any.
    expect(batch.sql).toContain('sum(duration_ms), sum(bytes_processed)');
    expect(batch.sql).toContain('bytes_processed = coalesce(u.bytes_processed + excluded.bytes_processed, u.bytes_processed, excluded.bytes_processed)');
    expect(batch.params).toEqual(['org-a', expect.any(String), PURGE_BATCH_SIZE, 'org-a', 'refused-by-limit']);
    // NOW is 2026-11-13: October and November stay.
    expect(totals.params).toEqual(['org-a', '2026-10-01']);
    expect(auditBatch.sql).not.toContain('warehouse_query_daily_usage');
  });

  it('deletes in batches, stopping at the first short one', async () => {
    seed('warehouse_query_log', 'org-a', aged(2 * PURGE_BATCH_SIZE + 3, 100));
    const result = await purgeOrg('org-a', NOW);
    expect(result.queryHistoryDeleted).toBe(2 * PURGE_BATCH_SIZE + 3);
    const batches = fake.deletes.filter((d) => d.table === 'warehouse_query_log');
    expect(batches.map((d) => d.params[2])).toEqual([PURGE_BATCH_SIZE, PURGE_BATCH_SIZE, PURGE_BATCH_SIZE]);
    // Exactly a batch left: one more, empty, DELETE confirms it's done.
    fake.deletes = [];
    seed('warehouse_query_log', 'org-a', aged(PURGE_BATCH_SIZE, 100));
    await purgeOrg('org-a', NOW);
    expect(fake.deletes.filter((d) => d.table === 'warehouse_query_log')).toHaveLength(2);
  });

  it('never purges inside the minimum retention', async () => {
    // Below the schema's bounds (a hand-edited row): clamped to 7 / 90 days.
    retention.set('org-a', { queryHistoryDays: 1, auditLogDays: 1 });
    seed('warehouse_query_log', 'org-a', aged(2, 6), aged(1, 8));
    seed('audit_events', 'org-a', aged(2, 89), aged(1, 91));
    expect(await purgeOrg('org-a', NOW)).toMatchObject({ queryHistoryDeleted: 1, auditLogDeleted: 1 });

  });

  it('skips an org whose stored section is invalid, rather than purging at the defaults', async () => {
    retention.set('org-b', new OrgConfigError([{ file: 'org.yaml', path: 'retention.auditLogDays', message: 'Too big' }]));
    seed('warehouse_query_log', 'org-b', aged(2, 500));
    seed('audit_events', 'org-b', aged(2, 500));
    expect(await purgeOrg('org-b', NOW)).toEqual({ orgId: 'org-b', queryHistoryDeleted: 0, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0, skipped: true });
    // Only the run starts and Slack event claims, which the setting doesn't govern.
    expect(fake.deletes.map((d) => d.table)).toEqual(['run_starts', 'slack_event_claims']);
    expect(fake.rows.audit_events.get('org-b')).toHaveLength(2);
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/org org-b: skipped, its stored retention section is invalid/));
  });

  it('records one audit event with the counts when it deleted something, none otherwise', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 91));
    seed('audit_events', 'org-a', aged(2, 401));
    await purgeOrg('org-a', NOW);
    expect(audit.recordAuditEvent).toHaveBeenCalledExactlyOnceWith({
      orgId: 'org-a',
      actorEmail: RETENTION_PURGE_ACTOR,
      action: 'retention.purge',
      metadata: expect.objectContaining({ queryHistoryDeleted: 3, auditLogDeleted: 2, queryHistoryDays: 90, auditLogDays: 400 }),
    });
    expect(console.log).toHaveBeenCalledWith('[retention] org org-a: deleted 3 query history row(s), 2 audit event(s), 0 eval run(s), 0 eval session(s)');

    audit.recordAuditEvent.mockReset();
    await purgeOrg('org-a', NOW);
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });

  // The hourly run count reads the last hour of them.
  it("deletes eval runs past the org's query history retention, and records them", async () => {
    retention.set('org-a', { queryHistoryDays: 30, auditLogDays: 400 });
    seed('eval_runs', 'org-a', aged(2, 31), aged(1, 29));
    expect(await purgeOrg('org-a', NOW)).toEqual({ orgId: 'org-a', queryHistoryDeleted: 0, auditLogDeleted: 0, evalRunsDeleted: 2, evalSessionsDeleted: 0 });
    expect(fake.rows.eval_runs.get('org-a')).toHaveLength(1);
    expect(fake.deletes.find((d) => d.table === 'eval_runs')?.params[1]).toBe(new Date(NOW.getTime() - 30 * DAY).toISOString());
    expect(audit.recordAuditEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ metadata: expect.objectContaining({ evalRunsDeleted: 2 }) }));
  });

  it('deletes the eval sessions due, in batches, before their eval runs, at the same cutoff', async () => {
    retention.set('org-a', { queryHistoryDays: 30, auditLogDays: 400 });
    fake.evalSessions.set('org-a', EVAL_SESSION_PURGE_BATCH_SIZE + 3);
    seed('eval_runs', 'org-a', aged(1, 31));
    expect(await purgeOrg('org-a', NOW)).toMatchObject({ evalRunsDeleted: 1, evalSessionsDeleted: EVAL_SESSION_PURGE_BATCH_SIZE + 3 });
    expect(fake.deletes.map((d) => d.table).slice(-3)).toEqual(['sessions', 'sessions', 'eval_runs']);
    const [batch] = fake.deletes.filter((d) => d.table === 'sessions');
    expect(batch.params[0]).toBe('org-a');
    expect(batch.params).toContain(new Date(NOW.getTime() - 30 * DAY).toISOString());
    expect(batch.params.at(-1)).toBe(EVAL_SESSION_PURGE_BATCH_SIZE);
    // Only sessions whose every run is an eval run.
    expect(batch.sql).toMatch(/NOT EXISTS \(SELECT 1 FROM "app"."runs" r WHERE r.session_id = s.id AND r.surface <> 'eval'\)/);
    expect(audit.recordAuditEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ metadata: expect.objectContaining({ evalSessionsDeleted: EVAL_SESSION_PURGE_BATCH_SIZE + 3 }) }));
  });

  it('leaves the eval runs for the next pass when it stops with eval sessions left', async () => {
    fake.evalSessions.set('org-a', PURGE_MAX_BATCHES * EVAL_SESSION_PURGE_BATCH_SIZE + 1);
    seed('eval_runs', 'org-a', aged(1, 91));
    expect(await purgeOrg('org-a', NOW)).toMatchObject({ evalRunsDeleted: 0, evalSessionsDeleted: PURGE_MAX_BATCHES * EVAL_SESSION_PURGE_BATCH_SIZE });
    expect(fake.deletes.some((d) => d.table === 'eval_runs')).toBe(false);
    expect(await purgeOrg('org-a', NOW)).toMatchObject({ evalRunsDeleted: 1, evalSessionsDeleted: 1 });
  });

  it('deletes the run starts older than a day, whatever the setting', async () => {
    retention.set('org-a', { queryHistoryDays: 400, auditLogDays: 400 });
    await purgeOrg('org-a', NOW);
    const [prune] = fake.deletes;
    expect(prune.sql).toMatch(/DELETE FROM "app"."run_starts"\s+WHERE "app"."run_starts"."org_id" = \$1 AND "app"."run_starts"."started_at" < \$2::timestamptz/);
    expect(prune.params).toEqual(['org-a', new Date(NOW.getTime() - DAY).toISOString()]);
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });

  // A claim only has to outlast Slack's retries and the five-minute replay window.
  it('deletes the Slack event claims older than a day, whatever the setting', async () => {
    retention.set('org-a', { queryHistoryDays: 400, auditLogDays: 400 });
    await purgeOrg('org-a', NOW);
    const prune = fake.deletes.find((d) => d.table === 'slack_event_claims')!;
    expect(prune.sql).toMatch(/DELETE FROM "app"."slack_event_claims"\s+WHERE "app"."slack_event_claims"."org_id" = \$1 AND "app"."slack_event_claims"."claimed_at" < \$2::timestamptz/);
    expect(prune.params).toEqual(['org-a', new Date(NOW.getTime() - DAY).toISOString()]);
  });
});

describe('purgeOrg when something fails', () => {
  it('records the batches committed before a later batch failed, with the failed table', async () => {
    seed('warehouse_query_log', 'org-a', aged(2 * PURGE_BATCH_SIZE + 1, 100));
    fake.failAt = { table: 'warehouse_query_log', n: 3 };
    await expect(purgeOrg('org-a', NOW)).rejects.toThrow('statement timeout');
    expect(audit.recordAuditEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'retention.purge',
      metadata: expect.objectContaining({ queryHistoryDeleted: 2 * PURGE_BATCH_SIZE, auditLogDeleted: 0, error: true, failedTable: 'warehouse_query_log' }),
    }));
  });

  it('records the query history count when the audit log purge fails', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 100));
    seed('audit_events', 'org-a', aged(2, 401));
    fake.failAt = { table: 'audit_events', n: 1 };
    await expect(purgeOrg('org-a', NOW)).rejects.toThrow('statement timeout');
    expect(vi.mocked(audit.recordAuditEvent).mock.calls[0][0]).toMatchObject({
      metadata: { queryHistoryDeleted: 3, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0, error: true, failedTable: 'audit_events' },
    });
  });

  it('stops before the audit log and records the query history count when pruning the daily totals fails', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 100));
    seed('audit_events', 'org-a', aged(2, 401));
    fake.failAt = { table: 'warehouse_query_daily_usage', n: 1 };
    await expect(purgeOrg('org-a', NOW)).rejects.toThrow('statement timeout');
    expect(fake.rows.audit_events.get('org-a')).toHaveLength(2);
    expect(vi.mocked(audit.recordAuditEvent).mock.calls[0][0]).toMatchObject({
      metadata: { queryHistoryDeleted: 3, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0, error: true, failedTable: 'warehouse_query_daily_usage' },
    });
  });

  it('keeps the eval runs, and records the failed table, when deleting their sessions fails', async () => {
    fake.evalSessions.set('org-a', 2);
    seed('eval_runs', 'org-a', aged(1, 91));
    seed('audit_events', 'org-a', aged(1, 401));
    fake.failAt = { table: 'sessions', n: 1 };
    await expect(purgeOrg('org-a', NOW)).rejects.toThrow('statement timeout');
    expect(fake.rows.eval_runs.get('org-a')).toHaveLength(1);
    expect(vi.mocked(audit.recordAuditEvent).mock.calls[0][0]).toMatchObject({ metadata: { auditLogDeleted: 1, evalRunsDeleted: 0, evalSessionsDeleted: 0, error: true, failedTable: 'sessions' } });
  });

  it('purges the query history and audit log when pruning the run starts fails, logging it', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 100));
    seed('audit_events', 'org-a', aged(2, 401));
    fake.failAt = { table: 'run_starts', n: 1 };
    expect(await purgeOrg('org-a', NOW)).toEqual({ orgId: 'org-a', queryHistoryDeleted: 3, auditLogDeleted: 2, evalRunsDeleted: 0, evalSessionsDeleted: 0 });
    expect(console.error).toHaveBeenCalledWith('[retention] org org-a: could not prune run_starts:', expect.any(Error));
  });

  it('purges the query history and audit log when pruning the Slack event claims fails, logging it', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 100));
    seed('audit_events', 'org-a', aged(2, 401));
    fake.failAt = { table: 'slack_event_claims', n: 1 };
    expect(await purgeOrg('org-a', NOW)).toEqual({ orgId: 'org-a', queryHistoryDeleted: 3, auditLogDeleted: 2, evalRunsDeleted: 0, evalSessionsDeleted: 0 });
    expect(console.error).toHaveBeenCalledWith('[retention] org org-a: could not prune slack_event_claims:', expect.any(Error));
  });

  it('records nothing when it failed before deleting anything', async () => {
    seed('warehouse_query_log', 'org-a', aged(3, 100));
    fake.failAt = { table: 'warehouse_query_log', n: 1 };
    await expect(purgeOrg('org-a', NOW)).rejects.toThrow('statement timeout');
    expect(audit.recordAuditEvent).not.toHaveBeenCalled();
  });

  it('keeps purging when the audit write fails, logging the counts as an error', async () => {
    fake.orgs = ['org-a', 'org-b'];
    seed('warehouse_query_log', 'org-a', aged(3, 100));
    seed('warehouse_query_log', 'org-b', aged(4, 100));
    audit.recordAuditEvent.mockRejectedValue(Object.assign(new Error('insert failed: $1 = secret'), { cause: { code: '53300' } }));
    expect(await runRetentionPurge(NOW)).toEqual([
      { orgId: 'org-a', queryHistoryDeleted: 3, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0 },
      { orgId: 'org-b', queryHistoryDeleted: 4, auditLogDeleted: 0, evalRunsDeleted: 0, evalSessionsDeleted: 0 },
    ]);
    expect(fake.rows.warehouse_query_log.get('org-b')).toHaveLength(0);
    expect(console.error).toHaveBeenCalledWith('[retention] org org-a: deleted 3 query history row(s), 0 audit event(s), 0 eval run(s), 0 eval session(s) but could not record the retention.purge audit event (53300); this log line is the only record');
  });
});

describe('runRetentionPurge', () => {
  it('lists the orgs across orgs and purges each in its own org scope (DB_RLS)', async () => {
    fake.orgs = ['org-a', 'org-b'];
    for (const org of fake.orgs) seed('warehouse_query_log', org, aged(1, 91));
    await runRetentionPurge(NOW);
    expect(fake.listScope).toEqual({ crossOrg: 'retention purge: lists every org' });
    // Run starts, Slack event claims, query history, daily totals, audit log, eval sessions, eval runs.
    expect(fake.deletes.map((d) => [d.params[0], d.scope])).toEqual([
      ...Array.from({ length: 7 }, () => ['org-a', { orgId: 'org-a' }]),
      ...Array.from({ length: 7 }, () => ['org-b', { orgId: 'org-b' }]),
    ]);
  });

  it('purges every org, and still rejects after the others when one fails', async () => {
    fake.orgs = ['org-a', 'org-b', 'org-c'];
    for (const org of fake.orgs) seed('warehouse_query_log', org, aged(1, 91));
    fake.failOrg = 'org-b';
    await expect(runRetentionPurge(NOW)).rejects.toThrow('connection reset');
    expect(fake.rows.warehouse_query_log.get('org-a')).toHaveLength(0);
    expect(fake.rows.warehouse_query_log.get('org-c')).toHaveLength(0);
    fake.failOrg = null;
    expect(await runRetentionPurge(NOW)).toHaveLength(3);
  });
});
