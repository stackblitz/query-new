import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LATEST_URL,
  PACKAGE_NAME,
  checkForUpdate,
  compareVersions,
  confirmUpdatePrompt,
  globalRoot,
  initialState,
  installKind,
  latestVersion,
  canVerifyReleases,
  manualCommand,
  npmFromEnv,
  resultPrompt,
} from './updates.js';

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** @param {unknown} body @param {number} [status] */
const registry = (body, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
const npm = { node: '/n/bin/node', cli: '/n/lib/node_modules/npm/bin/npm-cli.js' };

describe('compareVersions', () => {
  it('orders releases, and a release after its prereleases', () => {
    expect(compareVersions('0.2.0', '0.1.9')).toBe(1);
    expect(compareVersions('0.10.0', '0.9.0')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.0-rc.1')).toBe(1);
    expect(compareVersions('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(() => compareVersions('latest', '1.0.0')).toThrow('Not a version: latest');
  });
});

describe('latestVersion', () => {
  it("asks the public registry for the package's latest manifest", async () => {
    const fetch = registry({ name: PACKAGE_NAME, version: '0.2.0' });
    expect(await latestVersion({ fetch })).toBe('0.2.0');
    expect(LATEST_URL).toBe('https://registry.npmjs.org/@stackblitz%2fquery-desktop/latest');
    expect(fetch).toHaveBeenCalledWith(LATEST_URL, expect.objectContaining({ headers: { accept: 'application/json' } }));
  });

  it('says why it could not', async () => {
    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(latestVersion({ fetch: offline })).rejects.toThrow("Couldn't reach the npm registry");
    await expect(latestVersion({ fetch: registry({}, 404) })).rejects.toThrow("isn't on the npm registry");
    await expect(latestVersion({ fetch: registry({}, 503) })).rejects.toThrow('HTTP 503');
    await expect(latestVersion({ fetch: registry({ version: '../../x' }) })).rejects.toThrow('named no version');
  });
});

describe('npmFromEnv', () => {
  it("is the launcher's Node and the npm CLI next to it, or nothing", () => {
    expect(npmFromEnv({ QUERY_DESKTOP_NODE: npm.node, QUERY_DESKTOP_NPM_CLI: npm.cli })).toEqual(npm);
    expect(npmFromEnv({ QUERY_DESKTOP_NODE: npm.node })).toBeNull();
    expect(npmFromEnv({})).toBeNull();
  });
});

describe('globalRoot', () => {
  it('runs npm root --global with that Node, no shell', async () => {
    const execFileFn = vi.fn((_command, _args, _options, callback) => callback(null, '/n/lib/node_modules\n', ''));
    expect(await globalRoot(npm, { execFileFn })).toBe('/n/lib/node_modules');
    expect(execFileFn.mock.calls[0].slice(0, 2)).toEqual([npm.node, [npm.cli, 'root', '--global']]);
    expect(execFileFn.mock.calls[0][2]).not.toHaveProperty('shell');
  });

  it("is null when npm can't say", async () => {
    const execFileFn = vi.fn((_command, _args, _options, callback) => callback(new Error('ENOENT'), '', ''));
    expect(await globalRoot(npm, { execFileFn })).toBeNull();
  });
});

describe('installKind', () => {
  const install = () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qd-updates-'));
    dirs.push(root);
    const appDir = path.join(root, ...PACKAGE_NAME.split('/'));
    mkdirSync(appDir, { recursive: true });
    return { root, appDir };
  };

  it("is global when the running app is npm's global install and npm can replace it", () => {
    const { root, appDir } = install();
    expect(installKind({ appDir, globalRoot: root })).toBe('global');
    expect(installKind({ appDir, globalRoot: root, canWrite: () => false })).toBe('global-read-only');
  });

  it('is other for a checkout, npx, or when npm names no global folder', () => {
    const { root } = install();
    expect(installKind({ appDir: '/somewhere/else', globalRoot: root })).toBe('other');
    expect(installKind({ appDir: '/x', globalRoot: null })).toBe('other');
  });
});

describe('manualCommand', () => {
  it('is the way this install was made', () => {
    expect(manualCommand('global', '0.2.0', 'darwin')).toBe('npm i -g @stackblitz/query-desktop@0.2.0');
    // As root, no install script runs.
    expect(manualCommand('global-read-only', '0.2.0', 'linux')).toBe('sudo npm i -g --ignore-scripts @stackblitz/query-desktop@0.2.0');
    expect(manualCommand('global-read-only', '0.2.0', 'win32')).toBe('npm i -g @stackblitz/query-desktop@0.2.0');
    expect(manualCommand('other', '0.2.0', 'darwin')).toBe('npx @stackblitz/query-desktop@0.2.0');
  });
});

describe('checkForUpdate', () => {
  const now = new Date('2027-01-05T10:00:00Z');
  const base = { current: '0.1.0', appDir: '/g/app', now };

  it('is current when the registry has nothing newer, without asking npm anything', async () => {
    const execFileFn = vi.fn();
    expect(await checkForUpdate({ ...base, npm, fetch: registry({ version: '0.1.0' }), execFileFn })).toEqual({
      ...initialState('0.1.0'),
      status: 'current',
      latest: '0.1.0',
      checkedAt: '2027-01-05T10:00:00.000Z',
    });
    expect(execFileFn).not.toHaveBeenCalled();
  });

  /** npm as the app asks it: its global folder, and what `audit signatures` takes. @param {string} auditHelp */
  const npmAnswers = (auditHelp) => vi.fn((_command, args, _options, callback) => callback(null, args.includes('root') ? '/n/lib/node_modules\n' : auditHelp, ''));

  it("can install a newer release into npm's global install, with an npm that says where a release was built", async () => {
    const execFileFn = npmAnswers('Options:\n[--json] [--include-attestations]\n');
    const state = await checkForUpdate({ ...base, npm, fetch: registry({ version: '0.2.0' }), execFileFn, kindOf: () => 'global' });
    expect(state).toMatchObject({ status: 'available', latest: '0.2.0', canInstall: true, command: null });
    expect(execFileFn.mock.calls.map(([command, args]) => [command, ...args])).toEqual([
      [npm.node, npm.cli, 'root', '--global'],
      [npm.node, npm.cli, 'audit', 'signatures', '--help'],
    ]);
  });

  it("shows the command with an npm that can't (npm 10, which Node 22 ships): quitting for that update could only fail", async () => {
    const older = npmAnswers('Options:\n[--json] [--package-lock-only]\n');
    expect(await checkForUpdate({ ...base, npm, fetch: registry({ version: '0.2.0' }), execFileFn: older, kindOf: () => 'global' })).toMatchObject({
      status: 'available',
      canInstall: false,
      command: 'npm i -g @stackblitz/query-desktop@0.2.0',
    });
    expect(await canVerifyReleases(npm, { execFileFn: older })).toBe(false);
    expect(await canVerifyReleases(npm, { execFileFn: vi.fn((_c, _a, _o, callback) => callback(new Error('ENOENT'), '', '')) })).toBe(false);
    expect(await canVerifyReleases(npm, { execFileFn: vi.fn(() => { throw new Error('spawn EPERM'); }) })).toBe(false);
  });

  it('shows the command instead when it cannot: a read-only folder, npx, or a start without the launcher', async () => {
    const fetch = registry({ version: '0.2.0' });
    const execFileFn = vi.fn((_command, _args, _options, callback) => callback(null, '/n/lib/node_modules\n', ''));
    expect(await checkForUpdate({ ...base, npm, fetch, execFileFn, kindOf: () => 'global-read-only', platform: 'darwin' })).toMatchObject({ canInstall: false, command: 'sudo npm i -g --ignore-scripts @stackblitz/query-desktop@0.2.0' });
    expect(await checkForUpdate({ ...base, npm, fetch, execFileFn, kindOf: () => 'other' })).toMatchObject({ canInstall: false, command: 'npx @stackblitz/query-desktop@0.2.0' });
    // No launcher, or its Node is gone (npm can't answer): the app can't tell, and the global install is the likely one.
    const global = { canInstall: false, command: 'npm i -g @stackblitz/query-desktop@0.2.0' };
    expect(await checkForUpdate({ ...base, npm: null, fetch })).toMatchObject(global);
    const gone = vi.fn((_command, _args, _options, callback) => callback(new Error('ENOENT'), '', ''));
    expect(await checkForUpdate({ ...base, npm, fetch, execFileFn: gone })).toMatchObject(global);
  });

  it('reports a failed check as an error state, never a throw', async () => {
    expect(await checkForUpdate({ ...base, npm, fetch: registry({}, 500) })).toMatchObject({ status: 'error', message: 'The npm registry answered HTTP 500.', latest: null });
  });
});

describe('prompts', () => {
  it('asks before updating, saying what happens to the data', () => {
    const prompt = confirmUpdatePrompt({ current: '0.1.0', latest: '0.2.0' });
    expect(prompt).toMatchObject({ buttons: ['Update and restart', 'Cancel'], defaultId: 0, cancelId: 1, message: 'Update Query from 0.1.0 to 0.2.0?' });
    expect(prompt.detail).toContain('copied aside');
    expect(prompt.detail).toContain('the release this project published');
  });

  it('offers the update, the command, or says how the check went', () => {
    const available = { ...initialState('0.1.0'), status: /** @type {const} */ ('available'), latest: '0.2.0' };
    const offer = resultPrompt({ ...available, canInstall: true });
    expect(offer).toMatchObject({ buttons: ['Update and restart', 'Later'], message: 'Query 0.2.0 is available' });
    // The offer is the confirmation too, so it says what the confirmation says.
    expect(offer.detail).toBe(`You have 0.1.0. ${confirmUpdatePrompt({ current: '0.1.0', latest: '0.2.0' }).detail}`);
    expect(resultPrompt({ ...available, command: 'npm i -g x' }).detail).toContain('quit Query and run:\n\nnpm i -g x');
    expect(resultPrompt({ ...initialState('0.1.0'), status: 'current', latest: '0.1.0' }).message).toBe("You're up to date");
    expect(resultPrompt({ ...initialState('0.1.0'), status: 'error', message: 'offline' })).toMatchObject({ type: 'warning', detail: 'offline' });
  });
});

describe('the edges', () => {
  it('orders prereleases as semver does: numbers by value, numbers before words, shorter first', () => {
    expect(compareVersions('1.0.0-2', '1.0.0-10')).toBe(-1);
    expect(compareVersions('1.0.0-10', '1.0.0-2')).toBe(1);
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBe(1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBe(-1);
    expect(compareVersions('1.0.0-beta', '1.0.0-alpha')).toBe(1);
    expect(compareVersions('1.0.0-rc.1', '1.0.0-rc')).toBe(1);
    expect(compareVersions('1.0.0-rc.1', '1.0.0-rc.1')).toBe(0);
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1);
    expect(() => compareVersions('1.0.0', '1.0')).toThrow('Not a version: 1.0');
  });

  it("reads a registry answer that isn't JSON as naming no version", async () => {
    const html = vi.fn(async () => new Response('<html>captive portal</html>', { status: 200 }));
    await expect(latestVersion({ fetch: html })).rejects.toThrow('named no version');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)("knows a global folder it can't write to, by asking the file system", () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qd-updates-'));
    dirs.push(root);
    const appDir = path.join(root, ...PACKAGE_NAME.split('/'));
    mkdirSync(appDir, { recursive: true });
    expect(installKind({ appDir, globalRoot: root })).toBe('global');
    chmodSync(root, 0o555);
    try {
      expect(installKind({ appDir, globalRoot: root })).toBe('global-read-only');
    } finally {
      chmodSync(root, 0o755);
    }
  });

  it("is the same install through a link to it, as npm's global folder often is", () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qd-updates-'));
    dirs.push(root);
    const appDir = path.join(root, ...PACKAGE_NAME.split('/'));
    mkdirSync(appDir, { recursive: true });
    const real = (/** @type {string} */ p) => (p === '/link/to/app' ? appDir : p);
    expect(installKind({ appDir: '/link/to/app', globalRoot: root, real })).toBe('global');
  });
});

describe('globalRoot, where npm cannot be run', () => {
  it('is null, not an error, when starting npm throws at once', async () => {
    const forbidden = /** @type {any} */ (() => {
      throw new Error('spawn EPERM');
    });
    expect(await globalRoot(npm, { execFileFn: forbidden })).toBeNull();
    expect(await checkForUpdate({ current: '0.1.0', appDir: '/g/app', npm, fetch: registry({ version: '0.2.0' }), execFileFn: forbidden })).toMatchObject({
      status: 'available',
      canInstall: false,
      command: 'npm i -g @stackblitz/query-desktop@0.2.0',
    });
  });
});
