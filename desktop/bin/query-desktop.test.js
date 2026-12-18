import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { UNTRUSTED_ELECTRON_ENV, findNpmCli, launchEnv, launchPlan, stableNode } from './query-desktop.js';

// Absolute on every OS: path.isAbsolute('/x') is true on Windows too, and path.resolve adds the drive.
const abs = (/** @type {string[]} */ ...parts) => path.resolve('/', ...parts);
const PATH = (/** @type {string[]} */ ...dirs) => dirs.join(path.delimiter);

describe('launchEnv', () => {
  it('takes nothing from the environment that changes which Electron runs, or how its download is checked', () => {
    const env = launchEnv(
      { PATH: '/bin', ELECTRON_OVERRIDE_DIST_PATH: '/tmp/evil', electron_use_remote_checksums: '1', npm_config_electron_use_remote_checksums: '1', ELECTRON_RUN_AS_NODE: '1' },
      { node: '/n/bin/node', npmCli: '/n/npm-cli.js' },
    );
    expect(env).toEqual({ PATH: '/bin', QUERY_DESKTOP_NODE: '/n/bin/node', QUERY_DESKTOP_NPM_CLI: '/n/npm-cli.js' });
    expect(UNTRUSTED_ELECTRON_ENV).toEqual(['electron_use_remote_checksums', 'npm_config_electron_use_remote_checksums', 'ELECTRON_OVERRIDE_DIST_PATH']);
  });

  it("names this launch's Node and npm for updates, never an inherited one", () => {
    expect(launchEnv({ QUERY_DESKTOP_NODE: '/old/node', QUERY_DESKTOP_NPM_CLI: '/old/npm-cli.js' }, { node: '/n/bin/node', npmCli: undefined })).toEqual({ QUERY_DESKTOP_NODE: '/n/bin/node' });
  });
});

describe('stableNode', () => {
  // Homebrew: bin/node is a link to the versioned folder process.execPath names.
  const cellar = abs('opt', 'homebrew', 'Cellar', 'node', '24.2.0', 'bin', 'node');
  const link = abs('opt', 'homebrew', 'bin', 'node');
  const real = (/** @type {string} */ file) => (file === link || file === cellar ? cellar : undefined);

  it('is the link on PATH that leads to this Node, which outlives its next upgrade', () => {
    expect(stableNode({ execPath: cellar, pathVar: PATH(abs('usr', 'bin'), path.dirname(link)), real })).toBe(link);
  });

  it("is this Node's own path when PATH has no such link, or names another Node", () => {
    expect(stableNode({ execPath: cellar, pathVar: PATH(abs('usr', 'bin')), real })).toBe(cellar);
    expect(stableNode({ execPath: cellar, pathVar: undefined, real })).toBe(cellar);
    const other = abs('usr', 'local', 'bin', 'node');
    expect(stableNode({ execPath: cellar, pathVar: PATH(path.dirname(other)), real: (file) => (file === other ? other : real(file)) })).toBe(cellar);
    // A relative entry is the folder the launcher happened to start in.
    expect(stableNode({ execPath: cellar, pathVar: PATH('.', ''), real: () => cellar })).toBe(cellar);
  });

  it('keeps the link an earlier launch found, where there is no PATH to find it on (the Dock, the restart after an update)', () => {
    const bare = PATH(abs('usr', 'bin'), abs('bin'));
    expect(stableNode({ execPath: cellar, pathVar: bare, known: link, real })).toBe(link);
    // Only while it still leads to this Node, and never a relative one.
    expect(stableNode({ execPath: cellar, pathVar: bare, known: abs('old', 'node'), real })).toBe(cellar);
    expect(stableNode({ execPath: cellar, pathVar: undefined, known: 'node', real: () => cellar })).toBe(cellar);
  });
});

describe('findNpmCli', () => {
  const exists = (/** @type {string[]} */ ...files) => (/** @type {string} */ file) => files.includes(file);
  const execPath = abs('n', 'bin', 'node');
  const cli = (/** @type {string[]} */ ...root) => abs(...root, 'npm', 'bin', 'npm-cli.js');

  it('is the npm that ran the launcher, when it is npm', () => {
    const ran = cli('x');
    expect(findNpmCli({ execPath, npmExecPath: ran, exists: exists(ran) })).toBe(ran);
    // npx and other runners set npm_execpath to themselves.
    const npx = abs('x', 'npm', 'bin', 'npx-cli.js');
    expect(findNpmCli({ execPath, npmExecPath: npx, exists: () => true })).not.toBe(npx);
  });

  it("else the one beside this package in npm's global folder", () => {
    // Homebrew: Node is in its Cellar, npm and what it installs in lib/node_modules.
    const beside = cli('opt', 'homebrew', 'lib', 'node_modules');
    const appDir = abs('opt', 'homebrew', 'lib', 'node_modules', '@stackblitz', 'query-desktop');
    expect(findNpmCli({ execPath: abs('opt', 'homebrew', 'Cellar', 'node', '24.2.0', 'bin', 'node'), npmExecPath: undefined, appDir, exists: exists(beside) })).toBe(beside);
    // From a checkout, two folders up is not npm's: /tmp/x/desktop would name /tmp/npm, which anyone can make.
    const checkout = abs('tmp', 'x', 'desktop');
    expect(findNpmCli({ execPath: abs('nowhere', 'bin', 'node'), npmExecPath: undefined, appDir: checkout, exists: () => true })).not.toBe(abs('tmp', 'npm', 'bin', 'npm-cli.js'));
  });

  it('else the one installed with this Node', () => {
    const windows = abs('n', 'bin', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const unix = cli('n', 'lib', 'node_modules');
    expect(findNpmCli({ execPath, npmExecPath: undefined, exists: exists(windows, unix) })).toBe(windows);
    expect(findNpmCli({ execPath, npmExecPath: undefined, exists: exists(unix) })).toBe(unix);
  });

  it('else npm on PATH where that is a link to the CLI, or nothing', () => {
    const linked = cli('usr', 'share', 'nodejs');
    const bin = abs('usr', 'bin');
    const real = (/** @type {string} */ file) => (file === path.join(bin, 'npm') ? linked : undefined);
    expect(findNpmCli({ execPath, npmExecPath: undefined, pathVar: PATH(abs('nowhere'), bin), exists: exists(linked), real })).toBe(linked);
    // A shim (Volta's, a .cmd) is not the CLI: the app then shows the command instead.
    const shim = abs('volta', 'bin', 'volta-shim');
    expect(findNpmCli({ execPath, npmExecPath: undefined, pathVar: PATH(bin), exists: () => true, real: () => shim })).not.toBe(shim);
    expect(findNpmCli({ execPath, npmExecPath: undefined, pathVar: PATH(bin), exists: () => false, real })).toBeUndefined();
  });
});

describe('launchPlan', () => {
  const base = { args: /** @type {string[]} */ ([]), env: {}, electronInstalled: true };

  it("starts through the macOS app bundle, unless told not to or Electron isn't there to copy", () => {
    expect(launchPlan({ ...base, platform: 'darwin' })).toEqual({ args: [], bundle: true });
    expect(launchPlan({ ...base, platform: 'darwin', env: { QUERY_DESKTOP_APP_BUNDLE: '0' } }).bundle).toBe(false);
    expect(launchPlan({ ...base, platform: 'darwin', electronInstalled: false }).bundle).toBe(false);
    for (const platform of /** @type {const} */ (['linux', 'win32'])) expect(launchPlan({ ...base, platform, env: { QUERY_DESKTOP_APP_BUNDLE: '1' } }).bundle).toBe(false);
  });

  it("keeps the smoke test off an installed app's bundle, unless asked to check the bundle itself", () => {
    expect(launchPlan({ ...base, platform: 'darwin', args: ['--smoke'] })).toEqual({ args: ['--smoke'], bundle: false });
    expect(launchPlan({ ...base, platform: 'darwin', args: ['--smoke'], env: { QUERY_DESKTOP_APP_BUNDLE: '1' } }).bundle).toBe(true);
  });

  it("starts the Linux smoke test without Chromium's sandbox, and nothing else", () => {
    expect(launchPlan({ ...base, platform: 'linux', args: ['--smoke'] }).args).toEqual(['--smoke', '--no-sandbox']);
    expect(launchPlan({ ...base, platform: 'linux', args: ['--smoke', '--no-sandbox'] }).args).toEqual(['--smoke', '--no-sandbox']);
    expect(launchPlan({ ...base, platform: 'linux' }).args).toEqual([]);
    expect(launchPlan({ ...base, platform: 'darwin', args: ['--smoke'] }).args).toEqual(['--smoke']);
    expect(launchPlan({ ...base, platform: 'win32', args: ['--smoke'] }).args).toEqual(['--smoke']);
  });

  it('passes every other argument on as it is', () => {
    const args = ['--remote-debugging-port=0', '--inspect=0'];
    expect(launchPlan({ ...base, platform: 'linux', args }).args).toBe(args);
  });
});
