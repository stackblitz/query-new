import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The deployment org's membership in SQL against a real, migrated Postgres:
 * deploymentMemberCondition admits exactly the profiles
 * isDeploymentMember does, so multi-tenant an account outside the sign-in
 * policy loses MCP tokens and scheduled queries in the deployment's org and is
 * left out of its member export; single-tenant everyone stays in. The unit
 * suite has no database, so this runs only with MEMBERSHIP_DB_TESTS=1 and
 * DATABASE_URL.
 */

const policy = vi.hoisted(() => ({
  unreadable: false,
  settings: { source: 'org-config', allowedEmailDomains: ['Acme.com'], allowedEmails: [] } as {
    source: string;
    allowedEmailDomains: string[];
    allowedEmails: string[];
  },
}));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => {
    if (policy.unreadable) throw new Error('Sign-in settings unavailable');
    return policy.settings;
  },
}));

describe.runIf(process.env.MEMBERSHIP_DB_TESTS === '1')('deployment org membership against Postgres', async () => {
  const { and, inArray } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { apiTokens, organizations, orgMemberships, profiles, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { deploymentMemberCondition, isDeploymentMember } = await import('./membership');
  const { canRunScheduledQuery } = await import('@/lib/scheduler/execute-scheduled-query');
  const { generateRawToken, hashToken, resolveToken, tokenPrefix } = await import('@/lib/mcp-server/tokens');
  const { orgExportRecords } = await import('./export');

  const run = crypto.randomUUID().slice(0, 8);
  // Local parts carry the run, so parallel suites' profiles never match.
  const people = {
    ann: { email: `ann-${run}@acme.com`, role: 'member' },
    upper: { email: `upper-${run}@ACME.com`, role: 'member' },
    owner: { email: `owner-${run}@gmail.com`, role: 'member' },
    stranger: { email: `stranger-${run}@gmail.com`, role: 'member' },
    twoAts: { email: `evil-${run}@gmail.com@acme.com`, role: 'member' },
    spaced: { email: `sp ace-${run}@acme.com`, role: 'member' },
    exOwner: { email: `ex-${run}@x.com`, role: 'owner' },
  } as const;
  const ids = {} as Record<keyof typeof people, string>;
  const tokens = {} as Record<'ann' | 'stranger' | 'strangerInOther', string>;
  let otherOrg = '';
  const storedPolicy = { source: 'org-config', allowedEmailDomains: ['Acme.com'], allowedEmails: [people.owner.email] };

  beforeAll(async () => {
    policy.settings = storedPolicy;
    for (const [key, p] of Object.entries(people) as [keyof typeof people, (typeof people)[keyof typeof people]][]) {
      const [row] = await db.insert(profiles).values({ email: p.email, role: p.role }).returning({ id: profiles.id });
      ids[key] = row.id;
    }
    // The stranger is also a member of another org, with a token there.
    const [org] = await db.insert(organizations).values({ slug: `membership-other-${run}`, name: 'Other org' }).returning({ id: organizations.id });
    otherOrg = org.id;
    await db.insert(orgMemberships).values({ orgId: otherOrg, profileId: ids.stranger, role: 'member' });
    for (const [who, orgId, userId] of [['ann', SINGLE_ORG_ID, ids.ann], ['stranger', SINGLE_ORG_ID, ids.stranger], ['strangerInOther', otherOrg, ids.stranger]] as const) {
      const raw = generateRawToken();
      tokens[who] = raw;
      await db.insert(apiTokens).values({ orgId, userId, name: 'dat-1437', tokenHash: hashToken(raw), prefix: tokenPrefix(raw) });
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    // Tokens and memberships go with their profiles (on delete cascade).
    const mine = Object.values(ids);
    if (mine.length) await db.delete(profiles).where(inArray(profiles.id, mine));
    if (otherOrg) await db.delete(organizations).where(inArray(organizations.id, [otherOrg]));
  });

  async function admittedBySql(): Promise<string[]> {
    const rows = await db
      .select({ email: profiles.email })
      .from(profiles)
      .where(and(inArray(profiles.id, Object.values(ids)), await deploymentMemberCondition(profiles.email, profiles.role)));
    return rows.map((r) => r.email!).sort();
  }

  async function admittedByJs(): Promise<string[]> {
    const admitted: string[] = [];
    for (const p of Object.values(people)) if (await isDeploymentMember(p)) admitted.push(p.email);
    return admitted.sort();
  }

  it('multi-tenant with a stored policy, admits in SQL exactly what isDeploymentMember does', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await admittedBySql()).toEqual([people.ann.email, people.owner.email, people.upper.email].sort());
    expect(await admittedBySql()).toEqual(await admittedByJs());
  });

  it('multi-tenant first-run, admits its owners, the one the policy left out included, and nobody else', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    policy.settings = { source: 'first-run', allowedEmailDomains: [], allowedEmails: [people.owner.email] };
    try {
      expect(await admittedBySql()).toEqual([people.exOwner.email, people.owner.email].sort());
      expect(await admittedBySql()).toEqual(await admittedByJs());
    } finally {
      policy.settings = storedPolicy;
    }
  });

  it("multi-tenant, an account outside the policy loses its MCP tokens and scheduled queries in the deployment's org", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await resolveToken(tokens.ann)).toMatchObject({ userId: ids.ann, orgId: SINGLE_ORG_ID });
    expect(await resolveToken(tokens.stranger)).toBeNull();
    expect(await canRunScheduledQuery(ids.ann, SINGLE_ORG_ID)).toBe(true);
    expect(await canRunScheduledQuery(ids.stranger, SINGLE_ORG_ID)).toBe(false);
    // Outside the deployment's policy, still in the org that added them.
    expect(await resolveToken(tokens.strangerInOther)).toMatchObject({ userId: ids.stranger, orgId: otherOrg });
    expect(await canRunScheduledQuery(ids.stranger, otherOrg)).toBe(true);
  });

  it("multi-tenant, while the policy can't be read, refuses the deployment org's tokens and holds its schedules; other orgs' are unaffected", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    policy.unreadable = true;
    try {
      expect(await resolveToken(tokens.ann)).toBeNull();
      expect(await resolveToken(tokens.strangerInOther)).toMatchObject({ orgId: otherOrg });
      // A rejection, not "not a member": the scheduler leaves the schedule due and retries it.
      await expect(canRunScheduledQuery(ids.ann, SINGLE_ORG_ID)).rejects.toThrow('Sign-in settings unavailable');
      // The policy is the deployment org's alone, so other orgs' schedules don't wait on it.
      expect(await canRunScheduledQuery(ids.stranger, otherOrg)).toBe(true);
    } finally {
      policy.unreadable = false;
    }
  });

  it("multi-tenant, leaves an account outside the policy out of the deployment org's member export", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const exported = new Set<unknown>();
    for await (const record of orgExportRecords(SINGLE_ORG_ID, new Date())) {
      if (record.type === 'member') exported.add((record.data as { userId: string }).userId);
      else if (exported.size > 0) break;
    }
    expect(exported.has(ids.ann)).toBe(true);
    expect(exported.has(ids.stranger)).toBe(false);
  });

  it('single-tenant, keeps everyone in the deployment org without reading the policy', async () => {
    policy.settings = { source: 'org-config', allowedEmailDomains: [], allowedEmails: [] };
    try {
      expect(await admittedBySql()).toEqual(Object.values(people).map((p) => p.email).sort());
      expect(await resolveToken(tokens.stranger)).toMatchObject({ userId: ids.stranger });
      expect(await canRunScheduledQuery(ids.stranger, SINGLE_ORG_ID)).toBe(true);
    } finally {
      policy.settings = storedPolicy;
    }
  });
});
