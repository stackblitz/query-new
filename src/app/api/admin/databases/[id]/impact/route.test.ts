import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * What deleting a connection touches: its saved SQL counts (the
 * query is saved-sql-connections' own, mocked here), the eval cases naming it
 * and the secrets saved for it, from the admin's own org. Never a value.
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
vi.mock('@/lib/db', () => ({ db: { the: 'db' } }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
}));
const savedSqlCounts = vi.hoisted(() => vi.fn());
vi.mock('@/lib/org-config/saved-sql-connections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/saved-sql-connections')>()),
  savedSqlCounts,
}));
const secretNames = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock('@/lib/org-config/secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/secrets')>()),
  listOrgSecretNames: vi.fn(async () => secretNames.names.map((name) => ({ name, updatedAt: new Date() }))),
}));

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
    schemas: [public]
    ssl: { mode: verify-full, caRef: secret:SHARED_CA }
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;

const EVALS = `cases:
  - id: arr-total
    question: What is ARR?
    expect:
      kpis:
        - { name: N, column: N, referenceSql: "SELECT 1 AS n", connection: app_db }
  - id: other
    question: Something else?
    expect:
      kpis:
        - { name: N, column: N, value: 3 }
`;

const row = (orgYaml: string, evalsYaml = '') => ({
  id: 'id',
  version: 7,
  orgYaml,
  semanticYaml: '',
  knowledgeMd: '',
  evalsYaml,
  orgId: acting.orgId,
  schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
  createdAt: new Date('2026-11-01T00:00:00Z'),
  createdBy: 'admin@acme.com',
  note: null,
});

const stored = new Map<string, ReturnType<typeof row>>();
const call = (id: string) => GET(new Request(`http://localhost/api/admin/databases/${id}/impact`), { params: Promise.resolve({ id }) });
const signIn = (email: string | null) =>
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  stored.clear();
  stored.set(SINGLE_ORG_ID, row(TWO, EVALS));
  secretNames.names = ['DB_APP_DB_PASSWORD', 'SHARED_CA', 'SF_TOKEN'];
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) => stored.get(orgId) ?? null);
  savedSqlCounts.mockReset().mockResolvedValue(new Map([['app_db', { artifacts: 3, widgets: 11, scheduledQueries: 2, workflowApps: 1 }]]));
  signIn('admin@acme.com');
});

describe('GET /api/admin/databases/[id]/impact', () => {
  it('returns 401 signed out and 403 for a member', async () => {
    signIn(null);
    expect((await call('app_db')).status).toBe(401);
    signIn('member@acme.com');
    expect((await call('app_db')).status).toBe(403);
    expect(savedSqlCounts).not.toHaveBeenCalled();
  });

  it("lists the saved SQL and eval cases on the connection, and the secrets saved for it", async () => {
    const res = await call('app_db');
    expect(await res.json()).toEqual({
      savedSql: { artifacts: 3, widgets: 11, scheduledQueries: 2, workflowApps: 1 },
      evalCases: ['arr-total'],
      secrets: ['DB_APP_DB_PASSWORD'],
    });
    expect(savedSqlCounts).toHaveBeenCalledWith({ the: 'db' }, SINGLE_ORG_ID, ['app_db']);
  });

  it('says nothing depends on a connection nothing names, and leaves out a secret no longer stored', async () => {
    secretNames.names = [];
    expect(await (await call('finance')).json()).toEqual({ savedSql: { artifacts: 0, widgets: 0, scheduledQueries: 0, workflowApps: 0 }, evalCases: [], secrets: [] });
  });

  it("is a 404 for another org's connection", async () => {
    acting.orgId = OTHER_ORG;
    stored.set(OTHER_ORG, row('org:\n  allowedEmailDomains: [other.com]\n'));
    expect((await call('app_db')).status).toBe(404);
    expect(savedSqlCounts).not.toHaveBeenCalled();
  });
});
