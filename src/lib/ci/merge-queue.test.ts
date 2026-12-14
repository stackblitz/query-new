import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// The checks main's merge-queue ruleset requires. Keep in sync with
// the ruleset's required_status_checks: a required check that a PR or a queue
// group never reports blocks it until an admin bypasses.
const REQUIRED = ['tsc', 'unit-tests', 'migrations-check', 'build', 'dco'];

type Step = { name?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { name?: string; 'runs-on'?: string; environment?: string | { name?: string; deployment?: unknown }; steps?: Step[] };
type Workflow = { on: Record<string, { paths?: unknown; 'paths-ignore'?: unknown; types?: string[] } | null>; permissions?: unknown; jobs: Record<string, Job> };

const dir = '.github/workflows';
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((file) => ({ file, wf: parse(readFileSync(`${dir}/${file}`, 'utf8')) as Workflow }));

const checks = workflows.flatMap(({ file, wf }) =>
  Object.entries(wf.jobs).map(([id, job]) => ({ file, wf, job, check: job.name ?? id })),
);

describe('merge queue CI', () => {
  it('names every check uniquely', () => {
    const names = checks.map((c) => c.check);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  it.each(REQUIRED)('reports %s on every PR and every queue group', (name) => {
    const found = checks.filter((c) => c.check === name);
    expect(found).toHaveLength(1);
    const on = found[0].wf.on;
    expect(on).toHaveProperty('pull_request');
    expect(on.pull_request?.paths).toBeUndefined();
    expect(on.pull_request?.['paths-ignore']).toBeUndefined();
    // A reopened PR gets only `reopened`: without it the check never reports on the new head.
    if (on.pull_request?.types) expect(on.pull_request.types).toEqual(expect.arrayContaining(['opened', 'synchronize', 'reopened']));
    expect(on.merge_group).toEqual({ types: ['checks_requested'] });
  });

  // A queue group has no PR (github.event.pull_request is empty) and is never deployed.
  const queued = checks.filter((c) => c.wf.on.merge_group !== undefined);
  const steps = queued.flatMap((c) => (c.job.steps ?? []).map((step) => ({ where: `${c.file} ${c.check} ${step.name ?? step.uses}`, step })));

  it('runs exactly the required checks on the queue', () => {
    expect(queued.map((c) => c.check).sort()).toEqual([...REQUIRED].sort());
  });

  it('reads the PR, labels or comments only in pull_request steps', () => {
    const prOnly = steps.filter(({ step }) => /github\.event\.pull_request|\bgh pr\b|gh api/.test(JSON.stringify(step)));
    for (const { where, step } of prOnly) expect(step.if, where).toMatch(/github\.event_name == 'pull_request'/);
  });

  it('creates no deployment for a queue group', () => {
    for (const { file, check, job } of queued) {
      if (job.environment === undefined) continue;
      expect(typeof job.environment, `${file} ${check}`).toBe('object');
      expect(String((job.environment as { deployment?: unknown }).deployment), `${file} ${check}`).toBe("${{ github.event_name != 'merge_group' }}");
    }
  });

  it('builds the image with no registry, credentials or environment, on every event', () => {
    const [build] = checks.filter((c) => c.check === 'build');
    expect(build.job.environment).toBeUndefined();
    expect(build.wf.permissions).toEqual({ contents: 'read' });
    for (const step of build.job.steps ?? []) {
      expect(step.uses ?? '', step.name).not.toMatch(/^(aws-actions\/|docker\/login-action|docker\/build-push-action)/);
      expect(step.run ?? '', step.name).not.toMatch(/docker\s+(push|login)|--push\b/);
    }
    expect(build.job.steps?.some((step) => /^docker build\b/.test(step.run ?? ''))).toBe(true);
  });

  it('builds on Node 22 with SHA-pinned actions, and keeps PRs on a public repo off the billed runner', () => {
    const [build] = checks.filter((c) => c.check === 'build');
    for (const step of build.job.steps ?? []) if (step.uses) expect(step.uses, step.name).toMatch(/@[0-9a-f]{40}$/);
    expect(build.job.steps?.find((step) => step.uses?.startsWith('actions/setup-node@'))?.with?.['node-version']).toBe(22);
    // Pins the exact string on purpose: a tripwire so any runner change gets a deliberate review.
    expect(build.job['runs-on']).toBe(
      "${{ (github.event.repository.private || (github.event_name != 'pull_request' && github.repository_owner == 'stackblitz')) && 'ubuntu-latest-m' || 'ubuntu-latest' }}",
    );
  });

  it('never logs in to AWS or pushes an image for a queue group', () => {
    for (const { where, step } of steps) {
      if (step.uses?.startsWith('aws-actions/')) expect(step.if, where).toMatch(/github\.event_name != 'merge_group'/);
      if (step.uses?.startsWith('docker/build-push-action')) {
        expect(String(step.with?.push), where).toBe("${{ env.PUSH_IMAGE == 'true' }}");
        expect(String(step.with?.['cache-to']), where).toMatch(/^\$\{\{ github\.event_name != 'merge_group' && /);
      }
    }
  });
});
