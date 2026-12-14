import { beforeEach, describe, expect, it, vi } from 'vitest';

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/orgs/deletion', () => ({ listDeletedOrgs: vi.fn() }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');
const deletion = await import('@/lib/orgs/deletion');

const signIn = (email: string | null) => vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);

beforeEach(() => {
  vi.mocked(deletion.listDeletedOrgs).mockReset().mockResolvedValue([]);
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ' OPS@Acme.com , root@acme.com');
});

describe('GET /api/platform/orgs/deleted', () => {
  it('is 404 for anyone not a platform admin, signed out and an org owner included', async () => {
    signIn(null);
    expect((await GET()).status).toBe(404);
    signIn('owner@acme.com');
    expect((await GET()).status).toBe(404);
    expect(deletion.listDeletedOrgs).not.toHaveBeenCalled();
  });

  it('lists the deleted orgs for the platform admin, whatever the email case or spacing', async () => {
    const deletedAt = new Date('2026-11-01T00:00:00Z');
    const purgeAfter = new Date('2026-12-01T00:00:00Z');
    vi.mocked(deletion.listDeletedOrgs).mockResolvedValue([{ id: 'o1', slug: 'acme', name: 'Acme', deletedAt, purgeAfter }]);
    signIn(' ops@ACME.com ');
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', deletedAt: deletedAt.toISOString(), purgeAfter: purgeAfter.toISOString() }],
    });
  });
});
