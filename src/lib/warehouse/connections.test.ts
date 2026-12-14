import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import type { OrgYaml } from '@/lib/org-config/schema';

// The stored config each org reads, by org id.
const stored = new Map<string, OrgYaml>();
const sectionReads: [string, string][] = [];
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (orgId: string, name: keyof OrgYaml) => {
    sectionReads.push([orgId, name]);
    return stored.get(orgId)?.[name];
  },
}));

// app.org_secrets with no rows: a "secret:NAME" ref resolves only from orgSecrets, by org and name.
vi.mock('@/lib/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));
const orgSecrets = new Map<string, string>();
vi.mock('@/lib/org-config/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/org-config/secrets')>();
  return {
    ...actual,
    resolveSecretRef: async (ref: string, orgId: string) => orgSecrets.get(`${orgId}/${ref}`) ?? actual.resolveSecretRef(ref, orgId),
  };
});

const { ConnectionUnavailableError, getConnection, getDefaultConnection, getDefaultControlPlane, listConnections, listPortableConnections } = await import('./connections');
const { parseOrgConfigFiles, readStoredOrgConfig } = await import('@/lib/org-config/loader');
const { ORG_CONFIG_SCHEMA_VERSION } = await import('@/lib/org-config/schema');
const { resolveWarehouseCredentials } = await import('@/lib/warehouse/adapters/snowflake/resolve');
const { snowflakeCredentials } = await import('./adapters/snowflake');
const { postgresAdapter } = await import('./adapters/postgres');
const { snowflakeAdapter } = await import('./adapters/snowflake');

const TENANT = 'org-tenant';
const PACK_ORG_YAML = readFileSync(path.resolve(__dirname, '../org-config/__fixtures__/packs/example/org.yaml'), 'utf8');

const orgYaml = (yaml: string) => parseOrgConfigFiles({ orgYaml: yaml }).org;

/** `yaml`'s warehouse section moved to connections.warehouse, as the issue's migration writes it. */
function asConnection(yaml: string): string {
  const org = orgYaml(yaml);
  const { warehouse, ...rest } = org;
  return JSON.stringify({ ...rest, connections: { warehouse: { ...warehouse, label: 'Warehouse', default: true } } });
}

beforeEach(() => {
  stored.clear();
  orgSecrets.clear();
  sectionReads.length = 0;
  vi.stubEnv('SNOWFLAKE_TOKEN', 'pat-value');
});
afterEach(() => vi.unstubAllEnvs());

describe('the legacy warehouse section as the connection "warehouse"', () => {
  it("resolves a pack's warehouse (Example Co) to the settings and login today's path builds, byte for byte", async () => {
    const org = orgYaml(PACK_ORG_YAML);
    stored.set(SINGLE_ORG_ID, org);
    const connection = await getDefaultConnection(SINGLE_ORG_ID);
    expect(connection).toMatchObject({ id: 'warehouse', type: 'snowflake', label: 'Warehouse', default: true, enabled: true });
    const { type: _type, ...settings } = org.warehouse!;
    expect(JSON.stringify(connection!.settings)).toBe(JSON.stringify(settings));
    expect(connection!.adapter).toBe(snowflakeAdapter);
    expect(connection!.secrets).toEqual({ secret: 'pat-value' });
    const today = await resolveWarehouseCredentials(SINGLE_ORG_ID, { org });
    expect(JSON.stringify(snowflakeCredentials(connection!.settings as never, connection!.secrets))).toBe(JSON.stringify(today));
  });

  it('resolves the same settings and login once the section is moved to connections.warehouse', async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(PACK_ORG_YAML));
    const legacy = await getDefaultConnection(SINGLE_ORG_ID);
    stored.set(SINGLE_ORG_ID, orgYaml(asConnection(PACK_ORG_YAML)));
    const moved = await getDefaultConnection(SINGLE_ORG_ID);
    const { adapter: _a, ...legacyRest } = legacy!;
    const { adapter: _b, ...movedRest } = moved!;
    expect(JSON.stringify(movedRest)).toBe(JSON.stringify(legacyRest));
    expect(JSON.stringify(snowflakeCredentials(moved!.settings as never, moved!.secrets))).toBe(
      JSON.stringify(snowflakeCredentials(legacy!.settings as never, legacy!.secrets)),
    );
  });

  it('maps an encrypted key pair with a role the same way, passphrase included', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pass' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    vi.stubEnv('SNOWFLAKE_PRIVATE_KEY', privateKey);
    vi.stubEnv('SNOWFLAKE_KEY_PASSPHRASE', 'pass');
    const yaml = `warehouse:
  type: snowflake
  account: acme-xy12345
  username: SVC
  warehouse: WH
  database: D
  schema: S
  role: READER
  auth: { mode: keypair, secretRef: env:SNOWFLAKE_PRIVATE_KEY, privateKeyPassphraseRef: env:SNOWFLAKE_KEY_PASSPHRASE }
`;
    const org = orgYaml(yaml);
    const today = await resolveWarehouseCredentials(SINGLE_ORG_ID, { org });
    for (const config of [org, orgYaml(asConnection(yaml))]) {
      stored.set(SINGLE_ORG_ID, config);
      const connection = await getDefaultConnection(SINGLE_ORG_ID);
      expect(Object.keys(connection!.secrets)).toEqual(['secret', 'passphrase']);
      expect(JSON.stringify(snowflakeCredentials(connection!.settings as never, connection!.secrets))).toBe(JSON.stringify(today));
    }
  });

  it('configures nothing without either section: the SNOWFLAKE_* env fallback stays with snowflake/resolve.ts', async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(''));
    expect(await getDefaultConnection(SINGLE_ORG_ID)).toBeNull();
    expect(await listConnections(SINGLE_ORG_ID)).toEqual([]);
    expect(await getDefaultConnection('org-with-nothing-stored')).toBeNull();
  });

  it('lists the env fallback as "warehouse" for portability in the deployment\'s own org only, as selectConnection reads it', async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(''));
    expect(await listPortableConnections(SINGLE_ORG_ID)).toEqual([
      { id: 'warehouse', type: 'snowflake', label: 'Warehouse', default: true, enabled: true },
    ]);
    expect(await listPortableConnections('org-with-nothing-stored')).toEqual([]);
  });
});

describe('connections', () => {
  const TWO = `connections:
  app_db:
    type: postgres
    label: Product database
    description: Live app tables.
    host: db.example.com
    database: app
    user: qn_reader
    schemas: [public]
    ssl: { mode: verify-full, caRef: env:PG_CA }
    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }
  finance:
    type: snowflake
    label: Finance
    description: Marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: env:SNOWFLAKE_TOKEN }
  old:
    type: snowflake
    label: Old
    description: Retired.
    enabled: false
    account: acme-old
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: env:SNOWFLAKE_TOKEN }
`;

  it('lists the enabled ones, default first, without settings or secret references', async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(TWO));
    expect(await listConnections(SINGLE_ORG_ID)).toEqual([
      { id: 'finance', type: 'snowflake', label: 'Finance', description: 'Marts.', default: true, enabled: true },
      { id: 'app_db', type: 'postgres', label: 'Product database', description: 'Live app tables.', default: false, enabled: true },
    ]);
  });

  it('lists every one for portability, disabled ones too, in file order and without settings', async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(TWO));
    expect((await listPortableConnections(SINGLE_ORG_ID)).map(({ id, type, label, enabled }) => [id, type, label, enabled])).toEqual([
      ['app_db', 'postgres', 'Product database', true],
      ['finance', 'snowflake', 'Finance', true],
      ['old', 'snowflake', 'Old', false],
    ]);
    expect(JSON.stringify(await listPortableConnections(SINGLE_ORG_ID))).not.toContain('secretRef');
  });

  // What /api/health reads instead of connecting.
  describe('a control plane', () => {
    const NEON = '    controlPlane: { provider: neon, apiKeyRef: secret:NEON_API_KEY, projectId: shiny-wind-028834, endpointId: ep-little-smoke-851426 }\n';
    const pgDefault = (extra: string) => `connections:\n  app_db:\n    type: postgres\n    label: Product database\n    default: true\n    host: ep-little-smoke-851426.us-east-2.aws.neon.tech\n    database: app\n    user: qn_reader\n    schemas: [public]\n    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }\n${extra}`;

    it("is the default's, read without resolving any secret", async () => {
      stored.set(SINGLE_ORG_ID, orgYaml(pgDefault(NEON)));
      expect(await getDefaultControlPlane(SINGLE_ORG_ID)).toEqual({
        id: 'app_db',
        controlPlane: { provider: 'neon', apiKeyRef: 'secret:NEON_API_KEY', projectId: 'shiny-wind-028834', endpointId: 'ep-little-smoke-851426' },
      });
      // Neither secret is stored: resolving one would have thrown.
      expect(orgSecrets.size).toBe(0);
    });

    it('is null when the default sets none, or only another connection does', async () => {
      stored.set(SINGLE_ORG_ID, orgYaml(pgDefault('')));
      expect(await getDefaultControlPlane(SINGLE_ORG_ID)).toBeNull();
      stored.set(SINGLE_ORG_ID, orgYaml(TWO.replace('    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }\n', `    auth: { mode: password, secretRef: secret:DB_APP_PASSWORD }\n${NEON}`)));
      expect(await getDefaultControlPlane(SINGLE_ORG_ID)).toBeNull();
      stored.set(SINGLE_ORG_ID, orgYaml(''));
      expect(await getDefaultControlPlane(SINGLE_ORG_ID)).toBeNull();
    });

    it('stays out of the connection lists', async () => {
      stored.set(SINGLE_ORG_ID, orgYaml(pgDefault(NEON)));
      for (const list of [await listConnections(SINGLE_ORG_ID), await listPortableConnections(SINGLE_ORG_ID)]) {
        expect(list).toHaveLength(1);
        expect(list[0]).not.toHaveProperty('controlPlane');
        expect(JSON.stringify(list)).not.toMatch(/NEON_API_KEY|shiny-wind|controlPlane/);
      }
    });
  });

  it("gets one by id with its engine's adapter and secrets by role", async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(TWO));
    vi.stubEnv('PG_CA', 'ca-pem');
    // A secret: ref of the org: missing here (no rows), so resolving it names the connection and the reference.
    await expect(getConnection(SINGLE_ORG_ID, 'app_db')).rejects.toThrow(
      new ConnectionUnavailableError('Connection "app_db": Secret reference "secret:DB_APP_PASSWORD": no org secret named "DB_APP_PASSWORD"'),
    );
    orgSecrets.set(`${SINGLE_ORG_ID}/secret:DB_APP_PASSWORD`, 'pg-password');
    const connection = await getConnection(SINGLE_ORG_ID, 'app_db');
    expect(connection).toMatchObject({ id: 'app_db', type: 'postgres', default: false, settings: { host: 'db.example.com', port: 5432 } });
    expect(connection!.adapter).toBe(postgresAdapter);
    expect(connection!.secrets).toEqual({ password: 'pg-password', ca: 'ca-pem' });
    expect(await getDefaultConnection(SINGLE_ORG_ID)).toMatchObject({ id: 'finance', secrets: { secret: 'pat-value' } });
  });

  it('returns null for an id the org lacks, and refuses a disabled one by name', async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(TWO));
    expect(await getConnection(SINGLE_ORG_ID, 'marketing')).toBeNull();
    await expect(getConnection(SINGLE_ORG_ID, 'old')).rejects.toThrow(new ConnectionUnavailableError('Connection "old" is disabled'));
  });

  it('says why there is no default when a read left out a default of an unknown type, and promotes no other', async () => {
    const lake = '  lake:\n    type: trino\n    label: Lake\n    description: d\n    host: trino.example.com\n    default: true\n';
    const read = (yaml: string) => {
      const { config } = readStoredOrgConfig({ orgYaml: yaml, schemaVersion: ORG_CONFIG_SCHEMA_VERSION });
      if (config instanceof Error) throw config;
      return config.org;
    };
    const noDefault = new ConnectionUnavailableError(
      'No default connection: the stored default is of a type this build does not know (a newer build saved it), so it is left out. Name a connection, or save a default this build knows.',
    );
    stored.set(SINGLE_ORG_ID, read(TWO.replace('    default: true\n', '') + lake));
    await expect(getDefaultConnection(SINGLE_ORG_ID)).rejects.toThrow(noDefault);
    expect((await listConnections(SINGLE_ORG_ID)).map((c) => [c.id, c.default])).toEqual([['app_db', false], ['finance', false]]);
    expect(await getConnection(SINGLE_ORG_ID, 'finance')).toMatchObject({ id: 'finance', default: false });
    // Every entry unknown: still no default, and no fallback to a warehouse section.
    stored.set(SINGLE_ORG_ID, read(`connections:\n${lake}`));
    await expect(getDefaultConnection(SINGLE_ORG_ID)).rejects.toThrow(noDefault);
    expect(await listConnections(SINGLE_ORG_ID)).toEqual([]);
  });

  it("reads only the asking org's config, and refuses another org's env: references", async () => {
    stored.set(SINGLE_ORG_ID, orgYaml(TWO));
    stored.set(TENANT, orgYaml(TWO.replace('account: acme-xy12345', 'account: tenant-1')));
    expect(await getConnection('org-other', 'finance')).toBeNull();
    // The tenant's own config, but its env: reference is the deployment's env, which only the deployment's org reads.
    const error = await getConnection(TENANT, 'finance').catch((e) => e);
    expect(error).toBeInstanceOf(ConnectionUnavailableError);
    expect(error.message).toMatch(/^Connection "finance": Secret reference "env:SNOWFLAKE_TOKEN": only secret: references/);
    expect(error.message).not.toContain('pat-value');
    expect(new Set(sectionReads.map(([orgId]) => orgId))).toEqual(new Set(['org-other', TENANT]));
  });
});
