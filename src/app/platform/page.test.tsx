import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// /platform: the plain 404 for anyone but a platform admin, before
// any cross-org read.

const auth = vi.hoisted(() => vi.fn(async (): Promise<{ user?: { email?: string }; authSessionId?: string } | null> => null));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth }));
const notFound = vi.hoisted(() => vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
}));
vi.mock('next/navigation', () => ({ notFound }));
const listPlatformOrgs = vi.hoisted(() => vi.fn(async () => ({ orgs: [], truncated: false })));
vi.mock('@/lib/platform/orgs', () => ({ listPlatformOrgs, PLATFORM_ORG_LIST_LIMIT: 200 }));
vi.mock('@/lib/platform/limits', () => ({ LIMIT_KEYS: ['maxConcurrentRuns'] }));
vi.mock('@/components/layout/AppShell', () => ({ AppShell: ({ children }: { children: unknown }) => children }));
vi.mock('@/components/layout/BackLink', () => ({ BackLink: () => null }));
vi.mock('@/components/platform/PlatformConsole', () => ({ PlatformConsole: () => null }));

const { default: PlatformPage } = await import('./page');

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@example.com');
  auth.mockReset().mockResolvedValue(null);
  listPlatformOrgs.mockClear();
  notFound.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('/platform', () => {
  it('is not found signed out, or for an org owner who is not a platform admin', async () => {
    await expect(PlatformPage()).rejects.toThrow('NEXT_NOT_FOUND');
    auth.mockResolvedValue({ user: { email: 'owner@acme.com' }, authSessionId: 'sid-1' });
    await expect(PlatformPage()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(listPlatformOrgs).not.toHaveBeenCalled();
  });

  it('lists the orgs for a platform admin', async () => {
    auth.mockResolvedValue({ user: { email: 'OPS@example.com' }, authSessionId: 'sid-1' });
    await PlatformPage();
    expect(listPlatformOrgs).toHaveBeenCalled();
    expect(notFound).not.toHaveBeenCalled();
  });
});
