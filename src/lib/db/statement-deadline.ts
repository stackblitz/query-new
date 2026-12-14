import { AsyncLocalStorage } from 'node:async_hooks';
import type pg from 'pg';

// A stream's access recheck (src/app/api/papers/[id]/stream) stops waiting
// after its timeout, but withTimeout cancels nothing: the query it gave up on
// kept its pool connection until the pool's own 60 s statement_timeout, and
// rechecks hung across many streams could drain the pool. Inside
// withStatementDeadline, every statement sent through the app pool's query()
// carries a transaction-local statement_timeout of the time left, so the server
// cancels it at the deadline and the connection goes back to the pool; once the
// deadline has passed, nothing more is sent. A connection checked out after it
// (a full pool) goes back at once, unused.
//
// Only pool.query(), which every statement outside a transaction goes through
// (drizzle's db.select, db.execute, ...). A transaction opened in the scope
// (db.transaction, pool.connect) is not bounded: nothing a recheck asks opens
// one. A load a cache shares between callers (the org config's in-flight read)
// that starts in the scope is bounded with it: a caller joining it gets its
// error, as it would any error of that load.

const storage = new AsyncLocalStorage<number>();

/** A statement withStatementDeadline didn't send: its deadline had passed. */
export class StatementDeadlineError extends Error {
  constructor() {
    super('statement deadline passed');
    this.name = 'StatementDeadlineError';
  }
}

/**
 * Whether err is a statement the deadline ended: one it didn't send, or one the
 * server cancelled (57014, query_canceled; drizzle wraps the driver's error as
 * its `cause`). A recheck that hit it hung until its deadline.
 */
export function isStatementDeadlineError(err: unknown): boolean {
  for (let e = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e instanceof StatementDeadlineError || (e as { code?: unknown }).code === '57014') return true;
  }
  return false;
}

/**
 * Run fn with every statement it sends through the app pool cancelled by the
 * server once `ms` have passed. Nested, the earlier deadline holds.
 */
export function withStatementDeadline<T>(ms: number, fn: () => T | PromiseLike<T>): Promise<T> {
  const outer = storage.getStore();
  const deadline = Math.min(Date.now() + ms, outer ?? Infinity);
  // Awaited inside the scope, as org-context's runIn: a drizzle query builder only executes when awaited.
  return storage.run(deadline, async () => await fn());
}

/** The deadline of the scope this runs in, as epoch ms; undefined outside one. */
export function statementDeadline(): number | undefined {
  return storage.getStore();
}

/**
 * BEGIN and the statement_timeout, in one simple-protocol round trip; under
 * DB_RLS=enforce the scoped client adds the org setting to it (rls.ts). The
 * setting ends with the transaction, so it can't outlive it on a pooled connection.
 */
export function beginWithTimeoutSql(ms: number): string {
  // Inlined, not a parameter, to share BEGIN's round trip. 0 would mean no timeout.
  if (!Number.isInteger(ms) || ms < 1) throw new Error(`[db] Not a statement timeout: ${ms}`);
  return `BEGIN; SELECT set_config('statement_timeout', '${ms}', true)`;
}

type Callback = (err: Error | undefined, result?: unknown) => void;

/**
 * Make `pool.query` honour withStatementDeadline. Outside a scope, and for
 * streams and cursors (Submittables), it is the pool's own query, untouched.
 */
export function boundByStatementDeadline<P extends pg.Pool>(pool: P): P {
  const original = pool.query as unknown as (config: unknown, values?: unknown, callback?: unknown) => unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (pool as { query: unknown }).query = function query(config: any, values?: any, callback?: any): any {
    // Read at the call, in the caller's context, as RlsPool reads the org.
    const deadline = storage.getStore();
    if (deadline === undefined || typeof config?.submit === 'function') return original.call(pool, config, values, callback);
    if (typeof values === 'function') {
      callback = values;
      values = undefined;
    }
    const promise = queryBefore(pool, deadline, config, values);
    if (typeof callback !== 'function') return promise;
    promise.then(
      (result) => (callback as Callback)(undefined, result),
      (err: Error) => (callback as Callback)(err),
    );
    return undefined;
  };
  return pool;
}

async function queryBefore(pool: pg.Pool, deadline: number, config: unknown, values: unknown): Promise<unknown> {
  if (deadline <= Date.now()) throw new StatementDeadlineError();
  const client = await pool.connect();
  // As pg-pool's query(): a checked-out client has no idle error listener, so
  // without this a connection dropped mid-statement would throw in the process.
  const onError = () => {};
  client.once('error', onError);
  const release = (err?: Error) => {
    client.removeListener('error', onError);
    client.release(err);
  };
  // The checkout may have waited on a full pool past the deadline.
  const left = Math.ceil(deadline - Date.now());
  if (left < 1) {
    release();
    throw new StatementDeadlineError();
  }
  try {
    await client.query(beginWithTimeoutSql(left));
    const result = await client.query(config as string, values as unknown[]);
    await client.query('COMMIT');
    release();
    return result;
  } catch (err) {
    // A cancelled statement (57014) leaves the transaction aborted, not the
    // connection broken: rolled back, it is pooled again, so a hung database
    // isn't also sent a reconnect per recheck. One whose ROLLBACK fails is
    // discarded, as pg-pool's query() discards any client that failed.
    const rolledBack = await client.query('ROLLBACK').then(
      () => true,
      () => false,
    );
    release(rolledBack ? undefined : (err as Error));
    throw err;
  }
}
