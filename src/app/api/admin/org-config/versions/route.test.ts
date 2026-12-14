import { describe, expect, it, vi } from 'vitest';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', () => ({ listOrgConfigVersions: vi.fn() }));

const { GET: listVersions } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

describe('GET /api/admin/org-config/versions', () => {
  it('lists versions with their schema, this build\'s schema and whether the latest is the pack', async () => {
    signIn('admin@acme.com');
    const summary = { id: 'id-2', version: 2, createdAt: new Date(), createdBy: 'bootstrap:pack', note: 'seeded', schemaVersion: 1 };
    vi.mocked(store.listOrgConfigVersions).mockResolvedValue([summary]);
    const body = await (await listVersions()).json();
    expect(body).toMatchObject({ versions: [{ version: 2, schemaVersion: 1 }], schemaVersion: ORG_CONFIG_SCHEMA_VERSION, packOwned: true });

    vi.mocked(store.listOrgConfigVersions).mockResolvedValue([]);
    expect(await (await listVersions()).json()).toMatchObject({ versions: [], packOwned: false });
  });

  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await listVersions()).status).toBe(401);
    signIn('member@acme.com');
    expect((await listVersions()).status).toBe(403);
  });
});
