import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * streamAccessHolds: what a fresh request would get, asked again
 * while a stream lives. resolveOrgId, the access cache, membership and the
 * sign-in settings are mocked; each case takes away one thing a fresh request
 * checks. Single-tenant (MULTI_TENANT unset) unless a case says otherwise.
 */

vi.mock('./context', () => ({ resolveOrgId: vi.fn() }));
vi.mock('@/lib/admin', () => ({ getAccount: vi.fn(), getOrgAccess: vi.fn(), isAdmin: vi.fn() }));
vi.mock('./membership', () => ({ isOrgMemberEmail: vi.fn() }));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: vi.fn() }));
vi.mock('@/lib/auth/setup', () => ({ getFirstRunOwners: vi.fn() }));
vi.mock('@/lib/impersonation-stop', () => ({ impersonationStopped: vi.fn() }));
vi.mock('@/lib/auth/revoked-tokens', () => ({ sessionSignedOut: vi.fn() }));

const { streamAccessHolds } = await import('./stream-access');
const { resolveOrgId } = await import('./context');
const { getAccount, getOrgAccess, isAdmin } = await import('@/lib/admin');
const { isOrgMemberEmail } = await import('./membership');
const { getAuthSettings } = await import('@/lib/auth/config');
const { getFirstRunOwners } = await import('@/lib/auth/setup');
const { SIGN_IN_ORG_ID } = await import('@/lib/auth/sign-in-org');
const { impersonationStopped } = await import('@/lib/impersonation-stop');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

type AuthSettings = Awaited<ReturnType<typeof getAuthSettings>>;
function signInPolicy(policy: Partial<AuthSettings>): void {
  vi.mocked(getAuthSettings).mockResolvedValue({ source: 'org-config', allowedEmailDomains: [], allowedEmails: [], ...policy } as AuthSettings);
}

const ORG = 'org-acme';
const NOW = 1_000_000_000_000;
const member = { id: 'p-bob', email: 'bob@acme.com', authSessionId: 'sid-bob' };
const impersonating = {
  id: 'p-bob',
  email: 'bob@acme.com',
  realEmail: 'Admin@acme.com',
  realUserId: 'p-admin',
  actingOrgId: ORG,
  impersonationToken: { sid: 'sid-1', target: 'Bob@acme.com', actor: 'admin@acme.com', orgId: ORG, startId: 'start-1', exp: NOW / 1000 + 60 },
  authSessionId: 'sid-1',
};
const support = {
  id: 'p-bob',
  email: 'bob@acme.com',
  realEmail: 'ops@example.com',
  realUserId: 'p-ops',
  actingOrgId: ORG,
  supportSessionId: 's-1',
  authSessionId: 'sid-ops',
};

// profile ids by email, as the access cache would answer
let accounts: Record<string, { profileId: string; disabled: boolean } | null>;
// roles in ORG by email; anyone else with an account is a member
let roles: Record<string, 'owner' | 'admin' | 'member'>;

beforeEach(() => {
  accounts = {
    'bob@acme.com': { profileId: 'p-bob', disabled: false },
    'admin@acme.com': { profileId: 'p-admin', disabled: false },
    'ops@example.com': { profileId: 'p-ops', disabled: false },
  };
  vi.mocked(resolveOrgId).mockReset().mockResolvedValue(ORG);
  vi.mocked(getAccount)
    .mockReset()
    .mockImplementation(async (email: string) => {
      const a = accounts[email.toLowerCase()];
      return a ? { role: 'member', ...a } : null;
    });
  roles = { 'admin@acme.com': 'admin' };
  vi.mocked(getOrgAccess)
    .mockReset()
    .mockImplementation(async (email: string) => {
      const a = accounts[email.toLowerCase()];
      return a ? { role: roles[email.toLowerCase()] ?? 'member', ...a } : null;
    });
  vi.mocked(isAdmin).mockReset().mockResolvedValue(true);
  vi.mocked(isOrgMemberEmail).mockReset().mockResolvedValue(true);
  vi.mocked(getAuthSettings).mockReset();
  signInPolicy({ allowedEmailDomains: ['acme.com', 'example.com'] });
  vi.mocked(getFirstRunOwners).mockReset().mockResolvedValue([]);
  vi.mocked(impersonationStopped).mockReset().mockResolvedValue(false);
  vi.mocked(sessionSignedOut).mockReset().mockResolvedValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('streamAccessHolds', () => {
  it('holds for a member still in the org, with an active account', async () => {
    expect(await streamAccessHolds(member, ORG, NOW)).toBe(true);
    expect(resolveOrgId).toHaveBeenCalledWith(member);
    expect(impersonationStopped).not.toHaveBeenCalled();
  });

  it('ends once resolveOrgId answers another org (left, switched, suspended)', async () => {
    vi.mocked(resolveOrgId).mockResolvedValue('org-other');
    expect(await streamAccessHolds(member, ORG, NOW)).toBe(false);
  });

  it('ends once the account is disabled (single-tenant removal disables it)', async () => {
    accounts['bob@acme.com'] = { profileId: 'p-bob', disabled: true };
    expect(await streamAccessHolds(member, ORG, NOW)).toBe(false);
  });

  it('ends once the account is deleted, or its email belongs to another profile', async () => {
    accounts['bob@acme.com'] = null;
    expect(await streamAccessHolds(member, ORG, NOW)).toBe(false);
    accounts['bob@acme.com'] = { profileId: 'p-bob-again', disabled: false };
    expect(await streamAccessHolds(member, ORG, NOW)).toBe(false);
  });

  it('asks again, uncached, when the cache still holds a miss', async () => {
    vi.mocked(getAccount).mockResolvedValueOnce(null);
    expect(await streamAccessHolds(member, ORG, NOW)).toBe(true);
    expect(getAccount).toHaveBeenLastCalledWith('bob@acme.com', { fresh: true });
  });

  it('throws when a check fails, so the caller ends the stream', async () => {
    vi.mocked(getAccount).mockRejectedValue(new Error('db down'));
    await expect(streamAccessHolds(member, ORG, NOW)).rejects.toThrow('db down');
  });

  describe('signing out', () => {
    it('ends once the session it signed in with signs out in another tab', async () => {
      const signedIn = { ...member, authSessionId: 'sid-1' };
      expect(await streamAccessHolds(signedIn, ORG, NOW)).toBe(true);
      vi.mocked(sessionSignedOut).mockImplementation(async (sid) => sid === 'sid-1');
      expect(await streamAccessHolds(signedIn, ORG, NOW)).toBe(false);
      expect(sessionSignedOut).toHaveBeenLastCalledWith('sid-1');
      // The same account signed in on another device holds.
      expect(await streamAccessHolds({ ...member, authSessionId: 'sid-2' }, ORG, NOW)).toBe(true);
    });

    it("ends an admin's impersonation and support streams too: the admin's session signed out", async () => {
      vi.mocked(sessionSignedOut).mockResolvedValue(true);
      expect(await streamAccessHolds({ ...impersonating, authSessionId: 'sid-admin' }, ORG, NOW)).toBe(false);
      expect(await streamAccessHolds({ ...support, authSessionId: 'sid-ops' }, ORG, NOW)).toBe(false);
    });

    // getAuthenticatedUser only builds one from a session with a sid
    // (signedInSession); one without could never be signed out.
    it.each([
      ['a member', member],
      ['an impersonating admin', impersonating],
      ['a support session', support],
    ])('ends for %s without a sid, without asking the DB', async (_who, user) => {
      expect(await streamAccessHolds({ ...user, authSessionId: undefined }, ORG, NOW)).toBe(false);
      expect(await streamAccessHolds({ ...user, authSessionId: '' }, ORG, NOW)).toBe(false);
      expect(sessionSignedOut).not.toHaveBeenCalled();
      expect(resolveOrgId).not.toHaveBeenCalled();
    });

    it('throws when the sign-out check fails, so the caller ends the stream', async () => {
      vi.mocked(sessionSignedOut).mockRejectedValue(new Error('db down'));
      await expect(streamAccessHolds({ ...member, authSessionId: 'sid-1' }, ORG, NOW)).rejects.toThrow('db down');
    });
  });

  describe('the sign-in policy, single-tenant (what the jwt callback rechecks)', () => {
    it('ends once the email no longer passes it (its domain removed)', async () => {
      signInPolicy({ allowedEmailDomains: ['example.com'] });
      expect(await streamAccessHolds(member, ORG, NOW)).toBe(false);
      expect(getAuthSettings).toHaveBeenCalledWith(SIGN_IN_ORG_ID);
    });

    it('holds for an address the policy lists by itself', async () => {
      signInPolicy({ allowedEmails: ['bob@acme.com'] });
      expect(await streamAccessHolds(member, ORG, NOW)).toBe(true);
    });

    it("checks the signed-in admin's email when impersonating, and the target's too", async () => {
      signInPolicy({ allowedEmails: ['admin@acme.com', 'bob@acme.com'] });
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(true);
      signInPolicy({ allowedEmails: ['bob@acme.com'] });
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(false);
      // The target's address dropped after the start, as POST would now refuse it.
      signInPolicy({ allowedEmails: ['admin@acme.com'] });
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(false);
    });

    it("ends an impersonation once the target's domain is dropped, the admin's kept", async () => {
      signInPolicy({ allowedEmailDomains: ['example.com'], allowedEmails: ['admin@acme.com'] });
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(false);
      expect(impersonationStopped).not.toHaveBeenCalled();
    });

    it("doesn't ask about an impersonation target multi-tenant either", async () => {
      vi.stubEnv('MULTI_TENANT', 'true');
      signInPolicy({});
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(true);
      expect(getAuthSettings).not.toHaveBeenCalled();
    });

    it('re-reads the owners of a first-run install before ending it, as the jwt callback does', async () => {
      signInPolicy({ source: 'first-run' });
      vi.mocked(getFirstRunOwners).mockResolvedValue(['bob@acme.com']);
      expect(await streamAccessHolds(member, ORG, NOW)).toBe(true);
      vi.mocked(getFirstRunOwners).mockResolvedValue([]);
      expect(await streamAccessHolds(member, ORG, NOW)).toBe(false);
    });

    it('throws when the policy cannot be read', async () => {
      vi.mocked(getAuthSettings).mockRejectedValue(new Error('Sign-in settings unavailable'));
      await expect(streamAccessHolds(member, ORG, NOW)).rejects.toThrow('Sign-in settings unavailable');
    });

    it('is not checked multi-tenant, where any account keeps its session', async () => {
      vi.stubEnv('MULTI_TENANT', 'true');
      signInPolicy({});
      expect(await streamAccessHolds(member, ORG, NOW)).toBe(true);
      expect(getAuthSettings).not.toHaveBeenCalled();
    });
  });

  describe("an org admin's impersonation", () => {
    it('holds while getAuthenticatedUser would still honour it', async () => {
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(true);
      expect(resolveOrgId).toHaveBeenCalledWith({ id: 'p-admin' });
      expect(isAdmin).toHaveBeenCalledWith('Admin@acme.com', ORG);
      expect(isOrgMemberEmail).toHaveBeenCalledWith('Bob@acme.com', ORG);
      expect(getAccount).toHaveBeenCalledWith('Bob@acme.com');
      expect(impersonationStopped).toHaveBeenCalledWith(impersonating.impersonationToken);
      // The admin's account, not the target's: the session is theirs.
      expect(getAccount).toHaveBeenCalledWith('Admin@acme.com');
      // Both roles in the stream's org.
      expect(getOrgAccess).toHaveBeenCalledWith('Admin@acme.com', ORG);
      expect(getOrgAccess).toHaveBeenCalledWith('Bob@acme.com', ORG);
      // Last, so the request's org scope ends on the stream's org.
      expect(vi.mocked(resolveOrgId).mock.lastCall).toEqual([impersonating]);
    });

    it.each([
      ['the token expired', () => (impersonating.impersonationToken.exp = NOW / 1000)],
      ['the admin is no longer an admin of the org', () => vi.mocked(isAdmin).mockResolvedValue(false)],
      ['its target left the org', () => vi.mocked(isOrgMemberEmail).mockResolvedValue(false)],
      // Single-tenant the target is always a member; removal disables them.
      ['its target was disabled (removed, single-tenant)', () => (accounts['bob@acme.com'] = { profileId: 'p-bob', disabled: true })],
      // As getAuthenticatedUser refuses one with no account.
      ['its target no longer has an account (deleted)', () => (accounts['bob@acme.com'] = null)],
      ['the admin switched to another org', () => vi.mocked(resolveOrgId).mockImplementation(async (u) => (u.id === 'p-admin' ? 'org-other' : ORG))],
      ["the admin's account was disabled", () => (accounts['admin@acme.com'] = { profileId: 'p-admin', disabled: true })],
      // Exit, or a switch to another target, in another tab.
      ['it was stopped (its stop row names its start)', () => vi.mocked(impersonationStopped).mockResolvedValue(true)],
      // Never a role above the admin's own.
      ['its target was promoted above the admin', () => (roles['bob@acme.com'] = 'owner')],
    ])('ends once %s', async (_case, revoke) => {
      const exp = impersonating.impersonationToken.exp;
      revoke();
      try {
        expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(false);
      } finally {
        impersonating.impersonationToken.exp = exp;
      }
    });

    it('holds for an owner impersonating an owner, and ends once that owner is demoted to admin', async () => {
      roles['admin@acme.com'] = 'owner';
      roles['bob@acme.com'] = 'owner';
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(true);
      roles['admin@acme.com'] = 'admin';
      expect(await streamAccessHolds(impersonating, ORG, NOW)).toBe(false);
    });

    it("throws when its stop can't be looked up, so the caller ends the stream", async () => {
      vi.mocked(impersonationStopped).mockRejectedValue(new Error('db down'));
      await expect(streamAccessHolds(impersonating, ORG, NOW)).rejects.toThrow('db down');
    });

    it('fails closed without a token, or with one from another org', async () => {
      expect(await streamAccessHolds({ ...impersonating, impersonationToken: undefined }, ORG, NOW)).toBe(false);
      const otherOrg = { ...impersonating.impersonationToken, orgId: 'org-other' };
      expect(await streamAccessHolds({ ...impersonating, impersonationToken: otherOrg }, ORG, NOW)).toBe(false);
    });
  });

  describe('a support session', () => {
    it('is left to resolveOrgId, which re-verifies the session', async () => {
      expect(await streamAccessHolds(support, ORG, NOW)).toBe(true);
      expect(resolveOrgId).toHaveBeenCalledTimes(1);
      expect(isAdmin).not.toHaveBeenCalled();
      expect(impersonationStopped).not.toHaveBeenCalled();
      vi.mocked(resolveOrgId).mockRejectedValue(new Error('no org'));
      await expect(streamAccessHolds(support, ORG, NOW)).rejects.toThrow('no org');
    });

    it("ends once the platform admin's own account is disabled", async () => {
      accounts['ops@example.com'] = { profileId: 'p-ops', disabled: true };
      expect(await streamAccessHolds(support, ORG, NOW)).toBe(false);
    });
  });
});
