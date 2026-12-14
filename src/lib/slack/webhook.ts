import crypto from 'crypto';
import { readCapped } from '@/lib/read-capped';
import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { organizations } from '@/lib/db/schema';
import { runWithOrg } from '@/lib/db/org-context';
import { verifySlackSignature } from './client';
import { getSlackCredentials } from './credentials';
import { claimSlackEvent } from './event-claims';
import { handleReply } from './handle-reply';

// Slack Events API requests for one org's Slack app: /api/slack/webhook/<orgId>
// for any org, /api/slack/webhook for the deployment's own. Each is verified
// with that org's signing secret, and a reply acts in that org only.

async function orgExists(orgId: string): Promise<boolean> {
  // Imported lazily so importing this module doesn't open a pool.
  const { db } = await import('@/lib/db');
  const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  return !!org;
}

/** Slack's documented replay window. */
const MAX_AGE_SECONDS = 300;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Slack's event ids are short; anything longer is not one. */
const MAX_EVENT_ID_LENGTH = 255;

/**
 * Checked against when the org has no signing secret: no request is signed
 * with it, and the HMAC costs what a wrong signature's does.
 */
const NO_ORG_SECRET = crypto.randomBytes(32).toString('hex');

/**
 * The one answer for a bad signature, an id that names no org, and an org
 * without Slack: a different one for either of the last two told
 * a caller which org ids exist.
 */
function refused(): NextResponse {
  return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
}

/** The org's Slack signing secret; none for an id that names no org, without reading or caching any config. */
async function signingSecretOf(orgId: string): Promise<string | undefined> {
  // The per-org config cache keeps an entry for every org it is asked about,
  // so an id that names no org stops here and can't grow it with random ids.
  if (!UUID_RE.test(orgId) || !(await orgExists(orgId))) return undefined;
  return (await getSlackCredentials(orgId))?.signingSecret || undefined;
}

export async function handleSlackWebhook(request: Request, orgId: string): Promise<NextResponse> {
  // Checked before anything reads the database, so junk costs nothing.
  const timestamp = request.headers.get('x-slack-request-timestamp') ?? '';
  const signature = request.headers.get('x-slack-signature') ?? '';
  const sentAt = /^\d+$/.test(timestamp) ? Number(timestamp) : NaN;
  if (!Number.isFinite(sentAt) || !signature) {
    return NextResponse.json({ error: 'Missing Slack signature headers' }, { status: 400 });
  }

  // Replay protection: reject if > 5 minutes old
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - sentAt) > MAX_AGE_SECONDS) {
    return NextResponse.json({ error: 'Request too old' }, { status: 400 });
  }

  // An org that doesn't exist or has no Slack gets a bad signature's answer,
  // after the same body read and HMAC, so neither the status nor the time
  // tells it apart.
  const bytes = await readCapped(request, 1024 * 1024);
  if (bytes === null) return NextResponse.json({ error: 'Slack body exceeds 1MiB' }, { status: 413 });
  const rawBody = new TextDecoder().decode(bytes);
  const signingSecret = await signingSecretOf(orgId);
  const verified = verifySlackSignature(signingSecret ?? NO_ORG_SECRET, rawBody, timestamp, signature);
  if (!verified || !signingSecret) return refused();

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // Handle Slack URL verification challenge
  if (payload.type === 'url_verification') {
    return NextResponse.json({ challenge: payload.challenge });
  }

  // Handle message events
  if (
    payload.type === 'event_callback' &&
    typeof payload.event === 'object' &&
    payload.event !== null
  ) {
    const event = payload.event as Record<string, unknown>;
    if (
      event.type === 'message' &&
      event.thread_ts &&
      !event.bot_id &&
      event.subtype !== 'bot_message'
    ) {
      const teamId = payload.team_id;
      if (typeof teamId !== 'string' || !teamId ||
          (event.user_team !== undefined && event.user_team !== teamId)) {
        return NextResponse.json({ ok: true });
      }
      // Each event starts one run. Slack sends an event again
      // (X-Slack-Retry-Num) when our answer was slow or failed, and a captured
      // signed request can be replayed within MAX_AGE_SECONDS; both carry the
      // same event_id, which only the first delivery claims, on any replica.
      // The repeats are acknowledged, so Slack stops retrying. Claimed before the
      // run starts, so at most once: a crash between the two drops the event
      // rather than risk a second run, as a reply's run that failed after the
      // 200 always has.
      const eventId = payload.event_id;
      if (typeof eventId !== 'string' || eventId === '' || eventId.length > MAX_EVENT_ID_LENGTH) {
        return NextResponse.json({ error: 'Missing event_id' }, { status: 400 });
      }
      let claimed: boolean;
      try {
        claimed = await runWithOrg(orgId, () => claimSlackEvent(orgId, eventId));
      } catch (err) {
        // Unclaimed, nothing ran: a 500 has Slack deliver it again.
        console.error('[slack] Claiming the event failed:', err instanceof Error ? err.name : 'unknown');
        return NextResponse.json({ error: 'Try again' }, { status: 500 });
      }
      if (!claimed) {
        const retry = request.headers.get('x-slack-retry-num')?.slice(0, 8) ?? 'none';
        console.info(`[slack] Event ${eventId} was already handled; acknowledged without a run (retry ${retry})`);
        return NextResponse.json({ ok: true });
      }
      // Fire-and-forget — return 200 immediately to prevent Slack retries
      // Scoped to the org whose app received it, the only org the reply acts in.
      void runWithOrg(orgId, () => handleReply(event as unknown as Parameters<typeof handleReply>[0], orgId, teamId)).catch((err) => {
        console.error('[slack] handleReply error:', err);
      });
    }
  }

  return NextResponse.json({ ok: true });
}
