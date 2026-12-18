import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

function config(file: string) {
  return parse(readFileSync(file, 'utf8'));
}

describe('security automation', () => {
  it('checks production advisories on PRs and main with read-only, pinned inputs', () => {
    const workflow = config('.github/workflows/security.yml');
    expect(workflow.on).toEqual({ pull_request: null, push: { branches: ['main'] } });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const job = workflow.jobs['dependency-audit'];
    expect(job['continue-on-error']).toBe(true);
    expect(job.permissions).toBeUndefined();
    expect(job.steps).toEqual([
      // Pinned by SHA, not to a specific one: Dependabot github-actions bumps rewrite these.
      { uses: expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/), with: { 'persist-credentials': false } },
      { uses: expect.stringMatching(/^actions\/setup-node@[0-9a-f]{40}$/), with: { 'node-version': 22, cache: 'npm' } },
      { run: 'npm ci' },
      { name: 'Audit production dependencies', run: 'npm audit --omit=dev --audit-level=high' },
    ]);
  });

  it('keeps weekly version updates bounded, grouped below major, for the root lockfile, the desktop app, base images and actions', () => {
    const dependabot = config('.github/dependabot.yml');
    expect(dependabot.version).toBe(2);
    expect(dependabot.updates.map((update: { 'package-ecosystem': string; directory: string }) =>
      [update['package-ecosystem'], update.directory],
    )).toEqual([['npm', '/'], ['npm', '/desktop'], ['docker', '/'], ['docker-compose', '/selfhost'], ['github-actions', '/']]);
    for (const update of dependabot.updates) {
      expect(update.schedule).toEqual({ interval: 'weekly' });
      expect(update['open-pull-requests-limit']).toBe(3);
      expect(update.groups).toEqual({ 'version-updates': { patterns: ['*'], 'update-types': ['minor', 'patch'] } });
    }
    // Node majors move LTS to LTS by hand; a Postgres major can't open older self-host volumes,
    // nor the desktop app's data (embedded-postgres's major is Postgres's).
    expect(dependabot.updates.map((update: { ignore?: unknown }) => update.ignore)).toEqual([
      undefined,
      [{ 'dependency-name': 'embedded-postgres', 'update-types': ['version-update:semver-major'] }],
      [{ 'dependency-name': 'node', 'update-types': ['version-update:semver-major'] }],
      [{ 'dependency-name': 'postgres', 'update-types': ['version-update:semver-major'] }],
      undefined,
    ]);
  });

  it('pins the base images by digest and the RDS CA bundle by checksum', () => {
    const digest = /@sha256:[0-9a-f]{64}$/;
    const dockerfile = readFileSync('Dockerfile', 'utf8');
    const nodeImages = [...dockerfile.matchAll(/^FROM\s+(node\S*)/gm)].map((match) => match[1]);
    expect(nodeImages).toHaveLength(1);
    for (const image of nodeImages) expect(image).toMatch(digest);
    const adds = dockerfile.match(/^ADD\b.*$/gm) ?? [];
    expect(adds).toHaveLength(1);
    for (const add of adds) expect(add).toMatch(/--checksum=sha256:[0-9a-f]{64}\s/);

    const compose = config('selfhost/docker-compose.yml');
    const pulled = Object.values(compose.services as Record<string, { image?: string; build?: unknown }>)
      // The app's image is built from this repo, not pulled.
      .filter((service) => service.image && !service.build)
      .map((service) => service.image);
    expect(pulled.length).toBeGreaterThan(0);
    for (const image of pulled) expect(image).toMatch(digest);
  });
});
