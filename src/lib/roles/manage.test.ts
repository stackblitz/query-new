import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiTokens, auditEvents, orgInvites, profiles, shareLinks, SINGLE_ORG_ID, type ProfileRole } from '@/lib/db/schema';

// checkAccessChange is the pure permission rules. changeUserAccess runs against
// a fake transaction that records each write (conditions rendered to SQL by
// Drizzle's dialect), so these check which statements it issues, not Postgres.
// The route tests (src/app/api/admin/users/route.test.ts) mock changeUserAccess.

interface Write {
  table: unknown;
  values: unknown;
  where?: { sql: string; params: unknown[] };
}

const dialect = new PgDialect();
const writes: { updates: Write[]; inserts: Write[]; executed: string[] } = { updates: [], inserts: [], executed: [] };
/** Results of tx.select() in call order: actor, target, orgs only they own (disabling only), pending add (role changes only), active-owner count. */
let selects: unknown[][] = [];
let selectWheres: string[] = [];
let liveTokens: { id: string }[] = [];
/** What revoking the target's issued pending adds returns. */
let revokedAdds: { orgId: string; email: string; role: ProfileRole }[] = [];
/** listUsers: the profile rows, and the SQL of its lastActiveAt column. */
let profileRows: { id: string; email: string; role: ProfileRole; disabledAt: null; createdAt: null; lastActiveAt: null }[] = [];
let lastActiveSql: { sql: string; params: unknown[] } | null = null;

const result = <T>(value: T) => ({ limit: async () => value, then: (ok: (v: T) => unknown) => ok(value) });

vi.mock('@/lib/db', () => ({
  db: {
    select: (fields: { lastActiveAt: Parameters<PgDialect['sqlToQuery']>[0] }) => {
      lastActiveSql = dialect.sqlToQuery(fields.lastActiveAt);
      return { from: () => ({ where: () => ({ orderBy: async () => profileRows }) }) };
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
          writes.executed.push(dialect.sqlToQuery(query).sql);
        },
        select: () => {
          const where = (cond: Parameters<PgDialect['sqlToQuery']>[0]) => {
            selectWheres.push(dialect.sqlToQuery(cond).sql);
            return result(selects.shift());
          };
          return { from: () => ({ where, innerJoin: () => ({ where }) }) };
        },
        update: (table: unknown) => ({
          set: (values: Record<string, unknown>) => ({
            where: (cond: Parameters<PgDialect['sqlToQuery']>[0]) => {
              writes.updates.push({ table, values, where: dialect.sqlToQuery(cond) });
              return {
                returning: async () =>
                  table === apiTokens ? liveTokens : table === orgInvites ? revokedAdds : [{ id: TARGET.id, email: TARGET.email, role: values.role ?? TARGET.role, disabledAt: values.disabledAt ?? null, createdAt: null }],
              };
            },
          }),
        }),
        insert: (table: unknown) => ({
          values: async (values: unknown) => {
            writes.inserts.push({ table, values });
          },
        }),
      }),
  },
}));

// The policy itself: src/lib/orgs/membership.test.ts. Here, acme.com is admitted;
// a first-run install (firstRun.owners set) admits its active owners only, and
// keeps every owner, disabled ones included, in the org.
const firstRun = vi.hoisted(() => ({ owners: null as string[] | null }));
vi.mock('@/lib/orgs/membership', () => {
  const admits = (email: string) => process.env.MULTI_TENANT !== 'true' || (firstRun.owners ? firstRun.owners.includes(email) : email.endsWith('@acme.com'));
  return {
    isDeploymentMemberEmail: async (email: string) => admits(email),
    isDeploymentMember: async (p: { email: string | null; role: ProfileRole }) => admits(p.email ?? '') || (firstRun.owners !== null && p.role === 'owner'),
  };
});

const { AccessChangeError, changeUserAccess, checkAccessChange, listUsers } = await import('./manage');
const { reachesRole } = await import('./reach');

const owner = { id: 'owner', role: 'owner' as const, disabled: false };
const owner2 = { id: 'owner2', role: 'owner' as const, disabled: false };
const admin = { id: 'admin', role: 'admin' as const, disabled: false };
const admin2 = { id: 'admin2', role: 'admin' as const, disabled: false };
const member = { id: 'member', role: 'member' as const, disabled: false };

const status = (...args: Parameters<typeof checkAccessChange>) => checkAccessChange(...args)?.status ?? 'ok';

describe("listUsers: the deployment's org", () => {
  const profile = (email: string, role: ProfileRole = 'member') => ({ id: email, email, role, disabledAt: null, createdAt: null, lastActiveAt: null });
  beforeEach(() => {
    profileRows = [profile('ann@acme.com'), profile('stranger@gmail.com')];
  });

  it('multi-tenant first-run, still lists an owner disabled out of the active-owner policy', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    firstRun.owners = ['boss@example.com'];
    profileRows = [profile('boss@example.com', 'owner'), profile('ex@example.com', 'owner'), profile('stranger@gmail.com')];
    try {
      expect((await listUsers(SINGLE_ORG_ID)).map((u) => u.email)).toEqual(['boss@example.com', 'ex@example.com']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('counts only activity in that org', async () => {
    await listUsers(SINGLE_ORG_ID);
    expect(lastActiveSql!.sql).toContain('"app"."page_views"."org_id" = $1');
    expect(lastActiveSql!.sql).toContain('"app"."api_tokens"."org_id" = $2');
    expect(lastActiveSql!.params).toEqual([SINGLE_ORG_ID, SINGLE_ORG_ID]);
  });

  it("multi-tenant, lists only the accounts its sign-in policy admits", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      expect((await listUsers(SINGLE_ORG_ID)).map((u) => u.email)).toEqual(['ann@acme.com']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('single-tenant, still lists every profile', async () => {
    expect((await listUsers(SINGLE_ORG_ID)).map((u) => u.email)).toEqual(['ann@acme.com', 'stranger@gmail.com']);
  });
});

describe('checkAccessChange', () => {
  it('lets an owner do anything to someone else', () => {
    expect(status(owner, member, { role: 'owner' })).toBe('ok');
    expect(status(owner, owner2, { role: 'member' })).toBe('ok');
    expect(status(owner, owner2, { disabled: true })).toBe('ok');
    expect(status(owner, admin, { role: 'member', disabled: true })).toBe('ok');
  });

  it('lets an admin manage members and admins', () => {
    expect(status(admin, member, { role: 'admin' })).toBe('ok');
    expect(status(admin, admin2, { role: 'member' })).toBe('ok');
    expect(status(admin, member, { disabled: true })).toBe('ok');
  });

  it('stops an admin from granting owner or touching an owner', () => {
    expect(checkAccessChange(admin, member, { role: 'owner' })?.message).toBe('Only an owner can grant owner');
    expect(checkAccessChange(admin, owner, { disabled: true })?.message).toBe('Only an owner can change an owner');
    expect(status(admin, owner, { role: 'member' })).toBe(403);
  });

  it('stops members, and disabled admins, from changing anything', () => {
    expect(status(member, member, { role: 'admin' })).toBe(403);
    expect(status(member, admin2, { role: 'member' })).toBe(403);
    expect(status({ ...owner, disabled: true }, member, { role: 'admin' })).toBe(403);
  });

  it('stops anyone changing their own access, the last owner included', () => {
    expect(status(owner, owner, { role: 'admin' })).toBe(403);
    expect(status(owner, owner, { disabled: true })).toBe(403);
    expect(status(admin, admin, { role: 'owner' })).toBe(403);
  });

  it('rejects an empty change', () => {
    expect(status(owner, member, {})).toBe(400);
  });
});

describe('reachesRole: the same rules, which impersonation also asks', () => {
  it('lets only an owner reach an owner, and owners and admins reach admins and members', () => {
    const reach = (['owner', 'admin'] as const).map((actor) => (['owner', 'admin', 'member'] as const).map((target) => reachesRole(actor, target)));
    expect(reach).toEqual([
      [true, true, true],
      [false, true, true],
    ]);
  });
});

const ACTOR = { id: 'actor-id', email: 'boss@example.com', role: 'owner' as const, disabledAt: null };
const TARGET = { id: 'target-id', email: 'dev@example.com', role: 'admin' as ProfileRole, disabledAt: null as Date | null };

type Pending = { id: string; role: ProfileRole }[];

function seedTx({
  actor = ACTOR as { role: ProfileRole },
  target = TARGET,
  soleOwnerOf,
  pending,
  activeOwners = 1,
}: { actor?: { role: ProfileRole }; target?: typeof TARGET; soleOwnerOf?: { name: string }[]; pending?: Pending; activeOwners?: number } = {}) {
  selects = [[{ ...ACTOR, ...actor }], [target], ...(soleOwnerOf ? [soleOwnerOf] : []), ...(pending ? [pending] : []), [{ activeOwners }]];
}

beforeEach(() => {
  writes.updates.length = 0;
  writes.inserts.length = 0;
  writes.executed.length = 0;
  liveTokens = [{ id: 't1' }, { id: 't2' }];
  revokedAdds = [];
  selectWheres = [];
  firstRun.owners = null;
  seedTx();
});

describe('changeUserAccess', () => {
  it('disabling revokes the user\'s live MCP tokens and audits it, in the transaction', async () => {
    seedTx({ soleOwnerOf: [] });
    const user = await changeUserAccess(' Boss@Example.com ', TARGET.id, { disabled: true }, SINGLE_ORG_ID);
    expect(user.disabledAt).not.toBeNull();

    const revoke = writes.updates.find((w) => w.table === apiTokens);
    expect(revoke?.values).toEqual({ revokedAt: expect.any(Date) });
    expect(revoke?.where?.sql).toBe('("app"."api_tokens"."user_id" = $1 and "app"."api_tokens"."revoked_at" is null)');
    expect(revoke?.where?.params).toEqual([TARGET.id]);
    expect(writes.updates.find((w) => w.table === shareLinks)).toMatchObject({
      values: { isActive: false },
      where: { sql: '"app"."share_links"."created_by" = $1', params: [TARGET.id] },
    });
    expect(writes.updates.find((w) => w.table === orgInvites)).toMatchObject({
      values: { status: 'revoked' },
      where: { sql: '("app"."org_invites"."invited_by" = $1 and "app"."org_invites"."status" = $2)', params: [TARGET.id, 'pending'] },
    });

    expect(writes.inserts).toEqual([
      {
        table: auditEvents,
        values: [{ orgId: SINGLE_ORG_ID, actorEmail: 'boss@example.com', target: TARGET.email, action: 'user.disable', metadata: { revokedTokens: 2 } }],
      },
    ]);
    expect(writes.executed[0]).toContain('pg_advisory_xact_lock');
    expect(writes.executed.at(-1)).toContain('pg_notify');
  });

  it('changes a role without touching tokens, and audits from and to', async () => {
    seedTx({ pending: [] });
    await changeUserAccess(ACTOR.email, TARGET.id, { role: 'member' }, SINGLE_ORG_ID);
    expect(writes.updates.map((w) => w.table)).toEqual([profiles, orgInvites]);
    expect(writes.updates[1]).toMatchObject({
      values: { status: 'revoked' },
      where: { sql: '("app"."org_invites"."org_id" = $1 and "app"."org_invites"."invited_by" = $2 and "app"."org_invites"."status" = $3)', params: [SINGLE_ORG_ID, TARGET.id, 'pending'] },
    });
    expect(writes.updates[0].values).toMatchObject({ role: 'member' });
    expect(writes.inserts[0].values).toEqual([
      { orgId: SINGLE_ORG_ID, actorEmail: ACTOR.email, target: TARGET.email, action: 'user.role_change', metadata: { from: 'admin', to: 'member' } },
    ]);
  });

  it("audits each revoked add of a demoted issuer as user.add_revoke, with the reason, in the add's org", async () => {
    seedTx({ pending: [] });
    revokedAdds = [{ orgId: SINGLE_ORG_ID, email: 'new@acme.com', role: 'admin' }];
    await changeUserAccess(ACTOR.email, TARGET.id, { role: 'member' }, SINGLE_ORG_ID);
    expect(writes.inserts.map((w) => w.values)).toContainEqual({
      orgId: SINGLE_ORG_ID,
      actorEmail: ACTOR.email,
      action: 'user.add_revoke',
      target: 'new@acme.com',
      metadata: { role: 'admin', reason: 'issuer_demoted' },
    });
  });

  it.each([
    ['owner', 'admin'],
    ['owner', 'owner'],
    ['admin', 'admin'],
  ] as const)('an %s\'s role change closes their pending %s add, audited, so first sign-in keeps the new role', async (actorRole, addRole) => {
    seedTx({ actor: { role: actorRole }, target: { ...TARGET, role: 'member' }, pending: [{ id: 'i1', role: addRole }] });
    await changeUserAccess(ACTOR.email, TARGET.id, { role: 'admin' }, SINGLE_ORG_ID);
    const close = writes.updates.find((w) => w.table === orgInvites);
    expect(close?.values).toEqual({ status: 'revoked' });
    expect(close?.where).toMatchObject({ sql: '("app"."org_invites"."id" = $1 and "app"."org_invites"."org_id" = $2)', params: ['i1', SINGLE_ORG_ID] });
    expect(writes.inserts[0].values).toContainEqual({ orgId: SINGLE_ORG_ID, actorEmail: ACTOR.email, target: TARGET.email, action: 'user.add_revoke', metadata: { role: addRole } });
  });

  it('an admin\'s role change leaves an owner\'s pending add for an owner to cancel', async () => {
    seedTx({ actor: { role: 'admin' }, target: { ...TARGET, role: 'member' }, pending: [{ id: 'i1', role: 'owner' }] });
    await changeUserAccess(ACTOR.email, TARGET.id, { role: 'admin' }, SINGLE_ORG_ID);
    expect(writes.updates.map((w) => w.table)).toEqual([profiles]);
    expect(writes.inserts[0].values).toEqual([
      { orgId: SINGLE_ORG_ID, actorEmail: ACTOR.email, target: TARGET.email, action: 'user.role_change', metadata: { from: 'member', to: 'admin' } },
    ]);
  });

  it('enabling clears disabled_at but doesn\'t restore tokens', async () => {
    seedTx({ target: { ...TARGET, disabledAt: new Date() } });
    await changeUserAccess(ACTOR.email, TARGET.id, { disabled: false }, SINGLE_ORG_ID);
    expect(writes.updates.map((w) => w.table)).toEqual([profiles]);
    expect(writes.updates[0].values).toMatchObject({ disabledAt: null });
    expect(writes.inserts[0].values).toEqual([{ orgId: SINGLE_ORG_ID, actorEmail: ACTOR.email, target: TARGET.email, action: 'user.enable', metadata: null }]);
  });

  it('refuses a change that would leave no active owner, before auditing it', async () => {
    seedTx({ target: { ...TARGET, role: 'owner' }, soleOwnerOf: [], activeOwners: 0 });
    const change = changeUserAccess(ACTOR.email, TARGET.id, { disabled: true }, SINGLE_ORG_ID);
    await expect(change).rejects.toThrow(AccessChangeError);
    await expect(change).rejects.toMatchObject({ status: 409 });
    expect(writes.inserts).toEqual([]);
  });

  it('writes nothing when the rules deny the change', async () => {
    selects = [[{ ...ACTOR, role: 'admin' }], [{ ...TARGET, role: 'owner' }], [{ activeOwners: 1 }]];
    await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: true }, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 403 });
    expect(writes.updates).toEqual([]);
    expect(writes.inserts).toEqual([]);
  });

  it('disables the only active owner of another org anyway, revoking tokens and auditing the orgs to recover', async () => {
    seedTx({ soleOwnerOf: [{ name: 'Acme Freight' }, { name: 'Beta Labs' }] });
    const user = await changeUserAccess(ACTOR.email, TARGET.id, { disabled: true }, SINGLE_ORG_ID);
    expect(user.disabledAt).not.toBeNull();
    expect(writes.updates.find((w) => w.table === profiles)?.values).toMatchObject({ disabledAt: expect.any(Date) });
    expect(writes.updates.find((w) => w.table === apiTokens)?.values).toEqual({ revokedAt: expect.any(Date) });
    expect(writes.inserts).toEqual([
      {
        table: auditEvents,
        values: [
          {
            orgId: SINGLE_ORG_ID,
            actorEmail: ACTOR.email,
            target: TARGET.email,
            action: 'user.disable',
            metadata: { revokedTokens: 2, orgsNeedingOwner: ['Acme Freight', 'Beta Labs'] },
          },
        ],
      },
    ]);
    // Read under the lock, taken first.
    expect(writes.executed[0]).toContain('pg_advisory_xact_lock');
    // A disabled co-owner there doesn't count; this org's owners are profiles.role.
    expect(selectWheres[2]).toContain('p.disabled_at IS NULL');
    expect(selectWheres[2]).toContain('"app"."org_memberships"."org_id" <> ');
  });

  it('disables an owner of another org that has another active owner', async () => {
    seedTx({ soleOwnerOf: [] });
    await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: true }, SINGLE_ORG_ID)).resolves.toMatchObject({ disabledAt: expect.any(String) });
  });

  it("doesn't check other orgs for a role change or enabling", async () => {
    seedTx({ pending: [] });
    await changeUserAccess(ACTOR.email, TARGET.id, { role: 'member' }, SINGLE_ORG_ID);
    seedTx({ target: { ...TARGET, disabledAt: new Date() } });
    await changeUserAccess(ACTOR.email, TARGET.id, { disabled: false }, SINGLE_ORG_ID);
    expect(selectWheres.some((sql) => sql.includes('org_memberships'))).toBe(false);
  });

  describe('multi-tenant', () => {
    beforeEach(() => {
      vi.stubEnv('MULTI_TENANT', 'true');
      return () => vi.unstubAllEnvs();
    });

    it.each([
      [{ disabled: true }],
      [{ role: 'member' as const }],
    ])("404s, writing nothing, for another tenant's account (%o), like an unknown id", async (change) => {
      seedTx({ target: { ...TARGET, email: 'stranger@gmail.com' }, soleOwnerOf: [], pending: [] });
      await expect(changeUserAccess(ACTOR.email, TARGET.id, change, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404, message: 'User not found' });
      expect(writes.updates).toEqual([]);
      expect(writes.inserts).toEqual([]);
    });

    it('still changes an account the sign-in policy admits', async () => {
      seedTx({ target: { ...TARGET, email: 'dev@acme.com' }, soleOwnerOf: [] });
      await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: true }, SINGLE_ORG_ID)).resolves.toMatchObject({ disabledAt: expect.any(String) });
      expect(writes.updates.find((w) => w.table === profiles)?.values).toMatchObject({ disabledAt: expect.any(Date) });
    });

    describe('first-run, with two owners', () => {
      beforeEach(() => {
        firstRun.owners = ['boss@example.com'];
      });

      it('re-enables the disabled one, whom the active-owner policy no longer admits', async () => {
        seedTx({ target: { ...TARGET, email: 'ex@example.com', role: 'owner', disabledAt: new Date() } });
        await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: false }, SINGLE_ORG_ID)).resolves.toMatchObject({ disabledAt: null });
        expect(writes.updates.find((w) => w.table === profiles)?.values).toMatchObject({ disabledAt: null });
      });

      it("still 404s another tenant's account", async () => {
        seedTx({ target: { ...TARGET, email: 'stranger@gmail.com', role: 'member', disabledAt: new Date() } });
        await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: false }, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
        expect(writes.updates).toEqual([]);
      });
    });
  });

  it('single-tenant, changes any profile (every account is in the org)', async () => {
    seedTx({ target: { ...TARGET, email: 'stranger@gmail.com' }, soleOwnerOf: [] });
    await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: true }, SINGLE_ORG_ID)).resolves.toMatchObject({ disabledAt: expect.any(String) });
  });

  it('treats a removed user as gone: re-adding them is the way back (./members.ts)', async () => {
    seedTx({ target: { ...TARGET, disabledAt: new Date('2026-11-02T12:00:00Z'), removedAt: new Date('2026-11-02T12:00:00Z') } as typeof TARGET });
    await expect(changeUserAccess(ACTOR.email, TARGET.id, { disabled: false }, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
    expect(writes.updates).toEqual([]);
    expect(writes.inserts).toEqual([]);
  });
});
