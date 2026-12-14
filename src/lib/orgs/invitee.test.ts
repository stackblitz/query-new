import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { queries } from '@/test-utils/query-recorder';

/**
 * Who an invite by email reaches: one rule for chat and workflow
 * invites, and "no account" / "not a member" doing the same work. The DB is
 * the query recorder, so the tests compare the queries each answer runs.
 */

vi.mock('@/lib/db', async () => ({ db: (await import('@/test-utils/query-recorder')).recordingDb }));
const getAuthSettings = vi.hoisted(() =>
  vi.fn(async (_orgId: string) => ({ source: 'org-config', allowedEmailDomains: ['acme.com'], allowedEmails: ['owner@gmail.com'] })),
);
vi.mock('@/lib/auth/config', () => ({ getAuthSettings }));
const ensureProfile = vi.hoisted(() => vi.fn(async ({ email }: { email: string }) => ({ id: `new:${email}`, email })));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile }));

const { findOrgMemberByEmail, resolveInvitee } = await import('./invitee');

const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PROFILE_ID = '77777777-7777-4777-8777-777777777777';

/** The queries `run` makes, with `email` masked out of the params. */
async function work(run: () => Promise<unknown>, email: string) {
  queries.reset();
  getAuthSettings.mockClear();
  const result = await run();
  return {
    result,
    queries: queries.recorded.map((q) => ({ shape: q.shape, params: q.params.map((p) => (p === email ? '<email>' : p)) })),
    policyReads: getAuthSettings.mock.calls.length,
  };
}

beforeEach(() => {
  queries.reset();
  ensureProfile.mockClear();
  getAuthSettings.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('findOrgMemberByEmail', () => {
  it("another org: one membership-by-email query, the same for no account and an account elsewhere", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    // The DB answers no rows both times: an address with no account, and an
    // account that is only in another org, are the same query with no match.
    const noAccount = await work(() => findOrgMemberByEmail('nobody@gmail.com', OTHER_ORG), 'nobody@gmail.com');
    const elsewhere = await work(() => findOrgMemberByEmail('Elsewhere@Gmail.com ', OTHER_ORG), 'elsewhere@gmail.com');

    expect(noAccount.result).toBeNull();
    expect(elsewhere.result).toBeNull();
    expect(noAccount.queries).toHaveLength(1);
    expect(noAccount.queries[0].shape).toContain('innerJoin(profiles');
    expect(noAccount.queries[0].params).toEqual([OTHER_ORG, '<email>']);
    expect(elsewhere).toEqual(noAccount);

    queries.queue([{ id: PROFILE_ID }]);
    expect(await findOrgMemberByEmail('member@gmail.com', OTHER_ORG)).toEqual({ id: PROFILE_ID });
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it("the deployment's org, multi-tenant: the policy read and the account lookup run for every address", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const noAccount = await work(() => findOrgMemberByEmail('nobody@gmail.com', SINGLE_ORG_ID), 'nobody@gmail.com');
    const notAdmitted = await work(() => {
      queries.queue([{ id: PROFILE_ID }]);
      return findOrgMemberByEmail('stranger@gmail.com', SINGLE_ORG_ID);
    }, 'stranger@gmail.com');

    expect(noAccount.result).toBeNull();
    expect(notAdmitted.result).toBeNull();
    expect(noAccount.policyReads).toBe(1);
    expect(noAccount.queries).toHaveLength(1);
    expect(notAdmitted).toEqual({ ...noAccount, result: null });

    queries.queue([{ id: PROFILE_ID }]);
    expect(await findOrgMemberByEmail('bob@acme.com', SINGLE_ORG_ID)).toEqual({ id: PROFILE_ID });
    expect(ensureProfile).not.toHaveBeenCalled();
  });
});

describe('resolveInvitee', () => {
  it("another org: only its existing members, never creating a profile", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await resolveInvitee('nobody@gmail.com', OTHER_ORG)).toBeNull();
    queries.queue([{ id: PROFILE_ID }]);
    expect(await resolveInvitee('member@gmail.com', OTHER_ORG)).toEqual({ id: PROFILE_ID });
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it("the deployment's org, multi-tenant: creates the profile for an address its sign-in policy admits", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await resolveInvitee('New@Acme.com', SINGLE_ORG_ID)).toEqual({ id: 'new:new@acme.com', email: 'new@acme.com' });
    expect(await resolveInvitee('owner@gmail.com', SINGLE_ORG_ID)).toEqual({ id: 'new:owner@gmail.com', email: 'owner@gmail.com' });
    expect(ensureProfile).toHaveBeenCalledTimes(2);
  });

  it("the deployment's org, multi-tenant: refuses any other address on the policy alone, with no lookup", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const refused = await work(() => resolveInvitee('stranger@gmail.com', SINGLE_ORG_ID), 'stranger@gmail.com');
    expect(refused.result).toBeNull();
    expect(refused.queries).toEqual([]);
    expect(refused.policyReads).toBe(1);
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it('single-tenant: an address its sign-in policy admits, created if needed', async () => {
    expect(await resolveInvitee('New@Acme.com', SINGLE_ORG_ID)).toEqual({ id: 'new:new@acme.com', email: 'new@acme.com' });
    expect(await resolveInvitee('owner@gmail.com', SINGLE_ORG_ID)).toEqual({ id: 'new:owner@gmail.com', email: 'owner@gmail.com' });
    expect(getAuthSettings).toHaveBeenCalledWith(SINGLE_ORG_ID);
  });

  it('single-tenant: refuses any other address with the domain message, creating no profile', async () => {
    const refused = await work(() => resolveInvitee('stranger@gmail.com', SINGLE_ORG_ID), 'stranger@gmail.com');
    expect(refused.result).toEqual({ refused: 'Only @acme.com email addresses are allowed' });
    expect(refused.queries).toEqual([]);
    expect(ensureProfile).not.toHaveBeenCalled();
  });
});
