import { execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/**
 * The app's database: Postgres from the `embedded-postgres` package, its
 * data in the app's user data folder, listening on a random port of
 * 127.0.0.1 only (no Unix socket), started before the server and stopped after
 * it. The app connects as a role set up the way scripts/db/non-superuser-roles.sql
 * sets up the one CI migrates as, never as the superuser.
 */

/**
 * The Postgres major the app runs on: the one CI migrates (checks.yml) and
 * self-host bundles (selfhost/docker-compose.yml). A data directory another
 * major initialised can't be opened without pg_upgrade, so it is refused.
 */
export const PG_MAJOR = '16';
export const SUPERUSER = 'postgres';
/** The app's role and database: named as the self-host bundle's (selfhost/docker-compose.yml). */
export const APP_ROLE = 'querynew';
export const APP_DATABASE = 'querynew';
// Stands in for a managed Postgres's admin role (RDS's rds_superuser), as query_rds_superuser does in the script.
const GRANTS_ROLE = 'querynew_rds_superuser';

// UTF8 whatever the user's locale (a GUI app often has none, which initdb
// turns into SQL_ASCII); the C locale exists on every platform.
const INITDB_FLAGS = ['--encoding=UTF8', '--locale=C'];

// Generated passwords only (hex or base64url): nothing to escape, and nothing
// else gets near a role's SQL.
const GENERATED = /^[A-Za-z0-9_-]{32,}$/;

/**
 * Statements that create or re-assert the app's role, as superuser. Run at
 * every start, like the script, so a crash between initdb and here, or a hand
 * edit, can't leave it a superuser or able to bypass RLS. Not a superuser, not
 * BYPASSRLS: the app's connection is as a managed database's. (RLS itself is still shadow
 * everywhere, drizzle/0075: policies exist but no table enables them.)
 * @param {string} password
 * @returns {string[]}
 */
export function appRoleStatements(password) {
  if (!GENERATED.test(password)) throw new Error('The app role password must be a generated secret (32+ characters of A-Z a-z 0-9 _ -).');
  return [
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${GRANTS_ROLE}') THEN CREATE ROLE ${GRANTS_ROLE} NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN CREATE ROLE ${APP_ROLE} LOGIN; END IF;
END $$`,
    `ALTER ROLE ${APP_ROLE} LOGIN NOSUPERUSER CREATEROLE CREATEDB NOBYPASSRLS NOREPLICATION INHERIT PASSWORD '${password}'`,
    // The predefined roles RDS grants rds_superuser on Postgres 16, as in the script.
    `GRANT pg_checkpoint, pg_monitor, pg_signal_backend, pg_use_reserved_connections TO ${GRANTS_ROLE}`,
    `GRANT ${GRANTS_ROLE} TO ${APP_ROLE}`,
  ];
}

/** The server's and the migrator's DATABASE_URL. */
export function appDatabaseUrl(/** @type {{ port: number; password: string }} */ { port, password }) {
  return `postgres://${APP_ROLE}:${encodeURIComponent(password)}@127.0.0.1:${port}/${APP_DATABASE}`;
}

/** Loopback TCP only: no other computer, and no Unix socket in a shared /tmp. */
export function postgresFlags() {
  return ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories='];
}

/**
 * "fresh" for a data directory initdb may create (missing or empty),
 * "existing" for one of PG_MAJOR; throws for anything else.
 * @param {string} dataDir
 * @returns {'fresh' | 'existing'}
 */
export function checkDataDir(dataDir) {
  const versionFile = path.join(dataDir, 'PG_VERSION');
  if (existsSync(versionFile)) {
    const major = readFileSync(versionFile, 'utf8').trim();
    if (major !== PG_MAJOR) {
      throw new Error(`The database in ${dataDir} is Postgres ${major}; this version of Query runs Postgres ${PG_MAJOR} and can't open it.`);
    }
    return 'existing';
  }
  if (existsSync(dataDir) && readdirSync(dataDir).length > 0) {
    throw new Error(`${dataDir} isn't empty but holds no Postgres database (no PG_VERSION): move it aside to start a new one.`);
  }
  return 'fresh';
}

/**
 * postmaster.pid's first lines: PID, data directory, start time, port.
 * @param {string} dataDir
 */
export function readPostmasterPid(dataDir) {
  const file = path.join(dataDir, 'postmaster.pid');
  if (!existsSync(file)) return null;
  const [pid, dir, , port] = readFileSync(file, 'utf8').split(/\r?\n/);
  return { file, pid: Number(pid), dataDir: dir, port: Number(port) };
}

/** @param {number} pid */
export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, as another user's.
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * A process's command line, or null where it can't be read: on Windows, and
 * wherever `ps` can't be run or knows no such process.
 * @param {number} pid
 * @param {{ platform?: string; run?: typeof execFile }} [options]
 * @returns {Promise<string | null>}
 */
export function processCommand(pid, { platform = process.platform, run = execFile } = {}) {
  if (platform === 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      run('ps', ['-p', String(pid), '-o', 'command='], (error, stdout) => resolve(error ? null : String(stdout).trim() || null));
    } catch {
      // A sandbox that forbids ps throws here, rather than in the callback.
      resolve(null);
    }
  });
}

/**
 * SIGINT (fast shutdown), then SIGQUIT (immediate: recovery replays the WAL
 * at the next start) if it is still up after `graceMs`.
 * @param {number} pid
 * @param {{ graceMs?: number; quitMs?: number; isAlive?: (pid: number) => boolean }} [options]
 */
export async function stopPostmaster(pid, { graceMs = 20_000, quitMs = 5_000, isAlive = processAlive } = {}) {
  /** @param {number} ms */
  const waitForExit = async (ms) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
      if (!isAlive(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return !isAlive(pid);
  };
  process.kill(pid, 'SIGINT');
  if (await waitForExit(graceMs)) return;
  process.kill(pid, 'SIGQUIT');
  if (!(await waitForExit(quitMs))) throw new Error(`The previous Postgres (PID ${pid}) didn't stop.`);
}

/**
 * Whether a postmaster runs on a data directory, as `pg_ctl status` says
 * (exit 0: one does, 3: none). pg_ctl asks the process itself, so where a
 * command line can't be read (Windows) it still tells a postmaster from
 * another program that got its PID.
 * @param {string} dataDir
 * @param {{ pgCtl?: string; run?: typeof execFile }} [options]
 * @returns {Promise<'running' | 'stopped' | 'unknown'>}
 */
export async function postmasterStatus(dataDir, { pgCtl, run = execFile } = {}) {
  /** @type {string} */
  let binary;
  try {
    binary = pgCtl ?? (await pgCtlPath());
  } catch {
    return 'unknown';
  }
  return new Promise((resolve) => {
    try {
      run(binary, ['status', '-D', dataDir], { windowsHide: true, timeout: 15_000 }, (error) => {
        if (!error) resolve('running');
        else resolve(error.code === 3 ? 'stopped' : 'unknown');
      });
    } catch {
      resolve('unknown');
    }
  });
}

/** pg_ctl's fast shutdown of the postmaster on a data directory. @param {string} dataDir */
async function stopWithPgCtl(dataDir) {
  await runPgCtl(await pgCtlPath(), pgCtlStopArgs(dataDir), '');
}

/**
 * Clears what a previous launch left in postmaster.pid, before Postgres
 * starts and refuses it:
 * - "removed": its PID is gone, or now another program's (PIDs are reused
 *   after a restart, and Postgres then takes the file for a running server).
 *   Removing it is safe: Postgres keeps a shared-memory interlock besides the
 *   file, and refuses a data directory a live postmaster still uses.
 * - "stopped": it is our own postmaster, orphaned by a shell that crashed
 *   (the single-instance lock means no running app owns it). Known by its
 *   command line, or by pg_ctl where that can't be read (Windows, a sandbox
 *   without ps).
 * - "kept": the PID is alive and neither could say whose it is: Postgres
 *   decides.
 * @param {{
 *   dataDir: string;
 *   isAlive?: (pid: number) => boolean;
 *   commandOf?: (pid: number) => Promise<string | null>;
 *   stop?: (pid: number) => Promise<void>;
 *   statusOf?: (dataDir: string) => Promise<'running' | 'stopped' | 'unknown'>;
 *   stopByPgCtl?: (dataDir: string) => Promise<void>;
 * }} options
 * @returns {Promise<'none' | 'removed' | 'stopped' | 'kept'>}
 */
export async function recoverPostmasterPid({ dataDir, isAlive = processAlive, commandOf = processCommand, stop = stopPostmaster, statusOf = postmasterStatus, stopByPgCtl = stopWithPgCtl }) {
  const lock = readPostmasterPid(dataDir);
  if (!lock) return 'none';
  if (Number.isInteger(lock.pid) && lock.pid > 0 && isAlive(lock.pid)) {
    const command = await commandOf(lock.pid);
    if (command === null) {
      const status = await statusOf(dataDir);
      if (status === 'unknown') return 'kept';
      if (status === 'running') {
        await stopByPgCtl(dataDir);
        return 'stopped';
      }
    } else if (/postgres/.test(command) && command.includes(`-D ${dataDir}`)) {
      // embedded-postgres starts it as `<bin>/postgres -D <dataDir> -p <port> ...`.
      await stop(lock.pid);
      return 'stopped';
    }
  }
  rmSync(lock.file, { force: true });
  return 'removed';
}

/**
 * embedded-postgres's stop(), skipped once the postmaster is gone (killed, or
 * it shut down by itself): stop() waits for an exit event its child already
 * sent, and would never return, hanging the app's quit.
 * @param {{ stop: () => Promise<void> }} postgres
 * @param {string} dataDir
 * @param {(pid: number) => boolean} [isAlive]
 */
export async function stopIfRunning(postgres, dataDir, isAlive = processAlive) {
  const lock = readPostmasterPid(dataDir);
  if (!lock || !Number.isInteger(lock.pid) || lock.pid <= 0 || !isAlive(lock.pid)) return;
  await postgres.stop();
}

/**
 * pg_ctl's arguments on Windows. Postgres refuses to run with
 * administrator rights ("Execution of PostgreSQL by a user with administrative
 * permissions is not permitted"), which an elevated terminal and CI runners
 * have, and embedded-postgres starts postgres.exe directly, then stops it with
 * `taskkill /f` (no clean shutdown). pg_ctl starts it with those rights
 * dropped (a restricted token; initdb drops them by itself) and stops it with
 * a fast shutdown. Its output goes to `logFile`: the postmaster outlives pg_ctl.
 * @param {{ dataDir: string; port: number; logFile: string }} options
 */
export function pgCtlStartArgs({ dataDir, port, logFile }) {
  return ['start', '-D', dataDir, '-l', logFile, '-w', '-o', ['-p', String(port), ...postgresFlags()].join(' ')];
}

/** @param {string} dataDir */
export function pgCtlStopArgs(dataDir) {
  return ['stop', '-D', dataDir, '-m', 'fast', '-w'];
}

/**
 * Runs pg_ctl; rejects with what it printed and the end of the log. Settled
 * on exit, not on close: the postmaster it starts inherits its output
 * handles on Windows and keeps them open.
 * @param {string} pgCtl
 * @param {string[]} args
 * @param {string} logFile
 */
export function runPgCtl(pgCtl, args, logFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(pgCtl, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    /** @param {Buffer} chunk */
    const keep = (chunk) => (output = (output + chunk.toString('utf8')).slice(-4_000));
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.once('error', (error) => reject(new Error(`pg_ctl couldn't run: ${error.message}`)));
    child.once('exit', (code, signal) => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (code === 0) return resolve(undefined);
      const log = existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).slice(-10).join('\n') : '';
      reject(new Error(`pg_ctl ${args[0]} failed (${code ?? signal}): ${output.trim()}${log ? `\n\n${log}` : ''}`));
    });
  });
}

// embedded-postgres resolves its binaries package the same way (dist/binary.js), but doesn't export pg_ctl's path.
async function pgCtlPath() {
  const name = process.platform === 'win32' ? 'windows' : process.platform;
  const { pg_ctl: pgCtl } = await import(`@embedded-postgres/${name}-${process.arch}`);
  return /** @type {string} */ (pgCtl);
}

/**
 * Makes the library links the binaries package lists in
 * native/pg-symlinks.json (libicuuc.so.60 -> libicuuc.so.60.2, ...), as its
 * postinstall (scripts/hydrate-symlinks.js) does: npm 11 runs no install
 * scripts unless allowed, so a plain `npm i -g` leaves them out and Postgres
 * can't load its libraries. Only the Linux packages list any (macOS's and
 * Windows's manifests are empty in 16.16.0-beta.19). Idempotent: a target
 * already there is left alone. Every source and target must be inside
 * `packageRoot`, so a manifest can't make the app write anywhere else.
 * Unlike the package's script, a link it can't make (a folder installed by
 * another user) is an error naming the folder, not a silent skip.
 * @param {string} packageRoot the @embedded-postgres/<platform>-<arch> folder
 * @returns {number} the links made
 */
export function hydratePostgresSymlinks(packageRoot) {
  const root = path.resolve(packageRoot);
  /** @type {unknown} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(root, 'native', 'pg-symlinks.json'), 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return 0;
    throw new Error(`The database's file list in ${root} is unreadable: ${error instanceof Error ? error.message : String(error)}. Reinstall Query.`);
  }
  if (!Array.isArray(manifest)) throw new Error(`The database's file list in ${root} is not a list. Reinstall Query.`);
  const inside = (/** @type {string} */ p) => p.startsWith(root + path.sep);
  let made = 0;
  for (const entry of manifest) {
    const source = typeof entry?.source === 'string' ? path.resolve(root, entry.source) : '';
    const target = typeof entry?.target === 'string' ? path.resolve(root, entry.target) : '';
    if (!inside(source) || !inside(target)) throw new Error(`The database's file list in ${root} names a file outside it: ${JSON.stringify(entry)}.`);
    try {
      lstatSync(target);
      continue;
    } catch {
      // Missing: made below.
    }
    if (!existsSync(source)) throw new Error(`The database's files in ${root} are incomplete (${path.relative(root, source)} is missing). Reinstall Query.`);
    try {
      symlinkSync(path.relative(path.dirname(target), source), target);
      made++;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'EEXIST') continue;
      throw new Error(
        `Query couldn't finish setting up its database files in ${root} (${code ?? String(error)}). ` +
          'If another user (or sudo) installed it, install it again as yourself.',
      );
    }
  }
  return made;
}

// initdb, pg_ctl and postgres are MSVC builds on Windows that load
// VCRUNTIME140.dll. The package doesn't carry it, and Windows has it only once
// something installed the Visual C++ Redistributable: without it each exits
// with STATUS_DLL_NOT_FOUND and prints nothing. Checked first, so the error
// says what to install.
export const MSVC_RUNTIME_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';

/**
 * Throws on Windows when System32 has no VCRUNTIME140.dll, where the
 * Redistributable installs it.
 * @param {{ platform?: string; env?: Record<string, string | undefined> }} [options]
 */
export function assertMsvcRuntime({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return;
  if (existsSync(path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'vcruntime140.dll'))) return;
  throw new Error(`Query needs the Microsoft Visual C++ Redistributable (x64), which this computer doesn't have: install it from ${MSVC_RUNTIME_URL}, then try again.`);
}

/** A free port on 127.0.0.1, picked by the OS. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {net.AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

/**
 * Runs `fn` with os.tmpdir() in `dir` (mode 0700). embedded-postgres writes
 * the superuser password to os.tmpdir() for initdb's --pwfile, world-readable
 * by default, and /tmp is shared on Linux. It removes that file when initdb
 * ends, but not when the app is quit or killed meanwhile: what such a start
 * left is removed here, before and after.
 * @template T
 * @param {string} dir
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withPrivateTmpdir(dir, fn) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const removePasswordFiles = () => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('pg-password-')) rmSync(path.join(dir, name), { force: true });
    }
  };
  removePasswordFiles();
  const names = /** @type {const} */ (['TMPDIR', 'TMP', 'TEMP']);
  const saved = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = dir;
  try {
    return await fn();
  } finally {
    removePasswordFiles();
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
  }
}

/**
 * @typedef {object} PgClient
 * @property {() => Promise<unknown>} connect
 * @property {(text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>} query
 * @property {() => Promise<unknown>} end
 */

/**
 * The app's role and database, as superuser; refuses a role that could
 * bypass RLS.
 * @param {PgClient} client connected to the cluster's postgres database
 * @param {string} appPassword
 */
export async function ensureAppDatabase(client, appPassword) {
  for (const statement of appRoleStatements(appPassword)) await client.query(statement);
  const { rows } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [APP_DATABASE]);
  if (rows.length === 0) await client.query(`CREATE DATABASE ${APP_DATABASE} OWNER ${APP_ROLE} ENCODING 'UTF8'`);
  // As on a managed Postgres, where the app's user owns the database it was created with.
  await client.query(`ALTER DATABASE ${APP_DATABASE} OWNER TO ${APP_ROLE}`);
  const { rows: [role] } = await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [APP_ROLE]);
  if (!role || role.rolsuper || role.rolbypassrls) throw new Error(`The role ${APP_ROLE} can bypass row-level security; refusing to start the app as it.`);
}

/**
 * @typedef {object} EmbeddedDatabase
 * @property {string} databaseUrl as the app role
 * @property {() => Promise<void>} stop
 */

/**
 * Initialises the data directory on first use, clears a stale
 * postmaster.pid, starts Postgres and sets up the app's role and database.
 * @param {{
 *   dataDir: string;
 *   superuserPassword: string;
 *   appPassword: string;
 *   privateTmpDir: string;
 *   log: (message: string) => void;
 *   serverLogFile: string;
 *   usePgCtl?: boolean;
 * }} options `serverLogFile`: Postgres's own output when pg_ctl starts it
 *   (`usePgCtl`, on Windows: pgCtlStartArgs)
 * @returns {Promise<EmbeddedDatabase>}
 */
export async function startEmbeddedPostgres({ dataDir, superuserPassword, appPassword, privateTmpDir, log, serverLogFile, usePgCtl = process.platform === 'win32' }) {
  if (!GENERATED.test(superuserPassword)) throw new Error('The Postgres superuser password must be a generated secret.');
  assertMsvcRuntime();
  const state = checkDataDir(dataDir);
  // Before both starts: pg_ctl's (Windows) skips embedded-postgres's own check.
  const pgCtlBinary = await pgCtlPath();
  const binariesRoot = path.resolve(path.dirname(pgCtlBinary), '..', '..');
  const linked = hydratePostgresSymlinks(binariesRoot);
  if (linked > 0) log(`Made ${linked} library links in ${binariesRoot} (npm didn't run its install script)`);
  // Imported here: it registers exit hooks in the process that loads it,
  // which only a start needs (ready-checks.js imports this file for less).
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = await freePort();
  const postgres = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: SUPERUSER,
    password: superuserPassword,
    authMethod: 'scram-sha-256',
    persistent: true,
    initdbFlags: INITDB_FLAGS,
    postgresFlags: postgresFlags(),
    // hydratePostgresSymlinks did it above; kept as the library's own fallback.
    autoRehydrateSymlinks: true,
    onLog: (message) => log(String(message)),
    onError: (error) => log(`[error] ${error instanceof Error ? error.message : String(error)}`),
  });

  if (state === 'fresh') {
    mkdirSync(path.dirname(dataDir), { recursive: true });
    log(`Creating the database in ${dataDir}`);
    await withPrivateTmpdir(privateTmpDir, () => postgres.initialise());
  } else {
    const recovered = await recoverPostmasterPid({ dataDir });
    if (recovered !== 'none') log(`postmaster.pid from an earlier launch: ${recovered}`);
  }

  /** @type {{ stop: () => Promise<void> }} */
  let running = postgres;
  /** @type {string | null} */
  let pgCtl = null;
  try {
    if (usePgCtl) {
      pgCtl = pgCtlBinary;
      await runPgCtl(pgCtl, pgCtlStartArgs({ dataDir, port, logFile: serverLogFile }), serverLogFile);
      running = {
        stop: async () => {
          await runPgCtl(/** @type {string} */ (pgCtl), pgCtlStopArgs(dataDir), serverLogFile);
        },
      };
    } else {
      await postgres.start();
    }
  } catch (error) {
    // pg_ctl start -w fails on its wait timing out too, leaving the postmaster
    // running with nothing to stop it.
    if (pgCtl) await runPgCtl(pgCtl, pgCtlStopArgs(dataDir), serverLogFile).catch(() => {});
    // embedded-postgres rejects with nothing when Postgres exits: its reason is in the log.
    throw new Error(`Postgres didn't start${error instanceof Error ? `: ${error.message}` : ''}.`);
  }
  const client = postgres.getPgClient('postgres', '127.0.0.1');
  try {
    await client.connect();
    await ensureAppDatabase(client, appPassword);
  } catch (error) {
    await stopIfRunning(running, dataDir);
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
  return { databaseUrl: appDatabaseUrl({ port, password: appPassword }), stop: () => stopIfRunning(running, dataDir) };
}
