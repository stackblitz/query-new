import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * The guided setup's "Which schemas hold your reporting tables?"
 * over a fake adapter and a mocked store: POST lists the default connection's
 * schemas as a recorded refresh, with the drafter's advice; PUT saves the
 * picks as catalog.answerSurface through the databases save path, which
 * validates strictly for real.
 */

vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => SINGLE_ORG_ID) }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })) }));
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));
const recordSchemaRefresh = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/warehouse/connection-state', () => ({ recordSchemaRefresh, connectionFingerprint: vi.fn(async () => 'fp') }));
const fake = vi.hoisted(() => ({ listTables: vi.fn(), connect: vi.fn() }));
vi.mock('@/lib/warehouse/connections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/connections')>();
  const adapter = async () => ({ connect: fake.connect });
  return {
    ...actual,
    ADAPTERS: Object.fromEntries(Object.keys(actual.ADAPTERS).map((type) => [type, adapter])),
    resolveConnectionSecret: vi.fn(async (_orgId: string, _id: string, ref: string) => `value-of-${ref}`),
  };
});

const { POST, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const APP_DB = `org:
  allowedEmailDomains: [acme.com]
connections:
  app_db:
    type: postgres
    label: Product database
    default: true
    host: db.example.com
    database: shop
    user: reader
    schemas: [analytics, raw_stripe, public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;

function row(orgYaml: string) {
  return { id: 'id', version: 7, orgYaml, semanticYaml: '', knowledgeMd: '', evalsYaml: '', orgId: SINGLE_ORG_ID, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdAt: new Date(), createdBy: 'admin@acme.com', note: null };
}

function signIn(email: string) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue({ user: { email }, authSessionId: 'sid-1' });
}

const put = (body: Record<string, unknown>) => PUT(new Request('http://localhost/api/admin/setup/schemas', { method: 'PUT', body: JSON.stringify({ expectedVersion: 7, ...body }) }));
const savedYaml = () => vi.mocked(store.saveOrgConfigIfLatest).mock.calls.at(-1)![1].orgYaml!;

beforeEach(() => {
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(APP_DB));
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockResolvedValue({ id: 'n', version: 8, createdAt: new Date(), createdBy: 'admin@acme.com', note: null });
  recordAuditEventBestEffort.mockClear();
  fake.listTables.mockReset().mockResolvedValue([
    { schema: 'analytics', name: 'fct_orders', kind: 'TABLE' },
    { schema: 'raw_stripe', name: 'charges', kind: 'TABLE' },
    { schema: 'public', name: 'users', kind: 'TABLE' },
  ]);
  fake.connect.mockReset().mockResolvedValue({ listTables: fake.listTables, close: vi.fn(async () => {}) });
  signIn('admin@acme.com');
});

afterEach(() => vi.unstubAllEnvs());

describe('POST /api/admin/setup/schemas', () => {
  it('is for admins only', async () => {
    signIn('member@acme.com');
    expect((await POST()).status).toBe(403);
  });

  it("lists the default connection's schemas with their tables and advice, as a recorded refresh", async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: 7,
      connection: { id: 'app_db', label: 'Product database', type: 'postgres' },
      schemas: [
        { name: 'analytics', tables: ['fct_orders'], advice: 'recommended' },
        { name: 'public', tables: ['users'], advice: null },
        { name: 'raw_stripe', tables: ['charges'], advice: 'raw' },
      ],
      picked: [],
      pickedDatabase: null,
    });
    expect(recordSchemaRefresh).toHaveBeenCalled();
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'connection.refresh', target: 'app_db' }));
  });

  it('asks for a database first when none is connected, and for Company & sign-in before anything is saved', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('org:\n  allowedEmailDomains: [acme.com]\n'));
    const res = await POST();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('Connect a database first');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await POST()).status).toBe(409);
    expect(fake.connect).not.toHaveBeenCalled();
  });
});

describe('PUT /api/admin/setup/schemas', () => {
  it('saves the picks as the answer surface, and the starter questions while the org has none', async () => {
    const res = await put({ schemas: ['analytics'], starterQuestions: ['How have orders trended month by month over the last year?'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 8 });
    expect(savedYaml()).toContain('catalog:\n  answerSurface:\n    database: shop\n    schemas: [analytics]\n');
    expect(savedYaml()).toContain('starterQuestions:\n    - How have orders trended month by month over the last year?');
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ action: 'catalog.answer_surface.update', target: 'app_db', metadata: { database: 'shop', schemas: ['analytics'], version: 8 } }));
  });

  it('refuses a stale version and an empty pick without saving', async () => {
    expect((await put({ expectedVersion: 6, schemas: ['analytics'] })).status).toBe(409);
    expect((await put({ schemas: [] })).status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});
