import { NextResponse } from 'next/server';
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
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' }));
vi.mock('@/lib/auth/require-admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-admin')>();
  return { requireAdmin: vi.fn(actual.requireAdmin) };
});
vi.mock('@/lib/onboarding/store', () => ({ getDraft: vi.fn() }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');
const { requireAdmin } = await import('@/lib/auth/require-admin');
const { getDraft } = await import('@/lib/onboarding/store');

const ID = '0b6f7c1e-3f5a-4c1e-9a7d-2b1c3d4e5f60';
const call = (id: string) => GET(new Request(`http://localhost/api/admin/onboarding/drafts/${id}`), { params: Promise.resolve({ id }) });

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

beforeEach(() => {
  vi.clearAllMocks();
  signIn('admin@acme.com');
});

describe('admin onboarding draft route', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await call(ID)).status).toBe(401);
    signIn('user@acme.com');
    expect((await call(ID)).status).toBe(403);
    expect(getDraft).not.toHaveBeenCalled();
  });

  it("returns the shared admin check's refusal", async () => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    expect((await call(ID)).status).toBe(403);
    expect(getDraft).not.toHaveBeenCalled();
  });

  it('returns the draft', async () => {
    const draft = { id: ID, status: 'ready', files: { orgYaml: 'catalog: {}\n', semanticYaml: '', knowledgeMd: '' } };
    vi.mocked(getDraft).mockResolvedValue(draft as never);
    const response = await call(ID);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ draft });
  });

  it('returns 404 for an unknown id or one that is not a uuid', async () => {
    vi.mocked(getDraft).mockResolvedValue(null);
    expect((await call(ID)).status).toBe(404);
    expect((await call('nope')).status).toBe(404);
    expect(getDraft).toHaveBeenCalledTimes(1);
  });
});
