import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiTokens, profiles, SINGLE_ORG_ID } from '@/lib/db/schema';

const lookups: unknown[] = [];
let memberRows: unknown[] = [];
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => {
          lookups.push(cond);
          return { limit: async () => memberRows };
        },
      }),
    }),
  },
}));
const getAuthSettings = vi.fn(async (_orgId?: string) => ({ source: 'org-config', allowedEmailDomains: ['acme.com'], allowedEmails: ['owner@gmail.com'] }));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings }));

const { deploymentMemberCondition, isDeploymentMember, isDeploymentMemberEmail, isOrgMember, isOrgMemberEmail, orgMemberCondition } = await import('./membership');

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

beforeEach(() => {
  lookups.length = 0;
  memberRows = [];
  getAuthSettings.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isOrgMember', () => {
  it("holds every profile in the deployment's own org, without a lookup, single-tenant", async () => {
    expect(await isOrgMember('p-1', SINGLE_ORG_ID)).toBe(true);
    expect(await isOrgMemberEmail('a@gmail.com', SINGLE_ORG_ID)).toBe(true);
    expect(await isDeploymentMemberEmail('a@gmail.com')).toBe(true);
    expect(lookups).toHaveLength(0);
    expect(getAuthSettings).not.toHaveBeenCalled();
  });

  it("multi-tenant, holds in the deployment's org only what its sign-in policy admits", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await isDeploymentMemberEmail('Bob@Acme.com')).toBe(true);
    expect(await isDeploymentMemberEmail('owner@gmail.com')).toBe(true);
    expect(await isDeploymentMemberEmail('stranger@gmail.com')).toBe(false);
    expect(await isOrgMemberEmail('stranger@gmail.com', SINGLE_ORG_ID)).toBe(false);
    expect(getAuthSettings).toHaveBeenCalledWith(SINGLE_ORG_ID);

    memberRows = [{ email: 'stranger@gmail.com' }];
    expect(await isOrgMember('p-1', SINGLE_ORG_ID)).toBe(false);
    memberRows = [{ email: 'bob@acme.com' }];
    expect(await isOrgMember('p-1', SINGLE_ORG_ID)).toBe(true);
    memberRows = [];
    expect(await isOrgMember('p-missing', SINGLE_ORG_ID)).toBe(false);
  });

  it("reads another org's memberships", async () => {
    expect(await isOrgMember('p-1', OTHER_ORG)).toBe(false);
    memberRows = [{ id: 'm-1' }];
    expect(await isOrgMember('p-1', OTHER_ORG)).toBe(true);
    expect(lookups).toHaveLength(2);
  });
});

describe('isDeploymentMember', () => {
  it('single-tenant, holds every profile without reading the policy', async () => {
    expect(await isDeploymentMember({ email: 'a@gmail.com', role: 'member' })).toBe(true);
    expect(getAuthSettings).not.toHaveBeenCalled();
  });

  it('multi-tenant first-run, holds an owner the active-owner policy left out (disabled), and nobody else it leaves out', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    getAuthSettings.mockResolvedValue({ source: 'first-run', allowedEmailDomains: [], allowedEmails: ['boss@x.com'] });
    try {
      expect(await isDeploymentMember({ email: 'boss@x.com', role: 'owner' })).toBe(true);
      expect(await isDeploymentMember({ email: 'ex@x.com', role: 'owner' })).toBe(true);
      expect(await isDeploymentMember({ email: 'stranger@gmail.com', role: 'member' })).toBe(false);
      expect(await isDeploymentMemberEmail('ex@x.com')).toBe(false);
    } finally {
      getAuthSettings.mockReset();
      getAuthSettings.mockImplementation(async () => ({ source: 'org-config', allowedEmailDomains: ['acme.com'], allowedEmails: ['owner@gmail.com'] }));
    }
  });

  it('multi-tenant with a stored config, holds only what its policy admits, owners included', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await isDeploymentMember({ email: 'bob@acme.com', role: 'member' })).toBe(true);
    expect(await isDeploymentMember({ email: 'ex@gmail.com', role: 'owner' })).toBe(false);
  });
});

describe('orgMemberCondition', () => {
  it("single-tenant, passes the deployment's own org, else needs a membership in the row's org", async () => {
    const { sql, params } = new PgDialect().sqlToQuery(await orgMemberCondition(apiTokens.userId, apiTokens.orgId));
    expect(sql).toBe(
      '("app"."api_tokens"."org_id" = $1 or exists (select 1 from "app"."org_memberships" where "app"."org_memberships"."org_id" = "app"."api_tokens"."org_id" and "app"."org_memberships"."profile_id" = "app"."api_tokens"."user_id"))',
    );
    expect(params).toEqual([SINGLE_ORG_ID]);
    expect(getAuthSettings).not.toHaveBeenCalled();
  });

  it("multi-tenant, passes the deployment's own org only for a profile its sign-in policy admits", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const { sql, params } = new PgDialect().sqlToQuery(await orgMemberCondition(apiTokens.userId, apiTokens.orgId));
    expect(sql).toBe(
      '(("app"."api_tokens"."org_id" = $1 and exists (select 1 from "app"."profiles" "member_profile" where "member_profile"."id" = "app"."api_tokens"."user_id" and coalesce(((strpos(lower("member_profile"."email"), \'@\') > 1 and lower("member_profile"."email") not like \'%@%@%\' and split_part(lower("member_profile"."email"), \'@\', 1) !~ \'[[:space:]]\' and split_part(lower("member_profile"."email"), \'@\', 2) in ($2)) or lower("member_profile"."email") in ($3)), false))) or exists (select 1 from "app"."org_memberships" where "app"."org_memberships"."org_id" = "app"."api_tokens"."org_id" and "app"."org_memberships"."profile_id" = "app"."api_tokens"."user_id"))',
    );
    expect(params).toEqual([SINGLE_ORG_ID, 'acme.com', 'owner@gmail.com']);
    expect(getAuthSettings).toHaveBeenCalledWith(SINGLE_ORG_ID);
  });
});

describe('orgMemberCondition when the policy cannot be read', () => {
  it('multi-tenant, rejects, so a caller can tell an outage from "not a member"', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    getAuthSettings.mockRejectedValueOnce(new Error('settings unavailable'));
    await expect(orgMemberCondition(apiTokens.userId, apiTokens.orgId)).rejects.toThrow('settings unavailable');
  });
});

describe('deploymentMemberCondition', () => {
  const render = async () => new PgDialect().sqlToQuery(await deploymentMemberCondition(profiles.email, profiles.role));

  it('single-tenant, is true without reading the policy', async () => {
    expect((await render()).sql).toBe('true');
    expect(getAuthSettings).not.toHaveBeenCalled();
  });

  it('multi-tenant first-run, also admits owners, as isDeploymentMember does', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    getAuthSettings.mockResolvedValueOnce({ source: 'first-run', allowedEmailDomains: [], allowedEmails: ['boss@x.com'] });
    const { sql, params } = await render();
    expect(sql).toMatch(/ or "app"\."profiles"\."role" = \$\d+\), false\)$/);
    expect(params).toEqual(['boss@x.com', 'owner']);
  });

  it('multi-tenant, fails when the policy cannot be read', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    getAuthSettings.mockRejectedValueOnce(new Error('settings unavailable'));
    await expect(render()).rejects.toThrow('settings unavailable');
  });
});
