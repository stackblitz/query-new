import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * withStatementDeadline against a real Postgres, through the app's
 * own pool: a timed-out stream access recheck has the server cancel the
 * statement it gave up on, so its connection goes back to the pool instead of
 * waiting out the pool's 60 s statement_timeout. Runs only with
 * STATEMENT_DEADLINE_DB_TESTS=1 and DATABASE_URL (a migrated database; nothing is written).
 */

// pg names every connection of this worker so (PGAPPNAME): other DB test files' backends can wait on the same lock.
const APP_NAME = `statement-deadline-${randomUUID().slice(0, 8)}`;

describe.runIf(process.env.STATEMENT_DEADLINE_DB_TESTS === '1')('statement deadline against Postgres', async () => {
  process.env.PGAPPNAME = APP_NAME;
  const { getPool } = await import('./index');
  const { resolveDbConnectionConfig } = await import('./connection-config');
  const { boundByStatementDeadline, withStatementDeadline, StatementDeadlineError } = await import('./statement-deadline');
  const { withTimeout } = await import('@/lib/with-timeout');
  const { loadPaperAccess } = await import('@/lib/paper/access');
  const { getSessionAccess } = await import('@/lib/sessions/access');
  const { streamAccessHolds } = await import('@/lib/orgs/stream-access');

  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client(resolveDbConnectionConfig());
    await admin.connect();
  });

  afterAll(async () => {
    await admin?.end();
    await getPool().end();
    globalThis._pgPool = undefined;
  });

  /** This file's backends other than admin's waiting on a lock: the app pool's statements stuck behind the test's lock. */
  const lockWaiters = async () =>
    Number(
      (
        await admin.query(
          `SELECT count(*) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
          [APP_NAME],
        )
      ).rows[0].count,
    );

  it("gives a timed-out recheck's connection back: the server cancels the statement it was waiting on", async () => {
    const pool = getPool();
    // A recheck's paper read hangs, as behind a migration's lock.
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE app.papers IN ACCESS EXCLUSIVE MODE');
    try {
      const startedAt = Date.now();
      // As the paper stream's recheck runs it: withTimeout stops waiting, the deadline cancels.
      const recheck = withTimeout(
        withStatementDeadline(500, () => loadPaperAccess(randomUUID(), { id: randomUUID() }, randomUUID())),
        500,
      );
      await expect(recheck).rejects.toThrow('timed out after 500ms');
      // Cancelled by the server a moment later, not 60 s later: no backend waits on the lock, and the pool holds its connections idle.
      await expect.poll(lockWaiters, { timeout: 2_000, interval: 50 }).toBe(0);
      await expect.poll(() => pool.totalCount - pool.idleCount, { timeout: 2_000, interval: 50 }).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it("gives a timed-out notifications stream recheck's connection back", async () => {
    const pool = getPool();
    // The recheck's first read, whether the stream's sign-in has signed out, hangs.
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE app.revoked_tokens IN ACCESS EXCLUSIVE MODE');
    try {
      const startedAt = Date.now();
      // As the notifications stream's recheck runs it.
      const user = { id: randomUUID(), email: `dat-1896-${randomUUID().slice(0, 8)}@example.com`, authSessionId: randomUUID() };
      const recheck = withTimeout(withStatementDeadline(500, () => streamAccessHolds(user, randomUUID())), 500);
      await expect(recheck).rejects.toThrow('timed out after 500ms');
      await expect.poll(lockWaiters, { timeout: 2_000, interval: 50 }).toBe(0);
      await expect.poll(() => pool.totalCount - pool.idleCount, { timeout: 2_000, interval: 50 }).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  // As the session stream's and run events stream's rechecks run theirs: each one's first read hangs.
  it.each<[string, string, () => Promise<unknown>]>([
    ["the session stream's session check", 'app.sessions', () => getSessionAccess(randomUUID(), randomUUID(), randomUUID())],
    [
      "the run events stream's sign-out check",
      'app.revoked_tokens',
      () => streamAccessHolds({ id: randomUUID(), email: 'u@example.com', authSessionId: randomUUID() }, randomUUID()),
    ],
  ])("gives %s's connection back when it times out", async (_name, table, check) => {
    const pool = getPool();
    await admin.query('BEGIN');
    await admin.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    try {
      const startedAt = Date.now();
      await expect(withTimeout(withStatementDeadline(500, check), 500)).rejects.toThrow('timed out after 500ms');
      await expect.poll(lockWaiters, { timeout: 2_000, interval: 50 }).toBe(0);
      await expect.poll(() => pool.totalCount - pool.idleCount, { timeout: 2_000, interval: 50 }).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  describe('on a pool of one connection', () => {
    let pool: pg.Pool;
    beforeAll(() => {
      pool = boundByStatementDeadline(new pg.Pool({ ...resolveDbConnectionConfig(), max: 1, statement_timeout: 60_000 }));
    });
    afterAll(async () => {
      await pool.end();
    });

    it('cancels a statement at the deadline, pools its connection again, and leaves its statement_timeout as it was', async () => {
      const { rows: before } = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const startedAt = Date.now();
      const err = await withStatementDeadline(300, () => pool.query('SELECT pg_sleep(30)')).catch((e: unknown) => e);
      expect((err as { code?: string }).code).toBe('57014');
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      // The same connection, rolled back and pooled: not a reconnect.
      const { rows } = await pool.query<{ pid: number; timeout: string }>(`SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout`);
      expect(rows).toEqual([{ pid: before[0].pid, timeout: '1min' }]);
    });

    it('runs what fits the deadline, and sends nothing once it has passed', async () => {
      expect((await withStatementDeadline(5_000, () => pool.query('SELECT $1::int AS n', [7]))).rows).toEqual([{ n: 7 }]);
      const late = withStatementDeadline(50, async () => {
        await new Promise((r) => setTimeout(r, 100));
        return pool.query('SELECT 1');
      });
      await expect(late).rejects.toBeInstanceOf(StatementDeadlineError);
    });

    it('a checkout that waited on a full pool past the deadline goes back unused', async () => {
      const held = await pool.connect();
      const waiting = withStatementDeadline(100, () => pool.query('SELECT 1'));
      await new Promise((r) => setTimeout(r, 200));
      held.release();
      await expect(waiting).rejects.toBeInstanceOf(StatementDeadlineError);
      expect((await pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
      expect(pool.totalCount).toBe(1);
    });
  });
});
