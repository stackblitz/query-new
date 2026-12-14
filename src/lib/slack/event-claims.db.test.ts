import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres: a Slack event is claimed once per
 * org however many deliveries race for it, another org's app claims its own
 * copy, and the retention pass deletes an org's claims older than a day and
 * nothing else. The unit suites mock the database, so this runs only with
 * SLACK_EVENT_CLAIMS_DB_TESTS=1 and DATABASE_URL.
 */

// The retention module reads org config; the real module would LISTEN for config saves.
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: async () => undefined }));

describe.runIf(process.env.SLACK_EVENT_CLAIMS_DB_TESTS === '1')('Slack event claims against Postgres', async () => {
  const { and, eq, inArray, sql } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const { organizations, slackEventClaims } = await import('@/lib/db/schema');
  const { runWithOrg } = await import('@/lib/db/org-context');
  const { claimSlackEvent } = await import('./event-claims');
  const { deleteOldSlackEventClaims } = await import('@/lib/scheduler/retention-purge');

  const orgs: string[] = [];
  async function org(): Promise<string> {
    const [o] = await db.insert(organizations).values({ slug: `sec-${crypto.randomUUID().slice(0, 8)}`, name: 'Slack event claims test' }).returning({ id: organizations.id });
    orgs.push(o.id);
    return o.id;
  }
  const claim = (orgId: string, eventId: string) => runWithOrg(orgId, () => claimSlackEvent(orgId, eventId));
  const eventIds = async (orgId: string) =>
    (await db.select({ eventId: slackEventClaims.eventId }).from(slackEventClaims).where(eq(slackEventClaims.orgId, orgId)).orderBy(slackEventClaims.eventId)).map((r) => r.eventId);

  afterAll(async () => {
    if (orgs.length === 0) return;
    await db.delete(slackEventClaims).where(inArray(slackEventClaims.orgId, orgs));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  });

  it('claims an event once: a retry or replay of it is not claimed again', async () => {
    const a = await org();
    expect(await claim(a, 'Ev1')).toBe(true);
    expect(await claim(a, 'Ev1')).toBe(false);
    expect(await claim(a, 'Ev2')).toBe(true);
    expect(await eventIds(a)).toEqual(['Ev1', 'Ev2']);
  });

  it('lets exactly one of several racing deliveries claim the event', async () => {
    const a = await org();
    const results = await Promise.all(Array.from({ length: 5 }, () => claim(a, 'EvRace')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await eventIds(a)).toEqual(['EvRace']);
  });

  it("claims the same event id in each org's app", async () => {
    const [a, b] = [await org(), await org()];
    expect(await claim(a, 'EvShared')).toBe(true);
    expect(await claim(b, 'EvShared')).toBe(true);
    expect(await claim(b, 'EvShared')).toBe(false);
  });

  it("deletes only the org's claims older than a day", async () => {
    const [a, b] = [await org(), await org()];
    const now = new Date();
    const aged = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    await db.insert(slackEventClaims).values([
      { orgId: a, eventId: 'EvOld', claimedAt: aged(25) },
      { orgId: a, eventId: 'EvFresh', claimedAt: aged(23) },
      { orgId: b, eventId: 'EvOld', claimedAt: aged(25) },
    ]);
    expect(await runWithOrg(a, () => deleteOldSlackEventClaims(a, now))).toBe(1);
    expect(await eventIds(a)).toEqual(['EvFresh']);
    expect(await eventIds(b)).toEqual(['EvOld']);
    // A deleted claim is gone for good: that event could run again, which is why it is kept past any retry or replay.
    expect(await claim(a, 'EvFresh')).toBe(false);
  });

  it('goes with its org', async () => {
    const a = await org();
    await claim(a, 'EvGone');
    await db.delete(organizations).where(eq(organizations.id, a));
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(slackEventClaims).where(and(eq(slackEventClaims.orgId, a), eq(slackEventClaims.eventId, 'EvGone')));
    expect(n).toBe(0);
  });

  it('has an org_isolation policy', async () => {
    const { rows } = await db.execute(sql`SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND tablename = 'slack_event_claims' AND policyname = 'org_isolation'`);
    expect(rows).toHaveLength(1);
  });
});
