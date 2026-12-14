import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ORG_DELETION_RETENTION_DAYS } from '@/lib/orgs/deletion';
import { requirePlatformAdmin } from '@/lib/platform/admins';
import { setOrgStatus } from '@/lib/platform/orgs';

// Suspend or reactivate an org from the platform console. 404 for
// anyone but a platform admin. Cross-site requests are refused by the proxy,
// like every cookie-authenticated mutation under /api.
const BodySchema = z.strictObject({
  status: z.enum(['active', 'suspended']),
  reason: z.string().trim().max(500).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin();
  if (admin instanceof NextResponse) return admin;

  const { id } = await params;
  // guid, not uuid: SINGLE_ORG_ID (…0001) fails z.uuid(); it gets its own answer below.
  if (!z.guid().safeParse(id).success) return NextResponse.json({ error: 'Invalid org id' }, { status: 400 });
  const body = BodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

  const result = await setOrgStatus(id, body.data.status, admin.email, body.data.reason || null);
  if (result === 'deployment') {
    return NextResponse.json({ error: "The deployment's own organization can't be suspended or reactivated here" }, { status: 400 });
  }
  if (result === 'not-found') return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
  if (result === 'deleted') {
    return NextResponse.json(
      {
        error: `This organization is deleted. Restore it first (POST /api/platform/orgs/${id}/restore, within ${ORG_DELETION_RETENTION_DAYS} days of its deletion), then suspend or reactivate it.`,
      },
      { status: 409 },
    );
  }
  return NextResponse.json({ status: body.data.status, changed: result === 'changed' });
}
