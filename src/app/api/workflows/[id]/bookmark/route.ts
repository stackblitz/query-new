import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { getWorkflowRole } from '@/lib/agent/tools/workflow-app';
import { workflowBookmarks } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';

/**
 * Keeps an app in the caller's My Apps. Any app they can open:
 * org-visible ones from Explore, and 'link' ones, which Explore never lists,
 * so a bookmark is how someone keeps an app they were sent.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const { id } = await params;

  // Null for another org's app, a missing one and one they can't open alike:
  // a 404 either way, so the response doesn't say which exist.
  if ((await getWorkflowRole(id, user.id, orgId)) === null) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  await db.insert(workflowBookmarks).values({ userId: user.id, workflowId: id }).onConflictDoNothing();
  return NextResponse.json({ bookmarked: true });
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;

  // Only ever the caller's own row; no access check, as for dashboards.
  await db.delete(workflowBookmarks).where(and(eq(workflowBookmarks.userId, user.id), eq(workflowBookmarks.workflowId, id)));
  return NextResponse.json({ bookmarked: false });
}
