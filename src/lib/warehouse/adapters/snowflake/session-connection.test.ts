import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type snowflake from 'snowflake-sdk';
import type { DecryptedCredentials } from '@/types';
import { POOLED_LOGIN_TIMEOUT_MS, QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { QueryTimeoutError } from '@/lib/warehouse/errors';

let connectionCount = 0;
const createConnection = vi.fn(
  async (_creds: DecryptedCredentials, _options?: Partial<snowflake.ConnectionOptions>): Promise<object> => ({ id: ++connectionCount }),
);
const destroyConnection = vi.fn(async () => {});
vi.mock('./connection', () => ({ createConnection, destroyConnection }));
vi.mock('@/lib/agent/run-cleanup', () => ({ cleanupStaleRuns: async () => {} }));

const { closeAllConnections, getConnectionStats, getOrCreateConnection, retireConnection, startConnectionCleanup, stopConnectionCleanup } = await import('./session-connection');

const OLD: DecryptedCredentials = { account: 'acme', username: 'SVC', token: 'old-token' };
const NEW: DecryptedCredentials = { ...OLD, token: 'new-token' };
const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  createConnection.mockClear();
  destroyConnection.mockClear();
  startConnectionCleanup();
});

afterEach(async () => {
  stopConnectionCleanup();
  vi.useRealTimers();
  await closeAllConnections();
});

describe('getOrCreateConnection after a credential change', () => {
  it('keeps the replaced connection open for a grace period, then closes it', async () => {
    const old = await getOrCreateConnection('owner-1-default', OLD);
    const replacement = await getOrCreateConnection('owner-1-default', NEW);
    expect(replacement).not.toBe(old);
    expect(await getOrCreateConnection('owner-1-default', NEW)).toBe(replacement);

    // A run that resolved the old connection at start may use it until it is
    // aborted at MAX_RUNTIME_MS (an hour).
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(destroyConnection).not.toHaveBeenCalledWith(old);

    // Swept by the first cleanup tick at least an hour and one tick after retirement.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(destroyConnection).toHaveBeenCalledWith(old);

    // Closed once. (The idle replacement is closed by the 30-minute idle sweep.)
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(vi.mocked(destroyConnection).mock.calls.filter((call: unknown[]) => call[0] === old)).toHaveLength(1);
  });

  it('a login started with the old credentials and finishing last is retired, not dropped', async () => {
    let finishOld!: () => void;
    createConnection.mockImplementationOnce(
      (creds) => new Promise((resolve) => (finishOld = () => resolve({ id: ++connectionCount, token: creds.token } as never))),
    );
    const slow = getOrCreateConnection('conn-1', OLD);
    const fast = await getOrCreateConnection('conn-1', NEW);
    finishOld();
    const old = await slow;
    expect(old).not.toBe(fast);
    // The newer login stays the cached one.
    expect(await getOrCreateConnection('conn-1', NEW)).toBe(fast);
    expect(createConnection).toHaveBeenCalledTimes(2);
    await closeAllConnections();
    expect(destroyConnection).toHaveBeenCalledWith(old);
    expect(destroyConnection).toHaveBeenCalledWith(fast);
  });

  it('closes retired connections on shutdown', async () => {
    const old = await getOrCreateConnection('owner-1-default', OLD);
    const replacement = await getOrCreateConnection('owner-1-default', NEW);
    await closeAllConnections();
    expect(destroyConnection).toHaveBeenCalledWith(old);
    expect(destroyConnection).toHaveBeenCalledWith(replacement);
  });
});

describe('getOrCreateConnection with concurrent callers', () => {
  it('shares one login between callers of the same key and credentials', async () => {
    const [a, b] = await Promise.all([getOrCreateConnection('conn-1', OLD), getOrCreateConnection('conn-1', OLD)]);
    expect(b).toBe(a);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it('lets a failed login be retried', async () => {
    createConnection.mockRejectedValueOnce(new Error('login failed'));
    await expect(getOrCreateConnection('conn-1', OLD)).rejects.toThrow('login failed');
    await expect(getOrCreateConnection('conn-1', OLD)).resolves.toBeDefined();
    expect(createConnection).toHaveBeenCalledTimes(2);
  });
});

/** A login that answers when `finish` or `fail` is called. */
function pendingLogin() {
  const login: { finish: () => object; fail: (error: Error) => void } = { finish: () => ({}), fail: () => {} };
  createConnection.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        login.finish = () => {
          const connection = { id: ++connectionCount };
          resolve(connection);
          return connection;
        };
        login.fail = reject;
      }),
  );
  return login;
}

describe('getOrCreateConnection with a login that does not answer', () => {
  it('fails every caller sharing the login at the login timeout', async () => {
    const login = pendingLogin();
    let settled = false;
    const callers = Promise.allSettled([getOrCreateConnection('conn-1', OLD), getOrCreateConnection('conn-1', OLD)]).finally(() => {
      settled = true;
    });
    // No SDK `timeout`: it would apply to every statement on the connection.
    expect(createConnection).toHaveBeenCalledExactlyOnceWith(OLD);

    await vi.advanceTimersByTimeAsync(POOLED_LOGIN_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const results = await callers;
    expect(results.map((r) => r.status === 'rejected' && (r.reason as Error).message)).toEqual([
      'Failed to connect to Snowflake: no answer within 30s',
      'Failed to connect to Snowflake: no answer within 30s',
    ]);
    expect(getConnectionStats().sessionIds).toEqual([]);
    login.fail(new Error('login failed'));
  });

  it('starts no second login while the first goes on; later callers wait on it, and get it when it lands', async () => {
    const login = pendingLogin();
    const first = getOrCreateConnection('conn-1', OLD).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(POOLED_LOGIN_TIMEOUT_MS);
    expect(await first).toBe('Failed to connect to Snowflake: no answer within 30s');

    // Each later caller gets its own 30s on the same login.
    for (let i = 0; i < 5; i++) {
      const later = getOrCreateConnection('conn-1', OLD).catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(POOLED_LOGIN_TIMEOUT_MS);
      expect(await later).toBe('Failed to connect to Snowflake: no answer within 30s');
    }
    const waiting = getOrCreateConnection('conn-1', OLD);
    await vi.advanceTimersByTimeAsync(POOLED_LOGIN_TIMEOUT_MS - 1);
    const landed = login.finish();
    expect(await waiting).toBe(landed);
    expect(createConnection).toHaveBeenCalledTimes(1);

    // Cached like any login, not closed.
    expect(await getOrCreateConnection('conn-1', OLD)).toBe(landed);
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(destroyConnection).not.toHaveBeenCalled();
  });

  it('logs in again once a login every caller gave up on fails', async () => {
    const login = pendingLogin();
    const first = getOrCreateConnection('conn-1', OLD).catch(() => 'timed out');
    await vi.advanceTimersByTimeAsync(POOLED_LOGIN_TIMEOUT_MS);
    expect(await first).toBe('timed out');
    login.fail(new Error('Failed to connect to Snowflake: Network error'));
    await vi.advanceTimersByTimeAsync(0);

    await expect(getOrCreateConnection('conn-1', OLD)).resolves.toBeDefined();
    expect(createConnection).toHaveBeenCalledTimes(2);
  });

  it('ends before the shortest query deadline its callers run under', () => {
    expect(POOLED_LOGIN_TIMEOUT_MS).toBeLessThan(Math.min(...Object.values(QUERY_DEADLINES_MS)));
  });
});

// A caller stops waiting on the login at its own deadline or signal, not only after POOLED_LOGIN_TIMEOUT_MS.
describe("getOrCreateConnection under the caller's deadline", () => {
  it('stops waiting at once when the caller is stopped; the login goes on, and a later caller gets it', async () => {
    const login = pendingLogin();
    const run = new AbortController();
    const stopped = getOrCreateConnection('conn-1', OLD, { timeoutMs: QUERY_DEADLINES_MS['agent-run'], signal: run.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    run.abort();
    const error = await stopped;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'aborted' });

    // The login wasn't the stopped caller's alone: the next caller waits on the same one.
    const waiting = getOrCreateConnection('conn-1', OLD);
    const landed = login.finish();
    expect(await waiting).toBe(landed);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it("fails at the caller's deadline when that ends before the login timeout, as its query would", async () => {
    const login = pendingLogin();
    let settled = false;
    const waiting = getOrCreateConnection('conn-1', OLD, { timeoutMs: 5_000 })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await waiting;
    expect(error).toBeInstanceOf(QueryTimeoutError);
    expect(error).toMatchObject({ reason: 'timeout', message: 'Query timed out after 5s' });
    login.fail(new Error('login failed'));
  });

  it('keeps the login timeout for a deadline longer than it', async () => {
    const login = pendingLogin();
    const waiting = getOrCreateConnection('conn-1', OLD, { timeoutMs: QUERY_DEADLINES_MS.download }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(POOLED_LOGIN_TIMEOUT_MS);
    expect(await waiting).toBe('Failed to connect to Snowflake: no answer within 30s');
    login.fail(new Error('login failed'));
  });

  it('starts no login for a caller stopped already', async () => {
    const run = new AbortController();
    run.abort();
    await expect(getOrCreateConnection('conn-1', OLD, { signal: run.signal })).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(createConnection).not.toHaveBeenCalled();
  });
});

describe('a statement on a pooled connection', () => {
  // snowflake-sdk 3.4.1: a connection's `timeout` option is the HTTP timeout of
  // every request it sends (http/base.js), statements included; 90s by default.
  // Snowflake holds a query-request or result poll open for about 45s before
  // answering "still running". A request cut short fails the statement (the SDK
  // re-sends it up to 7 times first; review comment 4702500853).
  const SDK_DEFAULT_TIMEOUT_MS = 90_000;
  const SERVER_HOLD_MS = 45_000;

  function fakeSdkConnection(options: Partial<snowflake.ConnectionOptions> = {}) {
    const requestTimeout = options.timeout ?? SDK_DEFAULT_TIMEOUT_MS;
    return {
      runFor(ms: number): Promise<string> {
        return new Promise((resolve, reject) => {
          const poll = (left: number) => {
            const hold = Math.min(left, SERVER_HOLD_MS);
            if (hold > requestTimeout) {
              setTimeout(() => reject(new Error(`Network error: timeout of ${requestTimeout}ms exceeded`)), requestTimeout);
              return;
            }
            setTimeout(() => (left > hold ? poll(left - hold) : resolve('done')), hold);
          };
          poll(ms);
        });
      },
    };
  }

  it('is not cut at the login timeout: a 6-minute statement completes', async () => {
    createConnection.mockImplementationOnce(async (_creds, options) => fakeSdkConnection(options));
    const connection = (await getOrCreateConnection('conn-1', OLD)) as unknown as ReturnType<typeof fakeSdkConnection>;
    const statement = connection.runFor(6 * MINUTE).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(await statement).toBe('done');
  });
});

describe('retireConnection', () => {
  it('stops handing out the connection and closes it after the grace period', async () => {
    const old = await getOrCreateConnection('conn-1', OLD);
    retireConnection('conn-1');
    expect(getConnectionStats().sessionIds).toEqual([]);
    expect(await getOrCreateConnection('conn-1', OLD)).not.toBe(old);

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(destroyConnection).not.toHaveBeenCalledWith(old);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(destroyConnection).toHaveBeenCalledWith(old);
  });

  it('retires a login that lands after its key was retired, instead of caching it', async () => {
    let finish!: () => void;
    createConnection.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ id: ++connectionCount } as never))));
    const pending = getOrCreateConnection('conn-1', OLD);
    retireConnection('conn-1');
    finish();
    const late = await pending;
    expect(getConnectionStats().sessionIds).toEqual([]);
    expect(await getOrCreateConnection('conn-1', OLD)).not.toBe(late);

    // Closed after the grace period, like any retired connection, not left to the idle sweep.
    await vi.advanceTimersByTimeAsync(70 * MINUTE);
    expect(destroyConnection).toHaveBeenCalledWith(late);
  });

  it('is a no-op for a key with no connection', () => {
    expect(() => retireConnection('nothing-here')).not.toThrow();
  });
});
