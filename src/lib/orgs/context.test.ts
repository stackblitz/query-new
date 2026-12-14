import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// resolveOrgId against a fake db: each query takes the next entry of `results`,
// standing for what it would find. The first is the profile with its active
// org (left-joined: null when not a member of it, inactive, or SINGLE_ORG_ID);
// the second, only for an account the deployment's policy doesn't admit, its
// other memberships.

const queries: unknown[] = [];
const joins: unknown[] = [];
let results: unknown[][] = [];
vi.mock('@/lib/db', () => {
  const chain = {
    from: () => chain,
    leftJoin: (_table: unknown, on: unknown) => {
      joins.push(on);
      return chain;
    },
    innerJoin: () => chain,
    where: (cond: unknown) => {
      queries.push(cond);
      const rows = results.shift() ?? [];
      return { limit: async () => rows, orderBy: () => ({ limit: async () => rows }) };
    },
  };
  return { db: { select: () => chain } };
});
// src/lib/platform/admins.ts, for support sessions, imports Auth.js.
vi.mock('@/auth', () => ({ auth: vi.fn(async () => null) }));
const supportSessionLive = vi.fn(async (_token: unknown) => true);
vi.mock('@/lib/platform/support-session', () => ({ supportSessionLive }));
const deploymentMember = vi.fn(async (_email: string) => true);
vi.mock('./membership', () => ({ isDeploymentMemberEmail: deploymentMember }));

const { NoOrgError, resolveOrgId } = await import('./context');

const profile = (activeOrgId: string | null) => [{ email: 'a@x.com', activeOrgId }];

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const ADMIN_ORG = '00000000-0000-0000-0000-0000000000c3';

beforeEach(() => {
  queries.length = 0;
  joins.length = 0;
  results = [];
  deploymentMember.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveOrgId, single-tenant', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', '');
  });

  it('is SINGLE_ORG_ID without touching the db', async () => {
    results = [profile(OTHER_ORG)];
    expect(await resolveOrgId({ id: 'p-1' })).toBe(SINGLE_ORG_ID);
    vi.stubEnv('MULTI_TENANT', 'false');
    expect(await resolveOrgId({ id: 'p-1' })).toBe(SINGLE_ORG_ID);
    vi.stubEnv('MULTI_TENANT', 'TRUE');
    expect(await resolveOrgId({ id: 'p-1' })).toBe(SINGLE_ORG_ID);
    expect(queries).toHaveLength(0);
    expect(deploymentMember).not.toHaveBeenCalled();
  });

  it('uses actingOrgId', async () => {
    expect(await resolveOrgId({ id: 'p-1', actingOrgId: ADMIN_ORG })).toBe(ADMIN_ORG);
    expect(queries).toHaveLength(0);
  });
});

describe('resolveOrgId, multi-tenant', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
  });

  it('is the active org of a member of an active org, without the policy check', async () => {
    results = [profile(OTHER_ORG)];
    expect(await resolveOrgId({ id: 'p-1' })).toBe(OTHER_ORG);
    expect(queries).toHaveLength(1);
    expect(deploymentMember).not.toHaveBeenCalled();
  });

  it('is SINGLE_ORG_ID with no active org when the deployment policy admits the email', async () => {
    results = [profile(null)];
    expect(await resolveOrgId({ id: 'p-1' })).toBe(SINGLE_ORG_ID);
    expect(deploymentMember).toHaveBeenCalledWith('a@x.com');
  });

  it('never falls back to SINGLE_ORG_ID for an account the policy does not admit', async () => {
    deploymentMember.mockResolvedValue(false);
    results = [profile(null), []];
    await expect(resolveOrgId({ id: 'p-1' })).rejects.toBeInstanceOf(NoOrgError);
    expect(queries).toHaveLength(2);
  });

  it('is the first other org such an account joined', async () => {
    deploymentMember.mockResolvedValue(false);
    results = [profile(null), [{ orgId: OTHER_ORG }]];
    expect(await resolveOrgId({ id: 'p-1' })).toBe(OTHER_ORG);
  });

  it("answers 403, not 500, when it escapes a route handler", async () => {
    // What Next's route module does with an error a handler throws.
    const { AppRouteRouteModule } = await import('next/dist/server/route-modules/app-route/module');
    const handle = (AppRouteRouteModule.prototype as unknown as { handleHandlerError: (err: unknown, ...rest: unknown[]) => Response }).handleHandlerError;
    const response = handle.call({}, new NoOrgError(), { isAction: false }, {}, {}, {});
    expect(response.status).toBe(403);
    expect(() => handle.call({}, new Error('boom'), { isAction: false }, {}, {}, {})).toThrow('boom');
  });

  it('is NoOrgError without a profile', async () => {
    await expect(resolveOrgId({ id: 'p-1' })).rejects.toBeInstanceOf(NoOrgError);
    expect(deploymentMember).not.toHaveBeenCalled();
  });

  it('fails closed when the policy cannot be read', async () => {
    deploymentMember.mockRejectedValue(new Error('settings unavailable'));
    results = [profile(null)];
    await expect(resolveOrgId({ id: 'p-1' })).rejects.toThrow('settings unavailable');
  });

  it('needs a membership in the active org, not SINGLE_ORG_ID, and the org active', async () => {
    results = [profile(null)];
    await resolveOrgId({ id: 'p-1' });
    const dialect = new PgDialect();
    const render = (cond: unknown) => dialect.sqlToQuery(cond as never);
    expect(joins.map((on) => render(on).sql)).toEqual([
      '("app"."org_memberships"."profile_id" = "app"."profiles"."id" and "app"."org_memberships"."org_id" = "app"."profiles"."active_org_id")',
      '("app"."organizations"."id" = "app"."org_memberships"."org_id" and "app"."organizations"."id" <> $1 and "app"."organizations"."status" = $2)',
    ]);
    const { sql, params } = render(queries[0]);
    expect(sql).toBe('"app"."profiles"."id" = $1');
    expect(params).toEqual(['p-1']);
  });

  it('checks again on every call', async () => {
    results = [profile(OTHER_ORG), profile(null)];
    expect(await resolveOrgId({ id: 'p-1' })).toBe(OTHER_ORG);
    expect(await resolveOrgId({ id: 'p-1' })).toBe(SINGLE_ORG_ID);
    expect(queries).toHaveLength(2);
  });

  it('uses actingOrgId without a query', async () => {
    results = [profile(OTHER_ORG)];
    expect(await resolveOrgId({ id: 'p-1', actingOrgId: ADMIN_ORG })).toBe(ADMIN_ORG);
    expect(queries).toHaveLength(0);
  });
});

describe('resolveOrgId for a platform support session', () => {
  const token = { sessionId: 's-1', target: 'member@acme.com', actor: 'ops@example.com', orgId: OTHER_ORG, sid: 'sid-1', exp: Math.floor(Date.now() / 1000) + 600 };
  const supportUser = { id: 'p-1', actingOrgId: OTHER_ORG, supportSessionId: 's-1', supportToken: token, realEmail: 'Ops@Example.com' };

  beforeEach(() => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@example.com');
    supportSessionLive.mockReset().mockResolvedValue(true);
  });

  it("acts in the session's org for a platform admin while it is live, without an org query", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    expect(await resolveOrgId(supportUser)).toBe(OTHER_ORG);
    expect(supportSessionLive).toHaveBeenCalledWith(token);
    expect(queries).toHaveLength(0);
  });

  it('acts in no org once the session is ended, expired or its target left, on every call: a stream re-resolves the user it opened with', async () => {
    expect(await resolveOrgId(supportUser)).toBe(OTHER_ORG);
    supportSessionLive.mockResolvedValue(false);
    await expect(resolveOrgId(supportUser)).rejects.toBeInstanceOf(NoOrgError);
    expect(supportSessionLive).toHaveBeenCalledTimes(2);
  });

  it('fails, rather than acting in the org, when the session check throws', async () => {
    supportSessionLive.mockRejectedValue(new Error('db down'));
    await expect(resolveOrgId(supportUser)).rejects.toThrow('db down');
  });

  it('acts in no org for anyone else, or without the org or a matching token', async () => {
    for (const user of [
      { ...supportUser, realEmail: 'owner@acme.com' },
      { ...supportUser, realEmail: undefined },
      { ...supportUser, actingOrgId: undefined },
      { ...supportUser, supportToken: undefined },
      { ...supportUser, supportToken: { ...token, orgId: ADMIN_ORG } },
      { ...supportUser, supportToken: { ...token, sessionId: 's-2' } },
    ]) {
      await expect(resolveOrgId(user)).rejects.toBeInstanceOf(NoOrgError);
    }
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    await expect(resolveOrgId(supportUser)).rejects.toBeInstanceOf(NoOrgError);
    expect(supportSessionLive).not.toHaveBeenCalled();
  });
});
