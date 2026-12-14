import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { runWithOrg } from '@/lib/db/org-context';
import { getRequestAppUrlFrom } from '@/lib/request-url';
import { loadPaperAccess } from '@/lib/paper/access';
import { paperToMarkdown } from '@/lib/paper/markdown';
import { toPublicPaperJSON } from '@/lib/paper/public-view';
import { readPaperJSON } from '@/lib/paper/sync';
import { windowLimiter } from '@/lib/auth/rate-window';
import type { PMNode } from '@/lib/paper/types';

// Public exports per paper and across this process; no spoofable IP key.
const publicExports = windowLimiter(60_000, { perEmail: 30, perIp: 300 });
const allPublicExports = windowLimiter(60_000, { perEmail: 300, perIp: 300 });

function fileName(title: string): string {
  return (title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'paper').slice(0, 80);
}

/**
 * GET ?format=md: the paper as Markdown, to anyone who may view it. Pending
 * suggestions are left out (the text as it stands). A signed-out or other-org
 * reader gets the public view: no SQL (public-view.ts).
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  // An account in no org reads as signed out, as on the stream: a public paper's public view, or a 404.
  const orgId = user ? await resolveOrgId(user).catch(noOrgAsNull) : null;
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded) return NextResponse.json({ error: 'Paper not found' }, { status: 404 });
  // Per paper first: a refused take isn't counted, so one paper's loop can't spend the process budget.
  // The stored id, so other casings of the UUID share one bucket and one cache entry.
  if (loaded.foreign && (!publicExports.take(loaded.paper.id, null) || !allPublicExports.take('all', null))) {
    return NextResponse.json({ error: 'Too many public exports' }, { status: 429, headers: { 'Retry-After': '60' } });
  }
  const stored = await runWithOrg(loaded.paper.orgId, () => readPaperJSON(loaded.paper.id, loaded.paper.orgId));
  const json = stored && loaded.foreign ? toPublicPaperJSON(stored) : stored;
  // Images link to the host the export was downloaded from (a preview's own).
  const base = getRequestAppUrlFrom(request);
  const body = `# ${loaded.paper.title}\n\n${json ? paperToMarkdown(stripSuggestions(json), { assetUrl: (assetId) => `${base}/api/papers/${id}/assets/${assetId}` }) : ''}\n`;
  const download = new URL(request.url).searchParams.get('download') !== '0';
  return new NextResponse(body, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      ...(download && { 'Content-Disposition': `attachment; filename="${fileName(loaded.paper.title)}.md"` }),
    },
  });
}


/** The document as if every suggestion were rejected. */
function stripSuggestions(node: PMNode): PMNode {
  const content = node.content
    ?.filter((c) => (c.attrs?.suggestion as { kind?: string } | null)?.kind !== 'insert')
    .filter((c) => !(c.type === 'text' && c.marks?.some((m) => m.type === 'suggestionInsert')))
    .map((c) => {
      const stripped = stripSuggestions(c);
      return stripped.marks ? { ...stripped, marks: stripped.marks.filter((m) => m.type !== 'suggestionDelete' && m.type !== 'comment') } : stripped;
    });
  return content ? { ...node, content } : node;
}
