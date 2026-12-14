import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * A connection's Data tab Refresh over a fake adapter: it lists the
 * saved connection's tables with its resolved secrets under the org's host
 * policy, records the refresh with its table count, and returns them by
 * schema; a failure is recorded and returned with secrets and the host
 * redacted. It takes the per-admin test limits, and is audited.
 */

const acting = vi.hoisted(() => ({ orgId: '' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })) }));
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
}));

const recordSchemaRefresh = vi.hoisted(() => vi.fn(async () => {}));
const connectionFingerprint = vi.hoisted(() => vi.fn(async () => 'fp-app' as string | null));
vi.mock('@/lib/warehouse/connection-state', () => ({ recordSchemaRefresh, connectionFingerprint }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
const fake = vi.hoisted(() => ({
  listTables: vi.fn(),
  close: vi.fn(async () => {}),
  connect: vi.fn(),
}));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/connections')>();
  const adapter = async () => ({ connect: fake.connect });
  return {
    ...actual,
    ADAPTERS: Object.fromEntries(Object.keys(actual.ADAPTERS).map((type) => [type, adapter])),
    resolveConnectionSecret: vi.fn(async (_orgId: string, _id: string, ref: string) => {
      if (ref === 'secret:MISSING') throw new actual.ConnectionUnavailableError('Connection "app_db": secret:MISSING is not stored');
      return `value-of-${ref}`;
    }),
  };
});

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const OTHER_ORG = '6f0c1c1e-0000-4000-8000-00000000000b';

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
    host: db.example.com
    database: app
    user: reader
    schemas: [public, marts]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;

const row = (orgYaml: string) => ({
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
});

const stored = new Map<string, ReturnType<typeof row>>();
const signIn = (email: string | null) =>
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);

const call = (id: string) => POST(new Request(`http://localhost/api/admin/databases/${id}/refresh`, { method: 'POST' }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  globalThis._warehouseTestLimits = undefined;
  stored.clear();
  stored.set(SINGLE_ORG_ID, row(TWO));
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) => stored.get(orgId) ?? null);
  fake.connect.mockReset().mockResolvedValue({ listTables: fake.listTables, close: fake.close });
  fake.listTables.mockReset().mockResolvedValue([
    { schema: 'public', name: 'users', kind: 'TABLE', description: 'People.' },
    { schema: 'marts', name: 'orders', kind: 'VIEW' },
    { schema: 'marts', name: 'arr', kind: 'TABLE', description: null },
  ]);
  fake.close.mockClear();
  recordSchemaRefresh.mockClear();
  recordAuditEventBestEffort.mockClear();
  connectionFingerprint.mockReset().mockResolvedValue('fp-app');
  signIn('admin@acme.com');
});

afterEach(() => vi.useRealTimers());

describe('POST /api/admin/databases/[id]/refresh', () => {
  it('returns 401 signed out and 403 for a member, connecting to nothing', async () => {
    signIn(null);
    expect((await call('app_db')).status).toBe(401);
    signIn('member@acme.com');
    expect((await call('app_db')).status).toBe(403);
    expect(fake.connect).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('lists the tables by schema, records the refresh with its table count, and closes the client', async () => {
    const res = await call('app_db');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      at: expect.any(String),
      tableCount: 3,
      schemas: [
        { name: 'marts', tables: [{ name: 'arr', kind: 'TABLE', description: null }, { name: 'orders', kind: 'VIEW', description: null }] },
        { name: 'public', tables: [{ name: 'users', kind: 'TABLE', description: 'People.' }] },
      ],
    });
    expect(fake.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'db.example.com', schemas: ['public', 'marts'] }), { password: 'value-of-secret:DB_APP_DB_PASSWORD' }, { hostPolicy: expect.anything() });
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app_db', 'fp-app', { ok: true, tableCount: 3 }, expect.any(Function), new Date(body.at));
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith({
      orgId: SINGLE_ORG_ID,
      actorEmail: 'admin@acme.com',
      action: 'connection.refresh',
      target: 'app_db',
      metadata: { type: 'postgres', ok: true, recorded: true, tableCount: 3 },
    });
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('records and returns a failure with the secret and host redacted', async () => {
    fake.listTables.mockRejectedValue(new Error('password value-of-secret:DB_APP_DB_PASSWORD rejected by db.example.com'));
    const res = await call('app_db');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('Could not list the tables: password [redacted] rejected by [redacted]');
    expect(recordSchemaRefresh).toHaveBeenCalledWith(SINGLE_ORG_ID, 'app_db', 'fp-app', { ok: false, error: 'password [redacted] rejected by [redacted]' }, expect.any(Function), expect.any(Date));
    // The audit names the outcome only, never the error text.
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.refresh', target: 'app_db', metadata: { type: 'postgres', ok: false, recorded: true } }));
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("records nothing without a fingerprint, and refuses a secret that can't be read", async () => {
    connectionFingerprint.mockResolvedValue(null);
    expect((await call('app_db')).status).toBe(200);
    expect(recordSchemaRefresh).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ metadata: { type: 'postgres', ok: true, recorded: false, tableCount: 3 } }));
    stored.set(SINGLE_ORG_ID, row(TWO.replace('secret:DB_APP_DB_PASSWORD', 'secret:MISSING')));
    const res = await call('app_db');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/secret:MISSING is not stored/);
    expect(fake.connect).toHaveBeenCalledTimes(1);
  });

  it('takes the per-admin test limits: one at a time', async () => {
    let release!: () => void;
    fake.listTables.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));
    const first = call('app_db');
    await vi.waitFor(() => expect(fake.listTables).toHaveBeenCalled());
    const second = await call('app_db');
    expect(second.status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    expect((await call('app_db')).status).toBe(200);
  });

  it("is a 404 for another org's connection", async () => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row('org:\n  allowedEmailDomains: [other.com]\n'));
    expect((await call('app_db')).status).toBe(404);
    expect(fake.connect).not.toHaveBeenCalled();
  });
});
