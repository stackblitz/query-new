import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { dashboards, dashboardWidgets } from '@/lib/db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { z } from 'zod';
import { ChartConfig, DashboardWidget, WidgetPosition } from '@/types';
import { revokeCertificationIfChangedSafe } from '@/lib/dashboards/certification';
import { widgetHasSql, widgetSqlSource } from '@/lib/dashboards/data-sources';
import { defaultConnectionIdForSave } from '@/lib/warehouse/adapters/snowflake/resolve';
import { granularityQueries } from '@/lib/dashboards/granularity';
import { refusedConnection, requestedConnectionIds } from '@/lib/dashboards/portable';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { parseDeckTitle } from '@/lib/deck/validation';

/**
 * The fields PATCH writes, each checked before anything is: unchecked, an out-of-range or fractional
 * sort_order failed the int4 column as a 500, and any title, position or config was stored as sent. Other keys
 * (connection_id, data_source) are read only by the connection check below and stay unwritten, as before.
 */
const patchBodySchema = z.object({
  // The rule conversation and deck titles are created and renamed with: a non-blank string of at most 200.
  title: z.unknown().transform((raw, ctx) => {
    const t = parseDeckTitle(raw);
    if (t.ok) return t.title;
    ctx.addIssue({ code: 'custom', message: t.error });
    return z.NEVER;
  }).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  // Grid cells, as the dashboard's resize steps write them.
  position: z.object({ x: z.int(), y: z.int(), w: z.int(), h: z.int() }).optional(),
  query: z.string().nullable().optional(),
  query_params: z.record(z.string(), z.string()).nullable().optional(),
  // int4, as dashboard_widgets.sort_order is (the same bound an import puts on a manifest's sortOrder).
  sort_order: z.int32().optional(),
});

/** The SQL a refresh runs for the widget: its query and params, its grains' queries and its aggregate's. */
function widgetSqlKey(widget: { config: unknown; query: string | null; queryParams: unknown }): string {
  const config = (widget.config && typeof widget.config === 'object' ? widget.config : {}) as ChartConfig;
  return JSON.stringify([widget.query, widget.queryParams ?? null, granularityQueries(config), config.aggregate?.query ?? null]);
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
    sort_order: row.sortOrder,
    created_at: row.createdAt?.toISOString() ?? '',
    updated_at: row.updatedAt?.toISOString() ?? '',
  };
}

/** An error response when the user cannot edit the dashboard, else null. */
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

export async function PATCH(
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
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  }
  const parsed = patchBodySchema.safeParse(body);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return NextResponse.json({ error: issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message }, { status: 400 });
  }
  const fields = parsed.data;
  // A connection the request names must be one of the org's enabled ones.
  const named = requestedConnectionIds(body);
  if (named.length > 0) {
    const connections = await listPortableConnections(orgId).catch((error) => {
      console.warn('[dashboards:widget-update] connections unreadable:', error instanceof Error ? error.message : error);
      return null;
    });
    // Still refused, but as the server's fault: the id may well be one of the org's.
    if (!connections) return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
    const refused = refusedConnection(named, connections);
    if (refused) return NextResponse.json({ error: refused }, { status: 400 });
  }
  const updates: Record<string, unknown> = { updatedAt: new Date() };

  if (fields.title !== undefined) updates.title = fields.title;
  if (fields.config !== undefined) updates.config = fields.config;
  if (fields.position !== undefined) updates.position = fields.position;
  if (fields.query !== undefined) updates.query = fields.query;
  if (fields.query_params !== undefined) updates.queryParams = fields.query_params;
  if (fields.sort_order !== undefined) updates.sortOrder = fields.sort_order;

  // SQL written to a widget that names no connection yet runs on today's default
  // from now on (W.8). One that names one keeps it: a refresh runs all of a
  // widget's SQL on one connection, and this edit ran none of it anywhere. An
  // edit that leaves the SQL as it was (chart type, colours) pins nothing: the
  // widget keeps following the default, as its untouched siblings do.
  if (fields.query !== undefined || fields.query_params !== undefined || fields.config !== undefined) {
    const [current] = await db
      .select({
        type: dashboardWidgets.type,
        config: dashboardWidgets.config,
        query: dashboardWidgets.query,
        queryParams: dashboardWidgets.queryParams,
        dataSource: dashboardWidgets.dataSource,
        connectionId: dashboardWidgets.connectionId,
      })
      .from(dashboardWidgets)
      .where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, id)));
    const next = current && {
      type: current.type,
      config: 'config' in updates ? updates.config : current.config,
      query: 'query' in updates ? (updates.query as string | null) : current.query,
      queryParams: 'queryParams' in updates ? (updates.queryParams as Record<string, string> | null) : current.queryParams,
      dataSource: current.dataSource,
    };
    // A 'sql' source naming its own connection counts as naming one: the row must not name two.
    if (next && current.connectionId === null && widgetSqlSource(current)?.connectionId === undefined && widgetHasSql(next) && widgetSqlKey(next) !== widgetSqlKey(current)) {
      const connectionId = await defaultConnectionIdForSave(orgId);
      // coalesce: a connection written since the read above stays.
      if (connectionId !== undefined) updates.connectionId = sql`coalesce(${dashboardWidgets.connectionId}, ${connectionId})`;
    }
  }

  const [updated] = await db
    .update(dashboardWidgets)
    .set(updates)
    .where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, id)))
    .returning();

  if (!updated) {
    return NextResponse.json({ error: 'Widget not found' }, { status: 404 });
  }

  await revokeCertificationIfChangedSafe(id, orgId);
  return NextResponse.json(mapWidget(updated));
}

export async function DELETE(
  _request: NextRequest,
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

  await db
    .delete(dashboardWidgets)
    .where(and(eq(dashboardWidgets.id, widgetId), eq(dashboardWidgets.dashboardId, id)));
  // A removed widget leaves no updated_at behind, so mark the dashboard itself.
  await db.update(dashboards).set({ updatedAt: new Date() }).where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  await revokeCertificationIfChangedSafe(id, orgId);
  return NextResponse.json({ success: true });
}
