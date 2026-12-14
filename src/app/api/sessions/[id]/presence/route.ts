import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { getSessionAccess } from '@/lib/sessions/access';
import { listViewers, recordPresence, removePresence } from '@/lib/sessions/presence';

type RouteParams = { params: Promise<{ id: string }> };

/** One per browser tab, so a user's tabs count once and leave one at a time. */
const clientIdSchema = z.string().uuid();
/** Not a session id: nothing to look up, and nothing to put in a NOTIFY payload. */
const isSessionId = (id: string) => z.string().uuid().safeParse(id).success;

function clientIdOf(request: NextRequest): string | null {
  const parsed = clientIdSchema.safeParse(request.nextUrl.searchParams.get('clientId'));
  return parsed.success ? parsed.data : null;
}

/**
 * POST /api/sessions/[id]/presence?clientId= — heartbeat from a tab showing the
 * session, every 15s while it is visible. Returns who else is viewing
 * it. Access is checked like the session stream's, so only people who may see
 * the session appear in it or learn who does.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;
  const clientId = clientIdOf(request);
  if (!clientId) {
    return NextResponse.json({ error: 'clientId must be a UUID' }, { status: 400 });
  }

  const access = isSessionId(sessionId) ? await getSessionAccess(sessionId, user.id, orgId) : null;
  if (!access?.canView) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const key = { orgId, sessionId };
  await recordPresence({ ...key, userId: user.id, clientId });
  return NextResponse.json({ viewers: await listViewers(key, user.id) });
}

/**
 * DELETE /api/sessions/[id]/presence?clientId= — the tab stopped showing the
 * session. No access check: it only removes the caller's own tab, which must go
 * even when they have just lost access.
 */
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;
  const clientId = clientIdOf(request);
  if (!clientId) {
    return NextResponse.json({ error: 'clientId must be a UUID' }, { status: 400 });
  }
  if (!isSessionId(sessionId)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  await removePresence({ orgId, sessionId, userId: user.id, clientId });
  return NextResponse.json({ ok: true });
}
