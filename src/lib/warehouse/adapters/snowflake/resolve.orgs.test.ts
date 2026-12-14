import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import type { OrgConfig } from '@/lib/org-config/schema';
import type { DecryptedCredentials } from '@/types';

// The warehouse of an org other than the deployment's: only what it
// saved, never the deployment's SNOWFLAKE_* env, and its pooled login is its own.

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

// Saved configs by org; an org with none has nothing saved.
const saved = new Map<string, { config: OrgConfig; version: number }>();
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (orgId: string, name: 'warehouse') => saved.get(orgId)?.config.org[name],
  getOrgConfigVersion: async (orgId: string) => saved.get(orgId)?.version ?? null,
}));
vi.mock('@/lib/org-config/secrets', () => {
  class OrgSecretError extends Error {}
  return {
    OrgSecretError,
    resolveSecretRef: async (ref: string, orgId: string) => {
      if (ref.startsWith('env:')) throw new OrgSecretError(`env refs are not under test (${orgId})`);
      return `${orgId}/${ref}`;
    },
  };
});

let connectionCount = 0;
const createConnection = vi.fn(async (_creds: DecryptedCredentials) => ({ id: ++connectionCount }));
const destroyConnection = vi.fn(async () => {});
vi.mock('./connection', () => ({ createConnection, destroyConnection }));

const { connectWarehouse, getDefaultCredentials, getDefaultWarehouseFingerprint, isWarehouseConfigured, resolveWarehouse, resolveWarehouseCredentials, warehouseConnectionId } =
  await import('./resolve');
const { closeAllConnections, getConnectionStats } = await import('./session-connection');
const { parseOrgConfigFiles } = await import('@/lib/org-config/loader');

const ENV = {
  SNOWFLAKE_ACCOUNT: 'env-account',
  SNOWFLAKE_USERNAME: 'ENV_USER',
  SNOWFLAKE_TOKEN: 'env-token',
  SNOWFLAKE_PASSWORD: 'env-password',
  SNOWFLAKE_WAREHOUSE: 'ENV_WH',
  SNOWFLAKE_DATABASE: 'ENV_DB',
  SNOWFLAKE_SCHEMA: 'ENV_SCHEMA',
};

const warehouseYaml = (warehouse: string) =>
  ['warehouse:', '  type: snowflake', '  account: acme-xy12345', '  username: SVC_ACME', `  warehouse: ${warehouse}`, '  database: ANALYTICS', '  schema: CORE', '  auth:', '    mode: pat', '    secretRef: secret:SNOWFLAKE', ''].join('\n');

const store = (orgId: string, orgYaml: string, version = 1) => saved.set(orgId, { config: parseOrgConfigFiles({ orgYaml }), version });
const ctx = (orgId: string) => ({ purpose: 'agent-run', orgId, requesterId: 'user-1', ownerId: 'user-1' }) as const;

beforeEach(() => {
  saved.clear();
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  createConnection.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeAllConnections();
});

describe('another org than the deployment\'s', () => {
  it('never falls back to the SNOWFLAKE_* env: no credentials, not configured, no login', async () => {
    expect(await resolveWarehouseCredentials(OTHER_ORG)).toBeNull();
    expect(await getDefaultCredentials(OTHER_ORG)).toBeNull();
    expect(await isWarehouseConfigured(OTHER_ORG)).toBe(false);
    expect(await connectWarehouse(ctx(OTHER_ORG))).toBeNull();
    expect(await resolveWarehouse(ctx(OTHER_ORG))).toBeNull();
    expect(createConnection).not.toHaveBeenCalled();
    // A saved config without a warehouse section doesn't either.
    store(OTHER_ORG, 'org:\n  displayName: Beta\n');
    expect(await isWarehouseConfigured(OTHER_ORG)).toBe(false);
    expect(await getDefaultCredentials(OTHER_ORG)).toBeNull();
  });

  it('keeps the env fallback for the deployment\'s own org', async () => {
    expect(await isWarehouseConfigured(SINGLE_ORG_ID)).toBe(true);
    expect(await getDefaultCredentials(SINGLE_ORG_ID)).toMatchObject({ account: 'env-account', username: 'ENV_USER', token: 'env-token' });
  });

  it('has a fingerprint with none of the env settings', async () => {
    const fingerprint = await getDefaultWarehouseFingerprint(OTHER_ORG);
    for (const value of Object.values(ENV)) expect(fingerprint).not.toContain(value);
    expect(JSON.parse(fingerprint)).toEqual({ version: null, source: 'env', hasSecret: false });
  });

  it('connects with its own saved warehouse and secret', async () => {
    store(OTHER_ORG, warehouseYaml('BETA_WH'));
    expect(await isWarehouseConfigured(OTHER_ORG)).toBe(true);
    expect(await getDefaultCredentials(OTHER_ORG)).toMatchObject({ username: 'SVC_ACME', token: `${OTHER_ORG}/secret:SNOWFLAKE`, warehouse: 'BETA_WH' });
  });
});

describe('the pooled connection', () => {
  it('is per org: one org\'s settings change retires only its own login', async () => {
    store(SINGLE_ORG_ID, warehouseYaml('ACME_WH'));
    store(OTHER_ORG, warehouseYaml('BETA_WH'));
    const acme = await resolveWarehouse(ctx(SINGLE_ORG_ID));
    const beta = await resolveWarehouse(ctx(OTHER_ORG));
    expect(beta).not.toBe(acme);
    const acmeId = warehouseConnectionId(saved.get(SINGLE_ORG_ID)!.config, true);

    store(OTHER_ORG, warehouseYaml('BIGGER_WH'), 2);
    const bigger = await resolveWarehouse(ctx(OTHER_ORG));
    expect(bigger).not.toBe(beta);
    expect(new Set(getConnectionStats().sessionIds)).toEqual(new Set([acmeId, `${warehouseConnectionId(saved.get(OTHER_ORG)!.config, false)}-${OTHER_ORG}`]));
    // The deployment org still gets its pooled login.
    expect(await resolveWarehouse(ctx(SINGLE_ORG_ID))).toBe(acme);
    expect(createConnection).toHaveBeenCalledTimes(3);
  });

  it('is the same login for a connections-only org as for its warehouse section', async () => {
    store(OTHER_ORG, warehouseYaml('BETA_WH'));
    const legacy = await resolveWarehouse(ctx(OTHER_ORG));
    const legacyIds = getConnectionStats().sessionIds;
    const entry = warehouseYaml('BETA_WH').split('\n').slice(1).filter(Boolean).map((line) => `  ${line}`);
    store(OTHER_ORG, ['connections:', '  finance:', entry[0], '    label: Finance', '    default: true', ...entry.slice(1), ''].join('\n'), 2);
    expect(await resolveWarehouse(ctx(OTHER_ORG))).toBe(legacy);
    expect(getConnectionStats().sessionIds).toEqual(legacyIds);
    expect(legacyIds).toEqual([`${warehouseConnectionId(saved.get(OTHER_ORG)!.config, false)}-${OTHER_ORG}`]);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it('never shares a login between orgs with equal settings: each resolves its own secrets', async () => {
    store(SINGLE_ORG_ID, warehouseYaml('SAME_WH'));
    store(OTHER_ORG, warehouseYaml('SAME_WH'));
    const acme = await resolveWarehouse(ctx(SINGLE_ORG_ID));
    const beta = await resolveWarehouse(ctx(OTHER_ORG));
    expect(beta).not.toBe(acme);
    expect(await resolveWarehouse(ctx(SINGLE_ORG_ID))).toBe(acme);
    expect(await resolveWarehouse(ctx(OTHER_ORG))).toBe(beta);
    expect(createConnection.mock.calls.map(([c]) => c.token)).toEqual([`${SINGLE_ORG_ID}/secret:SNOWFLAKE`, `${OTHER_ORG}/secret:SNOWFLAKE`]);
  });
});
