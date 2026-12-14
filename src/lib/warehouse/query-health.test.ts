import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which query outcomes reach a connection's health (W.12), and when
 * the fingerprint is read: the writer itself is connection-state.db.test.ts's.
 */

const state = vi.hoisted(() => ({
  configuredConnection: vi.fn(),
  connectionFingerprint: vi.fn(),
  recordQueryHealth: vi.fn(),
}));
vi.mock('./connection-state', () => state);
const notice = vi.hoisted(() => ({ notifyConnectionFailing: vi.fn() }));
vi.mock('./failure-notice', () => notice);
// The real Postgres rules (isPgInputError, pgErrorCode), without connections.ts's org config.
vi.mock('./connections', () => ({ ADAPTERS: { postgres: async () => (await import('./adapters/postgres')).postgresAdapter } }));

const { countsAgainstHealth, trackQueryHealth } = await import('./query-health');
const { QueryTimeoutError } = await import('./errors');
const { QueryRefusedError, WarehouseLimitError } = await import('./query-errors');
const { isPgInputError } = await import('./adapters/postgres');

const pgError = (code: string) => new Error(`Query execution failed: ${code}`, { cause: { code } });
const AUTH = pgError('28P01');
const NETWORK = pgError('ECONNREFUSED');
const SQL_ERROR = pgError('42P01');

let org: string;

beforeEach(() => {
  // A fresh org per test: the healthy cache is per process.
  org = crypto.randomUUID();
  state.configuredConnection.mockReset().mockImplementation(async (_orgId: string, id: string) => (id === 'app_db' ? { type: 'postgres', settings: { host: 'db.example.com' } } : undefined));
  state.connectionFingerprint.mockReset().mockResolvedValue('fp-1');
  state.recordQueryHealth.mockReset().mockResolvedValue(true);
  notice.notifyConnectionFailing.mockReset().mockResolvedValue(0);
});

afterEach(() => vi.useRealTimers());

describe('countsAgainstHealth', () => {
  const pg = { isInputError: isPgInputError };

  it("counts sign-in, network and unknown failures, never the SQL's own, a timeout, a cancel or a refusal", () => {
    expect(countsAgainstHealth(AUTH, pg)).toBe(true);
    expect(countsAgainstHealth(NETWORK, pg)).toBe(true);
    expect(countsAgainstHealth(new Error('socket hang up'), pg)).toBe(true);

    expect(countsAgainstHealth(SQL_ERROR, pg)).toBe(false);
    expect(countsAgainstHealth(pgError('22012'), pg)).toBe(false);
    expect(countsAgainstHealth(new QueryTimeoutError('timeout', 1000), pg)).toBe(false);
    expect(countsAgainstHealth(new QueryTimeoutError('aborted', 1000), pg)).toBe(false);
    expect(countsAgainstHealth(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }), pg)).toBe(false);
    expect(countsAgainstHealth(new QueryRefusedError(), { isInputError: () => false })).toBe(false);
    expect(countsAgainstHealth(new WarehouseLimitError('warehouseQueriesPerHour', 'Over.'), pg)).toBe(false);
  });
});

describe('trackQueryHealth', () => {
  it("asks for the admins' notice once a counted failure is recorded, as the fingerprint it was recorded as", async () => {
    await trackQueryHealth(org, 'app_db')({ ok: false, error: AUTH });
    expect(notice.notifyConnectionFailing).toHaveBeenCalledExactlyOnceWith(org, 'app_db', 'fp-1');
  });

  it('asks for no notice after a success, an uncounted failure, or a failure the writer dropped', async () => {
    await trackQueryHealth(org, 'app_db')({ ok: true });
    await trackQueryHealth(org, 'app_db')({ ok: false, error: SQL_ERROR });
    state.recordQueryHealth.mockResolvedValue(false);
    await trackQueryHealth(org, 'app_db')({ ok: false, error: AUTH });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(2);
    expect(notice.notifyConnectionFailing).not.toHaveBeenCalled();
  });

  it("records a counted failure with the adapter's code, never the message, as of the query's start", async () => {
    const at = new Date('2026-12-01T09:12:00Z');
    await trackQueryHealth(org, 'app_db', { at })({ ok: false, error: AUTH });
    expect(state.recordQueryHealth).toHaveBeenCalledWith(org, 'app_db', 'fp-1', { ok: false, code: 'SQLSTATE 28P01' }, at);
    await trackQueryHealth(org, 'app_db')({ ok: false, error: NETWORK });
    expect(state.recordQueryHealth).toHaveBeenLastCalledWith(org, 'app_db', 'fp-1', { ok: false, code: 'code ECONNREFUSED' }, expect.any(Date));
  });

  it("leaves health alone for the SQL's own error, a timeout or a cancel", async () => {
    for (const error of [SQL_ERROR, new QueryTimeoutError('timeout', 1000), new QueryTimeoutError('aborted', 1000)]) {
      await trackQueryHealth(org, 'app_db')({ ok: false, error });
    }
    expect(state.recordQueryHealth).not.toHaveBeenCalled();
  });

  it('reads the fingerprint when the query starts, before its outcome', async () => {
    const record = trackQueryHealth(org, 'app_db');
    await vi.waitFor(() => expect(state.connectionFingerprint).toHaveBeenCalledWith(org, { type: 'postgres', settings: { host: 'db.example.com' } }));
    // A secret set while the query runs: the result is still the old fingerprint's.
    state.connectionFingerprint.mockResolvedValue('fp-after');
    await record({ ok: false, error: AUTH });
    expect(state.connectionFingerprint).toHaveBeenCalledTimes(1);
    expect(state.recordQueryHealth).toHaveBeenCalledWith(org, 'app_db', 'fp-1', expect.anything(), expect.any(Date));
  });

  it('writes nothing for a success on a connection recorded healthy, until the recheck; a failure makes the next success write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T09:00:00Z'));
    await trackQueryHealth(org, 'app_db')({ ok: true });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(1);
    expect(state.recordQueryHealth).toHaveBeenCalledWith(org, 'app_db', 'fp-1', { ok: true }, expect.any(Date));

    // Known healthy: no fingerprint read at the start, no write after.
    state.connectionFingerprint.mockClear();
    await trackQueryHealth(org, 'app_db')({ ok: true });
    await trackQueryHealth(org, 'app_db')({ ok: false, error: SQL_ERROR });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(1);
    expect(state.connectionFingerprint).not.toHaveBeenCalled();
    // Another connection of the org, or the same id in another org, is its own.
    await trackQueryHealth(crypto.randomUUID(), 'app_db')({ ok: true });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(2);

    // Five minutes on, a success is written again (another process may have recorded failures).
    vi.setSystemTime(new Date('2026-12-01T09:05:01Z'));
    await trackQueryHealth(org, 'app_db')({ ok: true });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(3);

    // A counted failure on a healthy connection: the fingerprint is read then, and the next success is written.
    state.connectionFingerprint.mockClear();
    const failing = trackQueryHealth(org, 'app_db');
    expect(state.connectionFingerprint).not.toHaveBeenCalled();
    await failing({ ok: false, error: AUTH });
    expect(state.connectionFingerprint).toHaveBeenCalledTimes(1);
    expect(state.recordQueryHealth).toHaveBeenLastCalledWith(org, 'app_db', 'fp-1', { ok: false, code: 'SQLSTATE 28P01' }, expect.any(Date));
    await trackQueryHealth(org, 'app_db')({ ok: true });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(5);
    expect(state.recordQueryHealth).toHaveBeenLastCalledWith(org, 'app_db', 'fp-1', { ok: true }, expect.any(Date));
  });

  it("doesn't mark healthy on a success the writer dropped, or with a failure counted while it was written", async () => {
    state.recordQueryHealth.mockResolvedValueOnce(false);
    await trackQueryHealth(org, 'app_db')({ ok: true });
    await trackQueryHealth(org, 'app_db')({ ok: true });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(2);

    const o = crypto.randomUUID();
    let release!: (changed: boolean) => void;
    state.recordQueryHealth.mockImplementationOnce(() => new Promise<boolean>((resolve) => (release = resolve)));
    const success = trackQueryHealth(o, 'app_db')({ ok: true });
    await vi.waitFor(() => expect(state.recordQueryHealth).toHaveBeenCalledTimes(3));
    await trackQueryHealth(o, 'app_db')({ ok: false, error: AUTH });
    release(true);
    await success;
    await trackQueryHealth(o, 'app_db')({ ok: true });
    expect(state.recordQueryHealth).toHaveBeenCalledTimes(5);
  });

  it("records nothing for a connection the org doesn't configure, an unreadable fingerprint, or while the database is busy", async () => {
    await trackQueryHealth(org, 'gone')({ ok: false, error: AUTH });
    state.connectionFingerprint.mockResolvedValue(null);
    await trackQueryHealth(org, 'app_db')({ ok: false, error: AUTH });
    state.connectionFingerprint.mockResolvedValue('fp-1');
    await trackQueryHealth(org, 'app_db', { busy: () => true })({ ok: false, error: AUTH });
    expect(state.recordQueryHealth).not.toHaveBeenCalled();
  });

  it("never fails the query: a busy check that throws, before it runs, records nothing", async () => {
    const busy = () => {
      throw new Error('DATABASE_URL is not set');
    };
    let record: ReturnType<typeof trackQueryHealth> | undefined;
    expect(() => (record = trackQueryHealth(org, 'app_db', { busy }))).not.toThrow();
    await expect(record!({ ok: false, error: AUTH })).resolves.toBeUndefined();
    expect(state.recordQueryHealth).not.toHaveBeenCalled();
  });

  it('never rejects: a config that cannot be read is logged without the error of the query', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      state.configuredConnection.mockRejectedValue(new Error('org config does not validate'));
      await expect(trackQueryHealth(org, 'app_db')({ ok: false, error: new Error('password hunter2 rejected', { cause: { code: '28P01' } }) })).resolves.toBeUndefined();
      expect(state.recordQueryHealth).not.toHaveBeenCalled();
      expect(logged.mock.calls.map((c) => String(c[0]))).toEqual(['[query-health] connection "app_db" not read: org config does not validate']);
    } finally {
      logged.mockRestore();
    }
  });
});
