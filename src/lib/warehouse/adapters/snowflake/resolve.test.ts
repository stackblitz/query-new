import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgConfig } from '@/lib/org-config/schema';
import type { DecryptedCredentials } from '@/types';
import type { ChosenConnection } from './resolve';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

const ORG = SINGLE_ORG_ID;

let saved: { config: OrgConfig; source: 'db' | 'empty'; version: number | null };
// What getOrgSection throws for a stored warehouse section this build can't read.
let warehouseSectionError: Error | null = null;
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (_orgId: string, name: 'warehouse') => {
    if (warehouseSectionError) throw warehouseSectionError;
    return saved.source === 'db' ? saved.config.org[name] : undefined;
  },
  getOrgConfigVersion: async () => saved.version,
}));

// app.org_secrets with no rows: every "secret:NAME" ref is missing.
vi.mock('@/lib/db', () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));

let connectionCount = 0;
const createConnection = vi.fn(async (_creds: DecryptedCredentials) => ({ id: ++connectionCount }));
const destroyConnection = vi.fn(async () => {});
vi.mock('./connection', () => ({ createConnection, destroyConnection }));

// Whether the one-time pin of unset saved SQL has run.
let pinHasRun = true;
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault: async () => pinHasRun }));

const {
  connectWarehouse,
  defaultConnectionIdForSave,
  getConnectionCredentials,
  getDefaultCredentials,
  getDefaultWarehouseFingerprint,
  isWarehouseConfigured,
  resolveConnectionId,
  resolveWarehouse,
  resolveWarehouseCredentials,
  WarehouseConnectionError,
  warehouseConnectionId,
} = await import('./resolve');
const { closeAllConnections, getConnectionStats } = await import('./session-connection');
const { resolveRunClient } = await import('@/lib/warehouse/adapters/snowflake');
const { OrgConfigError, parseOrgConfigFiles, readStoredOrgConfig } = await import('@/lib/org-config/loader');
const { getDeclaredPackConfig } = await import('@/lib/org-config/pack');

const ENV = {
  SNOWFLAKE_ACCOUNT: 'env-account',
  SNOWFLAKE_USERNAME: 'ENV_USER',
  SNOWFLAKE_TOKEN: 'env-token',
  SNOWFLAKE_PASSWORD: '',
  SNOWFLAKE_WAREHOUSE: 'ENV_WH',
  SNOWFLAKE_DATABASE: 'ENV_DB',
  SNOWFLAKE_SCHEMA: 'ENV_SCHEMA',
};

function warehouseYaml(overrides: { mode?: string; secretRef?: string; passphraseRef?: string; warehouse?: string; role?: string } = {}) {
  const { mode = 'pat', secretRef = 'env:ACME_SNOWFLAKE_TOKEN', passphraseRef, warehouse = 'ACME_WH', role } = overrides;
  return [
    'warehouse:',
    '  type: snowflake',
    '  account: acme-xy12345',
    '  username: SVC_ACME',
    `  warehouse: ${warehouse}`,
    '  database: ANALYTICS',
    '  schema: CORE',
    ...(role ? [`  role: ${role}`] : []),
    '  auth:',
    `    mode: ${mode}`,
    `    secretRef: ${secretRef}`,
    ...(passphraseRef ? [`    privateKeyPassphraseRef: ${passphraseRef}`] : []),
    '',
  ].join('\n');
}

const store = (orgYaml: string, version = 1) => {
  saved = { config: parseOrgConfigFiles({ orgYaml }), source: 'db', version };
};

beforeEach(() => {
  saved = { config: parseOrgConfigFiles({}), source: 'empty', version: null };
  warehouseSectionError = null;
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  vi.stubEnv('ACME_SNOWFLAKE_TOKEN', 'acme-token');
  createConnection.mockClear();
  destroyConnection.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeAllConnections();
});

const chat = { purpose: 'agent-run', orgId: ORG, requesterId: 'user-1', ownerId: 'owner-1' } as const;

const ENV_CREDENTIALS = {
  account: 'env-account',
  username: 'ENV_USER',
  token: 'env-token',
  password: undefined,
  warehouse: 'ENV_WH',
  database: 'ENV_DB',
  schema: 'ENV_SCHEMA',
};

describe('getDefaultCredentials', () => {
  it('uses the env connection when no org config is saved', async () => {
    expect(await getDefaultCredentials(ORG)).toEqual(ENV_CREDENTIALS);
  });

  it('uses the env connection when the saved config has no warehouse section', async () => {
    store('org:\n  id: acme\n');
    expect(await getDefaultCredentials(ORG)).toEqual(ENV_CREDENTIALS);
  });

  it('keeps the env rules: token wins over password, password alone works, neither is null', async () => {
    vi.stubEnv('SNOWFLAKE_PASSWORD', 'env-password');
    expect(await getDefaultCredentials(ORG)).toMatchObject({ token: 'env-token', password: undefined });
    vi.stubEnv('SNOWFLAKE_TOKEN', '');
    expect(await getDefaultCredentials(ORG)).toMatchObject({ token: '', password: 'env-password' });
    vi.stubEnv('SNOWFLAKE_PASSWORD', '');
    expect(await getDefaultCredentials(ORG)).toBeNull();
  });

  it('builds a PAT connection from a stored warehouse section, ignoring SNOWFLAKE_*', async () => {
    store(warehouseYaml({ role: 'ANALYST' }));
    expect(await getDefaultCredentials(ORG)).toEqual({
      account: 'acme-xy12345',
      username: 'SVC_ACME',
      token: 'acme-token',
      password: undefined,
      warehouse: 'ACME_WH',
      database: 'ANALYTICS',
      schema: 'CORE',
      role: 'ANALYST',
    });
  });

  it('builds a password connection from a stored warehouse section', async () => {
    vi.stubEnv('ACME_SNOWFLAKE_PASSWORD', 'acme-password');
    store(warehouseYaml({ mode: 'password', secretRef: 'env:ACME_SNOWFLAKE_PASSWORD' }));
    expect(await getDefaultCredentials(ORG)).toMatchObject({ token: undefined, password: 'acme-password', role: undefined });
  });

  it('fails closed, naming the ref, when the secret is unresolvable: no env fallback', async () => {
    store(warehouseYaml({ secretRef: 'secret:snowflake-pat' }));
    const error = await getDefaultCredentials(ORG).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WarehouseConnectionError);
    expect((error as Error).message).toBe('Warehouse connection: Secret reference "secret:snowflake-pat": no org secret named "snowflake-pat"');

    vi.stubEnv('ACME_SNOWFLAKE_TOKEN', '');
    store(warehouseYaml());
    await expect(getDefaultCredentials(ORG)).rejects.toThrow('"env:ACME_SNOWFLAKE_TOKEN": environment variable ACME_SNOWFLAKE_TOKEN is not set');
  });

  it('never echoes a secret value from an unexpected resolver failure', async () => {
    const secrets = await import('@/lib/org-config/secrets');
    vi.spyOn(secrets, 'resolveSecretRef').mockRejectedValue(new Error('decrypt failed for value hunter2'));
    store(warehouseYaml({ secretRef: 'secret:snowflake-pat' }));
    const error = (await getDefaultCredentials(ORG).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('Warehouse connection: secret reference "secret:snowflake-pat" could not be resolved');
  });

  it('a warehouse section in an unsaved config is ignored', async () => {
    expect(await resolveWarehouseCredentials(ORG, undefined)).toEqual(ENV_CREDENTIALS);
  });
});

describe('key-pair auth', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const PKCS8 = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const ENCRYPTED = privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'open sesame' }).toString();
  const KEY_BODY = PKCS8.split('\n')[1];

  const keypairYaml = (passphraseRef?: string) =>
    warehouseYaml({ mode: 'keypair', secretRef: 'env:ACME_SNOWFLAKE_KEY', passphraseRef, role: 'ANALYST' });

  async function failure(): Promise<string> {
    const error = await getDefaultCredentials(ORG).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WarehouseConnectionError);
    const { message, cause } = error as Error;
    for (const secret of [KEY_BODY, 'open sesame', 'not-the-passphrase']) expect(message).not.toContain(secret);
    expect(cause).toBeUndefined();
    return message;
  }

  it('builds a JWT connection from an unencrypted private key', async () => {
    vi.stubEnv('ACME_SNOWFLAKE_KEY', PKCS8);
    store(keypairYaml());
    expect(await getDefaultCredentials(ORG)).toEqual({
      account: 'acme-xy12345',
      username: 'SVC_ACME',
      privateKey: PKCS8,
      warehouse: 'ACME_WH',
      database: 'ANALYTICS',
      schema: 'CORE',
      role: 'ANALYST',
    });
  });

  it('decrypts an encrypted key with the passphrase ref, so the connection gets unencrypted PKCS#8', async () => {
    vi.stubEnv('ACME_SNOWFLAKE_KEY', ENCRYPTED);
    vi.stubEnv('ACME_SNOWFLAKE_KEY_PASS', 'open sesame');
    store(keypairYaml('env:ACME_SNOWFLAKE_KEY_PASS'));
    expect(await getDefaultCredentials(ORG)).toMatchObject({ privateKey: PKCS8, token: undefined, password: undefined });
  });

  it('fails closed, naming the ref and never the key, when the key is unusable', async () => {
    vi.stubEnv('ACME_SNOWFLAKE_KEY', ENCRYPTED);
    store(keypairYaml());
    expect(await failure()).toBe('Warehouse connection: the private key in "env:ACME_SNOWFLAKE_KEY" is encrypted; set warehouse.auth.privateKeyPassphraseRef');

    vi.stubEnv('ACME_SNOWFLAKE_KEY_PASS', 'not-the-passphrase');
    store(keypairYaml('env:ACME_SNOWFLAKE_KEY_PASS'));
    expect(await failure()).toBe('Warehouse connection: the private key in "env:ACME_SNOWFLAKE_KEY" could not be decrypted: wrong passphrase, or the key is damaged');

    vi.stubEnv('ACME_SNOWFLAKE_KEY', PKCS8.replace(/\n/g, ' '));
    store(keypairYaml());
    expect(await failure()).toBe('Warehouse connection: the private key in "env:ACME_SNOWFLAKE_KEY" has no line breaks; store the PEM with its line breaks');
  });

  it('fails closed when the passphrase ref is unresolvable', async () => {
    vi.stubEnv('ACME_SNOWFLAKE_KEY', ENCRYPTED);
    store(keypairYaml('secret:snowflake-key-pass'));
    await expect(getDefaultCredentials(ORG)).rejects.toThrow('Warehouse connection: Secret reference "secret:snowflake-key-pass": no org secret named "snowflake-key-pass"');
  });

  it('does not connect with an unusable key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('ACME_SNOWFLAKE_KEY', 'not a key');
    store(keypairYaml());
    expect(await resolveWarehouse(chat)).toBeNull();
    expect(createConnection).not.toHaveBeenCalled();
  });
});

describe('warehouseConnectionId', () => {
  const id = (orgYaml?: string) => warehouseConnectionId(orgYaml === undefined ? undefined : parseOrgConfigFiles({ orgYaml }), true);

  it('is the same for the same settings, whatever the secret value', () => {
    const before = id(warehouseYaml());
    vi.stubEnv('ACME_SNOWFLAKE_TOKEN', 'rotated-token');
    expect(id(warehouseYaml())).toBe(before);
    expect(before).toMatch(/^snowflake-[0-9a-f]{16}$/);
  });

  it('changes with every connection setting', () => {
    const ids = [
      id(warehouseYaml()),
      id(warehouseYaml({ warehouse: 'BIGGER_WH' })),
      id(warehouseYaml({ role: 'ANALYST' })),
      id(warehouseYaml({ mode: 'password' })),
      id(warehouseYaml({ secretRef: 'secret:snowflake-pat' })),
      id(warehouseYaml({ mode: 'keypair', secretRef: 'env:K' })),
      id(warehouseYaml({ mode: 'keypair', secretRef: 'env:K', passphraseRef: 'env:P' })),
      id(warehouseYaml().replace('account: acme-xy12345', 'account: other-acct')),
      id(warehouseYaml().replace('username: SVC_ACME', 'username: SVC_OTHER')),
      id(warehouseYaml().replace('database: ANALYTICS', 'database: RAW')),
      id(warehouseYaml().replace('schema: CORE', 'schema: STAGING')),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('for the env fallback, changes with the settings and the auth kind but not the secret value', () => {
    const env = id();
    vi.stubEnv('SNOWFLAKE_TOKEN', 'rotated-token');
    expect(id()).toBe(env);
    vi.stubEnv('SNOWFLAKE_WAREHOUSE', 'OTHER_WH');
    const otherWarehouse = id();
    vi.stubEnv('SNOWFLAKE_TOKEN', '');
    vi.stubEnv('SNOWFLAKE_PASSWORD', 'env-password');
    const password = id();
    expect(new Set([env, otherWarehouse, password]).size).toBe(3);
    expect(id(warehouseYaml())).not.toBe(env);
  });
});

describe('getDefaultWarehouseFingerprint', () => {
  it('never contains a secret value', async () => {
    vi.stubEnv('SNOWFLAKE_PASSWORD', 'env-password');
    const fromEnv = await getDefaultWarehouseFingerprint(ORG);
    store(warehouseYaml());
    const fromConfig = await getDefaultWarehouseFingerprint(ORG);
    for (const fingerprint of [fromEnv, fromConfig]) {
      for (const secret of ['env-token', 'env-password', 'acme-token']) expect(fingerprint).not.toContain(secret);
    }
    expect(fromConfig).toContain('env:ACME_SNOWFLAKE_TOKEN');
  });

  it('changes with the config version, the settings, and whether env has a secret', async () => {
    const env = await getDefaultWarehouseFingerprint(ORG);
    vi.stubEnv('SNOWFLAKE_TOKEN', '');
    const envWithoutSecret = await getDefaultWarehouseFingerprint(ORG);
    store(warehouseYaml(), 1);
    const v1 = await getDefaultWarehouseFingerprint(ORG);
    store(warehouseYaml(), 2);
    const v2 = await getDefaultWarehouseFingerprint(ORG);
    store(warehouseYaml({ warehouse: 'BIGGER_WH' }), 2);
    const bigger = await getDefaultWarehouseFingerprint(ORG);
    expect(new Set([env, envWithoutSecret, v1, v2, bigger]).size).toBe(5);

    store(warehouseYaml({ warehouse: 'BIGGER_WH' }), 2);
    expect(await getDefaultWarehouseFingerprint(ORG)).toBe(bigger);
  });
});

describe('resolveWarehouse', () => {
  it('returns null and does not connect when the stored warehouse is unusable, logging the purpose and reason', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    store(warehouseYaml({ secretRef: 'secret:missing' }));
    expect(await resolveWarehouse({ ...chat, purpose: 'download' })).toBeNull();
    expect(createConnection).not.toHaveBeenCalled();
    expect(String(error.mock.calls[0][0])).toContain('(download)');
    expect(String(error.mock.calls[0][1])).toContain('"secret:missing"');
  });

  // What the artifact and workflow app routes answer with a 503 after.
  it("returns null after a failed login, logging the SDK's code, not its text", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    store(warehouseYaml());
    const sdk = Object.assign(new Error('Incorrect username or password was specified for ZZ_SECRET_USER on ZZ_SECRET_ACCOUNT.'), { code: 390100, sqlState: '08004' });
    createConnection.mockRejectedValueOnce(new Error(`Failed to connect to Snowflake: ${sdk.message}`, { cause: sdk }));
    expect(await resolveWarehouse(chat)).toBeNull();
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(error.mock.calls).toEqual([['Failed to resolve the warehouse connection (agent-run):', 'SQLSTATE 08004']]);
  });

  it('reuses the pooled connection while the config is unchanged', async () => {
    store(warehouseYaml());
    const first = await resolveWarehouse(chat);
    expect(await resolveWarehouse(chat)).toBe(first);
    store(warehouseYaml(), 2);
    expect(await resolveWarehouse(chat)).toBe(first);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it('runAs service: every requester, owner and purpose gets the one service connection', async () => {
    store(warehouseYaml());
    expect(saved.config.org.warehouse?.runAs).toBe('service');
    const contexts = [
      chat,
      { purpose: 'agent-run', orgId: ORG, requesterId: 'user-2', ownerId: 'owner-1' },
      { purpose: 'download', orgId: ORG, requesterId: 'viewer-1', ownerId: 'owner-2' },
      { purpose: 'workflow-app', orgId: ORG, requesterId: 'viewer-2', ownerId: 'owner-3' },
      { purpose: 'dashboard-refresh', orgId: ORG, requesterId: 'viewer-3', ownerId: 'owner-1' },
    ] as const;
    const a = await resolveWarehouse(chat);
    for (const ctx of contexts) expect(await resolveWarehouse(ctx)).toBe(a);
    expect(await connectWarehouse({ purpose: 'scheduled-query', orgId: ORG, requesterId: null, ownerId: 'owner-4' })).toBe(a);
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ username: 'SVC_ACME' }));
    expect(getConnectionStats().sessionIds).toEqual([warehouseConnectionId(saved.config, true)]);
  });

  it('with nothing stored, the env fallback is the service connection for every context', async () => {
    const a = await resolveWarehouse(chat);
    expect(await resolveWarehouse({ purpose: 'download', orgId: ORG, requesterId: 'viewer-1', ownerId: 'owner-2' })).toBe(a);
    expect(await connectWarehouse({ purpose: 'scheduled-query', orgId: ORG, requesterId: null, ownerId: 'owner-4' })).toBe(a);
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ username: 'ENV_USER', token: 'env-token' }));
  });

  it('pools a declared pack (runAs service) under one PAT connection', async () => {
    vi.stubEnv('SNOWFLAKE_TOKEN', 'prod-pat');
    vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
    saved = { config: getDeclaredPackConfig('example')!, source: 'db', version: 1 };
    expect(saved.config.org.warehouse?.runAs).toBe('service');
    const first = await resolveWarehouse(chat);
    expect(await resolveWarehouse({ purpose: 'dashboard-refresh', orgId: ORG, requesterId: 'viewer-1', ownerId: 'owner-2' })).toBe(first);
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(createConnection).toHaveBeenCalledWith(expect.objectContaining({ username: 'EXAMPLE_SVC', token: 'prod-pat', privateKey: undefined }));
  });

  it('fails closed on a runAs this build does not support: no login, no env fallback', async () => {
    // A newer build saved runAs: viewer; this build reads that section as invalid.
    const orgYaml = warehouseYaml() + '  runAs: viewer\n';
    const section = readStoredOrgConfig({ orgYaml, schemaVersion: 1 }).sections.warehouse;
    expect(section).toBeInstanceOf(OrgConfigError);
    warehouseSectionError = section as Error;

    await expect(connectWarehouse(chat)).rejects.toBeInstanceOf(OrgConfigError);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await resolveWarehouse(chat)).toBeNull();
    // The SNOWFLAKE_* env is set (beforeEach), so a fallback would have logged in.
    expect(createConnection).not.toHaveBeenCalled();
  });

  it('connectWarehouse is null with no warehouse, and throws for an unusable one', async () => {
    const scheduled = { purpose: 'scheduled-query', orgId: ORG, requesterId: null, ownerId: 'owner-1' } as const;
    vi.stubEnv('SNOWFLAKE_TOKEN', '');
    expect(await connectWarehouse(scheduled)).toBeNull();
    expect(await resolveWarehouse(chat)).toBeNull();
    store(warehouseYaml({ secretRef: 'secret:missing' }));
    await expect(connectWarehouse(scheduled)).rejects.toBeInstanceOf(WarehouseConnectionError);
    expect(createConnection).not.toHaveBeenCalled();
  });

  it('rebuilds the pooled connection on the next query after a config change', async () => {
    store(warehouseYaml());
    const first = await resolveWarehouse(chat);

    store(warehouseYaml({ warehouse: 'BIGGER_WH' }));
    const second = await resolveWarehouse(chat);
    expect(second).not.toBe(first);
    expect(createConnection).toHaveBeenLastCalledWith(expect.objectContaining({ warehouse: 'BIGGER_WH' }));
    // Retired, not closed: another run may be mid-query on it. Closed with the rest on shutdown.
    expect(destroyConnection).not.toHaveBeenCalled();
    expect(getConnectionStats().sessionIds).toEqual([warehouseConnectionId(saved.config, true)]);
    expect(await resolveWarehouse(chat)).toBe(second);
    await closeAllConnections();
    expect(destroyConnection).toHaveBeenCalledWith(first);
  });

  it('rebuilds when the referenced secret rotates, and when moving from env to config', async () => {
    const fromEnv = await resolveWarehouse(chat);
    store(warehouseYaml());
    const fromConfig = await resolveWarehouse(chat);
    expect(fromConfig).not.toBe(fromEnv);

    vi.stubEnv('ACME_SNOWFLAKE_TOKEN', 'rotated-token');
    const rotated = await resolveWarehouse(chat);
    expect(rotated).not.toBe(fromConfig);
    expect(createConnection).toHaveBeenLastCalledWith(expect.objectContaining({ token: 'rotated-token' }));
  });
});

// The same settings as warehouseYaml, as one `connections` entry.
function connectionYaml(id: string, overrides: Parameters<typeof warehouseYaml>[0] & { isDefault?: boolean; description?: string } = {}) {
  const { isDefault = true, description, ...settings } = overrides;
  const body = warehouseYaml(settings)
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((line) => `  ${line}`);
  return [
    `  ${id}:`,
    body[0],
    `    label: ${id}`,
    ...(description ? [`    description: ${description}`] : []),
    `    default: ${isDefault}`,
    ...body.slice(1),
    '',
  ].join('\n');
}
const connectionsYaml = (...entries: string[]) => `connections:\n${entries.join('')}`;

const POSTGRES = ['  app_db:', '    type: postgres', '    label: App', '    description: App tables.', '    host: db.example.com', '    database: app', '    user: reader', '    schemas: [public]', '    auth: { mode: password, secretRef: secret:PG }', ''];
const postgresYaml = (isDefault: boolean) => [...POSTGRES.slice(0, 4), `    default: ${isDefault}`, ...POSTGRES.slice(4)].join('\n');

describe('connections', () => {
  /** What the SQL path resolves for the stored orgYaml: credentials, the pooled login, configured, and the error when it fails. */
  async function resolved(orgYaml: string) {
    store(orgYaml);
    await closeAllConnections();
    createConnection.mockClear();
    const credentials = await getDefaultCredentials(ORG).catch((e: Error) => `${e.name}: ${e.message}`);
    const connection = await connectWarehouse(chat).catch((e: Error) => `${e.name}: ${e.message}`);
    return {
      credentials,
      connected: connection !== null && typeof connection === 'object',
      error: typeof connection === 'string' ? connection : null,
      logins: getConnectionStats().sessionIds,
      createdWith: createConnection.mock.calls.map(([c]) => c),
      configured: await isWarehouseConfigured(ORG),
    };
  }

  it('a connections-only org with a Snowflake default resolves exactly as the same settings under warehouse', async () => {
    for (const overrides of [{}, { role: 'ANALYST' }, { mode: 'password', secretRef: 'env:ACME_SNOWFLAKE_TOKEN' }]) {
      const legacy = await resolved(warehouseYaml(overrides));
      expect(legacy.connected).toBe(true);
      expect(await resolved(connectionsYaml(connectionYaml('finance', overrides)))).toEqual(legacy);
      // The id the legacy section reads as, too.
      expect(await resolved(connectionsYaml(connectionYaml('warehouse', overrides)))).toEqual(legacy);
    }
  });

  it("keeps today's pooled login id for the legacy section, so a deploy reconnects nothing", async () => {
    store(warehouseYaml());
    await connectWarehouse(chat);
    // Pinned from the build before connections: a digest of the section as stored.
    expect(getConnectionStats().sessionIds).toEqual(['snowflake-88f54ca22903c941']);
  });

  it('fails with the same errors and messages as the legacy section', async () => {
    for (const overrides of [{ secretRef: 'secret:snowflake-pat' }, { mode: 'keypair', secretRef: 'env:ACME_SNOWFLAKE_TOKEN' }]) {
      const legacy = await resolved(warehouseYaml(overrides));
      expect(legacy.error).toMatch(/^WarehouseConnectionError: Warehouse connection: /);
      expect(await resolved(connectionsYaml(connectionYaml('finance', overrides)))).toEqual(legacy);
    }
  });

  it('moving warehouse into connections keeps the pooled connection', async () => {
    store(warehouseYaml());
    const legacy = await resolveWarehouse(chat);
    store(connectionsYaml(connectionYaml('finance')), 2);
    expect(await resolveWarehouse(chat)).toBe(legacy);
    expect(createConnection).toHaveBeenCalledTimes(1);
  });

  it('has the same fingerprint as the legacy section at the same version', async () => {
    store(warehouseYaml());
    const legacy = await getDefaultWarehouseFingerprint(ORG);
    store(connectionsYaml(connectionYaml('finance')));
    expect(await getDefaultWarehouseFingerprint(ORG)).toBe(legacy);
  });

  it('never falls back to the SNOWFLAKE_* env once connections are stored', async () => {
    // The env is set (beforeEach); a fallback would log in as ENV_USER.
    const r = await resolved(connectionsYaml(postgresYaml(true)));
    expect(r.createdWith).toEqual([]);
    expect(JSON.parse(await getDefaultWarehouseFingerprint(ORG))).toEqual({ version: 1, source: 'env', hasSecret: false });
  });

  it('gives a default of another engine no Snowflake login, and says which engine it is: its adapter runs the SQL', async () => {
    const message = 'WarehouseConnectionError: Warehouse connection: connection "app_db" is PostgreSQL, not Snowflake';
    const r = await resolved(connectionsYaml(postgresYaml(true), connectionYaml('finance', { isDefault: false, description: 'Marts.' })));
    expect(r).toMatchObject({ credentials: message, error: message, logins: [], createdWith: [], configured: true });
    // Saved SQL records it, and a posted id naming it is accepted.
    expect(await resolveConnectionId(ORG)).toBe('app_db');
    expect(await resolveConnectionId(ORG, 'app_db')).toBe('app_db');
    // What the one-time pin stores when `warehouse` is another engine never resolves.
    await expect(connectWarehouse(chat, 'unbound:snowflake:warehouse')).rejects.toThrow('Warehouse connection: no connection "unbound:snowflake:warehouse"');
    const chosen: ChosenConnection = {};
    await expect(connectWarehouse(chat, undefined, chosen)).rejects.toThrow(message.replace('WarehouseConnectionError: ', ''));
    expect(chosen).toEqual({ id: 'app_db', type: 'postgres' });
    // A caller that reads `chosen` hears it there, not in the log.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refresh: ChosenConnection = {};
    expect(await resolveWarehouse({ ...chat, purpose: 'dashboard-refresh' }, undefined, refresh)).toBeNull();
    expect(refresh).toEqual({ id: 'app_db', type: 'postgres' });
    expect(logged).not.toHaveBeenCalled();
    // Without `chosen`, it is logged as before.
    expect(await resolveWarehouse({ ...chat, purpose: 'dashboard-refresh' })).toBeNull();
    expect(String(logged.mock.calls[0][1])).toBe(message.replace('WarehouseConnectionError: ', ''));
    // An agent run's default client: none, and nothing logged, as its tools connect through the adapter.
    logged.mockClear();
    expect(await resolveWarehouse(chat, undefined, undefined, { quietOtherEngine: true })).toBeNull();
    expect(logged).not.toHaveBeenCalled();
    // The Snowflake connection beside it still connects, and says it is Snowflake.
    const finance: ChosenConnection = {};
    expect(await connectWarehouse(chat, 'finance', finance)).not.toBeNull();
    expect(finance).toEqual({ id: 'finance', type: 'snowflake' });
  });

  it('refuses saved SQL with no connection on a default of another engine until the one-time pin has run', async () => {
    store(connectionsYaml(postgresYaml(true), connectionYaml('finance', { isDefault: false, description: 'Marts.' })));
    pinHasRun = false;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const message = 'Warehouse connection: saved SQL with no connection doesn\'t run on the default "app_db" (PostgreSQL) until the one-time pin of such SQL has run';
      for (const purpose of ['download', 'artifact-query', 'workflow-app', 'dashboard-refresh', 'scheduled-query'] as const) {
        const chosen: ChosenConnection = {};
        await expect(connectWarehouse({ ...chat, purpose }, undefined, chosen)).rejects.toThrow(message);
        // Empty: no caller takes it to the adapter.
        expect(chosen).toEqual({});
        logged.mockClear();
        expect(await resolveWarehouse({ ...chat, purpose }, undefined, chosen)).toBeNull();
        expect([chosen, String(logged.mock.calls[0]?.[1])]).toEqual([{}, message]);
      }
      // SQL that names its connection, an agent run on the default, and a Snowflake default are not saved SQL with none.
      const named: ChosenConnection = {};
      expect(await resolveWarehouse({ ...chat, purpose: 'dashboard-refresh' }, 'app_db', named)).toBeNull();
      expect(named).toEqual({ id: 'app_db', type: 'postgres' });
      const run: ChosenConnection = {};
      expect(await resolveWarehouse(chat, undefined, run, { quietOtherEngine: true })).toBeNull();
      expect(run).toEqual({ id: 'app_db', type: 'postgres' });
      store(connectionsYaml(connectionYaml('finance', { description: 'Marts.' }), postgresYaml(false)), 2);
      expect(await connectWarehouse({ ...chat, purpose: 'scheduled-query' })).not.toBeNull();

      // Once it has run, the default runs it.
      store(connectionsYaml(postgresYaml(true), connectionYaml('finance', { isDefault: false, description: 'Marts.' })), 3);
      pinHasRun = true;
      const after: ChosenConnection = {};
      expect(await resolveWarehouse({ ...chat, purpose: 'scheduled-query' }, undefined, after)).toBeNull();
      expect(after).toEqual({ id: 'app_db', type: 'postgres' });
    } finally {
      pinHasRun = true;
      logged.mockRestore();
    }
  });

  it('pools a login per connection: two with equal settings never share one, and a change retires only its own', async () => {
    store(connectionsYaml(connectionYaml('finance', { description: 'Marts.' }), connectionYaml('finance_copy', { isDefault: false, description: 'Same.' })));
    const finance = await connectWarehouse(chat);
    const copy = await connectWarehouse(chat, 'finance_copy');
    expect(copy).not.toBe(finance);
    expect(await connectWarehouse(chat, 'finance')).toBe(finance);
    // The default's is the legacy section's for the same settings.
    const defaultId = warehouseConnectionId(parseOrgConfigFiles({ orgYaml: warehouseYaml() }), true);
    expect(getConnectionStats().sessionIds).toEqual([defaultId, `${defaultId}-finance_copy`]);

    store(connectionsYaml(connectionYaml('finance', { description: 'Marts.' }), connectionYaml('finance_copy', { isDefault: false, description: 'Same.', warehouse: 'BIGGER_WH' })), 2);
    const bigger = await connectWarehouse(chat, 'finance_copy');
    expect(bigger).not.toBe(copy);
    expect(await connectWarehouse(chat)).toBe(finance);
    expect(getConnectionStats().sessionIds).toHaveLength(2);
    expect(getConnectionStats().sessionIds[0]).toBe(defaultId);
    expect(createConnection).toHaveBeenCalledTimes(3);
  });

  it('counts a connections section whose default a read left out as configured, so the tools report why', async () => {
    // As getOrgSection returns a section whose only entry is of a type this build doesn't know.
    saved = { config: { ...parseOrgConfigFiles({}), org: { ...parseOrgConfigFiles({}).org, connections: {} } }, source: 'db', version: 1 };
    expect(await isWarehouseConfigured(ORG)).toBe(true);
    await expect(connectWarehouse(chat)).rejects.toThrow('Warehouse connection: no default connection: the stored default is of a type this build does not know');
    expect(createConnection).not.toHaveBeenCalled();
  });

  it('names a connection by id: unknown and non-Snowflake ones are refused', async () => {
    store(connectionsYaml(connectionYaml('finance', { description: 'Marts.' }), postgresYaml(false)));
    await expect(connectWarehouse(chat, 'nope')).rejects.toThrow('Warehouse connection: no connection "nope"');
    await expect(connectWarehouse(chat, 'app_db')).rejects.toThrow('connection "app_db" is PostgreSQL');
    // With nothing stored, the env fallback is the connection "warehouse".
    saved = { config: parseOrgConfigFiles({}), source: 'empty', version: null };
    expect(await connectWarehouse(chat, 'warehouse')).toBe(await connectWarehouse(chat));
    await expect(connectWarehouse(chat, 'finance')).rejects.toThrow('Warehouse connection: no connection "finance"');
  });

  it("reads a named connection's credentials, not the default's, as connectWarehouse logs in to it", async () => {
    store(connectionsYaml(connectionYaml('finance', { description: 'Marts.' }), connectionYaml('sales', { isDefault: false, description: 'Sales.', warehouse: 'SALES_WH' }), postgresYaml(false)));
    expect(await getConnectionCredentials(ORG, 'sales')).toMatchObject({ account: 'acme-xy12345', token: 'acme-token', warehouse: 'SALES_WH' });
    expect(await getConnectionCredentials(ORG)).toEqual(await getDefaultCredentials(ORG));
    await expect(getConnectionCredentials(ORG, 'app_db')).rejects.toThrow('connection "app_db" is PostgreSQL');
    // With nothing stored, the env fallback is the connection "warehouse".
    saved = { config: parseOrgConfigFiles({}), source: 'empty', version: null };
    expect(await getConnectionCredentials(ORG, 'warehouse')).toEqual(ENV_CREDENTIALS);
  });
});

describe('resolveRunClient (W.8)', () => {
  const twoConnections = (defaultId: 'finance' | 'sales') => connectionsYaml(
    connectionYaml('finance', { isDefault: defaultId === 'finance', description: 'Marts.' }),
    connectionYaml('sales', { isDefault: defaultId === 'sales', description: 'Sales.', warehouse: 'SALES_WH' }),
  );

  it('carries the id of the connection its login was selected for, even if the default changes meanwhile', async () => {
    store(twoConnections('finance'));
    // The default moves to sales while the finance login is being made.
    createConnection.mockImplementationOnce(async () => {
      store(twoConnections('sales'), 2);
      return { id: ++connectionCount };
    });
    const client = await resolveRunClient(chat);
    expect(createConnection.mock.calls[0][0]).toMatchObject({ warehouse: 'ACME_WH' });
    expect(client?.connectionId).toBe('finance');
    // A second read, as the run made before, names the other connection.
    expect(await resolveConnectionId(ORG)).toBe('sales');
  });

  it('names the env fallback "warehouse", and is null without a warehouse', async () => {
    expect((await resolveRunClient(chat))?.connectionId).toBe('warehouse');
    for (const k of Object.keys(ENV)) vi.stubEnv(k, '');
    expect(await resolveRunClient(chat)).toBeNull();
  });
});

describe('defaultConnectionIdForSave', () => {
  it("is the default connection's id, and \"warehouse\" for the env fallback", async () => {
    store(connectionsYaml(connectionYaml('finance', { isDefault: false, description: 'Marts.' }), connectionYaml('sales', { description: 'Sales.' })));
    expect(await defaultConnectionIdForSave(ORG)).toBe('sales');
    saved = { config: parseOrgConfigFiles({}), source: 'empty', version: null };
    expect(await defaultConnectionIdForSave(ORG)).toBe('warehouse');
  });

  it("is a default of another engine's id: the SQL saved is written for it (W.9)", async () => {
    store(connectionsYaml(postgresYaml(true), connectionYaml('finance', { isDefault: false, description: 'Marts.' })));
    expect(await defaultConnectionIdForSave(ORG)).toBe('app_db');
  });

  it("is undefined when the default can't be used or its section doesn't validate, so the save still succeeds", async () => {
    // A default this build doesn't know (left out by the read).
    saved = { config: { ...parseOrgConfigFiles({}), org: { ...parseOrgConfigFiles({}).org, connections: {} } }, source: 'db', version: 1 };
    expect(await defaultConnectionIdForSave(ORG)).toBeUndefined();
    warehouseSectionError = new OrgConfigError([]);
    expect(await defaultConnectionIdForSave(ORG)).toBeUndefined();
  });

  it('rethrows any other failure', async () => {
    warehouseSectionError = new Error('connection refused');
    await expect(defaultConnectionIdForSave(ORG)).rejects.toThrow('connection refused');
  });
});

describe('isWarehouseConfigured', () => {
  it('is true with a stored warehouse section, without resolving its secret', async () => {
    for (const [k] of Object.entries(ENV)) vi.stubEnv(k, '');
    store(warehouseYaml({ secretRef: 'secret:MISSING' }));
    expect(await isWarehouseConfigured(ORG)).toBe(true);
  });

  it('is false with nothing stored and no SNOWFLAKE_* env, and with a stored config that has no section', async () => {
    for (const [k] of Object.entries(ENV)) vi.stubEnv(k, '');
    expect(await isWarehouseConfigured(ORG)).toBe(false);
    store('org:\n  id: acme\n');
    expect(await isWarehouseConfigured(ORG)).toBe(false);
  });

  it('agrees with resolveWarehouseCredentials on the env fallback', async () => {
    const cases: Record<string, string>[] = [
      {},
      { SNOWFLAKE_ACCOUNT: '' },
      { SNOWFLAKE_USERNAME: '' },
      { SNOWFLAKE_TOKEN: '' },
      { SNOWFLAKE_TOKEN: '', SNOWFLAKE_PASSWORD: 'pw' },
      { SNOWFLAKE_WAREHOUSE: '', SNOWFLAKE_DATABASE: '' },
    ];
    for (const overrides of cases) {
      for (const [k, v] of Object.entries({ ...ENV, ...overrides })) vi.stubEnv(k, v);
      const credentials = await resolveWarehouseCredentials(ORG);
      expect(await isWarehouseConfigured(ORG), JSON.stringify(overrides)).toBe(credentials !== null);
    }
  });

  it('counts a stored section this build cannot read as configured, so the tools report why', async () => {
    for (const [k] of Object.entries(ENV)) vi.stubEnv(k, '');
    warehouseSectionError = new OrgConfigError([{ file: 'org.yaml', path: 'warehouse.account', message: 'Required' }]);
    expect(await isWarehouseConfigured(ORG)).toBe(true);
    warehouseSectionError = new Error('connection refused');
    expect(await isWarehouseConfigured(ORG)).toBe(true);
  });
});
