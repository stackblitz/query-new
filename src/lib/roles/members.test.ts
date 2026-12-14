import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiTokens,
  auditEvents,
  dashboards,
  decks,
  deckShares,
  labels,
  orgInvites,
  orgMemberships,
  profiles,
  scheduledQueries,
  shareLinks,
  sessionMembers,
  sessions,
  workflowMembers,
  workflows,
  SINGLE_ORG_ID,
  type ProfileRole,
} from '@/lib/db/schema';

// checkPreAdd/checkRemoval are the pure permission rules. The rest runs against
// a fake database that records every statement (conditions rendered to SQL by
// Drizzle's dialect), like ./manage.test.ts: these check which statements are
// issued, not Postgres. The routes mock this module.

type Query = Parameters<PgDialect['sqlToQuery']>[0];
interface Step {
  kind: 'execute' | 'update' | 'insert' | 'delete';
  table?: unknown;
  values?: unknown;
  sql?: string;
  params?: unknown[];
  conflict?: { set: Record<string, unknown> };
}

const dialect = new PgDialect();
let steps: Step[] = [];
/** Results of select() in call order. */
let selects: unknown[][] = [];
/** select() conditions, rendered, in call order. */
let selectWheres: string[] = [];
/** Rows each table's update...returning() yields. */
let updated = new Map<unknown, { id: string }[]>();
let transactions = 0;
const invalidate = vi.fn();

const rows = <T>(value: T) => ({ limit: async () => value, orderBy: async () => value, then: (ok: (v: T) => unknown) => ok(value) });
const where = (cond: Query) => {
  selectWheres.push(dialect.sqlToQuery(cond).sql);
  return rows(selects.shift());
};
const select = () => ({ from: () => ({ where, leftJoin: () => ({ where }), innerJoin: () => ({ where }) }) });
const tx = {
  execute: async (query: Query) => {
    const { sql, params } = dialect.sqlToQuery(query);
    steps.push({ kind: 'execute', sql, params });
  },
  select,
  update: (table: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: (cond: Query) => {
        const { sql, params } = dialect.sqlToQuery(cond);
        steps.push({ kind: 'update', table, values, sql, params });
        return Object.assign(Promise.resolve(), { returning: async () => updated.get(table) ?? [] });
      },
    }),
  }),
  delete: (table: unknown) => ({
    where: (cond: Query) => {
      const { sql, params } = dialect.sqlToQuery(cond);
      steps.push({ kind: 'delete', table, sql, params });
      return Object.assign(Promise.resolve(), { returning: async () => updated.get(table) ?? [] });
    },
  }),
  insert: (table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      const step: Step = { kind: 'insert', table, values };
      steps.push(step);
      return Object.assign(Promise.resolve(), {
        returning: async () => [{ id: 'invite-1', createdAt: new Date('2026-11-01T00:00:00Z'), ...values }],
        onConflictDoUpdate: async (conflict: { set: Record<string, unknown> }) => {
          step.conflict = conflict;
        },
      });
    },
  }),
};

vi.mock('@/lib/db', () => ({
  db: {
    select,
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      transactions++;
      return fn(tx);
    },
  },
}));
vi.mock('@/lib/db/pg-notify', () => ({ PROFILE_ACCESS_CHANNEL: 'profile_access' }));
vi.mock('@/lib/admin', () => ({
  invalidateProfileAccessCache: () => invalidate(),
  isAdminRole: (role: ProfileRole) => role === 'owner' || role === 'admin',
}));
vi.mock('@/lib/auth/config', () => ({ getAllowedEmailDomains: async () => ['acme.com'] }));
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
// Other orgs' people (./org-members.test.ts); here only that sign-in also joins them.
const acceptOrgInvites = vi.hoisted(() => vi.fn(async (_email: string) => 0));
vi.mock('./org-members', () => ({ acceptOrgInvites, orgActor: vi.fn(), preAddOrgMember: vi.fn(), removeOrgMember: vi.fn() }));

const {
  acceptPendingMember,
  canReturnViaPendingAdd,
  checkPreAdd,
  checkRemoval,
  listPendingMembers,
  preAddMember,
  removeMember,
  resendPendingMember,
  revokePendingMember,
} = await import('./members');
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';

const party = (id: string, role: ProfileRole, disabled = false) => ({ id, role, disabled });
const owner = party('owner', 'owner');
const owner2 = party('owner2', 'owner');
const admin = party('admin', 'admin');
const member = party('member', 'member');

const row = (id: string, role: ProfileRole, extra: { disabledAt?: Date | null; removedAt?: Date | null } = {}) => ({
  id,
  email: id + '@acme.com',
  role,
  disabledAt: extra.disabledAt ?? null,
  removedAt: extra.removedAt ?? null,
});

const inserts = (table: unknown) => steps.filter((s) => s.kind === 'insert' && s.table === table);
const updates = (table: unknown) => steps.filter((s) => s.kind === 'update' && s.table === table);
const executed = () => steps.filter((s) => s.kind === 'execute').map((s) => s.sql!);
const writes = () => steps.filter((s) => s.kind !== 'execute');

beforeEach(() => {
  steps = [];
  selects = [];
  selectWheres = [];
  updated = new Map();
  transactions = 0;
  invalidate.mockClear();
  firstRun.owners = null;
});

describe('checkPreAdd', () => {
  it.each([
    ['a member', member, 'member', 403],
    ['a disabled admin', party('admin', 'admin', true), 'member', 403],
    ['an admin granting owner', admin, 'owner', 403],
    ['an admin granting admin', admin, 'admin', 'ok'],
    ['an owner granting owner', owner, 'owner', 'ok'],
  ] as const)('%s: %s', (_name, actor, role, expected) => {
    expect(checkPreAdd(actor, role)?.status ?? 'ok').toBe(expected);
  });
});

describe('checkRemoval', () => {
  it.each([
    ['a member removing anyone', member, party('m2', 'member'), owner, 403],
    ['a disabled admin', party('admin', 'admin', true), member, owner, 403],
    ['anyone removing themselves', owner, owner, owner2, 403],
    ['an admin removing an owner', admin, owner, owner2, 403],
    ['handing their content to themselves', admin, member, member, 400],
    ['handing it to a disabled user', admin, member, party('d', 'admin', true), 400],
    ['an admin removing a member', admin, member, owner, 'ok'],
    ['an admin removing an admin', admin, party('admin2', 'admin'), member, 'ok'],
    ['an owner removing an owner', owner, owner2, admin, 'ok'],
  ] as const)('%s', (_name, actor, target, successor, expected) => {
    expect(checkRemoval(actor, target, successor)?.status ?? 'ok').toBe(expected);
  });
});

describe('listPendingMembers', () => {
  it("returns the org's pending adds, expired ones marked, with ISO dates and the adder email", async () => {
    const created = new Date('2026-11-01T00:00:00Z');
    selects = [
      [
        { id: 'i1', email: 'new@acme.com', role: 'admin', createdAt: created, expiresAt: new Date('2026-11-15T00:00:00Z'), expired: false, invitedBy: null },
        { id: 'i2', email: 'old@acme.com', role: 'member', createdAt: created, expiresAt: new Date('2026-11-02T00:00:00Z'), expired: true, invitedBy: 'a@acme.com' },
        { id: 'i3', email: 'legacy@acme.com', role: 'member', createdAt: created, expiresAt: null, expired: false, invitedBy: null },
      ],
    ];
    expect(await listPendingMembers(SINGLE_ORG_ID)).toEqual([
      { id: 'i1', email: 'new@acme.com', role: 'admin', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-15T00:00:00.000Z', status: 'pending', invitedBy: null },
      { id: 'i2', email: 'old@acme.com', role: 'member', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-02T00:00:00.000Z', status: 'expired', invitedBy: 'a@acme.com' },
      { id: 'i3', email: 'legacy@acme.com', role: 'member', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: null, status: 'pending', invitedBy: null },
    ]);
    // Scoped to the org; expired rows included, so no expiry filter.
    expect(selectWheres[0]).toBe('("app"."org_invites"."org_id" = $1 and "app"."org_invites"."status" = $2)');
  });
});

describe('preAddMember', () => {
  it('adds a lowercased email with its role, under the role lock, and audits it', async () => {
    selects = [[row('admin', 'admin')], [], []];
    const pending = await preAddMember('Admin@Acme.com', { email: ' New@Acme.COM ', role: 'admin' }, SINGLE_ORG_ID);

    expect(pending).toMatchObject({ email: 'new@acme.com', role: 'admin', invitedBy: 'admin@acme.com' });
    expect(executed()[0]).toContain('pg_advisory_xact_lock');
    expect(inserts(orgInvites)[0].values).toEqual({ orgId: SINGLE_ORG_ID, email: 'new@acme.com', role: 'admin', invitedBy: 'admin' });
    expect(inserts(auditEvents)[0].values).toEqual({
      orgId: SINGLE_ORG_ID,
      actorEmail: 'admin@acme.com',
      action: 'user.add',
      target: 'new@acme.com',
      metadata: { role: 'admin' },
    });
  });

  it('refuses an email the sign-in policy would never let in, before touching the database', async () => {
    await expect(preAddMember('admin@acme.com', { email: 'x@evil.com', role: 'member' }, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 400 });
    expect(transactions).toBe(0);
  });

  it("multi-tenant, adds any address to another org, but keeps the policy for the deployment's own", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    try {
      const { preAddOrgMember } = await import('./org-members');
      vi.mocked(preAddOrgMember).mockResolvedValueOnce({} as never);
      await preAddMember('admin@acme.com', { email: ' New@Gmail.com ', role: 'member' }, OTHER_ORG);
      expect(preAddOrgMember).toHaveBeenLastCalledWith('admin@acme.com', 'new@gmail.com', 'member', OTHER_ORG);
      await expect(preAddMember('admin@acme.com', { email: 'not-an-address', role: 'member' }, OTHER_ORG)).rejects.toMatchObject({ status: 400 });
      await expect(preAddMember('admin@acme.com', { email: 'x@evil.com', role: 'member' }, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 400 });
      expect(transactions).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('single-tenant, keeps the policy for another org too', async () => {
    await expect(preAddMember('admin@acme.com', { email: 'x@evil.com', role: 'member' }, OTHER_ORG)).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a +tag address, which email-link sign-in never sends a link to', async () => {
    await expect(preAddMember('admin@acme.com', { email: 'bob+x@acme.com', role: 'member' }, SINGLE_ORG_ID)).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/"\+" before the @/),
    });
    expect(transactions).toBe(0);
  });

  it.each([
    ['an existing user', row('new', 'member'), /already a user/],
    ['a disabled user', row('new', 'member', { disabledAt: new Date('2026-11-02T12:00:00Z') }), /is disabled/],
  ])('refuses %s with 409', async (_name, existing, message) => {
    selects = [[row('admin', 'admin')], [existing]];
    await expect(preAddMember('admin@acme.com', { email: 'new@acme.com', role: 'member' }, SINGLE_ORG_ID)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(message),
    });
    expect(writes()).toEqual([]);
  });

  it('refuses a second add for an email already waiting', async () => {
    selects = [[row('admin', 'admin')], [], [{ id: 'i1', expired: false }]];
    await expect(preAddMember('admin@acme.com', { email: 'new@acme.com', role: 'member' }, SINGLE_ORG_ID)).rejects.toMatchObject({
      status: 409,
      message: 'new@acme.com is already added and waiting to sign in',
    });
    expect(writes()).toEqual([]);
  });

  it('points to Resend for an email whose add expired', async () => {
    selects = [[row('admin', 'admin')], [], [{ id: 'i1', expired: true }]];
    await expect(preAddMember('admin@acme.com', { email: 'new@acme.com', role: 'member' }, SINGLE_ORG_ID)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/expired\. Resend it/),
    });
    expect(writes()).toEqual([]);
  });

  it('leaves the expiry to the column default and returns it', async () => {
    selects = [[row('admin', 'admin')], [], []];
    const pending = await preAddMember('admin@acme.com', { email: 'new@acme.com', role: 'member' }, SINGLE_ORG_ID);
    expect(inserts(orgInvites)[0].values).not.toHaveProperty('expiresAt');
    expect(pending).toMatchObject({ status: 'pending', expiresAt: null });
  });

  it('adds a removed person again', async () => {
    selects = [[row('admin', 'admin')], [row('new', 'member', { disabledAt: new Date('2026-11-02T12:00:00Z'), removedAt: new Date('2026-11-02T12:00:00Z') })], []];
    await preAddMember('admin@acme.com', { email: 'new@acme.com', role: 'member' }, SINGLE_ORG_ID);
    expect(inserts(orgInvites)).toHaveLength(1);
  });

  it.each([
    ['an admin granting owner', [row('admin', 'admin')], 'owner'],
    ['a member', [row('member', 'member')], 'member'],
    ['a removed admin', [row('admin', 'admin', { disabledAt: new Date('2026-11-02T12:00:00Z'), removedAt: new Date('2026-11-02T12:00:00Z') })], 'member'],
    ['an unknown actor', [], 'member'],
  ] as const)('refuses %s with 403', async (_name, actor, role) => {
    selects = [[...actor]];
    await expect(preAddMember('admin@acme.com', { email: 'new@acme.com', role }, SINGLE_ORG_ID)).rejects.toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });
});

describe('revokePendingMember', () => {
  it('marks the add revoked and audits it', async () => {
    selects = [[row('admin', 'admin')], [{ id: 'i1', email: 'new@acme.com', role: 'member' }]];
    updated = new Map([[orgInvites, [{ id: 'i1' }]]]);
    await revokePendingMember('admin@acme.com', 'i1', SINGLE_ORG_ID);
    expect(updates(orgInvites)[0]).toMatchObject({ values: { status: 'revoked' }, params: ['i1', SINGLE_ORG_ID, 'pending'] });
    expect(inserts(auditEvents)[0].values).toMatchObject({ action: 'user.add_revoke', target: 'new@acme.com' });
  });

  it('is 404, unaudited, when a racing accept or decline closed the add first: the update only matches a pending row', async () => {
    selects = [[row('admin', 'admin')], [{ id: 'i1', email: 'new@acme.com', role: 'member' }]];
    await expect(revokePendingMember('admin@acme.com', 'i1', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
    expect(updates(orgInvites)[0].sql).toContain('"app"."org_invites"."status" = $3');
    expect(inserts(auditEvents)).toEqual([]);
  });

  it('only lets an owner cancel adding an owner', async () => {
    selects = [[row('admin', 'admin')], [{ id: 'i1', email: 'new@acme.com', role: 'owner' }]];
    await expect(revokePendingMember('admin@acme.com', 'i1', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });

  it('answers 404 to an admin and 403 to a non-admin for a missing add', async () => {
    selects = [[row('admin', 'admin')], []];
    await expect(revokePendingMember('admin@acme.com', 'i1', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
    selects = [[row('member', 'member')], []];
    await expect(revokePendingMember('member@acme.com', 'i1', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });
});

describe('resendPendingMember', () => {
  const renewed = { id: 'i1', email: 'new@acme.com', role: 'member', createdAt: new Date('2026-11-01T00:00:00Z'), expiresAt: new Date('2026-11-27T00:00:00Z') };

  it('restarts the expiry on the database clock, under the role lock, and audits it', async () => {
    selects = [[row('admin', 'admin')], [{ id: 'i1', email: 'new@acme.com', role: 'member', invitedBy: 'owner@acme.com' }]];
    updated = new Map([[orgInvites, [renewed]]]) as typeof updated;
    const pending = await resendPendingMember('Admin@Acme.com', 'i1', SINGLE_ORG_ID);

    expect(pending).toEqual({
      id: 'i1',
      email: 'new@acme.com',
      role: 'member',
      createdAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-11-27T00:00:00.000Z',
      status: 'pending',
      invitedBy: 'owner@acme.com',
    });
    expect(executed()[0]).toContain('pg_advisory_xact_lock');
    // Any pending add, expired or not: no expiry filter.
    expect(selectWheres[1]).toBe('("app"."org_invites"."id" = $1 and "app"."org_invites"."org_id" = $2 and "app"."org_invites"."status" = $3)');
    const [update] = updates(orgInvites);
    expect(update.params).toEqual(['i1', SINGLE_ORG_ID, 'pending']);
    expect(dialect.sqlToQuery((update.values as { expiresAt: Query }).expiresAt)).toMatchObject({ sql: 'now() + make_interval(days => $1)', params: [14] });
    expect(inserts(auditEvents)[0].values).toEqual({
      orgId: SINGLE_ORG_ID,
      actorEmail: 'admin@acme.com',
      action: 'user.add_resend',
      target: 'new@acme.com',
      metadata: { role: 'member', expiresAt: '2026-11-27T00:00:00.000Z' },
    });
  });

  it("can't reach another org's add: the lookup is scoped to the admin's org", async () => {
    selects = [[row('admin', 'admin')], []];
    await expect(resendPendingMember('admin@acme.com', 'org-b-invite', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
    expect(selectWheres[1]).toContain('"org_invites"."org_id" = $2');
    expect(writes()).toEqual([]);
  });

  it("is 403 in another org for someone who isn't a member there", async () => {
    const { orgActor } = await import('./org-members');
    vi.mocked(orgActor).mockResolvedValueOnce(null);
    await expect(resendPendingMember('admin@acme.com', 'i1', OTHER_ORG)).rejects.toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });

  it('only lets an owner resend an owner add, and is 403 for a non-admin', async () => {
    selects = [[row('admin', 'admin')], [{ id: 'i1', email: 'new@acme.com', role: 'owner', invitedBy: null }]];
    await expect(resendPendingMember('admin@acme.com', 'i1', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 403 });
    selects = [[row('member', 'member')], []];
    await expect(resendPendingMember('member@acme.com', 'i1', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 403 });
    expect(writes()).toEqual([]);
  });
});

describe('revokePendingMember: org scope', () => {
  it("can't reach another org's add", async () => {
    selects = [[row('admin', 'admin')], []];
    await expect(revokePendingMember('admin@acme.com', 'org-b-invite', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
    expect(selectWheres[1]).toContain('"org_invites"."org_id" = $2');
    expect(writes()).toEqual([]);
  });
});

describe('acceptPendingMember', () => {
  it("still signs in when joining other orgs fails", async () => {
    acceptOrgInvites.mockRejectedValueOnce(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    selects = [[]];
    await expect(acceptPendingMember('bob@acme.com')).resolves.toBeNull();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('does nothing, without a transaction, when nothing is pending', async () => {
    selects = [[]];
    expect(await acceptPendingMember('bob@acme.com')).toBeNull();
    expect(transactions).toBe(0);
    // Still joins any other org that added them.
    expect(acceptOrgInvites).toHaveBeenCalledWith('bob@acme.com');
  });

  it("multi-tenant, applies the deployment's add but leaves other orgs' adds for the invitee to accept", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    acceptOrgInvites.mockClear();
    try {
      selects = [[{ id: 'i1' }], [{ id: 'i1', role: 'member' }], []];
      expect(await acceptPendingMember('bob@acme.com')).toBe('member');
      expect(acceptOrgInvites).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('applies the pending role at first sign-in and marks the add accepted', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', role: 'admin' }], []];
    expect(await acceptPendingMember('Bob@Acme.com')).toBe('admin');
    expect(acceptOrgInvites).toHaveBeenCalledWith('bob@acme.com');

    const [profile] = inserts(profiles);
    expect(profile.values).toEqual({ email: 'bob@acme.com', role: 'admin' });
    expect(profile.conflict?.set).toMatchObject({ role: 'admin', disabledAt: null, removedAt: null });
    expect(updates(orgInvites)[0]).toMatchObject({ values: { status: 'accepted', acceptedAt: expect.any(Date) }, params: ['i1', SINGLE_ORG_ID] });
    expect(inserts(auditEvents)[0].values).toMatchObject({ action: 'user.add_accept', target: 'bob@acme.com', metadata: { role: 'admin' } });
    expect(executed().some((sql) => sql.includes('pg_notify'))).toBe(true);
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('only matches open adds (pending, not expired), before and under the lock', async () => {
    selects = [[{ id: 'i1' }], []];
    await acceptPendingMember('bob@acme.com');
    expect(selectWheres).toHaveLength(2);
    expect(selectWheres[1]).toContain('"app"."profiles"."id" = "app"."org_invites"."invited_by"');
    expect(selectWheres[1]).toContain('"app"."profiles"."disabled_at" IS NULL');
    expect(selectWheres[1]).toContain('"app"."profiles"."removed_at" IS NULL');
    for (const sql of selectWheres) {
      expect(sql).toContain('"org_invites"."status" = ');
      expect(sql).toContain('"org_invites"."expires_at" is null or "app"."org_invites"."expires_at" > now()');
    }
  });

  it('brings a removed person back', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', role: 'member' }], [row('bob', 'member', { disabledAt: new Date('2026-11-02T12:00:00Z'), removedAt: new Date('2026-11-02T12:00:00Z') })]];
    expect(await acceptPendingMember('bob@acme.com')).toBe('member');
    expect(inserts(profiles)[0].conflict?.set).toMatchObject({ disabledAt: null, removedAt: null });
  });

  it('leaves a disabled profile disabled and the add pending', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', role: 'admin' }], [row('bob', 'member', { disabledAt: new Date('2026-11-02T12:00:00Z') })]];
    expect(await acceptPendingMember('bob@acme.com')).toBeNull();
    expect(writes()).toEqual([]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('never demotes an owner', async () => {
    selects = [[{ id: 'i1' }], [{ id: 'i1', role: 'member' }], [row('bob', 'owner')]];
    expect(await acceptPendingMember('bob@acme.com')).toBe('owner');
    expect(inserts(profiles)[0].conflict?.set).toMatchObject({ role: 'owner' });
  });

  it('does nothing when the add was cancelled before the lock was taken', async () => {
    selects = [[{ id: 'i1' }], []];
    expect(await acceptPendingMember('bob@acme.com')).toBeNull();
    expect(writes()).toEqual([]);
  });
});

describe('canReturnViaPendingAdd', () => {
  it('is true only for a removed profile with an open add', async () => {
    selects = [[{ id: 'i1' }]];
    expect(await canReturnViaPendingAdd('Bob@Acme.com')).toBe(true);
    expect(selectWheres[0]).toContain('"org_invites"."expires_at" is null or "app"."org_invites"."expires_at" > now()');
    expect(selectWheres[0]).toContain('"profiles"."removed_at" is not null');
    selects = [[]];
    expect(await canReturnViaPendingAdd('bob@acme.com')).toBe(false);
  });
});

describe('removeMember', () => {
  // Every table with an owning user column. The rest that name a user are
  // history or personal and stay (see removeMember's doc comment).
  const OWNED: [unknown, string][] = [
    [workflows, 'userId'],
    [sessions, 'userId'],
    [dashboards, 'userId'],
    [decks, 'userId'],
    [scheduledQueries, 'userId'],
    [labels, 'ownerUserId'],
  ];

  function arrange(target = row('bob', 'member'), activeOwners = 1) {
    // actor, target, successor, orgs only they own, orgs where they own content, then the active-owner count.
    selects = [[row('owner', 'owner')], [target], [row('carol', 'admin')], [], [], [{ activeOwners }]];
  }

  it('hands every owned table to the successor, revokes tokens, disables and audits', async () => {
    arrange();
    updated = new Map<unknown, { id: string }[]>([
      [workflows, [{ id: 'w1' }, { id: 'w2' }]],
      [sessions, [{ id: 's1' }, { id: 's2' }, { id: 's3' }]],
      [dashboards, [{ id: 'd1' }]],
      [decks, []],
      [scheduledQueries, [{ id: 'q1' }]],
      [labels, [{ id: 'l1' }]],
      [apiTokens, [{ id: 't1' }, { id: 't2' }]],
    ]);

    updated.set(orgMemberships, [{ id: 'm-1' }]);
    const result = await removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID);
    // Their memberships in every other org end with the account.
    expect(steps.find((s) => s.kind === 'delete' && s.table === orgMemberships)).toMatchObject({ params: ['bob'] });

    expect(result).toEqual({
      reassigned: { workflows: 2, sessions: 3, dashboards: 1, decks: 0, papers: 0, scheduledQueries: 1, labels: 1 },
      revokedTokens: 2,
    });
    for (const [table, column] of OWNED) {
      const [update] = updates(table);
      expect(update.values).toEqual({ [column]: 'carol' });
      expect(update.params).toEqual(['bob', SINGLE_ORG_ID]);
    }
    expect(updates(apiTokens)[0]).toMatchObject({ values: { revokedAt: expect.any(Date) }, params: ['bob'] });
    expect(updates(apiTokens)[0].sql).toContain('"revoked_at" is null');
    expect(updates(shareLinks)).toEqual([expect.objectContaining({ values: { isActive: false }, sql: '"app"."share_links"."created_by" = $1', params: ['bob'] })]);
    expect(updates(profiles)[0]).toMatchObject({
      values: { role: 'member', disabledAt: expect.any(Date), removedAt: expect.any(Date) },
      params: ['bob'],
    });
    expect(updates(orgInvites)[0]).toMatchObject({ values: { status: 'revoked' }, params: [SINGLE_ORG_ID, 'bob@acme.com', 'pending'] });
    expect(updates(orgInvites)).toContainEqual(expect.objectContaining({
      values: { status: 'revoked' },
      sql: '("app"."org_invites"."invited_by" = $1 and "app"."org_invites"."status" = $2)',
      params: ['bob', 'pending'],
    }));
    expect(inserts(auditEvents)[0].values).toEqual({
      orgId: SINGLE_ORG_ID,
      actorEmail: 'owner@acme.com',
      action: 'user.remove',
      target: 'bob@acme.com',
      metadata: { role: 'member', reassignedTo: 'carol@acme.com', reassigned: result.reassigned, revokedTokens: 2, leftOrgs: 1 },
    });
    expect(executed().some((sql) => sql.includes('pg_notify'))).toBe(true);
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('makes the successor owner of the workflows (membership rows) before moving them', async () => {
    arrange();
    await removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID);

    const moved = steps.findIndex((s) => s.kind === 'update' && s.table === workflows);
    const [insert, remove] = steps.filter((s) => s.kind === 'execute' && s.sql!.includes('workflow_members'));
    expect(insert.sql).toContain('INSERT INTO "app"."workflow_members"');
    expect(insert.sql).toContain("ON CONFLICT (workflow_id, user_id) DO UPDATE SET role = 'owner'");
    expect(insert.params).toEqual(['carol', 'bob', SINGLE_ORG_ID]);
    expect(remove.sql).toContain('DELETE FROM "app"."workflow_members"');
    expect(remove.params).toEqual(['bob', 'bob', SINGLE_ORG_ID]);
    expect(steps.indexOf(insert)).toBeLessThan(moved);
    expect(steps.indexOf(remove)).toBeLessThan(moved);
  });

  it('revokes every deck, workflow and chat/paper grant so re-adding the account cannot restore access', async () => {
    arrange();
    await removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID);

    for (const [table, name] of [[deckShares, 'deck_shares'], [workflowMembers, 'workflow_members'], [sessionMembers, 'session_members']] as const) {
      const grants = steps.filter((s) => s.kind === 'delete' && s.table === table);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({ sql: `"app"."${name}"."user_id" = $1`, params: ['bob'] });
      expect(steps.indexOf(grants[0])).toBeGreaterThan(steps.findIndex((s) => s.kind === 'update' && s.table === workflows));
    }
  });

  it('keeps an already-disabled target their original disabled date', async () => {
    const since = new Date('2026-01-01T00:00:00Z');
    arrange(row('bob', 'member', { disabledAt: since }));
    await removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID);
    expect(updates(profiles)[0].values).toMatchObject({ disabledAt: since });
  });

  it("refuses while they're the only owner of another org, before any write", async () => {
    selects = [[row('owner', 'owner')], [row('bob', 'member')], [row('carol', 'admin')], [{ name: 'Acme Freight' }]];
    const removal = removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID);
    await expect(removal).rejects.toMatchObject({ status: 409, message: expect.stringContaining('only owner of Acme Freight') });
    // Disabling instead would leave the org with no usable owner too.
    await expect(removal).rejects.toMatchObject({ message: expect.not.stringMatching(/disable/i) });
    expect(writes()).toEqual([]);
    expect(executed().filter((sql) => !sql.includes('pg_advisory_xact_lock'))).toEqual([]);
  });

  it('counts only an enabled co-owner as another owner, in orgs other than this one', async () => {
    arrange();
    await removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID);
    const soleOwner = selectWheres[3];
    expect(soleOwner).toContain('"app"."org_memberships"."org_id" <> ');
    expect(soleOwner).toContain("other.role = 'owner' AND other.profile_id <> ");
    expect(soleOwner).toContain('p.disabled_at IS NULL');
  });

  it.each([
    ['sessions', 'user_id'],
    ['dashboards', 'user_id'],
    ['workflows', 'user_id'],
    ['decks', 'user_id'],
    ['scheduled_queries', 'user_id'],
    ['labels', 'owner_user_id'],
  ])('refuses, before any write, while they own %s in another org', async (table, column) => {
    selects = [[row('owner', 'owner')], [row('bob', 'member')], [row('carol', 'admin')], [], [{ name: 'Acme Freight' }]];
    await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('bob@acme.com still owns content in Acme Freight'),
    });
    // Any org but this one, member there or not (no membership join).
    const content = selectWheres[4];
    expect(content).toContain('"app"."organizations"."id" <> ');
    expect(content).toContain(`EXISTS (SELECT 1 FROM "app"."${table}" WHERE "app"."${table}"."${column}" = `);
    expect(content).toContain(`"app"."${table}"."org_id" = "app"."organizations"."id")`);
    expect(content).not.toContain('org_memberships');
    expect(writes()).toEqual([]);
    expect(executed().filter((sql) => !sql.includes('pg_advisory_xact_lock'))).toEqual([]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('removes them once their content elsewhere has been handed over', async () => {
    arrange();
    await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).resolves.toBeDefined();
    expect(selectWheres[4]).toContain('"app"."organizations"."id" <> ');
    expect(updates(profiles)[0].values).toMatchObject({ removedAt: expect.any(Date) });
    expect(inserts(auditEvents)[0].values).toMatchObject({ action: 'user.remove' });
  });

  it('refuses when no active owner would remain', async () => {
    arrange(row('owner2', 'owner'), 0);
    await expect(removeMember('owner@acme.com', 'owner2', 'carol', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 409 });
    expect(inserts(auditEvents)).toEqual([]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown target', [[row('owner', 'owner')], []], 404],
    ['an already removed target', [[row('owner', 'owner')], [row('bob', 'member', { removedAt: new Date('2026-11-02T12:00:00Z') })]], 404],
    ['an unknown successor', [[row('owner', 'owner')], [row('bob', 'member')], []], 400],
    ['a removed successor', [[row('owner', 'owner')], [row('bob', 'member')], [row('carol', 'admin', { removedAt: new Date('2026-11-02T12:00:00Z') })]], 400],
    ['an admin removing an owner', [[row('admin', 'admin')], [row('owner', 'owner')], [row('carol', 'admin')]], 403],
    ['a member', [[row('member', 'member')], [row('bob', 'member')], [row('carol', 'admin')]], 403],
    ['a removed actor', [[row('admin', 'admin', { removedAt: new Date('2026-11-02T12:00:00Z'), disabledAt: new Date('2026-11-02T12:00:00Z') })]], 403],
  ] as const)('refuses %s with no writes', async (_name, results, status) => {
    selects = results.map((r) => [...r]);
    await expect(removeMember('x@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).rejects.toMatchObject({ status });
    expect(writes()).toEqual([]);
    expect(executed().filter((sql) => !sql.includes('pg_advisory_xact_lock'))).toEqual([]);
  });

  describe('multi-tenant', () => {
    const stranger = (id: string, role: ProfileRole) => ({ ...row(id, role), email: id + '@gmail.com' });
    beforeEach(() => {
      vi.stubEnv('MULTI_TENANT', 'true');
      return () => vi.unstubAllEnvs();
    });

    it.each([
      ['target, like an unknown one', [[row('owner', 'owner')], [stranger('bob', 'member')]], 404],
      ['successor, like an unknown one', [[row('owner', 'owner')], [row('bob', 'member')], [stranger('carol', 'admin')]], 400],
    ] as const)("refuses another tenant's account as %s, with no writes", async (_name, results, status) => {
      selects = results.map((r) => [...r]);
      await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).rejects.toMatchObject({ status });
      expect(writes()).toEqual([]);
      expect(executed().filter((sql) => !sql.includes('pg_advisory_xact_lock'))).toEqual([]);
    });

    it('still removes an account the sign-in policy admits', async () => {
      arrange();
      await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).resolves.toBeDefined();
      expect(updates(profiles)[0].values).toMatchObject({ removedAt: expect.any(Date) });
    });

    describe('first-run, with two owners', () => {
      beforeEach(() => {
        firstRun.owners = ['owner@acme.com', 'carol@acme.com'];
      });

      it('removes the disabled one, whom the active-owner policy no longer admits', async () => {
        selects = [[row('owner', 'owner')], [row('bob', 'owner', { disabledAt: new Date() })], [row('carol', 'owner')], [], [], [{ activeOwners: 2 }]];
        await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).resolves.toBeDefined();
        expect(updates(profiles)[0].values).toMatchObject({ removedAt: expect.any(Date) });
      });

      it("still 404s another tenant's account", async () => {
        selects = [[row('owner', 'owner')], [stranger('bob', 'member')]];
        await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).rejects.toMatchObject({ status: 404 });
        expect(writes()).toEqual([]);
      });
    });
  });

  it('single-tenant, removes any profile (every account is in the org)', async () => {
    selects = [[row('owner', 'owner')], [{ ...row('bob', 'member'), email: 'bob@gmail.com' }], [row('carol', 'admin')], [], [], [{ activeOwners: 1 }]];
    await expect(removeMember('owner@acme.com', 'bob', 'carol', SINGLE_ORG_ID)).resolves.toBeDefined();
  });
});
