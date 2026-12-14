import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { orgActiveCondition } from '@/lib/orgs/status';
import { db } from '@/lib/db';
import { runCrossOrg } from '@/lib/db/org-context';
import { shareLinks, sessions, messages, artifacts, profiles } from '@/lib/db/schema';
import { toPublicShareDTO } from '@/lib/sessions/public-share-dto';
import { eq, and, asc, getTableColumns, isNull } from 'drizzle-orm';
import { z } from 'zod';

// A share link's id is its credential (GET /api/share?id=, /share/<id>), so audit
// rows carry this digest instead: enough to pair a create with its revoke.
const linkDigest = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 12);

// Omitted (or null) keeps the link until it is revoked. Anything else must
// leave the link live for at least a day: 0 or a negative count would create
// one that is already expired, and a non-number an invalid date.
const SHARE_LINK_MAX_EXPIRY_DAYS = 365;
const ExpiresInDaysSchema = z.number().int().min(1).max(SHARE_LINK_MAX_EXPIRY_DAYS).nullish();

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const shareId = searchParams.get('id');

  if (!shareId) {
    return NextResponse.json({ error: 'Share ID is required' }, { status: 400 });
  }

  // Legacy links must not open a successor's live conversation after handover.
  // Inactive creators and orgs answer as unknown links, without disclosing why.
  // org-scope: a public share link opens from any org; the link is the grant.
  const [shareLink] = await runCrossOrg('public share link', () => db
    .select(getTableColumns(shareLinks))
    .from(shareLinks)
    .innerJoin(sessions, eq(sessions.id, shareLinks.sessionId))
    .innerJoin(profiles, eq(profiles.id, shareLinks.createdBy))
    .where(and(
      eq(shareLinks.id, shareId),
      eq(shareLinks.isActive, true),
      isNull(profiles.disabledAt),
      isNull(profiles.removedAt),
      eq(sessions.userId, shareLinks.createdBy),
      orgActiveCondition(sessions.orgId),
    )));

  if (!shareLink) {
    return NextResponse.json({ error: 'Share link not found' }, { status: 404 });
  }

  // Check expiration
  if (shareLink.expiresAt && new Date(shareLink.expiresAt) < new Date()) {
    return NextResponse.json({ error: 'Share link has expired' }, { status: 410 });
  }

  // Only what the share page renders (toPublicShareDTO): the link opens the
  // session to anyone who holds it, signed in or not.
  // org-scope: a public share link of an active org opens its session from any org; the link is the grant.
  const [session] = await runCrossOrg('public share link', () => db
    .select({ id: sessions.id, title: sessions.title, createdAt: sessions.createdAt })
    .from(sessions)
    .where(eq(sessions.id, shareLink.sessionId)));

  const [msgRows, artRows] = await Promise.all([
    db
      .select({ id: messages.id, role: messages.role, content: messages.content, createdAt: messages.createdAt })
      .from(messages)
      .where(eq(messages.sessionId, shareLink.sessionId))
      .orderBy(asc(messages.createdAt)),
    db
      .select({
        id: artifacts.id,
        messageId: artifacts.messageId,
        type: artifacts.type,
        title: artifacts.title,
        data: artifacts.data,
        createdAt: artifacts.createdAt,
      })
      .from(artifacts)
      .where(eq(artifacts.sessionId, shareLink.sessionId))
      .orderBy(asc(artifacts.createdAt)),
  ]);

  return NextResponse.json(toPublicShareDTO(session, msgRows, artRows));
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // The link is a credential that would outlive the impersonation.
  if (isActingAsSomeoneElse(user)) {
    return NextResponse.json({ error: 'Share links cannot be created while acting as another user' }, { status: 403 });
  }
  const orgId = await resolveOrgId(user);

  const body = await request.json();
  const { sessionId, expiresInDays } = body;

  if (!sessionId) {
    return NextResponse.json({ error: 'Session ID is required' }, { status: 400 });
  }
  const expiry = ExpiresInDaysSchema.safeParse(expiresInDays);
  if (!expiry.success) {
    return NextResponse.json({ error: `expiresInDays must be a whole number of days from 1 to ${SHARE_LINK_MAX_EXPIRY_DAYS}` }, { status: 400 });
  }

  // Verify user owns the session
  const [session] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id), eq(sessions.orgId, orgId)));

  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  // Calculate expiration
  let expiresAt: Date | null = null;
  if (expiry.data != null) {
    expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + expiry.data);
  }

  const [shareLink] = await db
    .insert(shareLinks)
    .values({
      sessionId,
      createdBy: user.id,
      expiresAt,
    })
    .returning();

  await recordUserAuditEvent(user, { orgId, action: 'share_link.create', target: sessionId, metadata: { linkDigest: linkDigest(shareLink.id), expiresAt: shareLink.expiresAt?.toISOString() ?? null } });
  return NextResponse.json({
    shareLink: {
      id: shareLink.id,
      session_id: shareLink.sessionId,
      created_by: shareLink.createdBy,
      expires_at: shareLink.expiresAt,
      is_active: shareLink.isActive,
      created_at: shareLink.createdAt,
    },
  }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const shareId = searchParams.get('id');

  if (!shareId) {
    return NextResponse.json({ error: 'Share ID is required' }, { status: 400 });
  }

  // The link's creator may revoke it from any org they act in (or while
  // impersonated): the id is a live credential, so it must never be stranded.
  const [link] = await db
    .select({ sessionId: shareLinks.sessionId, orgId: sessions.orgId })
    .from(shareLinks)
    .innerJoin(sessions, eq(sessions.id, shareLinks.sessionId))
    .where(and(eq(shareLinks.id, shareId), eq(shareLinks.createdBy, user.id)));
  if (!link) return NextResponse.json({ error: 'Share link not found' }, { status: 404 });

  const [revoked] = await db
    .update(shareLinks)
    .set({ isActive: false })
    .where(
      and(
        eq(shareLinks.id, shareId),
        eq(shareLinks.createdBy, user.id),
        eq(shareLinks.sessionId, link.sessionId),
      ),
    )
    .returning({ sessionId: shareLinks.sessionId });

  if (!revoked) return NextResponse.json({ error: 'Share link not found' }, { status: 404 });
  // In the shared session's org.
  await recordUserAuditEvent(user, { orgId: link.orgId, action: 'share_link.revoke', target: revoked.sessionId, metadata: { linkDigest: linkDigest(shareId) } });
  return NextResponse.json({ success: true });
}
