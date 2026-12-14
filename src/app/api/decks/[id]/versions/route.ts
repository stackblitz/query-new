import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decks, deckVersions } from '@/lib/db/schema';
import { and, desc, eq } from 'drizzle-orm';
import { resolveDeckAccess, canEdit } from '@/lib/deck/access';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  if (!canEdit(await resolveDeckAccess(id, user.id, orgId))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  // deck_versions has no org_id: scoped through its deck, not only by the role check above.
  const rows = await db.select({
    id: deckVersions.id, version_number: deckVersions.versionNumber, author_kind: deckVersions.authorKind,
    change_summary: deckVersions.changeSummary, created_at: deckVersions.createdAt,
  }).from(deckVersions)
    .innerJoin(decks, eq(decks.id, deckVersions.deckId))
    .where(and(eq(deckVersions.deckId, id), eq(decks.orgId, orgId)))
    .orderBy(desc(deckVersions.versionNumber));
  return NextResponse.json(rows.map((r) => ({ ...r, created_at: r.created_at?.toISOString() ?? '' })));
}
