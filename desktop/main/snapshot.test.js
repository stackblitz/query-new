import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_DIR, SNAPSHOT_NOTE, snapshotBeforeUpdate, snapshotServed } from './snapshot.js';

/** @type {string} */
let userDataDir;
/** @type {string} */
let postgresDir;
beforeEach(() => {
  userDataDir = mkdtempSync(path.join(tmpdir(), 'qd-snapshot-'));
  postgresDir = path.join(userDataDir, 'postgres');
  mkdirSync(path.join(postgresDir, 'base'), { recursive: true });
  writeFileSync(path.join(postgresDir, 'PG_VERSION'), '16\n');
  writeFileSync(path.join(postgresDir, 'base', '1'), 'rows as 0.1.0 left them');
});
afterEach(() => rmSync(userDataDir, { recursive: true, force: true }));

const now = new Date('2027-01-05T10:00:00Z');
const snapshot = (/** @type {Partial<Parameters<typeof snapshotBeforeUpdate>[0]>} */ over = {}) => snapshotBeforeUpdate({ userDataDir, postgresDir, lastVersion: '0.1.0', version: '0.2.0', now, ...over });
const copyOf = (/** @type {string[]} */ ...parts) => path.join(userDataDir, SNAPSHOT_DIR, ...parts);

describe('snapshotBeforeUpdate', () => {
  it('copies the database aside before another version opens it, and says from which to which', () => {
    expect(snapshot()).toBe('copied');
    expect(readFileSync(copyOf('postgres', 'base', '1'), 'utf8')).toBe('rows as 0.1.0 left them');
    expect(JSON.parse(readFileSync(copyOf(SNAPSHOT_NOTE), 'utf8'))).toEqual({ from: '0.1.0', to: '0.2.0', at: '2027-01-05T10:00:00.000Z' });
    // The live folder is untouched.
    expect(readFileSync(path.join(postgresDir, 'base', '1'), 'utf8')).toBe('rows as 0.1.0 left them');
  });

  it('keeps one copy: the next update replaces it', () => {
    snapshot();
    snapshotServed({ userDataDir, version: '0.2.0', now });
    writeFileSync(path.join(postgresDir, 'base', '1'), 'rows as 0.2.0 left them');
    expect(snapshot({ lastVersion: '0.2.0', version: '0.3.0' })).toBe('copied');
    expect(readFileSync(copyOf('postgres', 'base', '1'), 'utf8')).toBe('rows as 0.2.0 left them');
    expect(readdirSync(userDataDir).sort()).toEqual(['postgres', SNAPSHOT_DIR]);
  });

  it('keeps the copy an update that never finished made: a second one would be of a half-migrated database', () => {
    expect(snapshot()).toBe('copied');
    // 0.2.0's migration stopped halfway: the database is changed, and the last version still 0.1.0.
    writeFileSync(path.join(postgresDir, 'base', '1'), 'rows half migrated');
    expect(snapshot()).toBe('kept');
    expect(readFileSync(copyOf('postgres', 'base', '1'), 'utf8')).toBe('rows as 0.1.0 left them');
    // A later version tried after that failure: still the only good copy.
    expect(snapshot({ version: '0.3.0' })).toBe('kept');
    expect(readFileSync(copyOf('postgres', 'base', '1'), 'utf8')).toBe('rows as 0.1.0 left them');
    expect(JSON.parse(readFileSync(copyOf(SNAPSHOT_NOTE), 'utf8'))).toEqual({ from: '0.1.0', to: '0.2.0', at: '2027-01-05T10:00:00.000Z' });
  });

  it('replaces a copy once the update it was made for has finished, or when it is not a whole copy', () => {
    snapshot();
    snapshotServed({ userDataDir, version: '0.2.0', now: new Date('2027-01-05T10:01:00Z') });
    expect(JSON.parse(readFileSync(copyOf(SNAPSHOT_NOTE), 'utf8'))).toEqual({ from: '0.1.0', to: '0.2.0', at: '2027-01-05T10:00:00.000Z', migratedAt: '2027-01-05T10:01:00.000Z' });
    // Noted once: another version's start, or a second call, changes nothing.
    snapshotServed({ userDataDir, version: '0.3.0' });
    snapshotServed({ userDataDir, version: '0.2.0' });
    expect(JSON.parse(readFileSync(copyOf(SNAPSHOT_NOTE), 'utf8')).migratedAt).toBe('2027-01-05T10:01:00.000Z');
    // Someone went back to 0.1.0 with that copy, worked on, and updates again: a new copy, of the newer rows.
    writeFileSync(path.join(postgresDir, 'base', '1'), 'rows after going back');
    expect(snapshot()).toBe('copied');
    expect(readFileSync(copyOf('postgres', 'base', '1'), 'utf8')).toBe('rows after going back');
    // A copy whose database was moved out (going back, as the README says) is no copy to keep.
    rmSync(copyOf('postgres'), { recursive: true });
    expect(snapshot()).toBe('copied');
    expect(existsSync(copyOf('postgres', 'PG_VERSION'))).toBe(true);
  });

  it('clears what a copy cut short left behind, and notes nothing where there is no copy', () => {
    mkdirSync(path.join(userDataDir, `${SNAPSHOT_DIR}.4242.tmp`, 'postgres'), { recursive: true });
    snapshotServed({ userDataDir, version: '0.2.0' });
    expect(existsSync(copyOf())).toBe(false);
    expect(snapshot()).toBe('copied');
    expect(readdirSync(userDataDir).sort()).toEqual(['postgres', SNAPSHOT_DIR]);
  });

  it('copies nothing on a first start, or when the version is the one that last opened it', () => {
    expect(snapshot({ lastVersion: undefined })).toBe('none');
    expect(snapshot({ lastVersion: '0.2.0' })).toBe('none');
    rmSync(postgresDir, { recursive: true });
    expect(snapshot()).toBe('none');
    expect(existsSync(copyOf())).toBe(false);
  });

  it('leaves the copy alone when an older version starts: it is what someone going back needs', () => {
    snapshot();
    writeFileSync(path.join(postgresDir, 'base', '1'), 'rows as 0.2.0 left them');
    // 0.1.0 again, before the folders were swapped back: the migrator refuses the database, and the copy is still 0.1.0's.
    expect(snapshot({ lastVersion: '0.2.0', version: '0.1.0' })).toBe('none');
    expect(snapshot({ lastVersion: '0.2.0', version: '0.2.0-rc.1' })).toBe('none');
    expect(readFileSync(copyOf('postgres', 'base', '1'), 'utf8')).toBe('rows as 0.1.0 left them');
    // Versions with no order (a build from a checkout): copied when they differ.
    expect(snapshot({ lastVersion: 'dev', version: '0.2.0' })).toBe('copied');
  });

  it("stops the start rather than copy the files of a Postgres that still runs, or go on without a copy", () => {
    writeFileSync(path.join(postgresDir, 'postmaster.pid'), '4242\n');
    expect(() => snapshot()).toThrow("Query 0.2.0 didn't start, because it couldn't copy your data aside first: a database process from an earlier start still holds it. Nothing was changed: 0.1.0 can still open it.");
    expect(existsSync(copyOf())).toBe(false);
    // The same version needs no copy, so nothing stops it.
    expect(snapshot({ lastVersion: '0.2.0' })).toBe('none');
  });

  it('stops the start, and keeps the last good copy, when the copy fails', () => {
    snapshot();
    const failed = () =>
      snapshot({
        lastVersion: '0.2.0',
        version: '0.3.0',
        copy: () => {
          throw new Error('ENOSPC: no space left on device');
        },
      });
    expect(failed).toThrow("Query 0.3.0 didn't start, because it couldn't copy your data aside first (ENOSPC: no space left on device). Nothing was changed: 0.2.0 can still open it.");
    expect(JSON.parse(readFileSync(copyOf(SNAPSHOT_NOTE), 'utf8')).from).toBe('0.1.0');
    expect(readdirSync(userDataDir).sort()).toEqual(['postgres', SNAPSHOT_DIR]);
  });
});
