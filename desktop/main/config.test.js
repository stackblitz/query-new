import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONFIG_FILE, defaultConfig, parseConfig, readConfig, restoredWindow, updateConfig } from './config.js';

/** @type {string} */
let dir;
beforeEach(() => (dir = mkdtempSync(path.join(os.tmpdir(), 'query-desktop-config-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = () => path.join(dir, CONFIG_FILE);

describe('readConfig', () => {
  it('starts from the defaults when there is no file, and says so', () => {
    expect(readConfig(dir)).toEqual({ config: defaultConfig(), file: file(), existed: false });
    expect(defaultConfig()).toEqual({ version: 1, profile: null, port: 4317, window: null });
  });

  it('reads a written config back', () => {
    updateConfig(dir, { profile: { email: 'ada@desktop.localhost', name: ' Ada Lovelace ' }, lastVersion: '0.1.0', guidedSetupOpened: true });
    expect(readConfig(dir).config).toEqual({
      version: 1,
      profile: { email: 'ada@desktop.localhost', name: 'Ada Lovelace' },
      port: 4317,
      window: null,
      lastVersion: '0.1.0',
      guidedSetupOpened: true,
    });
  });

  it('names the file when it is not JSON', () => {
    writeFileSync(file(), '{ nope');
    expect(() => readConfig(dir)).toThrow(`${file()} is not valid JSON`);
  });
});

describe('parseConfig', () => {
  it('refuses a config a newer app wrote, rather than misread it', () => {
    expect(() => parseConfig({ version: 2 }, 'config.json')).toThrow('was written by a newer version of Query: update Query to continue.');
    expect(() => parseConfig({ version: 0 }, 'config.json')).toThrow('"version" must be 1');
    expect(() => parseConfig([], 'config.json')).toThrow('it must hold a JSON object');
  });

  it('names the key of a bad value', () => {
    expect(() => parseConfig({ version: 1, profile: { email: 'not an email' } }, 'c')).toThrow('"profile.email" must be an email address');
    expect(() => parseConfig({ version: 1, profile: { email: 'a@b.co', name: 7 } }, 'c')).toThrow('"profile.name" must be a name');
    expect(() => parseConfig({ version: 1, port: 80 }, 'c')).toThrow('"port":');
  });

  it('drops a blank name, what it does not know and conveniences it cannot read, keeping the rest', () => {
    const config = parseConfig({ version: 1, profile: { email: 'a@b.co', name: '  ', company: 'Analytical Engines' }, window: { width: 'wide' }, updates: { dismissedVersion: 3 }, guidedSetupOpened: 'yes', lastVersion: '' }, 'c');
    expect(config).toEqual({ version: 1, profile: { email: 'a@b.co' }, port: 4317, window: null });
  });

  it('keeps the window state and the dismissed update', () => {
    const config = parseConfig({ version: 1, window: { x: 10, y: 20, width: 900, height: 700, maximized: true }, updates: { dismissedVersion: '0.2.0' } }, 'c');
    expect(config.window).toEqual({ x: 10, y: 20, width: 900, height: 700, maximized: true });
    expect(config.updates).toEqual({ dismissedVersion: '0.2.0' });
  });
});

describe('updateConfig', () => {
  it("keeps keys this version doesn't know, and writes the file for the user alone", () => {
    writeFileSync(file(), JSON.stringify({ version: 1, fromTheFuture: { a: 1 } }));
    updateConfig(dir, { port: 5000 });
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ version: 1, fromTheFuture: { a: 1 }, port: 5000 });
    if (process.platform !== 'win32') expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  it('writes nothing when the change is not valid', () => {
    updateConfig(dir, { port: 5000 });
    expect(() => updateConfig(dir, { profile: /** @type {any} */ ({ email: 'nope' }) })).toThrow('"profile.email"');
    expect(readConfig(dir).config.profile).toBeNull();
  });
});

describe('restoredWindow', () => {
  const display = [{ x: 0, y: 0, width: 1440, height: 900 }];

  it('opens where it was while that is still on a display', () => {
    expect(restoredWindow({ x: 100, y: 80, width: 1000, height: 700, maximized: false }, display)).toEqual({ x: 100, y: 80, width: 1000, height: 700, maximized: false });
  });

  it('keeps the size but not a position on a monitor that is gone', () => {
    expect(restoredWindow({ x: 3000, y: 80, width: 1000, height: 700, maximized: true }, display)).toEqual({ width: 1000, height: 700, maximized: true });
  });

  it('never opens smaller than the minimum, and has nothing to restore at first', () => {
    expect(restoredWindow({ width: 200, height: 100, maximized: false }, display)).toEqual({ width: 720, height: 480, maximized: false });
    expect(restoredWindow(null, display)).toBeNull();
  });
});

describe('parseConfig, with a file someone edited', () => {
  const base = { version: 1, port: 4317 };

  it('refuses a profile that is not one', () => {
    expect(() => parseConfig({ ...base, profile: 'ada@example.com' }, 'config.json')).toThrow('"profile" must be an object');
    expect(() => parseConfig({ ...base, profile: [] }, 'config.json')).toThrow('"profile" must be an object');
    expect(() => parseConfig({ ...base, profile: { email: 'ada' } }, 'config.json')).toThrow('"profile.email" must be an email address');
    expect(() => parseConfig({ ...base, profile: { email: 'ada@example.com', name: 'x'.repeat(101) } }, 'config.json')).toThrow('"profile.name" must be a name');
    expect(() => parseConfig([], 'config.json')).toThrow('it must hold a JSON object');
    expect(() => parseConfig({ ...base, version: 0 }, 'config.json')).toThrow('"version" must be 1');
  });

  it('drops what is only a convenience when it makes no sense, rather than refuse to start', () => {
    const parsed = parseConfig({ ...base, window: 'big', updates: 'never', lastVersion: '', guidedSetupOpened: 'yes', profile: { email: 'ada@example.com', name: '  ' } }, 'config.json');
    expect(parsed).toEqual({ version: 1, profile: { email: 'ada@example.com' }, port: 4317, window: null });
    expect(parseConfig({ ...base, window: { width: 900, height: 600, x: 'left', y: 4 } }, 'config.json').window).toEqual({ width: 900, height: 600, maximized: false });
    expect(parseConfig({ ...base, window: { width: '900', height: 600 } }, 'config.json').window).toBeNull();
  });
});
