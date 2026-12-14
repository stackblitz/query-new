import { NextRequest, NextResponse } from 'next/server';
import { sql } from 'drizzle-orm';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { sessionReads } from '@/lib/db/schema';
import { getSessionAccess } from '@/lib/sessions/access';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * POST /api/sessions/[id]/viewed — the caller has seen the session as it is
 * now, which clears its "new result" in their history list and mutes a failure.
 * Per user: other people the session is shared with are unaffected.
 */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;
  const access = await getSessionAccess(sessionId, user.id, orgId);
  if (!access?.canView) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  await db
    .insert(sessionReads)
    .values({ userId: user.id, sessionId, orgId })
    .onConflictDoUpdate({
      target: [sessionReads.userId, sessionReads.sessionId],
      set: { lastViewedAt: sql`now()`, orgId },
    });

  return NextResponse.json({ ok: true });
}
