import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * "Draft from schema": the drafter is mocked, so this checks who
 * may start one, which saved connection it gets, what comes back, the
 * one-at-a-time limit, and that nothing is saved.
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
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn(), saveOrgConfigIfLatest: vi.fn() }));
vi.mock('@/lib/onboarding/run', () => ({
  NoWarehouseError: class NoWarehouseError extends Error {},
  snapshotConnection: vi.fn(),
}));
const draftConnectionDescription = vi.hoisted(() => vi.fn());
vi.mock('@/lib/onboarding/describe-connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/onboarding/describe-connection')>()),
  draftConnectionDescription,
}));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const { DescriptionDraftError } = await import('@/lib/onboarding/describe-connection');

const ORG_YAML = `org:
  allowedEmailDomains: [acme.com]
connections:
  app_db:
    type: postgres
    label: App
    description: App tables.
    default: true
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
  old_db:
    type: postgres
    label: Old
    description: Retired.
    enabled: false
    host: old.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_OLD_DB_PASSWORD }
`;

const DRAFT = { description: 'Live app tables: users and workspaces.', tables: 38, notes: [] };

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const post = (id: string) => POST(new Request(`http://localhost/api/admin/databases/${id}/draft-description`, { method: 'POST' }), { params: Promise.resolve({ id }) });

let admin = 0;

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  draftConnectionDescription.mockReset().mockResolvedValue(DRAFT);
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockImplementation(async (orgId) =>
    orgId === SINGLE_ORG_ID
      ? { id: 'id', version: 7, orgYaml: ORG_YAML, semanticYaml: '', knowledgeMd: '', evalsYaml: '', orgId, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdAt: new Date(), createdBy: 'admin@acme.com', note: null }
      : null,
  );
  signIn(`admin@acme${++admin}.com`);
});

describe('POST /api/admin/databases/[id]/draft-description', () => {
  it('returns 401 signed out and 403 for a member, drafting nothing', async () => {
    signIn(null);
    expect((await post('app_db')).status).toBe(401);
    signIn('member@acme.com');
    expect((await post('app_db')).status).toBe(403);
    expect(draftConnectionDescription).not.toHaveBeenCalled();
  });

  it('drafts the saved connection and returns the draft, saving nothing', async () => {
    const res = await post('app_db');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DRAFT);
    expect(draftConnectionDescription).toHaveBeenCalledWith({ email: `admin@acme${admin}.com`, profileId: 'p-1', orgId: SINGLE_ORG_ID }, { id: 'app_db', type: 'postgres', label: 'App' });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("looks the id up in the admin's own org only: 404 for one it doesn't have", async () => {
    expect((await post('nope')).status).toBe(404);
    acting.orgId = '6f0c1c1e-0000-4000-8000-00000000000b';
    const res = await post('app_db');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No connection "app_db"' });
    expect(draftConnectionDescription).not.toHaveBeenCalled();
  });

  it('refuses a disabled connection, naming it', async () => {
    const res = await post('old_db');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('"Old" is disabled. Enable it to draft its description from its schema.');
    expect(draftConnectionDescription).not.toHaveBeenCalled();
  });

  it("returns 502 with the reason when the schema can't be read or the LLM gives nothing", async () => {
    draftConnectionDescription.mockRejectedValueOnce(new Error('password authentication failed for user "reader"'));
    let res = await post('app_db');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('The schema could not be read: password authentication failed for user "reader"');

    draftConnectionDescription.mockRejectedValueOnce(new DescriptionDraftError('The LLM answer was empty.'));
    res = await post('app_db');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('The LLM answer was empty.');
  });

  it('runs one draft at a time per admin, and frees the slot after a failure', async () => {
    let finish!: (value: unknown) => void;
    draftConnectionDescription.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const first = post('app_db');
    await vi.waitFor(() => expect(draftConnectionDescription).toHaveBeenCalledTimes(1));
    const second = await post('app_db');
    expect(second.status).toBe(429);
    expect((await second.json()).error).toBe('A description is already being drafted. Wait for it to finish.');
    finish(DRAFT);
    expect((await first).status).toBe(200);

    draftConnectionDescription.mockRejectedValueOnce(new Error('boom'));
    expect((await post('app_db')).status).toBe(502);
    expect((await post('app_db')).status).toBe(200);
  });
});
