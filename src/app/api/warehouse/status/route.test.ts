import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@example.com' }));
const isWarehouseConfigured = vi.fn();
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ isWarehouseConfigured: () => isWarehouseConfigured() }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

beforeEach(() => {
  isWarehouseConfigured.mockReset();
});

describe('GET /api/warehouse/status', () => {
  it('needs a session', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
  });

  it('says whether a warehouse is configured and whether this user can set one up', async () => {
    isWarehouseConfigured.mockResolvedValue(false);
    signIn('user@example.com');
    expect(await (await GET()).json()).toEqual({ configured: false, canSetUp: false });
    signIn('admin@example.com');
    expect(await (await GET()).json()).toEqual({ configured: false, canSetUp: true });
    isWarehouseConfigured.mockResolvedValue(true);
    expect(await (await GET()).json()).toEqual({ configured: true, canSetUp: true });
  });
});
