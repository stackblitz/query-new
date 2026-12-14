import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { resolveOrgId } from '@/lib/orgs/context';
import { db } from '@/lib/db';
import { decks, deckVersions } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import { resolveDeckAccess, canEdit } from '@/lib/deck/access';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string; versionId: string }> }) {
  const { id, versionId } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  if (!canEdit(await resolveDeckAccess(id, user.id, orgId))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  // deck_versions has no org_id: scoped through its deck, not only by the role check above.
  const [row] = await db.select({
    id: deckVersions.id, versionNumber: deckVersions.versionNumber, authorKind: deckVersions.authorKind,
    changeSummary: deckVersions.changeSummary, createdAt: deckVersions.createdAt, snapshot: deckVersions.snapshot,
  }).from(deckVersions)
    .innerJoin(decks, eq(decks.id, deckVersions.deckId))
    .where(and(eq(deckVersions.id, versionId), eq(deckVersions.deckId, id), eq(decks.orgId, orgId)));
  if (!row) return NextResponse.json({ error: 'Version not found' }, { status: 404 });
  return NextResponse.json({ id: row.id, version_number: row.versionNumber, author_kind: row.authorKind, change_summary: row.changeSummary, created_at: row.createdAt?.toISOString() ?? '', snapshot: row.snapshot });
}
