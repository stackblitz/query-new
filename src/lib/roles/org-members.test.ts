import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiTokens, auditEvents, orgInvites, orgMemberships, profiles, sessions, shareLinks, SINGLE_ORG_ID } from '@/lib/db/schema';

// Another org's people, against a fake database that records every statement
// (conditions rendered to SQL by Drizzle's dialect), like ./members.test.ts:
// these check which statements are issued and the rules, not Postgres.

type Query = Parameters<PgDialect['sqlToQuery']>[0];
interface Step {
  kind: 'execute' | 'update' | 'insert' | 'delete';
  table?: unknown;
  values?: unknown;
  sql?: string;
  params?: unknown[];
  conflict?: unknown;
}

const dialect = new PgDialect();
const ORG = '00000000-0000-0000-0000-0000000000b2';
let selects: unknown[][] = [];
/** select() conditions, rendered, in call order. */
let wheres: { sql: string; params: unknown[] }[] = [];
let steps: Step[] = [];
let transactions = 0;
let returned = new Map<unknown, unknown[]>();
const invalidate = vi.fn();

const rows = <T>(value: T) => ({ limit: async () => value, orderBy: async () => value, then: (ok: (v: T) => unknown) => ok(value) });
const where = (cond?: Query) => {
  if (cond) wheres.push(dialect.sqlToQuery(cond));
  return rows(selects.shift() ?? []);
};
interface Joined {
  where: typeof where;
  innerJoin: () => Joined;
}
const joined = (): Joined => ({ where, innerJoin: joined });
const select = () => ({ from: () => joined() });
const tx = {
  execute: async (query: Query) => {
    steps.push({ kind: 'execute', ...dialect.sqlToQuery(query) });
  },
  select,
  update: (table: unknown) => ({
    set: (values: unknown) => ({
      where: (cond: Query) => {
        steps.push({ kind: 'update', table, values, ...dialect.sqlToQuery(cond) });
        return { returning: async () => returned.get(table) ?? [], then: (ok: (v: unknown) => unknown) => ok(undefined) };
      },
    }),
  }),
  insert: (table: unknown) => ({
    values: (values: unknown) => {
      const step: Step = { kind: 'insert', table, values };
      steps.push(step);
      const done = { returning: async () => returned.get(table) ?? [], then: (ok: (v: unknown) => unknown) => ok(undefined) };
      return {
        ...done,
        onConflictDoUpdate: (conflict: unknown) => ((step.conflict = conflict), done),
        onConflictDoNothing: (conflict?: unknown) => ((step.conflict = conflict ?? 'nothing'), done),
      };
    },
  }),
  delete: (table: unknown) => ({
    where: async (cond: Query) => {
      steps.push({ kind: 'delete', table, ...dialect.sqlToQuery(cond) });
    },
  }),
};

vi.mock('@/lib/db', () => ({
  db: {
    select: () => select(),
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      transactions++;
      return fn(tx);
    },
  },
}));
vi.mock('@/lib/db/pg-notify', () => ({ PROFILE_ACCESS_CHANNEL: 'profile_access' }));
vi.mock('@/lib/admin', () => ({ invalidateProfileAccessCache: () => invalidate(), isAdminRole: (r: string) => r === 'owner' || r === 'admin' }));
let authSettings = { allowedEmailDomains: ['acme.com'], allowedEmails: [] as string[] };
vi.mock('@/lib/auth/config', () => ({ getAllowedEmailDomains: async () => ['acme.com'], getAuthSettings: async () => authSettings }));

const {
  acceptOrgInvite,
  acceptOrgInvites,
  changeOrgMemberAccess,
  declineOrgInvite,
  hasOpenOrgInvite,
  hasOrgOrOpenInvite,
  listMyInvites,
  preAddOrgMember,
  removeOrgMember,
} = await import('./org-members');

/** The conditions every join path applies: pending, unexpired, another org, and that org active. */
const OPEN_SQL = [
  '"app"."org_invites"."status" = $2',
  '"app"."org_invites"."org_id" <> $3',
  '("app"."org_invites"."expires_at" IS NULL OR "app"."org_invites"."expires_at" > now())',
  'EXISTS (SELECT 1 FROM "app"."organizations" WHERE "app"."organizations"."id" = "app"."org_invites"."org_id" AND "app"."organizations"."status" = \'active\')',
];

const member = (id: string, role: 'owner' | 'admin' | 'member', disabledAt: Date | null = null) => ({
  id,
  email: `${id}@acme.com`,
  role,
  disabledAt,
  createdAt: new Date('2026-11-01T00:00:00Z'),
});
const of = (table: unknown, kind: Step['kind']) => steps.filter((s) => s.table === table && s.kind === kind);

beforeEach(() => {
  selects = [];
  wheres = [];
  authSettings = { allowedEmailDomains: ['acme.com'], allowedEmails: [] };
  steps = [];
  transactions = 0;
  returned = new Map();
  invalidate.mockClear();
});

describe('changeOrgMemberAccess', () => {
  it('revokes all pending adds issued by a demoted admin, in this org only', async () => {
    selects = [[member('owner', 'owner')], [member('bob', 'admin')], []];
    await changeOrgMemberAccess('owner@acme.com', 'bob', { role: 'member' }, ORG);
    expect(of(orgInvites, 'update')).toContainEqual(expect.objectContaining({
      values: { status: 'revoked' },
      sql: '("app"."org_invites"."org_id" = $1 and "app"."org_invites"."invited_by" = $2 and "app"."org_invites"."status" = $3)',
      params: [ORG, 'bob', 'pending'],
    }));
  });

  it("refuses to disable: that's the account, in every org", async () => {
    await expect(changeOrgMemberAccess('owner@acme.com', 'bob', { disabled: true }, ORG)).rejects.toMatchObject({ status: 400 });
    expect(transactions).toBe(0);
  });

  it("changes the role on the org's membership only, audited in the org", async () => {
    selects = [[member('owner', 'owner')], [member('bob', 'member')], [], [{ activeOwners: 1 }]];
    const user = await changeOrgMemberAccess(' Owner@Acme.com ', 'bob', { role: 'admin' }, ORG);
    expect(user).toMatchObject({ id: 'bob', role: 'admin', lastActiveAt: null });
    const [update] = of(orgMemberships, 'update');
    expect(update).toMatchObject({ values: { role: 'admin' }, params: [ORG, 'bob'] });
    expect(update.sql).toBe('("app"."org_memberships"."org_id" = $1 and "app"."org_memberships"."profile_id" = $2)');
    expect(of(profiles, 'update')).toEqual([]);
    expect(of(auditEvents, 'insert')[0].values).toEqual([
      { orgId: ORG, actorEmail: 'owner@acme.com', target: 'bob@acme.com', action: 'user.role_change', metadata: { from: 'member', to: 'admin' } },
    ]);
    expect(steps.at(-1)?.sql).toContain('pg_notify');
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("is 403 for someone not in the org and 404 for a target not in it", async () => {
    selects = [[]];
    await expect(changeOrgMemberAccess('stranger@acme.com', 'bob', { role: 'admin' }, ORG)).rejects.toMatchObject({ status: 403 });
    selects = [[member('owner', 'owner')], []];
    await expect(changeOrgMemberAccess('owner@acme.com', 'bob', { role: 'admin' }, ORG)).rejects.toMatchObject({ status: 404 });
  });

  it("keeps the org's rules: an admin can't touch an owner", async () => {
    selects = [[member('admin', 'admin')], [member('boss', 'owner')]];
    await expect(changeOrgMemberAccess('admin@acme.com', 'boss', { role: 'member' }, ORG)).rejects.toMatchObject({ status: 403 });
    expect(of(orgMemberships, 'update')).toEqual([]);
  });

  it("doesn't let an org without an active owner (its owner's account was disabled) freeze other changes", async () => {
    selects = [[member('admin', 'admin')], [member('bob', 'member')], []];
    await expect(changeOrgMemberAccess('admin@acme.com', 'bob', { role: 'admin' }, ORG)).resolves.toMatchObject({ role: 'admin' });
    expect(steps.some((s) => s.sql?.includes('count('))).toBe(false);
  });

  it('refuses a change that would leave the org without an active owner', async () => {
    selects = [[member('owner', 'owner')], [member('other', 'owner')], [], [{ activeOwners: 0 }]];
    await expect(changeOrgMemberAccess('owner@acme.com', 'other', { role: 'admin' }, ORG)).rejects.toMatchObject({ status: 409 });
  });
});

describe('preAddOrgMember', () => {
  it('adds an invite in the org, audited there', async () => {
    selects = [[member('admin', 'admin')], [], []];
    returned.set(orgInvites, [{ id: 'i1', email: 'new@acme.com', role: 'member', createdAt: new Date('2026-11-07T00:00:00Z') }]);
    const pending = await preAddOrgMember('Admin@Acme.com', 'new@acme.com', 'member', ORG);
    expect(pending).toMatchObject({ id: 'i1', email: 'new@acme.com', invitedBy: 'admin@acme.com' });
    expect(of(orgInvites, 'insert')[0].values).toEqual({ orgId: ORG, email: 'new@acme.com', role: 'member', invitedBy: 'admin' });
    expect(of(auditEvents, 'insert')[0].values).toMatchObject({ orgId: ORG, action: 'user.add', target: 'new@acme.com' });
  });

  it('is 409 for someone already in the org', async () => {
    selects = [[member('admin', 'admin')], [member('bob', 'member')]];
    await expect(preAddOrgMember('admin@acme.com', 'bob@acme.com', 'member', ORG)).rejects.toMatchObject({ status: 409 });
    expect(of(orgInvites, 'insert')).toEqual([]);
  });

  it('only lets an owner add an owner', async () => {
    selects = [[member('admin', 'admin')]];
    await expect(preAddOrgMember('admin@acme.com', 'new@acme.com', 'owner', ORG)).rejects.toMatchObject({ status: 403 });
  });

  it('points to Resend for an email whose add in the org expired', async () => {
    selects = [[member('admin', 'admin')], [], [{ id: 'i1', expired: true }]];
    await expect(preAddOrgMember('admin@acme.com', 'new@acme.com', 'member', ORG)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Resend/) });
    expect(of(orgInvites, 'insert')).toEqual([]);
  });
});

describe('acceptOrgInvites', () => {
  it('does nothing, without a transaction, when no other org added them', async () => {
    selects = [[]];
    expect(await acceptOrgInvites('bob@acme.com')).toBe(0);
    expect(transactions).toBe(0);
  });

  it("joins each org at the invite's role, never demoting an owner, and marks the invites accepted", async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: null }]];
    returned.set(orgInvites, [{ id: 'i1' }]);
    expect(await acceptOrgInvites(' Bob@Acme.com ')).toBe(1);
    const [join] = of(orgMemberships, 'insert');
    expect(join.values).toEqual({ orgId: ORG, profileId: 'bob', role: 'admin' });
    const set = (join.conflict as { set: { role: Query } }).set.role;
    expect(dialect.sqlToQuery(set).sql).toBe(
      'CASE WHEN "app"."org_memberships"."role" = \'owner\' OR ("app"."org_memberships"."role" = \'admin\' AND excluded.role = \'member\') THEN "app"."org_memberships"."role" ELSE excluded.role END',
    );
    expect(of(orgInvites, 'update')[0]).toMatchObject({ values: { status: 'accepted' }, params: ['i1', ORG, 'pending'] });
    expect(of(auditEvents, 'insert')[0].values).toMatchObject({ orgId: ORG, action: 'user.add_accept', target: 'bob@acme.com' });
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('takes the role lock before reading the adds it joins, so it serializes with revoke and decline', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: null }]];
    returned.set(orgInvites, [{ id: 'i1' }]);
    await acceptOrgInvites('bob@acme.com');
    expect(steps[0]).toMatchObject({ kind: 'execute', sql: expect.stringContaining('pg_advisory_xact_lock') });
  });

  it('joins nothing for an add a racing revoke or decline closed: the accept only updates a pending row', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: null }]];
    // The conditional UPDATE matched no row: no longer pending.
    returned.set(orgInvites, []);
    expect(await acceptOrgInvites('bob@acme.com')).toBe(0);
    const [update] = of(orgInvites, 'update');
    expect(update.sql).toContain('"app"."org_invites"."status" = $3');
    expect(update.params).toEqual(['i1', ORG, 'pending']);
    expect(of(orgMemberships, 'insert')).toEqual([]);
    expect(of(auditEvents, 'insert')).toEqual([]);
    expect(steps.some((s) => s.sql?.includes('pg_notify'))).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('joins nothing for a disabled account', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: new Date() }]];
    expect(await acceptOrgInvites('bob@acme.com')).toBe(0);
    expect(of(orgMemberships, 'insert')).toEqual([]);
  });

  it('skips an expired add and an org that is not active, before and under the lock', async () => {
    selects = [[{ id: 'i1' }], []];
    expect(await acceptOrgInvites('bob@acme.com')).toBe(0);
    expect(steps[0]).toMatchObject({ kind: 'execute', sql: expect.stringContaining('pg_advisory_xact_lock') });
    expect(wheres).toHaveLength(2);
    for (const where of wheres) {
      for (const part of OPEN_SQL) expect(where.sql).toContain(part);
      expect(where.params.slice(0, 2)).toEqual(['bob@acme.com', 'pending']);
    }
    expect(of(orgMemberships, 'insert')).toEqual([]);
  });
});

describe('hasOpenOrgInvite', () => {
  it("is whether another org has an open add for the normalised email, as joining reads them", async () => {
    selects = [[{ id: 'i1' }], []];
    expect(await hasOpenOrgInvite(' Bob@Gmail.com ')).toBe(true);
    expect(await hasOpenOrgInvite('carol@gmail.com')).toBe(false);
    for (const part of OPEN_SQL) expect(wheres[0].sql).toContain(part);
    expect(wheres.map((w) => w.params[0])).toEqual(['bob@gmail.com', 'carol@gmail.com']);
    expect(transactions).toBe(0);
  });
});

describe('hasOrgOrOpenInvite', () => {
  const MEMBER_SQL = ['"app"."profiles"."email" = $1', '"app"."org_memberships"."org_id" <> $2', '"app"."organizations"."status" = $3'];

  it('admits a member of another active org without reading invites', async () => {
    selects = [[{ id: 'm1' }]];
    expect(await hasOrgOrOpenInvite(' Bob@Gmail.com ')).toBe(true);
    expect(wheres).toHaveLength(1);
    for (const part of MEMBER_SQL) expect(wheres[0].sql).toContain(part);
    expect(wheres[0].params).toEqual(['bob@gmail.com', SINGLE_ORG_ID, 'active']);
  });

  it("admits an open invite's address, and refuses one with neither, profile or not", async () => {
    selects = [[], [{ id: 'i1' }], [], []];
    expect(await hasOrgOrOpenInvite('carol@gmail.com')).toBe(true);
    expect(await hasOrgOrOpenInvite('outsider@gmail.com')).toBe(false);
    for (const part of OPEN_SQL) expect(wheres[3].sql).toContain(part);
    expect(wheres.map((w) => w.params[0])).toEqual(['carol@gmail.com', 'carol@gmail.com', 'outsider@gmail.com', 'outsider@gmail.com']);
  });
});

describe('listMyInvites', () => {
  it("lists the user's own open adds to active orgs, with ISO expiries", async () => {
    selects = [[{ id: 'i1', orgId: ORG, orgName: 'Acme', role: 'member', expiresAt: new Date('2026-11-20T00:00:00Z') }]];
    expect(await listMyInvites(' Bob@Acme.com ')).toEqual([{ id: 'i1', orgId: ORG, orgName: 'Acme', role: 'member', expiresAt: '2026-11-20T00:00:00.000Z' }]);
    for (const part of OPEN_SQL) expect(wheres[0].sql).toContain(part);
    expect(wheres[0].params[0]).toBe('bob@acme.com');
  });
});

describe('acceptOrgInvite', () => {
  const open = { status: 'pending', expired: false, orgStatus: 'active' };

  it('joins the org exactly as sign-in would, for that add only, and audits it there', async () => {
    selects = [[open], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: null }]];
    returned.set(orgInvites, [{ id: 'i1' }]);
    expect(await acceptOrgInvite(' Bob@Acme.com ', 'i1')).toEqual({ orgId: ORG, role: 'admin' });

    expect(steps[0].sql).toContain('pg_advisory_xact_lock');
    // The add is looked up by id and the user's own email.
    expect(wheres[0].params).toEqual(['i1', 'bob@acme.com', '00000000-0000-0000-0000-000000000001']);
    // The locked join also checks the issuer's current authority in this org.
    expect(wheres[1].sql).toContain('"app"."profiles"."id" = "app"."org_invites"."invited_by"');
    expect(wheres[1].sql).toContain('"app"."org_memberships"."org_id" = "app"."org_invites"."org_id"');
    // Then the shared join, with sign-in's conditions plus this id.
    for (const part of OPEN_SQL) expect(wheres[1].sql).toContain(part);
    expect(wheres[1].params.at(-1)).toBe('i1');

    expect(of(orgMemberships, 'insert')[0].values).toEqual({ orgId: ORG, profileId: 'bob', role: 'admin' });
    expect(of(orgInvites, 'update')[0]).toMatchObject({ values: { status: 'accepted', acceptedAt: expect.any(Date) }, params: ['i1', ORG, 'pending'] });
    expect(of(auditEvents, 'insert')[0].values).toEqual({ orgId: ORG, actorEmail: 'bob@acme.com', action: 'user.add_accept', target: 'bob@acme.com', metadata: { role: 'admin' } });
    expect(steps.at(-1)?.sql).toContain('pg_notify');
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it.each([
    ['an expired add', [{ ...open, expired: true }], 410],
    ['a revoked add', [{ ...open, status: 'revoked' }], 404],
    ['a declined add', [{ ...open, status: 'declined' }], 404],
    ['an add already accepted', [{ ...open, status: 'accepted' }], 404],
    ["another person's add (the lookup matches the user's email, so it finds nothing)", [], 404],
    ['a suspended org', [{ ...open, orgStatus: 'suspended' }], 403],
  ])('refuses %s, joining nothing', async (_name, invite, status) => {
    selects = [invite];
    await expect(acceptOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status });
    expect(steps.filter((s) => s.kind !== 'execute')).toEqual([]);
  });

  it('refuses a disabled account, joining nothing', async () => {
    selects = [[open], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: new Date() }]];
    await expect(acceptOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status: 403, message: 'Your account is disabled' });
    expect(of(orgMemberships, 'insert')).toEqual([]);
    expect(of(orgInvites, 'update')).toEqual([]);
    expect(of(auditEvents, 'insert')).toEqual([]);
  });

  it('refuses an email the sign-in domain policy no longer admits, before any database work', async () => {
    authSettings = { allowedEmailDomains: ['other.com'], allowedEmails: [] };
    await expect(acceptOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status: 403 });
    expect(transactions).toBe(0);
    // An allowed address passes it, as at sign-in.
    authSettings = { allowedEmailDomains: ['other.com'], allowedEmails: ['bob@acme.com'] };
    selects = [[open], [{ id: 'i1', orgId: ORG, role: 'member' }], [{ id: 'bob', disabledAt: null }]];
    returned.set(orgInvites, [{ id: 'i1' }]);
    await expect(acceptOrgInvite('bob@acme.com', 'i1')).resolves.toEqual({ orgId: ORG, role: 'member' });
  });

  it("multi-tenant, lets any account accept its own add: the policy binds only the deployment's org", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      authSettings = { allowedEmailDomains: ['other.com'], allowedEmails: [] };
      selects = [[open], [{ id: 'i1', orgId: ORG, role: 'member' }], [{ id: 'new', disabledAt: null }]];
      returned.set(orgInvites, [{ id: 'i1' }]);
      await expect(acceptOrgInvite('new@gmail.com', 'i1')).resolves.toEqual({ orgId: ORG, role: 'member' });
      expect(wheres[0].params).toEqual(['i1', 'new@gmail.com', '00000000-0000-0000-0000-000000000001']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is 404, joining nothing, when a racing revoke or decline wins the conditional update', async () => {
    selects = [[open], [{ id: 'i1', orgId: ORG, role: 'admin' }], [{ id: 'bob', disabledAt: null }]];
    returned.set(orgInvites, []);
    await expect(acceptOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status: 404 });
    expect(of(orgInvites, 'update')[0].params).toEqual(['i1', ORG, 'pending']);
    expect(of(orgMemberships, 'insert')).toEqual([]);
    expect(of(auditEvents, 'insert')).toEqual([]);
  });

  it('is 404 when the add closed between the check and the join', async () => {
    selects = [[open], []];
    await expect(acceptOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status: 404 });
    expect(of(orgMemberships, 'insert')).toEqual([]);
  });
});

describe('declineOrgInvite', () => {
  it('marks their own pending add declined, audited in its org', async () => {
    selects = [[{ id: 'i1', orgId: ORG, role: 'member' }]];
    returned.set(orgInvites, [{ id: 'i1' }]);
    await declineOrgInvite('Bob@Acme.com', 'i1');
    expect(steps[0].sql).toContain('pg_advisory_xact_lock');
    expect(wheres[0].params).toEqual(['i1', 'bob@acme.com', 'pending', '00000000-0000-0000-0000-000000000001']);
    expect(of(orgInvites, 'update')[0]).toMatchObject({ values: { status: 'declined' }, params: ['i1', ORG, 'pending'] });
    expect(of(auditEvents, 'insert')[0].values).toEqual({ orgId: ORG, actorEmail: 'bob@acme.com', action: 'user.add_decline', target: 'bob@acme.com', metadata: { role: 'member' } });
    expect(of(orgMemberships, 'insert')).toEqual([]);
  });

  it('is 404, unaudited, when the add stopped being pending before the conditional update', async () => {
    selects = [[{ id: 'i1', orgId: ORG, role: 'member' }]];
    returned.set(orgInvites, []);
    await expect(declineOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status: 404 });
    expect(of(auditEvents, 'insert')).toEqual([]);
  });

  it("is 404 for an add that isn't theirs or isn't pending", async () => {
    selects = [[]];
    await expect(declineOrgInvite('bob@acme.com', 'i1')).rejects.toMatchObject({ status: 404 });
    expect(steps.filter((s) => s.kind !== 'execute')).toEqual([]);
  });
});

describe('removeOrgMember', () => {
  it('revokes pending adds issued by the removed admin in this org only', async () => {
    selects = [[member('owner', 'owner')], [member('bob', 'admin')], [member('carol', 'member')]];
    await removeOrgMember('owner@acme.com', 'bob', 'carol', ORG);
    expect(of(orgInvites, 'update')).toContainEqual(expect.objectContaining({
      values: { status: 'revoked' },
      sql: '("app"."org_invites"."org_id" = $1 and "app"."org_invites"."invited_by" = $2 and "app"."org_invites"."status" = $3)',
      params: [ORG, 'bob', 'pending'],
    }));
  });

  it('audits each add revoked with the removed issuer as user.add_revoke, with the reason', async () => {
    selects = [[member('owner', 'owner')], [member('bob', 'admin')], [member('carol', 'member')]];
    returned.set(orgInvites, [{ orgId: ORG, email: 'new@acme.com', role: 'admin' }]);
    await removeOrgMember('owner@acme.com', 'bob', 'carol', ORG);
    expect(of(auditEvents, 'insert').map((s) => s.values)).toContainEqual(
      expect.objectContaining({ orgId: ORG, action: 'user.add_revoke', target: 'new@acme.com', metadata: { role: 'admin', reason: 'issuer_removed' } }),
    );
  });

  it("removes them from the org only: moves the org's content, revokes the org's tokens, keeps the account", async () => {
    selects = [[member('owner', 'owner')], [member('bob', 'member')], [member('carol', 'member')], [{ activeOwners: 1 }]];
    returned.set(sessions, [{ id: 's1' }]);
    returned.set(apiTokens, [{ id: 't1' }]);
    const result = await removeOrgMember('owner@acme.com', 'bob', 'carol', ORG);
    expect(result).toMatchObject({ reassigned: { sessions: 1 }, revokedTokens: 1 });
    expect(of(sessions, 'update')[0]).toMatchObject({ values: { userId: 'carol' }, params: ['bob', ORG] });
    const [revoke] = of(apiTokens, 'update');
    expect(revoke.params).toEqual(['bob', ORG]);
    expect(revoke.sql).toContain('"api_tokens"."org_id" = $2');
    expect(of(shareLinks, 'update')).toEqual([expect.objectContaining({
      values: { isActive: false },
      sql: '("app"."share_links"."created_by" = $1 and "app"."share_links"."session_id" in (select "app"."sessions"."id" from "app"."sessions" where "app"."sessions"."org_id" = $2))',
      params: ['bob', ORG],
    })]);
    expect(of(orgMemberships, 'delete')[0]).toMatchObject({ params: [ORG, 'bob'] });
    expect(of(profiles, 'update')).toEqual([]);
    expect(of(orgInvites, 'update')[0]).toMatchObject({ values: { status: 'revoked' }, params: [ORG, 'bob@acme.com', 'pending'] });
    expect(of(auditEvents, 'insert')[0].values).toMatchObject({ orgId: ORG, action: 'user.remove', target: 'bob@acme.com' });
  });

  it('revokes grants on all decks, workflows and chats in this org, not just owned content', async () => {
    selects = [[member('admin', 'admin')], [member('bob', 'member')], [member('carol', 'owner')]];
    await removeOrgMember('admin@acme.com', 'bob', 'carol', ORG);

    for (const [grants, content, foreignKey] of [
      ['deck_shares', 'decks', 'deck_id'],
      ['workflow_members', 'workflows', 'workflow_id'],
      ['session_members', 'sessions', 'session_id'],
    ]) {
      const revoked = steps.filter((s) => s.kind === 'execute' && s.sql?.includes(`DELETE FROM "app"."${grants}"`) && s.params?.length === 2);
      expect(revoked).toHaveLength(1);
      expect(revoked[0].sql?.replace(/\s+/g, ' ').trim()).toBe(
        `DELETE FROM "app"."${grants}" WHERE "app"."${grants}"."user_id" = $1 AND "app"."${grants}"."${foreignKey}" IN (SELECT "app"."${content}"."id" FROM "app"."${content}" WHERE "app"."${content}"."org_id" = $2)`,
      );
      expect(revoked[0].params).toEqual(['bob', ORG]);
      expect(steps.indexOf(revoked[0])).toBeGreaterThan(steps.findIndex((s) => s.kind === 'update' && s.table === sessions));
    }
  });

  it('needs a successor who is in the org', async () => {
    selects = [[member('owner', 'owner')], [member('bob', 'member')], []];
    await expect(removeOrgMember('owner@acme.com', 'bob', 'stranger', ORG)).rejects.toMatchObject({ status: 400 });
    expect(of(orgMemberships, 'delete')).toEqual([]);
  });

  it("can't remove the org's last owner", async () => {
    selects = [[member('owner', 'owner')], [member('other', 'owner')], [member('carol', 'member')], [{ activeOwners: 0 }]];
    await expect(removeOrgMember('owner@acme.com', 'other', 'carol', ORG)).rejects.toMatchObject({ status: 409 });
  });
});
