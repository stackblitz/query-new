import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SMOKE_EMAIL, isSmokeRun, runSmoke } from './smoke.js';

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
        if (firstRun === 'failed') options.log("[query-desktop] The first setup step wasn't done for you: The server didn't sign smoke@example.com in (HTTP 200).");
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
    await expect(runSmoke({ dir, serverDir: '/server', ...deps })).rejects.toThrow(/The first setup step ended "failed", not "saved"\.\n.*didn't sign smoke@example\.com in/);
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
