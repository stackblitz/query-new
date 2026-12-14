import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getOrgAccess } from '@/lib/admin';
import { requireAdmin } from '@/lib/auth/require-admin';
import { endSupportSessionAsOrg, SUPPORT_OWNER_ONLY } from '@/lib/platform/support';

const EndSchema = z.strictObject({ reason: z.string().trim().max(500).optional() });

/**
 * An owner ends a platform support session live in their org: its
 * support.end row, with the owner as actor and their reason, refuses every
 * request under it from then on. Only a session of the owner's own org: any
 * other id is 404. Cross-site requests are refused by the proxy.
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  if ((await getOrgAccess(admin.email, admin.orgId))?.role !== 'owner') return NextResponse.json({ error: SUPPORT_OWNER_ONLY }, { status: 403 });
  const { sessionId } = await params;
  if (!z.uuid().safeParse(sessionId).success) return NextResponse.json({ error: 'Invalid session id' }, { status: 400 });
  const body = EndSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

  const result = await endSupportSessionAsOrg({ orgId: admin.orgId, sessionId, ownerEmail: admin.email, reason: body.data.reason || null });
  if (result === 'not-found') return NextResponse.json({ error: 'No live support session with that id in this organization' }, { status: 404 });
  return NextResponse.json({ ended: true });
}
