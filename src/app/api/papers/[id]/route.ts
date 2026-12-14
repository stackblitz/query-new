import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { sessions } from '@/lib/db/schema';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { recordUserAuditEvent } from '@/lib/audit';
import { cancelSessionRuns } from '@/lib/agent/run-cancel';
import { loadPaperAccess } from '@/lib/paper/access';
import { ownerOf, toDetail } from '@/lib/paper/service';
import { updatePaperMeta } from '@/lib/paper/sharing';
import { notifyPaper } from '@/lib/paper/sync';
import { getPaperLabels } from '@/lib/labels/queries';

type Params = { params: Promise<{ id: string }> };

/** GET: the paper's metadata and the caller's access. Public papers answer signed out too. */
export async function GET(_request: NextRequest, { params }: Params) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  // An account in no org reads as signed out, as on the stream: a public paper's public view, or a 404.
  const orgId = user ? await resolveOrgId(user).catch(noOrgAsNull) : null;
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded) return NextResponse.json({ error: 'Paper not found' }, { status: 404 });
  const { paper, access, foreign } = loaded;
  // Labels name their owners: none for a reader outside the org.
  const labels = foreign ? [] : await getPaperLabels(paper.id);
  const detail = toDetail(paper, await ownerOf(paper.userId), user?.id ?? null, access, !!user && !foreign && access.canEdit, labels);
  // A public-link reader outside the org reads the document itself: not the
  // owner's identity, nor the cached excerpt, which can lag a deletion by the
  // housekeeping interval, nor the session, as a public dashboard's
  // (dashboards/public-dto.ts) and the public view's blocks (public-view.ts).
  if (foreign) return NextResponse.json({ ...detail, owner: { id: '', email: null }, excerpt: '', session_id: '' });
  return NextResponse.json(detail);
}

/** PATCH { title?, icon?, view_access?, edit_access? }: editors rename; only the owner changes sharing. */
export async function PATCH(request: NextRequest, { params }: Params) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded || loaded.foreign) return NextResponse.json({ error: 'Paper not found' }, { status: 404 });
  const { access } = loaded;
  if (!access.canEdit) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const result = await updatePaperMeta(loaded, orgId, user, body);
  // A 409 says which title is stored, for the tab to rename over.
  if (!result.ok) return NextResponse.json({ error: result.error, ...(result.status === 409 && { title: result.title }) }, { status: result.status });
  return NextResponse.json(toDetail(result.paper, await ownerOf(result.paper.userId), user.id, access, true, await getPaperLabels(result.paper.id)));
}

/** DELETE: the owner only. The session (and its chat) goes with it. */
export async function DELETE(_request: NextRequest, { params }: Params) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded || loaded.foreign || !loaded.access.canManage) return NextResponse.json({ error: 'Not found or forbidden' }, { status: 404 });
  // Its runs stopped first, as DELETE /api/sessions does: the cascade takes their rows,
  // and a running one would go on, uncounted in the org's active runs, until its next checkpoint.
  await cancelSessionRuns(loaded.paper.sessionId, orgId);
  // Deleting the session cascades to the paper and everything under it.
  await db.delete(sessions).where(and(eq(sessions.id, loaded.paper.sessionId), eq(sessions.orgId, orgId)));
  await recordUserAuditEvent(user, { orgId, action: 'paper.delete', target: id, metadata: { title: loaded.paper.title } });
  await notifyPaper({ paperId: id, kind: 'meta' });
  return NextResponse.json({ success: true });
}
