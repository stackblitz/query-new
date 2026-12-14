import { AsyncResource } from 'node:async_hooks';
import pg from 'pg';
import { currentOrg, type OrgSetting } from './org-context';

// DB_RLS=enforce: every query through the pool runs in a
// transaction that carries the org of its scope (src/lib/db/org-context.ts), so
// the policies of drizzle/0075_rls_policies.sql apply when RLS is enabled.
// Today that is only in the RLS test suite; DB_RLS=off, the default, never
// builds this pool (src/lib/db/index.ts).
//
// The org is set with set_config(..., true), SET LOCAL's function form: it ends
// with the transaction, so it can't leak to the next checkout of a pooled
// connection, nor to another client behind a transaction-mode pooler.
//   - BEGIN (drizzle's db.transaction, raw clients): the setting rides in the
//     same round trip, `BEGIN; SELECT set_config(...)`.
//   - A statement outside a transaction: wrapped in its own,
//     `BEGIN; set_config` / statement / `COMMIT`: two round trips more.
//   - Inside a transaction whose scope changed (a runCrossOrg inside
//     db.transaction): set again before the statement.
//   - No scope at all: sent as is. With RLS on, the policies then show no
//     org's rows, which is the point: an unscoped query fails closed.
// The scope is read when a query is called, in the caller's async context,
// and each client runs its queries one at a time, so concurrent calls on one
// client (Promise.all over a transaction, a raw pool.connect() client) can't
// run under each other's setting. pool.query checks out with await and passes
// that scope along explicitly, and connect(callback) runs the callback in the
// caller's context: a waiting checkout is handed its client from whichever
// context released it, which must not lend it its scope. Streams and cursors
// (Submittables) are passed through unscoped.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEGIN = /^\s*(begin|start\s+transaction)\b/i;
const END = /^\s*(commit|end|abort|rollback)\b(?!\s+((work|transaction)\s+)?(to|prepared)\b)/i;
const ROLLBACK_TO = /^\s*rollback\s+((work|transaction)\s+)?to\b/i;
/** state.applied when the setting in force is unknown: never equals a settingKey, so the next statement sets it again. */
const UNKNOWN = '?';

/** One SELECT that sets both settings, so a change of scope inside a transaction clears the other one. */
export function orgSettingSql(setting: OrgSetting): string {
  let orgId = '';
  if (setting && 'orgId' in setting) {
    // Inlined, not a parameter, so it can share BEGIN's simple-protocol round trip.
    if (!UUID.test(setting.orgId)) throw new Error(`[db] Not an org id: ${JSON.stringify(setting.orgId)}`);
    orgId = setting.orgId.toLowerCase();
  }
  const bypass = setting && 'crossOrg' in setting ? 'on' : '';
  return `SELECT set_config('app.org_id', '${orgId}', true), set_config('app.org_bypass', '${bypass}', true)`;
}

function settingKey(setting: OrgSetting): string {
  if (!setting) return '';
  return 'orgId' in setting ? `org:${setting.orgId}` : 'cross-org';
}

interface ScopedState {
  inTransaction: boolean;
  /** settingKey of what the open transaction was last scoped to, or UNKNOWN. */
  applied: string;
  /** The tail of this client's queries, run one at a time. */
  queue: Promise<unknown>;
}

const STATE = Symbol('rlsScopedClient');
/** A scoped client's query with the scope given, not read from the context: for pool.query. */
const QUERY_IN_SCOPE = Symbol('rlsQueryInScope');

type Queryable = { query: (...args: never[]) => unknown };
type AnyQuery = (config: unknown, values?: unknown, callback?: unknown) => Promise<unknown>;
type Callback = (err: Error | undefined, result?: unknown) => void;
type ScopedQuery = (config: unknown, values: unknown, setting: OrgSetting) => Promise<unknown>;

const firstResult = (result: unknown) => (Array.isArray(result) ? result[0] : result);

/**
 * Patch a client's query() to scope each transaction to the current org. Called
 * on every checkout; a pooled client is patched once and its transaction state
 * reset each time.
 */
export function scopeClient<C extends Queryable>(client: C): C {
  const patched = client as C & { [STATE]?: ScopedState; [QUERY_IN_SCOPE]?: ScopedQuery };
  if (patched[STATE]) {
    patched[STATE].inTransaction = false;
    patched[STATE].applied = '';
    return client;
  }
  const state: ScopedState = { inTransaction: false, applied: '', queue: Promise.resolve() };
  patched[STATE] = state;
  const original = (client.query as unknown as AnyQuery).bind(client);

  async function run(config: unknown, values: unknown, setting: OrgSetting): Promise<unknown> {
    const text = typeof config === 'string' ? config : (config as { text?: unknown } | null)?.text;
    const key = settingKey(setting);
    if (typeof text !== 'string') return original(config, values);

    if (BEGIN.test(text)) {
      // A BEGIN's result carries nothing, so its config (drizzle's type parsers) can be dropped
      // to send it as one simple-protocol string with the setting; not a prepared or parameterised one.
      const named = typeof config === 'object' && Boolean((config as { name?: unknown }).name);
      const noValues = values === undefined || (Array.isArray(values) && values.length === 0);
      let result: unknown;
      if (!setting) result = await original(config, values);
      else if (!named && noValues) result = firstResult(await original(`${text}; ${orgSettingSql(setting)}`));
      else {
        result = await original(config, values);
        await original(orgSettingSql(setting));
      }
      state.inTransaction = true;
      state.applied = key;
      return result;
    }

    if (END.test(text)) {
      // Cleared only once it has ended: a COMMIT or ROLLBACK that rejects (pg's
      // query_timeout, say) may leave the transaction and its org open on a usable
      // connection, which the release guard must then destroy, not pool.
      const result = await original(config, values);
      state.inTransaction = false;
      state.applied = '';
      return result;
    }

    if (state.inTransaction) {
      if (ROLLBACK_TO.test(text)) {
        // Undoes any set_config since the savepoint, so which setting is in force is no longer known.
        try {
          return await original(config, values);
        } finally {
          state.applied = UNKNOWN;
        }
      }
      if (key !== state.applied) {
        await original(orgSettingSql(setting));
        state.applied = key;
      }
      return original(config, values);
    }

    if (!setting) return original(config, values);
    // In a transaction from before its BEGIN until its COMMIT or ROLLBACK has
    // succeeded, as the END branch: when both reject (pg's query_timeout, say),
    // or the set_config fails after the BEGIN, the client is left inside it and
    // the release guard must destroy it, not pool it.
    state.inTransaction = true;
    state.applied = key;
    const ended = () => {
      state.inTransaction = false;
      state.applied = '';
    };
    try {
      await original(`BEGIN; ${orgSettingSql(setting)}`);
      const result = await original(config, values);
      await original('COMMIT');
      ended();
      return result;
    } catch (err) {
      await original('ROLLBACK').then(ended, () => {});
      throw err;
    }
  }

  /** Queue a query behind the client's earlier ones, with the scope it was called in. */
  function enqueue(config: unknown, values: unknown, setting: OrgSetting): Promise<unknown> {
    const result = state.queue.then(() => run(config, values, setting));
    state.queue = result.catch(() => {});
    return result;
  }
  patched[QUERY_IN_SCOPE] = enqueue;

  (patched as { query: unknown }).query = function query(config: unknown, values?: unknown, callback?: unknown) {
    if (typeof (config as { submit?: unknown } | null)?.submit === 'function') return original(config, values, callback);
    if (typeof values === 'function') {
      callback = values;
      values = undefined;
    }
    const promise = enqueue(config, values, currentOrg());
    if (typeof callback !== 'function') return promise;
    promise.then(
      (result) => (callback as Callback)(undefined, result),
      (err: Error) => (callback as Callback)(err),
    );
    return undefined;
  };
  return client;
}

type ConnectCallback = (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void;

/**
 * Make releasing a client that is still inside a transaction destroy it rather
 * than pool it: the open transaction, and the org set on it, would otherwise
 * carry over to the next checkout, whose statements would run in it. pg-pool
 * sets release anew on each checkout, so this wraps it each time.
 */
function destroyIfInTransaction(client: pg.PoolClient): pg.PoolClient {
  const release = client.release;
  const state = (client as pg.PoolClient & { [STATE]?: ScopedState })[STATE];
  client.release = (err?: Error | boolean) =>
    release(err || (state?.inTransaction ? new Error('[db] Client released inside a transaction: destroyed, not pooled') : undefined));
  return client;
}

const checkedOut = (client: pg.PoolClient) => destroyIfInTransaction(scopeClient(client));

/** The app pool under DB_RLS=enforce: every checkout's queries are scoped by scopeClient. */
export class RlsPool extends pg.Pool {
  // Not pg-pool's query(): it runs the client's query from a connect callback,
  // in the context of whoever released the client. The scope is read here, at
  // the call, and passed along. Releases as pg-pool does: with the error, so a
  // client that failed is discarded.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(config: any, values?: any, callback?: any): any {
    if (typeof config?.submit === 'function') return super.query(config, values, callback);
    if (typeof values === 'function') {
      callback = values;
      values = undefined;
    }
    const setting = currentOrg();
    const promise = (async () => {
      const client = await this.connect();
      // As pg-pool's query(): a checked-out client has no idle error listener, so
      // without this a connection dropped mid-statement would throw in the
      // process instead of rejecting this query (which pg also rejects).
      const onError = () => {};
      client.once('error', onError);
      try {
        const result = await (client as unknown as { [QUERY_IN_SCOPE]: ScopedQuery })[QUERY_IN_SCOPE](config, values, setting);
        client.removeListener('error', onError);
        client.release();
        return result;
      } catch (err) {
        client.removeListener('error', onError);
        client.release(err as Error);
        throw err;
      }
    })();
    if (typeof callback !== 'function') return promise;
    promise.then(
      (result) => (callback as Callback)(undefined, result),
      (err: Error) => (callback as Callback)(err),
    );
    return undefined;
  }

  connect(): Promise<pg.PoolClient>;
  connect(callback: ConnectCallback): void;
  connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    if (!callback) return super.connect().then(checkedOut);
    const inCaller = AsyncResource.bind(callback);
    super.connect((err, client, done) => {
      if (!client) return inCaller(err, client, done);
      const scoped = checkedOut(client);
      inCaller(err, scoped, (release) => scoped.release(release as Error | boolean | undefined));
    });
  }
}
