import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decideDashboardAccess } from '@/lib/access/org-edit';
import { dashboards } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import { ConnectionsUnreadableError, restoreDashboardVersion, VersionWidgetsTakenError } from '@/lib/dashboard/version-manager';
import { recertifyRestoredVersion, revokeCertificationIfChangedSafe } from '@/lib/dashboards/certification';

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id, versionId } = await params;

  const [dashboard] = await db
    .select({ userId: dashboards.userId, viewAccess: dashboards.viewAccess, editAccess: dashboards.editAccess })
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.orgId, orgId)));

  if (!dashboard) {
    return NextResponse.json({ error: 'Dashboard not found' }, { status: 404 });
  }
  const access = decideDashboardAccess(dashboard, user.id);
  if (!access.canEdit) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  let result;
  try {
    result = await restoreDashboardVersion(id, versionId, user.id, orgId);
  } catch (error) {
    // Refused before anything was written: retrying gets the same answer.
    if (error instanceof VersionWidgetsTakenError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (!(error instanceof ConnectionsUnreadableError)) throw error;
    console.warn('[dashboard-restore]', error.message);
    return NextResponse.json({ error: "This org's connections can't be read right now; try again." }, { status: 503 });
  }
  if (!result) {
    return NextResponse.json({ error: 'Version not found' }, { status: 404 });
  }
  await revokeCertificationIfChangedSafe(id, orgId);
  // Restoring the certified version brings its certification back. That also
  // republishes the dashboard, which only the owner may do, so an org editor's
  // restore leaves it uncertified for the owner to re-certify.
  const recertified = access.isOwner && !isActingAsSomeoneElse(user)
    ? await recertifyRestoredVersion(id, versionId, orgId).catch((err) => {
        console.error(`[restore] Re-certification check failed for dashboard ${id}:`, err);
        return false;
      })
    : false;

  return NextResponse.json({
    success: true,
    active_version_id: result.activeVersionId,
    safety_version_id: result.safetyVersionId,
    recertified,
    warnings: result.warnings,
  });
}
