import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compareVersions } from './updates.js';

/**
 * A copy of the database folder before a newer version first opens it. A
 * newer version may migrate the database, and an older one can't open it
 * after that (scripts/migrate.mjs --desktop refuses a newer schema), so
 * without the copy an update that goes wrong has no way back. One copy is
 * kept: each update replaces the last. Taken at start, with Postgres stopped,
 * whichever way the new version got installed (the app's own update, or npm
 * by hand). An older version than the last takes none: it is someone going
 * back, and the copy they are going back to must stay.
 * A copy is replaced only once the update it was made for has finished
 * (snapshotServed): a migration that stopped halfway leaves the database
 * changed and the last version unchanged, and a second copy then would
 * replace the only good one with the half-migrated one.
 * Going back is in README.md, "Going back to the previous version".
 */

export const SNAPSHOT_DIR = 'postgres-before-update';
export const SNAPSHOT_NOTE = 'QUERY_SNAPSHOT.json';

/**
 * Whether `version` comes after `last`. Versions that can't be ordered count
 * as newer when they differ: a copy too many is the safe mistake.
 * @param {string} version
 * @param {string} last
 */
function isNewer(version, last) {
  try {
    return compareVersions(version, last) > 0;
  } catch {
    return version !== last;
  }
}

/**
 * @param {{
 *   userDataDir: string;
 *   postgresDir: string;
 *   lastVersion: string | undefined;
 *   version: string;
 *   now?: Date;
 *   copy?: (from: string, to: string) => void;
 * }} options lastVersion: the app version that last migrated this database (config.js)
 * @returns {'none' | 'copied' | 'kept'} none: a first start, the same version, or an older one;
 *   kept: the copy an earlier, unfinished start of this update made is the one to keep
 */
export function snapshotBeforeUpdate({ userDataDir, postgresDir, lastVersion, version, now = new Date(), copy = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true }) }) {
  if (!lastVersion || !isNewer(version, lastVersion) || !existsSync(path.join(postgresDir, 'PG_VERSION'))) return 'none';
  // A Postgres an earlier start left behind still holds the folder (postgres.js
  // recoverPostmasterPid couldn't tell): a copy of files being written is no copy.
  if (existsSync(path.join(postgresDir, 'postmaster.pid'))) {
    throw new Error(
      `Query ${version} didn't start, because it couldn't copy your data aside first: a database process from an earlier start still holds it. ` +
        `Nothing was changed: ${lastVersion} can still open it. Restart your computer, then open Query again.`,
    );
  }
  const target = path.join(userDataDir, SNAPSHOT_DIR);
  // What a copy cut short left behind (a quit, a crash): never a whole copy.
  for (const name of existsSync(userDataDir) ? readdirSync(userDataDir) : []) {
    if (name.startsWith(`${SNAPSHOT_DIR}.`) && name.endsWith('.tmp')) rmSync(path.join(userDataDir, name), { recursive: true, force: true });
  }
  const existing = readNote(target);
  if (existing?.from === lastVersion && existing.migratedAt === undefined && existsSync(path.join(target, 'postgres', 'PG_VERSION'))) return 'kept';
  const work = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(work, { recursive: true, mode: 0o700 });
    copy(postgresDir, path.join(work, 'postgres'));
    writeFileSync(path.join(work, SNAPSHOT_NOTE), JSON.stringify({ from: lastVersion, to: version, at: now.toISOString() }, null, 2) + '\n', { mode: 0o600 });
    // Whole or not at all: the last good copy stays until this one is complete.
    rmSync(target, { recursive: true, force: true });
    renameSync(work, target);
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(
      `Query ${version} didn't start, because it couldn't copy your data aside first (${error instanceof Error ? error.message : String(error)}). ` +
        `Nothing was changed: ${lastVersion} can still open it. Free some disk space, then open Query again.`,
    );
  }
  return 'copied';
}

/** @param {string} target @returns {Record<string, unknown> | null} the copy's note, or null without a readable one */
function readNote(target) {
  try {
    const note = JSON.parse(readFileSync(path.join(target, SNAPSHOT_NOTE), 'utf8'));
    return typeof note === 'object' && note !== null ? note : null;
  } catch {
    return null;
  }
}

/**
 * Notes on the copy that the update it was made for finished: `version` has
 * migrated the database. The next update replaces it. Without a copy, nothing.
 * @param {{ userDataDir: string; version: string; now?: Date }} options
 */
export function snapshotServed({ userDataDir, version, now = new Date() }) {
  const target = path.join(userDataDir, SNAPSHOT_DIR);
  const note = readNote(target);
  if (!note || note.to !== version || note.migratedAt !== undefined) return;
  writeFileSync(path.join(target, SNAPSHOT_NOTE), JSON.stringify({ ...note, migratedAt: now.toISOString() }, null, 2) + '\n', { mode: 0o600 });
}
