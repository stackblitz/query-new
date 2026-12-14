import net from 'node:net';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * The LISTEN connection against a real Postgres: the server kills
 * the listener's backend, and pg-notify reconnects, LISTENs again and tells
 * the caches to resync. The unit suite has no database, so this runs only
 * with PG_NOTIFY_DB_TESTS=1 and DATABASE_URL (any database: it creates nothing,
 * and kills only its own listener, by pid, never a dev server's on the same one).
 */

describe.runIf(process.env.PG_NOTIFY_DB_TESTS === '1')('pg-notify against Postgres', () => {
  vi.stubEnv('PG_NOTIFY_IN_VITEST', '1');
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  // Another process LISTENing on the same database, e.g. a dev server.
  const bystander = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const unsubscribes: (() => void)[] = [];

  afterAll(async () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    await admin.end();
    await bystander.end().catch(() => {});
    vi.unstubAllEnvs();
  });

  it('reconnects after the server kills the listener, hears NOTIFYs again, and resyncs the caches', async () => {
    await admin.connect();
    await bystander.connect();
    const bystanderLost = vi.fn();
    bystander.on('error', bystanderLost);
    bystander.on('end', bystanderLost);
    await bystander.query('LISTEN session_presence');
    const { subscribeToSessionPresence, subscribeToOrgConfigChanges, SESSION_PRESENCE_CHANNEL, listenBackendPid } = await import('./pg-notify');

    /** Kills the backend of the listener under test, and only that. */
    async function killListener(): Promise<void> {
      const pid = listenBackendPid();
      expect(pid).toEqual(expect.any(Number));
      const { rows } = await admin.query('SELECT application_name FROM pg_stat_activity WHERE pid = $1', [pid]);
      expect(rows).toEqual([{ application_name: 'query-pg-notify' }]);
      const { rows: killed } = await admin.query('SELECT pg_terminate_backend($1) AS ok', [pid]);
      expect(killed).toEqual([{ ok: true }]);
    }
    const heard: string[] = [];
    const resyncs = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    unsubscribes.push(subscribeToSessionPresence((payload) => heard.push(payload)));
    // A resync calls it with NaN; other suites on this database announce real saves (a version number) meanwhile.
    unsubscribes.push(subscribeToOrgConfigChanges((version) => Number.isNaN(version) && resyncs()));

    const notifyUntilHeard = async (payload: string) =>
      vi.waitFor(
        async () => {
          await admin.query('SELECT pg_notify($1, $2)', [SESSION_PRESENCE_CHANNEL, payload]);
          expect(heard).toContain(payload);
        },
        { timeout: 15_000, interval: 200 },
      );

    await notifyUntilHeard('before');
    expect(resyncs).not.toHaveBeenCalled();

    for (const round of [1, 2]) {
      await killListener();
      await notifyUntilHeard(`after kill ${round}`);
      expect(resyncs).toHaveBeenCalledTimes(round);
    }
    expect(error).toHaveBeenCalledWith('[pg-notify] Connection lost:', expect.any(String));
    error.mockRestore();
    expect(bystanderLost).not.toHaveBeenCalled();
    await expect(bystander.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
  }, 60_000);
});

/**
 * A TCP proxy to Postgres whose open connections can go silent: nothing more
 * is forwarded either way, and neither side's close reaches the other, as when
 * a NAT or load balancer drops a connection. New connections pass as usual.
 */
function silenceableProxy(target: { host: string; port: number }) {
  const pairs: { app: net.Socket; db: net.Socket; silent: boolean }[] = [];
  const server = net.createServer((app) => {
    const pair = { app, db: net.connect(target.port, target.host), silent: false };
    pairs.push(pair);
    app.on('data', (chunk) => !pair.silent && pair.db.write(chunk));
    pair.db.on('data', (chunk) => !pair.silent && app.write(chunk));
    app.on('close', () => !pair.silent && pair.db.destroy());
    pair.db.on('close', () => !pair.silent && app.destroy());
    app.on('error', () => {});
    pair.db.on('error', () => {});
  });
  return {
    listen: () => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port))),
    silence: () => pairs.forEach((pair) => (pair.silent = true)),
    close: () => {
      for (const { app, db } of pairs) {
        app.destroy();
        db.destroy();
      }
      server.close();
    },
  };
}

/**
 * A LISTEN connection that dies silently: the proxy between it and
 * Postgres goes silent and the server kills its backend, so the app hears no
 * error and no end. The heartbeat notices within its bound, pg-notify LISTENs
 * again, and the caches are told to drop everything, since the NOTIFY sent
 * meanwhile was lost. Same gate as above.
 */
describe.runIf(process.env.PG_NOTIFY_DB_TESTS === '1')('pg-notify heartbeat against Postgres', () => {
  const target = new URL(process.env.DATABASE_URL ?? 'postgres://localhost');
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const proxy = silenceableProxy({ host: target.hostname, port: Number(target.port || 5432) });
  const unsubscribes: (() => void)[] = [];
  const HEARTBEAT = { intervalMs: 500, timeoutMs: 1000 };

  afterAll(async () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    proxy.close();
    await admin.end();
    vi.unstubAllEnvs();
  });

  it('notices a silently dead LISTEN, LISTENs again within the heartbeat bound, and resyncs past the lost NOTIFY', async () => {
    await admin.connect();
    const proxied = new URL(target);
    proxied.hostname = '127.0.0.1';
    proxied.port = String(await proxy.listen());
    vi.stubEnv('PG_NOTIFY_IN_VITEST', '1');
    vi.stubEnv('DATABASE_URL', proxied.toString());
    // A module of its own, so its listener connects through the proxy.
    vi.resetModules();
    const pgNotify = await import('./pg-notify');
    pgNotify.pgNotifyForTests.setHeartbeat(HEARTBEAT);

    const heard: string[] = [];
    const profileAccess = vi.fn();
    const resyncs = vi.fn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    unsubscribes.push(pgNotify.subscribeToSessionPresence((payload) => heard.push(payload)));
    unsubscribes.push(pgNotify.subscribeToProfileAccessChanges(profileAccess));
    // A resync calls it with NaN; other suites on this database announce real saves meanwhile.
    unsubscribes.push(pgNotify.subscribeToOrgConfigChanges((version) => Number.isNaN(version) && resyncs()));
    const notifyUntilHeard = async (payload: string) =>
      vi.waitFor(
        async () => {
          await admin.query('SELECT pg_notify($1, $2)', [pgNotify.SESSION_PRESENCE_CHANNEL, payload]);
          expect(heard).toContain(payload);
        },
        { timeout: 15_000, interval: 200 },
      );

    await notifyUntilHeard('before');
    const pid = pgNotify.listenBackendPid();
    expect(pid).toEqual(expect.any(Number));

    proxy.silence();
    const { rows: killed } = await admin.query('SELECT pg_terminate_backend($1) AS ok', [pid]);
    expect(killed).toEqual([{ ok: true }]);
    const diedAt = Date.now();
    // A role change while the listener is gone: its NOTIFY never arrives.
    const callsBefore = profileAccess.mock.calls.length;
    await admin.query('SELECT pg_notify($1, $2)', [pgNotify.PROFILE_ACCESS_CHANNEL, '']);

    await vi.waitFor(
      () => {
        expect(pgNotify.listenBackendPid()).toEqual(expect.any(Number));
        expect(pgNotify.listenBackendPid()).not.toBe(pid);
      },
      { timeout: 15_000, interval: 50 },
    );
    // interval + timeout, then the first retry (at most 1 s) and the connect.
    expect(Date.now() - diedAt).toBeLessThan(HEARTBEAT.intervalMs + HEARTBEAT.timeoutMs + 1000 + 2000);
    expect(error).toHaveBeenCalledWith('[pg-notify] Connection lost:', 'Query read timeout');
    expect(resyncs).toHaveBeenCalledTimes(1);
    expect(profileAccess.mock.calls.length).toBeGreaterThan(callsBefore);
    const { rows } = await admin.query('SELECT application_name FROM pg_stat_activity WHERE pid = $1', [pgNotify.listenBackendPid()]);
    expect(rows).toEqual([{ application_name: 'query-pg-notify' }]);
    await notifyUntilHeard('after');
    error.mockRestore();
    pgNotify.pgNotifyForTests.setHeartbeat();
  }, 60_000);
});
