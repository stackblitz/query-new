import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { resolveOrgId } from '@/lib/orgs/context';
import { chatMentionSuggestions } from '@/lib/comments/mentionable';
import { sessionPath } from '@/lib/comments/target';
import { getSessionAccess } from '@/lib/sessions/access';

type RouteParams = { params: Promise<{ id: string }> };

/**
 * GET /api/sessions/[id]/mentionable?q=: the people the chat's owner can
 * @mention in a message (chatMentionSuggestions), for the composer's @ list.
 * Owner only, as inviteChatMentions acts only on the owner's messages, and
 * only in a plain conversation (by its rule, sessionPath): a paper's,
 * dashboard's or workflow's people are shared from there. Not while acting as
 * another user: inviteChatMentions invites nobody then, so the list offers nobody.
 */
export async function GET(request: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (isActingAsSomeoneElse(user)) {
    return NextResponse.json({ error: 'Members cannot be invited while acting as another user' }, { status: 403 });
  }
  const orgId = await resolveOrgId(user);
  const { id: sessionId } = await params;

  const access = await getSessionAccess(sessionId, user.id, orgId);
  if (!access?.canView) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (access.role !== 'owner' || !(await sessionPath(sessionId, orgId)).startsWith('/chat/')) {
    return NextResponse.json({ error: 'Only the owner can invite people from the chat' }, { status: 403 });
  }

  const query = request.nextUrl.searchParams.get('q') ?? '';
  return NextResponse.json({ people: await chatMentionSuggestions({ sessionId, orgId, userId: user.id, query }) });
}
