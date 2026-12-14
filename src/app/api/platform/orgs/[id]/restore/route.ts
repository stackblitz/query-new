import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { OrgDeletionError, restoreOrg } from '@/lib/orgs/deletion';
import { requirePlatformAdmin } from '@/lib/platform/admins';

const OrgId = z.uuid();

/**
 * Platform admins: undo an org's deletion before its purge. The
 * org's owners can't do it themselves: a deleted org can't be signed in to.
 */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;
  const id = OrgId.safeParse((await params).id);
  if (!id.success) return NextResponse.json({ error: 'No deleted organization with this id' }, { status: 404 });

  try {
    await restoreOrg({ orgId: id.data, actorEmail: admin.email });
    return NextResponse.json({ restored: true });
  } catch (err) {
    if (err instanceof OrgDeletionError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
