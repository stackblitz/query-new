import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SchemaNewerError, migrateDatabase } from './migrate.js';

// Stands in for scripts/migrate.mjs: prints its args and cwd, exits with EXIT.
const FAKE_MIGRATE = `
console.log('args', process.argv.slice(2).join(' '), 'cwd', process.cwd(), 'db', process.env.DATABASE_URL);
if (process.env.EXIT === '2') console.error('Database migration failed: Error: Update query.new to continue: a newer version migrated this database (schema 2; this version\\'s is 1).');
if (process.env.EXIT === '1') console.error('Database migration failed: connect ECONNREFUSED');
process.exitCode = Number(process.env.EXIT || 0);
`;

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function serverDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'qd-migrate-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'scripts'));
  writeFileSync(path.join(dir, 'scripts', 'migrate.mjs'), FAKE_MIGRATE);
  return dir;
}

/** @param {Record<string, string>} env */
function run(env) {
  const dir = serverDir();
  /** @type {Buffer[]} */
  const chunks = [];
  const log = /** @type {import('node:stream').Writable} */ (/** @type {unknown} */ ({ write: (/** @type {Buffer} */ c) => chunks.push(c) }));
  const done = migrateDatabase({ serverDir: dir, env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://db', ...env }, log });
  return { dir, done, output: () => Buffer.concat(chunks).toString('utf8') };
}

describe('migrateDatabase', () => {
  it('runs scripts/migrate.mjs --desktop from the server directory', async () => {
    const { dir, done, output } = run({});
    await expect(done).resolves.toBeUndefined();
    expect(output()).toContain('args --desktop');
    expect(output()).toContain(path.basename(dir));
    expect(output()).toContain('db postgres://db');
  });

  it('exit 2 is a database newer than the app: "Update Query"', async () => {
    const error = await run({ EXIT: '2' }).done.catch((e) => e);
    expect(error).toBeInstanceOf(SchemaNewerError);
    expect(error.message).toBe("Update Query to continue: a newer version migrated this database (schema 2; this version's is 1).");
  });

  it('any other failure carries the end of its output', async () => {
    const error = await run({ EXIT: '1' }).done.catch((e) => e);
    expect(error).not.toBeInstanceOf(SchemaNewerError);
    expect(error.message).toMatch(/Migrating the database failed \(1\)[\s\S]*ECONNREFUSED/);
  });
});

describe('migrateDatabase, when the migrator ends oddly', () => {
  /** @param {string} script */
  function withMigrator(script) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-migrate-'));
    dirs.push(dir);
    mkdirSync(path.join(dir, 'scripts'));
    writeFileSync(path.join(dir, 'scripts', 'migrate.mjs'), script);
    return migrateDatabase({ serverDir: dir, env: { PATH: process.env.PATH ?? '' }, execPath: process.execPath });
  }

  it('still says to update when a newer schema is refused without the sentence it looks for', async () => {
    const error = await withMigrator('process.exitCode = 2;').catch((e) => e);
    expect(error).toBeInstanceOf(SchemaNewerError);
    expect(error.message).toBe('Update Query to continue: a newer version migrated this database.');
  });

  it.skipIf(process.platform === 'win32')('names the signal when the migrator is killed', async () => {
    const error = await withMigrator("process.kill(process.pid, 'SIGKILL'); setInterval(() => {}, 1000);").catch((e) => e);
    expect(error.message).toMatch(/^Migrating the database failed \(SIGKILL\)\./);
  });

  it("fails when the binary to run it with can't be started", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qd-migrate-'));
    dirs.push(dir);
    await expect(migrateDatabase({ serverDir: dir, env: {}, execPath: path.join(dir, 'no-such-electron') })).rejects.toThrow('ENOENT');
  });
});
