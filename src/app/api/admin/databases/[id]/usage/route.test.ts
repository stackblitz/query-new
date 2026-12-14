import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** A connection's Usage tab: its queries over 7 and 30 days, in the admin's own org. */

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

const connectionUsageSince = vi.hoisted(() => vi.fn());
vi.mock('@/lib/warehouse/connection-usage', () => ({ connectionUsageSince }));

const { GET } = await import('./route');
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

const call = (id: string) => GET(new Request(`http://localhost/api/admin/databases/${id}/usage`), { params: Promise.resolve({ id }) });
const DAY = 24 * 3600 * 1000;

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  stored.clear();
  stored.set(SINGLE_ORG_ID, row(TWO));
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) => stored.get(orgId) ?? null);
  connectionUsageSince.mockReset().mockImplementation(async (_orgId: string, since: Date) =>
    Date.now() - since.getTime() > 8 * DAY
      ? new Map([['app_db', { queries: 1200, failed: 7, durationMs: 340_000 }]])
      : new Map([['app_db', { queries: 412, failed: 2, durationMs: 98_000 }]]),
  );
  signIn('admin@acme.com');
});

describe('GET /api/admin/databases/[id]/usage', () => {
  it('returns 401 signed out and 403 for a member', async () => {
    signIn(null);
    expect((await call('app_db')).status).toBe(401);
    signIn('member@acme.com');
    expect((await call('app_db')).status).toBe(403);
  });

  it('gives the last 7 and 30 days, and zeros for a connection with no queries', async () => {
    expect(await (await call('app_db')).json()).toEqual({ last7d: { queries: 412, failed: 2, durationMs: 98_000 }, last30d: { queries: 1200, failed: 7, durationMs: 340_000 } });
    expect(connectionUsageSince).toHaveBeenCalledWith(SINGLE_ORG_ID, expect.any(Date));
    const none = { queries: 0, failed: 0, durationMs: 0 };
    expect(await (await call('finance')).json()).toEqual({ last7d: none, last30d: none });
  });

  it("is a 404 for another org's connection", async () => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row('org:\n  allowedEmailDomains: [other.com]\n'));
    expect((await call('app_db')).status).toBe(404);
    expect(connectionUsageSince).not.toHaveBeenCalled();
  });
});
