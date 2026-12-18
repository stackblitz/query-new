import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assembleServer, assertNothingLocal, assertOpenSourceBuild, buildOpenSourceServer } from './build-server.js';

/** @type {string[]} */
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** @param {string} root @param {Record<string, string>} files */
function tree(root, files) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}

function fakeRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), 'qd-repo-'));
  dirs.push(repo);
  tree(repo, {
    '.next/BUILD_ID': 'build-1\n',
    '.next/standalone/server.js': '',
    '.next/standalone/.next/server/app.js': '',
    '.next/standalone/node_modules/pg/index.js': '',
    '.next/standalone/node_modules/sharp/lib/index.js': '',
    '.next/standalone/node_modules/@img/sharp-darwin-arm64/lib/sharp.node': '',
    '.next/standalone/packs/acme/org.yaml': '',
    '.next/standalone/.env': 'SECRET=1',
    '.next/standalone/.env.production': 'SECRET=1',
    '.next/static/chunks/a.js': '',
    'public/model.bin': '',
    'node_modules/pyodide/pyodide.js': '',
    'node_modules/dotenv/package.json': '{}',
    'scripts/migrate.mjs': '',
    'drizzle/0000_init.sql': '',
    'drizzle/0001_next.sql': '',
    'drizzle/meta/_journal.json': JSON.stringify({ entries: [{ idx: 0 }, { idx: 1 }] }),
    'drizzle/meta/0000_snapshot.json': '{}',
    'drizzle/meta/0001_snapshot.json': '{}',
  });
  return repo;
}

describe('assembleServer', () => {
  it("lays out the server as the Dockerfile's runner does, with the migrator, and without sharp or the build's .env files", () => {
    const repo = fakeRepo();
    const out = path.join(repo, 'out');
    assembleServer({ repoDir: repo, outDir: out });
    for (const file of ['server.js', '.next/server/app.js', '.next/static/chunks/a.js', 'public/model.bin', 'node_modules/pg/index.js', 'node_modules/pyodide/pyodide.js', 'node_modules/dotenv/package.json', 'scripts/migrate.mjs', 'packs/acme/org.yaml']) {
      expect(existsSync(path.join(out, file)), file).toBe(true);
    }
    for (const file of ['node_modules/sharp', 'node_modules/@img', '.env', '.env.production']) expect(existsSync(path.join(out, file)), file).toBe(false);
    expect(readdirSync(path.join(out, 'drizzle')).sort()).toEqual(['0000_init.sql', '0001_next.sql', 'meta']);
    expect(readdirSync(path.join(out, 'drizzle/meta')).sort()).toEqual(['0001_snapshot.json', '_journal.json']);
  });

  it('refuses a server with a native module left, which would tie the package to one platform', () => {
    const repo = fakeRepo();
    tree(repo, { '.next/standalone/node_modules/pg-native/build/pg.node': '' });
    expect(() => assembleServer({ repoDir: repo, outDir: path.join(repo, 'out') })).toThrow(/native modules.*pg\.node/);
  });
});

describe('assertNothingLocal', () => {
  it("refuses to build a package where Next would write this computer's settings into it", () => {
    const repo = fakeRepo();
    expect(() => assertNothingLocal(repo, { PATH: '/bin', CONNECTOR_PACK: 'none' })).not.toThrow();
    // Inlined into the client bundle wherever it is set.
    expect(() => assertNothingLocal(repo, { NEXT_PUBLIC_WEBCONTAINER_API_KEY: 'a key' })).toThrow('(NEXT_PUBLIC_WEBCONTAINER_API_KEY)');
    tree(repo, { '.env.local': 'NEXT_PUBLIC_X=1', '.env.production.local': '' });
    expect(() => assertNothingLocal(repo, {})).toThrow('(.env.local, .env.production.local). Build it in a clean checkout');
    // The examples the repository tracks are not read by a build.
    const clean = fakeRepo();
    tree(clean, { '.env.local.example': 'AUTH_SECRET=example' });
    expect(() => assertNothingLocal(clean, {})).not.toThrow();
  });
});

describe('assertOpenSourceBuild', () => {
  it('passes only for the build this script made with CONNECTOR_PACK=none', () => {
    const repo = fakeRepo();
    expect(() => assertOpenSourceBuild(repo)).toThrow(/without --skip-build/);
    tree(repo, { '.next/desktop-server-build.json': JSON.stringify({ buildId: 'build-1', connectorPack: 'none' }) });
    expect(() => assertOpenSourceBuild(repo)).not.toThrow();
    tree(repo, { '.next/BUILD_ID': 'build-2' });
    expect(() => assertOpenSourceBuild(repo)).toThrow(/without --skip-build/);
  });
});

describe('buildOpenSourceServer', () => {
  /** A repository whose build is one line: it writes the build id and what it was built with. @param {string} build */
  function repoThatBuilds(build) {
    const repo = mkdtempSync(path.join(tmpdir(), 'qd-repo-'));
    dirs.push(repo);
    tree(repo, {
      'package.json': JSON.stringify({ name: 'fake-repo', private: true, scripts: { build: 'node build.js' } }),
      'build.js': build,
    });
    return repo;
  }

  it("runs the repository's build with no connector pack, and marks the build as its own", () => {
    const repo = repoThatBuilds(
      "const fs = require('node:fs'); fs.mkdirSync('.next', { recursive: true }); fs.writeFileSync('.next/BUILD_ID', 'build-9'); fs.writeFileSync('built-with.json', JSON.stringify({ pack: process.env.CONNECTOR_PACK, telemetry: process.env.NEXT_TELEMETRY_DISABLED }));",
    );
    buildOpenSourceServer(repo);
    expect(JSON.parse(readFileSync(path.join(repo, 'built-with.json'), 'utf8'))).toEqual({ pack: 'none', telemetry: '1' });
    expect(JSON.parse(readFileSync(path.join(repo, '.next', 'desktop-server-build.json'), 'utf8'))).toEqual({ buildId: 'build-9', connectorPack: 'none' });
    expect(() => assertOpenSourceBuild(repo)).not.toThrow();
  }, 60_000);

  it('stops when the build fails, leaving no mark that it passed', () => {
    const repo = repoThatBuilds('process.exit(3);');
    expect(() => buildOpenSourceServer(repo)).toThrow('npm run build failed (3).');
    expect(existsSync(path.join(repo, '.next', 'desktop-server-build.json'))).toBe(false);
  }, 60_000);
});
