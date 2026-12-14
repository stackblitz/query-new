import { afterEach, describe, expect, it, vi } from 'vitest';
import journal from '../../../drizzle/meta/_journal.json';
import { checkSchemaVersionAtStartup, compareSchemaVersion, readSchemaVersion } from './schema-version';

const migrations = [{ when: 100 }, { when: 200 }, { when: 300 }];
const APP_VERSION = journal.entries.at(-1)!.when;

describe('compareSchemaVersion', () => {
  it('is current when every migration is recorded', () => {
    expect(compareSchemaVersion(migrations, ['100', '200', '300'])).toEqual({ status: 'current', dbVersion: 300, appVersion: 300 });
  });

  it('is older with nothing recorded, or a migration missing before the latest', () => {
    expect(compareSchemaVersion(migrations, [])).toEqual({ status: 'older', dbVersion: null, appVersion: 300 });
    expect(compareSchemaVersion(migrations, [100, 300])).toEqual({ status: 'older', dbVersion: 300, appVersion: 300 });
  });

  it('is newer with a migration recorded after the last one it knows, even with one missing', () => {
    expect(compareSchemaVersion(migrations, [100, 200, 300, 400])).toEqual({ status: 'newer', dbVersion: 400, appVersion: 300 });
    expect(compareSchemaVersion(migrations, [100, 400])).toMatchObject({ status: 'newer' });
  });

  // A renumbered migration's old timestamp or another branch's.
  it('ignores unknown migrations recorded before its last one', () => {
    expect(compareSchemaVersion(migrations, [100, 150, 200, 300])).toMatchObject({ status: 'current' });
  });
});

describe('readSchemaVersion', () => {
  it('reads an unmigrated database as older without querying the missing table', async () => {
    const query = vi.fn(async () => ({ rows: [{ present: false }] }));
    expect(await readSchemaVersion(query)).toEqual({ status: 'older', dbVersion: null, appVersion: APP_VERSION });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("compares the recorded created_at (pg's bigint strings) with the bundled journal", async () => {
    const created = journal.entries.map((entry) => ({ created_at: String(entry.when) }));
    const query = vi.fn(async (text: string) => ({ rows: text.includes('to_regclass') ? [{ present: true }] : created }));
    expect(await readSchemaVersion(query)).toEqual({ status: 'current', dbVersion: APP_VERSION, appVersion: APP_VERSION });
  });
});

describe('checkSchemaVersionAtStartup', () => {
  afterEach(() => vi.unstubAllEnvs());

  const recorded = (whens: number[]) =>
    vi.fn(async (text: string) => ({
      rows: text.includes('to_regclass') ? [{ present: true }] : whens.map((when) => ({ created_at: String(when) })),
    }));
  const all = journal.entries.map((entry) => entry.when);

  it.each([undefined, 'server'])('queries nothing in server mode (QN_MODE=%s), whatever the database', async (mode) => {
    vi.stubEnv('QN_MODE', mode);
    const query = recorded([...all, APP_VERSION + 1]);
    await expect(checkSchemaVersionAtStartup(query)).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a newer database in desktop mode', async () => {
    vi.stubEnv('QN_MODE', 'desktop');
    await expect(checkSchemaVersionAtStartup(recorded([...all, APP_VERSION + 1]))).rejects.toThrow(/^Update query\.new to continue/);
  });

  it('refuses an older database in desktop mode, naming the migrate step', async () => {
    vi.stubEnv('QN_MODE', 'desktop');
    await expect(checkSchemaVersionAtStartup(recorded(all.slice(0, -1)))).rejects.toThrow('node scripts/migrate.mjs --desktop');
  });

  it('starts on a current database in desktop mode', async () => {
    vi.stubEnv('QN_MODE', 'desktop');
    await expect(checkSchemaVersionAtStartup(recorded(all))).resolves.toBeUndefined();
  });
});
