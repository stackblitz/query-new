import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

// The desktop app (desktop/) is the self-host bundle without Docker: the same
// server, released from the same tag. These hold the two together, and keep
// the package's supply chain what desktop/README.md says it is.

const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const root = json('package.json');
const desktop = json('desktop/package.json');
const shrinkwrap = json('desktop/npm-shrinkwrap.json') as { packages: Record<string, { version?: string; resolved?: string; integrity?: string; dev?: boolean }> };

type Step = { with?: Record<string, unknown>; run?: string; uses?: string; 'working-directory'?: string };
type Job = { if?: string; needs?: string | string[]; permissions?: Record<string, string>; environment?: string; steps: Step[] };

describe('the desktop package', () => {
  it("has the app's version: one release makes the image and the package from one tag", () => {
    expect(desktop.version).toBe(root.version);
    expect(shrinkwrap.packages[''].version).toBe(root.version);
  });

  it('is public, and names this repository as where it is built', () => {
    expect(desktop.publishConfig).toEqual({ access: 'public', registry: 'https://registry.npmjs.org/' });
    expect(desktop.repository).toEqual({ ...root.repository, directory: 'desktop' });
    expect(desktop.license).toBe(root.license);
  });

  it('pins Electron exactly, and every package it installs by hash, from the public registry', () => {
    // In the package: with a "files" list, npm leaves the lockfile out unless it is named.
    expect(desktop.files).toContain('npm-shrinkwrap.json');
    expect(desktop.dependencies.electron).toMatch(/^\d+\.\d+\.\d+$/);
    expect(shrinkwrap.packages['node_modules/electron'].version).toBe(desktop.dependencies.electron);
    const installed = Object.entries(shrinkwrap.packages).filter(([name]) => name !== '');
    expect(installed.length).toBeGreaterThan(10);
    for (const [name, pkg] of installed) {
      expect(pkg.integrity, name).toMatch(/^sha512-/);
      expect(pkg.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }
  });

  it('runs no install scripts of its own', () => {
    for (const script of ['preinstall', 'install', 'postinstall']) expect(desktop.scripts).not.toHaveProperty(script);
  });

  it("carries Postgres for every platform, at the self-host bundle's major", () => {
    const compose = parse(readFileSync('selfhost/docker-compose.yml', 'utf8'));
    const major = /^postgres:(\d+)@/.exec(compose.services.db.image)?.[1];
    expect(major).toBeDefined();
    expect(desktop.dependencies['embedded-postgres']).toMatch(new RegExp(`^${major}\\.`));
    expect(readFileSync('desktop/main/postgres.js', 'utf8')).toContain(`export const PG_MAJOR = '${major}';`);
    const platforms = Object.keys(shrinkwrap.packages).filter((name) => name.startsWith('node_modules/@embedded-postgres/')).map((name) => name.split('/').at(-1));
    expect(platforms).toEqual(expect.arrayContaining(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'windows-x64']));
    for (const name of Object.keys(shrinkwrap.packages).filter((key) => key.includes('embedded-postgres'))) {
      expect(shrinkwrap.packages[name].version, name).toBe(desktop.dependencies['embedded-postgres']);
    }
  });

  it('is published by the one workflow its updater trusts, with no token, on main only', () => {
    const helper = readFileSync('desktop/main/update-helper.mjs', 'utf8');
    const source = (key: string) => new RegExp(`${key}: '([^']+)'`).exec(helper)?.[1];
    const repository = root.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
    expect(source('repository')).toBe(repository);
    expect(source('ref')).toBe('refs/heads/main');
    const file = source('workflow')!;
    expect(existsSync(file)).toBe(true);

    const workflow = parse(readFileSync(file, 'utf8')) as { on: { push: { branches: string[] } }; permissions: unknown; jobs: Record<string, Job> };
    expect(workflow.on.push.branches).toEqual(['main']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    // The tag and the release this job builds from are only made on main.
    expect(workflow.jobs['github-release'].if).toContain("github.ref == 'refs/heads/main'");

    const publishers = Object.entries(workflow.jobs).filter(([, job]) => job.steps.some((step) => /\bnpm publish\b/.test(step.run ?? '')));
    expect(publishers.map(([id]) => id)).toEqual(['desktop-package']);
    const [, job] = publishers[0];
    expect(job.needs).toEqual(['github-release', 'desktop-build']);
    expect(job.if).toContain("vars.PUBLISH_DESKTOP == 'true'");
    expect(job.environment).toBe('npm');
    // Trusted publishing: no stored token anywhere in the workflow.
    expect(readFileSync(file, 'utf8')).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
  });

  it('is built by a job that cannot publish, and published by a job that builds nothing', () => {
    const workflow = parse(readFileSync('.github/workflows/release.yml', 'utf8')) as { jobs: Record<string, Job> };
    const canPublish = Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.['id-token'] === 'write');
    expect(canPublish.map(([id]) => id)).toEqual(['desktop-package']);

    // The publisher: the identity token and nothing else, no source, and only npm itself run.
    const publish = workflow.jobs['desktop-package'];
    expect(publish.permissions).toEqual({ 'id-token': 'write' });
    expect(publish.steps.map((step) => step.uses?.split('@')[0] ?? 'run')).toEqual(['actions/setup-node', 'run', 'actions/download-artifact', 'run']);
    const ran = publish.steps.flatMap((step) => (step.run ?? '').split('\n')).map((line) => line.trim()).filter(Boolean);
    expect(ran).toEqual([
      expect.stringMatching(/^npm install --global npm@\d+\.\d+\.\d+$/),
      // With the attestation or not at all: every installed app refuses a release without it.
      'npm publish --provenance "./stackblitz-query-desktop-$VERSION.tgz"',
      expect.stringMatching(/^echo /),
    ]);

    // The builder: the workflow's read-only default, and the package's own prepack (npm pack).
    const build = workflow.jobs['desktop-build'];
    expect(build.permissions).toBeUndefined();
    expect(build.needs).toBe('github-release');
    const pack = build.steps.find((step) => step.run === 'npm pack');
    expect(pack?.['working-directory']).toBe('desktop');
    expect(desktop.scripts.prepack).toBe('node scripts/build-server.js');
    // What it uploads is what it started: installed without install scripts, as a user's npm does.
    const started = build.steps.find((step) => /--smoke/.test(step.run ?? ''))?.run ?? '';
    expect(started).toContain('npm install --global --ignore-scripts "./stackblitz-query-desktop-$VERSION.tgz"');
    // With the pinned dependencies: npm ignores a package's lockfile when it installs a file.
    expect(started).toContain('npm ci --ignore-scripts --omit=dev');
    // From the commit the run, and so the provenance, is for: a tag can be made or moved by anyone who can push one.
    const checkout = build.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.ref).toBe('${{ github.sha }}');
    // Every action in the two jobs is pinned by commit.
    for (const step of [...build.steps, ...publish.steps]) if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    expect(build.steps.findIndex((step) => /--smoke/.test(step.run ?? ''))).toBeLessThan(build.steps.findIndex((step) => step.uses?.startsWith('actions/upload-artifact@')));
  });
});
