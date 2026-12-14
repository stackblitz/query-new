import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { orgActiveCondition } from '@/lib/orgs/status';
import { db } from '@/lib/db';
import { runCrossOrg, runWithOrg } from '@/lib/db/org-context';
import { dashboards, dashboardWidgets, dashboardBookmarks, messages, sessions } from '@/lib/db/schema';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { applyDashboardIsPublic, dashboardIsPublic, editAccessFromOrgCanEdit, orgCanEdit } from '@/lib/access/visibility';
import { eq, asc, and, sql } from 'drizzle-orm';
import { Dashboard, DashboardWidget, DashboardFilterDefinition, WidgetPosition, DashboardLayoutConfig } from '@/types';
import { getDashboardLabels } from '@/lib/labels/queries';
import {
  loadCertificationLapse,
  loadCertificationStaleness,
  revokeCertificationIfChangedSafe,
} from '@/lib/dashboards/certification';
import { toForeignDashboard, toPublicDashboard, withoutConnectionIds } from '@/lib/dashboards/public-dto';

function mapDashboard(row: typeof dashboards.$inferSelect, extra?: { bookmark_count?: number; is_bookmarked?: boolean }): Dashboard {
  return {
    id: row.id,
    user_id: row.userId,
    session_id: row.sessionId,
    title: row.title,
    description: row.description,
    layout_config: row.layoutConfig as DashboardLayoutConfig,
    filter_definitions: (row.filterDefinitions ?? []) as DashboardFilterDefinition[],
    filter_values: row.filterValues as Record<string, unknown>,
    is_public: dashboardIsPublic(row.viewAccess),
    org_can_edit: orgCanEdit(row.editAccess),
    view_access: row.viewAccess,
    edit_access: row.editAccess,
    thumbnail: row.thumbnail,
    active_version_id: row.activeVersionId,
    certified_by: row.certifiedBy,
    certified_at: row.certifiedAt?.toISOString() ?? null,
    created_at: row.createdAt?.toISOString() ?? '',
    updated_at: row.updatedAt?.toISOString() ?? '',
    bookmark_count: extra?.bookmark_count ?? 0,
    is_bookmarked: extra?.is_bookmarked ?? false,
  };
}

function mapWidget(row: typeof dashboardWidgets.$inferSelect): DashboardWidget {
  return {
    id: row.id,
    dashboard_id: row.dashboardId,
    type: row.type as DashboardWidget['type'],
    title: row.title,
    config: row.config,
    position: row.position as WidgetPosition,
    dataset_id: row.datasetId,
    query: row.query,
    query_params: row.queryParams as Record<string, string> | null,
    data_source: row.dataSource ?? null,
    connection_id: row.connectionId,
    sort_order: row.sortOrder,
    created_at: row.createdAt?.toISOString() ?? '',
    updated_at: row.updatedAt?.toISOString() ?? '',
    data_updated_at: row.dataUpdatedAt?.toISOString() ?? null,
  };
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const signedIn = await getAuthenticatedUser();
  const orgId = signedIn ? await resolveOrgId(signedIn).catch(noOrgAsNull) : null;
  // An account in no org reads as signed out, as on a paper:
  // no user, so decideDashboardAccess grants it no org view or edit by its id and
  // it gets the public DTO; and every dashboard is another org's, so a public
  // one's public view or a 404, never a 403 that says a private one exists.
  const noOrg = !!signedIn && orgId === null;
  const user = noOrg ? null : signedIn;
  const { id } = await params;

  // org-scope: a public dashboard of an active org opens from its link in any org; the link is the grant. Checked against the viewer's org below.
  // A suspended org's dashboard answers as an unknown one, so the suspension isn't disclosed.
  const [dashboard] = await runCrossOrg('public dashboard link', () => db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), orgActiveCondition(dashboards.orgId))));

  // Signed in, another org's dashboard is read-only when public and missing otherwise.
  const foreign = noOrg || (orgId !== null && dashboard?.orgId !== orgId);
  if (!dashboard || (foreign && !dashboardIsPublic(dashboard.viewAccess))) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }

  // Allow access if public, org-viewable, org-editable, or the user is the owner
  const { isOwner, canEdit, canView } = decideDashboardAccess(dashboard, foreign ? null : user?.id);
  if (!canView) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const [widgets, [{ count: bookmarkCount }], bookmarkRow] = await Promise.all([
    db
      .select()
      .from(dashboardWidgets)
      .where(eq(dashboardWidgets.dashboardId, id))
      .orderBy(asc(dashboardWidgets.sortOrder)),
    db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(dashboardBookmarks)
      .where(eq(dashboardBookmarks.dashboardId, id)),
    user
      ? db
          .select()
          .from(dashboardBookmarks)
          .where(and(eq(dashboardBookmarks.dashboardId, id), eq(dashboardBookmarks.userId, user.id)))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  const result = {
    ...mapDashboard(dashboard, { bookmark_count: bookmarkCount, is_bookmarked: !!bookmarkRow }),
    // Not the public DTO for a foreign viewer: the page still shows them the SQL and the certification's staleness.
    widgets: widgets.map((row) => (foreign ? withoutConnectionIds(mapWidget(row)) : mapWidget(row))),
    // In the dashboard's org (DB_RLS): a public viewer may be signed out or act in another.
    labels: await runWithOrg(dashboard.orgId, () => getDashboardLabels(id)),
    is_owner: isOwner,
    can_edit: canEdit,
    // The refresh route only runs a dashboard in the caller's own org, so a
    // foreign public viewer (or a signed-out one) sees a snapshot, whatever canEdit says.
    can_refresh: !!user && !foreign,
    ...(isOwner && !dashboard.certifiedBy
      ? { certification_lapse: await loadCertificationLapse(id, dashboard.orgId).catch(() => null) }
      : {}),
    // Signed-in viewers only: a signed-out viewer gets the badge, not the history behind it.
    ...(user && dashboard.certifiedBy
      ? {
          certification_staleness: await loadCertificationStaleness(dashboard, widgets).catch((err) => {
            console.error(`[certification] Staleness check failed for dashboard ${id}:`, err);
            return null;
          }),
        }
      : {}),
  };

  if (!user) return NextResponse.json(toPublicDashboard(result));
  return NextResponse.json(foreign ? toForeignDashboard(result) : result);
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id } = await params;
  const body = await request.json();
  if (isActingAsSomeoneElse(user) && body.is_public === true) {
    return NextResponse.json({ error: 'Dashboards cannot be made public while acting as another user' }, { status: 403 });
  }
  if (isActingAsSomeoneElse(user) && body.org_can_edit === true) {
    return NextResponse.json({ error: 'Dashboards cannot be shared while acting as another user' }, { status: 403 });
  }

  const [dashboard] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }
  const { isOwner, canEdit } = decideDashboardAccess(dashboard, user.id);
  if (!canEdit) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  // Who can see or edit it stays the owner's call.
  if (!isOwner && (body.is_public !== undefined || body.org_can_edit !== undefined)) {
    return NextResponse.json({ error: 'Only the owner can change sharing' }, { status: 403 });
  }
  if (body.org_can_edit !== undefined && typeof body.org_can_edit !== 'boolean') {
    return NextResponse.json({ error: 'org_can_edit must be a boolean' }, { status: 400 });
  }
  if (body.is_public !== undefined && typeof body.is_public !== 'boolean') {
    return NextResponse.json({ error: 'is_public must be a boolean' }, { status: 400 });
  }

  const updates: Record<string, unknown> = {};
  if (body.title !== undefined) updates.title = body.title;
  if (body.description !== undefined) updates.description = body.description;
  if (body.layout_config !== undefined) updates.layoutConfig = body.layout_config;
  // The UI still sends the former flags; the trigger from 0068 keeps the
  // columns of the same names in sync for older builds.
  if (body.is_public !== undefined) updates.viewAccess = applyDashboardIsPublic(dashboard.viewAccess, body.is_public);
  const editAccess = body.org_can_edit === undefined ? undefined : editAccessFromOrgCanEdit(body.org_can_edit);
  if (editAccess) updates.editAccess = editAccess;
  // Certified means published company-wide; making it private ends that.
  if (body.is_public === false && dashboard.certifiedContentHash) {
    Object.assign(updates, { certifiedBy: null, certifiedAt: null, certifiedReviewId: null, certifiedContentHash: null });
  }
  if (body.filter_definitions !== undefined) updates.filterDefinitions = body.filter_definitions;
  if (body.filter_values !== undefined) updates.filterValues = body.filter_values;

  if (Object.keys(updates).length > 0) {
    updates.updatedAt = new Date();
  }

  // Callers replace their whole dashboard object with this response, so it has
  // to carry labels just like GET does — otherwise a title edit blanks them.
  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ ...mapDashboard(dashboard), labels: await getDashboardLabels(id) });
  }

  // The dashboard chat sidebar runs in the backing session, so the org flag is
  // mirrored there in the same transaction; /api/chat checks the session.
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(dashboards)
      .set(updates)
      .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)))
      .returning();
    if (editAccess) {
      await tx.update(sessions).set({ editAccess }).where(and(eq(sessions.id, dashboard.sessionId), eq(sessions.orgId, orgId)));
    }
    return row;
  });

  const sharing = {
    ...(updates.viewAccess !== undefined && updates.viewAccess !== dashboard.viewAccess && { viewAccess: updates.viewAccess }),
    ...(editAccess !== undefined && editAccess !== dashboard.editAccess && { editAccess }),
  };
  if (Object.keys(sharing).length > 0) {
    await recordUserAuditEvent(user, { orgId, action: 'dashboard.sharing_change', target: id, metadata: sharing });
  }

  if (body.filter_definitions !== undefined || body.title !== undefined) {
    await revokeCertificationIfChangedSafe(id, orgId);
    const [latest] = await db.select().from(dashboards).where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));
    return NextResponse.json({ ...mapDashboard(latest ?? updated), labels: await getDashboardLabels(id) });
  }
  return NextResponse.json({ ...mapDashboard(updated), labels: await getDashboardLabels(id) });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id } = await params;
  // 'true'    → legacy: refuse unless BOTH widget-free and the session has no
  //             user messages (used by the dashboard page's unmount cleanup).
  // 'widgets' → refuse only if widgets exist (used by the "Continue in chat"
  //             switch, where the session always has messages).
  const ifEmpty = new URL(request.url).searchParams.get('if_empty');

  const [dashboard] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!dashboard || dashboard.userId !== user.id) {
    return NextResponse.json({ error: 'Not found or forbidden' }, { status: 404 });
  }

  if (ifEmpty === 'true' || ifEmpty === 'widgets') {
    const [{ count: widgetCount }] = await db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(dashboardWidgets)
      .where(eq(dashboardWidgets.dashboardId, id));

    if (widgetCount > 0) {
      return NextResponse.json({ success: false, reason: 'not_empty' });
    }

    if (ifEmpty === 'true') {
      const [{ count: messageCount }] = await db
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(messages)
        .where(and(eq(messages.sessionId, dashboard.sessionId), eq(messages.role, 'user')));

      if (messageCount > 0) {
        return NextResponse.json({ success: false, reason: 'not_empty' });
      }
    }
  }

  await db.delete(dashboards).where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  return NextResponse.json({ success: true });
}
