import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

// Who is a platform admin: PLATFORM_ADMIN_EMAILS only, by the real
// session email, and a 404 for everyone else.

const auth = vi.hoisted(() => vi.fn(async (): Promise<{ user?: { email?: string }; authSessionId?: string } | null> => null));
vi.mock('@/auth', () => ({ auth }));

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));

const { isPlatformAdmin, platformAdminEmails, requirePlatformAdmin, sessionPlatformAdmin } = await import('./admins');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

beforeEach(() => {
  auth.mockReset().mockResolvedValue(null);
  vi.mocked(sessionSignedOut).mockReset().mockResolvedValue(false);
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ' Ops@Example.com , ,second@example.com,not-an-email ');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('platformAdminEmails', () => {
  it('normalizes the list and drops blanks and non-emails', () => {
    expect([...platformAdminEmails()]).toEqual(['ops@example.com', 'second@example.com']);
  });

  it('is empty when unset', () => {
    expect(platformAdminEmails({}).size).toBe(0);
    expect(isPlatformAdmin('ops@example.com', {})).toBe(false);
  });
});

describe('isPlatformAdmin', () => {
  it('matches a listed email in any case and spacing, and nothing else', () => {
    expect(isPlatformAdmin(' OPS@example.com')).toBe(true);
    expect(isPlatformAdmin('ops@example.co')).toBe(false);
    expect(isPlatformAdmin('not-an-email')).toBe(false);
    expect(isPlatformAdmin(null)).toBe(false);
    expect(isPlatformAdmin('')).toBe(false);
  });
});

describe('requirePlatformAdmin', () => {
  it('answers 404 signed out, and for a signed-in user who is not listed', async () => {
    const out = await requirePlatformAdmin();
    expect(out).toBeInstanceOf(NextResponse);
    expect((out as NextResponse).status).toBe(404);

    auth.mockResolvedValue({ user: { email: 'owner@acme.com' }, authSessionId: 'sid-1' });
    expect(((await requirePlatformAdmin()) as NextResponse).status).toBe(404);
  });

  it("returns a listed admin's normalized email", async () => {
    auth.mockResolvedValue({ user: { email: 'Second@Example.com' }, authSessionId: 'sid-1' });
    expect(await requirePlatformAdmin()).toEqual({ email: 'second@example.com', authSessionId: 'sid-1' });
    expect(await sessionPlatformAdmin()).toBe('second@example.com');
  });

  it("answers 404 for a copy of a signed-out admin's cookie, and when the sign-out can't be checked", async () => {
    auth.mockResolvedValue({ user: { email: 'ops@example.com' }, authSessionId: 'sid-1' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(((await requirePlatformAdmin()) as NextResponse).status).toBe(404);
    expect(sessionSignedOut).toHaveBeenLastCalledWith('sid-1');
    log.mockRestore();

    vi.mocked(sessionSignedOut).mockResolvedValueOnce(true);
    expect(await sessionPlatformAdmin()).toBeNull();

    // With the sign-in it came with, which a support session is bound to.
    expect(await requirePlatformAdmin()).toEqual({ email: 'ops@example.com', authSessionId: 'sid-1' });
  });

  it('reads the env per call, so removing someone applies at once', async () => {
    auth.mockResolvedValue({ user: { email: 'ops@example.com' }, authSessionId: 'sid-1' });
    expect(await sessionPlatformAdmin()).toBe('ops@example.com');
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'second@example.com');
    expect(await sessionPlatformAdmin()).toBeNull();
  });
});
