import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/orgs/deletion', async (importOriginal) => ({
  OrgDeletionError: (await importOriginal<typeof import('@/lib/orgs/deletion')>()).OrgDeletionError,
  restoreOrg: vi.fn(),
}));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const deletion = await import('@/lib/orgs/deletion');

const ORG = '22222222-2222-4222-8222-222222222222';
const restore = (id = ORG) => POST(new NextRequest(`http://localhost/api/platform/orgs/${id}/restore`, { method: 'POST' }), { params: Promise.resolve({ id }) });
const signIn = (email: string | null) => vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);

beforeEach(() => {
  vi.mocked(deletion.restoreOrg).mockReset();
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@acme.com');
});

describe('POST /api/platform/orgs/[id]/restore', () => {
  it('is 404 for anyone not a platform admin, signed out and an org owner included', async () => {
    signIn(null);
    expect((await restore()).status).toBe(404);
    signIn('owner@acme.com');
    expect((await restore()).status).toBe(404);
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    signIn('ops@acme.com');
    expect((await restore()).status).toBe(404);
    expect(deletion.restoreOrg).not.toHaveBeenCalled();
  });

  it('restores the org as the platform admin, by normalized email', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', ' OPS@Acme.com , root@acme.com');
    signIn(' Ops@acme.COM ');
    const res = await restore();
    expect(res.status).toBe(200);
    expect(deletion.restoreOrg).toHaveBeenCalledWith({ orgId: ORG, actorEmail: 'ops@acme.com' });
  });

  it('answers 404 for an id that is not a uuid, and passes refusals on', async () => {
    signIn('ops@acme.com');
    expect((await restore('nope')).status).toBe(404);
    vi.mocked(deletion.restoreOrg).mockRejectedValue(new deletion.OrgDeletionError('This organization is being purged and can no longer be restored', 409));
    const res = await restore();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This organization is being purged and can no longer be restored' });
  });
});
