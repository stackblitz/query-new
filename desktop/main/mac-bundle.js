import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The macOS app bundle: ~/Applications/Query.app. Installed
 * from npm, the app ran Electron's own Electron.app, so macOS named it
 * "Electron" (the menu bar, Cmd-Tab, the Dock) and Spotlight and Launchpad
 * had nothing to find. bin/query-desktop.js makes this bundle from that
 * Electron.app, with the app's name, version, bundle id and icon, and starts
 * it. Its Resources/app is a stub that loads the npm package's main/index.js,
 * so the code stays where npm updates it; the bundle is remade when the app,
 * Electron or the paths it was made with change. The launcher remakes it:
 * started from the Dock after `npm install -g` brought another version, the
 * bundle is still the old one, and hands over to the launcher (isStaleBundle).
 *
 * npm's Electron.app is ad-hoc signed already; this one is signed ad-hoc again
 * (codesign -s -), because editing Info.plist breaks the seal and Apple
 * silicon won't run an app with a broken one. A new signature is a new
 * identity to the Keychain, so macOS asks once for "Query Safe Storage"
 * after each remake that brings another Electron.
 *
 * Plain Node, no Electron: the launcher runs it before Electron starts.
 */

export const BUNDLE_NAME = 'Query.app';
export const BUNDLE_ID = 'new.query.desktop';
export const DISPLAY_NAME = 'Query';
export const STAMP_FILE = 'query-desktop.json';

/**
 * @typedef {object} BundleInputs
 * @property {string} electronBinary the electron package's binary: <Electron.app>/Contents/MacOS/Electron
 * @property {string} electronVersion
 * @property {string} appDir the npm package's folder
 * @property {string} appVersion
 * @property {string} productName package.json productName: the app's name and user data folder
 * @property {string} iconFile assets/icon.icns
 * @property {string} node the Node that runs npm for updates
 * @property {string | undefined} npmCli npm's CLI next to it
 */

/** What the bundle was made from: remade when any of it changes. @param {BundleInputs} inputs */
export function bundleStamp({ electronVersion, appDir, appVersion, productName, iconFile, node, npmCli }) {
  return { format: 1, electronVersion, appDir, appVersion, productName, icon: existsSync(iconFile) ? readFileSync(iconFile).length : 0, node, npmCli: npmCli ?? null };
}

/** @param {string} value */
const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Electron's Info.plist with the app's name, id and version. A key Electron's
 * file lacks is added before the closing </dict>.
 * @param {string} plist
 * @param {{ name: string; id: string; version: string }} app
 */
export function editInfoPlist(plist, { name, id, version }) {
  /** @type {Record<string, string>} */
  const values = { CFBundleName: name, CFBundleDisplayName: name, CFBundleIdentifier: id, CFBundleShortVersionString: version, CFBundleVersion: version };
  let out = plist;
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    out = pattern.test(out) ? out.replace(pattern, `$1${xml(value)}$2`) : out.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>${key}</key>\n\t<string>${xml(value)}</string>\n</dict>\n</plist>\n`);
  }
  return out;
}

/**
 * Resources/app: what Electron runs instead of its default app. The package's
 * name and productName keep the user data folder (and its single-instance
 * lock) the npm install's; the env is what the launcher passes, for a start from
 * Spotlight, the Dock or Launchpad, which has no launcher.
 * @param {{ appDir: string; appVersion: string; productName: string; node: string; npmCli: string | undefined }} options
 * @returns {Record<string, string>}
 */
export function stubFiles({ appDir, appVersion, productName, node, npmCli }) {
  const main = pathToFileURL(path.join(appDir, 'main', 'index.js')).href;
  return {
    'package.json': JSON.stringify({ name: '@stackblitz/query-desktop', productName, version: appVersion, type: 'module', main: 'main.js', private: true }, null, 2) + '\n',
    'main.js':
      `// Made by query-desktop (main/mac-bundle.js): the app's code is the npm package's.\n` +
      `process.env.QUERY_DESKTOP_NODE ??= ${JSON.stringify(node)};\n` +
      (npmCli ? `process.env.QUERY_DESKTOP_NPM_CLI ??= ${JSON.stringify(npmCli)};\n` : '') +
      `await import(${JSON.stringify(main)});\n`,
  };
}

/**
 * Whether the app that is running is an older copy than the package it
 * loaded: another version of the app, or of Electron, than the package
 * installs. Only a bundle can be: without one, Electron runs the package itself.
 * @param {{ running: { app: string; electron: string }; installed: { app: string; electron: string } }} versions
 */
export function isStaleBundle({ running, installed }) {
  return running.app !== installed.app || running.electron !== installed.electron;
}

/** Whether the bundle at `target` names this app as its identifier. @param {string} target */
function isOurBundle(target) {
  try {
    return readFileSync(path.join(target, 'Contents', 'Info.plist'), 'utf8').includes(`<string>${BUNDLE_ID}</string>`);
  } catch {
    return false;
  }
}

/** @typedef {(command: string, args: string[]) => unknown} Run */
/** @type {Run} */
const runCommand = (command, args) => execFileSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/**
 * The bundle's executable, made or remade first when its stamp is out of date.
 * @param {BundleInputs & { applicationsDir?: string; run?: Run; onBuild?: () => void }} inputs
 *   onBuild: called before a (re)make, which takes some seconds (codesign)
 * @returns {string}
 */
export function ensureMacBundle(inputs) {
  const { electronBinary, appDir, appVersion, productName, iconFile, node, npmCli, applicationsDir = path.join(os.homedir(), 'Applications'), run = runCommand, onBuild } = inputs;
  const target = path.join(applicationsDir, BUNDLE_NAME);
  const executable = path.join(target, 'Contents', 'MacOS', path.basename(electronBinary));
  const stamp = bundleStamp(inputs);
  const stampFile = path.join(target, 'Contents', 'Resources', STAMP_FILE);
  try {
    if (existsSync(executable) && JSON.stringify(JSON.parse(readFileSync(stampFile, 'utf8'))) === JSON.stringify(stamp)) return executable;
  } catch {
    // No stamp, or a damaged one: remade below.
  }

  // Only a bundle this app made is replaced: another app of that name is someone's own.
  if (existsSync(target) && !existsSync(stampFile) && !isOurBundle(target)) {
    throw new Error(`${target} is another app, so Query didn't replace it: rename or remove it to have Query in Launchpad.`);
  }
  onBuild?.();
  const electronApp = path.resolve(electronBinary, '..', '..', '..');
  mkdirSync(applicationsDir, { recursive: true });
  const work = path.join(applicationsDir, `.${BUNDLE_NAME}.${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  try {
    try {
      // A copy-on-write clone on APFS: instant, and no second 250 MB.
      run('cp', ['-cR', electronApp, work]);
    } catch {
      rmSync(work, { recursive: true, force: true });
      run('cp', ['-R', electronApp, work]);
    }
    const contents = path.join(work, 'Contents');
    const plist = path.join(contents, 'Info.plist');
    writeFileSync(plist, editInfoPlist(readFileSync(plist, 'utf8'), { name: DISPLAY_NAME, id: BUNDLE_ID, version: appVersion }));
    copyFileSync(iconFile, path.join(contents, 'Resources', 'electron.icns'));
    const stub = path.join(contents, 'Resources', 'app');
    mkdirSync(stub, { recursive: true });
    for (const [name, content] of Object.entries(stubFiles({ appDir, appVersion, productName, node, npmCli }))) writeFileSync(path.join(stub, name), content);
    writeFileSync(path.join(contents, 'Resources', STAMP_FILE), JSON.stringify(stamp) + '\n');
    run('codesign', ['--force', '--deep', '--sign', '-', work]);
    rmSync(target, { recursive: true, force: true });
    renameSync(work, target);
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
  try {
    // So Spotlight and the Dock pick up the new name and icon now, not at the next scan.
    run(LSREGISTER, ['-f', target]);
  } catch {
    // They catch up by themselves.
  }
  return executable;
}
