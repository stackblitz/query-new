import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { recordUserAuditEvent } from '@/lib/audit';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { switchActiveOrg } from '@/lib/orgs/switch';

// Switch the org the user acts in. Every refusal is the same 404, so
// it can't tell an org that exists from one that doesn't.

// guid, not uuid: SINGLE_ORG_ID (…0001) has no RFC version nibble, and z.uuid() rejects it.
const BodySchema = z.strictObject({ orgId: z.guid() });

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = BodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

  // The impersonated user's profile isn't the admin's to change.
  if (user.isImpersonating) {
    return NextResponse.json({ error: 'Cannot switch organization while impersonating' }, { status: 403 });
  }

  const orgId = body.data.orgId.toLowerCase();
  if (!(await switchActiveOrg(user, orgId))) {
    return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
  }
  // In the org switched to: the one the user now acts in. No previous org: its
  // id isn't the destination org's admins' to see.
  await recordUserAuditEvent(user, { orgId, action: 'org.switch', target: orgId });
  return NextResponse.json({ activeOrgId: orgId });
}
