import { NextResponse } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

const auth = vi.fn();
vi.mock('@/auth', () => ({ auth: () => auth() }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: 'p-1', email }) }));
const isAdmin = vi.hoisted(() => vi.fn(async (email: string, _orgId: string) => email === 'admin@example.com'));
vi.mock('@/lib/admin', () => ({ isAdmin }));

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));

const { requireAdmin } = await import('./require-admin');
const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

describe('requireAdmin', () => {
  it('is 401 when signed out', async () => {
    auth.mockResolvedValueOnce(null);
    const res = await requireAdmin();
    expect(res).toBeInstanceOf(NextResponse);
    expect((res as NextResponse).status).toBe(401);
  });

  it('is 403 for a signed-in non-admin', async () => {
    auth.mockResolvedValueOnce({ user: { email: 'member@example.com' }, authSessionId: 'sid-1' });
    expect(((await requireAdmin()) as NextResponse).status).toBe(403);
  });

  it("returns the admin's email and the org the check was made in", async () => {
    auth.mockResolvedValueOnce({ user: { email: 'admin@example.com' }, authSessionId: 'sid-1' });
    expect(await requireAdmin()).toEqual({ email: 'admin@example.com', profileId: 'p-1', orgId: SINGLE_ORG_ID, authSessionId: 'sid-1' });
    expect(isAdmin).toHaveBeenCalledWith('admin@example.com', SINGLE_ORG_ID);
  });

  it("is 401 for a copy of a signed-out admin's cookie, and when the sign-out can't be checked", async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    auth.mockResolvedValueOnce({ user: { email: 'admin@example.com' }, authSessionId: 'sid-1' });
    expect(((await requireAdmin()) as NextResponse).status).toBe(401);
    expect(sessionSignedOut).toHaveBeenLastCalledWith('sid-1');
    log.mockRestore();

    vi.mocked(sessionSignedOut).mockResolvedValueOnce(true);
    auth.mockResolvedValueOnce({ user: { email: 'admin@example.com' }, authSessionId: 'sid-1' });
    expect(((await requireAdmin()) as NextResponse).status).toBe(401);

    auth.mockResolvedValueOnce({ user: { email: 'admin@example.com' }, authSessionId: 'sid-1' });
    expect(await requireAdmin()).toMatchObject({ email: 'admin@example.com' });
  });
});
