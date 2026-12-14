import { NextRequest, NextResponse } from 'next/server';
import { recordUserAuditEvent } from '@/lib/audit';
import { isActingAsSomeoneElse } from '@/lib/auth/acting-as';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decks, deckSlides, deckAssets, runs } from '@/lib/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { resolveDeckAccess, canView, canEdit, canManage } from '@/lib/deck/access';
import { toPublicDeckDTO } from '@/lib/deck/public-dto';
import { DECK_SUBTITLE_MAX, deckThemeSchema, parseDeckTitle } from '@/lib/deck/validation';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  // Decks have no public link: signed out, every deck resolves to 'none'.
  if (!user) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  const orgId = await resolveOrgId(user);
  const role = await resolveDeckAccess(id, user.id, orgId);
  if (!canView(role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const [deck] = await db.select().from(decks).where(and(eq(decks.id, id), eq(decks.orgId, orgId)));
  if (!deck) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const slides = await db.select().from(deckSlides).where(eq(deckSlides.deckId, id));
  const assets = await db.select().from(deckAssets).where(eq(deckAssets.deckId, id));

  if (role === 'viewer') return NextResponse.json(toPublicDeckDTO(deck, slides, assets));

  return NextResponse.json({
    id: deck.id, title: deck.title, subtitle: deck.subtitle, visibility: deck.visibility,
    theme: deck.theme, thumbnail: deck.thumbnail, active_version_id: deck.activeVersionId,
    session_id: deck.sessionId, approved_outline: deck.approvedOutline, role,
    slides: [...slides].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1)).map((s) => ({
      id: s.id, sort_order: s.sortOrder, type: s.type, config: s.config, kicker: s.kicker,
      speaker_notes: s.speakerNotes, source_label: s.sourceLabel, query: s.query, connection_label: s.connectionLabel, asset_id: s.assetId,
    })),
    assets: assets.map((a) => ({ id: a.id, media_type: a.mediaType, data: a.data, caption: a.caption, alt_text: a.altText })),
  });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const role = await resolveDeckAccess(id, user.id, orgId);
  if (!canEdit(role)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const body = await req.json().catch(() => ({}));
  // A JSON null body threw on body.title as a 500; a blank or non-string title was saved or silently dropped.
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
  }
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (body.title !== undefined) {
    const t = parseDeckTitle(body.title);
    if (!t.ok) return NextResponse.json({ error: t.error }, { status: 400 });
    patch.title = t.title;
  }
  if (typeof body.subtitle === 'string' && body.subtitle.length > DECK_SUBTITLE_MAX) {
    return NextResponse.json({ error: `subtitle must be at most ${DECK_SUBTITLE_MAX} characters` }, { status: 400 });
  }
  if (body.subtitle === null || typeof body.subtitle === 'string') patch.subtitle = body.subtitle;
  if (body.theme !== undefined) {
    const t = deckThemeSchema.safeParse(body.theme);
    if (!t.success) return NextResponse.json({ error: 'Invalid theme' }, { status: 400 });
    patch.theme = t.data;
  }
  // Owner-only: visibility. An editor may not publish/unpublish a deck.
  if (body.visibility !== undefined) {
    if (!canManage(role)) return NextResponse.json({ error: 'Only the owner can change visibility' }, { status: 403 });
    if (!['private', 'org'].includes(body.visibility)) return NextResponse.json({ error: 'Invalid visibility' }, { status: 400 });
    // Sharing with the org would outlive the impersonation; making it private only takes access away.
    if (body.visibility === 'org' && isActingAsSomeoneElse(user)) {
      return NextResponse.json({ error: 'Decks cannot be shared while acting as another user' }, { status: 403 });
    }
    patch.visibility = body.visibility;
  }
  await db.update(decks).set(patch).where(and(eq(decks.id, id), eq(decks.orgId, orgId)));
  if (patch.visibility !== undefined) {
    await recordUserAuditEvent(user, { orgId, action: 'deck.visibility_change', target: id, metadata: { to: patch.visibility } });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  if (!canManage(await resolveDeckAccess(id, user.id, orgId))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  await db.update(runs).set({ status: 'cancelled', completedAt: new Date() }).where(and(eq(runs.deckId, id), eq(runs.orgId, orgId), inArray(runs.status, ['queued', 'pending'])));
  await db.delete(decks).where(and(eq(decks.id, id), eq(decks.orgId, orgId)));
  return NextResponse.json({ ok: true });
}
