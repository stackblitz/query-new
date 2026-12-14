import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const getLatestOrgConfigVersion = vi.fn();
const seedOrgConfigIfEmpty = vi.fn();
const saveOrgConfigIfLatest = vi.fn();
const evalsYamlPin = vi.fn();
vi.mock('./store', () => ({
  evalsYamlPin: (orgId: string, latest: unknown) => evalsYamlPin(orgId, latest),
  getLatestOrgConfigVersion: (orgId: string) => getLatestOrgConfigVersion(orgId),
  seedOrgConfigIfEmpty: (orgId: string, input: unknown) => seedOrgConfigIfEmpty(orgId, input),
  saveOrgConfigIfLatest: (orgId: string, input: unknown, expected: number) => saveOrgConfigIfLatest(orgId, input, expected),
}));

const { bootstrapOrgConfigPack, PACK_ACTOR, syncOrgConfigFromPack } = await import('./bootstrap');
const { readOrgConfigPack, resolvePackLocation } = await import('./pack');
const { ORG_CONFIG_SCHEMA_VERSION } = await import('./schema');

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const packDir = path.join(repoRoot, 'src/lib/org-config/__fixtures__/packs/example');
const EVALS = 'cases:\n  - { id: arr, question: ARR?, rubric: A figure. }\n';

beforeEach(() => {
  getLatestOrgConfigVersion.mockReset().mockResolvedValue(null);
  seedOrgConfigIfEmpty.mockReset().mockResolvedValue({ version: 1 });
  saveOrgConfigIfLatest.mockReset().mockResolvedValue({ version: 4 });
  evalsYamlPin.mockReset().mockResolvedValue(null);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('resolvePackLocation', () => {
  it('maps a bare name under packs/ and treats anything else as a path', () => {
    expect(resolvePackLocation('example', '/app', {})).toEqual({ dir: '/app/packs/example', label: 'packs/example' });
    expect(resolvePackLocation('./custom/acme', '/app', {})).toEqual({ dir: '/app/custom/acme', label: './custom/acme' });
    expect(resolvePackLocation('/etc/pack', '/app', {})).toEqual({ dir: '/etc/pack', label: '/etc/pack' });
  });

  it('maps a bare name under QN_PACKS_DIR, labelled by its directory; a path is unaffected', () => {
    const env = { QN_PACKS_DIR: '/srv/packs' };
    expect(resolvePackLocation('example', '/app', env)).toEqual({ dir: '/srv/packs/example', label: '/srv/packs/example' });
    expect(resolvePackLocation('./custom/acme', '/app', env)).toEqual({ dir: '/app/custom/acme', label: './custom/acme' });
    // The default directory spelled out keeps the packs/<name> label.
    expect(resolvePackLocation('example', '/app', { QN_PACKS_DIR: './packs/' })).toEqual({ dir: '/app/packs/example', label: 'packs/example' });
  });
});

describe('bootstrapOrgConfigPack from QN_PACKS_DIR', () => {
  // acme: a pack in the repo's default packs/ directory, labelled packs/<name> there.
  it('seeds the same files from a copy of the pack outside the app', async () => {
    const acmeDir = path.join(repoRoot, 'packs/acme');
    const root = mkdtempSync(path.join(tmpdir(), 'qn-packs-'));
    try {
      cpSync(acmeDir, path.join(root, 'acme'), { recursive: true });
      vi.stubEnv('QN_PACKS_DIR', root);
      expect(await bootstrapOrgConfigPack('acme')).toBe('seeded');
      vi.unstubAllEnvs();
      expect(await bootstrapOrgConfigPack('acme')).toBe('seeded');
      const [moved, repo] = seedOrgConfigIfEmpty.mock.calls;
      expect(moved[1]).toEqual({ ...repo[1], note: `seeded from ${path.join(root, 'acme')}` });
      expect(repo[1]).toMatchObject({ ...readOrgConfigPack(acmeDir), note: 'seeded from packs/acme' });
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('bootstrapOrgConfigPack', () => {
  it('does nothing without ORG_CONFIG_PACK', async () => {
    expect(await bootstrapOrgConfigPack(undefined)).toBe('disabled');
    expect(await bootstrapOrgConfigPack('  ')).toBe('disabled');
    expect(getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('never touches a version an admin saved, valid or not', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 3, createdBy: 'a@example.com', orgYaml: '', semanticYaml: '', knowledgeMd: '' });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('configured');
    getLatestOrgConfigVersion.mockResolvedValue({ version: 3, createdBy: 'a@example.com', orgYaml: 'unknownKey: 1\n', semanticYaml: '', knowledgeMd: '' });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('configured');
    expect(seedOrgConfigIfEmpty).not.toHaveBeenCalled();
    expect(saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('leaves its own version alone while the pack is unchanged', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 3, createdBy: PACK_ACTOR, ...readOrgConfigPack(packDir) });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('configured');
    expect(saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('saves a changed pack over the version it seeded, conditional on that version', async () => {
    const files = readOrgConfigPack(packDir);
    getLatestOrgConfigVersion.mockResolvedValue({ version: 3, createdBy: PACK_ACTOR, ...files, semanticYaml: 'cubes: []\n' });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('updated');
    expect(saveOrgConfigIfLatest).toHaveBeenCalledWith(SINGLE_ORG_ID, { ...files, actor: PACK_ACTOR, note: `updated from ${packDir}`, warnOnEvalCaseConnections: true }, 3);
    expect(seedOrgConfigIfEmpty).not.toHaveBeenCalled();
  });

  it('replaces its own version that no longer validates', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 2, createdBy: PACK_ACTOR, orgYaml: 'unknownKey: 1\n', semanticYaml: '', knowledgeMd: '' });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('updated');
  });

  it('never replaces its own version saved under a newer schema', async () => {
    const files = readOrgConfigPack(packDir);
    getLatestOrgConfigVersion.mockResolvedValue({ version: 5, createdBy: PACK_ACTOR, schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1, ...files, semanticYaml: 'cubes: []\n' });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('configured');
    expect(saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/version 5 .* newer than this build/));

    getLatestOrgConfigVersion.mockResolvedValue({ version: 5, createdBy: PACK_ACTOR, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, ...files, semanticYaml: 'cubes: []\n' });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('updated');
  });

  it('reports a lost update race as configured', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 3, createdBy: PACK_ACTOR, orgYaml: '', semanticYaml: '', knowledgeMd: '' });
    saveOrgConfigIfLatest.mockResolvedValue(null);
    expect(await bootstrapOrgConfigPack(packDir)).toBe('configured');
  });

  it('seeds an empty store from the pack files', async () => {
    expect(await bootstrapOrgConfigPack(packDir)).toBe('seeded');
    expect(getLatestOrgConfigVersion).toHaveBeenCalledWith(SINGLE_ORG_ID);
    const [orgId, input] = seedOrgConfigIfEmpty.mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(input).toMatchObject({ actor: PACK_ACTOR, note: `seeded from ${packDir}` });
    expect(input.orgYaml).toContain('id: example');
    expect(input.semanticYaml).toContain('CUBE_ACCOUNTS_DAILY');
    expect(input.knowledgeMd).toContain("Example Co: the neutral fixture pack's knowledge.md");
  });

  it('seeds evals.yaml when the pack ships one, and none when it does not', async () => {
    expect(readOrgConfigPack(packDir).evalsYaml).toBe('');
    const dir = mkdtempSync(path.join(tmpdir(), 'pack-'));
    try {
      writeFileSync(path.join(dir, 'org.yaml'), 'org:\n  allowedEmailDomains: [acme.com]\n');
      writeFileSync(path.join(dir, 'evals.yaml'), EVALS);
      expect(await bootstrapOrgConfigPack(dir)).toBe('seeded');
      expect(seedOrgConfigIfEmpty.mock.calls[0][1]).toMatchObject({ evalsYaml: EVALS, knowledgeMd: '' });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('saves a pack whose only change is evals.yaml', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 3, createdBy: PACK_ACTOR, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, ...readOrgConfigPack(packDir), evalsYaml: EVALS });
    expect(await bootstrapOrgConfigPack(packDir)).toBe('updated');
    expect(saveOrgConfigIfLatest.mock.calls[0][1]).toMatchObject({ evalsYaml: '' });
  });

  it('keeps the eval KPIs a default move pinned while the pack ships the file it pinned', async () => {
    const orgYaml = 'org:\n  allowedEmailDomains: [acme.com]\n';
    const kpi = 'cases:\n  - id: arr\n    question: ARR?\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: SELECT 1 }\n';
    const pinned = kpi.replace('SELECT 1 }', 'SELECT 1, connection: finance }');
    const dir = mkdtempSync(path.join(tmpdir(), 'pack-'));
    const ship = (evalsYaml: string) => writeFileSync(path.join(dir, 'evals.yaml'), evalsYaml);
    try {
      writeFileSync(path.join(dir, 'org.yaml'), orgYaml);
      ship(kpi);
      const own = { version: 3, createdBy: PACK_ACTOR, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, orgYaml, semanticYaml: '', knowledgeMd: '' };
      // The store recorded version 3 as version 2's file pinned (pin-unset-saved-sql.db.test.ts covers the record).
      evalsYamlPin.mockResolvedValue({ from: 2, evalsYaml: kpi });
      getLatestOrgConfigVersion.mockResolvedValue({ ...own, evalsYaml: pinned });
      expect(await bootstrapOrgConfigPack(dir)).toBe('configured');
      expect(evalsYamlPin).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.objectContaining({ version: 3, evalsYaml: pinned }));
      expect(saveOrgConfigIfLatest).not.toHaveBeenCalled();
      // Another change to the pack is saved with the pinned file, carrying the record.
      getLatestOrgConfigVersion.mockResolvedValue({ ...own, knowledgeMd: 'old', evalsYaml: pinned });
      expect(await bootstrapOrgConfigPack(dir)).toBe('updated');
      expect(saveOrgConfigIfLatest.mock.calls[0][1]).toMatchObject({ knowledgeMd: '', evalsYaml: pinned, evalsPinnedFrom: 2 });
      // The pack shipping the pinned file itself: saved though nothing differs, with no record, ending the pin.
      getLatestOrgConfigVersion.mockResolvedValue({ ...own, evalsYaml: pinned });
      ship(pinned);
      expect(await bootstrapOrgConfigPack(dir)).toBe('updated');
      expect(saveOrgConfigIfLatest.mock.calls[1][1]).toEqual({ orgYaml, semanticYaml: '', knowledgeMd: '', evalsYaml: pinned, actor: PACK_ACTOR, note: `updated from ${dir}`, warnOnEvalCaseConnections: true });
      // Any other file the pack ships is stored as written.
      ship(kpi.replace('ARR?', 'What is ARR?'));
      expect(await bootstrapOrgConfigPack(dir)).toBe('updated');
      expect(saveOrgConfigIfLatest.mock.calls[2][1]).toMatchObject({ evalsYaml: kpi.replace('ARR?', 'What is ARR?') });
      expect(saveOrgConfigIfLatest.mock.calls[2][1]).not.toHaveProperty('evalsPinnedFrom');
      // With no pin recorded, a stored file other than the pack's is replaced by the pack's.
      evalsYamlPin.mockResolvedValue(null);
      ship(kpi);
      expect(await bootstrapOrgConfigPack(dir)).toBe('updated');
      expect(saveOrgConfigIfLatest.mock.calls[3][1]).toMatchObject({ evalsYaml: kpi });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it('reports a lost race as configured', async () => {
    seedOrgConfigIfEmpty.mockResolvedValue(null);
    expect(await bootstrapOrgConfigPack(packDir)).toBe('configured');
  });

  it('fails loudly on a missing pack', async () => {
    await expect(bootstrapOrgConfigPack(path.join(repoRoot, 'packs/does-not-exist'))).rejects.toThrow(/ENOENT/);
  });
});

describe('syncOrgConfigFromPack', () => {
  const ORG = '00000000-0000-0000-0000-0000000000d1';
  const files = readOrgConfigPack(packDir);

  it("seeds and updates the given org's config, by the deployment pack's rules", async () => {
    const read = vi.fn(() => files);
    expect(await syncOrgConfigFromPack(ORG, { label: 'packs/acme/demo', read })).toBe('seeded');
    expect(getLatestOrgConfigVersion).toHaveBeenCalledWith(ORG);
    expect(seedOrgConfigIfEmpty).toHaveBeenCalledWith(ORG, { ...files, actor: PACK_ACTOR, note: 'seeded from packs/acme/demo', warnOnEvalCaseConnections: true });

    getLatestOrgConfigVersion.mockResolvedValue({ version: 7, createdBy: PACK_ACTOR, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, ...files, knowledgeMd: 'old' });
    expect(await syncOrgConfigFromPack(ORG, { label: 'packs/acme/demo', read })).toBe('updated');
    expect(saveOrgConfigIfLatest).toHaveBeenCalledWith(ORG, { ...files, actor: PACK_ACTOR, note: 'updated from packs/acme/demo', warnOnEvalCaseConnections: true }, 7);
  });

  it('never reads the pack once an admin has saved', async () => {
    getLatestOrgConfigVersion.mockResolvedValue({ version: 7, createdBy: 'a@example.com', ...files });
    const read = vi.fn(() => files);
    expect(await syncOrgConfigFromPack(ORG, { label: 'packs/acme/demo', read })).toBe('configured');
    expect(read).not.toHaveBeenCalled();
    expect(seedOrgConfigIfEmpty).not.toHaveBeenCalled();
    expect(saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});
