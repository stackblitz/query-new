import { NextRequest, NextResponse } from 'next/server';
import { readCapped } from '@/lib/read-capped';
import { chatPayloadSchema, MAX_CHAT_BODY_BYTES } from '@/lib/chat/request-limits';
import { deriveSessionTitle } from '@/lib/session-title';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import {
  sessions,
  messages as messagesTable,
  runs,
  sessionMembers,
  profiles,
} from '@/lib/db/schema';
import { and, eq, asc } from 'drizzle-orm';
import { resolveRunClient } from '@/lib/warehouse/adapters/snowflake';
import { executeRun } from '@/lib/agent/run-manager';
import { loadHistoryBefore } from '@/lib/agent/run-steering';
import { admitRun, checkOrgRunLimits, notifyQueueChanged } from '@/lib/agent/run-admission';
import { getSessionAccess } from '@/lib/sessions/access';
import { checkRunTargetAccess } from '@/lib/agent/run-target-access';
import { isPaperSession } from '@/lib/paper/access';
import { getDrilldownSourceFromMetadata } from '@/lib/dashboard/drilldown';
import { resolveRequestedModel } from '@/lib/agent/model-access';
import { llmSetupRefusal, tryGetLlmProviderConfig } from '@/lib/agent/provider-config';
import { ImageAttachment, FileAttachment } from '@/types';
import { resolveRunSurface } from '@/lib/agent/run-surface';
import { getTrustedRequestAppUrlFrom } from '@/lib/request-url';
import { parsePickedConnectionIds } from '@/lib/warehouse/run-connections';
import { inviteChatMentions } from '@/lib/sessions/chat-mentions';
import { mentionsWithoutEmails } from '@/lib/comments/mentions';

async function isDashboardDrilldownSession(sessionId: string): Promise<boolean> {
  const [seedMessage] = await db
    .select({ metadata: messagesTable.metadata })
    .from(messagesTable)
    .where(eq(messagesTable.sessionId, sessionId))
    .orderBy(asc(messagesTable.createdAt))
    .limit(1);

  return Boolean(getDrilldownSourceFromMetadata(seedMessage?.metadata));
}

interface ChatRequest {
  message: string;
  sessionId?: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  workflowId?: string;
  dashboardId?: string;
  /** A paper's side-panel chat: the run gets the paper tools and its outline. */
  paperId?: string;
  model?: string;
  notifyOnComplete?: boolean;
  /**
   * Sent from the composer only: the message's @mentions may invite (inviteChatMentions).
   * A question card's answer quotes the agent's own text, so it never sets this.
   */
  mentionInvites?: boolean;
  /** The sender's "Visual story" setting; only `false` is sent (on is the default). */
  storyBlocks?: boolean;
  /** The connection ids picked in the composer's Sources; absent or empty: every connection. */
  connectionIds?: string[];
}

export const maxDuration = 900; // 15 minutes — generous for multi-turn Opus analysis

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();

  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const raw = await readCapped(request, MAX_CHAT_BODY_BYTES);
  if (raw === null) return NextResponse.json({ error: 'Chat body exceeds 200MiB' }, { status: 413 });
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const validated = chatPayloadSchema.safeParse(parsed);
  if (!validated.success) {
    return NextResponse.json({ error: 'Invalid chat payload: message or attachments exceed their limits or have an invalid shape' }, { status: 400 });
  }
  const body = validated.data as ChatRequest;
  const { message, sessionId, images, files, workflowId, dashboardId, paperId, notifyOnComplete } = body;
  // Undefined = the default model. The client picker is a convenience — this is
  // the enforcement point. An unresolvable provider config means the default
  // here; the run then fails and records the real error.
  const model = await resolveRequestedModel(body.model, user, orgId, await tryGetLlmProviderConfig(orgId));
  const storyBlocks = body.storyBlocks !== false;
  // Only the shape here: the run keeps the picks that are enabled connections then (a queued run's config may change).
  const connectionIds = parsePickedConnectionIds(body.connectionIds);
  if (connectionIds === null) {
    return NextResponse.json({ error: 'connectionIds must be a list of connection ids' }, { status: 400 });
  }

  const targetDenial = await checkRunTargetAccess({ dashboardId, workflowId, paperId, sessionId }, user.id, orgId);
  if (targetDenial) {
    return NextResponse.json({ error: targetDenial.error }, { status: targetDenial.status });
  }

  // The org's limits and its LLM (src/lib/orgs/platform.ts), before anything
  // is written (an existing session's title or auto-join below included) or
  // the warehouse connected: the client drops its optimistic message on an
  // error, so a saved one would reappear on reload. The session slot is decided below.
  const refusal = await checkOrgRunLimits(orgId);
  if (refusal) return NextResponse.json({ error: refusal.message }, { status: 429 });
  const noLlm = await llmSetupRefusal(orgId);
  if (noLlm) return NextResponse.json({ error: noLlm }, { status: 409 });

  // For existing sessions, verify the user has editor or owner access
  let sessionOwnerId: string | null = null;
  let isDashboardDrilldown = false;
  let userRole: string = 'owner'; // default for new sessions

  if (sessionId) {
    const access = await getSessionAccess(sessionId, user.id, orgId);

    if (!access) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }

    // Sessions created empty (a workflow's "+ New Chat", an app view) are
    // named by their first message.
    if (!access.title && access.ownerId === user.id) {
      const title = deriveSessionTitle(mentionsWithoutEmails(message));
      if (title) await db.update(sessions).set({ title }).where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));
    }

    sessionOwnerId = access.ownerId;
    isDashboardDrilldown = await isDashboardDrilldownSession(sessionId);

    // Owner, member, or org-wide editor (resolveRole); public sessions
    // auto-join as editor; anyone else is refused. Viewers are rejected below.
    if (access.role) {
      userRole = access.role;
    } else if (access.viewAccess === 'org') {
      // Auto-add as editor for org-viewable (formerly public) sessions. Not a
      // paper's: its members are the paper's collaborators, and the paper's
      // own editors already passed checkRunTargetAccess above.
      if (!(await isPaperSession(sessionId, orgId))) {
        await db.insert(sessionMembers).values({
          sessionId,
          userId: user.id,
          role: 'editor',
        }).onConflictDoNothing();
      }
      userRole = 'editor';
    } else {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Viewers cannot send messages that trigger the agent
    if (userRole === 'viewer') {
      return NextResponse.json({ error: 'Viewers cannot send messages' }, { status: 403 });
    }
  }

  // The run serves the session's owner (the sender, for a new session)
  const effectiveOwnerId = sessionOwnerId ?? user.id;

  const snowflakeConn = await resolveRunClient({ purpose: 'agent-run', orgId, requesterId: user.id, ownerId: effectiveOwnerId });

  // Create or get session
  let currentSessionId = sessionId;
  if (!currentSessionId) {
    // A title can go out with a public share: a mentioned teammate is in it by name, not by address.
    const titleText = mentionsWithoutEmails(message);
    const [newSession] = await db
      .insert(sessions)
      .values({
        userId: user.id,
        title: deriveSessionTitle(titleText) ?? titleText.slice(0, 100),
        workflowId: workflowId ?? null,
        orgId,
      })
      .returning({ id: sessions.id });

    if (newSession) {
      currentSessionId = newSession.id;
      sessionOwnerId = user.id;
    }
  }

  // Save user message with sender attribution
  let savedMessageId: string | undefined;
  if (currentSessionId) {
    const userMetadata: Record<string, unknown> = {};
    if (images && images.length > 0) {
      userMetadata.images = images.map(({ id, mediaType, name, base64 }) => ({ id, mediaType, name, base64 }));
    }
    if (files && files.length > 0) {
      userMetadata.files = files.map(({ id, content, mediaType, encoding, name }) => ({ id, content, mediaType, encoding, name }));
    }
    // Only pinned for non-default models, so existing rows keep their shape.
    // Read back by startNextQueuedRun so a queued message runs on the model it
    // was sent with.
    if (model) {
      userMetadata.model = model;
    }
    // Same for the story setting: stored only when off, read back for queued runs.
    if (!storyBlocks) {
      userMetadata.story_blocks = false;
    }
    // And the picked connections, only when some are.
    if (connectionIds) {
      userMetadata.connection_ids = connectionIds;
    }
    const [savedMsg] = await db.insert(messagesTable).values({
      sessionId: currentSessionId,
      role: 'user',
      content: message,
      metadata: Object.keys(userMetadata).length > 0 ? userMetadata : null,
      createdByUserId: user.id,
    }).returning({ id: messagesTable.id });

    savedMessageId = savedMsg?.id;
  }

  // One run at a time per session. Shared with the MCP server's run_analysis so
  // both entry points admit runs by the same rule — see run-admission.ts.
  const admittedStatus = await admitRun(currentSessionId!, orgId);
  const isQueued = admittedStatus === 'queued';

  // Create run record
  const [run] = await db
    .insert(runs)
    .values({
      sessionId: currentSessionId!,
      userId: user.id,
      // The admin impersonating user, for the run's audit events; the run acts as user.
      actingUserId: user.realUserId ?? null,
      messageId: savedMessageId,
      status: admittedStatus,
      surface: resolveRunSurface('web', { dashboardId, workflowId, paperId, isDashboardDrilldown }),
      dashboardId: dashboardId ?? null,
      paperId: paperId ?? null,
      workflowId: workflowId ?? null,
      notifyOnComplete: notifyOnComplete === true,
      orgId,
    })
    .returning({ id: runs.id });

  if (isQueued) {
    await notifyQueueChanged(currentSessionId!);
  }

  // The owner's @mentions in a plain conversation invite those people as viewers and DM them.
  // Detached like the run: it never throws, and the sender needn't wait on Slack. After the
  // run is admitted, so a refused message invites no one.
  if (body.mentionInvites === true && sessionId && savedMessageId && userRole === 'owner' && !dashboardId && !workflowId && !paperId) {
    void inviteChatMentions({
      sessionId,
      messageId: savedMessageId,
      content: message,
      author: user,
      orgId,
      appUrl: getTrustedRequestAppUrlFrom(request),
    });
  }

  if (!isQueued) {
    // Session participants for the multi-user system prompt preamble, and the
    // earlier turns from the stored messages, as a queued run reads them: a
    // request's own history would let the sender write them.
    const [members, history] = await Promise.all([
      currentSessionId
        ? db
            .select({ email: profiles.email, role: sessionMembers.role })
            .from(sessionMembers)
            .innerJoin(profiles, eq(sessionMembers.userId, profiles.id))
            .where(eq(sessionMembers.sessionId, currentSessionId!))
        : [],
      savedMessageId ? loadHistoryBefore(currentSessionId!, savedMessageId) : [],
    ]);

    // Fire-and-forget: execute the run detached from the HTTP request
    void executeRun({
      runId: run.id,
      sessionId: currentSessionId!,
      userId: user.id,
      message,
      history,
      snowflakeConn,
      images,
      files,
      senderEmail: user.email,
      sessionParticipants: members.map((m) => ({ email: m.email ?? '', role: m.role })),
      workflowId: workflowId,
      dashboardId: dashboardId,
      paperId,
      // Links the run writes open on this deployment (a preview's own host).
      appUrl: getTrustedRequestAppUrlFrom(request),
      isDashboardDrilldown,
      model,
      storyBlocks,
      connectionIds,
    }).catch((err) => {
      console.error(`[run-manager] Unhandled error in run ${run.id}:`, err);
    });
  }

  // senderEmail lets the client attribute its optimistic message even when it
  // sent before its own auth session had loaded (auto-send on a cold page load).
  return NextResponse.json(
    { runId: run.id, sessionId: currentSessionId, queued: isQueued, senderEmail: user.email },
    { status: 202 },
  );
}
