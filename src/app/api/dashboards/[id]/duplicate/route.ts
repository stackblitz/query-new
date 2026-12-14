import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { dashboardIsPublic, orgCanEdit } from '@/lib/access/visibility';
import { dashboards, dashboardWidgets, sessions } from '@/lib/db/schema';
import { and, asc, eq } from 'drizzle-orm';
import { Dashboard, DashboardFilterDefinition, DashboardLayoutConfig } from '@/types';
import { createDashboardVersion } from '@/lib/dashboard/version-manager';
import { scopeWidgetConnection } from '@/lib/dashboards/portable';
import { listPortableConnections } from '@/lib/warehouse/connections';
import { OrgConfigError } from '@/lib/org-config/loader';

function mapDashboard(row: typeof dashboards.$inferSelect): Dashboard {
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
  };
}

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id } = await params;

  const [source] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!source) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }

  if (!decideDashboardAccess(source, user.id).canView) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const sourceWidgets = await db
    .select()
    .from(dashboardWidgets)
    .where(eq(dashboardWidgets.dashboardId, id))
    .orderBy(asc(dashboardWidgets.sortOrder));

  // The copy stores each widget's connection again: only an enabled one of this org stays bound.
  // A config that doesn't validate binds nothing, as an import. Any other failure refuses before
  // anything is written: the copy would stay unbound once the read recovers.
  const connections = sourceWidgets.length > 0
    ? await listPortableConnections(orgId).catch((error) => {
        console.warn('[dashboards:duplicate] connections unreadable:', error instanceof Error ? error.message : error);
        return error instanceof OrgConfigError ? [] : null;
      })
    : [];
  if (!connections) return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
  const scoped = sourceWidgets.map((w) => scopeWidgetConnection(w, connections, 'duplicate'));
  const warnings = scoped.flatMap((s) => (s.warning ? [s.warning] : []));

  const newTitle = `Copy of ${source.title}`;

  const [newSession] = await db
    .insert(sessions)
    .values({
      userId: user.id,
      title: `Dashboard: ${newTitle}`,
      orgId,
    })
    .returning({ id: sessions.id });

  const [newDashboard] = await db
    .insert(dashboards)
    .values({
      userId: user.id,
      sessionId: newSession.id,
      title: newTitle,
      description: source.description,
      layoutConfig: source.layoutConfig,
      filterDefinitions: source.filterDefinitions,
      filterValues: source.filterValues,
      viewAccess: 'private',
      thumbnail: null,
      orgId,
    })
    .returning();

  if (sourceWidgets.length > 0) {
    try {
      await db.insert(dashboardWidgets).values(
        sourceWidgets.map((w, i) => ({
          dashboardId: newDashboard.id,
          type: w.type,
          title: w.title,
          config: w.config,
          position: w.position,
          datasetId: null,
          query: w.query,
          queryParams: w.queryParams,
          dataSource: scoped[i].dataSource,
          connectionId: scoped[i].connectionId,
          sortOrder: w.sortOrder,
        })),
      );
    } catch {
      // Rollback on widget-copy failure. Dashboard cascade removes any
      // partially-inserted widgets; the session isn't cascaded from the
      // dashboard so we delete it explicitly.
      await db.delete(dashboards).where(and(eq(dashboards.id, newDashboard.id), eq(dashboards.orgId, orgId)));
      await db.delete(sessions).where(and(eq(sessions.id, newSession.id), eq(sessions.orgId, orgId)));
      return NextResponse.json({ error: 'Failed to copy dashboard widgets' }, { status: 500 });
    }
  }

  // Baseline v1 captures the copied state.
  try {
    await createDashboardVersion({
      dashboardId: newDashboard.id,
      orgId,
      authorKind: 'baseline',
      authorUserId: user.id,
      changeSummary: `Duplicated from "${source.title}"`,
    });
  } catch (err) {
    console.error('[dashboards:duplicate] Failed to write baseline version:', err);
  }

  const [refreshed] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, newDashboard.id), eq(dashboards.orgId, orgId)));

  return NextResponse.json({ ...mapDashboard(refreshed ?? newDashboard), warnings }, { status: 201 });
}
