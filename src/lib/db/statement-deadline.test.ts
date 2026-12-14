import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginWithTimeoutSql, boundByStatementDeadline, statementDeadline, StatementDeadlineError, withStatementDeadline } from './statement-deadline';

/** A pool whose own query() and checked-out client record what they are sent. */
function fakePool(fail?: (text: string) => boolean) {
  const sent: Array<{ text: string; values?: unknown }> = [];
  const own: unknown[][] = [];
  const release = vi.fn();
  const client = {
    query: vi.fn(async (config: unknown, values?: unknown) => {
      const text = typeof config === 'string' ? config : (config as { text: string }).text;
      sent.push(values === undefined ? { text } : { text, values });
      if (fail?.(text)) throw Object.assign(new Error(`failed: ${text}`), { code: '57014' });
      return { rows: [text] };
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
    release,
  };
  let checkout: () => Promise<typeof client> = async () => client;
  const pool = {
    query: (...args: unknown[]) => (own.push(args), Promise.resolve({ rows: ['own'] })),
    connect: () => checkout(),
  } as unknown as pg.Pool;
  boundByStatementDeadline(pool);
  return { pool, sent, own, release, setCheckout: (fn: () => Promise<typeof client>) => (checkout = fn), client };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('withStatementDeadline', () => {
  it('sets a deadline for the scope only; nested, the earlier one holds', async () => {
    expect(statementDeadline()).toBeUndefined();
    const now = Date.now();
    const inner = await withStatementDeadline(1_000, () => withStatementDeadline(60_000, () => statementDeadline()));
    expect(inner! - now).toBeGreaterThanOrEqual(1_000);
    expect(inner! - now).toBeLessThan(1_100);
    expect(statementDeadline()).toBeUndefined();
  });
});

describe('boundByStatementDeadline', () => {
  it("outside a scope, is the pool's own query, untouched", async () => {
    const { pool, sent, own } = fakePool();
    expect(await pool.query('SELECT 1', [2])).toEqual({ rows: ['own'] });
    expect(own).toEqual([['SELECT 1', [2], undefined]]);
    expect(sent).toEqual([]);
  });

  it('in a scope, runs the statement in a transaction whose statement_timeout is the time left', async () => {
    const { pool, sent, own, release } = fakePool();
    const result = await withStatementDeadline(10_000, () => pool.query({ text: 'SELECT $1', rowMode: 'array' } as never, [1]));
    expect(result).toEqual({ rows: ['SELECT $1'] });
    expect(own).toEqual([]);
    const [begin, ...rest] = sent;
    const ms = Number(/'statement_timeout', '(\d+)'/.exec(begin.text)?.[1]);
    expect(ms).toBeGreaterThan(9_900);
    expect(ms).toBeLessThanOrEqual(10_000);
    expect(begin.text).toBe(beginWithTimeoutSql(ms));
    expect(rest).toEqual([{ text: 'SELECT $1', values: [1] }, { text: 'COMMIT' }]);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('sends nothing, and checks nothing out, once the deadline has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { pool, sent, own } = fakePool();
    const late = withStatementDeadline(100, async () => {
      vi.advanceTimersByTime(100);
      return pool.query('SELECT 1');
    });
    await expect(late).rejects.toBeInstanceOf(StatementDeadlineError);
    expect(sent).toEqual([]);
    expect(own).toEqual([]);
  });

  it('gives back unused a client checked out after the deadline (a full pool)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { pool, sent, release, setCheckout, client } = fakePool();
    setCheckout(async () => {
      vi.advanceTimersByTime(500);
      return client;
    });
    await expect(withStatementDeadline(500, () => pool.query('SELECT 1'))).rejects.toBeInstanceOf(StatementDeadlineError);
    expect(sent).toEqual([]);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('rolls a cancelled statement back and pools its client again', async () => {
    const { pool, sent, release } = fakePool((text) => text === 'SELECT pg_sleep(30)');
    await expect(withStatementDeadline(1_000, () => pool.query('SELECT pg_sleep(30)'))).rejects.toMatchObject({ code: '57014' });
    expect(sent.map((s) => s.text).slice(1)).toEqual(['SELECT pg_sleep(30)', 'ROLLBACK']);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it('discards a client whose ROLLBACK fails too', async () => {
    const { pool, release } = fakePool((text) => text === 'SELECT 1' || text === 'ROLLBACK');
    const err = await withStatementDeadline(1_000, () => pool.query('SELECT 1')).catch((e: unknown) => e);
    expect(release).toHaveBeenCalledWith(err);
  });

  it('answers a callback, and passes streams and cursors through to the pool', async () => {
    const { pool, own } = fakePool();
    const answer = await withStatementDeadline(1_000, () => new Promise((resolve) => pool.query('SELECT 1', (err: Error | undefined, r: unknown) => resolve([err, r]))));
    expect(answer).toEqual([undefined, { rows: ['SELECT 1'] }]);
    const cursor = { submit: () => {} };
    await withStatementDeadline(1_000, () => pool.query(cursor as never));
    expect(own).toEqual([[cursor, undefined, undefined]]);
  });

  it('never sends a statement_timeout of 0, which would mean none', () => {
    expect(() => beginWithTimeoutSql(0)).toThrow('Not a statement timeout');
    expect(() => beginWithTimeoutSql(1.5)).toThrow('Not a statement timeout');
  });
});
