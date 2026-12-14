import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The disabled check reads the access cache, which subscribes to its changes; no LISTEN in tests.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToProfileAccessChanges: () => () => {},
}));

/**
 * Which profiles open sign-up treats as existing accounts, against a real,
 * migrated Postgres. A chat invite could create a profile for any
 * typed address (and once did for every address), so a profile
 * that has never signed in is a new account: on a disposable domain it is
 * refused, and it counts against the sign-up rate limit. Signing in
 * (nextSessionToken at sign-in) makes it an existing account, and migration
 * 0093 counts as signed in every profile with evidence it did. The unit suite
 * has no database, so this runs only with SIGN_UP_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.SIGN_UP_DB_TESTS === '1')('sign-up accounts against Postgres', async () => {
  const { default: pg } = await import('pg');
  const { eq, inArray, like } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { organizations, orgMemberships, profiles, sessions } = await import('@/lib/db/schema');
  const { ensureProfile } = await import('@/lib/db/ensure-profile');
  const { allowSignUp, nextSessionToken } = await import('./session-access');
  const { signUpForTests, SIGN_UPS_PER_IP } = await import('./sign-up');
  const { loadMigrations, resolveConnectionConfig } = await import('../../../scripts/migrate.mjs');

  const run = crypto.randomUUID().slice(0, 8);
  const email = (who: string, domain = 'gmail.com') => `dat1477-${who}-${run}@${domain}`;
  const google = (address: string) => ({ user: { email: address }, profile: { email: address, email_verified: true }, provider: 'google' });
  const orgIds: string[] = [];

  beforeEach(() => {
    signUpForTests.reset();
  });

  afterAll(async () => {
    const mine = like(profiles.email, `dat1477-%-${run}@%`);
    await db.delete(sessions).where(inArray(sessions.userId, db.select({ id: profiles.id }).from(profiles).where(mine)));
    await db.delete(orgMemberships).where(inArray(orgMemberships.profileId, db.select({ id: profiles.id }).from(profiles).where(mine)));
    await db.delete(profiles).where(mine);
    if (orgIds.length > 0) await db.delete(organizations).where(inArray(organizations.id, orgIds));
  });

  it('refuses a disposable address whose profile an invite made but that never signed in', async () => {
    const address = email('invited', 'mailinator.com');
    await ensureProfile({ email: address });
    expect(await allowSignUp(google(address), '192.0.2.10', true)).toBe('/signup?error=DisposableEmail');
  });

  it('counts a never-signed-in profile against the sign-up rate limit', async () => {
    for (let i = 0; i < SIGN_UPS_PER_IP; i++) {
      const address = email(`limit${i}`);
      await ensureProfile({ email: address });
      expect(await allowSignUp(google(address), '192.0.2.11', true)).toBe(true);
    }
    const extra = email('limit-extra');
    await ensureProfile({ email: extra });
    expect(await allowSignUp(google(extra), '192.0.2.11', true)).toBe('/signup?error=SignUpRateLimited');
  });

  it('treats a profile as an existing account once it has signed in', async () => {
    const address = email('returning', 'mailinator.com');
    await ensureProfile({ email: address });
    // The jwt callback at sign-in, e.g. before the domain was listed.
    expect(await nextSessionToken({}, { email: address }, [], [], true)).toMatchObject({ email: address });
    const [row] = await db.select({ signedInAt: profiles.signedInAt }).from(profiles).where(eq(profiles.email, address));
    expect(row.signedInAt).toBeInstanceOf(Date);
    for (let i = 0; i <= SIGN_UPS_PER_IP; i++) expect(await allowSignUp(google(address), '192.0.2.12', true)).toBe(true);
  });

  it('0093 backfills profiles with evidence of a sign-in, not one only an invite made', async () => {
    const [org] = await db.insert(organizations).values({ slug: `sign-up-accounts-${run}`, name: 'Sign-up accounts' }).returning({ id: organizations.id });
    orgIds.push(org.id);
    const [member, sessionOwner, admin, invitedOnly] = await Promise.all(
      ['member', 'session-owner', 'admin', 'invited-only'].map(async (who) => (await ensureProfile({ email: email(`backfill-${who}`) })).id),
    );
    await db.insert(orgMemberships).values({ orgId: org.id, profileId: member, role: 'member' });
    await db.insert(sessions).values({ orgId: org.id, userId: sessionOwner });
    await db.update(profiles).set({ role: 'admin' }).where(eq(profiles.id, admin));
    const ids = [member, sessionOwner, admin, invitedOnly];
    await db.update(profiles).set({ signedInAt: null }).where(inArray(profiles.id, ids));

    const migration = loadMigrations().find((m: { tag: string }) => m.tag === '0093_profile_signed_in_at');
    expect(migration).toBeDefined();
    const client = new pg.Client(resolveConnectionConfig());
    await client.connect();
    try {
      await client.query(migration!.sql);
      // A rerun changes nothing.
      await client.query(migration!.sql);
    } finally {
      await client.end();
    }
    const rows = await db.select({ id: profiles.id, signedInAt: profiles.signedInAt }).from(profiles).where(inArray(profiles.id, ids));
    const signedIn = new Map(rows.map((r) => [r.id, r.signedInAt !== null]));
    expect(Object.fromEntries(ids.map((id, i) => [['member', 'sessionOwner', 'admin', 'invitedOnly'][i], signedIn.get(id)]))).toEqual({
      member: true,
      sessionOwner: true,
      admin: true,
      invitedOnly: false,
    });
  });
});
