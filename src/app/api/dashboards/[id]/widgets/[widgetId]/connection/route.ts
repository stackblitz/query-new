import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { dashboards, dashboardWidgets } from '@/lib/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { revokeCertificationIfChangedSafe } from '@/lib/dashboards/certification';
import { refusedConnection } from '@/lib/dashboards/portable';
import { unboundWidgetConnection } from '@/lib/dashboards/unbound-connection';
import { listPortableConnections } from '@/lib/warehouse/connections';
import type { DashboardWidget } from '@/types';

/**
 * Rebinds a widget left unbound (import, duplicate, restore) to one of the org's enabled connections, from the
 * dashboard: before, an unbound id never resolved and only a re-import or a new widget fixed it. GET lists
 * the connections a PUT accepts; both are for the dashboard's editors only. The id is checked as the widget APIs check
 * one (refusedConnection), so another org's connection, or a disabled one, is refused.
 */

/** An error response when the user cannot edit the dashboard, else null. As in ../route.ts. */
async function denyUnlessEditor(dashboardId: string, userId: string, orgId: string) {
  const [dashboard] = await db
    .select({ userId: dashboards.userId, viewAccess: dashboards.viewAccess, editAccess: dashboards.editAccess })
    .from(dashboards)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }
  if (!decideDashboardAccess(dashboard, userId).canEdit) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  return null;
}

async function readConnections(orgId: string) {
  return listPortableConnections(orgId).catch((error) => {
    console.warn('[dashboards:widget-rebind] connections unreadable:', error instanceof Error ? error.message : error);
    return null;
  });
}

const UNREADABLE = "This org's connections can't be read right now; try again.";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; widgetId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);
  const { id } = await params;

  const denied = await denyUnlessEditor(id, user.id, orgId);
  if (denied) return denied;

  const connections = await readConnections(orgId);
  if (!connections) return NextResponse.json({ error: UNREADABLE }, { status: 503 });
  // Exactly the ones PUT accepts: refusedConnection reads the same list.
  return NextResponse.json({
    connections: connections
      .filter((c) => c.enabled)
      .sort((a, b) => Number(!!b.default) - Number(!!a.default))
      .map((c) => ({ id: c.id, label: c.label, type: c.type, default: !!c.default })),
  });
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; widgetId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);
  const { id, widgetId } = await params;

  const denied = await denyUnlessEditor(id, user.id, orgId);
  if (denied) return denied;

  const body: unknown = await request.json().catch(() => null);
  const connectionId = body && typeof body === 'object' ? (body as { connection_id?: unknown }).connection_id : undefined;
  if (connectionId === undefined || connectionId === null) {
    return NextResponse.json({ error: 'connection_id is required' }, { status: 400 });
  }
  const connections = await readConnections(orgId);
  // Still refused, but as the server's fault: the id may well be one of the org's.
  if (!connections) return NextResponse.json({ error: UNREADABLE }, { status: 503 });
  const refused = refusedConnection([connectionId], connections);
  if (refused) return NextResponse.json({ error: refused }, { status: 400 });

  const [current] = await db
    .select({
      config: dashboardWidgets.config,
      query: dashboardWidgets.query,
      dataSource: dashboardWidgets.dataSource,
      connectionId: dashboardWidgets.connectionId,
    })
    .from(dashboardWidgets)
    .where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, id)));
  if (!current) {
    return NextResponse.json({ error: 'Widget not found' }, { status: 404 });
  }
  // Only what the dashboard badges as unbound: moving a bound widget's SQL to another engine is an edit of
  // its SQL, not a fix.
  const unbound = unboundWidgetConnection({
    config: current.config as DashboardWidget['config'],
    query: current.query,
    data_source: current.dataSource,
    connection_id: current.connectionId,
  });
  if (!unbound) {
    return NextResponse.json({ error: 'This widget is not unbound, so it has no connection to rebind.' }, { status: 409 });
  }

  // The column runs once a 'sql' source's own connectionId, which shadows it, is dropped (widgetSqlSource). In SQL, so
  // a data_source written since the read keeps its other keys. The guard refuses a widget rebound or moved since.
  const [updated] = await db
    .update(dashboardWidgets)
    .set({
      connectionId: connectionId as string,
      dataSource: sql`case when ${dashboardWidgets.dataSource}->>'kind' = 'sql' then ${dashboardWidgets.dataSource} - 'connectionId' else ${dashboardWidgets.dataSource} end`,
      updatedAt: new Date(),
    })
    .where(and(
      eq(dashboardWidgets.id, widgetId),
      eq(dashboardWidgets.dashboardId, id),
      current.connectionId === null ? isNull(dashboardWidgets.connectionId) : eq(dashboardWidgets.connectionId, current.connectionId),
    ))
    .returning({ id: dashboardWidgets.id, connectionId: dashboardWidgets.connectionId });
  if (!updated) {
    return NextResponse.json({ error: 'The widget changed while rebinding it; reload and try again.' }, { status: 409 });
  }

  await revokeCertificationIfChangedSafe(id, orgId);
  return NextResponse.json({ id: updated.id, connection_id: updated.connectionId });
}
