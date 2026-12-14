import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { dashboardCertificationReviews, dashboards, dashboardWidgets } from '@/lib/db/schema';

/**
 * The run's dashboard, only while it is in the run's org: widgets and reviews have no org_id,
 * so their writes reach the org through the dashboard. Shared by the dashboard and certification tools; it lives
 * here because certification.ts imports dashboard.ts.
 */
export function onRunDashboard(
  column: typeof dashboardWidgets.dashboardId | typeof dashboardCertificationReviews.dashboardId,
  dashboardId: string,
  orgId: string,
) {
  return and(
    eq(column, dashboardId),
    inArray(column, db.select({ id: dashboards.id }).from(dashboards).where(and(eq(dashboards.id, dashboardId), eq(dashboards.orgId, orgId)))),
  );
}
