import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Sign-out revocation: each sign-in gets an sid, sign-out records
 * it, and streams ask whether theirs is recorded. The DB is mocked: inserts
 * land in `revoked`, a select answers from it.
 */

const revoked = new Set<string>();
// Each insert first takes the next of `nextInserts`, if any, in place of the flags.
const dbCalls = vi.hoisted(() => ({ insert: vi.fn(), select: vi.fn(), failSelect: false, failInsert: false, failInserts: 0, hangInsert: false, nextInserts: [] as (() => Promise<void>)[] }));
vi.mock('@/lib/db', () => ({
  db: {
    insert: () => ({
      values: (row: { kind: string; tokenId: string }) => ({
        onConflictDoNothing: async () => {
          dbCalls.insert(row);
          const next = dbCalls.nextInserts.shift();
          if (next) return next();
          if (dbCalls.hangInsert) return new Promise<never>(() => {});
          if (dbCalls.failInserts > 0) {
            dbCalls.failInserts--;
            throw new Error('db down');
          }
          if (dbCalls.failInsert) throw new Error('db down');
          revoked.add(row.tokenId);
        },
      }),
    }),
    delete: () => ({ where: () => Promise.resolve() }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            dbCalls.select();
            if (dbCalls.failSelect) throw new Error('db down');
            return [...revoked].map((tokenId) => ({ tokenId }));
          },
        }),
      }),
    }),
  },
}));

const { authSessionIdOf, recordSignOut, sessionSignedOut, SignOutTimeoutError, withSessionId } = await import('./revoked-tokens');

beforeEach(() => {
  vi.useRealTimers();
  revoked.clear();
  globalThis._signOutChecks?.clear();
  dbCalls.insert.mockClear();
  dbCalls.select.mockClear();
  dbCalls.failSelect = false;
  dbCalls.failInsert = false;
  dbCalls.failInserts = 0;
  dbCalls.hangInsert = false;
  dbCalls.nextInserts = [];
});

describe('withSessionId', () => {
  it('gives each sign-in a new id, and keeps it on refresh', () => {
    const first = withSessionId({ email: 'a@acme.com' }, true);
    expect(first?.sid).toEqual(expect.any(String));
    expect(withSessionId(first!, false)).toBe(first);
    expect(withSessionId(first!, true)?.sid).not.toBe(first!.sid);
  });

  it('ends a token without one, rather than make one up that sign-out could not name', () => {
    expect(withSessionId({ email: 'a@acme.com' }, false)).toBeNull();
    expect(withSessionId({ email: 'a@acme.com', sid: '' }, false)).toBeNull();
  });
});

describe('authSessionIdOf', () => {
  it('reads the sid the session callback copied, nothing else', () => {
    expect(authSessionIdOf({ authSessionId: 'sid-1' })).toBe('sid-1');
    expect(authSessionIdOf({})).toBeUndefined();
    expect(authSessionIdOf({ authSessionId: 42 })).toBeUndefined();
  });
});

describe('recordSignOut / sessionSignedOut', () => {
  it("ends only the signed-out session's streams, not another sign-in's", async () => {
    await recordSignOut({ sid: 'sid-out' });
    expect(dbCalls.insert).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sign_out', tokenId: 'sid-out' }));
    expect(await sessionSignedOut('sid-out')).toBe(true);
    revoked.clear();
    expect(await sessionSignedOut('sid-other-device')).toBe(false);
  });

  it('records nothing for a cookie without an sid', async () => {
    await recordSignOut({ email: 'a@acme.com' });
    await recordSignOut(null);
    expect(dbCalls.insert).not.toHaveBeenCalled();
  });

  it("sees another replica's sign-out once its brief cache lapses", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await sessionSignedOut('sid-1')).toBe(false);
    revoked.add('sid-1');
    expect(await sessionSignedOut('sid-1')).toBe(false);
    expect(dbCalls.select).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(await sessionSignedOut('sid-1')).toBe(true);
  });

  it("this replica's sign-out holds at once, even with the write failing", async () => {
    expect(await sessionSignedOut('sid-1')).toBe(false);
    dbCalls.failInsert = true;
    await expect(recordSignOut({ sid: 'sid-1' })).rejects.toThrow('db down');
    expect(await sessionSignedOut('sid-1')).toBe(true);
  });

  it("this replica's sign-out still holds at a stream's 30 s recheck, and for its lifetime, with the write failing", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dbCalls.failInsert = true;
    await expect(recordSignOut({ sid: 'sid-1' })).rejects.toThrow('db down');
    for (let elapsed = 30_000; elapsed < 15 * 60_000; elapsed += 30_000) {
      vi.advanceTimersByTime(30_000);
      // Another session's check sweeps the cache in between.
      expect(await sessionSignedOut('sid-other')).toBe(false);
      expect(await sessionSignedOut('sid-1')).toBe(true);
    }
  });

  it('retries a failed write, so other replicas see the sign-out', async () => {
    dbCalls.failInserts = 1;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recordSignOut({ sid: 'sid-1' })).resolves.toBeUndefined();
    expect(dbCalls.insert).toHaveBeenCalledTimes(2);
    expect(revoked.has('sid-1')).toBe(true);
    expect(error).toHaveBeenCalledWith('[auth] Recording the sign-out failed, retrying:', 'Error');
    error.mockRestore();
  });

  it('gives up on a hung write within its budget, starting no try after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    dbCalls.hangInsert = true;
    const recording = expect(recordSignOut({ sid: 'sid-1' })).rejects.toThrow('timed out after 3000ms');
    await vi.advanceTimersByTimeAsync(3_000);
    await recording;
    expect(dbCalls.insert).toHaveBeenCalledTimes(1);
    // This replica's mark still holds.
    expect(await sessionSignedOut('sid-1')).toBe(true);
  });

  it('starts no retry when the first try fails after the budget is spent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    dbCalls.nextInserts.push(() => new Promise<void>((_, reject) => setTimeout(() => reject(new Error('db down')), 3_500)));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recording = expect(recordSignOut({ sid: 'sid-1' })).rejects.toMatchObject({ name: 'SignOutTimeoutError', message: 'timed out after 3000ms' });
    await vi.advanceTimersByTimeAsync(3_000);
    await recording;
    await vi.advanceTimersByTimeAsync(500);
    expect(dbCalls.insert).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('gives up at the budget when the first try fails and the retry hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    dbCalls.nextInserts.push(
      async () => {
        throw new Error('db down');
      },
      () => new Promise<never>(() => {}),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let rejection: unknown;
    const recording = recordSignOut({ sid: 'sid-1' }).catch((err: unknown) => {
      rejection = err;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(rejection).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await recording;
    expect(rejection).toBeInstanceOf(SignOutTimeoutError);
    expect(rejection).toMatchObject({ message: 'timed out after 3000ms' });
    expect(dbCalls.insert).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith('[auth] Recording the sign-out failed, retrying:', 'Error');
    // This replica's mark still holds.
    expect(await sessionSignedOut('sid-1')).toBe(true);
    error.mockRestore();
  });

  it('throws when the check fails, caching nothing (the stream ends)', async () => {
    dbCalls.failSelect = true;
    await expect(sessionSignedOut('sid-1')).rejects.toThrow('db down');
    dbCalls.failSelect = false;
    expect(await sessionSignedOut('sid-1')).toBe(false);
    expect(dbCalls.select).toHaveBeenCalledTimes(2);
  });
});
