import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * Settings → Databases' "Test connection": the adapter is mocked,
 * so this checks what it is given (typed secrets in memory, references from
 * the org's store, the org's host policy), what comes back, the shared
 * per-admin limit, and that only a test of a saved connection's own settings
 * becomes its last test.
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
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn() }));
const orgSecrets = vi.hoisted(() => new Map<string, string>());
vi.mock('@/lib/org-config/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/org-config/secrets')>();
  return {
    ...actual,
    resolveSecretRef: vi.fn(async (ref: string, orgId: string) => {
      const value = orgSecrets.get(`${orgId}/${ref}`);
      if (value === undefined) throw new actual.OrgSecretError(`Secret reference "${ref}": no org secret`);
      return value;
    }),
  };
});
const recordConnectionTest = vi.hoisted(() => vi.fn(async () => {}));
const connectionFingerprint = vi.hoisted(() => vi.fn(async (): Promise<string | null> => 'fp-saved'));
vi.mock('@/lib/warehouse/connection-state', () => ({ recordConnectionTest, connectionFingerprint }));
const adapterTest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/adapters/postgres', () => ({ postgresAdapter: { type: 'postgres', test: adapterTest } }));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const OTHER_ORG = '6f0c1c1e-0000-4000-8000-00000000000b';
const PASSWORD = 'typed-pg-password';

const ORG_YAML = `org:
  allowedEmailDomains: [acme.com]
connections:
  app_db:
    type: postgres
    label: App
    default: true
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;

const VALUES = { host: 'db.example.com', database: 'app', user: 'reader', schemas: ['public'], 'ssl.mode': 'verify-full', 'auth.mode': 'password' };
const SAVED_VALUES = { ...VALUES, 'auth.secretRef': 'secret:DB_APP_DB_PASSWORD' };

const PASSING = { ok: true, checks: [{ id: 'signIn', label: 'Sign in', status: 'pass', message: 'Signed in as reader.' }] };
const FAILING = { ok: false, checks: [{ id: 'readOnly', label: 'Read-only', status: 'fail', message: 'reader can write to public.users.', fix: 'REVOKE INSERT ON ALL TABLES IN SCHEMA public FROM reader;' }] };

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const post = (body: Record<string, unknown>) =>
  POST(new Request('http://localhost/api/admin/databases/test-connection', { method: 'POST', body: JSON.stringify({ type: 'postgres', values: VALUES, ...body }) }));

let admin = 0;

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  orgSecrets.clear();
  recordConnectionTest.mockClear();
  connectionFingerprint.mockClear();
  recordAuditEventBestEffort.mockClear();
  adapterTest.mockReset().mockResolvedValue(PASSING);
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) =>
    orgId === SINGLE_ORG_ID
      ? { id: 'id', version: 7, orgYaml: ORG_YAML, semanticYaml: '', knowledgeMd: '', evalsYaml: '', orgId, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdAt: new Date(), createdBy: 'admin@acme.com', note: null }
      : null,
  );
  // A fresh admin per test: the limit is per admin, per process.
  signIn(`admin@acme${++admin}.com`);
});

describe('POST /api/admin/databases/test-connection', () => {
  it('returns 401 signed out and 403 for a member, testing nothing', async () => {
    signIn(null);
    expect((await post({ secrets: { 'auth.secretRef': PASSWORD } })).status).toBe(401);
    signIn('member@acme.com');
    expect((await post({ secrets: { 'auth.secretRef': PASSWORD } })).status).toBe(403);
    expect(adapterTest).not.toHaveBeenCalled();
  });

  it('tests with a typed secret in memory, under the org host policy, and never echoes it', async () => {
    adapterTest.mockResolvedValue(FAILING);
    const res = await post({ secrets: { 'auth.secretRef': PASSWORD } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual(FAILING);
    expect(text).not.toContain(PASSWORD);
    const [settings, secrets, options] = adapterTest.mock.calls[0];
    expect(secrets).toEqual({ password: PASSWORD });
    expect(JSON.stringify(settings)).not.toContain(PASSWORD);
    expect(options).toEqual({ hostPolicy: { allowPrivate: true } });
    expect(recordConnectionTest).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.test', target: null, metadata: { type: 'postgres', ok: false, recorded: false } }));
    expect(JSON.stringify(recordAuditEventBestEffort.mock.calls)).not.toContain(PASSWORD);
  });

  it('names a typed secret by its field in the checks, not by the placeholder reference it was tested under', async () => {
    adapterTest.mockImplementation(async (settings: { auth: { secretRef: string } }) => ({
      ok: true,
      checks: [{ id: 'secret', label: 'Secret', status: 'pass', message: `Read ${settings.auth.secretRef}.`, notes: [`From ${settings.auth.secretRef}`] }],
    }));
    const res = await post({ secrets: { 'auth.secretRef': PASSWORD } });
    const text = await res.text();
    expect(JSON.parse(text).checks[0]).toMatchObject({ message: 'Read the password you typed.', notes: ['From the password you typed'] });
    expect(text).not.toContain('__typed_');
  });

  it("resolves a stored secret in the admin's own org only", async () => {
    orgSecrets.set(`${SINGLE_ORG_ID}/secret:SHARED_PG`, 'stored-value');
    expect((await post({ values: { ...VALUES, 'auth.secretRef': 'secret:SHARED_PG' } })).status).toBe(200);
    expect(adapterTest.mock.calls[0][1]).toEqual({ password: 'stored-value' });

    acting.orgId = OTHER_ORG;
    const res = await post({ values: { ...VALUES, 'auth.secretRef': 'secret:SHARED_PG' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/SHARED_PG/);
    expect(adapterTest).toHaveBeenCalledTimes(1);
  });

  it("records a test of a saved connection's own settings as its last test, and not of edits", async () => {
    orgSecrets.set(`${SINGLE_ORG_ID}/secret:DB_APP_DB_PASSWORD`, 'saved-value');
    expect((await post({ connection: 'app_db', values: SAVED_VALUES })).status).toBe(200);
    expect(recordConnectionTest).toHaveBeenCalledTimes(1);
    expect(recordConnectionTest.mock.calls[0]).toEqual([SINGLE_ORG_ID, 'app_db', 'fp-saved', expect.objectContaining({ ok: true }), expect.any(Function), expect.any(Date)]);
    // Fingerprinted as saved, before the test ran.
    expect(connectionFingerprint).toHaveBeenCalledWith(SINGLE_ORG_ID, { type: 'postgres', settings: expect.objectContaining({ host: 'db.example.com' }) });
    expect(connectionFingerprint.mock.invocationCallOrder[0]).toBeLessThan(adapterTest.mock.invocationCallOrder[0]);

    signIn(`admin@acme${++admin}.com`);
    expect((await post({ connection: 'app_db', values: { ...SAVED_VALUES, user: 'other' } })).status).toBe(200);
    signIn(`admin@acme${++admin}.com`);
    expect((await post({ connection: 'app_db', values: VALUES, secrets: { 'auth.secretRef': PASSWORD } })).status).toBe(200);
    expect(recordConnectionTest).toHaveBeenCalledTimes(1);
    expect(connectionFingerprint).toHaveBeenCalledTimes(1);
  });

  it("doesn't record a test whose fingerprint can't be read", async () => {
    orgSecrets.set(`${SINGLE_ORG_ID}/secret:DB_APP_DB_PASSWORD`, 'saved-value');
    connectionFingerprint.mockResolvedValueOnce(null);
    expect((await post({ connection: 'app_db', values: SAVED_VALUES })).status).toBe(200);
    expect(recordConnectionTest).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ metadata: { type: 'postgres', ok: true, recorded: false } }));
  });

  it('refuses a connection the org no longer has, or of another type, with 409', async () => {
    expect((await post({ connection: 'gone', values: SAVED_VALUES })).status).toBe(409);
    const mysql = { host: 'db.example.com', databases: ['app'], user: 'reader', 'auth.mode': 'password', 'auth.secretRef': 'secret:DB_APP_DB_PASSWORD' };
    expect((await post({ type: 'mysql', connection: 'app_db', values: mysql })).status).toBe(409);
    expect(adapterTest).not.toHaveBeenCalled();
  });

  it('refuses invalid values with 400 and issues by field, without testing', async () => {
    const res = await post({ values: { ...VALUES, host: '' }, secrets: { 'auth.secretRef': PASSWORD } });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.issues.map((i: { path: string }) => i.path)).toContain('host');
    expect(JSON.stringify(body)).not.toContain(PASSWORD);
    expect(adapterTest).not.toHaveBeenCalled();
  });

  it('limits an admin to 6 tests a minute', async () => {
    for (let i = 0; i < 6; i++) expect((await post({ secrets: { 'auth.secretRef': PASSWORD } })).status).toBe(200);
    expect((await post({ secrets: { 'auth.secretRef': PASSWORD } })).status).toBe(429);
  });
});
