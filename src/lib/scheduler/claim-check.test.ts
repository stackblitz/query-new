import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { CHECK_FIELDS } from './check-config';
import { buildClaimStatements, claimCheck, ClaimRejected, dueChecksQuery } from './claim-check';

/**
 * The claim's SQL, rendered by Drizzle's dialect: check #1's claim also claims
 * the job row on the same `next_run_at` guard a pod that predates checks uses,
 * so the two compete for one row and a slot fires once.
 */

const dialect = new PgDialect();
const render = (stmts: SQL[]) => stmts.map((s) => dialect.sqlToQuery(s));
const CHECK = '11111111-1111-4111-8111-111111111111';
const JOB = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const NEXT = new Date('2026-11-24T10:00:00.000Z');
const args = (position: number, mode: 'scheduled' | 'manual' | 'refused') => ({ checkId: CHECK, jobId: JOB, orgId: ORG, position, nextRunAt: NEXT, mode });

describe('buildClaimStatements', () => {
  it('position 0 claims the job row first', () => {
    const [job, check] = render(buildClaimStatements(args(0, 'scheduled')));
    expect(job.sql).toContain('UPDATE app.scheduled_queries');
    expect(job.sql).toContain('next_run_at <= NOW()');
    expect(job.sql).toContain('org_id = $');
    expect(check.sql).toContain('UPDATE app.scheduled_query_checks');
    expect(job.params[0]).toEqual(NEXT);
    expect(check.params[0]).toEqual(job.params[0]);
  });

  it('position 1 claims only the check', () => {
    const stmts = render(buildClaimStatements(args(1, 'scheduled')));
    expect(stmts).toHaveLength(1);
    expect(stmts[0].sql).toContain('UPDATE app.scheduled_query_checks');
  });

  it.each(['scheduled', 'manual', 'refused'] as const)('claims the job row at position 0 in %s mode too', (mode) => {
    // reconcileChecks copies the job onto check #1: a claim that skipped the job would be undone.
    expect(render(buildClaimStatements(args(0, mode))).map((s) => s.sql.match(/UPDATE app\.\w+/)?.[0])).toEqual([
      'UPDATE app.scheduled_queries',
      'UPDATE app.scheduled_query_checks',
    ]);
  });

  describe('claim guards', () => {
    it.each([0, 1])('scheduled (position %i)', (position) => {
      const stmts = render(buildClaimStatements(args(position, 'scheduled')));
      const check = stmts.at(-1)!;
      for (const guard of ['q.is_active', 'c.deleted_at IS NULL', 'c.next_run_at <= NOW()', 'q.org_id = $']) {
        expect(check.sql).toContain(guard);
      }
      expect(check.sql).toContain('last_run_at = NOW()');
      if (position === 0) expect(stmts[0].sql).toMatch(/AND is_active AND next_run_at <= NOW\(\)/);
      for (const s of stmts) expect(s.sql).toContain('RETURNING');
    });

    it.each([0, 1])('manual (position %i)', (position) => {
      const stmts = render(buildClaimStatements(args(position, 'manual')));
      for (const s of stmts) {
        expect(s.sql).not.toMatch(/next_run_at\s*=/);
        expect(s.sql).not.toContain('next_run_at <= NOW()');
        expect(s.sql).not.toContain('q.is_active');
        expect(s.sql).toContain('last_run_at = NOW()');
        expect(s.sql).toContain('org_id = $');
        expect(s.sql).toContain('RETURNING');
      }
      if (position === 0) {
        expect(stmts[0].sql).not.toContain('is_active');
        expect(stmts[0].sql).toContain("last_run_at <= NOW() - INTERVAL '1 minute'");
      }
      expect(stmts.at(-1)!.sql).toContain('c.deleted_at IS NULL');
      expect(stmts.at(-1)!.sql).toContain("c.last_run_at <= NOW() - INTERVAL '1 minute'");
    });

    it.each([0, 1])('refused (position %i)', (position) => {
      const stmts = render(buildClaimStatements(args(position, 'refused')));
      for (const s of stmts) {
        expect(s.sql).toMatch(/next_run_at = \$/);
        expect(s.sql).not.toContain('last_run_at');
        expect(s.sql).toContain('next_run_at <= NOW()');
        expect(s.sql).toContain('RETURNING');
      }
    });

    it.each(['scheduled', 'manual', 'refused'] as const)('ids appear only in params (%s)', (mode) => {
      for (const s of render(buildClaimStatements(args(0, mode)))) {
        for (const id of [CHECK, JOB, ORG]) expect(s.sql).not.toContain(id);
      }
    });
  });
});

/** A fake tx: each statement's rendered SQL and params; `reply` answers a statement with its rows. */
function fakeTx(reply: (sql: string) => Record<string, unknown>[]) {
  const log: { sql: string; params: unknown[] }[] = [];
  return {
    log,
    tx: {
      execute: async (q: SQL) => {
        const { sql, params } = dialect.sqlToQuery(q);
        log.push({ sql, params });
        const rows = reply(sql);
        return { rows, rowCount: rows.length };
      },
    },
  };
}

const replies = (over: { check?: Record<string, unknown>[]; job?: Record<string, unknown>[]; jobClaim?: Record<string, unknown>[]; checkClaim?: Record<string, unknown>[]; position?: number } = {}) =>
  (sql: string) => {
    if (sql.includes('SELECT c.scheduled_query_id')) return over.check ?? [{ scheduled_query_id: JOB }];
    if (sql.includes('FOR NO KEY UPDATE')) return over.job ?? [{ id: JOB }];
    if (sql.includes('SELECT position')) return [{ position: over.position ?? 0, cron_expression: '0 9 * * *', timezone: 'UTC' }];
    if (sql.startsWith('UPDATE app.scheduled_queries')) return over.jobClaim ?? [{ id: JOB }];
    if (sql.startsWith('UPDATE app.scheduled_query_checks')) return over.checkClaim ?? [{ id: CHECK }];
    throw new Error(`unexpected statement: ${sql}`);
  };

describe('claimCheck', () => {
  it('locks the job before re-reading the check', async () => {
    const { tx, log } = fakeTx(replies());
    expect(await claimCheck(tx, { checkId: CHECK, orgId: ORG, mode: 'scheduled' })).toEqual({ jobId: JOB, position: 0 });
    const lock = log.findIndex((s) => s.sql.includes('FOR NO KEY UPDATE'));
    const reread = log.findIndex((s) => s.sql.includes('SELECT position'));
    expect(lock).toBeGreaterThan(-1);
    expect(reread).toBeGreaterThan(lock);
    expect(log[lock].sql).toContain('org_id = $');
    expect(log[lock].params).toEqual([JOB, ORG]);
    expect(log).toHaveLength(5);
  });

  it('job claim 0 rows → ClaimRejected, no check update', async () => {
    const { tx, log } = fakeTx(replies({ jobClaim: [] }));
    await expect(claimCheck(tx, { checkId: CHECK, orgId: ORG, mode: 'scheduled' })).rejects.toBeInstanceOf(ClaimRejected);
    expect(log.some((s) => s.sql.startsWith('UPDATE app.scheduled_query_checks'))).toBe(false);
  });

  it('check claim 0 rows → ClaimRejected', async () => {
    const { tx } = fakeTx(replies({ checkClaim: [] }));
    await expect(claimCheck(tx, { checkId: CHECK, orgId: ORG, mode: 'scheduled' })).rejects.toBeInstanceOf(ClaimRejected);
  });

  it('missing check → ClaimRejected', async () => {
    const { tx, log } = fakeTx(replies({ check: [] }));
    await expect(claimCheck(tx, { checkId: CHECK, orgId: ORG, mode: 'scheduled' })).rejects.toBeInstanceOf(ClaimRejected);
    expect(log).toHaveLength(1);
  });

  it("job in another org → ClaimRejected, nothing written", async () => {
    const { tx, log } = fakeTx(replies({ job: [] }));
    await expect(claimCheck(tx, { checkId: CHECK, orgId: ORG, mode: 'manual' })).rejects.toBeInstanceOf(ClaimRejected);
    expect(log.some((s) => s.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('a check at position 1 claims only itself', async () => {
    const { tx, log } = fakeTx(replies({ position: 1 }));
    expect(await claimCheck(tx, { checkId: CHECK, orgId: ORG, mode: 'scheduled' })).toEqual({ jobId: JOB, position: 1 });
    expect(log.some((s) => s.sql.startsWith('UPDATE app.scheduled_queries'))).toBe(false);
  });
});

describe('dueChecksQuery', () => {
  it('selects due live checks of active jobs, with their org and owner', () => {
    const { sql } = dueChecksQuery().toSQL();
    expect(sql).toContain('"scheduled_queries"."is_active"');
    expect(sql).toContain('"scheduled_queries"."user_id"');
    expect(sql).toContain('"deleted_at" is null');
    expect(sql).toContain('"scheduled_queries"."org_id"');
    expect(sql).toContain('order by row_number() over (partition by "app"."scheduled_queries"."org_id" order by');
    expect(sql).toContain('"scheduled_query_checks"."next_run_at"');
  });
});

describe('backfill covers every mirrored column', () => {
  it('lists each CHECK_FIELDS column plus next_run_at and last_run_at', () => {
    const file = readFileSync(path.resolve(__dirname, '../../../drizzle/0114_backfill_scheduled_query_checks.sql'), 'utf8');
    const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    for (const col of [...CHECK_FIELDS.map(snake), 'next_run_at', 'last_run_at']) expect(file).toMatch(new RegExp(`\\bq\\.${col}\\b`));
  });
});
