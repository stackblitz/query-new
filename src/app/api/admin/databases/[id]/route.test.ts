import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * Settings → Databases → one connection: read, edit, make default,
 * disable and delete, over a mocked store and secret store; the YAML edits and
 * the save path's strict validation run for real.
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
const secretValues = vi.hoisted(() => new Map<string, string>());
vi.mock('@/lib/org-config/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/secrets')>()),
  setOrgSecret: vi.fn(async (_orgId: string, name: string, value: string) => {
    secretValues.set(name, value);
    return { name, updatedAt: new Date() };
  }),
  deleteOrgSecret: vi.fn(async (_orgId: string, name: string) => secretValues.delete(name)),
  listOrgSecretNames: vi.fn(async () => [...secretValues.keys()].map((name) => ({ name, updatedAt: new Date() }))),
}));

const getConnectionStates = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/connection-state', () => ({ getConnectionStates }));

const { GET, PUT, PATCH, DELETE } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const secrets = await import('@/lib/org-config/secrets');

const PACK_ORG_YAML = readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
const OTHER_ORG = '6f0c1c1e-0000-4000-8000-00000000000b';
const NEW_PASSWORD = 'rotated-pg-secret-value';

const TWO = `org:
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
  app_db:
    type: postgres
    label: App
    description: App tables.
    host: db.example.com # the read replica
    database: app
    user: reader
    schemas: [public]
    auth:
      mode: password
      secretRef: secret:DB_APP_DB_PASSWORD
`;

function row(orgYaml: string) {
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
  };
}

const stored = new Map<string, ReturnType<typeof row>>();

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (method: string, body?: unknown, query = '') =>
  new Request(`http://localhost/api/admin/databases/x${query}`, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
const savedYaml = () => vi.mocked(store.saveOrgConfigIfLatest).mock.calls.at(-1)![1].orgYaml!;

const SAVE_TX = { tx: 'the save' } as unknown as Parameters<NonNullable<Parameters<typeof store.saveOrgConfigIfLatest>[1]['inTransaction']>>[0];

const APP_VALUES = { host: 'db.example.com', port: 5432, database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password', 'auth.secretRef': 'secret:DB_APP_DB_PASSWORD' };

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  stored.clear();
  stored.set(SINGLE_ORG_ID, row(TWO));
  secretValues.clear();
  recordAuditEventBestEffort.mockClear();
  vi.mocked(secrets.setOrgSecret).mockClear();
  vi.mocked(secrets.deleteOrgSecret).mockClear();
  getConnectionStates.mockReset().mockResolvedValue([]);
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) => stored.get(orgId) ?? null);
  // As the store does: the version check, then `inTransaction` (a throw rolls the save back).
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, input) => {
    await input.inTransaction?.(SAVE_TX, 8);
    return { id: 'n', version: 8, createdAt: new Date(), createdBy: 'admin@acme.com', note: null };
  });
  signIn('admin@acme.com');
});

describe('/api/admin/databases/[id]', () => {
  it.each([
    ['GET', () => GET(req('GET'), params('app_db'))],
    ['PUT', () => PUT(req('PUT', { expectedVersion: 7, label: 'App', values: APP_VALUES }), params('app_db'))],
    ['PATCH', () => PATCH(req('PATCH', { expectedVersion: 7, default: true }), params('app_db'))],
    ['DELETE', () => DELETE(req('DELETE', undefined, '?expectedVersion=7'), params('app_db'))],
  ])('%s returns 401 signed out and 403 for a member, and saves nothing', async (_method, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('member@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', () => GET(req('GET'), params('app_db'))],
    ['PUT', () => PUT(req('PUT', { expectedVersion: 7, label: 'App', values: APP_VALUES }), params('app_db'))],
    ['PATCH', () => PATCH(req('PATCH', { expectedVersion: 7, enabled: false }), params('app_db'))],
    ['DELETE', () => DELETE(req('DELETE', undefined, '?expectedVersion=7'), params('app_db'))],
  ])("%s of another org's connection is a 404 for this org's admin", async (_method, call) => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, { ...row('org:\n  allowedEmailDomains: [other.com]\n'), orgId: OTHER_ORG });
    expect((await call()).status).toBe(404);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET returns the form values with secret references, never a value', async () => {
    const res = await GET(req('GET'), params('app_db'));
    expect(await res.json()).toEqual({
      version: 7,
      packOwned: false,
      connection: { id: 'app_db', type: 'postgres', label: 'App', description: 'App tables.', default: false, enabled: true },
      state: null,
      values: { ...APP_VALUES, 'ssl.caRef': undefined },
    });
  });

  it("GET returns the connection's state, its last refresh included, and loads without it when unreadable", async () => {
    const refresh = { at: new Date('2026-11-30T09:00:00Z'), ok: true, error: null, tableCount: 38 };
    getConnectionStates.mockResolvedValue([{ connectionId: 'finance', lastTest: null, lastSchemaRefresh: null, health: {} }, { connectionId: 'app_db', lastTest: null, lastSchemaRefresh: refresh, health: {} }]);
    expect((await (await GET(req('GET'), params('app_db'))).json()).state.lastSchemaRefresh).toEqual({ ...refresh, at: '2026-11-30T09:00:00.000Z' });

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getConnectionStates.mockRejectedValue(new Error('pool timeout'));
    const res = await GET(req('GET'), params('app_db'));
    expect(res.status).toBe(200);
    expect((await res.json()).state).toBeNull();
    expect(error).toHaveBeenCalledWith('[databases] connection state not read: Error');
    error.mockRestore();
  });

  it('PUT edits in place, rotates a typed secret under its name, and audits', async () => {
    const res = await PUT(req('PUT', { expectedVersion: 7, label: 'Product DB', description: 'App tables.', values: { ...APP_VALUES, host: 'db2.example.com' }, secrets: { 'auth.secretRef': NEW_PASSWORD } }), params('app_db'));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(NEW_PASSWORD);
    expect(secretValues.get('DB_APP_DB_PASSWORD')).toBe(NEW_PASSWORD);
    const yaml = savedYaml();
    expect(yaml).toContain('host: db2.example.com # the read replica');
    expect(yaml).not.toContain(NEW_PASSWORD);
    expect(parse(yaml).connections.app_db).toMatchObject({ label: 'Product DB', auth: { secretRef: 'secret:DB_APP_DB_PASSWORD' } });
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.update', target: 'app_db' }));
    // In the save's transaction: stored only if the version it refers from is.
    expect(secrets.setOrgSecret).toHaveBeenCalledWith(SINGLE_ORG_ID, 'DB_APP_DB_PASSWORD', NEW_PASSWORD, 'admin@acme.com', { tx: SAVE_TX });
  });

  it('PUT turns the health check off and back on, and GET returns it', async () => {
    expect((await PUT(req('PUT', { expectedVersion: 7, label: 'App', description: 'App tables.', healthCheck: false, values: APP_VALUES }), params('app_db'))).status).toBe(200);
    const off = savedYaml();
    expect(parse(off).connections.app_db.healthCheck).toBe(false);

    stored.set(SINGLE_ORG_ID, row(off));
    expect((await (await GET(req('GET'), params('app_db'))).json()).connection).toMatchObject({ id: 'app_db', healthCheck: false });
    expect((await PUT(req('PUT', { expectedVersion: 7, label: 'App', description: 'App tables.', values: APP_VALUES }), params('app_db'))).status).toBe(200);
    expect('healthCheck' in parse(savedYaml()).connections.app_db).toBe(false);
  });

  it('PUT refuses a healthCheck that is not a boolean', async () => {
    const res = await PUT(req('PUT', { expectedVersion: 7, label: 'App', healthCheck: 'off', values: APP_VALUES }), params('app_db'));
    expect(res.status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT that loses the race to another save rotates no secret', async () => {
    secretValues.set('DB_APP_DB_PASSWORD', 'live-password');
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    const res = await PUT(req('PUT', { expectedVersion: 7, label: 'App', description: 'App tables.', values: { ...APP_VALUES, host: 'db2.example.com' }, secrets: { 'auth.secretRef': NEW_PASSWORD } }), params('app_db'));
    expect(res.status).toBe(409);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
    expect(secretValues.get('DB_APP_DB_PASSWORD')).toBe('live-password');
  });

  it("PUT of the legacy warehouse moves it into connections, so it can take a description", async () => {
    stored.set(SINGLE_ORG_ID, row(PACK_ORG_YAML));
    const values = (await (await GET(req('GET'), params('warehouse'))).json()).values;
    const res = await PUT(req('PUT', { expectedVersion: 7, label: 'Warehouse', description: 'Marts.', values }), params('warehouse'));
    expect(res.status).toBe(200);
    const doc = parse(savedYaml());
    expect(doc.warehouse).toBeUndefined();
    expect(doc.connections.warehouse).toMatchObject({ type: 'snowflake', label: 'Warehouse', description: 'Marts.', default: true, auth: { secretRef: 'env:SNOWFLAKE_TOKEN' } });
  });

  it('PUT refuses invalid values with 400 and issues, storing no secret', async () => {
    const res = await PUT(req('PUT', { expectedVersion: 7, label: 'App', values: { ...APP_VALUES, port: 99999 }, secrets: { 'auth.secretRef': NEW_PASSWORD } }), params('app_db'));
    expect(res.status).toBe(400);
    expect((await res.json()).issues.map((i: { path: string }) => i.path)).toEqual(['port']);
    expect(secrets.setOrgSecret).not.toHaveBeenCalled();
  });

  it('PATCH makes a connection the default and no other', async () => {
    stored.set(SINGLE_ORG_ID, row(`${TWO}  analytics:\n    type: snowflake\n    label: Analytics\n    description: Events.\n    account: acme-xy12345\n    username: SVC\n    warehouse: WH\n    database: EVENTS\n    schema: S\n    auth: { mode: pat, secretRef: secret:SF_TOKEN }\n`));
    const res = await PATCH(req('PATCH', { expectedVersion: 7, default: true }), params('analytics'));
    expect(res.status).toBe(200);
    const doc = parse(savedYaml());
    expect(doc.connections.analytics.default).toBe(true);
    expect(doc.connections.finance.default).toBeUndefined();
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.update', target: 'analytics', metadata: { default: true, version: 8 } }));
  });

  it('PATCH makes another engine the default: saved SQL runs on every engine', async () => {
    expect((await PATCH(req('PATCH', { expectedVersion: 7, default: true }), params('app_db'))).status).toBe(200);
    const { connections } = parse(savedYaml());
    expect(connections.app_db.default).toBe(true);
    expect(connections.finance.default).not.toBe(true);
  });

  it('PATCH disables and enables, and refuses to disable the default with 400', async () => {
    expect((await PATCH(req('PATCH', { expectedVersion: 7, enabled: false }), params('app_db'))).status).toBe(200);
    expect(parse(savedYaml()).connections.app_db.enabled).toBe(false);
    const res = await PATCH(req('PATCH', { expectedVersion: 7, enabled: false }), params('finance'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/default connection can't be disabled/);
  });

  it('PATCH refuses a body that is neither change, and a stale page', async () => {
    expect((await PATCH(req('PATCH', { expectedVersion: 7, default: false }), params('app_db'))).status).toBe(400);
    expect((await PATCH(req('PATCH', { expectedVersion: 6, default: true }), params('app_db'))).status).toBe(409);
  });

  it('DELETE removes a connection and audits; the default only when it is the last', async () => {
    const refused = await DELETE(req('DELETE', undefined, '?expectedVersion=7'), params('finance'));
    expect(refused.status).toBe(400);
    const res = await DELETE(req('DELETE', undefined, '?expectedVersion=7'), params('app_db'));
    expect(res.status).toBe(200);
    expect(Object.keys(parse(savedYaml()).connections)).toEqual(['finance']);
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.delete', target: 'app_db' }));
  });

  it("DELETE keeps the connection's secrets unless asked", async () => {
    secretValues.set('DB_APP_DB_PASSWORD', 'pw');
    const res = await DELETE(req('DELETE', undefined, '?expectedVersion=7'), params('app_db'));
    expect(await res.json()).toEqual({ version: 8 });
    expect(secrets.deleteOrgSecret).not.toHaveBeenCalled();
    expect(secretValues.has('DB_APP_DB_PASSWORD')).toBe(true);
  });

  it('DELETE with deleteSecrets=1 deletes the secrets saved for it in the save, and audits them', async () => {
    secretValues.set('DB_APP_DB_PASSWORD', 'pw');
    secretValues.set('SF_TOKEN', 'token');
    const res = await DELETE(req('DELETE', undefined, '?expectedVersion=7&deleteSecrets=1'), params('app_db'));
    expect(await res.json()).toEqual({ version: 8, deletedSecrets: ['DB_APP_DB_PASSWORD'] });
    expect(secrets.deleteOrgSecret).toHaveBeenCalledTimes(1);
    expect(secrets.deleteOrgSecret).toHaveBeenCalledWith(SINGLE_ORG_ID, 'DB_APP_DB_PASSWORD', 'admin@acme.com', { tx: SAVE_TX });
    expect([...secretValues.keys()]).toEqual(['SF_TOKEN']);
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.delete', target: 'app_db', metadata: { type: 'postgres', deletedSecrets: ['DB_APP_DB_PASSWORD'], version: 8 } }));
  });

  it('DELETE with deleteSecrets=1 keeps a secret another part of the config still refers to, and one not named after it', async () => {
    const shared = TWO.replace('secret:DB_APP_DB_PASSWORD', 'secret:SHARED_PG').replace('secretRef: secret:SF_TOKEN', 'secretRef: secret:DB_APP_DB_TOKEN');
    stored.set(SINGLE_ORG_ID, row(shared.replace('    schemas: [public]\n', '    schemas: [public]\n    ssl: { mode: verify-full, caRef: secret:DB_APP_DB_TOKEN }\n')));
    secretValues.set('SHARED_PG', 'pw');
    secretValues.set('DB_APP_DB_TOKEN', 'token');
    const res = await DELETE(req('DELETE', undefined, '?expectedVersion=7&deleteSecrets=1'), params('app_db'));
    expect(await res.json()).toEqual({ version: 8, deletedSecrets: [] });
    expect(secrets.deleteOrgSecret).not.toHaveBeenCalled();
  });

  it('DELETE that loses the race to another save deletes no secret', async () => {
    secretValues.set('DB_APP_DB_PASSWORD', 'pw');
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    const res = await DELETE(req('DELETE', undefined, '?expectedVersion=7&deleteSecrets=1'), params('app_db'));
    expect(res.status).toBe(409);
    expect(secrets.deleteOrgSecret).not.toHaveBeenCalled();
    expect(secretValues.has('DB_APP_DB_PASSWORD')).toBe(true);
  });

  it('DELETE needs the version the page loaded', async () => {
    expect((await DELETE(req('DELETE'), params('app_db'))).status).toBe(400);
  });
});
