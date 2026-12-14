import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { orgActiveCondition } from '@/lib/orgs/status';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { dashboardIsPublic } from '@/lib/access/visibility';
import { dashboards, dashboardWidgets } from '@/lib/db/schema';
import { and, eq, asc } from 'drizzle-orm';
import { DashboardWidget, WidgetPosition } from '@/types';
import { revokeCertificationIfChangedSafe } from '@/lib/dashboards/certification';
import { toPublicDashboardWidget, withoutConnectionIds } from '@/lib/dashboards/public-dto';
import { widgetHasSql } from '@/lib/dashboards/data-sources';
import { defaultConnectionIdForSave } from '@/lib/warehouse/adapters/snowflake/resolve';
import { refusedConnection, requestedConnectionIds, widgetPositionSchema } from '@/lib/dashboards/portable';
import { listPortableConnections } from '@/lib/warehouse/connections';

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
    sort_order: row.sortOrder,
    created_at: row.createdAt?.toISOString() ?? '',
    updated_at: row.updatedAt?.toISOString() ?? '',
  };
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const signedIn = await getAuthenticatedUser();
  const orgId = signedIn ? await resolveOrgId(signedIn).catch(noOrgAsNull) : null;
  // As GET /api/dashboards/[id]: an account in no org reads as signed out, and every dashboard is another org's.
  const noOrg = !!signedIn && orgId === null;
  const user = noOrg ? null : signedIn;
  const { id } = await params;

  // Verify edit access or public access
  // org-scope: a public dashboard of an active org opens from its link in any org; the link is the grant. Checked against the viewer's org below.
  // A suspended org's dashboard answers as an unknown one.
  const [dashboard] = await runCrossOrg('public dashboard link', () => db
    .select({ userId: dashboards.userId, viewAccess: dashboards.viewAccess, editAccess: dashboards.editAccess, orgId: dashboards.orgId })
    .from(dashboards)
    .where(and(eq(dashboards.id, id), orgActiveCondition(dashboards.orgId))));

  // As GET /api/dashboards/[id]: signed in, another org's dashboard shows only when public.
  const foreign = noOrg || (orgId !== null && dashboard?.orgId !== orgId);
  if (!dashboard || (foreign && !dashboardIsPublic(dashboard.viewAccess))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  if (!decideDashboardAccess(dashboard, foreign ? null : user?.id).canView) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const widgets = await db
    .select()
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, id))
    .orderBy(asc(dashboardWidgets.sortOrder));

  const mapped = widgets.map(mapWidget);
  if (!user) return NextResponse.json(mapped.map(toPublicDashboardWidget));
  return NextResponse.json(foreign ? mapped.map(withoutConnectionIds) : mapped);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id } = await params;
  const body = await request.json().catch(() => null);

  // Verify edit access
  const [dashboard] = await db
    .select({ userId: dashboards.userId, viewAccess: dashboards.viewAccess, editAccess: dashboards.editAccess })
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }
  if (!decideDashboardAccess(dashboard, user.id).canEdit) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  }

  // On the grid, as PATCH requires: a widget stored off it couldn't be resized.
  const position = widgetPositionSchema.safeParse(body.position);
  if (!position.success) {
    const [issue] = position.error.issues;
    return NextResponse.json({ error: `position${issue.path.length ? `.${issue.path.join('.')}` : ''}: ${issue.message}` }, { status: 400 });
  }

  // A connection the request names must be one of the org's enabled ones.
  const named = requestedConnectionIds(body);
  if (named.length > 0) {
    const connections = await listPortableConnections(orgId).catch((error) => {
      console.warn('[dashboards:widget-create] connections unreadable:', error instanceof Error ? error.message : error);
      return null;
    });
    // Still refused, but as the server's fault: the id may well be one of the org's.
    if (!connections) return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
    const refused = refusedConnection(named, connections);
    if (refused) return NextResponse.json({ error: refused }, { status: 400 });
  }

  const values = {
    dashboardId: id,
    type: body.type,
    title: body.title ?? null,
    config: body.config,
    position: position.data,
    query: body.query ?? null,
    queryParams: body.query_params ?? null,
  };
  // Its SQL (query, grains, aggregate) runs on today's default from now on (W.8).
  const connectionId = widgetHasSql({ ...values, dataSource: null }) ? await defaultConnectionIdForSave(orgId) : undefined;
  const [widget] = await db
    .insert(dashboardWidgets)
    .values({ ...values, ...(connectionId !== undefined && { connectionId }) })
    .returning();

  await revokeCertificationIfChangedSafe(id, orgId);
  return NextResponse.json(mapWidget(widget), { status: 201 });
}
