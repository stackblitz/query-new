import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * streamAccessHolds against a real, migrated Postgres: the
 * memberships, profiles and access-cache reads a run-events or notification
 * stream re-asks while it lives. Each case takes away one thing a fresh
 * request checks. The unit suite has no database, so this runs only with
 * STREAM_ACCESS_DB_TESTS=1 and DATABASE_URL.
 */

// The access cache subscribes to its changes; no LISTEN in tests, so each case drops it.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToProfileAccessChanges: () => () => {},
}));
// Multi-tenant, the deployment's sign-in policy admits nobody here, so losing
// an org's membership can't fall back to the deployment's org. Single-tenant,
// it admits acme.com, as streams recheck it there.
const signIn = vi.hoisted(() => ({ allowedEmailDomains: [] as string[] }));
vi.mock('@/lib/auth/config', () => ({
  getAuthSettings: async () => ({ source: 'org-config', allowedEmailDomains: signIn.allowedEmailDomains, allowedEmails: [] }),
}));
// POST/DELETE /api/admin/impersonate as the admin: their check and cookie jar.
// authSessionId: the sign-in an impersonation is started under, and honoured in.
const asAdmin = vi.hoisted(() => ({ admin: null as null | { email: string; profileId: string; orgId: string; authSessionId: string }, jar: new Map<string, string>() }));
vi.mock('@/lib/auth/require-admin', () => ({ requireAdmin: async () => asAdmin.admin }));
// A fresh request as that admin (getAuthenticatedUser); the owner claim isn't under test.
vi.mock('@/auth', () => ({ auth: async () => (asAdmin.admin ? { user: { email: asAdmin.admin.email }, authSessionId: asAdmin.admin.authSessionId } : null) }));
vi.mock('@/lib/roles/bootstrap', () => ({ bootstrapRoles: async () => 'initialised' }));
// Exit's stop row failing to write, this many times.
const audit = vi.hoisted(() => ({ failingStops: 0 }));
vi.mock('@/lib/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit')>();
  return {
    ...actual,
    recordAuditEvent: (event: Parameters<typeof actual.recordAuditEvent>[0]) =>
      event.action === 'impersonation.stop' && audit.failingStops > 0
        ? (audit.failingStops--, Promise.reject(new Error('audit down')))
        : actual.recordAuditEvent(event),
  };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (asAdmin.jar.has(name) ? { name, value: asAdmin.jar.get(name)! } : undefined),
    set: (name: string, value: string) => void (value ? asAdmin.jar.set(name, value) : asAdmin.jar.delete(name)),
  }),
}));

describe.runIf(process.env.STREAM_ACCESS_DB_TESTS === '1')('stream access re-check against Postgres', async () => {
  const { eq, inArray, and } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { organizations, orgMemberships, profiles, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { invalidateProfileAccessCache } = await import('@/lib/admin');
  const { streamAccessHolds } = await import('./stream-access');
  const { auditEvents, revokedTokens } = await import('@/lib/db/schema');
  const impersonate = await import('@/app/api/admin/impersonate/route');
  const { verifyImpersonationToken } = await import('@/lib/impersonation-token');
  const { getAuthenticatedUser } = await import('@/lib/db/helpers');

  const run = crypto.randomUUID().slice(0, 8);
  const email = {
    member: `member-${run}@acme.com`,
    admin: `admin-${run}@acme.com`,
    solo: `solo-${run}@acme.com`,
  };
  const ids = {} as Record<keyof typeof email, string>;
  let org = '';
  let otherOrg = '';

  beforeAll(async () => {
    const [o] = await db.insert(organizations).values({ slug: `stream-access-${run}`, name: 'Stream access' }).returning({ id: organizations.id });
    org = o.id;
    const [o2] = await db.insert(organizations).values({ slug: `stream-access-b-${run}`, name: 'Stream access B' }).returning({ id: organizations.id });
    otherOrg = o2.id;
    for (const key of Object.keys(email) as (keyof typeof email)[]) {
      const [row] = await db.insert(profiles).values({ email: email[key], role: 'member' }).returning({ id: profiles.id });
      ids[key] = row.id;
    }
  });

  beforeEach(async () => {
    // Every case starts with both in the org, acting in it, and enabled.
    await db.update(profiles).set({ disabledAt: null, activeOrgId: org }).where(inArray(profiles.id, [ids.member, ids.admin]));
    await db.update(profiles).set({ disabledAt: null }).where(eq(profiles.id, ids.solo));
    await db.delete(orgMemberships).where(inArray(orgMemberships.orgId, [org, otherOrg]));
    await db.insert(orgMemberships).values([
      { orgId: org, profileId: ids.member, role: 'member' },
      { orgId: org, profileId: ids.admin, role: 'admin' },
      { orgId: otherOrg, profileId: ids.admin, role: 'member' },
    ]);
    invalidateProfileAccessCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    signIn.allowedEmailDomains = [];
  });

  afterAll(async () => {
    await db.delete(auditEvents).where(inArray(auditEvents.actorEmail, [email.admin]));
    const mine = Object.values(ids);
    if (mine.length) await db.delete(profiles).where(inArray(profiles.id, mine));
    const orgs = [org, otherOrg].filter(Boolean);
    if (orgs.length) await db.delete(organizations).where(inArray(organizations.id, orgs));
  });

  // The sid getAuthenticatedUser hands a stream: the admin's sign-in.
  const member = () => ({ id: ids.member, email: email.member, authSessionId: 'sid-1' });
  const impersonating = (exp = Math.floor(Date.now() / 1000) + 3600) => ({
    id: ids.member,
    email: email.member,
    isImpersonating: true,
    realEmail: email.admin,
    realUserId: ids.admin,
    actingOrgId: org,
    impersonationToken: { sid: 'sid-1', target: email.member, actor: email.admin, orgId: org, startId: crypto.randomUUID(), exp },
    authSessionId: 'sid-1',
  });

  /**
   * Starts (POST, switching from any running one) or exits (DELETE) an
   * impersonation in `orgId` through the real route, as the admin in one tab
   * would; returns what getAuthenticatedUser would hand a stream opened then.
   */
  async function start(target: { id: string; email: string }, orgId: string) {
    asAdmin.admin = { email: email.admin, profileId: ids.admin, orgId, authSessionId: 'sid-1' };
    const res = await impersonate.POST(new Request('http://localhost/api/admin/impersonate', { method: 'POST', body: JSON.stringify({ email: target.email }) }));
    expect(res.status).toBe(200);
    const token = verifyImpersonationToken(asAdmin.jar.get('admin-impersonate'), email.admin)!;
    return { id: target.id, email: target.email, realEmail: email.admin, realUserId: ids.admin, actingOrgId: orgId, impersonationToken: token, authSessionId: 'sid-1' };
  }
  async function exit(orgId: string) {
    asAdmin.admin = { email: email.admin, profileId: ids.admin, orgId, authSessionId: 'sid-1' };
    expect((await impersonate.DELETE()).status).toBe(200);
    expect(asAdmin.jar.has('admin-impersonate')).toBe(false);
  }

  describe('multi-tenant', () => {
    beforeEach(() => {
      vi.stubEnv('MULTI_TENANT', 'true');
    });

    it('holds for a member acting in the org, and ends once they are removed from it', async () => {
      expect(await streamAccessHolds(member(), org)).toBe(true);
      await db.delete(orgMemberships).where(and(eq(orgMemberships.orgId, org), eq(orgMemberships.profileId, ids.member)));
      // In no org now: resolveOrgId's NoOrgError, which the streams take as no.
      await expect(streamAccessHolds(member(), org)).rejects.toThrow('not a member of any organization');
    });

    it('ends once the account is disabled', async () => {
      await db.update(profiles).set({ disabledAt: new Date() }).where(eq(profiles.id, ids.member));
      invalidateProfileAccessCache();
      expect(await streamAccessHolds(member(), org)).toBe(false);
    });

    it("holds an org admin's impersonation, and ends it once the admin is demoted", async () => {
      expect(await streamAccessHolds(impersonating(), org)).toBe(true);
      await db.update(orgMemberships).set({ role: 'member' }).where(and(eq(orgMemberships.orgId, org), eq(orgMemberships.profileId, ids.admin)));
      invalidateProfileAccessCache();
      expect(await streamAccessHolds(impersonating(), org)).toBe(false);
    });

    it('ends an impersonation once its target leaves the org', async () => {
      await db.delete(orgMemberships).where(and(eq(orgMemberships.orgId, org), eq(orgMemberships.profileId, ids.member)));
      expect(await streamAccessHolds(impersonating(), org)).toBe(false);
    });

    it('ends an impersonation once the admin switches to another org', async () => {
      await db.update(profiles).set({ activeOrgId: otherOrg }).where(eq(profiles.id, ids.admin));
      expect(await streamAccessHolds(impersonating(), org)).toBe(false);
    });

    it('ends an impersonation once its token expires', async () => {
      expect(await streamAccessHolds(impersonating(Math.floor(Date.now() / 1000)), org)).toBe(false);
    });

    it("ends a stream left open in another tab once the admin exits, or switches target, and not a new impersonation's", async () => {
      vi.stubEnv('AUTH_SECRET', 'stream-access-db-test');
      await db.insert(orgMemberships).values({ orgId: org, profileId: ids.solo, role: 'member' });
      const solo = { id: ids.solo, email: email.solo, authSessionId: 'sid-1' };
      try {
        const first = await start(member(), org);
        expect(await streamAccessHolds(first, org)).toBe(true);
        // Exit in another tab: this stream's cookie copy is unchanged; its stop row isn't.
        await exit(org);
        expect(await streamAccessHolds(first, org)).toBe(false);

        // A new impersonation of the same member: its own streams stay open.
        const second = await start(member(), org);
        expect(await streamAccessHolds(second, org)).toBe(true);
        expect(await streamAccessHolds(first, org)).toBe(false);

        // Switching to another target stops the previous start in the same write.
        const third = await start(solo, org);
        expect(await streamAccessHolds(second, org)).toBe(false);
        expect(await streamAccessHolds(third, org)).toBe(true);
      } finally {
        asAdmin.admin = null;
        asAdmin.jar.clear();
      }
    });
  });

  describe('single-tenant', () => {
    beforeEach(() => {
      signIn.allowedEmailDomains = ['acme.com'];
    });

    it('ends once the member is disabled, which is how single-tenant removes them', async () => {
      const solo = { id: ids.solo, email: email.solo, authSessionId: 'sid-1' };
      expect(await streamAccessHolds(solo, SINGLE_ORG_ID)).toBe(true);
      await db.update(profiles).set({ disabledAt: new Date() }).where(eq(profiles.id, ids.solo));
      invalidateProfileAccessCache();
      expect(await streamAccessHolds(solo, SINGLE_ORG_ID)).toBe(false);
    });

    it("ends an org admin's impersonation once its target is removed, which disables them", async () => {
      await db.update(profiles).set({ role: 'admin' }).where(eq(profiles.id, ids.admin));
      try {
        const asTarget = { ...impersonating(), actingOrgId: SINGLE_ORG_ID };
        asTarget.impersonationToken.orgId = SINGLE_ORG_ID;
        invalidateProfileAccessCache();
        expect(await streamAccessHolds(asTarget, SINGLE_ORG_ID)).toBe(true);
        const now = new Date();
        await db.update(profiles).set({ disabledAt: now, removedAt: now }).where(eq(profiles.id, ids.member));
        invalidateProfileAccessCache();
        expect(await streamAccessHolds(asTarget, SINGLE_ORG_ID)).toBe(false);
      } finally {
        await db.update(profiles).set({ role: 'member', removedAt: null }).where(inArray(profiles.id, [ids.admin, ids.member]));
      }
    });

    it('ends a stream left open in another tab once the admin exits', async () => {
      vi.stubEnv('AUTH_SECRET', 'stream-access-db-test');
      await db.update(profiles).set({ role: 'admin' }).where(eq(profiles.id, ids.admin));
      invalidateProfileAccessCache();
      try {
        const started = await start(member(), SINGLE_ORG_ID);
        expect(await streamAccessHolds(started, SINGLE_ORG_ID)).toBe(true);
        await exit(SINGLE_ORG_ID);
        expect(await streamAccessHolds(started, SINGLE_ORG_ID)).toBe(false);
        const again = await start(member(), SINGLE_ORG_ID);
        expect(await streamAccessHolds(again, SINGLE_ORG_ID)).toBe(true);
      } finally {
        asAdmin.admin = null;
        asAdmin.jar.clear();
        await db.update(profiles).set({ role: 'member' }).where(eq(profiles.id, ids.admin));
      }
    });

    it('runs a fresh request carrying a copy of an exited cookie as the admin, and honours a new start', async () => {
      vi.stubEnv('AUTH_SECRET', 'stream-access-db-test');
      await db.update(profiles).set({ role: 'admin' }).where(eq(profiles.id, ids.admin));
      invalidateProfileAccessCache();
      try {
        await start(member(), SINGLE_ORG_ID);
        // The cookie copied to another browser before Exit cleared this one's.
        const copied = asAdmin.jar.get('admin-impersonate')!;
        await exit(SINGLE_ORG_ID);
        asAdmin.jar.set('admin-impersonate', copied);
        expect(await getAuthenticatedUser()).toEqual({ id: ids.admin, email: email.admin, authSessionId: 'sid-1' });

        await start(member(), SINGLE_ORG_ID);
        expect(await getAuthenticatedUser()).toMatchObject({ id: ids.member, email: email.member, isImpersonating: true, realUserId: ids.admin });
      } finally {
        asAdmin.admin = null;
        asAdmin.jar.clear();
        await db.update(profiles).set({ role: 'member' }).where(eq(profiles.id, ids.admin));
      }
    });

    it("ends other tabs' streams and refuses a copied cookie on another replica when Exit's stop row fails to write", async () => {
      vi.stubEnv('AUTH_SECRET', 'stream-access-db-test');
      await db.update(profiles).set({ role: 'admin' }).where(eq(profiles.id, ids.admin));
      invalidateProfileAccessCache();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const startIds: string[] = [];
      try {
        // The first write fails, its retry lands; then both fail, and the fallback record lands.
        for (const failingStops of [1, 2]) {
          const started = await start(member(), SINGLE_ORG_ID);
          startIds.push(started.impersonationToken.startId);
          const copied = asAdmin.jar.get('admin-impersonate')!;
          audit.failingStops = failingStops;
          await exit(SINGLE_ORG_ID);
          expect(audit.failingStops).toBe(0);
          expect(await streamAccessHolds(started, SINGLE_ORG_ID)).toBe(false);
          // Another replica: no local mark of this Exit.
          globalThis._impersonationStopChecks?.clear();
          asAdmin.jar.set('admin-impersonate', copied);
          expect(await getAuthenticatedUser()).toEqual({ id: ids.admin, email: email.admin, authSessionId: 'sid-1' });
          asAdmin.jar.clear();
        }
      } finally {
        audit.failingStops = 0;
        error.mockRestore();
        asAdmin.admin = null;
        asAdmin.jar.clear();
        if (startIds.length) await db.delete(revokedTokens).where(inArray(revokedTokens.tokenId, startIds));
        await db.update(profiles).set({ role: 'member' }).where(eq(profiles.id, ids.admin));
      }
    });

    it('refuses to impersonate an email with no account, and creates no profile for it', async () => {
      vi.stubEnv('AUTH_SECRET', 'stream-access-db-test');
      await db.update(profiles).set({ role: 'admin' }).where(eq(profiles.id, ids.admin));
      invalidateProfileAccessCache();
      // Admitted by the sign-in policy, and every email is in the org single-tenant: only the missing profile refuses it.
      const nobody = `nobody-${run}@acme.com`;
      try {
        asAdmin.admin = { email: email.admin, profileId: ids.admin, orgId: SINGLE_ORG_ID, authSessionId: 'sid-1' };
        const res = await impersonate.POST(new Request('http://localhost/api/admin/impersonate', { method: 'POST', body: JSON.stringify({ email: nobody }) }));
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'User not found' });
        expect(asAdmin.jar.has('admin-impersonate')).toBe(false);
        expect(await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.email, nobody))).toEqual([]);
        expect(await db.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.target, nobody))).toEqual([]);
      } finally {
        asAdmin.admin = null;
        asAdmin.jar.clear();
        await db.delete(profiles).where(eq(profiles.email, nobody));
        await db.update(profiles).set({ role: 'member' }).where(eq(profiles.id, ids.admin));
      }
    });

    it('ends once the account is deleted (deletion clears its email)', async () => {
      const solo = { id: ids.solo, email: email.solo, authSessionId: 'sid-1' };
      await db.update(profiles).set({ email: null }).where(eq(profiles.id, ids.solo));
      invalidateProfileAccessCache();
      try {
        expect(await streamAccessHolds(solo, SINGLE_ORG_ID)).toBe(false);
      } finally {
        await db.update(profiles).set({ email: email.solo }).where(eq(profiles.id, ids.solo));
      }
    });
  });
});
