import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentOrg } from '@/lib/db/org-context';

// Platform limit overrides: the stored value is read leniently, in
// the org's own scope, and cached briefly; and nothing in the org config can
// set one. The DB is mocked; the RLS suite runs the reads and writes on Postgres.

const rows = vi.hoisted(() => ({ value: [] as Array<{ limits: unknown }>, scopes: [] as unknown[] }));
vi.mock('@/lib/db', () => {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => {
      rows.scopes.push(currentOrg());
      return rows.value;
    },
  };
  return { db: { select: () => chain } };
});

const { LIMIT_KEYS, OVERRIDES_TTL_MS, clearPlatformLimitsCache, parseStoredOverrides, readPlatformLimitOverrides } = await import('./limits');
const { OrgConfigError, parseOrgConfigFiles } = await import('@/lib/org-config/loader');

const ORG = '00000000-0000-4000-8000-0000000000a1';

beforeEach(() => {
  rows.value = [];
  rows.scopes.length = 0;
  clearPlatformLimitsCache();
});

describe('LIMIT_KEYS', () => {
  it("are org.yaml limits' keys, so a key added there can be overridden", () => {
    expect(LIMIT_KEYS).toEqual([
      'maxConcurrentRuns',
      'maxRunsPerHour',
      'dailyLlmTokens',
      'warehouseQueriesPerHour',
      'warehouseQuerySecondsPerDay',
      'monthlyLlmTokens',
      'warehouseQuerySecondsPerMonth',
    ]);
  });
});

describe('parseStoredOverrides', () => {
  it('keeps positive whole numbers of known keys and skips the rest, rather than failing', () => {
    expect(parseStoredOverrides({ maxConcurrentRuns: 9, maxRunsPerHour: 0, dailyLlmTokens: 1.5, warehouseQueriesPerHour: '7', fromNewerBuild: 3 })).toEqual({
      maxConcurrentRuns: 9,
    });
    expect(parseStoredOverrides(null)).toEqual({});
    expect(parseStoredOverrides('x')).toEqual({});
  });
});

describe('readPlatformLimitOverrides', () => {
  it("reads the org's row in the org's own scope, {} without one", async () => {
    expect(await readPlatformLimitOverrides(ORG, 0)).toEqual({});
    expect(rows.scopes).toEqual([{ orgId: ORG }]);
  });

  it('reuses a read for OVERRIDES_TTL_MS', async () => {
    rows.value = [{ limits: { maxConcurrentRuns: 4 } }];
    expect(await readPlatformLimitOverrides(ORG, 1_000)).toEqual({ maxConcurrentRuns: 4 });
    rows.value = [{ limits: { maxConcurrentRuns: 8 } }];
    expect(await readPlatformLimitOverrides(ORG, 1_000 + OVERRIDES_TTL_MS - 1)).toEqual({ maxConcurrentRuns: 4 });
    expect(await readPlatformLimitOverrides(ORG, 1_000 + OVERRIDES_TTL_MS)).toEqual({ maxConcurrentRuns: 8 });
    expect(rows.scopes).toHaveLength(2);
  });
});

describe("an org's admins can't set an override", () => {
  it('org.yaml has no key for one: saving or importing one is refused', () => {
    for (const key of ['platformLimits', 'platform_org_limits', 'overrides']) {
      expect(() => parseOrgConfigFiles({ orgYaml: `${key}:\n  maxConcurrentRuns: 500\n` })).toThrow(OrgConfigError);
    }
    expect(() => parseOrgConfigFiles({ orgYaml: 'limits:\n  platform:\n    maxConcurrentRuns: 500\n' })).toThrow(OrgConfigError);
  });

  // Saving, importing and restoring the org config write org_config_versions only.
  it('only this module writes platform_org_limits', () => {
    const root = path.resolve(__dirname, '../..');
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) return files(file);
        return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [file] : [];
      });
    const writers = files(root)
      .filter((file) => /\.(insert|update|delete)\(\s*platformOrgLimits\b|(INTO|UPDATE|FROM)\s+"?app"?\."?platform_org_limits/i.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file));
    expect(writers).toEqual([path.join('lib', 'platform', 'limits.ts')]);
  });
});
