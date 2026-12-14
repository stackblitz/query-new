import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { createOrg, OrgCreateError } from '@/lib/orgs/create';
import { isMultiTenant } from '@/lib/orgs/platform';
import { listMyOrgs } from '@/lib/orgs/switch';
import { listMyInvites } from '@/lib/roles/org-members';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// The org switcher: the orgs the user can act in, the one they act
// in, and the open adds to other orgs they can accept.
export async function GET() {
  // Every page's header asks; with one org there is nothing to show, so answer
  // before any auth or database work.
  if (!isMultiTenant()) return NextResponse.json({ orgs: [], activeOrgId: SINGLE_ORG_ID, canSwitch: false, invites: [] });
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  // An impersonating admin acts in their own org and may not see the target's
  // other orgs or invitations; switching would write the target's profile.
  if (user.isImpersonating) {
    const { orgs, activeOrgId } = await listMyOrgs(user);
    return NextResponse.json({ orgs: orgs.filter((org) => org.id === activeOrgId), activeOrgId, canSwitch: false, invites: [] });
  }
  // One resolution for both the active flags and activeOrgId.
  const [{ orgs, activeOrgId }, invites] = await Promise.all([listMyOrgs(user), listMyInvites(user.email)]);
  return NextResponse.json({ orgs, activeOrgId, canSwitch: true, invites });
}

// Create an org; the creator owns it and now acts in it. The name
// and slug rules live in src/lib/orgs/create.ts.
const CreateSchema = z.strictObject({ name: z.string(), slug: z.string().optional() });

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!isMultiTenant()) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  // The org would be owned by, and switch, the impersonated user.
  if (user.isImpersonating) {
    return NextResponse.json({ error: 'Cannot create an organization while impersonating' }, { status: 403 });
  }

  const body = CreateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

  try {
    const org = await createOrg(user, body.data);
    return NextResponse.json({ org }, { status: 201 });
  } catch (err) {
    if (err instanceof OrgCreateError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
