import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SMOKE_EMAIL, isSmokeRun, runSmoke, smokeDir } from './smoke.js';

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qd-smoke-'));
  dirs.push(dir);
  return dir;
};

/** Every step faked; `calls` records their order. */
function steps({ migrateError = /** @type {Error | null} */ (null), firstRun = /** @type {'saved' | 'kept' | 'failed'} */ ('saved') } = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {Record<string, any>} */
  const seen = {};
  const server = /** @type {any} */ ({ child: {}, exited: new Promise(() => {}), tail: () => '' });
  return {
    calls,
    seen,
    deps: {
      say: () => {},
      startPostgres: vi.fn(async (/** @type {any} */ options) => {
        calls.push('postgres');
        seen.postgres = options;
        return { databaseUrl: 'postgres://querynew:x@127.0.0.1:5555/querynew', stop: async () => void calls.push('stop postgres') };
      }),
      migrate: vi.fn(async (/** @type {any} */ options) => {
        calls.push('migrate');
        seen.migrateEnv = options.env;
        if (migrateError) throw migrateError;
      }),
      start: vi.fn((/** @type {any} */ options) => {
        calls.push('server');
        seen.serverEnv = options.env;
        return server;
      }),
      waitReady: vi.fn(async (/** @type {any} */ options) => {
        calls.push('ready');
        seen.url = options.url;
      }),
      stop: vi.fn(async () => void calls.push('stop server')),
      firstRun: vi.fn(async (/** @type {any} */ options) => {
        calls.push('first run');
        seen.firstRun = options;
        if (firstRun === 'failed') options.log("[query-desktop] The first setup step wasn't done for you: The server didn't sign smoke@desktop.localhost in (HTTP 200).");
        return { outcome: firstRun, cookies: /** @type {[string, string][]} */ (firstRun === 'failed' ? [] : [['authjs.session-token', 'session-1']]) };
      }),
      setupCheck: vi.fn(async (/** @type {string} */ dir) => {
        calls.push('setup screen');
        seen.setupDir = dir;
        return 'took an answer and saved it';
      }),
      windowCheck: vi.fn(async (/** @type {any} */ identity) => {
        calls.push('window');
        seen.window = identity;
        return `opened signed in on ${identity.origin}/get-started`;
      }),
    },
  };
}

describe('isSmokeRun', () => {
  it('is the --smoke flag only', () => {
    expect(isSmokeRun(['/electron', '/app', '--smoke'])).toBe(true);
    expect(isSmokeRun(['/electron', '/app'])).toBe(false);
  });
});

describe('runSmoke', () => {
  it('starts as a launch does, in its own folder and on a port of its own, does what a first run does, then stops the server, then Postgres, and removes the folder', async () => {
    const dir = tempDir();
    const { calls, seen, deps } = steps();
    await runSmoke({ dir, serverDir: '/server', ...deps });
    expect(calls).toEqual(['setup screen', 'postgres', 'migrate', 'server', 'ready', 'first run', 'window', 'stop server', 'stop postgres']);
    expect(seen.setupDir).toBe(dir);
    expect(seen.postgres.dataDir).toBe(path.join(dir, 'postgres'));
    expect(seen.postgres.superuserPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(seen.postgres.appPassword).not.toBe(seen.postgres.superuserPassword);
    expect(seen.migrateEnv.DATABASE_URL).toBe('postgres://querynew:x@127.0.0.1:5555/querynew');
    expect(seen.serverEnv).toMatchObject({ ELECTRON_RUN_AS_NODE: '1', NODE_ENV: 'production', BOOTSTRAP_ADMIN_EMAIL: SMOKE_EMAIL });
    expect(seen.serverEnv).not.toHaveProperty('QN_MODE');
    expect(seen.serverEnv.PYODIDE_PACKAGE_CACHE_DIR).toBe(path.join(dir, 'pyodide-packages'));
    expect(seen.serverEnv.PORT).not.toBe('4317');
    const origin = `http://127.0.0.1:${seen.serverEnv.PORT}`;
    expect(seen.url).toBe(`${origin}/api/health?probe=ready`);
    // The shell signs in with the header the server was started with, and the window gets that sign-in and the header.
    expect(seen.firstRun).toMatchObject({ appUrl: origin, header: seen.serverEnv.AUTH_TRUSTED_HEADER, email: SMOKE_EMAIL });
    expect(seen.window).toEqual({ origin, header: seen.serverEnv.AUTH_TRUSTED_HEADER, email: SMOKE_EMAIL, cookies: [['authjs.session-token', 'session-1']] });
    expect(existsSync(dir)).toBe(false);
  });

  it('stops what started and keeps the folder, naming it, when a step fails', async () => {
    const dir = tempDir();
    const { calls, deps } = steps({ migrateError: new Error('Migrating the database failed (1).') });
    await expect(runSmoke({ dir, serverDir: '/server', ...deps })).rejects.toThrow(
      `The smoke test failed: Migrating the database failed (1).\n\nIts logs: ${dir}`,
    );
    expect(calls).toEqual(['setup screen', 'postgres', 'migrate', 'stop postgres']);
    expect(existsSync(path.join(dir, 'server.log'))).toBe(true);
  });

  it('fails, with the reason, when the shell could not sign in and save the first setup step', async () => {
    const dir = tempDir();
    const { calls, deps } = steps({ firstRun: 'failed' });
    await expect(runSmoke({ dir, serverDir: '/server', ...deps })).rejects.toThrow(/The first setup step ended "failed", not "saved"\.\n.*didn't sign smoke@desktop\.localhost in/);
    expect(calls).toEqual(['setup screen', 'postgres', 'migrate', 'server', 'ready', 'first run', 'stop server', 'stop postgres']);
  });

  it('skips the setup screen and the window where there is no Electron to open them', async () => {
    const dir = tempDir();
    const { calls, deps } = steps();
    await runSmoke({ dir, serverDir: '/server', ...deps, setupCheck: undefined, windowCheck: undefined });
    expect(calls).toEqual(['postgres', 'migrate', 'server', 'ready', 'first run', 'stop server', 'stop postgres']);
  });

  it('fails before anything starts when the setup screen takes no answer', async () => {
    const dir = tempDir();
    const { calls, deps } = steps();
    const setupCheck = vi.fn(async () => {
      throw new Error("The setup screen didn't take an answer within 15 s.");
    });
    await expect(runSmoke({ dir, serverDir: '/server', ...deps, setupCheck })).rejects.toThrow("The smoke test failed: The setup screen didn't take an answer");
    expect(calls).toEqual([]);
  });
});

describe('runSmoke, at its edges', () => {
  it('fails when stopping does, though every step passed', async () => {
    const dir = tempDir();
    const { deps } = steps();
    const stop = vi.fn(async () => {
      throw new Error('the server ignored SIGKILL');
    });
    await expect(runSmoke({ dir, serverDir: '/server', ...deps, stop })).rejects.toThrow('The smoke test failed: Stopping failed: the server ignored SIGKILL');
    expect(existsSync(dir)).toBe(true);
  });

  it("reports the step that failed, not a stop that failed after it", async () => {
    const dir = tempDir();
    const { deps } = steps({ migrateError: new Error('Migrating the database failed (1).') });
    const startPostgres = vi.fn(async () => ({
      databaseUrl: 'postgres://querynew:x@127.0.0.1:5555/querynew',
      stop: async () => {
        throw new Error('pg_ctl stop failed');
      },
    }));
    await expect(runSmoke({ dir, serverDir: '/server', ...deps, startPostgres })).rejects.toThrow('The smoke test failed: Migrating the database failed (1).');
  });

  it("shows the end of Postgres's own log when Postgres is what didn't start", async () => {
    const dir = tempDir();
    const { deps } = steps();
    const startPostgres = vi.fn(async (/** @type {any} */ options) => {
      options.log('FATAL: could not create shared memory segment');
      options.log('second line\n');
      throw new Error("Postgres didn't start.");
    });
    const error = await runSmoke({ dir, serverDir: '/server', ...deps, setupCheck: undefined, startPostgres: /** @type {any} */ (startPostgres) }).catch((e) => e);
    expect(error.message).toContain("The smoke test failed: Postgres didn't start.\n\npostgres.log:\nFATAL: could not create shared memory segment\nsecond line");
    expect(error.message).toContain(`Its logs: ${dir}`);
  });

  it('says each step as it goes, on the console unless told where', async () => {
    const dir = tempDir();
    const { deps } = steps();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runSmoke({ dir, serverDir: '/server', ...deps, say: undefined });
      const said = log.mock.calls.map(([line]) => line);
      expect(said[0]).toBe(`[query-desktop] Smoke test in ${dir}`);
      expect(said).toContain('[query-desktop] The setup screen took an answer and saved it.');
      expect(said).toContain('[query-desktop] Stopped.');
      expect(said.at(-1)).toBe('[query-desktop] Passed.');
    } finally {
      log.mockRestore();
    }
  });

  it('makes a folder of its own each time', () => {
    const first = smokeDir();
    const second = smokeDir();
    dirs.push(first, second);
    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^query-desktop-smoke-/);
    expect(existsSync(first) && existsSync(second)).toBe(true);
  });
});
