import { NextRequest, NextResponse } from 'next/server';
import { insertUserAuditEvent, recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { sessions, sessionMembers, profiles, dashboards } from '@/lib/db/schema';
import { eq, and } from 'drizzle-orm';
import { NOT_A_MEMBER, resolveInvitee, withLiveInvitee } from '@/lib/orgs/invitee';
import { parseInviteEmail, type InviteTarget } from '@/lib/access/org-edit';
import { getAllowedEmailDomains } from '@/lib/auth/config';
import { getSessionAccess } from '@/lib/sessions/access';
import { orgCanEdit } from '@/lib/access/visibility';
import { isPaperSession } from '@/lib/paper/access';

type RouteParams = { params: Promise<{ id: string }> };

/** GET /api/sessions/[id]/members — list all members */
export async function GET(_req: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;

  // Verify user has access to this session
  const membership = await getMembership(sessionId, user.id, orgId);
  if (!membership) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const members = await db
    .select({
      id: sessionMembers.id,
      sessionId: sessionMembers.sessionId,
      userId: sessionMembers.userId,
      email: profiles.email,
      role: sessionMembers.role,
      invitedBy: sessionMembers.invitedBy,
      invitedAt: sessionMembers.invitedAt,
      acceptedAt: sessionMembers.acceptedAt,
    })
    .from(sessionMembers)
    .innerJoin(profiles, eq(sessionMembers.userId, profiles.id))
    .where(eq(sessionMembers.sessionId, sessionId));
  // A paper's collaborators are the rows someone invited (paperMemberRole): one an older build auto-joined grants nothing, so it isn't listed.
  const paperSession = await isPaperSession(sessionId, orgId);
  const listed = paperSession ? members.filter((m) => m.invitedBy || m.role === 'owner') : members;

  return NextResponse.json({
    orgCanEdit: membership.orgCanEdit,
    members: listed.map((m) => ({
      id: m.id,
      session_id: m.sessionId,
      user_id: m.userId,
      email: m.email,
      role: m.role,
      invited_by: m.invitedBy,
      invited_at: m.invitedAt,
      accepted_at: m.acceptedAt,
    })),
  });
}

/**
 * POST /api/sessions/[id]/members — invite a user by `email`, or let everyone
 * edit with `{ everyone: true }`
 */
export async function POST(req: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // The grant would outlive the impersonation: the admin could invite themselves.
  if (isActingAsSomeoneElse(user)) {
    return NextResponse.json({ error: 'Members cannot be invited while acting as another user' }, { status: 403 });
  }
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;

  // Only owners can invite
  const membership = await getMembership(sessionId, user.id, orgId);
  if (!membership || membership.role !== 'owner') {
    return NextResponse.json({ error: 'Only owners can invite members' }, { status: 403 });
  }

  const body = await req.json();
  const { role = 'editor' } = body as { email?: unknown; role?: string };
  const target = await inviteTarget(body, orgId);

  if (target.kind === 'invalid') {
    return NextResponse.json({ error: target.error }, { status: 400 });
  }
  if (!['editor', 'viewer'].includes(role)) {
    return NextResponse.json({ error: 'Role must be editor or viewer' }, { status: 400 });
  }

  // Everyone may edit. Stored as edit_access, not a member row.
  if (target.kind === 'org') {
    if (role !== 'editor') {
      return NextResponse.json({ error: 'Inviting everyone grants edit access; viewer is not supported' }, { status: 400 });
    }
    const denial = (await backingDashboardDenial(sessionId, orgId)) ?? (await backingPaperDenial(sessionId, orgId));
    if (denial) return denial;
    await db.update(sessions).set({ editAccess: 'org' }).where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));
    await recordUserAuditEvent(user, { orgId, action: 'session.org_edit_change', target: sessionId, metadata: { editAccess: 'org' } });
    return NextResponse.json({ orgCanEdit: true });
  }
  const { email } = target;

  // Multi-tenant, another org's chat reaches only its members.
  const invitedProfile = await resolveInvitee(email, orgId);
  if (invitedProfile && 'refused' in invitedProfile) return NextResponse.json({ error: invitedProfile.refused }, { status: 400 });
  if (!invitedProfile) return NextResponse.json({ error: NOT_A_MEMBER }, { status: 404 });

  // The audit rows are written under the grant's profile lock too: else a deletion committing
  // after the grant would leave them, created past the deletion's cutoff, naming the deleted email.
  const granted = await withLiveInvitee(invitedProfile.id, async (tx) => {
    // Check if already a member
    const [existing] = await tx
      .select({ id: sessionMembers.id, role: sessionMembers.role })
      .from(sessionMembers)
      .where(and(eq(sessionMembers.sessionId, sessionId), eq(sessionMembers.userId, invitedProfile.id)));

    if (existing) {
      // Update role if already a member. Record who invited them too: a user who
      // first auto-joined a public session has no inviter, and an explicit invite
      // is what lets them run a bound workflow on the owner's role (run-target-access.ts).
      const [updated] = await tx
        .update(sessionMembers)
        .set({ role, invitedBy: user.id })
        .where(and(eq(sessionMembers.id, existing.id), eq(sessionMembers.sessionId, sessionId)))
        .returning();
      if (existing.role !== role) {
        await insertUserAuditEvent(tx, user, { orgId, action: 'session.member_role_change', target: sessionId, metadata: { member: email, from: existing.role, to: role } });
      }
      return { member: updated, updated: true };
    }

    // Insert new member
    const [member] = await tx
      .insert(sessionMembers)
      .values({
        sessionId,
        userId: invitedProfile.id,
        role,
        invitedBy: user.id,
      })
      .returning();
    await insertUserAuditEvent(tx, user, { orgId, action: 'session.member_add', target: sessionId, metadata: { member: email, role } });
    return { member, updated: false };
  });
  // Their account was deleted since the lookup.
  if (!granted) return NextResponse.json({ error: NOT_A_MEMBER }, { status: 404 });
  return NextResponse.json(granted, granted.updated ? undefined : { status: 201 });
}

/** DELETE /api/sessions/[id]/members?userId=<id> — remove a member */
export async function DELETE(req: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;
  const { searchParams } = new URL(req.url);
  const targetUserId = searchParams.get('userId');

  // ?everyone=1 revokes the org-wide share (owner only)
  if (searchParams.get('everyone') === '1') {
    const membership = await getMembership(sessionId, user.id, orgId);
    if (!membership || membership.role !== 'owner') {
      return NextResponse.json({ error: 'Only owners can change sharing' }, { status: 403 });
    }
    const denial = (await backingDashboardDenial(sessionId, orgId)) ?? (await backingPaperDenial(sessionId, orgId));
    if (denial) return denial;
    await db.update(sessions).set({ editAccess: 'private' }).where(and(eq(sessions.id, sessionId), eq(sessions.orgId, orgId)));
    await recordUserAuditEvent(user, { orgId, action: 'session.org_edit_change', target: sessionId, metadata: { editAccess: 'private' } });
    return NextResponse.json({ orgCanEdit: false });
  }

  if (!targetUserId) {
    return NextResponse.json({ error: 'userId is required' }, { status: 400 });
  }

  const membership = await getMembership(sessionId, user.id, orgId);
  if (!membership) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // Only owners can remove others; anyone can remove themselves
  if (membership.role !== 'owner' && targetUserId !== user.id) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Cannot remove the owner
  const [targetMembership] = await db
    .select({ role: sessionMembers.role })
    .from(sessionMembers)
    .where(and(eq(sessionMembers.sessionId, sessionId), eq(sessionMembers.userId, targetUserId)));

  if (targetMembership?.role === 'owner') {
    return NextResponse.json({ error: 'Cannot remove the session owner' }, { status: 400 });
  }

  const removed = await db
    .delete(sessionMembers)
    .where(and(eq(sessionMembers.sessionId, sessionId), eq(sessionMembers.userId, targetUserId)))
    .returning({ id: sessionMembers.id });

  if (removed.length > 0) {
    await recordUserAuditEvent(user, { orgId, action: 'session.member_remove', target: sessionId, metadata: { memberId: targetUserId } });
  }
  return NextResponse.json({ success: true });
}

/** PATCH /api/sessions/[id]/members — update a member's role */
export async function PATCH(req: NextRequest, { params }: RouteParams) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);

  const { id: sessionId } = await params;

  const membership = await getMembership(sessionId, user.id, orgId);
  if (!membership || membership.role !== 'owner') {
    return NextResponse.json({ error: 'Only owners can change roles' }, { status: 403 });
  }

  const body = await req.json();
  const { userId: targetUserId, role } = body as { userId: string; role: string };

  if (!['editor', 'viewer'].includes(role)) {
    return NextResponse.json({ error: 'Role must be editor or viewer' }, { status: 400 });
  }
  // As for invites; making someone a viewer only takes access away.
  if (role === 'editor' && isActingAsSomeoneElse(user)) {
    return NextResponse.json({ error: 'Members cannot be made editors while acting as another user' }, { status: 403 });
  }

  const [before] = await db
    .select({ role: sessionMembers.role, invitedBy: sessionMembers.invitedBy })
    .from(sessionMembers)
    .where(and(eq(sessionMembers.sessionId, sessionId), eq(sessionMembers.userId, targetUserId)));
  // Not a paper's collaborator (GET doesn't list it): a role on it would grant nothing. Inviting them (POST) does.
  if (before && !before.invitedBy && (await isPaperSession(sessionId, orgId))) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  }

  const [updated] = await db
    .update(sessionMembers)
    .set({ role })
    .where(and(eq(sessionMembers.sessionId, sessionId), eq(sessionMembers.userId, targetUserId)))
    .returning();

  if (!updated) {
    return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  }

  if (before?.role !== role) {
    await recordUserAuditEvent(user, { orgId, action: 'session.member_role_change', target: sessionId, metadata: { memberId: targetUserId, from: before?.role ?? null, to: role } });
  }
  return NextResponse.json({ member: updated });
}

async function inviteTarget(body: { email?: unknown; everyone?: unknown }, orgId: string): Promise<InviteTarget> {
  if (body.everyone === true) {
    return body.email === undefined
      ? { kind: 'org' }
      : { kind: 'invalid', error: 'Send either email or everyone, not both' };
  }
  // Only a typed wildcard needs the org's domains, so an ordinary invite
  // doesn't depend on the sign-in settings loading.
  const wildcard = typeof body.email === 'string' && body.email.includes('*');
  return parseInviteEmail(body.email, wildcard ? await getAllowedEmailDomains(orgId) : []);
}

// Helper: the user's role in a session. A user with no grant who may still
// view it (SessionAccess.canView) is a viewer; one who may not gets null.
async function getMembership(sessionId: string, userId: string, orgId: string) {
  const access = await getSessionAccess(sessionId, userId, orgId);
  if (!access?.canView) return null;
  return { role: access.role ?? ('viewer' as const), orgCanEdit: orgCanEdit(access.editAccess) };
}

// A dashboard's chat session mirrors the dashboard's org flag
// (PATCH /api/dashboards/[id]); changing it here would let the two drift.
async function backingDashboardDenial(sessionId: string, orgId: string) {
  const [dashboard] = await db
    .select({ id: dashboards.id })
    .from(dashboards)
    .where(and(eq(dashboards.sessionId, sessionId), eq(dashboards.orgId, orgId)))
    .limit(1);
  if (!dashboard) return null;
  return NextResponse.json(
    { error: 'This chat belongs to a dashboard — share it from the dashboard instead' },
    { status: 409 },
  );
}

// Likewise a paper's (PATCH /api/papers/[id]): papers.edit_access is what grants paper edit.
async function backingPaperDenial(sessionId: string, orgId: string) {
  if (!(await isPaperSession(sessionId, orgId))) return null;
  return NextResponse.json(
    { error: 'This chat belongs to a paper — share it from the paper instead' },
    { status: 409 },
  );
}
