import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_DATABASE,
  APP_ROLE,
  appDatabaseUrl,
  appRoleStatements,
  assertMsvcRuntime,
  checkDataDir,
  ensureAppDatabase,
  freePort,
  hydratePostgresSymlinks,
  pgCtlStartArgs,
  pgCtlStopArgs,
  postgresFlags,
  postmasterStatus,
  processAlive,
  processCommand,
  readPostmasterPid,
  recoverPostmasterPid,
  runPgCtl,
  startEmbeddedPostgres,
  stopIfRunning,
  stopPostmaster,
  withPrivateTmpdir,
} from './postgres.js';

const PASSWORD = 'p'.repeat(64);

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qd-pg-'));
  dirs.push(dir);
  return dir;
};

describe('appRoleStatements', () => {
  it("sets the app role up as scripts/db/non-superuser-roles.sql does: no superuser, no RLS bypass", () => {
    const sql = appRoleStatements(PASSWORD).join(';\n');
    expect(sql).toMatch(/ALTER ROLE querynew LOGIN NOSUPERUSER CREATEROLE CREATEDB NOBYPASSRLS NOREPLICATION INHERIT PASSWORD 'p{64}'/);
    expect(sql).not.toMatch(/(?<!NO)SUPERUSER\b(?!_)|(?<!NO)BYPASSRLS/);
    expect(sql).toContain('GRANT pg_checkpoint, pg_monitor, pg_signal_backend, pg_use_reserved_connections TO querynew_rds_superuser');
    expect(sql).toContain('GRANT querynew_rds_superuser TO querynew');
  });

  it('takes generated passwords only', () => {
    expect(() => appRoleStatements("x'; DROP ROLE postgres; --" + 'x'.repeat(32))).toThrow(/generated secret/);
    expect(() => appRoleStatements('short')).toThrow(/generated secret/);
  });
});

describe('connection', () => {
  it('connects the app as its role to its database on 127.0.0.1', () => {
    expect(appDatabaseUrl({ port: 54321, password: 'abc_-1' })).toBe('postgres://querynew:abc_-1@127.0.0.1:54321/querynew');
  });

  it('listens on 127.0.0.1 only, with no Unix socket', () => {
    expect(postgresFlags()).toEqual(['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=']);
  });

  it('freePort hands out a port that can be bound', async () => {
    const port = await freePort();
    await new Promise((resolve, reject) => {
      const server = net.createServer().once('error', reject);
      server.listen(port, '127.0.0.1', () => server.close(resolve));
    });
  });
});

describe('checkDataDir', () => {
  it('is fresh when missing or empty, existing at Postgres 16', () => {
    const dir = tempDir();
    expect(checkDataDir(path.join(dir, 'missing'))).toBe('fresh');
    expect(checkDataDir(dir)).toBe('fresh');
    writeFileSync(path.join(dir, 'PG_VERSION'), '16\n');
    expect(checkDataDir(dir)).toBe('existing');
  });

  it("refuses another major, and a directory that isn't a database", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'PG_VERSION'), '17\n');
    expect(() => checkDataDir(dir)).toThrow(/Postgres 17; this version of Query runs Postgres 16/);
    const other = tempDir();
    writeFileSync(path.join(other, 'notes.txt'), '');
    expect(() => checkDataDir(other)).toThrow(/no PG_VERSION/);
  });
});

describe('recoverPostmasterPid', () => {
  /** @param {number} pid */
  function dataDirWithPid(pid) {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'postmaster.pid'), `${pid}\n${dir}\n1733400000\n54321\n\n127.0.0.1\n  1234  5678\nready\n`);
    return dir;
  }
  const stop = vi.fn(async () => {});
  beforeEach(() => stop.mockClear());

  it('reads the PID, data directory and port', () => {
    const dir = dataDirWithPid(4242);
    expect(readPostmasterPid(dir)).toMatchObject({ pid: 4242, dataDir: dir, port: 54321 });
    expect(readPostmasterPid(tempDir())).toBeNull();
  });

  it('does nothing without a postmaster.pid', async () => {
    expect(await recoverPostmasterPid({ dataDir: tempDir(), stop })).toBe('none');
  });

  it("removes one whose process is gone", async () => {
    const dir = dataDirWithPid(4242);
    expect(await recoverPostmasterPid({ dataDir: dir, isAlive: () => false, stop })).toBe('removed');
    expect(existsSync(path.join(dir, 'postmaster.pid'))).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it('removes one whose PID now belongs to another program (reused after a restart)', async () => {
    const dir = dataDirWithPid(4242);
    const result = await recoverPostmasterPid({ dataDir: dir, isAlive: () => true, commandOf: async () => '/Applications/Slack.app/Contents/MacOS/Slack', stop });
    expect(result).toBe('removed');
    expect(existsSync(path.join(dir, 'postmaster.pid'))).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it('does not take another data directory\'s postmaster for ours', async () => {
    const dir = dataDirWithPid(4242);
    const result = await recoverPostmasterPid({ dataDir: dir, isAlive: () => true, commandOf: async () => '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main', stop });
    expect(result).toBe('removed');
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops our own postmaster orphaned by a crashed launch', async () => {
    const dir = dataDirWithPid(4242);
    const command = `/x/node_modules/@embedded-postgres/darwin-arm64/native/bin/postgres -D ${dir} -p 54321 -c listen_addresses=127.0.0.1`;
    expect(await recoverPostmasterPid({ dataDir: dir, isAlive: () => true, commandOf: async () => command, stop })).toBe('stopped');
    expect(stop).toHaveBeenCalledWith(4242);
  });

  describe("where a command line can't be read (Windows), pg_ctl says whose the PID is", () => {
    const windows = { isAlive: () => true, commandOf: async () => null, stop };
    const stopByPgCtl = vi.fn(async () => {});
    beforeEach(() => stopByPgCtl.mockClear());

    it('stops our own postmaster orphaned by a crashed launch, with pg_ctl', async () => {
      const dir = dataDirWithPid(4242);
      expect(await recoverPostmasterPid({ dataDir: dir, ...windows, statusOf: async () => 'running', stopByPgCtl })).toBe('stopped');
      expect(stopByPgCtl).toHaveBeenCalledWith(dir);
      expect(stop).not.toHaveBeenCalled();
    });

    it("removes the file when the PID is another program's now", async () => {
      const dir = dataDirWithPid(4242);
      expect(await recoverPostmasterPid({ dataDir: dir, ...windows, statusOf: async () => 'stopped', stopByPgCtl })).toBe('removed');
      expect(existsSync(path.join(dir, 'postmaster.pid'))).toBe(false);
      expect(stopByPgCtl).not.toHaveBeenCalled();
    });

    it("keeps it when pg_ctl can't say either: Postgres decides", async () => {
      const dir = dataDirWithPid(4242);
      expect(await recoverPostmasterPid({ dataDir: dir, ...windows, statusOf: async () => 'unknown', stopByPgCtl })).toBe('kept');
      expect(existsSync(path.join(dir, 'postmaster.pid'))).toBe(true);
      expect(stopByPgCtl).not.toHaveBeenCalled();
    });

    it('reads pg_ctl status by its exit code: 0 running, 3 not, anything else unknown', async () => {
      /** @param {unknown} error */
      const run = (error) => /** @type {any} */ (vi.fn((_file, _args, _options, callback) => callback(error)));
      const pgCtl = '/x/bin/pg_ctl';
      const running = run(null);
      expect(await postmasterStatus('/data', { pgCtl, run: running })).toBe('running');
      expect(running.mock.calls[0].slice(0, 2)).toEqual([pgCtl, ['status', '-D', '/data']]);
      expect(await postmasterStatus('/data', { pgCtl, run: run(Object.assign(new Error('exit 3'), { code: 3 })) })).toBe('stopped');
      expect(await postmasterStatus('/data', { pgCtl, run: run(Object.assign(new Error('exit 4'), { code: 4 })) })).toBe('unknown');
      expect(await postmasterStatus('/data', { pgCtl, run: run(Object.assign(new Error('spawn'), { code: 'ENOENT' })) })).toBe('unknown');
    });
  });

  it("stops Postgres only while its postmaster runs: embedded-postgres's stop() never returns once it exited", async () => {
    const postgres = { stop: vi.fn(async () => {}) };
    await stopIfRunning(postgres, dataDirWithPid(4242), () => false);
    await stopIfRunning(postgres, tempDir(), () => true);
    expect(postgres.stop).not.toHaveBeenCalled();
    await stopIfRunning(postgres, dataDirWithPid(4242), () => true);
    expect(postgres.stop).toHaveBeenCalledOnce();
  });
});

describe('withPrivateTmpdir', () => {
  it('points os.tmpdir() at the directory for the call, then restores it', async () => {
    const { tmpdir: osTmpdir } = await import('node:os');
    const before = osTmpdir();
    const dir = path.join(tempDir(), 'private');
    const inside = await withPrivateTmpdir(dir, async () => osTmpdir());
    expect(inside).toBe(dir);
    expect(osTmpdir()).toBe(before);
  });

  it("removes the password file initdb was given: one a killed start left, and one a failed call leaves", async () => {
    const dir = path.join(tempDir(), 'private');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'pg-password-left'), 'secret\n');
    writeFileSync(path.join(dir, 'other-file'), 'kept');
    const failed = withPrivateTmpdir(dir, async () => {
      // Gone before initdb writes its own.
      expect(readdirSync(dir)).toEqual(['other-file']);
      writeFileSync(path.join(dir, 'pg-password-new'), 'secret\n');
      throw new Error('initdb was killed');
    });
    await expect(failed).rejects.toThrow('initdb was killed');
    expect(readdirSync(dir)).toEqual(['other-file']);
  });
});

/** A pg client double: answers role and database lookups, records the rest. */
function fakeClient({ databaseExists = false, role = { rolsuper: false, rolbypassrls: false } } = {}) {
  /** @type {string[]} */
  const queries = [];
  return {
    queries,
    connect: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    query: vi.fn(async (/** @type {string} */ text) => {
      queries.push(text);
      if (text.startsWith('SELECT 1 FROM pg_database')) return { rows: databaseExists ? [{ '?column?': 1 }] : [] };
      if (text.startsWith('SELECT rolsuper')) return { rows: [role] };
      return { rows: [] };
    }),
  };
}

describe('ensureAppDatabase', () => {
  it('creates the role, then the database it owns', async () => {
    const client = fakeClient();
    await ensureAppDatabase(client, PASSWORD);
    expect(client.queries).toContain(`CREATE DATABASE ${APP_DATABASE} OWNER ${APP_ROLE} ENCODING 'UTF8'`);
    expect(client.queries).toContain(`ALTER DATABASE ${APP_DATABASE} OWNER TO ${APP_ROLE}`);
  });

  it('leaves an existing database, re-asserting its owner', async () => {
    const client = fakeClient({ databaseExists: true });
    await ensureAppDatabase(client, PASSWORD);
    expect(client.queries.some((q) => q.startsWith('CREATE DATABASE'))).toBe(false);
    expect(client.queries).toContain(`ALTER DATABASE ${APP_DATABASE} OWNER TO ${APP_ROLE}`);
  });

  it('refuses a role that is a superuser or bypasses RLS', async () => {
    await expect(ensureAppDatabase(fakeClient({ role: { rolsuper: true, rolbypassrls: false } }), PASSWORD)).rejects.toThrow(/bypass row-level security/);
    await expect(ensureAppDatabase(fakeClient({ role: { rolsuper: false, rolbypassrls: true } }), PASSWORD)).rejects.toThrow(/bypass row-level security/);
  });
});

// embedded-postgres itself can't run here (initdb needs shared memory the test
// sandbox may not have): its class is replaced, the calls around it are real.
const embedded = vi.hoisted(() => ({ instances: /** @type {any[]} */ ([]), client: /** @type {any} */ (null), startError: /** @type {unknown} */ (null) }));
vi.mock('embedded-postgres', () => ({
  default: class {
    /** @param {Record<string, unknown>} options */
    constructor(options) {
      this.options = options;
      this.tmpdirAtInit = /** @type {string | null} */ (null);
      this.initialise = vi.fn(async () => {
        this.tmpdirAtInit = process.env.TMPDIR ?? null;
        mkdirSync(/** @type {string} */ (options.databaseDir), { recursive: true });
        writeFileSync(path.join(/** @type {string} */ (options.databaseDir), 'PG_VERSION'), '16\n');
      });
      this.start = vi.fn(async () => {
        if (embedded.startError !== null) throw embedded.startError;
        // As the postmaster does, with a live PID: this test's.
        const dataDir = /** @type {string} */ (options.databaseDir);
        this.pidFileAtStart = existsSync(path.join(dataDir, 'postmaster.pid'));
        writeFileSync(path.join(dataDir, 'postmaster.pid'), `${process.pid}\n${dataDir}\n0\n${options.port}\n`);
      });
      this.stop = vi.fn(async () => {});
      this.getPgClient = vi.fn(() => embedded.client);
      embedded.instances.push(this);
    }
  },
}));

// pg_ctl's binaries package for this platform, and spawn faked only while a
// test sets pgCtlRun.exitCode (runPgCtl's own tests spawn for real).
const binaries = vi.hoisted(() => ({ pgCtl: '/fake/native/bin/pg_ctl' }));
vi.mock(`@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`, () => ({
  get pg_ctl() {
    return binaries.pgCtl;
  },
}));
const pgCtlRun = vi.hoisted(() => ({ calls: /** @type {string[][]} */ ([]), exitCode: /** @type {((args: string[]) => number) | null} */ (null) }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = /** @type {typeof import('node:child_process')} */ (await importOriginal());
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    spawn: (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ options) => {
      const exitCode = pgCtlRun.exitCode;
      if (!exitCode) return actual.spawn(command, args, options);
      pgCtlRun.calls.push(args);
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', exitCode(args), null));
      return child;
    },
  };
});

describe('startEmbeddedPostgres', () => {
  beforeEach(() => {
    embedded.instances.length = 0;
    embedded.client = fakeClient();
    embedded.startError = null;
    pgCtlRun.calls.length = 0;
  });
  afterEach(() => {
    pgCtlRun.exitCode = null;
  });
  const options = () => {
    const root = tempDir();
    return { dataDir: path.join(root, 'postgres'), superuserPassword: 's'.repeat(64), appPassword: PASSWORD, privateTmpDir: path.join(root, 'tmp'), log: () => {}, serverLogFile: path.join(root, 'postgres-server.log'), usePgCtl: false };
  };

  it('initialises a new data directory (password file in the private tmp), starts, and sets up the app role', async () => {
    const opts = options();
    const db = await startEmbeddedPostgres(opts);
    const [pg] = embedded.instances;
    expect(pg.options).toMatchObject({
      databaseDir: opts.dataDir,
      user: 'postgres',
      password: 's'.repeat(64),
      authMethod: 'scram-sha-256',
      persistent: true,
      autoRehydrateSymlinks: true,
      postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories='],
      initdbFlags: ['--encoding=UTF8', '--locale=C'],
    });
    expect(pg.initialise).toHaveBeenCalledOnce();
    expect(pg.tmpdirAtInit).toBe(opts.privateTmpDir);
    expect(pg.getPgClient).toHaveBeenCalledWith('postgres', '127.0.0.1');
    expect(embedded.client.queries.some((/** @type {string} */ q) => q.startsWith('ALTER ROLE querynew'))).toBe(true);
    expect(embedded.client.end).toHaveBeenCalled();
    expect(db.databaseUrl).toBe(`postgres://querynew:${PASSWORD}@127.0.0.1:${pg.options.port}/querynew`);
    await db.stop();
    expect(pg.stop).toHaveBeenCalled();
  });

  it('starts an existing one without initdb, clearing a stale postmaster.pid', async () => {
    const opts = options();
    mkdirSync(opts.dataDir, { recursive: true });
    writeFileSync(path.join(opts.dataDir, 'PG_VERSION'), '16\n');
    writeFileSync(path.join(opts.dataDir, 'postmaster.pid'), `999999999\n${opts.dataDir}\n0\n5432\n`);
    await startEmbeddedPostgres(opts);
    expect(embedded.instances[0].initialise).not.toHaveBeenCalled();
    expect(embedded.instances[0].pidFileAtStart).toBe(false);
  });

  it('stops Postgres again when the role setup fails', async () => {
    embedded.client = fakeClient({ role: { rolsuper: true, rolbypassrls: false } });
    await expect(startEmbeddedPostgres(options())).rejects.toThrow(/bypass row-level security/);
    expect(embedded.instances[0].stop).toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('makes the binaries package links npm skipped before starting', async () => {
    const pkg = fakeBinariesPackage();
    const saved = binaries.pgCtl;
    binaries.pgCtl = path.join(pkg, 'native', 'bin', 'pg_ctl');
    /** @type {string[]} */
    const logged = [];
    try {
      await startEmbeddedPostgres({ ...options(), log: (message) => logged.push(message) });
    } finally {
      binaries.pgCtl = saved;
    }
    expect(lstatSync(path.join(pkg, 'native', 'lib', 'libicuuc.so.60')).isSymbolicLink()).toBe(true);
    expect(logged).toContain(`Made 2 library links in ${pkg} (npm didn't run its install script)`);
  });

  it("says Postgres didn't start when it exits (embedded-postgres rejects with nothing)", async () => {
    embedded.startError = undefined;
    await expect(startEmbeddedPostgres(options())).rejects.toThrow("Postgres didn't start.");
  });

  it('stops the postmaster pg_ctl may have left running when its start fails (e.g. its wait timed out)', async () => {
    pgCtlRun.exitCode = (args) => (args[0] === 'start' ? 1 : 0);
    const opts = { ...options(), usePgCtl: true };
    await expect(startEmbeddedPostgres(opts)).rejects.toThrow(/Postgres didn't start: pg_ctl start failed \(1\)/);
    expect(pgCtlRun.calls.map((args) => args[0])).toEqual(['start', 'stop']);
    expect(pgCtlRun.calls[1]).toEqual(pgCtlStopArgs(opts.dataDir));
  });
});

/** An @embedded-postgres/<platform> folder as npm leaves it without its postinstall: the manifest, no links. */
function fakeBinariesPackage() {
  const pkg = tempDir();
  mkdirSync(path.join(pkg, 'native', 'lib'), { recursive: true });
  mkdirSync(path.join(pkg, 'native', 'bin'), { recursive: true });
  writeFileSync(path.join(pkg, 'native', 'lib', 'libicuuc.so.60.2'), 'lib');
  writeFileSync(path.join(pkg, 'native', 'lib', 'libpq.so.5.16'), 'lib');
  writeFileSync(
    path.join(pkg, 'native', 'pg-symlinks.json'),
    JSON.stringify([
      { source: 'native/lib/libicuuc.so.60.2', target: 'native/lib/libicuuc.so.60' },
      { source: 'native/lib/libpq.so.5.16', target: 'native/lib/libpq.so.5' },
    ]),
  );
  return pkg;
}

describe('hydratePostgresSymlinks', () => {
  it.skipIf(process.platform === 'win32')('makes the missing links, relative to their folder, and is idempotent', () => {
    const pkg = fakeBinariesPackage();
    expect(hydratePostgresSymlinks(pkg)).toBe(2);
    expect(readlinkSync(path.join(pkg, 'native', 'lib', 'libicuuc.so.60'))).toBe('libicuuc.so.60.2');
    expect(readlinkSync(path.join(pkg, 'native', 'lib', 'libpq.so.5'))).toBe('libpq.so.5.16');
    expect(hydratePostgresSymlinks(pkg)).toBe(0);
  });

  it('does nothing for an empty manifest (macOS, Windows) or none', () => {
    const pkg = tempDir();
    expect(hydratePostgresSymlinks(pkg)).toBe(0);
    mkdirSync(path.join(pkg, 'native'));
    writeFileSync(path.join(pkg, 'native', 'pg-symlinks.json'), '[]');
    expect(hydratePostgresSymlinks(pkg)).toBe(0);
  });

  it('refuses a source or target outside the package, and a missing source', () => {
    for (const entry of [
      { source: 'native/lib/libicuuc.so.60.2', target: '../escaped' },
      { source: '/etc/passwd', target: 'native/lib/passwd' },
      { source: 'native/lib/libicuuc.so.60.2' },
    ]) {
      const pkg = fakeBinariesPackage();
      writeFileSync(path.join(pkg, 'native', 'pg-symlinks.json'), JSON.stringify([entry]));
      expect(() => hydratePostgresSymlinks(pkg)).toThrow(/names a file outside it/);
    }
    const pkg = fakeBinariesPackage();
    writeFileSync(path.join(pkg, 'native', 'pg-symlinks.json'), JSON.stringify([{ source: 'native/lib/libgone.so.1', target: 'native/lib/libgone.so' }]));
    expect(() => hydratePostgresSymlinks(pkg)).toThrow(/incomplete \(native[\\/]lib[\\/]libgone\.so\.1 is missing\)/);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)("names the folder when it can't write the links", () => {
    const pkg = fakeBinariesPackage();
    const lib = path.join(pkg, 'native', 'lib');
    chmodSync(lib, 0o555);
    try {
      expect(() => hydratePostgresSymlinks(pkg)).toThrow(`Query couldn't finish setting up its database files in ${pkg} (EACCES)`);
    } finally {
      chmodSync(lib, 0o755);
    }
  });
});

describe('pg_ctl (Windows)', () => {
  it('starts Postgres with the same flags and a log file of its own, and stops it with a fast shutdown', () => {
    expect(pgCtlStartArgs({ dataDir: 'C:\\Users\\Ada\\AppData\\Roaming\\query-desktop\\postgres', port: 55432, logFile: 'C:\\logs\\postgres-server.log' })).toEqual([
      'start', '-D', 'C:\\Users\\Ada\\AppData\\Roaming\\query-desktop\\postgres', '-l', 'C:\\logs\\postgres-server.log', '-w',
      '-o', '-p 55432 -c listen_addresses=127.0.0.1 -c unix_socket_directories=',
    ]);
    expect(pgCtlStopArgs('/data/postgres')).toEqual(['stop', '-D', '/data/postgres', '-m', 'fast', '-w']);
  });

  it('settles when pg_ctl exits, with what it printed and the end of the log on a failure', async () => {
    const logFile = path.join(tempDir(), 'postgres-server.log');
    writeFileSync(logFile, 'FATAL:  lock file "postmaster.pid" already exists\n');
    await expect(runPgCtl(process.execPath, ['-e', 'process.exit(0)'], logFile)).resolves.toBeUndefined();
    await expect(runPgCtl(process.execPath, ['-e', "console.error('pg_ctl: could not start server'); process.exit(1)"], logFile)).rejects.toThrow(
      /pg_ctl -e failed \(1\): pg_ctl: could not start server\n\nFATAL: {2}lock file/,
    );
  });
});

describe('stopPostmaster, processAlive and processCommand, on real processes', () => {
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  afterEach(() => children.splice(0).forEach((child) => child.kill('SIGKILL')));
  /** A Node process that says "up" once its handlers are set. @param {string} handlers */
  const running = (handlers) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', `${handlers}; console.log('up'); setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'ignore'] });
      children.push(child);
      child.once('error', reject);
      child.stdout?.once('data', () => resolve(/** @type {number} */ (child.pid)));
    });

  it('stops a process with the fast-shutdown signal', async () => {
    const pid = /** @type {number} */ (await running("process.on('SIGINT', () => process.exit(0))"));
    expect(processAlive(pid)).toBe(true);
    await stopPostmaster(pid, { graceMs: 10_000 });
    expect(processAlive(pid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('goes on to an immediate shutdown when the first signal is ignored', async () => {
    const pid = /** @type {number} */ (await running("process.on('SIGINT', () => {})"));
    await stopPostmaster(pid, { graceMs: 200, quitMs: 10_000 });
    expect(processAlive(pid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')("says so when it won't stop either way", async () => {
    const pid = /** @type {number} */ (await running("process.on('SIGINT', () => {}); process.on('SIGQUIT', () => {})"));
    await expect(stopPostmaster(pid, { graceMs: 100, quitMs: 200 })).rejects.toThrow(`The previous Postgres (PID ${pid}) didn't stop.`);
    expect(processAlive(pid)).toBe(true);
  });

  it('reads a command line with ps, and nothing where there is none to read', async () => {
    /** @param {unknown} error @param {string} [stdout] */
    const ps = (error, stdout = '') => /** @type {any} */ (vi.fn((_file, _args, callback) => callback(error, stdout)));
    const found = ps(null, '/x/bin/postgres -D /data -p 5432\n');
    expect(await processCommand(4242, { platform: 'linux', run: found })).toBe('/x/bin/postgres -D /data -p 5432');
    expect(found.mock.calls[0].slice(0, 2)).toEqual(['ps', ['-p', '4242', '-o', 'command=']]);
    // No such process, an empty answer, Windows, and a sandbox where ps may not run at all.
    expect(await processCommand(4242, { platform: 'linux', run: ps(new Error('exit 1')) })).toBeNull();
    expect(await processCommand(4242, { platform: 'darwin', run: ps(null, '\n') })).toBeNull();
    expect(await processCommand(4242, { platform: 'win32', run: found })).toBeNull();
    const forbidden = /** @type {any} */ (vi.fn(() => {
      throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
    }));
    expect(await processCommand(4242, { platform: 'linux', run: forbidden })).toBeNull();
  });

  it('knows a process that is gone from one that runs', async () => {
    const pid = /** @type {number} */ (await running(''));
    expect(processAlive(pid)).toBe(true);
    children[0].kill('SIGKILL');
    await new Promise((resolve) => children[0].once('exit', resolve));
    expect(processAlive(pid)).toBe(false);
    // On a real system, ps then has nothing to say either.
    expect(await processCommand(pid)).toBeNull();
  });

  it("takes pg_ctl's word where ps can't be run, as on Windows", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'postmaster.pid'), `4242\n${dir}\n0\n5432\n`);
    const stopByPgCtl = vi.fn(async () => {});
    expect(await recoverPostmasterPid({ dataDir: dir, isAlive: () => true, commandOf: (pid) => processCommand(pid, { platform: 'linux', run: /** @type {any} */ (() => { throw new Error('spawn EPERM'); }) }), statusOf: async () => 'running', stopByPgCtl })).toBe('stopped');
    expect(stopByPgCtl).toHaveBeenCalledWith(dir);
  });

  it("doesn't let a pg_ctl that can't be run pass for an answer", async () => {
    const forbidden = /** @type {any} */ (() => {
      throw new Error('spawn EPERM');
    });
    expect(await postmasterStatus('/data', { pgCtl: '/x/bin/pg_ctl', run: forbidden })).toBe('unknown');
  });
});

describe('hydratePostgresSymlinks, with a damaged package', () => {
  it("says the file list can't be read, or isn't one, and to reinstall", () => {
    const pkg = tempDir();
    mkdirSync(path.join(pkg, 'native'));
    writeFileSync(path.join(pkg, 'native', 'pg-symlinks.json'), '{ not json');
    expect(() => hydratePostgresSymlinks(pkg)).toThrow(/file list in .* is unreadable: .*Reinstall Query\./);
    writeFileSync(path.join(pkg, 'native', 'pg-symlinks.json'), '{"source":"a","target":"b"}');
    expect(() => hydratePostgresSymlinks(pkg)).toThrow(/is not a list\. Reinstall Query\./);
  });
});

describe('assertMsvcRuntime', () => {
  it('asks nothing of macOS and Linux', () => {
    expect(() => assertMsvcRuntime({ platform: 'darwin', env: {} })).not.toThrow();
    expect(() => assertMsvcRuntime({ platform: 'linux', env: {} })).not.toThrow();
  });

  it('names what to install on a Windows without the Visual C++ runtime, and passes once it is there', () => {
    const systemRoot = tempDir();
    expect(() => assertMsvcRuntime({ platform: 'win32', env: { SystemRoot: systemRoot } })).toThrow(
      "Query needs the Microsoft Visual C++ Redistributable (x64), which this computer doesn't have: install it from https://aka.ms/vs/17/release/vc_redist.x64.exe, then try again.",
    );
    mkdirSync(path.join(systemRoot, 'System32'));
    writeFileSync(path.join(systemRoot, 'System32', 'vcruntime140.dll'), '');
    expect(() => assertMsvcRuntime({ platform: 'win32', env: { SystemRoot: systemRoot } })).not.toThrow();
  });
});
