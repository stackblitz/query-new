import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareFirstRun } from './first-run.js';
import { migrateDatabase } from './migrate.js';
import { freePort, startEmbeddedPostgres } from './postgres.js';
import { appUrlFor, migrateEnv, newTrustedHeader, serverEnv } from './server-env.js';
import { startServer, stopServer, waitForHealth } from './server-process.js';

/**
 * `query-desktop --smoke`: checks that an install starts, for CI on every OS
 * and for anyone checking theirs. In a temporary folder, it answers the setup
 * screen through its own page (index.js setupScreenAnswers), runs a start as
 * index.js does (the embedded Postgres, `migrate.mjs --desktop`, the server
 * under Electron's Node, its ready probe), then does what a first run does:
 * signs in as the shell and saves Company & sign-in (first-run.js), and has a
 * window that is never shown open signed in (index.js windowSignsIn).
 * Then it stops everything. Its secrets are generated in memory and dropped
 * with the folder: no safeStorage, so no keychain prompt, and nothing of an
 * installed app (its folder, secrets.bin, port 4317) is read or touched. A
 * real start never comes here: index.js takes this path only for the flag.
 */
export const SMOKE_FLAG = '--smoke';
export const SMOKE_NAME = 'Smoke';
// What the setup screen makes of that name (setup-wizard.js localEmail): the run signs in as it.
export const SMOKE_EMAIL = 'smoke@desktop.localhost';

/** @param {string[]} argv */
export function isSmokeRun(argv) {
  return argv.includes(SMOKE_FLAG);
}

/** The smoke's folder: its database, its logs and Electron's own profile. */
export function smokeDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'query-desktop-smoke-'));
}

/** Throwaway, in memory only; hex, as secrets.js generates them. */
const throwaway = () => randomBytes(32).toString('hex');

/** @param {string} file */
const tailOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-20).join('\n') : '');

/**
 * Resolves once every step passed and everything stopped; rejects with what
 * failed, keeping `dir` (its logs) then.
 * @param {{
 *   dir: string;
 *   serverDir: string;
 *   say?: (message: string) => void;
 *   startPostgres?: typeof startEmbeddedPostgres;
 *   migrate?: typeof migrateDatabase;
 *   start?: typeof startServer;
 *   waitReady?: typeof waitForHealth;
 *   stop?: typeof stopServer;
 *   firstRun?: typeof prepareFirstRun;
 *   setupCheck?: (dir: string) => Promise<string>;
 *   windowCheck?: (identity: { origin: string; header: string; email: string; cookies: [string, string][] }) => Promise<string>;
 * }} options setupCheck, windowCheck: index.js's, which need Electron; left out, those steps are skipped
 */
export async function runSmoke({
  dir,
  serverDir,
  say = (message) => console.log(`[query-desktop] ${message}`),
  startPostgres = startEmbeddedPostgres,
  migrate = migrateDatabase,
  start = startServer,
  waitReady = waitForHealth,
  stop = stopServer,
  firstRun = prepareFirstRun,
  setupCheck,
  windowCheck,
}) {
  const postgresLogFile = path.join(dir, 'postgres.log');
  const postgresLog = createWriteStream(postgresLogFile, { flags: 'a' });
  const log = createWriteStream(path.join(dir, 'server.log'), { flags: 'a' });
  /** @type {import('./postgres.js').EmbeddedDatabase | null} */
  let postgres = null;
  /** @type {import('./server-process.js').ServerHandle | null} */
  let server = null;
  /** @type {unknown} */
  let failure = null;
  try {
    say(`Smoke test in ${dir}`);
    if (setupCheck) say(`The setup screen ${await setupCheck(dir)}.`);
    postgres = await startPostgres({
      dataDir: path.join(dir, 'postgres'),
      superuserPassword: throwaway(),
      appPassword: throwaway(),
      privateTmpDir: path.join(dir, 'tmp'),
      log: (message) => postgresLog.write(message.endsWith('\n') ? message : `${message}\n`),
      serverLogFile: path.join(dir, 'postgres-server.log'),
    });
    say('Postgres started.');
    await migrate({ serverDir, env: migrateEnv(postgres.databaseUrl), log });
    say('Database migrated.');
    // Not the app's port: an installed app may be running.
    const port = await freePort();
    const origin = appUrlFor(port);
    const header = newTrustedHeader();
    server = start({
      serverDir,
      log,
      env: serverEnv({
        port,
        databaseUrl: postgres.databaseUrl,
        authSecret: throwaway(),
        encryptionSecret: throwaway(),
        trustedHeader: header,
        ownerEmail: SMOKE_EMAIL,
        pyodideCacheDir: path.join(dir, 'pyodide-packages'),
      }),
    });
    const url = `${origin}/api/health?probe=ready`;
    await waitReady({ url, server });
    say(`The server is ready (${url}).`);

    /** @type {string[]} */
    const lines = [];
    const { outcome, cookies } = await firstRun({ appUrl: origin, header, email: SMOKE_EMAIL, log: (line) => lines.push(line) });
    if (outcome !== 'saved') throw new Error(`The first setup step ended "${outcome}", not "saved".${lines.length > 0 ? `\n${lines.join('\n')}` : ''}`);
    say('Signed in as the shell, and saved Company & sign-in.');

    if (windowCheck) say(`A window ${await windowCheck({ origin, header, email: SMOKE_EMAIL, cookies })}.`);
  } catch (error) {
    failure = error;
  }
  try {
    if (server) await stop(server);
    if (postgres) await postgres.stop();
    if (server || postgres) say('Stopped.');
  } catch (error) {
    failure ??= new Error(`Stopping failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await Promise.all([log, postgresLog].map((stream) => new Promise((resolve) => stream.end(resolve))));
  if (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    // Postgres's reasons are in its log, not in the error.
    const postgresTail = postgres ? '' : tailOf(postgresLogFile);
    throw new Error(`The smoke test failed: ${message}${postgresTail ? `\n\npostgres.log:\n${postgresTail}` : ''}\n\nIts logs: ${dir}`);
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    // Windows: Electron's own processes may still hold its profile's files.
    say(`Passed, but ${dir} wasn't removed: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  say('Passed.');
}
