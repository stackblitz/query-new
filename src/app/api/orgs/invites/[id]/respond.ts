import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { AccessChangeError } from '@/lib/roles/manage';

// Shared by accept and decline: a signed-in user answering their own add to
// another org (src/lib/roles/org-members.ts has the rules). The invite is
// found by its id and the user's email, so nobody can answer another's.
// Cross-site POSTs are refused before this, by the proxy's same-origin check
// for every /api route.

export async function respondToInvite(
  params: Promise<{ id: string }>,
  respond: (email: string, inviteId: string) => Promise<Record<string, unknown>>,
): Promise<NextResponse> {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // The impersonated user's invitations aren't the admin's to answer.
  if (user.isImpersonating) {
    return NextResponse.json({ error: 'Cannot answer an invitation while impersonating' }, { status: 403 });
  }

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid invitation id' }, { status: 400 });
  }

  try {
    return NextResponse.json(await respond(user.email, id));
  } catch (err) {
    if (err instanceof AccessChangeError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
