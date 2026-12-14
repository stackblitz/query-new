import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres: a platform support session that
 * stops server-side mid-session (its org suspended, its target removed or their
 * account deleted or disabled) refuses
 * every later request under its still-good cookie, as one ended by an owner
 * does, instead of running it as the platform admin in their own
 * org. A refused mutation writes no support.request row (only requests that run
 * are recorded), and /api/admin/status says why it stopped until the admin
 * leaves. It stays stopped when the org is reactivated or the member re-added
 * within its hour, and its org's owners no longer list it. Only auth, the request's cookies and headers and the role bootstrap
 * are faked, so this runs only with SUPPORT_DB_TESTS=1 and DATABASE_URL.
 */

let sessionEmail = '';
// The admin's sign-in, which their support session is bound to.
const SID = 'sid-1';
let sessionSid = SID;
const jar = new Map<string, string>();
let requestStamp = 'GET /';
vi.mock('@/auth', () => ({ auth: async () => ({ user: { email: sessionEmail }, authSessionId: sessionSid }) }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => (value ? jar.set(name, value) : jar.delete(name)),
  }),
  headers: async () => new Headers({ 'x-query-support-request': requestStamp }),
}));
vi.mock('@/lib/roles/bootstrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/roles/bootstrap')>()),
  bootstrapRoles: async () => 'initialised',
}));
// Reading the admin's own access subscribes to its changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToProfileAccessChanges: () => () => {},
}));
// An account deletion's audit log rewrite, failing while set (its sweep retries it later).
let failAuditRewrite = false;
vi.mock('@/lib/db/org-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/org-context')>();
  return {
    ...actual,
    runCrossOrg: ((reason: string, fn: () => unknown) => {
      if (failAuditRewrite && reason === "account deletion: the account's email in every org's audit log") throw new Error('rewrite down');
      return actual.runCrossOrg(reason, fn as never);
    }) as typeof actual.runCrossOrg,
  };
});

describe.runIf(process.env.SUPPORT_DB_TESTS === '1')('a platform support session stopped server-side, against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { and, eq, inArray, like, sql } = await import('drizzle-orm');
  const { auditEvents, notifications, organizations, orgMemberships, pendingAuditRewrites, profiles, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { getAuthenticatedUser } = await import('@/lib/db/helpers');
  const { signSupportToken } = await import('@/lib/impersonation-token');
  const { listLiveSupportSessions, listSupportMembers, startSupportSession } = await import('./support');
  const { leaveSupportSession } = await import('./support-session');
  const { setOrgStatus } = await import('./orgs');
  const { deleteOwnAccount, deletedUserPseudonym } = await import('@/lib/roles/account-deletion');
  const { removeOrgMember } = await import('@/lib/roles/org-members');
  const { removeMember } = await import('@/lib/roles/members');
  const { changeUserAccess } = await import('@/lib/roles/manage');
  const { invalidateProfileAccessCache } = await import('@/lib/admin');
  const { GET: status } = await import('@/app/api/admin/status/route');
  const { DELETE: leave } = await import('@/app/api/platform/orgs/[id]/support-session/route');

  const run = crypto.randomUUID().slice(0, 8);
  const OPS = `ops-${run}@example.test`;
  const created = { orgs: [] as string[], profiles: [] as string[] };

  async function org(name: string) {
    const [o] = await db.insert(organizations).values({ slug: `sup-${name}-${run}`, name }).returning({ id: organizations.id });
    created.orgs.push(o.id);
    return o.id;
  }
  async function member(orgId: string, email: string, role: 'member' | 'owner' = 'member') {
    const [p] = await db.insert(profiles).values({ email }).onConflictDoNothing().returning({ id: profiles.id });
    const id = p?.id ?? (await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.email, email)))[0].id;
    if (p) created.profiles.push(id);
    await db.insert(orgMemberships).values({ orgId, profileId: id, role });
    return id;
  }
  const rows = (orgId: string, sessionId: string) =>
    db
      .select({ action: auditEvents.action, actorEmail: auditEvents.actorEmail, how: sql<string | null>`${auditEvents.metadata}->>'how'` })
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, orgId), like(auditEvents.action, 'support.%'), sql`${auditEvents.metadata}->>'sessionId' = ${sessionId}`));
  const listed = async (orgId: string) => (await listLiveSupportSessions(orgId)).map((live) => live.sessionId);
  const supportRowsAnywhere = async (sessionId: string) =>
    (await db.select({ id: auditEvents.id }).from(auditEvents).where(sql`${auditEvents.metadata}->>'sessionId' = ${sessionId}`)).length;

  /** The admin's own org, the target org with its member, and a live session as that member, its cookie set. */
  async function liveSession(name: string) {
    const own = await org(`${name}-own`);
    await member(own, OPS);
    const target = await org(name);
    const targetEmail = `member-${name}-${run}@acme.test`;
    const targetId = await member(target, targetEmail);
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    expect(await startSupportSession({ sessionId, orgId: target, adminEmail: OPS, targetEmail, reason: 'dat-1489', expiresAt, replacing: null })).toBe('started');
    jar.set('platform-support', signSupportToken({ sessionId, target: targetEmail, actor: OPS, orgId: target, sid: SID, exp: Math.floor(expiresAt.getTime() / 1000) }));
    return { own, target, targetEmail, targetId, sessionId };
  }

  /** What getAuthenticatedUser makes of a read and of a mutation under the cookie. */
  async function asRequests() {
    const out = [];
    for (const stamp of ['GET /api/sessions', 'POST /api/dashboards']) {
      requestStamp = stamp;
      out.push(await getAuthenticatedUser());
    }
    return out;
  }

  beforeEach(() => {
    vi.stubEnv('AUTH_SECRET', 'support-db-test-secret');
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', OPS);
    sessionEmail = OPS;
    sessionSid = SID;
    jar.clear();
    requestStamp = 'GET /';
    failAuditRewrite = false;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (created.orgs.length) {
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, created.orgs));
      await db.delete(orgMemberships).where(inArray(orgMemberships.orgId, created.orgs));
      await db.delete(notifications).where(inArray(notifications.orgId, created.orgs));
      await db.delete(organizations).where(inArray(organizations.id, created.orgs));
    }
    if (created.profiles.length) {
      // An account deletion's own rows outside the test's orgs.
      await db.delete(auditEvents).where(and(eq(auditEvents.orgId, SINGLE_ORG_ID), inArray(auditEvents.target, created.profiles.map(deletedUserPseudonym))));
      // A deployment-wide removal's own row, before any rewrite renamed it.
      await db.delete(auditEvents).where(and(eq(auditEvents.orgId, SINGLE_ORG_ID), like(auditEvents.target, `%-${run}@acme.test`)));
      await db.delete(pendingAuditRewrites).where(inArray(pendingAuditRewrites.profileId, created.profiles));
      await db.delete(profiles).where(inArray(profiles.id, created.profiles));
    }
  });

  it('refuses every request once the org is suspended mid-session, auditing no refused mutation, and the banner says so until the admin leaves', async () => {
    const s = await liveSession('suspended');
    // Live: a read and an audited mutation as the member, in the target org.
    expect(await asRequests()).toEqual([
      expect.objectContaining({ email: s.targetEmail, actingOrgId: s.target, supportSessionId: s.sessionId }),
      expect.objectContaining({ email: s.targetEmail, actingOrgId: s.target, supportSessionId: s.sessionId }),
    ]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action).sort()).toEqual(['support.request', 'support.start']);

    await db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, s.target));
    // Refused (401), never the admin themselves in their own org; the mutation writes nothing, anywhere.
    expect(await asRequests()).toEqual([null, null]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action).sort()).toEqual(['support.request', 'support.start']);
    expect(await rows(s.own, s.sessionId)).toEqual([]);
    expect(await supportRowsAnywhere(s.sessionId)).toBe(2);
    expect(await (await status()).json()).toMatchObject({ isAdmin: false, impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'org-suspended' } } });

    // Leaving clears the cookie and, the session being off already, writes no end row.
    expect(await (await leave(new Request('http://localhost'), { params: Promise.resolve({ id: s.target }) })).json()).toEqual({ ended: false });
    expect(jar.has('platform-support')).toBe(false);
    expect(await supportRowsAnywhere(s.sessionId)).toBe(2);
    requestStamp = 'POST /api/dashboards';
    expect(await getAuthenticatedUser()).toEqual({ id: expect.any(String), email: OPS, authSessionId: SID });
    expect(await (await status()).json()).toMatchObject({ impersonating: null });
  });

  it('refuses every request once the target member is removed mid-session, auditing no refused mutation; leaving ends it', async () => {
    const s = await liveSession('removed');
    requestStamp = 'POST /api/dashboards';
    expect(await getAuthenticatedUser()).toMatchObject({ email: s.targetEmail, actingOrgId: s.target });

    await db.delete(orgMemberships).where(and(eq(orgMemberships.orgId, s.target), eq(orgMemberships.profileId, s.targetId)));
    expect(await asRequests()).toEqual([null, null]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action).sort()).toEqual(['support.request', 'support.start']);
    expect(await rows(s.own, s.sessionId)).toEqual([]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'member-removed' } } });

    // The org is still active, so leaving records the end, by the admin, as any end of theirs.
    expect(await (await leave(new Request('http://localhost'), { params: Promise.resolve({ id: s.target }) })).json()).toEqual({ ended: true });
    expect((await rows(s.target, s.sessionId)).filter((r) => r.action === 'support.end')).toEqual([{ action: 'support.end', actorEmail: OPS, how: 'ended' }]);
    expect(await getAuthenticatedUser()).toEqual({ id: expect.any(String), email: OPS, authSessionId: SID });
  });

  it("refuses every request once the target deletes their account mid-session, though the audit rewrite renames the session's target", async () => {
    const s = await liveSession('account');
    requestStamp = 'POST /api/dashboards';
    expect(await getAuthenticatedUser()).toMatchObject({ email: s.targetEmail, actingOrgId: s.target });

    await deleteOwnAccount({ profileId: s.targetId, email: s.targetEmail, confirmEmail: s.targetEmail });
    // The rewrite ran: the start row no longer names the member.
    const [start] = await db
      .select({ target: auditEvents.target })
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, s.target), eq(auditEvents.action, 'support.start'), sql`${auditEvents.metadata}->>'sessionId' = ${s.sessionId}`));
    expect(start.target).toBe(deletedUserPseudonym(s.targetId));

    // Refused, never the admin themselves in their own org; the mutation writes nothing.
    expect(await asRequests()).toEqual([null, null]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action).sort()).toEqual(['support.request', 'support.start']);
    expect(await rows(s.own, s.sessionId)).toEqual([]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'account-deleted' } } });
    expect(await listed(s.target)).toEqual([]);
  });

  it('stays stopped as the org suspends it when the target has also deleted their account', async () => {
    const s = await liveSession('deleted-suspended');
    await deleteOwnAccount({ profileId: s.targetId, email: s.targetEmail, confirmEmail: s.targetEmail });
    expect(await setOrgStatus(s.target, 'suspended', OPS, null)).toBe('changed');

    expect(await asRequests()).toEqual([null, null]);
    expect(await rows(s.own, s.sessionId)).toEqual([]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'org-suspended' } } });
  });

  it('stays stopped when the removed target then deletes their account, leaving no deletion row in the org', async () => {
    const s = await liveSession('removed-deleted');
    const ownerEmail = `owner-removed-deleted-${run}@acme.test`;
    const owner = await member(s.target, ownerEmail, 'owner');
    await removeOrgMember(ownerEmail, s.targetId, owner, s.target);
    await deleteOwnAccount({ profileId: s.targetId, email: s.targetEmail, confirmEmail: s.targetEmail });
    expect(await db.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.orgId, s.target), eq(auditEvents.action, 'user.delete_account')))).toEqual([]);

    expect(await asRequests()).toEqual([null, null]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'member-removed' } } });

    // Removed with no row to say so, it is still stopped, as the deletion.
    const t = await liveSession('gone-deleted');
    await db.delete(orgMemberships).where(and(eq(orgMemberships.orgId, t.target), eq(orgMemberships.profileId, t.targetId)));
    await deleteOwnAccount({ profileId: t.targetId, email: t.targetEmail, confirmEmail: t.targetEmail });
    expect(await asRequests()).toEqual([null, null]);
    expect(await (await status()).json()).toMatchObject({ support: { orgId: t.target, stopped: { why: 'account-deleted' } } });
  });

  it("refuses the session, not the email's new account, while the deletion's audit rewrite is still failing", async () => {
    const s = await liveSession('resignup');
    failAuditRewrite = true;
    await deleteOwnAccount({ profileId: s.targetId, email: s.targetEmail, confirmEmail: s.targetEmail });
    // The rewrite failed: the start row still names the email.
    const [start] = await db
      .select({ target: auditEvents.target })
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, s.target), eq(auditEvents.action, 'support.start'), sql`${auditEvents.metadata}->>'sessionId' = ${s.sessionId}`));
    expect(start.target).toBe(s.targetEmail);

    // The same email signs up again and is re-added.
    const fresh = await member(s.target, s.targetEmail);
    expect(fresh).not.toBe(s.targetId);
    expect(await asRequests()).toEqual([null, null]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'account-deleted' } } });
    expect(await listed(s.target)).toEqual([]);
  });

  it('keeps a session started before its target profile was recorded live by its email', async () => {
    const s = await liveSession('legacy');
    await db
      .update(auditEvents)
      .set({ metadata: sql`${auditEvents.metadata} - 'targetProfileId'` })
      .where(and(eq(auditEvents.orgId, s.target), sql`${auditEvents.metadata}->>'sessionId' = ${s.sessionId}`));
    expect(await asRequests()).toEqual([
      expect.objectContaining({ email: s.targetEmail, actingOrgId: s.target }),
      expect.objectContaining({ email: s.targetEmail, actingOrgId: s.target }),
    ]);
    expect(await listed(s.target)).toEqual([s.sessionId]);
  });

  it('stays stopped when a member removed from the whole deployment is re-added to the org within the hour', async () => {
    const s = await liveSession('deployment-removed');
    const [deploymentOwner, successor] = await db
      .insert(profiles)
      .values([{ email: `deploy-owner-${run}@acme.test`, role: 'owner' }, { email: `successor-${run}@acme.test` }])
      .returning({ id: profiles.id });
    created.profiles.push(deploymentOwner.id, successor.id);
    await removeMember(`deploy-owner-${run}@acme.test`, s.targetId, successor.id, SINGLE_ORG_ID);
    expect(await asRequests()).toEqual([null, null]);

    // Re-added: the same account, back in the org.
    await db.update(profiles).set({ removedAt: null, disabledAt: null }).where(eq(profiles.id, s.targetId));
    await db.insert(orgMemberships).values({ orgId: s.target, profileId: s.targetId, role: 'member' });
    expect(await asRequests()).toEqual([null, null]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'member-removed' } } });
    expect(await listed(s.target)).toEqual([]);
  });

  it('stays stopped when the suspended org is reactivated within the hour, and its owners no longer list it', async () => {
    const s = await liveSession('reactivated');
    expect(await listed(s.target)).toEqual([s.sessionId]);

    expect(await setOrgStatus(s.target, 'suspended', OPS, null)).toBe('changed');
    expect(await setOrgStatus(s.target, 'active', OPS, null)).toBe('changed');
    expect(await asRequests()).toEqual([null, null]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action)).toEqual(['support.start']);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'org-suspended' } } });
    expect(await listed(s.target)).toEqual([]);
  });

  it('stays stopped when the removed member is added back within the hour, and owners list it neither removed nor re-added', async () => {
    const s = await liveSession('readded');
    const ownerEmail = `owner-readded-${run}@acme.test`;
    const owner = await member(s.target, ownerEmail, 'owner');
    expect(await listed(s.target)).toEqual([s.sessionId]);

    await removeOrgMember(ownerEmail, s.targetId, owner, s.target);
    expect(await listed(s.target)).toEqual([]);
    await db.insert(orgMemberships).values({ orgId: s.target, profileId: s.targetId, role: 'member' });

    expect(await asRequests()).toEqual([null, null]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action)).toEqual(['support.start']);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'member-removed' } } });
    expect(await listed(s.target)).toEqual([]);
  });

  it('refuses every request once the target is disabled mid-session, though still a member, auditing no refused mutation', async () => {
    const s = await liveSession('disabled');
    requestStamp = 'POST /api/dashboards';
    expect(await getAuthenticatedUser()).toMatchObject({ email: s.targetEmail, actingOrgId: s.target });

    // Disabling is per account: the membership row stays.
    await db.update(profiles).set({ disabledAt: new Date() }).where(eq(profiles.id, s.targetId));
    invalidateProfileAccessCache();
    expect(await asRequests()).toEqual([null, null]);
    expect((await rows(s.target, s.sessionId)).map((r) => r.action).sort()).toEqual(['support.request', 'support.start']);
    expect(await rows(s.own, s.sessionId)).toEqual([]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'account-disabled' } } });
  });

  it("won't start a session as a disabled member, writing nothing", async () => {
    const target = await org('disabled-start');
    const targetEmail = `member-disabled-start-${run}@acme.test`;
    const targetId = await member(target, targetEmail);
    await member(target, `owner-disabled-start-${run}@acme.test`, 'owner');
    await db.update(profiles).set({ disabledAt: new Date() }).where(eq(profiles.id, targetId));
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    expect(await startSupportSession({ sessionId, orgId: target, adminEmail: OPS, targetEmail, reason: 'dat-1821', expiresAt, replacing: null })).toBe('not-member');
    expect(await supportRowsAnywhere(sessionId)).toBe(0);
    expect(await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.orgId, target))).toEqual([]);
  });

  it("shows a disabled member as unavailable and drops their session from its owners' list, for good once re-enabled within the hour", async () => {
    const s = await liveSession('disabled-list');
    expect(await listed(s.target)).toEqual([s.sessionId]);
    expect(await listSupportMembers(s.target)).toEqual([{ email: s.targetEmail, role: 'member', disabled: false }]);
    const [boss] = await db.insert(profiles).values({ email: `boss-disabled-list-${run}@acme.test`, role: 'owner' }).returning({ id: profiles.id });
    created.profiles.push(boss.id);

    // Disabled from the deployment's admin, its row in the deployment's org.
    await changeUserAccess(`boss-disabled-list-${run}@acme.test`, s.targetId, { disabled: true }, SINGLE_ORG_ID);
    expect(await listSupportMembers(s.target)).toEqual([{ email: s.targetEmail, role: 'member', disabled: true }]);
    expect(await listed(s.target)).toEqual([]);

    await changeUserAccess(`boss-disabled-list-${run}@acme.test`, s.targetId, { disabled: false }, SINGLE_ORG_ID);
    expect(await listSupportMembers(s.target)).toEqual([{ email: s.targetEmail, role: 'member', disabled: false }]);
    expect(await listed(s.target)).toEqual([]);
    expect(await asRequests()).toEqual([null, null]);
    expect(await (await status()).json()).toMatchObject({ impersonating: s.targetEmail, support: { orgId: s.target, stopped: { why: 'account-disabled' } } });

    // A session started after the re-enable is live.
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    expect(await startSupportSession({ sessionId, orgId: s.target, adminEmail: OPS, targetEmail: s.targetEmail, reason: 'dat-1841', expiresAt, replacing: null })).toBe('started');
    expect(await listed(s.target)).toEqual([sessionId]);
  });

  it('signing out ends the session server-side and clears the cookie, so the next sign-in, or a copy of the cookie, acts as the admin', async () => {
    const s = await liveSession('signout');
    const cookie = jar.get('platform-support')!;
    expect(await listed(s.target)).toEqual([s.sessionId]);

    // What src/auth.ts's sign-out event runs.
    await leaveSupportSession(OPS);
    expect(jar.has('platform-support')).toBe(false);
    expect((await rows(s.target, s.sessionId)).filter((r) => r.action === 'support.end')).toEqual([{ action: 'support.end', actorEmail: OPS, how: 'ended' }]);
    expect(await listed(s.target)).toEqual([]);
    requestStamp = 'POST /api/dashboards';
    expect(await getAuthenticatedUser()).toEqual({ id: expect.any(String), email: OPS, authSessionId: SID });

    jar.set('platform-support', cookie);
    expect(await getAuthenticatedUser()).toEqual({ id: expect.any(String), email: OPS, authSessionId: SID });
    expect(await (await status()).json()).toMatchObject({ impersonating: null });
    // Signing out again writes no second end row.
    await leaveSupportSession(OPS);
    expect((await rows(s.target, s.sessionId)).filter((r) => r.action === 'support.end')).toHaveLength(1);
  });

  it('a new sign-in never honours the cookie of a session that ended without a sign-out, writing no row for it', async () => {
    const s = await liveSession('resign');
    expect(await asRequests()).toEqual([
      expect.objectContaining({ email: s.targetEmail, actingOrgId: s.target }),
      expect.objectContaining({ email: s.targetEmail, actingOrgId: s.target }),
    ]);
    // The session cookie expired, or the jwt callback refused it: no sign-out
    // event, so leaveSupportSession never ran and the cookie stays. Signed in again:
    sessionSid = 'sid-2';
    expect(await asRequests()).toEqual([
      { id: expect.any(String), email: OPS, authSessionId: 'sid-2' },
      { id: expect.any(String), email: OPS, authSessionId: 'sid-2' },
    ]);
    expect(await (await status()).json()).toMatchObject({ impersonating: null });
    // Only the earlier sign-in's mutation was audited.
    expect((await rows(s.target, s.sessionId)).map((r) => r.action).sort()).toEqual(['support.request', 'support.start']);
  });

  it("drops a session from its owners' list once its member is gone, whatever removed them", async () => {
    const s = await liveSession('gone');
    expect(await listed(s.target)).toEqual([s.sessionId]);
    await db.delete(orgMemberships).where(and(eq(orgMemberships.orgId, s.target), eq(orgMemberships.profileId, s.targetId)));
    expect(await listed(s.target)).toEqual([]);
  });
});
