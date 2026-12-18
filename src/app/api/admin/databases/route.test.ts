import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * Settings → Databases list and add over a mocked store and secret
 * store; the YAML edit and the save path's strict validation (host policy
 * included) run for real. A typed secret is stored under DB_<ID>_<WHAT> and
 * never comes back.
 */

const acting = vi.hoisted(() => ({ orgId: '' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })) }));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));
// The secret store, per org: name → value. A name in `heldElsewhere` belongs to another org.
const secretStore = vi.hoisted(() => ({ byOrg: new Map<string, Map<string, string>>(), heldElsewhere: new Set<string>() }));
vi.mock('@/lib/org-config/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/org-config/secrets')>();
  const of = (orgId: string) => secretStore.byOrg.get(orgId) ?? secretStore.byOrg.set(orgId, new Map()).get(orgId)!;
  return {
    ...actual,
    setOrgSecret: vi.fn(async (orgId: string, name: string, value: string) => {
      if (secretStore.heldElsewhere.has(name)) throw new actual.OrgSecretExistsError("That name can't be used. Choose a different one.");
      of(orgId).set(name, value);
      return { name, updatedAt: new Date() };
    }),
    deleteOrgSecret: vi.fn(async (orgId: string, name: string) => of(orgId).delete(name)),
    listOrgSecretNames: vi.fn(async (orgId: string) => [...of(orgId).keys()].map((name) => ({ name, updatedAt: new Date() }))),
  };
});
const getConnectionStates = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/connection-state', () => ({ getConnectionStates }));
const connectionUsageSince = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/connection-usage', () => ({ connectionUsageSince }));
const unbindAwaitsOrg = vi.hoisted(() => vi.fn());
vi.mock('@/lib/dashboards/unbind-foreign-connections', () => ({ unbindAwaitsOrg }));

const { GET, POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const secrets = await import('@/lib/org-config/secrets');

const PACK_ORG_YAML = readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
const OTHER_ORG = '6f0c1c1e-0000-4000-8000-00000000000b';
const PASSWORD = 'pg-hunter2-very-secret';

const FINANCE_YAML = `org:
  allowedEmailDomains: [acme.com]
connections:
  finance:
    type: snowflake
    label: Finance
    description: Revenue marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF_TOKEN }
`;

function row(orgYaml: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'id',
    version: 7,
    orgYaml,
    semanticYaml: '',
    knowledgeMd: '',
    evalsYaml: '',
    orgId: acting.orgId,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@acme.com',
    note: null,
    ...overrides,
  };
}

const stored = new Map<string, ReturnType<typeof row>>();

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const APP_DB_VALUES = { host: 'db.example.com', database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password' };

const post = (body: Record<string, unknown>) =>
  POST(new Request('http://localhost/api/admin/databases', { method: 'POST', body: JSON.stringify({ expectedVersion: 7, id: 'app_db', type: 'postgres', label: 'Product database', description: 'Live app tables.', values: APP_DB_VALUES, secrets: { 'auth.secretRef': PASSWORD }, ...body }) }));

const SNOWFLAKE_VALUES = { account: 'acme-xy12345', username: 'SVC', warehouse: 'WH', database: 'DB', schema: 'S', 'auth.mode': 'pat' };
const postSnowflake = (body: Record<string, unknown>) => post({ type: 'snowflake', label: 'Lake', values: SNOWFLAKE_VALUES, secrets: { 'auth.secretRef': PASSWORD }, ...body });
const EMPTY_ORG_YAML = 'org:\n  allowedEmailDomains: [acme.com]\n';

const savedYaml = () => vi.mocked(store.saveOrgConfigIfLatest).mock.calls.at(-1)![1].orgYaml!;
const secretsOf = (orgId: string) => Object.fromEntries(secretStore.byOrg.get(orgId) ?? []);

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  stored.clear();
  stored.set(SINGLE_ORG_ID, row(FINANCE_YAML));
  secretStore.byOrg.clear();
  secretStore.heldElsewhere.clear();
  recordAuditEventBestEffort.mockClear();
  vi.mocked(secrets.setOrgSecret).mockClear();
  vi.mocked(secrets.deleteOrgSecret).mockClear();
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) => stored.get(orgId) ?? null);
  // As the store does: the version check, then `inTransaction` (a throw rolls the save back).
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, input) => {
    await input.inTransaction?.({} as never, 8);
    return { id: 'n', version: 8, createdAt: new Date(), createdBy: 'admin@acme.com', note: null };
  });
  getConnectionStates.mockReset().mockResolvedValue([]);
  connectionUsageSince.mockReset().mockResolvedValue(new Map());
  unbindAwaitsOrg.mockReset().mockResolvedValue(false);
  vi.stubEnv('SNOWFLAKE_ACCOUNT', '');
  signIn('admin@acme.com');
});

afterEach(() => vi.unstubAllEnvs());

describe('GET /api/admin/databases', () => {
  it('returns 401 signed out and 403 for a member', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    signIn('member@acme.com');
    expect((await GET()).status).toBe(403);
  });

  it("lists the org's connections with their state, never their settings", async () => {
    const state = { connectionId: 'finance', lastTest: { at: new Date('2026-11-23T09:00:00Z'), ok: true, latencyMs: 80, error: null }, lastSchemaRefresh: null, health: {} };
    getConnectionStates.mockResolvedValue([state]);
    const res = await GET();
    const body = await res.json();
    expect(body).toMatchObject({ version: 7, packOwned: false, error: null, envFallback: false, unbindPending: false });
    expect(body.connections).toEqual([
      { id: 'finance', type: 'snowflake', label: 'Finance', description: 'Revenue marts.', default: true, enabled: true, state: JSON.parse(JSON.stringify(state)), usage7d: { queries: 0, failed: 0, durationMs: 0 } },
    ]);
    expect(JSON.stringify(body)).not.toContain('SF_TOKEN');
  });

  it("gives each connection's queries in the last 7 days", async () => {
    const now = Date.now();
    connectionUsageSince.mockResolvedValue(new Map([['finance', { queries: 2310, failed: 4, durationMs: 98_000 }]]));
    const body = await (await GET()).json();
    expect(body.connections[0].usage7d).toEqual({ queries: 2310, failed: 4, durationMs: 98_000 });
    const [orgId, since] = connectionUsageSince.mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(Math.abs(now - 7 * 24 * 3600 * 1000 - (since as Date).getTime())).toBeLessThan(60_000);
  });

  it('still lists the connections, without query counts, when usage can\'t be read', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    connectionUsageSince.mockRejectedValue(new Error('pool timeout'));
    const body = await (await GET()).json();
    expect(body.connections.map((c: { id: string; usage7d: unknown }) => [c.id, c.usage7d])).toEqual([['finance', null]]);
    expect(error).toHaveBeenCalledWith('[databases] connection usage not read: Error');
    error.mockRestore();
  });

  it('reads the legacy warehouse section as the connection "warehouse"', async () => {
    stored.set(SINGLE_ORG_ID, row(PACK_ORG_YAML, { createdBy: 'bootstrap:pack' }));
    const body = await (await GET()).json();
    expect(body.packOwned).toBe(true);
    expect(body.connections.map((c: { id: string; label: string; default: boolean }) => [c.id, c.label, c.default])).toEqual([['warehouse', 'Warehouse', true]]);
  });

  it("shows another org's admin only that org's connections", async () => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row('org:\n  allowedEmailDomains: [other.com]\n'));
    const body = await (await GET()).json();
    expect(body.connections).toEqual([]);
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith(OTHER_ORG);
  });

  it("says while the one-time widget unbind still waits on the org's connections", async () => {
    stored.set(SINGLE_ORG_ID, row(`${EMPTY_ORG_YAML}connections:\n  finance:\n    type: snowflake\n`));
    unbindAwaitsOrg.mockImplementation(async (orgId: string) => orgId === SINGLE_ORG_ID);
    const body = await (await GET()).json();
    expect(body).toMatchObject({ unbindPending: true, error: expect.any(String) });
    expect(unbindAwaitsOrg).toHaveBeenCalledWith(SINGLE_ORG_ID);

    // Fixed since, not revisited yet: still waiting. Another org's admin: only their org is asked about.
    stored.set(SINGLE_ORG_ID, row(FINANCE_YAML));
    expect((await (await GET()).json()).unbindPending).toBe(true);
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row(EMPTY_ORG_YAML));
    expect((await (await GET()).json()).unbindPending).toBe(false);
    expect(unbindAwaitsOrg).toHaveBeenLastCalledWith(OTHER_ORG);
  });

  it('still lists the connections when the unbind list can\'t be read, without the notice', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    unbindAwaitsOrg.mockRejectedValue(new Error('pool timeout'));
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.unbindPending).toBe(false);
    expect(body.connections.map((c: { id: string }) => c.id)).toEqual(['finance']);
    expect(error).toHaveBeenCalledWith('[databases] widget unbind list not read: Error');
    error.mockRestore();
  });
});

describe('POST /api/admin/databases', () => {
  it('returns 401 signed out and 403 for a member, and stores nothing', async () => {
    signIn(null);
    expect((await post({})).status).toBe(401);
    signIn('member@acme.com');
    expect((await post({})).status).toBe(403);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('encrypts a spreadsheet larger than a password without returning cells or putting them in config', async () => {
    const sheetRef = JSON.stringify({ headers: ['Product'], rows: Array.from({ length: 5000 }, () => ['test-product-name']) });
    expect(sheetRef.length).toBeGreaterThan(65536);
    const res = await post({ type: 'spreadsheet', values: {}, secrets: { sheetRef } });
    expect(res.status).toBe(201);
    expect(await res.text()).not.toContain('test-product-name');
    expect(secretsOf(SINGLE_ORG_ID)).toEqual({ DB_APP_DB_SHEET: sheetRef });
    expect(savedYaml()).not.toContain('test-product-name');
    expect(parse(savedYaml()).connections.app_db.sheetRef).toBe('secret:DB_APP_DB_SHEET');
  });

  it('never writes or echoes forged or oversized sheet data', async () => {
    for (const sheetRef of ['test-product-name', JSON.stringify({ headers: ['x'], rows: [['test-product-name'.repeat(140000)]] })]) {
      const res = await post({ type: 'spreadsheet', values: {}, secrets: { sheetRef } });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain('test-product-name');
    }
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('stores a typed password as DB_<ID>_PASSWORD, saves a reference to it, audits, and never returns it', async () => {
    const res = await post({});
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ version: 8, id: 'app_db' });
    expect(text).not.toContain(PASSWORD);
    expect(secretsOf(SINGLE_ORG_ID)).toEqual({ DB_APP_DB_PASSWORD: PASSWORD });
    const yaml = savedYaml();
    expect(yaml).not.toContain(PASSWORD);
    expect(parse(yaml).connections.app_db).toEqual({
      type: 'postgres',
      label: 'Product database',
      description: 'Live app tables.',
      host: 'db.example.com',
      port: 5432,
      database: 'app',
      user: 'reader',
      schemas: ['public'],
      ssl: { mode: 'verify-full' },
      auth: { mode: 'password', secretRef: 'secret:DB_APP_DB_PASSWORD' },
    });
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][0]).toBe(SINGLE_ORG_ID);
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.create', target: 'app_db', metadata: { type: 'postgres', default: false, secrets: ['DB_APP_DB_PASSWORD'], version: 8 } }));
    expect(JSON.stringify(recordAuditEventBestEffort.mock.calls)).not.toContain(PASSWORD);
  });

  it('adds a connection with its health check off as healthCheck: false', async () => {
    expect((await post({ healthCheck: false })).status).toBe(201);
    expect(parse(savedYaml()).connections.app_db).toMatchObject({ type: 'postgres', healthCheck: false });
  });

  it('refuses with the key error when org secrets cannot encrypt', async () => {
    const { OrgSecretsKeyError } = await import('@/lib/org-config/secret-crypto');
    vi.mocked(secrets.setOrgSecret).mockRejectedValueOnce(new OrgSecretsKeyError('ENCRYPTION_SECRET must be at least 32 characters'));
    const res = await post({});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('ENCRYPTION_SECRET must be at least 32 characters');
  });

  it('uses a stored secret as is, storing nothing', async () => {
    const res = await post({ values: { ...APP_DB_VALUES, 'auth.secretRef': 'secret:SHARED_PG' }, secrets: undefined });
    expect(res.status).toBe(201);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(parse(savedYaml()).connections.app_db.auth.secretRef).toBe('secret:SHARED_PG');
  });

  it("makes an org's first connection its default", async () => {
    stored.set(SINGLE_ORG_ID, row(EMPTY_ORG_YAML));
    expect((await postSnowflake({ id: 'lake' })).status).toBe(201);
    expect(parse(savedYaml()).connections.lake.default).toBe(true);
  });

  it('makes a first connection of another engine the default: saved SQL runs on every engine', async () => {
    stored.set(SINGLE_ORG_ID, row(EMPTY_ORG_YAML));
    expect((await post({})).status).toBe(201);
    expect(parse(savedYaml()).connections.app_db).toMatchObject({ type: 'postgres', default: true });
  });

  it('refuses another engine as the first connection of an org on the SNOWFLAKE_* env: it takes the env connection\'s place', async () => {
    stored.set(SINGLE_ORG_ID, row(EMPTY_ORG_YAML));
    vi.stubEnv('SNOWFLAKE_ACCOUNT', 'env-acct');
    for (const id of ['app_db', 'warehouse']) {
      const res = await post({ id });
      expect(res.status).toBe(400);
      expect((await res.json()).issues).toEqual([{ path: 'type', message: expect.stringContaining('must be Snowflake') }]);
    }
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('keeps the id "warehouse" for the first connection of an org on the SNOWFLAKE_* env, which saved SQL names', async () => {
    stored.set(SINGLE_ORG_ID, row(EMPTY_ORG_YAML));
    vi.stubEnv('SNOWFLAKE_ACCOUNT', 'env-acct');
    expect((await GET().then((r) => r.json())).envFallback).toBe(true);
    const refused = await postSnowflake({ id: 'lake' });
    expect(refused.status).toBe(400);
    expect((await refused.json()).issues).toEqual([{ path: 'id', message: expect.stringContaining('"warehouse"') }]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect((await postSnowflake({ id: 'warehouse' })).status).toBe(201);
    expect(parse(savedYaml()).connections.warehouse).toMatchObject({ type: 'snowflake', default: true });
  });

  it('takes any id for the first connection of another org, which has no env fallback', async () => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row('org:\n  allowedEmailDomains: [other.com]\n'));
    vi.stubEnv('SNOWFLAKE_ACCOUNT', 'env-acct');
    expect((await postSnowflake({ id: 'lake' })).status).toBe(201);
  });

  it("saves into the admin's own org only", async () => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row(FINANCE_YAML.replace('acme.com', 'other.com')));
    expect((await post({})).status).toBe(201);
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][0]).toBe(OTHER_ORG);
    expect(secretsOf(OTHER_ORG)).toEqual({ DB_APP_DB_PASSWORD: PASSWORD });
    expect(secretsOf(SINGLE_ORG_ID)).toEqual({});
  });

  it.each([
    ['an invalid id', { id: 'App DB' }, 'id'],
    ['an id that exists', { id: 'finance' }, 'id'],
    ['a missing required field', { values: { ...APP_DB_VALUES, user: undefined } }, 'user'],
    ['a URL in Host', { values: { ...APP_DB_VALUES, host: 'postgres://u:p@db.example.com/app' } }, 'host'],
    ['a secret typed into a field that is not a secret', { secrets: { host: PASSWORD } }, 'host'],
    ['a loopback host (the save path\'s host policy)', { values: { ...APP_DB_VALUES, host: '127.0.0.1' } }, 'connections.app_db.host'],
    ['no description once there are two', { description: undefined }, 'connections.app_db.description'],
  ])('refuses %s with 400 and issues, storing no secret', async (_name, body, issuePath) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.issues.map((i: { path: string }) => i.path)).toContain(issuePath);
    expect(JSON.stringify(json)).not.toContain(PASSWORD);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses a typed secret whose name the config already uses elsewhere', async () => {
    stored.set(SINGLE_ORG_ID, row(FINANCE_YAML.replace('secret:SF_TOKEN', 'secret:DB_APP_DB_PASSWORD')));
    const res = await post({});
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0]).toMatchObject({ path: 'auth.secretRef', message: expect.stringContaining('DB_APP_DB_PASSWORD') });
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
  });

  it('takes the next free name when another org holds DB_<ID>_<WHAT>', async () => {
    secretStore.heldElsewhere.add('DB_APP_DB_PASSWORD');
    expect((await post({})).status).toBe(201);
    expect(secretsOf(SINGLE_ORG_ID)).toEqual({ DB_APP_DB_PASSWORD_2: PASSWORD });
    expect(parse(savedYaml()).connections.app_db.auth.secretRef).toBe('secret:DB_APP_DB_PASSWORD_2');
  });

  it('skips a suffixed name the config already uses elsewhere, overwriting nothing', async () => {
    secretStore.heldElsewhere.add('DB_APP_DB_PASSWORD');
    secretStore.byOrg.set(SINGLE_ORG_ID, new Map([['DB_APP_DB_PASSWORD_2', 'finance-password']]));
    stored.set(SINGLE_ORG_ID, row(FINANCE_YAML.replace('secret:SF_TOKEN', 'secret:DB_APP_DB_PASSWORD_2')));
    expect((await post({})).status).toBe(201);
    expect(secretsOf(SINGLE_ORG_ID)).toEqual({ DB_APP_DB_PASSWORD_2: 'finance-password', DB_APP_DB_PASSWORD_3: PASSWORD });
    expect(parse(savedYaml()).connections.app_db.auth.secretRef).toBe('secret:DB_APP_DB_PASSWORD_3');
  });

  it('refuses a stale page with 409 before storing anything', async () => {
    const res = await post({ expectedVersion: 6 });
    expect(res.status).toBe(409);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
  });

  it('stores secrets only in the save: one that loses the race stores none and deletes none', async () => {
    // Another tab added app_db with its password between this page's checks and its save.
    secretStore.byOrg.set(SINGLE_ORG_ID, new Map([['DB_APP_DB_PASSWORD', 'winner-password']]));
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    const res = await post({});
    expect(res.status).toBe(409);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(secrets.deleteOrgSecret).not.toHaveBeenCalled();
    expect(secretsOf(SINGLE_ORG_ID)).toEqual({ DB_APP_DB_PASSWORD: 'winner-password' });
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it("refuses with the secret store's error when it won't store a value", async () => {
    vi.mocked(secrets.setOrgSecret).mockRejectedValueOnce(new secrets.OrgSecretError('Org secrets store is full'));
    const res = await post({});
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Org secrets store is full');
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('refuses with 409 while nothing is stored, pointing at Company & sign-in', async () => {
    stored.clear();
    const res = await post({});
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Company & sign-in/);
  });

  it('describes the first database in the same save when the second is added', async () => {
    stored.set(SINGLE_ORG_ID, row(FINANCE_YAML.replace('    description: Revenue marts.\n', '')));
    const res = await post({ descriptions: { finance: '  Revenue marts.  ' } });
    expect(res.status).toBe(201);
    const { finance, app_db } = parse(savedYaml()).connections;
    expect(Object.keys(finance).slice(0, 3)).toEqual(['type', 'label', 'description']);
    expect(finance.description).toBe('Revenue marts.');
    expect(app_db.description).toBe('Live app tables.');
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.create', metadata: expect.objectContaining({ described: ['finance'] }) }));
  });

  it("describes the legacy warehouse section's connection as it moves into connections", async () => {
    stored.set(SINGLE_ORG_ID, row(PACK_ORG_YAML));
    expect((await post({ descriptions: { warehouse: 'Example marts.' } })).status).toBe(201);
    const { connections } = parse(savedYaml());
    expect(connections.warehouse).toMatchObject({ type: 'snowflake', label: 'Warehouse', description: 'Example marts.', default: true });
  });

  it.each([
    ['one that already has a description', { finance: 'Other words.' }, 'connections.finance.description', /already has a description/],
    ['one that does not exist', { lake: 'Events.' }, 'connections.lake.description', /No connection "lake"/],
  ])('refuses a description for %s, storing nothing', async (_name, descriptions, issuePath, message) => {
    const res = await post({ descriptions });
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([{ path: issuePath, message: expect.stringMatching(message) }]);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("still refuses the second database while the first's description is left blank", async () => {
    stored.set(SINGLE_ORG_ID, row(FINANCE_YAML.replace('    description: Revenue marts.\n', '')));
    const res = await post({ descriptions: { finance: '   ' } });
    expect(res.status).toBe(400);
    expect((await res.json()).issues.map((i: { path: string }) => i.path)).toContain('connections.finance.description');
  });

  it("says where to add the legacy warehouse's description before a second database", async () => {
    stored.set(SINGLE_ORG_ID, row(PACK_ORG_YAML));
    // Read as connections.warehouse, which has no description; two connections need one each.
    const res = await post({});
    expect(res.status).toBe(400);
    expect((await res.json()).issues.map((i: { path: string }) => i.path)).toContain('connections.warehouse.description');
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
  });
});
