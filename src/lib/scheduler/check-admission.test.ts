import { describe, expect, it, vi } from 'vitest';
import { CheckAdmission, MAX_CHECK_RUNS_IN_FLIGHT, MAX_ORG_CHECK_RUNS, MAX_OWNER_CHECK_RUNS } from './check-admission';
import { advisoryLockKey } from './advisory-lock';
import { getCheckLockPool, getLockPool } from '@/lib/db';

// Model Postgres session locks, shared by independent pod instances. No DB/network.
function postgres() {
  const locks = new Map<string, object>();
  let active = 0;
  let peak = 0;
  const connect = vi.fn(async () => {
    const session = {};
    active++;
    peak = Math.max(peak, active);
    return {
      query: async (sql: string, [key]: string[]) => {
        if (sql.includes('pg_try_advisory_lock')) {
          const locked = !locks.has(key) || locks.get(key) === session;
          if (locked) locks.set(key, session);
          return { rows: [{ locked }] };
        }
        if (locks.get(key) === session) locks.delete(key);
        return { rows: [] };
      },
      release: (error?: Error) => {
        const owned = [...locks].filter(([, owner]) => owner === session);
        if (error) {
          for (const [key] of owned) locks.delete(key);
        } else {
          expect(owned).toEqual([]);
        }
        active--;
      },
    };
  });
  return { pool: { connect } as never, connect, locks, active: () => active, peak: () => peak };
}

// Each org's schedules have their own owner unless a test says otherwise.
function pendingRun(pod: CheckAdmission, org: string, check: string, owner = `owner-${org}`) {
  let finish!: () => void;
  let settled!: (acquired: boolean) => void;
  const ready = new Promise<boolean>((r) => { settled = r; });
  const work = new Promise<void>((r) => { finish = r; });
  const called = vi.fn(() => work);
  const done = pod.run(org, owner, check, called, settled);
  return { ready, finish, done, called };
}

describe('check admission', () => {
  it('isolates execution checkouts from the maintenance/export pool', () => {
    expect(getCheckLockPool()).not.toBe(getLockPool());
    expect(getCheckLockPool().options.max).toBe(MAX_CHECK_RUNS_IN_FLIGHT);
    expect(getLockPool().options.max).toBe(20);
  });

  it('caps one org across scheduled/manual callers and replicas while another org starts', async () => {
    const pg = postgres();
    const schedulerPod = new CheckAdmission(() => pg.pool);
    const manualPod = new CheckAdmission(() => pg.pool);
    const runs = Array.from({ length: MAX_ORG_CHECK_RUNS }, (_, i) => pendingRun(i % 2 ? manualPod : schedulerPod, 'A', `a${i}`));
    expect(await Promise.all(runs.map((r) => r.ready))).toEqual([true, true, true]);
    for (let i = 3; i < 25; i++) {
      const refused = pendingRun(i % 2 ? manualPod : schedulerPod, 'A', `a${i}`);
      expect(await refused.ready).toBe(false);
      await refused.done;
      expect(refused.called).not.toHaveBeenCalled();
    }
    const b = pendingRun(manualPod, 'B', 'b');
    expect(await b.ready).toBe(true);
    [...runs, b].forEach((r) => r.finish());
    await Promise.all([...runs, b].map((r) => r.done));
    expect(pg.locks.size).toBe(0);
    expect(pg.active()).toBe(0);
  });

  it('bounds an org before checkout so pending manual attempts cannot fill the pod', async () => {
    const pg = postgres();
    let allowCheckout!: () => void;
    const waiting = new Promise<void>((r) => { allowCheckout = r; });
    const connect = vi.fn(async () => {
      await waiting;
      return pg.connect();
    });
    const pod = new CheckAdmission(() => ({ connect }) as never);
    const runs = Array.from({ length: MAX_ORG_CHECK_RUNS }, (_, i) => pendingRun(pod, 'A', `a${i}`));
    const refused = pendingRun(pod, 'A', 'extra');
    expect(await refused.ready).toBe(false);
    await refused.done;
    expect(connect).toHaveBeenCalledTimes(3);
    const b = pendingRun(pod, 'B', 'b');
    expect(connect).toHaveBeenCalledTimes(4);
    allowCheckout();
    expect(await Promise.all([...runs, b].map((r) => r.ready))).toEqual([true, true, true, true]);
    [...runs, b].forEach((r) => r.finish());
    await Promise.all([...runs, b].map((r) => r.done));
    expect(pg.active()).toBe(0);
  });

  it('enforces deployment-wide capacity across independent replicas', async () => {
    const pg = postgres();
    const pods = [new CheckAdmission(() => pg.pool), new CheckAdmission(() => pg.pool)];
    const runs = [];
    for (let i = 0; i < MAX_CHECK_RUNS_IN_FLIGHT; i++) {
      const run = pendingRun(pods[i % 2], `org${i}`, `c${i}`);
      expect(await run.ready).toBe(true);
      runs.push(run);
    }
    const refused = pendingRun(pods[1], 'other', 'extra');
    expect(await refused.ready).toBe(false);
    await refused.done;
    runs[0].finish();
    await runs[0].done;
    const next = pendingRun(pods[1], 'other', 'extra');
    expect(await next.ready).toBe(true);
    [...runs, next].forEach((r) => r.finish());
    await Promise.all([...runs, next].map((r) => r.done));
    expect(pg.locks.size).toBe(0);
  });

  it('rejects a run-now flood before checkout; maintenance/export use a different pool', async () => {
    const pg = postgres();
    const pod = new CheckAdmission(() => pg.pool);
    const runs = [];
    for (let i = 0; i < MAX_CHECK_RUNS_IN_FLIGHT; i++) {
      const run = pendingRun(pod, `org${i}`, `c${i}`);
      expect(await run.ready).toBe(true);
      runs.push(run);
    }
    const attempts = Array.from({ length: 100 }, (_, i) => pod.run(`flood${i}`, `u${i}`, `f${i}`, async () => { throw new Error('must not run'); }));
    expect(await Promise.all(attempts)).toEqual(Array(100).fill({ acquired: false }));
    expect(pg.connect).toHaveBeenCalledTimes(12);
    expect(pg.peak()).toBe(12);
    // Maintenance/export advisory names remain available even at check capacity.
    const maintenance = await (pg.pool as { connect: () => Promise<{ query: (sql: string, args: string[]) => Promise<{ rows: { locked: boolean }[] }>; release: () => void }> }).connect();
    expect((await maintenance.query('pg_try_advisory_lock', [advisoryLockKey('scheduler:reconcile-checks')])).rows[0].locked).toBe(true);
    await maintenance.query('pg_advisory_unlock', [advisoryLockKey('scheduler:reconcile-checks')]);
    maintenance.release();
    runs.forEach((r) => r.finish());
    await Promise.all(runs.map((r) => r.done));
  });

  it('takes the check lock first so a retry of a running check never holds an org slot', async () => {
    const pg = postgres();
    const pod = new CheckAdmission(() => pg.pool);
    const first = pendingRun(pod, 'A', 'same');
    expect(await first.ready).toBe(true);
    const attempts: string[] = [];
    const spy = new CheckAdmission(() => ({
      connect: async () => {
        const c = await pg.connect();
        return { query: (sql: string, args: string[]) => { if (sql.includes('pg_try_advisory_lock')) attempts.push(args[0]); return c.query(sql, args); }, release: c.release };
      },
    }) as never);
    expect(await spy.run('A', 'owner-A', 'same', async () => undefined)).toEqual({ acquired: false });
    expect(attempts).toEqual([advisoryLockKey('scheduler:check:same')]);
    first.finish();
    await first.done;
  });

  it('preserves per-check exclusion and frees org/global slots after refusal or failure', async () => {
    const pg = postgres();
    const pod = new CheckAdmission(() => pg.pool);
    const first = pendingRun(pod, 'A', 'same');
    expect(await first.ready).toBe(true);
    const second = pendingRun(pod, 'A', 'same');
    expect(await second.ready).toBe(false);
    await second.done;
    expect(pg.locks.size).toBe(4);
    first.finish();
    await first.done;
    await expect(pod.run('A', 'owner-A', 'same', async () => { throw new Error('failed'); })).rejects.toThrow('failed');
    expect(pg.locks.size).toBe(0);
    expect(pg.active()).toBe(0);
    expect(await pod.run('A', 'owner-A', 'same', async () => 42)).toEqual({ acquired: true, result: 42 });
  });

  it('caps one owner across their orgs and replicas so other tenants still get slots', async () => {
    const pg = postgres();
    const pods = [new CheckAdmission(() => pg.pool), new CheckAdmission(() => pg.pool)];
    // Five orgs of one owner, each with more slow checks due than its org share.
    const flood = [];
    for (let org = 0; org < 5; org++) {
      for (let c = 0; c < MAX_ORG_CHECK_RUNS + 1; c++) {
        const run = pendingRun(pods[(org + c) % 2], `mallory${org}`, `m${org}-${c}`, 'mallory');
        await run.ready;
        flood.push(run);
      }
    }
    expect(flood.filter((r) => r.called.mock.calls.length)).toHaveLength(MAX_OWNER_CHECK_RUNS);
    const others = [];
    for (let i = 0; i < MAX_CHECK_RUNS_IN_FLIGHT - MAX_OWNER_CHECK_RUNS; i++) {
      const run = pendingRun(pods[i % 2], `tenant${i}`, `t${i}`);
      expect(await run.ready).toBe(true);
      others.push(run);
    }
    [...flood, ...others].forEach((r) => r.finish());
    await Promise.all([...flood, ...others].map((r) => r.done));
    expect(pg.locks.size).toBe(0);
    // The owner's slots come back once their checks finish.
    const again = pendingRun(pods[0], 'mallory0', 'm0-0', 'mallory');
    expect(await again.ready).toBe(true);
    again.finish();
    await again.done;
  });

  it('bounds an owner before checkout, and leaves one owner\'s single org at its org share', async () => {
    const pg = postgres();
    const pod = new CheckAdmission(() => pg.pool);
    const own = Array.from({ length: MAX_ORG_CHECK_RUNS }, (_, i) => pendingRun(pod, 'A', `a${i}`, 'alice'));
    expect(await Promise.all(own.map((r) => r.ready))).toEqual(Array(MAX_ORG_CHECK_RUNS).fill(true));
    const rest = Array.from({ length: MAX_OWNER_CHECK_RUNS - MAX_ORG_CHECK_RUNS }, (_, i) => pendingRun(pod, `B${i}`, `b${i}`, 'alice'));
    expect(await Promise.all(rest.map((r) => r.ready))).toEqual(Array(rest.length).fill(true));
    const connects = pg.connect.mock.calls.length;
    const refused = pendingRun(pod, 'C', 'c', 'alice');
    expect(await refused.ready).toBe(false);
    await refused.done;
    expect(refused.called).not.toHaveBeenCalled();
    expect(pg.connect).toHaveBeenCalledTimes(connects);
    [...own, ...rest].forEach((r) => r.finish());
    await Promise.all([...own, ...rest].map((r) => r.done));
    expect(pg.active()).toBe(0);
  });
});
