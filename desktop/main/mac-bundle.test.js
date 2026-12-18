import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLE_ID, STAMP_FILE, editInfoPlist, ensureMacBundle, isStaleBundle, stubFiles } from './mac-bundle.js';

// ~/Applications/Query.app.

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>CFBundleDisplayName</key>
	<string>Electron</string>
	<key>CFBundleExecutable</key>
	<string>Electron</string>
	<key>CFBundleIconFile</key>
	<string>electron.icns</string>
	<key>CFBundleIdentifier</key>
	<string>com.github.Electron</string>
	<key>CFBundleName</key>
	<string>Electron</string>
	<key>CFBundleShortVersionString</key>
	<string>45.6.1</string>
</dict>
</plist>
`;

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setUp() {
  const root = mkdtempSync(path.join(tmpdir(), 'qd-bundle-'));
  dirs.push(root);
  const contents = path.join(root, 'electron', 'Electron.app', 'Contents');
  mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  mkdirSync(path.join(contents, 'Resources'), { recursive: true });
  writeFileSync(path.join(contents, 'Info.plist'), PLIST);
  writeFileSync(path.join(contents, 'MacOS', 'Electron'), 'binary');
  writeFileSync(path.join(contents, 'Resources', 'electron.icns'), 'electron icon');
  const iconFile = path.join(root, 'icon.icns');
  writeFileSync(iconFile, 'query icon');
  /** @type {string[][]} */
  const calls = [];
  const run = vi.fn((/** @type {string} */ command, /** @type {string[]} */ args) => {
    calls.push([command, ...args]);
    if (command === 'cp') cpSync(/** @type {string} */ (args.at(-2)), /** @type {string} */ (args.at(-1)), { recursive: true });
  });
  const inputs = {
    electronBinary: path.join(contents, 'MacOS', 'Electron'),
    electronVersion: '45.6.1',
    appDir: '/g/@stackblitz/query-desktop',
    appVersion: '0.2.0',
    productName: 'Query',
    iconFile,
    node: '/n/bin/node',
    npmCli: '/n/lib/node_modules/npm/bin/npm-cli.js',
    applicationsDir: path.join(root, 'Applications'),
    run,
  };
  return { root, inputs, calls, run };
}

describe('editInfoPlist', () => {
  it("sets the app's name, id and version, adding the keys Electron's file lacks", () => {
    const out = editInfoPlist(PLIST, { name: 'Query', id: BUNDLE_ID, version: '0.2.0' });
    expect(out).toMatch(/<key>CFBundleName<\/key>\s*<string>Query<\/string>/);
    expect(out).toMatch(/<key>CFBundleDisplayName<\/key>\s*<string>Query<\/string>/);
    expect(out).toMatch(/<key>CFBundleIdentifier<\/key>\s*<string>new.query.desktop<\/string>/);
    expect(out).toMatch(/<key>CFBundleShortVersionString<\/key>\s*<string>0.2.0<\/string>/);
    expect(out).toMatch(/<key>CFBundleVersion<\/key>\s*<string>0.2.0<\/string>\n<\/dict>\n<\/plist>\n$/);
    expect(out).toMatch(/<key>CFBundleExecutable<\/key>\s*<string>Electron<\/string>/);
  });
});

describe('stubFiles', () => {
  it("loads the npm package's main, under the package's names, with the launcher's Node and npm", () => {
    const files = stubFiles({ appDir: '/g/@stackblitz/query-desktop', appVersion: '0.2.0', productName: 'Query', node: '/n/bin/node', npmCli: '/n/npm-cli.js' });
    expect(JSON.parse(files['package.json'])).toMatchObject({ name: '@stackblitz/query-desktop', productName: 'Query', version: '0.2.0', type: 'module', main: 'main.js' });
    expect(files['main.js']).toContain('process.env.QUERY_DESKTOP_NODE ??= "/n/bin/node";');
    expect(files['main.js']).toContain('process.env.QUERY_DESKTOP_NPM_CLI ??= "/n/npm-cli.js";');
    // pathToFileURL adds the drive letter on Windows (file:///D:/g/...).
    const main = pathToFileURL(path.join('/g/@stackblitz/query-desktop', 'main', 'index.js')).href;
    expect(files['main.js']).toContain(`await import(${JSON.stringify(main)});`);
  });
});

describe('isStaleBundle', () => {
  it('is a bundle made for another version of the app, or of Electron, than the package now installs', () => {
    const installed = { app: '0.3.0', electron: '45.8.2' };
    expect(isStaleBundle({ running: installed, installed })).toBe(false);
    // npm install -g brought 0.3.0; the Dock still starts the bundle 0.2.0 made.
    expect(isStaleBundle({ running: { app: '0.2.0', electron: '45.8.2' }, installed })).toBe(true);
    expect(isStaleBundle({ running: { app: '0.3.0', electron: '45.6.1' }, installed })).toBe(true);
  });
});

describe('ensureMacBundle', () => {
  it('makes the bundle from Electron.app, signs it, registers it and returns its executable', () => {
    const { inputs, calls } = setUp();
    const onBuild = vi.fn();
    const executable = ensureMacBundle({ ...inputs, onBuild });
    const app = path.join(inputs.applicationsDir, 'Query.app');
    expect(executable).toBe(path.join(app, 'Contents', 'MacOS', 'Electron'));
    expect(onBuild).toHaveBeenCalledOnce();
    expect(readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8')).toContain('<string>new.query.desktop</string>');
    expect(readFileSync(path.join(app, 'Contents', 'Resources', 'electron.icns'), 'utf8')).toBe('query icon');
    expect(readFileSync(path.join(app, 'Contents', 'Resources', 'app', 'main.js'), 'utf8')).toContain('/g/@stackblitz/query-desktop/main/index.js');
    expect(calls.map(([command]) => path.basename(command))).toEqual(['cp', 'codesign', 'lsregister']);
    expect(calls[1]).toEqual(['codesign', '--force', '--deep', '--sign', '-', expect.stringContaining('.Query.app.')]);
    expect(calls[2].slice(1)).toEqual(['-f', app]);
    // Electron.app itself is untouched.
    expect(readFileSync(path.join(path.dirname(path.dirname(inputs.electronBinary)), 'Info.plist'), 'utf8')).toBe(PLIST);
  });

  it('reuses an up-to-date bundle and remakes it when the version or the paths change', () => {
    const { inputs, run } = setUp();
    ensureMacBundle(inputs);
    run.mockClear();
    ensureMacBundle(inputs);
    expect(run).not.toHaveBeenCalled();
    ensureMacBundle({ ...inputs, appVersion: '0.3.0' });
    expect(run).toHaveBeenCalledWith('codesign', expect.any(Array));
    const stamp = JSON.parse(readFileSync(path.join(inputs.applicationsDir, 'Query.app', 'Contents', 'Resources', STAMP_FILE), 'utf8'));
    expect(stamp).toMatchObject({ appVersion: '0.3.0', electronVersion: '45.6.1', appDir: inputs.appDir });
    run.mockClear();
    ensureMacBundle({ ...inputs, appVersion: '0.3.0', node: '/other/node' });
    expect(run).toHaveBeenCalledWith('codesign', expect.any(Array));
  });

  it("leaves another app of that name alone, and replaces one it made even without its stamp", () => {
    const { inputs, run } = setUp();
    const app = path.join(inputs.applicationsDir, 'Query.app');
    mkdirSync(path.join(app, 'Contents'), { recursive: true });
    writeFileSync(path.join(app, 'Contents', 'Info.plist'), PLIST.replace('com.github.Electron', 'com.example.other-query'));
    writeFileSync(path.join(app, 'Contents', 'theirs.txt'), 'someone else\'s app');
    expect(() => ensureMacBundle(inputs)).toThrow('is another app');
    expect(run).not.toHaveBeenCalled();
    expect(readFileSync(path.join(app, 'Contents', 'theirs.txt'), 'utf8')).toBe('someone else\'s app');
    // Ours, by its identifier, with the stamp lost: remade.
    writeFileSync(path.join(app, 'Contents', 'Info.plist'), PLIST.replace('com.github.Electron', 'new.query.desktop'));
    expect(ensureMacBundle(inputs)).toBe(path.join(app, 'Contents', 'MacOS', 'Electron'));
    expect(existsSync(path.join(app, 'Contents', 'theirs.txt'))).toBe(false);
  });

  it('copies without cloning off APFS, and keeps the old bundle when signing fails', () => {
    const { inputs } = setUp();
    ensureMacBundle(inputs);
    const run = vi.fn((/** @type {string} */ command, /** @type {string[]} */ args) => {
      if (command === 'cp' && args[0] === '-cR') throw new Error('clonefile not supported');
      if (command === 'cp') cpSync(/** @type {string} */ (args.at(-2)), /** @type {string} */ (args.at(-1)), { recursive: true });
      if (command === 'codesign') throw new Error('codesign failed');
    });
    expect(() => ensureMacBundle({ ...inputs, appVersion: '0.3.0', run })).toThrow('codesign failed');
    expect(run.mock.calls.map(([command, args]) => [command, args[0]])).toEqual([['cp', '-cR'], ['cp', '-R'], ['codesign', '--force']]);
    const app = path.join(inputs.applicationsDir, 'Query.app');
    expect(readFileSync(path.join(app, 'Contents', 'Resources', 'app', 'package.json'), 'utf8')).toContain('"version": "0.2.0"');
    expect(existsSync(path.join(inputs.applicationsDir, `.Query.app.${process.pid}`))).toBe(false);
  });
});
