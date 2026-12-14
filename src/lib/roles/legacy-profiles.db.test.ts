import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * scripts/merge-mixed-case-profiles.ts's DB half against a real, migrated
 * Postgres: the live foreign keys to profiles match the schema's; a
 * legacy profile with a lowercase twin is merged into it (memberships, read
 * markers and pins merged by their rules, owned rows moved, the legacy row deleted,
 * audited in the org); one without a twin is lowercased in place; a rerun is a
 * no-op. The unit suite has no database, so this runs only with
 * MIXED_CASE_PROFILES_DB_TESTS=1 and DATABASE_URL. It seeds its own org and
 * profiles and removes them.
 */
describe.runIf(process.env.MIXED_CASE_PROFILES_DB_TESTS === '1')('legacy mixed-case profiles against Postgres', async () => {
  const { db } = await import('@/lib/db');
  const { agentMemories, auditEvents, orgMemberships, organizations, pageViews, profiles, sessionPins, sessionReads, sessions, SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { applyLegacyProfile, catalogDrift, findLegacyProfiles } = await import('./legacy-profiles');
  const { and, eq, inArray, or } = await import('drizzle-orm');

  const RUN = crypto.randomUUID().slice(0, 8);
  const legacyEmail = `Mcp-${RUN}@Example.Test`;
  const twinEmail = `mcp-${RUN}@example.test`;
  const soloEmail = `Solo-${RUN}@Example.Test`;
  let org = '';
  let legacy = '';
  let twin = '';
  let solo = '';
  let session = '';
  // Two legacy rows of one email, merging into a twin with no memory: their
  // memories at the same path collide with each other, not with the twin.
  const chainTwinEmail = `chain-${RUN}@example.test`;
  let chainTwin = '';
  let chainFirst = '';
  let chainSecond = '';
  // normalizeEmail's trim() strips a BOM; Postgres's \s doesn't match one.
  const bomEmail = `bom-${RUN}@example.test\uFEFF`;
  let bom = '';

  beforeAll(async () => {
    [{ id: org }] = await db.insert(organizations).values({ slug: `mcp-${RUN}`, name: 'Mixed-case profiles' }).returning({ id: organizations.id });
    [{ id: legacy }] = await db
      .insert(profiles)
      .values({ email: legacyEmail, role: 'admin', createdAt: new Date('2025-01-01T00:00:00Z'), signedInAt: new Date('2026-02-01T00:00:00Z') })
      .returning({ id: profiles.id });
    // Invite-made: never signed in, so not yet exempt from sign-up checks.
    [{ id: twin }] = await db.insert(profiles).values({ email: twinEmail, role: 'member' }).returning({ id: profiles.id });
    [{ id: solo }] = await db.insert(profiles).values({ email: soloEmail }).returning({ id: profiles.id });
    await db.insert(orgMemberships).values([
      { orgId: org, profileId: legacy, role: 'admin', createdAt: new Date('2025-01-02T00:00:00Z') },
      { orgId: org, profileId: twin, role: 'member' },
      { orgId: org, profileId: solo, role: 'member' },
    ]);
    [{ id: session }] = await db.insert(sessions).values({ orgId: org, userId: legacy, title: 'Legacy work' }).returning({ id: sessions.id });
    await db.insert(sessionReads).values([
      { orgId: org, userId: legacy, sessionId: session, lastViewedAt: new Date('2026-01-02T00:00:00Z') },
      { orgId: org, userId: twin, sessionId: session, lastViewedAt: new Date('2026-01-01T00:00:00Z') },
    ]);
    await db.insert(sessionPins).values([
      { orgId: org, userId: legacy, sessionId: session, createdAt: new Date('2026-01-01T00:00:00Z') },
      { orgId: org, userId: twin, sessionId: session, createdAt: new Date('2026-01-03T00:00:00Z') },
    ]);
    await db.insert(pageViews).values({ orgId: org, userId: legacy, visitedPath: '/' });
    [{ id: chainTwin }, { id: chainFirst }, { id: chainSecond }] = await db
      .insert(profiles)
      .values([
        { email: chainTwinEmail, role: 'member' },
        { email: `Chain-${RUN}@example.test`, role: 'owner', createdAt: new Date('2025-01-01T00:00:00Z') },
        { email: `CHAIN-${RUN}@example.test`, role: 'member', createdAt: new Date('2025-01-02T00:00:00Z') },
      ])
      .returning({ id: profiles.id });
    [{ id: bom }] = await db.insert(profiles).values({ email: bomEmail }).returning({ id: profiles.id });
    await db.insert(agentMemories).values([
      { orgId: org, userId: chainFirst, path: 'notes.md', content: 'first' },
      { orgId: org, userId: chainSecond, path: 'notes.md', content: 'second' },
    ]);
  });

  afterAll(async () => {
    const ids = [legacy, twin, solo, chainTwin, chainFirst, chainSecond, bom].filter(Boolean);
    if (org) await db.delete(agentMemories).where(eq(agentMemories.orgId, org));
    await db.delete(auditEvents).where(and(eq(auditEvents.orgId, SINGLE_ORG_ID), inArray(auditEvents.target, [twinEmail, soloEmail.toLowerCase(), chainTwinEmail])));
    if (ids.length) await db.delete(pageViews).where(inArray(pageViews.userId, ids));
    if (org) await db.delete(sessions).where(eq(sessions.orgId, org));
    if (org) await db.delete(auditEvents).where(eq(auditEvents.orgId, org));
    if (ids.length) await db.delete(profiles).where(inArray(profiles.id, ids));
    if (org) await db.delete(organizations).where(eq(organizations.id, org));
  });

  it("finds no foreign key to profiles the schema doesn't list", async () => {
    expect(await catalogDrift()).toEqual({ missing: [], extra: [] });
  });

  it('dry run: lists both legacy profiles, what they own and what would collide', async () => {
    const reports = (await findLegacyProfiles()).filter((r) => [legacy, solo].includes(r.profile.id));
    const merge = reports.find((r) => r.profile.id === legacy)!;
    expect(merge.decision).toEqual({ action: 'merge', target: twinEmail, survivorId: twin });
    expect(merge.owns).toMatchObject({ 'sessions.user_id': 1, 'org_memberships.profile_id': 1, 'session_reads.user_id': 1, 'session_pins.user_id': 1, 'page_views.user_id': 1 });
    expect(merge.conflicts).toEqual({ 'org_memberships (org_id)': 1, 'session_reads (session_id)': 1, 'session_pins (session_id)': 1 });
    expect(reports.find((r) => r.profile.id === solo)!.decision).toEqual({ action: 'lowercase', target: soloEmail.toLowerCase() });
  });

  it('dry run: finds every profile normalizeEmail would change, not only what SQL lower() and \\s catch', async () => {
    const [report] = (await findLegacyProfiles()).filter((r) => r.profile.id === bom);
    expect(report?.decision).toEqual({ action: 'lowercase', target: `bom-${RUN}@example.test` });
  });

  it('merges a legacy profile into its lowercase twin and deletes it, audited in the org', async () => {
    const outcome = await applyLegacyProfile(legacy);
    expect(outcome).toMatchObject({ action: 'merged', email: twinEmail, survivorId: twin, dropped: { org_memberships: 1, session_reads: 1, session_pins: 1 } });

    expect(await db.select().from(profiles).where(eq(profiles.id, legacy))).toEqual([]);
    const [survivor] = await db.select().from(profiles).where(eq(profiles.id, twin));
    expect(survivor.role).toBe('admin');
    expect(survivor.createdAt).toEqual(new Date('2025-01-01T00:00:00Z'));
    // It now holds the legacy profile's sessions, so it keeps the legacy sign-in.
    expect(survivor.signedInAt).toEqual(new Date('2026-02-01T00:00:00Z'));
    const memberships = await db.select().from(orgMemberships).where(and(eq(orgMemberships.orgId, org), eq(orgMemberships.profileId, twin)));
    expect(memberships).toEqual([expect.objectContaining({ role: 'admin', createdAt: new Date('2025-01-02T00:00:00Z') })]);
    expect((await db.select({ userId: sessions.userId }).from(sessions).where(eq(sessions.id, session)))[0].userId).toBe(twin);
    const reads = await db.select().from(sessionReads).where(eq(sessionReads.sessionId, session));
    expect(reads).toEqual([expect.objectContaining({ userId: twin, lastViewedAt: new Date('2026-01-02T00:00:00Z') })]);
    // One pin survives, dated from the earlier of the two.
    const pins = await db.select().from(sessionPins).where(eq(sessionPins.sessionId, session));
    expect(pins).toEqual([expect.objectContaining({ userId: twin, createdAt: new Date('2026-01-01T00:00:00Z') })]);
    expect((await db.select({ userId: pageViews.userId }).from(pageViews).where(eq(pageViews.orgId, org)))[0].userId).toBe(twin);

    const audits = await db.select().from(auditEvents).where(and(eq(auditEvents.orgId, org), eq(auditEvents.action, 'profile.legacy_merged')));
    expect(audits).toEqual([
      expect.objectContaining({
        actorEmail: 'system:merge-mixed-case-profiles',
        target: twinEmail,
        metadata: expect.objectContaining({ legacyProfileId: legacy, profileId: twin }),
      }),
    ]);
    // Account deletion pseudonymizes by the normalized email only.
    expect(JSON.stringify(audits[0].metadata)).not.toContain(legacyEmail);
    // The deployment org's role on profiles changed, so its audit log says so.
    const [deployment] = await db
      .select({ metadata: auditEvents.metadata })
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, SINGLE_ORG_ID), eq(auditEvents.target, twinEmail)));
    expect(deployment.metadata).toMatchObject({ roleChange: { from: 'member', to: 'admin' } });
  });

  it('lowercases a legacy profile with no twin in place', async () => {
    expect(await applyLegacyProfile(solo)).toEqual({ action: 'lowercased', email: soloEmail.toLowerCase(), orgs: [org] });
    expect((await db.select({ email: profiles.email }).from(profiles).where(eq(profiles.id, solo)))[0].email).toBe(soloEmail.toLowerCase());
  });

  it('a rerun changes nothing', async () => {
    expect(await applyLegacyProfile(legacy)).toEqual({ action: 'skipped', reason: 'profile no longer exists' });
    expect(await applyLegacyProfile(solo)).toEqual({ action: 'skipped', reason: 'already normalized' });
    expect((await findLegacyProfiles()).filter((r) => [legacy, solo, twin].includes(r.profile.id))).toEqual([]);
    const audits = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, org), or(eq(auditEvents.action, 'profile.legacy_merged'), eq(auditEvents.action, 'profile.legacy_email_normalized'))));
    expect(audits).toHaveLength(2);
  });

  it("dry run: counts a collision with an earlier merge into the same twin, and the twin's role after each", async () => {
    const reports = (await findLegacyProfiles()).filter((r) => [chainFirst, chainSecond].includes(r.profile.id));
    expect(reports.map((r) => [r.profile.id, r.decision.action, r.conflicts, r.merge?.role])).toEqual([
      [chainFirst, 'merge', {}, { from: 'member', to: 'owner' }],
      [chainSecond, 'merge', { 'agent_memories (org_id, path)': 1 }, { from: 'owner', to: 'owner' }],
    ]);
    // As predicted: apply drops the second memory.
    await applyLegacyProfile(chainFirst);
    expect(await applyLegacyProfile(chainSecond)).toMatchObject({ action: 'merged', dropped: { agent_memories: 1 } });
    expect((await db.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, chainTwin)))[0].role).toBe('owner');
  });
});
