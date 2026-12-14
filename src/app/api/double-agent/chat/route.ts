import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { sessions, messages as messagesTable, runs } from '@/lib/db/schema';
import { eq, and, desc } from 'drizzle-orm';
import { executeRun } from '@/lib/agent/run-manager';
import { loadHistoryBefore } from '@/lib/agent/run-steering';
import { resolveRunClient } from '@/lib/warehouse/adapters/snowflake';
import { getWorkflowRole } from '@/lib/agent/tools/workflow-app';
import { resolveRunSurface } from '@/lib/agent/run-surface';
import { checkOrgRunLimits } from '@/lib/agent/run-admission';

interface BuilderChatRequest {
  message: string;
  sessionId?: string;
  /** The workflow whose app is open in the workbench — the builder edits it. */
  workflowId?: string;
}

export const maxDuration = 900;

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const body: BuilderChatRequest = await request.json();
  const { message, sessionId } = body;

  let workflowId: string | undefined;
  if (body.workflowId) {
    const role = await getWorkflowRole(body.workflowId, user.id, orgId);
    if (role !== 'owner' && role !== 'editor') {
      return NextResponse.json({ error: 'Not allowed to edit this workflow' }, { status: 403 });
    }
    workflowId = body.workflowId;
  }

  // The org's limits (run-admission.ts), before anything is written.
  const refusal = await checkOrgRunLimits(orgId);
  if (refusal) return NextResponse.json({ error: refusal.message }, { status: 429 });

  // Create or reuse a builder session
  let currentSessionId = sessionId;

  if (currentSessionId) {
    // Verify session exists and belongs to user
    const [session] = await db
      .select({ userId: sessions.userId, isBuilder: sessions.isBuilder })
      .from(sessions)
      .where(and(eq(sessions.id, currentSessionId), eq(sessions.orgId, orgId)));

    if (!session || session.userId !== user.id) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 });
    }
  } else {
    // Create a new builder session
    const [newSession] = await db
      .insert(sessions)
      .values({
        userId: user.id,
        title: `Agent Builder: ${message.slice(0, 80)}`,
        isBuilder: true,
        orgId,
      })
      .returning({ id: sessions.id });

    currentSessionId = newSession.id;
  }

  // Save user message
  const [savedMsg] = await db
    .insert(messagesTable)
    .values({
      sessionId: currentSessionId!,
      role: 'user',
      content: message,
      createdByUserId: user.id,
    })
    .returning({ id: messagesTable.id });

  // Check for existing running run
  const [activeRun] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.sessionId, currentSessionId!), eq(runs.orgId, orgId), eq(runs.status, 'running')))
    .orderBy(desc(runs.createdAt))
    .limit(1);

  const isQueued = !!activeRun;

  const [run] = await db
    .insert(runs)
    .values({
      sessionId: currentSessionId!,
      userId: user.id,
      // The admin impersonating user, for the run's audit events; the run acts as user.
      actingUserId: user.realUserId ?? null,
      messageId: savedMsg.id,
      // Stored on the run so a queued builder run still knows which app it edits.
      workflowId: workflowId ?? null,
      status: isQueued ? 'queued' : 'pending',
      surface: resolveRunSurface('web', { isBuilder: true }),
      orgId,
    })
    .returning({ id: runs.id });

  if (!isQueued) {
    const [history, snowflakeConn] = await Promise.all([
      // The stored turns, as a queued run reads them, not the request's.
      loadHistoryBefore(currentSessionId!, savedMsg.id),
      // The builder test-runs the app's saved queries against the warehouse.
      // The builder session is the requester's own (checked above).
      resolveRunClient({ purpose: 'agent-run', orgId, requesterId: user.id, ownerId: user.id }),
    ]);
    void executeRun({
      runId: run.id,
      sessionId: currentSessionId!,
      userId: user.id,
      message,
      history,
      snowflakeConn,
      isBuilder: true,
      workflowId,
    }).catch((err) => {
      console.error(`[double-agent] Unhandled error in builder run ${run.id}:`, err);
    });
  }

  return NextResponse.json(
    { runId: run.id, sessionId: currentSessionId, queued: isQueued, senderEmail: user.email },
    { status: 202 },
  );
}
