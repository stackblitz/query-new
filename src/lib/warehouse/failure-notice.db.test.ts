import { afterAll, describe, expect, it, vi } from 'vitest';

// The cache is dropped by store.ts on every save in this process; no LISTEN connection to close.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => {},
}));

/**
 * The admins' notice of a failing connection (W.12) against a real,
 * migrated Postgres: once per failing episode (failure_notified_at), to the
 * org's enabled admins only, again after a success ends the episode, and sent
 * by the query health tracker itself. Runs only with CONNECTION_STATE_DB_TESTS=1
 * and a database (DATABASE_URL or DATABASE_*).
 */
describe.runIf(process.env.CONNECTION_STATE_DB_TESTS === '1')('failing connection notices against Postgres', async () => {
  const { db, getPool, getLockPool } = await import('@/lib/db');
  const { and, eq, inArray } = await import('drizzle-orm');
  const { auditEvents, connectionState, notifications, orgConfigVersions, orgMemberships, orgSecrets, organizations, profiles } = await import('@/lib/db/schema');
  const { getLatestOrgConfigVersion, seedOrgConfigIfEmpty } = await import('@/lib/org-config/store');
  const { storedConnections } = await import('@/app/api/admin/databases/shared');
  const { connectionFingerprint, recordQueryHealth } = await import('./connection-state');
  const { trackQueryHealth } = await import('./query-health');
  const { CONNECTION_FAILING_NOTIFICATION_TYPE, notifyConnectionFailing } = await import('./failure-notice');

  const tag = crypto.randomUUID().slice(0, 8);
  const created = { orgs: [] as string[], users: [] as string[] };
  const ACTOR = 'failure-notice-db-test@example.test';

  const orgYaml = `connections:
  finance:
    type: snowflake
    label: Finance
    description: Marts.
    default: true
    account: acct-a
    username: SVC
    warehouse: WH
    database: D
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
  app_db:
    type: postgres
    label: Product database
    description: Live app tables.
    host: db.example.com
    database: app
    user: qn_reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:PG }
`;

  async function member(orgId: string, role: 'owner' | 'admin' | 'member', disabled = false): Promise<string> {
    const [p] = await db
      .insert(profiles)
      .values({ email: `fnotice-${tag}-${created.users.length}@example.test`, ...(disabled && { disabledAt: new Date() }) })
      .returning({ id: profiles.id });
    created.users.push(p.id);
    await db.insert(orgMemberships).values({ orgId, profileId: p.id, role });
    return p.id;
  }

  /** An org with the two connections, an owner and an admin, a member, and a disabled admin. */
  async function org() {
    const [o] = await db.insert(organizations).values({ slug: `fnotice-${crypto.randomUUID()}`, name: 'Failure notice test org' }).returning({ id: organizations.id });
    created.orgs.push(o.id);
    await seedOrgConfigIfEmpty(o.id, { orgYaml, actor: ACTOR });
    const admins = [await member(o.id, 'owner'), await member(o.id, 'admin')];
    await member(o.id, 'member');
    await member(o.id, 'admin', true);
    return { orgId: o.id, admins };
  }

  const fingerprint = async (orgId: string, id: string) => {
    const connection = storedConnections((await getLatestOrgConfigVersion(orgId))!).connections.find((c) => c.id === id)!;
    return (await connectionFingerprint(orgId, connection))!;
  };
  // A past day: the notice adds the date to a time not of today.
  const at = (minute: number) => new Date(Date.UTC(2025, 5, 1, 9, minute));
  const fail = (orgId: string, fp: string, minute: number) => recordQueryHealth(orgId, 'finance', fp, { ok: false, code: 'SQLSTATE 28P01' }, at(minute));
  const sent = (orgId: string) => db.select().from(notifications).where(eq(notifications.orgId, orgId));
  const notifiedAt = async (orgId: string, id: string) =>
    (await db.select().from(connectionState).where(and(eq(connectionState.orgId, orgId), eq(connectionState.connectionId, id))))[0]?.failureNotifiedAt ?? null;

  afterAll(async () => {
    if (created.orgs.length) {
      await db.delete(notifications).where(inArray(notifications.orgId, created.orgs));
      await db.delete(connectionState).where(inArray(connectionState.orgId, created.orgs));
      await db.delete(orgMemberships).where(inArray(orgMemberships.orgId, created.orgs));
      await db.delete(orgSecrets).where(inArray(orgSecrets.orgId, created.orgs));
      await db.delete(auditEvents).where(inArray(auditEvents.orgId, created.orgs));
      await db.delete(orgConfigVersions).where(inArray(orgConfigVersions.orgId, created.orgs));
    }
    if (created.users.length) await db.delete(profiles).where(inArray(profiles.id, created.users));
    if (created.orgs.length) await db.delete(organizations).where(inArray(organizations.id, created.orgs));
    await getPool().end();
    await getLockPool().end();
  });

  it("notifies the org's enabled admins once per failing episode, and again after a success ends it", async () => {
    const { orgId, admins } = await org();
    const other = await org();
    const fp = await fingerprint(orgId, 'finance');

    await fail(orgId, fp, 1);
    await fail(orgId, fp, 2);
    // Not failing yet: nothing to claim.
    expect(await notifyConnectionFailing(orgId, 'finance', fp)).toBe(0);
    expect(await notifiedAt(orgId, 'finance')).toBeNull();

    await fail(orgId, fp, 3);
    expect(await notifyConnectionFailing(orgId, 'finance', fp)).toBe(2);
    const first = await sent(orgId);
    expect(first.map((n) => n.userId).sort()).toEqual([...admins].sort());
    expect(first[0]).toMatchObject({
      type: CONNECTION_FAILING_NOTIFICATION_TYPE,
      title: 'Database failing: Finance',
      body: expect.stringContaining('Finance (Snowflake) failing since Jun 1, 09:03 UTC: credentials rejected (SQLSTATE 28P01).'),
      link: '/settings/admin/databases',
      isRead: false,
    });
    expect(await notifiedAt(orgId, 'finance')).toBeInstanceOf(Date);

    // Still the same episode: claimed already, however often it fails or is asked.
    expect(await notifyConnectionFailing(orgId, 'finance', fp)).toBe(0);
    await fail(orgId, fp, 4);
    expect(await notifyConnectionFailing(orgId, 'finance', fp)).toBe(0);
    expect(await sent(orgId)).toHaveLength(2);

    // A success ends it; the next one notifies again.
    await recordQueryHealth(orgId, 'finance', fp, { ok: true }, at(5));
    expect(await notifiedAt(orgId, 'finance')).toBeNull();
    for (const minute of [6, 7, 8]) await fail(orgId, fp, minute);
    expect(await notifyConnectionFailing(orgId, 'finance', fp)).toBe(2);
    expect(await sent(orgId)).toHaveLength(4);

    // Never another org's admins, and nothing claimed there.
    expect(await sent(other.orgId)).toEqual([]);
    expect(await notifyConnectionFailing(other.orgId, 'finance', fp)).toBe(0);
    expect(await sent(other.orgId)).toEqual([]);
  });

  it('claims nothing for health recorded under other settings, or a connection that is not failing', async () => {
    const { orgId } = await org();
    const fp = await fingerprint(orgId, 'finance');
    for (const minute of [1, 2, 3]) await fail(orgId, fp, minute);
    expect(await notifyConnectionFailing(orgId, 'finance', 'another-fingerprint')).toBe(0);
    expect(await notifyConnectionFailing(orgId, 'app_db', fp)).toBe(0);
    expect(await notifiedAt(orgId, 'finance')).toBeNull();
    expect(await sent(orgId)).toEqual([]);
  });

  it('notifies once when several processes claim the same episode at the same time', async () => {
    const { orgId, admins } = await org();
    const fp = await fingerprint(orgId, 'finance');
    for (const minute of [1, 2, 3]) await fail(orgId, fp, minute);
    // Each call takes its own pooled connection: replicas racing on the row, as in production.
    const notified = await Promise.all(Array.from({ length: 8 }, () => notifyConnectionFailing(orgId, 'finance', fp)));
    expect(notified.filter((n) => n > 0)).toEqual([2]);
    expect((await sent(orgId)).map((n) => n.userId).sort()).toEqual([...admins].sort());
  });

  it("is sent by the query health tracker: the third sign-in failure in a row notifies, the fourth doesn't", async () => {
    const { orgId, admins } = await org();
    const auth = new Error('Query execution failed: password authentication failed for user "qn_reader"', { cause: { code: '28P01' } });
    const start = Date.UTC(2025, 5, 1, 9, 12);
    const query = (i: number) => trackQueryHealth(orgId, 'app_db', { at: new Date(start + i * 1000) });

    for (const i of [0, 1]) await query(i)({ ok: false, error: auth });
    expect(await sent(orgId)).toEqual([]);
    await query(2)({ ok: false, error: auth });
    const notices = await sent(orgId);
    expect(notices.map((n) => n.userId).sort()).toEqual([...admins].sort());
    expect(notices[0].body).toContain('Product database (PostgreSQL) failing since Jun 1, 09:12 UTC: credentials rejected (SQLSTATE 28P01).');
    // No host, user or message: the code alone.
    expect(JSON.stringify(notices)).not.toMatch(/qn_reader|db\.example\.com|password authentication/);

    await query(3)({ ok: false, error: auth });
    expect(await sent(orgId)).toHaveLength(2);
  });
});
