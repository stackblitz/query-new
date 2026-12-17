import { NextRequest, NextResponse } from 'next/server';
import { and, eq, inArray } from 'drizzle-orm';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { messages, runs } from '@/lib/db/schema';
import { getSessionAccess } from '@/lib/sessions/access';
import { withdrawPendingSteer } from '@/lib/agent/run-steering';
import { modelFromMetadata } from '@/lib/agent/models';
import { storyBlocksFromMetadata } from '@/lib/agent/prompts/story';
import { pickedConnectionIdsFromMetadata } from '@/lib/warehouse/run-connections';
import { resolveRequestedModel } from '@/lib/agent/model-access';
import { tryGetLlmProviderConfig } from '@/lib/agent/provider-config';
import type { MessageMetadata } from '@/types';
import { inviteChatMentions } from '@/lib/sessions/chat-mentions';
import { getTrustedRequestAppUrlFrom } from '@/lib/request-url';

const MAX_STEER_CHARS = 50_000;
const STEERABLE = ['pending', 'running'];

function fallback(error: string) {
  return NextResponse.json({ error, fallback: true }, { status: 409 });
}

/**
 * Send a message into a run that is already executing. The running process
 * picks it up within ~2s and hands it to the agent at its next turn boundary
 * (see src/lib/agent/run-steering.ts).
 *
 * Only the user who started the run may steer it. A run's tools are bound to
 * its starter when the run begins — memory is keyed by that user, builder and
 * workflow tools authorize as them — so text from anyone else would act with
 * the starter's authority. Everyone else's message goes in the queue and runs
 * as them (409 fallback). So does one whose real sender differs from the
 * run's (runs.acting_user_id): an admin impersonating the starter
 * steering the starter's own run, or the starter steering a run an admin
 * started as them, would act inside a run whose audit events name the other
 * person.
 *
 * 200 { status: 'sent', messageId } — the run will receive it
 * 200 { status: 'queued' }          — the run ended first; it became the next queued run
 * 409 { fallback: true }            — not steerable; send it as a normal message instead
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { runId } = await params;
  const body = (await request.json().catch(() => ({}))) as { message?: unknown; mentionInvites?: unknown };
  const content = typeof body.message === 'string' ? body.message.trim() : '';
  if (!content) {
    return NextResponse.json({ error: 'Message is required' }, { status: 400 });
  }
  if (content.length > MAX_STEER_CHARS) {
    return NextResponse.json({ error: 'Message is too long' }, { status: 400 });
  }

  const [run] = await db
    .select({
      id: runs.id,
      userId: runs.userId,
      actingUserId: runs.actingUserId,
      sessionId: runs.sessionId,
      status: runs.status,
      messageId: runs.messageId,
      monitorId: runs.monitorId,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  if (!run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  }

  // Still able to message this session (access can be revoked mid-run).
  const access = await getSessionAccess(run.sessionId, user.id, orgId);
  if (!access || (!access.role && access.viewAccess !== 'org')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  if (access.role === 'viewer') {
    return NextResponse.json({ error: 'Viewers cannot send messages' }, { status: 403 });
  }

  if (run.userId !== user.id || (run.actingUserId ?? null) !== (user.realUserId ?? null)) {
    return fallback('Only the person who started this run can add to it');
  }
  if (!STEERABLE.includes(run.status)) return fallback('Run is not running');
  // A monitor's scheduled update runs unattended on its own prompt.
  if (run.monitorId) return fallback('Scheduled updates cannot be steered');

  // The run's own message: certification runs aren't steerable (the reviewer
  // judges the dashboard independently), and a steer that ends up requeued
  // should run on the model the run was using.
  const [trigger] = run.messageId
    ? await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, run.messageId))
    : [];
  const triggerMeta = trigger?.metadata as MessageMetadata | null | undefined;
  if (triggerMeta?.certification_review || triggerMeta?.certification_loop) {
    return fallback('Certification runs cannot be steered');
  }

  // Re-resolved for the sender like /api/chat does, so a requeued steer can
  // never run on a model they aren't allowed.
  const model = await resolveRequestedModel(modelFromMetadata(triggerMeta), user, orgId, await tryGetLlmProviderConfig(orgId));
  const metadata: Record<string, unknown> = { steer: { runId, status: 'pending' } };
  if (model) metadata.model = model;
  // And with the story setting the run started with (stored only when off).
  if (!storyBlocksFromMetadata(triggerMeta)) metadata.story_blocks = false;
  // And limited to the connections it picked.
  const connectionIds = pickedConnectionIdsFromMetadata(triggerMeta);
  if (connectionIds) metadata.connection_ids = connectionIds;

  const [saved] = await db
    .insert(messages)
    .values({
      sessionId: run.sessionId,
      role: 'user',
      content,
      metadata,
      createdByUserId: user.id,
      // The admin impersonating user: a requeued steer's run records them.
      actingUserId: user.realUserId ?? null,
    })
    .returning({ id: messages.id });

  // The owner's @mentions, as POST /api/chat does (from the composer only); only once
  // the message is kept here, since a fallback is sent again through /api/chat.
  const inviteMentions = () => {
    if (access.role !== 'owner' || body.mentionInvites !== true) return;
    void inviteChatMentions({ sessionId: run.sessionId, messageId: saved.id, content, author: user, orgId, appUrl: getTrustedRequestAppUrlFrom(request) });
  };

  // The run may have ended between the check above and the insert, after its
  // end-of-run settling already looked for steers. Take a still-pending one back
  // so the client sends it normally; if settling got it first, it's queued.
  const [stillActive] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId), inArray(runs.status, STEERABLE)));
  if (!stillActive) {
    const withdrawn = await withdrawPendingSteer(saved.id, runId, run.sessionId);
    if (withdrawn) return fallback('Run is not running');
    // Settling got it first, but an org limit may have refused its requeue.
    const [settled] = await db.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, saved.id));
    const steer = (settled?.metadata as MessageMetadata | null | undefined)?.steer;
    if (steer?.status === 'discarded' && steer.reason) {
      return NextResponse.json({ error: steer.reason }, { status: 429 });
    }
    inviteMentions();
    return NextResponse.json({ status: 'queued' });
  }

  inviteMentions();
  return NextResponse.json({ status: 'sent', messageId: saved.id, senderEmail: user.email });
}
