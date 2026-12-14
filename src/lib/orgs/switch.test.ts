import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// switchActiveOrg and listMyOrgs against a fake db. Selects answer from a queue
// in call order; updates are recorded.

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const THIRD_ORG = '00000000-0000-0000-0000-0000000000c3';

let selects: unknown[][] = [];
const updates: Record<string, unknown>[] = [];
vi.mock('@/lib/db', () => {
  const result = () => {
    const rows = selects.shift() ?? [];
    const done = Object.assign(Promise.resolve(rows), { limit: async () => rows, orderBy: async () => rows });
    return done;
  };
  const chain = { from: () => chain, innerJoin: () => chain, where: () => result() };
  return {
    db: {
      select: () => chain,
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            updates.push(values);
          },
        }),
      }),
    },
  };
});

vi.mock('@/lib/admin', () => ({ getOrgAccess: vi.fn(async () => ({ role: 'admin', disabled: false })) }));
class NoOrgError extends Error {}
vi.mock('./context', () => ({ resolveOrgId: vi.fn(async () => SINGLE_ORG_ID), NoOrgError }));
const isDeploymentMemberEmail = vi.fn(async (_email: string) => true);
vi.mock('./membership', () => ({ isDeploymentMemberEmail }));
vi.mock('@/lib/org-config/get-branding', () => ({ getBranding: vi.fn(async () => ({ companyName: 'Example Co' })) }));

const { listMyOrgs, switchActiveOrg } = await import('./switch');
const { resolveOrgId } = await import('./context');
const { getBranding } = await import('@/lib/org-config/get-branding');

const USER = { id: 'p-1', email: 'me@example.com' };

beforeEach(() => {
  selects = [];
  updates.length = 0;
  vi.stubEnv('MULTI_TENANT', 'true');
  isDeploymentMemberEmail.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('switchActiveOrg', () => {
  it('refuses, writing nothing, when not multi-tenant', async () => {
    vi.stubEnv('MULTI_TENANT', '');
    selects = [[{ id: 'm-1' }]];
    expect(await switchActiveOrg(USER, OTHER_ORG)).toBe(false);
    expect(await switchActiveOrg(USER, SINGLE_ORG_ID)).toBe(false);
    expect(updates).toEqual([]);
  });

  it('refuses a non-member, an unknown or an inactive org (the lookup finds no active membership)', async () => {
    selects = [[]];
    expect(await switchActiveOrg(USER, OTHER_ORG)).toBe(false);
    expect(updates).toEqual([]);
  });

  it("writes null for the deployment's own org, without a membership lookup", async () => {
    selects = [[]];
    expect(await switchActiveOrg(USER, SINGLE_ORG_ID)).toBe(true);
    expect(updates).toEqual([expect.objectContaining({ activeOrgId: null })]);
    expect(selects).toHaveLength(1);
  });

  it("refuses the deployment's own org to an account its sign-in policy doesn't admit", async () => {
    isDeploymentMemberEmail.mockResolvedValue(false);
    expect(await switchActiveOrg(USER, SINGLE_ORG_ID)).toBe(false);
    expect(updates).toEqual([]);
    expect(isDeploymentMemberEmail).toHaveBeenCalledWith(USER.email);
  });

  it('writes the id of an active org the user is a member of', async () => {
    selects = [[{ id: 'm-1' }]];
    expect(await switchActiveOrg(USER, OTHER_ORG)).toBe(true);
    expect(updates).toEqual([expect.objectContaining({ activeOrgId: OTHER_ORG })]);
  });
});

describe('listMyOrgs', () => {
  it("lists the deployment's org and the user's active memberships by name, marking the active one", async () => {
    vi.mocked(resolveOrgId).mockResolvedValueOnce(OTHER_ORG);
    selects = [
      [{ id: SINGLE_ORG_ID, slug: 'example', name: 'Example Co' }],
      [
        { id: OTHER_ORG, slug: 'acme', name: 'Acme', role: 'member' },
        { id: THIRD_ORG, slug: 'zeta', name: 'Zeta', role: 'owner' },
      ],
    ];
    expect(await listMyOrgs(USER)).toEqual({
      orgs: [
        { id: OTHER_ORG, slug: 'acme', name: 'Acme', role: 'member', active: true },
        { id: SINGLE_ORG_ID, slug: 'example', name: 'Example Co', role: 'admin', active: false },
        { id: THIRD_ORG, slug: 'zeta', name: 'Zeta', role: 'owner', active: false },
      ],
      activeOrgId: OTHER_ORG,
    });
  });

  it("names the deployment's org after the company in its org config, not its seeded row", async () => {
    selects = [[{ id: SINGLE_ORG_ID, slug: 'default', name: 'Default organization' }], []];
    const { orgs } = await listMyOrgs(USER);
    expect(orgs).toEqual([expect.objectContaining({ id: SINGLE_ORG_ID, slug: 'default', name: 'Example Co' })]);
    expect(getBranding).toHaveBeenCalledWith(SINGLE_ORG_ID);
  });

  it("keeps the row's name for the deployment's org when the org config names no company", async () => {
    vi.mocked(getBranding).mockResolvedValueOnce({ companyName: null } as Awaited<ReturnType<typeof getBranding>>);
    selects = [[{ id: SINGLE_ORG_ID, slug: 'default', name: 'Default organization' }], []];
    const { orgs } = await listMyOrgs(USER);
    expect(orgs).toEqual([expect.objectContaining({ id: SINGLE_ORG_ID, name: 'Default organization' })]);
  });

  it('resolves the active org once and returns it even when no listed org holds it', async () => {
    vi.mocked(resolveOrgId).mockClear();
    vi.mocked(resolveOrgId).mockResolvedValueOnce(OTHER_ORG);
    selects = [[], []];
    expect(await listMyOrgs(USER)).toEqual({ orgs: [], activeOrgId: OTHER_ORG });
    expect(resolveOrgId).toHaveBeenCalledTimes(1);
  });

  it("lists neither the deployment's org nor an active one for an account in no org", async () => {
    isDeploymentMemberEmail.mockResolvedValue(false);
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError());
    // Only the memberships query runs.
    selects = [[]];
    expect(await listMyOrgs(USER)).toEqual({ orgs: [], activeOrgId: null });
    expect(selects).toHaveLength(0);
  });

  it('lists only their own orgs for an account outside the deployment policy', async () => {
    isDeploymentMemberEmail.mockResolvedValue(false);
    vi.mocked(resolveOrgId).mockResolvedValueOnce(OTHER_ORG);
    selects = [[{ id: OTHER_ORG, slug: 'acme', name: 'Acme', role: 'owner' }]];
    expect(await listMyOrgs(USER)).toEqual({
      orgs: [{ id: OTHER_ORG, slug: 'acme', name: 'Acme', role: 'owner', active: true }],
      activeOrgId: OTHER_ORG,
    });
  });

  it('passes other errors from resolveOrgId on', async () => {
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new Error('db down'));
    selects = [[], []];
    await expect(listMyOrgs(USER)).rejects.toThrow('db down');
  });
});
