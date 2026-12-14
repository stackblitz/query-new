import { NextRequest, NextResponse } from 'next/server';
import { insertUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { workflowMembers } from '@/lib/db/schema';
import { getWorkflowRole } from '@/lib/agent/tools/workflow-app';
import { resolveInvitee, withLiveInvitee } from '@/lib/orgs/invitee';
import { resolveOrgId } from '@/lib/orgs/context';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // The grant would outlive the impersonation: the admin could invite themselves.
  if (isActingAsSomeoneElse(user)) {
    return NextResponse.json({ error: 'Apps cannot be shared while acting as another user' }, { status: 403 });
  }

  const { id: workflowId } = await params;
  const orgId = await resolveOrgId(user);

  // Only owners can manage members, of a workflow in the caller's org, by the
  // same rule as PATCH /api/workflows/[id] (getWorkflowRole): the email-domain check included.
  if ((await getWorkflowRole(workflowId, user.id, orgId)) !== 'owner') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Invites grant editor only. A 'link' or 'org' app is open to everyone in the
  // org without one; a 'private' app has no view-only invite yet, so sharing
  // it with someone means making them an editor (decideWorkflowRole ignores
  // any other member role).
  const { email } = (await request.json()) as { email?: string };
  const role = 'editor';
  if (!email?.trim()) return NextResponse.json({ error: 'email required' }, { status: 400 });

  // Look up the user by email
  const normalized = email.trim().toLowerCase();
  // The same rule as chat invites, the sign-in policy included.
  const invitee = await resolveInvitee(normalized, orgId);
  if (invitee && 'refused' in invitee) return NextResponse.json({ error: invitee.refused }, { status: 400 });
  const notAMember = () => NextResponse.json({ error: 'Only members of this organization can be invited' }, { status: 400 });
  if (!invitee) return notAMember();
  if (invitee.id === user.id) return NextResponse.json({ error: "You're already the owner" }, { status: 400 });

  // The audit row is written under the grant's profile lock too: else a deletion committing
  // after the grant would leave it, created past the deletion's cutoff, naming the deleted email.
  const granted = await withLiveInvitee(invitee.id, async (tx) => {
    const added = await tx
      .insert(workflowMembers)
      .values({
        workflowId,
        userId: invitee.id,
        role,
        invitedBy: user.id,
      })
      .onConflictDoNothing()
      .returning({ id: workflowMembers.id });
    if (added.length > 0) {
      await insertUserAuditEvent(tx, user, { orgId, action: 'workflow.member_add', target: workflowId, metadata: { member: normalized, role } });
    }
    return true;
  });
  // Their account was deleted since the lookup.
  if (!granted) return notAMember();

  return NextResponse.json({ ok: true }, { status: 201 });
}
