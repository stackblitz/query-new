import { NextResponse } from 'next/server';
import { getOrgAccess } from '@/lib/admin';
import { requireAdmin } from '@/lib/auth/require-admin';
import { listLiveSupportSessions, SUPPORT_OWNER_ONLY } from '@/lib/platform/support';

/**
 * Settings → Admin → Audit log: the platform support sessions live
 * in the owner's org. Owners only, as they are the ones notified when one
 * starts; the real session's email, so impersonation never counts.
 */
export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  if ((await getOrgAccess(admin.email, admin.orgId))?.role !== 'owner') return NextResponse.json({ error: SUPPORT_OWNER_ONLY }, { status: 403 });
  return NextResponse.json({ sessions: await listLiveSupportSessions(admin.orgId) });
}
