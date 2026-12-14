import { slackEventClaims } from '@/lib/db/schema';

/**
 * Claims Slack event `eventId` for `orgId`'s app: true the first
 * time, false when any replica already claimed it, as a Slack retry or a
 * replay of the same signed request does. Run it in the org's scope (RLS).
 * Throws when the write fails.
 */
export async function claimSlackEvent(orgId: string, eventId: string): Promise<boolean> {
  // Imported lazily so importing the webhook doesn't open a pool.
  const { db } = await import('@/lib/db');
  const claimed = await db
    .insert(slackEventClaims)
    .values({ orgId, eventId })
    .onConflictDoNothing()
    .returning({ eventId: slackEventClaims.eventId });
  return claimed.length > 0;
}
