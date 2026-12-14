import { NextRequest, NextResponse } from 'next/server';
import { insertUserAuditEvent, recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { deckShares, profiles } from '@/lib/db/schema';
import { and, eq, ne } from 'drizzle-orm';
import { resolveDeckAccess, canManage } from '@/lib/deck/access';
import { normalizeEmail } from '@/lib/auth/validation';
import { findOrgMemberByEmail, NOT_A_MEMBER, withLiveInvitee } from '@/lib/orgs/invitee';

// Multi-tenant, anyone can create an org and a deck, so neither
// answer may tell whether an address has an account elsewhere: the target is
// only looked for among the deck org's members, or the deck's own shares.

/** The request's org when `user` may manage the deck's shares, else null. */
async function ownerGate(id: string, user: { id: string }): Promise<string | null> {
  const orgId = await resolveOrgId(user);
  return canManage(await resolveDeckAccess(id, user.id, orgId)) ? orgId : null;
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!(await ownerGate(id, user))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const rows = await db.select({ userId: deckShares.userId, role: deckShares.role, email: profiles.email })
    .from(deckShares).leftJoin(profiles, eq(profiles.id, deckShares.userId)).where(eq(deckShares.deckId, id));
  return NextResponse.json(rows.map((r) => ({ user_id: r.userId, role: r.role, email: r.email })));
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // The share would outlive the impersonation: the admin could share the deck with themselves.
  if (isActingAsSomeoneElse(user)) {
    return NextResponse.json({ error: 'Decks cannot be shared while acting as another user' }, { status: 403 });
  }
  const orgId = await ownerGate(id, user);
  if (!orgId) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { email, role } = await req.json().catch(() => ({})) as { email?: string; role?: string };
  if (!email || (role !== 'viewer' && role !== 'editor')) return NextResponse.json({ error: 'email and role (viewer|editor) required' }, { status: 400 });

  const target = await findOrgMemberByEmail(email, orgId);
  if (!target) return NextResponse.json({ error: NOT_A_MEMBER }, { status: 404 });

  // A row comes back only when inserted or its role changed: a same-role re-add is a no-op, not an event.
  // The audit row is written under the grant's profile lock too: else a deletion committing
  // after the grant would leave it, created past the deletion's cutoff, naming the deleted email.
  const granted = await withLiveInvitee(target.id, async (tx) => {
    const changed = await tx.insert(deckShares).values({ deckId: id, userId: target.id, role })
      .onConflictDoUpdate({ target: [deckShares.deckId, deckShares.userId], set: { role }, setWhere: ne(deckShares.role, role) })
      .returning({ userId: deckShares.userId });
    if (changed.length > 0) await insertUserAuditEvent(tx, user, { orgId, action: 'deck.member_add', target: id, metadata: { member: normalizeEmail(email), role } });
    return true;
  });
  // Their account was deleted since the lookup.
  if (!granted) return NextResponse.json({ error: NOT_A_MEMBER }, { status: 404 });
  // NOTE: session_members seeding for editor chat is deferred to Phase 2 (lands with the /api/chat deck bridge).
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await ownerGate(id, user);
  if (!orgId) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const { email } = await req.json().catch(() => ({})) as { email?: string };
  if (!email) return NextResponse.json({ error: 'email required' }, { status: 400 });
  const [target] = await db.select({ id: deckShares.userId }).from(deckShares).innerJoin(profiles, eq(profiles.id, deckShares.userId))
    .where(and(eq(deckShares.deckId, id), eq(profiles.email, normalizeEmail(email))));
  if (!target) return NextResponse.json({ error: 'Not shared with that email' }, { status: 404 });
  const removed = await db.delete(deckShares).where(and(eq(deckShares.deckId, id), eq(deckShares.userId, target.id))).returning({ userId: deckShares.userId });
  if (removed.length > 0) {
    await recordUserAuditEvent(user, { orgId, action: 'deck.member_remove', target: id, metadata: { member: normalizeEmail(email) } });
  }
  return NextResponse.json({ ok: true });
}
