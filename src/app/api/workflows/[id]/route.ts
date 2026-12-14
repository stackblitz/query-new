import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { workflows, workflowBookmarks, workflowMembers, profiles } from '@/lib/db/schema';
import { getWorkflowRole } from '@/lib/agent/tools/workflow-app';
import { isWorkflowVisibility } from '@/lib/workflow-app/visibility';
import { eq, and } from 'drizzle-orm';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;

  const [workflow] = await db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.orgId, orgId)));
  if (!workflow) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const role = await getWorkflowRole(id, user.id, orgId);
  if (role === null) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  // Load members
  const memberRows = await db
    .select({
      id: workflowMembers.id,
      userId: workflowMembers.userId,
      email: profiles.email,
      role: workflowMembers.role,
      invitedAt: workflowMembers.invitedAt,
    })
    .from(workflowMembers)
    .leftJoin(profiles, eq(profiles.id, workflowMembers.userId))
    .where(eq(workflowMembers.workflowId, id));

  const [bookmark] = await db
    .select({ workflowId: workflowBookmarks.workflowId })
    .from(workflowBookmarks)
    .where(and(eq(workflowBookmarks.userId, user.id), eq(workflowBookmarks.workflowId, id)));

  return NextResponse.json({
    workflow: {
      id: workflow.id,
      user_id: workflow.userId,
      name: workflow.name,
      description: workflow.description,
      system_prompt: workflow.systemPrompt,
      allowed_tools: workflow.allowedTools,
      visibility: workflow.visibility,
      has_app: Object.keys(workflow.appFiles ?? {}).length > 0,
      created_at: workflow.createdAt,
      updated_at: workflow.updatedAt,
      role,
      is_bookmarked: !!bookmark,
    },
    members: memberRows,
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;
  const [workflow] = await db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.orgId, orgId)));
  if (!workflow) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const role = await getWorkflowRole(id, user.id, orgId);
  if (!role || !['owner', 'editor'].includes(role)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const body = await request.json();
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.name !== undefined) updates.name = body.name;
  if (body.description !== undefined) updates.description = body.description;
  if (body.system_prompt !== undefined) updates.systemPrompt = body.system_prompt;
  if (body.allowed_tools !== undefined) updates.allowedTools = body.allowed_tools;
  // Owner-only, like inviting editors: who can open the app is a sharing decision.
  if (body.visibility !== undefined) {
    if (role !== 'owner') return NextResponse.json({ error: 'Only the owner can change visibility' }, { status: 403 });
    if (!isWorkflowVisibility(body.visibility)) return NextResponse.json({ error: 'Invalid visibility' }, { status: 400 });
    // Opening the app to the org would outlive the impersonation; making it private only takes access away.
    if (body.visibility !== 'private' && isActingAsSomeoneElse(user)) {
      return NextResponse.json({ error: 'Apps cannot be shared while acting as another user' }, { status: 403 });
    }
    updates.visibility = body.visibility;
  }

  const [updated] = await db
    .update(workflows)
    .set(updates)
    .where(and(eq(workflows.id, id), eq(workflows.orgId, orgId)))
    .returning();

  if (updates.visibility !== undefined && updates.visibility !== workflow.visibility) {
    await recordUserAuditEvent(user, { orgId, action: 'workflow.visibility_change', target: id, metadata: { from: workflow.visibility, to: updates.visibility } });
  }
  return NextResponse.json({ workflow: updated });
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id } = await params;

  // Only owners can delete, by the same rule as PATCH (getWorkflowRole): an
  // owner whose email domain the org no longer allows, or a workflow in
  // another org, gets no role.
  if ((await getWorkflowRole(id, user.id, orgId)) !== 'owner') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  await db.delete(workflows).where(and(eq(workflows.id, id), eq(workflows.orgId, orgId)));
  return NextResponse.json({ ok: true });
}
