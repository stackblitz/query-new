import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { workflows, workflowBookmarks, workflowMembers, profiles } from '@/lib/db/schema';
import { isAllowedEmailDomain } from '@/lib/auth/validation';
import { getAllowedEmailDomains } from '@/lib/auth/config';
import { eq, and, inArray } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { WorkflowSummary } from '@/types';
import { decideWorkflowRole, getDefaultWorkflowVisibility, isWorkflowVisibility } from '@/lib/workflow-app/visibility';

function mapWorkflow(row: typeof workflows.$inferSelect, role: string, authorEmail: string | null = null) {
  return {
    id: row.id,
    user_id: row.userId,
    name: row.name,
    description: row.description,
    system_prompt: row.systemPrompt,
    allowed_tools: row.allowedTools,
    visibility: row.visibility,
    has_app: Object.keys(row.appFiles ?? {}).length > 0,
    thumbnail: row.thumbnail,
    author_email: authorEmail,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    role,
  };
}

/**
 * Only what an Apps-list card needs. Never select the whole row here: it carries
 * app_files (up to 800KB), app_queries (saved SQL) and the system prompt, for
 * every own/shared/public app on each list load. The thumbnail (up to 250KB) is
 * served separately by GET /api/workflows/[id]/thumbnail.
 */
const summaryColumns = {
  id: workflows.id,
  userId: workflows.userId,
  name: workflows.name,
  description: workflows.description,
  visibility: workflows.visibility,
  hasApp: sql<boolean>`${workflows.appFiles} <> '{}'::jsonb`,
  hasThumbnail: sql<boolean>`${workflows.thumbnail} IS NOT NULL`,
  createdAt: workflows.createdAt,
  updatedAt: workflows.updatedAt,
};

interface SummaryRow {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  visibility: WorkflowSummary['visibility'];
  hasApp: boolean;
  hasThumbnail: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

function mapSummary(row: SummaryRow, role: string, authorEmail: string | null, bookmarkedIds: Set<string>): WorkflowSummary {
  return {
    id: row.id,
    user_id: row.userId,
    name: row.name,
    description: row.description,
    visibility: row.visibility,
    has_app: row.hasApp,
    has_thumbnail: row.hasThumbnail,
    author_email: authorEmail,
    created_at: row.createdAt?.toISOString() ?? '',
    updated_at: row.updatedAt?.toISOString() ?? '',
    role: role as WorkflowSummary['role'],
    is_bookmarked: bookmarkedIds.has(row.id),
  };
}

export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  // Own workflows
  const ownRows = await db
    .select(summaryColumns)
    .from(workflows)
    .where(and(eq(workflows.userId, user.id), eq(workflows.orgId, orgId)));

  // Shared workflows (member but not owner)
  const sharedRows = await db
    .select({ workflow: summaryColumns, role: workflowMembers.role })
    .from(workflowMembers)
    .innerJoin(workflows, eq(workflowMembers.workflowId, workflows.id))
    .where(and(eq(workflowMembers.userId, user.id), eq(workflows.orgId, orgId), sql`${workflows.userId} != ${user.id}`));

  // Explore: everyone else's apps whose owner made them 'org'. 'link' apps
  // open for anyone with an org email who has the link (getWorkflowRole) but
  // are never listed. Ones you own or were invited to edit are already in the
  // other lists.
  const inOrg = isAllowedEmailDomain(user.email, await getAllowedEmailDomains(orgId));
  const publicRows = !inOrg ? [] : await db
    .select(summaryColumns)
    .from(workflows)
    .where(
      and(
        eq(workflows.visibility, 'org'),
        eq(workflows.orgId, orgId),
        sql`${workflows.userId} != ${user.id}`,
        sql`NOT EXISTS (
          SELECT 1 FROM app.workflow_members wm
          WHERE wm.workflow_id = ${workflows.id} AND wm.user_id = ${user.id}
        )`,
      ),
    );

  // Others' apps the user bookmarked, shown in My Apps with their
  // own. Only the ones they can still open, by getWorkflowRole's rule: one
  // made private keeps its bookmark, hidden until it's shared again.
  const bookmarkRows = await db
    .select({ workflow: summaryColumns, memberRole: workflowMembers.role })
    .from(workflowBookmarks)
    .innerJoin(workflows, eq(workflows.id, workflowBookmarks.workflowId))
    .leftJoin(workflowMembers, and(eq(workflowMembers.workflowId, workflows.id), eq(workflowMembers.userId, user.id)))
    .where(and(eq(workflowBookmarks.userId, user.id), eq(workflows.orgId, orgId), sql`${workflows.userId} != ${user.id}`));
  const bookmarked = bookmarkRows.flatMap((r) => {
    const role = decideWorkflowRole({ memberRole: r.memberRole, visibility: r.workflow.visibility }, inOrg);
    return role ? [{ ...r, role }] : [];
  });
  const bookmarkedIds = new Set(bookmarked.map((r) => r.workflow.id));

  // Author emails for the Shared / Explore / bookmarked cards ("by alice").
  const ownerIds = [
    ...new Set([...sharedRows.map((r) => r.workflow.userId), ...publicRows.map((w) => w.userId), ...bookmarked.map((r) => r.workflow.userId)]),
  ];
  const owners = ownerIds.length
    ? await db.select({ id: profiles.id, email: profiles.email }).from(profiles).where(inArray(profiles.id, ownerIds))
    : [];
  const emailOf = new Map(owners.map((o) => [o.id, o.email]));

  // Newest first, like the dashboards list.
  const byUpdated = <T extends { updatedAt: Date | null }>(a: T, b: T) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0);

  return NextResponse.json({
    own: ownRows.sort(byUpdated).map((w) => mapSummary(w, 'owner', user.email ?? null, bookmarkedIds)),
    shared: sharedRows
      .sort((a, b) => byUpdated(a.workflow, b.workflow))
      .map((r) => mapSummary(r.workflow, r.role, emailOf.get(r.workflow.userId) ?? null, bookmarkedIds)),
    public: publicRows.sort(byUpdated).map((w) => mapSummary(w, 'viewer', emailOf.get(w.userId) ?? null, bookmarkedIds)),
    // Unordered: My Apps merges these with `own` and sorts the lot by updated_at.
    bookmarked: bookmarked.map((r) => mapSummary(r.workflow, r.role, emailOf.get(r.workflow.userId) ?? null, bookmarkedIds)),
  });
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const body = await request.json();
  const { name, description, system_prompt, allowed_tools, visibility } = body as {
    name: string;
    description?: string;
    system_prompt: string;
    allowed_tools: string[];
    visibility?: unknown;
  };

  if (!name || !system_prompt || !allowed_tools) {
    return NextResponse.json({ error: 'name, system_prompt, and allowed_tools are required' }, { status: 400 });
  }
  if (visibility !== undefined && !isWorkflowVisibility(visibility)) {
    return NextResponse.json({ error: 'Invalid visibility' }, { status: 400 });
  }

  const [workflow] = await db
    .insert(workflows)
    .values({
      userId: user.id,
      name,
      description: description ?? null,
      systemPrompt: system_prompt,
      allowedTools: allowed_tools,
      visibility: visibility ?? (await getDefaultWorkflowVisibility(orgId)),
      orgId,
    })
    .returning();

  // Add owner membership
  await db.insert(workflowMembers).values({
    workflowId: workflow.id,
    userId: user.id,
    role: 'owner',
  });

  // Shared from the start (explicitly or by the org's default) is a sharing change.
  if (workflow.visibility !== 'private') {
    await recordUserAuditEvent(user, { orgId, action: 'workflow.visibility_change', target: workflow.id, metadata: { from: null, to: workflow.visibility } });
  }
  return NextResponse.json({ workflow: mapWorkflow(workflow, 'owner') }, { status: 201 });
}
