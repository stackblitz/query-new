import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Builds desktop/server, the server the package ships (prepack; npm run
// build:server): the repo's Next standalone build with CONNECTOR_PACK=none
// (no pack connectors, as the published self-host image), laid out as the
// Dockerfile's runner stage lays it out, plus scripts/migrate.mjs and what it reads.
//   node scripts/build-server.js              build, then assemble
//   node scripts/build-server.js --skip-build reuse .next, only if this script built it

/**
 * Dropped from the standalone output:
 * - sharp (@img holds its per-platform binary) is Next's image optimizer,
 *   which the app doesn't use (no next/image). Without it the server is
 *   JavaScript and wasm only, so one package runs on every platform.
 * - .env and .env.production: Next copies the ones the build loaded, which
 *   on a developer's machine hold their own secrets; the shell sets the server's env.
 */
export const DROPPED = ['node_modules/sharp', 'node_modules/@img', '.env', '.env.production'];

// Written into .next by buildOpenSourceServer, so --skip-build can tell its
// build from one made with a connector pack.
const MARKER = 'desktop-server-build.json';

/** The files a production build reads its environment from, besides the process's own. */
export const ENV_FILES = ['.env', '.env.local', '.env.production', '.env.production.local'];

/**
 * Refuses to build the server that goes into the package (prepack: `npm pack`
 * and `npm publish`) where the build would take something from this computer:
 * Next writes every NEXT_PUBLIC_* it finds, in the environment or in an env
 * file, into the JavaScript every user downloads. The release workflow builds
 * in a clean checkout, where there is neither.
 * @param {string} repoDir
 * @param {Record<string, string | undefined>} env
 */
export function assertNothingLocal(repoDir, env) {
  const found = [...ENV_FILES.filter((file) => existsSync(path.join(repoDir, file))), ...Object.keys(env).filter((name) => name.startsWith('NEXT_PUBLIC_'))];
  if (found.length === 0) return;
  throw new Error(`A package must not be built here: the build would write this computer's settings into it (${found.join(', ')}). Build it in a clean checkout, with no NEXT_PUBLIC_* set.`);
}

/** @param {string} repoDir */
function readBuildId(repoDir) {
  return readFileSync(path.join(repoDir, '.next', 'BUILD_ID'), 'utf8').trim();
}

/** @param {string} repoDir */
export function buildOpenSourceServer(repoDir) {
  const windows = process.platform === 'win32';
  const result = spawnSync(windows ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: repoDir,
    stdio: 'inherit',
    shell: windows,
    env: { ...process.env, CONNECTOR_PACK: 'none', NEXT_TELEMETRY_DISABLED: '1' },
  });
  if (result.status !== 0) throw new Error(`npm run build failed (${result.status ?? result.signal ?? result.error}).`);
  writeFileSync(path.join(repoDir, '.next', MARKER), JSON.stringify({ buildId: readBuildId(repoDir), connectorPack: 'none' }) + '\n');
}

/** @param {string} repoDir */
export function assertOpenSourceBuild(repoDir) {
  const file = path.join(repoDir, '.next', MARKER);
  const marker = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (marker?.connectorPack !== 'none' || marker.buildId !== readBuildId(repoDir)) {
    throw new Error('.next is not a build this script made with CONNECTOR_PACK=none: run it without --skip-build.');
  }
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function nativeModules(dir) {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.node'));
}

/** @param {{ repoDir: string; outDir: string }} dirs */
export function assembleServer({ repoDir, outDir }) {
  /** @param {string[]} parts */
  const from = (...parts) => path.join(repoDir, ...parts);
  /** @param {string[]} parts */
  const to = (...parts) => path.join(outDir, ...parts);

  rmSync(outDir, { recursive: true, force: true });
  cpSync(from('.next', 'standalone'), outDir, { recursive: true });
  cpSync(from('.next', 'static'), to('.next', 'static'), { recursive: true });
  // The standalone bundle leaves out public/; pyodide is loaded by path at runtime (as in the Dockerfile).
  cpSync(from('public'), to('public'), { recursive: true });
  cpSync(from('node_modules', 'pyodide'), to('node_modules', 'pyodide'), { recursive: true });

  // scripts/migrate.mjs (run by the shell before the server, from this
  // directory) and its migrations. Of the snapshots only the latest:
  // validateMigrationFiles checks it is there, nothing reads the older ones.
  const journal = JSON.parse(readFileSync(from('drizzle', 'meta', '_journal.json'), 'utf8'));
  const latest = `${String(journal.entries.at(-1).idx).padStart(4, '0')}_snapshot.json`;
  mkdirSync(to('drizzle', 'meta'), { recursive: true });
  for (const file of readdirSync(from('drizzle'))) {
    if (file.endsWith('.sql')) cpSync(from('drizzle', file), to('drizzle', file));
  }
  for (const file of ['_journal.json', latest]) cpSync(from('drizzle', 'meta', file), to('drizzle', 'meta', file));
  cpSync(from('scripts', 'migrate.mjs'), to('scripts', 'migrate.mjs'));
  cpSync(from('node_modules', 'dotenv'), to('node_modules', 'dotenv'), { recursive: true });

  for (const dropped of DROPPED) rmSync(to(dropped), { recursive: true, force: true });
  const native = nativeModules(outDir);
  if (native.length > 0) {
    throw new Error(`The server holds native modules, which would tie the package to this platform: ${native.join(', ')}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const desktopDir = fileURLToPath(new URL('..', import.meta.url));
  const repoDir = path.resolve(desktopDir, '..');
  if (process.env.npm_lifecycle_event === 'prepack') assertNothingLocal(repoDir, process.env);
  if (process.argv.includes('--skip-build')) assertOpenSourceBuild(repoDir);
  else buildOpenSourceServer(repoDir);
  assembleServer({ repoDir, outDir: path.join(desktopDir, 'server') });
  console.log('Assembled desktop/server.');
}
