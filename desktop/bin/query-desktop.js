#!/usr/bin/env node
// `query-desktop`: starts the app with the Electron binary of the `electron`
// package, which downloads it on first use (into node_modules/electron/dist)
// and checks it against the checksums the package ships. Installed by npm,
// nothing here is quarantined by macOS Gatekeeper: npm and Electron's download
// write files without the quarantine attribute a browser download gets
// (README.md, "What you are trusting").
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The electron package reads these when it downloads its binary: the first two
// trade the checksums it ships for ones fetched next to the download, the
// third runs another binary altogether. An installed app takes neither from
// its environment.
export const UNTRUSTED_ELECTRON_ENV = ['electron_use_remote_checksums', 'npm_config_electron_use_remote_checksums', 'ELECTRON_OVERRIDE_DIST_PATH'];

/**
 * The app's environment: the launcher's, without what would change which
 * Electron runs or how, and with the Node and npm that updates use
 * (main/updates.js).
 * @param {NodeJS.ProcessEnv} base
 * @param {{ node: string; npmCli: string | undefined }} launcher
 * @returns {NodeJS.ProcessEnv}
 */
export function launchEnv(base, { node, npmCli }) {
  const env = { ...base };
  for (const name of UNTRUSTED_ELECTRON_ENV) delete env[name];
  // Set by a caller, it would make Electron run main/index.js as a plain Node script.
  delete env.ELECTRON_RUN_AS_NODE;
  // This Node runs the installer after the app quits, with npm's CLI next to
  // it, when PATH has no npm (a start from a GUI shortcut).
  env.QUERY_DESKTOP_NODE = node;
  if (npmCli) env.QUERY_DESKTOP_NPM_CLI = npmCli;
  else delete env.QUERY_DESKTOP_NPM_CLI;
  return env;
}

/**
 * A command's files on PATH, first first. Absolute folders only: an empty or
 * relative entry is whatever folder the launcher was started in.
 * @param {string} name
 * @param {string | undefined} pathVar
 */
const onPath = (name, pathVar) => (pathVar ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, name));

/** @param {string} file */
function realPath(file) {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

/**
 * This Node, by the path on PATH that leads to it when there is one. A package
 * manager's Node is a versioned folder behind a link (Homebrew's bin/node is
 * Cellar/node/<version>/bin/node, which is what process.execPath names), and
 * that folder is gone after its next upgrade. The app keeps this path for
 * updates, and the macOS bundle across launches. `known` is the path an
 * earlier launch found (QUERY_DESKTOP_NODE), kept while it still leads here:
 * a start from the Dock, and the restart after an update, have no PATH to
 * find it on again.
 * @param {{ execPath: string; pathVar: string | undefined; known?: string; real?: (file: string) => string | undefined }} options
 */
export function stableNode({ execPath, pathVar, known, real = realPath }) {
  const actual = real(execPath);
  const candidates = [...(known && path.isAbsolute(known) ? [known] : []), ...onPath(path.basename(execPath), pathVar)];
  return (actual && candidates.find((file) => real(file) === actual)) || execPath;
}

/**
 * npm's CLI, for updates: the npm that ran this launcher; else the one beside
 * this package in npm's global folder; else the one installed with this Node
 * (Windows, then everywhere else); else `npm` on PATH where it is a link to
 * the CLI (Homebrew, Debian), not a shim.
 * @param {{ execPath: string; npmExecPath: string | undefined; appDir?: string; pathVar?: string; exists?: (file: string) => boolean; real?: (file: string) => string | undefined }} options
 */
export function findNpmCli({ execPath, npmExecPath, appDir, pathVar, exists = existsSync, real = realPath }) {
  const cli = path.join('npm', 'bin', 'npm-cli.js');
  // Beside this package only where it is installed as one (node_modules/@stackblitz/query-desktop):
  // two folders up from a checkout is anyone's.
  const installed = appDir && path.basename(path.dirname(appDir)) === '@stackblitz' && path.basename(path.resolve(appDir, '..', '..')) === 'node_modules';
  return [
    npmExecPath,
    installed ? path.resolve(appDir, '..', '..', cli) : undefined,
    path.join(path.dirname(execPath), 'node_modules', cli),
    path.join(path.dirname(path.dirname(execPath)), 'lib', 'node_modules', cli),
    ...onPath('npm', pathVar).map(real),
  ].find((file) => file && path.basename(file) === 'npm-cli.js' && exists(file));
}

/**
 * How to start: the arguments Electron gets, and whether through the macOS
 * app bundle.
 * - On Linux the smoke test (--smoke, main/smoke.js) often can't start
 *   Chromium's sandbox: npm leaves chrome-sandbox without its setuid bit, and
 *   Ubuntu 24.04 blocks the user namespaces Chromium falls back to. It loads
 *   only its own throwaway server, in windows nobody sees.
 * - macOS (main/mac-bundle.js): ~/Applications/Query.app, made from
 *   Electron.app, so the app is "Query" with its icon, not "Electron", and
 *   Spotlight and Launchpad find it. QUERY_DESKTOP_APP_BUNDLE=0 starts
 *   Electron.app as it is, which the smoke test does unless =1 asks for the
 *   bundle (CI: the bundle is then what gets checked).
 * @param {{ platform: NodeJS.Platform; args: string[]; env: NodeJS.ProcessEnv; electronInstalled: boolean }} options
 * @returns {{ args: string[]; bundle: boolean }}
 */
export function launchPlan({ platform, args, env, electronInstalled }) {
  const smoke = args.includes('--smoke');
  return {
    args: platform === 'linux' && smoke && !args.includes('--no-sandbox') ? [...args, '--no-sandbox'] : args,
    bundle: platform === 'darwin' && electronInstalled && (env.QUERY_DESKTOP_APP_BUNDLE ?? (smoke ? '0' : '1')) !== '0',
  };
}

async function main() {
  for (const name of UNTRUSTED_ELECTRON_ENV) delete process.env[name];
  const require = createRequire(import.meta.url);
  // The package's main export is the binary's path (it is the API only inside Electron).
  const electron = /** @type {string} */ (/** @type {unknown} */ (require('electron')));
  const appDir = fileURLToPath(new URL('..', import.meta.url));
  const node = stableNode({ execPath: process.execPath, pathVar: process.env.PATH, known: process.env.QUERY_DESKTOP_NODE });
  const npmCli = findNpmCli({ execPath: process.execPath, npmExecPath: process.env.npm_execpath, appDir, pathVar: process.env.PATH });
  const env = launchEnv(process.env, { node, npmCli });

  const { args, bundle } = launchPlan({ platform: process.platform, args: process.argv.slice(2), env, electronInstalled: existsSync(electron) });

  let command = electron;
  let commandArgs = [appDir, ...args];
  if (bundle) {
    try {
      const { ensureMacBundle } = await import('../main/mac-bundle.js');
      const pkg = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8'));
      command = ensureMacBundle({
        electronBinary: electron,
        electronVersion: require('electron/package.json').version,
        appDir,
        appVersion: pkg.version,
        productName: pkg.productName,
        iconFile: path.join(appDir, 'assets', 'icon.icns'),
        node,
        npmCli,
        onBuild: () => console.log('[query-desktop] Setting up ~/Applications/Query.app…'),
      });
      commandArgs = args;
    } catch (error) {
      console.error(`[query-desktop] Couldn't set up ~/Applications/Query.app, so it starts as Electron: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const child = spawn(command, commandArgs, { stdio: 'inherit', env, windowsHide: false });
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
    process.on(signal, () => {
      if (child.exitCode === null) child.kill(signal);
    });
  }
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

/** Run as the bin (npm links it, so real paths are compared); imported, this file only exports. */
function isMain() {
  try {
    return realpathSync(/** @type {string} */ (process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMain()) await main();
