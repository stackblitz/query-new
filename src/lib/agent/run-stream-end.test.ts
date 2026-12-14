import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * endRunStream's statement: `error` then `done` at the run's next
 * seqs, NOTIFYed in the same statement, and nothing when the run already has a
 * `done`. Run against Postgres in run-cancel.db.test.ts.
 */

const executed: SQL[] = [];
const rows = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock('@/lib/db', () => ({
  db: {
    execute: async (query: SQL) => {
      executed.push(query);
      return { rows: rows.current };
    },
  },
}));

const { endRunStream } = await import('./run-stream-end');
const dialect = new PgDialect();

beforeEach(() => {
  executed.length = 0;
});

describe('endRunStream', () => {
  it('writes error then done once, guarded by an existing done, and notifies both channels', async () => {
    rows.current = [{}, {}];
    expect(await endRunStream('r1', 's1', 'Run was cancelled')).toBe(true);

    expect(executed).toHaveLength(1);
    const { sql, params } = dialect.sqlToQuery(executed[0]);
    expect(sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM app.run_events WHERE run_id = $");
    expect(sql).toContain("type = 'done'");
    expect(sql).toContain("pg_notify('run_events'");
    expect(sql).toContain("pg_notify('session_events'");
    expect(params).toEqual(expect.arrayContaining([
      JSON.stringify({ type: 'error', error: 'Run was cancelled' }),
      JSON.stringify({ type: 'done', content: 's1' }),
    ]));
  });

  it('says so when nothing was written (a done was already there)', async () => {
    rows.current = [];
    expect(await endRunStream('r1', 's1', 'Run was cancelled')).toBe(false);
  });
});
