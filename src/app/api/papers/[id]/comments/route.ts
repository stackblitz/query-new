import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/db/helpers';
import { noOrgAsNull, resolveOrgId } from '@/lib/orgs/context';
import { loadOwnOrgPaper, loadPaperAccess } from '@/lib/paper/access';
import { createPaperComment, listPaperComments, mentionsAgent } from '@/lib/paper/comments';
import { startPaperRun } from '@/lib/paper/run';
import { threadRunMessage } from '@/lib/paper/thread-run';
import { getTrustedRequestAppUrlFrom } from '@/lib/request-url';
import { ASSISTANT_NAME } from '@/lib/paper/assistant';
import { mutatePaper } from '@/lib/paper/edit';
import { formatMatch } from '@/lib/paper/ydoc';
import { ANCHOR_CONTEXT_CHARS, findOccurrence, type AnchorContext } from '@/lib/paper/comment-anchor';
import { PaperTooLargeError } from '@/lib/paper/sync';

/** GET: every thread and reply on the paper, oldest first. */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  // An account in no org reads as signed out, as on the stream: a public paper's public view, or a 404.
  const orgId = user ? await resolveOrgId(user).catch(noOrgAsNull) : null;
  const loaded = await loadPaperAccess(id, user, orgId);
  if (!loaded) return NextResponse.json({ error: 'Paper not found' }, { status: 404 });
  // A signed-out reader of a public paper sees the text, not who said what in its margins.
  if (!loaded.access.canComment) return NextResponse.json({ comments: [] });
  return NextResponse.json({ comments: await listPaperComments(id) });
}

/**
 * Marks a new thread's text with its id. Here, not in the browser: a viewer's
 * edits to the document never leave their tab. Text that's gone, or a paper at
 * its size cap, leaves the thread unanchored (quoted_text shows instead).
 */
async function anchorThread(paper: { id: string; orgId: string }, threadId: string, author: { id: string; email: string }, quote: string, blockId: string | null, occurrence: number, context: AnchorContext): Promise<void> {
  try {
    await mutatePaper({ paperId: paper.id, orgId: paper.orgId, mode: 'direct', author: author.email, userId: author.id, clientId: `comment:${threadId}` }, (doc) => {
      const match = findOccurrence(doc, quote, blockId, occurrence, context);
      if (match) formatMatch(match, { type: 'comment', attrs: { threadId } });
    });
  } catch (err) {
    if (!(err instanceof PaperTooLargeError)) console.error(`[paper-comments] could not anchor thread ${threadId}:`, err);
  }
}

/** The text around the selection, as selectionAnchor sends it; undefined when it isn't that. */
function anchorContext(value: unknown): AnchorContext | null | undefined {
  if (value === undefined || value === null) return null;
  const { before, after } = value as { before?: unknown; after?: unknown };
  if (typeof before !== 'string' || typeof after !== 'string' || before.length > ANCHOR_CONTEXT_CHARS || after.length > ANCHOR_CONTEXT_CHARS) return undefined;
  return { before, after };
}

/**
 * POST { content, quoted_text?, block_id?, occurrence?, context?, parent_id? }:
 * a new thread, anchored on the occurrence-th match of quoted_text in block_id
 * if `context` (the text around it) still matches, or a reply. "@query" in it
 * starts a paper run on the thread, for editors.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const orgId = await resolveOrgId(user);
  const loaded = await loadOwnOrgPaper(id, user, orgId);
  if (!loaded?.access.canComment) return NextResponse.json({ error: 'Paper not found' }, { status: 404 });
  const body = (await request.json().catch(() => null)) as { content?: unknown; quoted_text?: unknown; block_id?: unknown; occurrence?: unknown; context?: unknown; parent_id?: unknown } | null;
  if (typeof body?.content !== 'string') return NextResponse.json({ error: 'Expected { content }' }, { status: 400 });
  const context = anchorContext(body.context);
  if (context === undefined) return NextResponse.json({ error: `Expected context { before, after }, each up to ${ANCHOR_CONTEXT_CHARS} characters` }, { status: 400 });

  const created = await createPaperComment({
    paperId: id,
    orgId,
    author: { id: user.id, email: user.email },
    content: body.content,
    quotedText: typeof body.quoted_text === 'string' ? body.quoted_text : null,
    parentId: typeof body.parent_id === 'string' ? body.parent_id : null,
    appUrl: getTrustedRequestAppUrlFrom(request),
  });
  if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status });
  // Without the text around the selection, nothing can tell the selected match from another.
  if (!created.comment.parent_id && created.comment.quoted_text && context) {
    const occurrence = typeof body.occurrence === 'number' && Number.isInteger(body.occurrence) && body.occurrence >= 0 ? body.occurrence : 0;
    await anchorThread(loaded.paper, created.comment.id, { id: user.id, email: user.email }, created.comment.quoted_text, typeof body.block_id === 'string' ? body.block_id : null, occurrence, context);
  }

  let agent: { runId?: string; error?: string } | undefined;
  if (mentionsAgent(body.content)) {
    if (!loaded.access.canEdit) {
      agent = { error: `Only editors can ask ${ASSISTANT_NAME}` };
    } else {
      const threadId = created.comment.parent_id ?? created.comment.id;
      const { message, displayText } = await threadRunMessage(id, threadId, created.comment.id, user.id);
      agent = await startPaperRun({ paper: loaded.paper, user: { id: user.id, email: user.email, realUserId: user.realUserId }, orgId, message, displayText, appUrl: getTrustedRequestAppUrlFrom(request) });
    }
  }
  return NextResponse.json({ comment: created.comment, ...(agent && { agent }) }, { status: 201 });
}
