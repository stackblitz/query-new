import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { runWithOrg } from '@/lib/db/org-context';
import { loadPaperAccess } from '@/lib/paper/access';
import { readPaperAsset } from '@/lib/paper/assets';

/** GET: the image, to anyone who may view the paper. Immutable: an asset never changes. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string; assetId: string }> }) {
  const { id, assetId } = await params;
  const user = await getAuthenticatedUser();
  // An account in no org reads as signed out, as on the stream: a public paper's public view, or a 404.
  const orgId = user ? await resolveOrgId(user).catch(noOrgAsNull) : null;
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const asset = await runWithOrg(loaded.paper.orgId, () => readPaperAsset(id, loaded.paper.orgId, assetId));
  if (!asset) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const etag = `"${asset.sha256}"`;
  const headers = {
    'Content-Type': asset.contentType,
    // Private even on a public paper: a shared cache would keep serving it after the paper stops being public.
    'Cache-Control': 'private, max-age=31536000, immutable',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  };
  if (request.headers.get('if-none-match') === etag) return new NextResponse(null, { status: 304, headers });
  return new NextResponse(new Uint8Array(asset.content), { headers });
}
