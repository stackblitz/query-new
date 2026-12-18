import { spawn } from 'node:child_process';
import path from 'node:path';

/** @import { Writable } from 'node:stream' */

// scripts/migrate.mjs's exit code for a database a newer version migrated.
export const SCHEMA_NEWER_EXIT_CODE = 2;

/** The database is newer than this app: the fix is updating the app. */
export class SchemaNewerError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'SchemaNewerError';
  }
}

/**
 * `node scripts/migrate.mjs --desktop` from the server's directory, with
 * Electron's binary as Node (env carries ELECTRON_RUN_AS_NODE), before the
 * server starts: it refuses an older database, and the migrator a newer one.
 * @param {{ serverDir: string; env: Record<string, string>; log?: Writable; execPath?: string }} options
 */
export function migrateDatabase({ serverDir, env, log, execPath = process.execPath }) {
  return new Promise((resolve, reject) => {
    const child = spawn(execPath, [path.join('scripts', 'migrate.mjs'), '--desktop'], {
      cwd: serverDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    /** @param {Buffer} chunk */
    const keep = (chunk) => {
      log?.write(chunk);
      output = (output + chunk.toString('utf8')).slice(-8_000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) return resolve(undefined);
      if (code === SCHEMA_NEWER_EXIT_CODE) {
        // schemaNewerMessage in scripts/migrate.mjs, which names the server as its logs do.
        const message = /Update query\.new to continue:[^\n]*/.exec(output)?.[0].replace('query.new', 'Query');
        return reject(new SchemaNewerError(message ?? 'Update Query to continue: a newer version migrated this database.'));
      }
      const tail = output.trim().split(/\r?\n/).slice(-20).join('\n');
      reject(new Error(`Migrating the database failed (${code ?? signal}).\n\n${tail}`));
    });
  });
}
