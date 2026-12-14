import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type * as Y from 'yjs';
import { docFromUpdate, docToJSON, jsonToUpdate } from '@/lib/paper/ydoc';
import { PaperTooLargeError } from '@/lib/paper/sync';
import { ANCHOR_CONTEXT_CHARS } from '@/lib/paper/comment-anchor';
import type { PMNode } from '@/lib/paper/types';

/**
 * POST /api/papers/[id]/comments: createPaperComment runs for real on a mocked
 * db (the transaction inserts what it's given, under THREAD_ID, as Postgres
 * would generate it); mutatePaper is mocked and its callback is run on a real
 * document, to see the mark the server writes.
 */

const PAPER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const USER = { id: '33333333-3333-4333-8333-333333333333', email: 'viewer@example.com' };
const THREAD_ID = '44444444-4444-4444-8444-444444444444';

const inserted: Record<string, unknown>[] = [];
const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
  fn({
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { returning: async () => [{ id: THREAD_ID, resolvedAt: null, resolvedBy: null, createdAt: new Date(), updatedAt: new Date(), ...v }] };
      },
    }),
  }),
);
vi.mock('@/lib/db', () => ({ db: { transaction: (fn: (tx: unknown) => Promise<unknown>) => transaction(fn) } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => USER) }));
vi.mock('@/lib/orgs/context', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/orgs/context')>()), resolveOrgId: vi.fn(async () => ORG_ID) }));
vi.mock('@/lib/paper/access', () => ({
  loadPaperAccess: vi.fn(),
  // A viewer: may comment, not edit the document.
  loadOwnOrgPaper: vi.fn(async () => ({ paper: { id: PAPER_ID, orgId: ORG_ID }, access: { canComment: true, canEdit: false } })),
}));
vi.mock('@/lib/paper/sync', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/paper/sync')>()), notifyPaper: vi.fn(async () => {}) }));
vi.mock('@/lib/comments/notify-mentions', () => ({ notifyCommentMentions: vi.fn(async () => {}) }));
vi.mock('@/lib/paper/run', () => ({ startPaperRun: vi.fn() }));
vi.mock('@/lib/paper/thread-run', () => ({ threadRunMessage: vi.fn() }));
vi.mock('@/lib/request-url', () => ({ getTrustedRequestAppUrlFrom: () => 'https://q.example' }));
const mutatePaper = vi.fn();
vi.mock('@/lib/paper/edit', () => ({ mutatePaper: (...args: unknown[]) => mutatePaper(...args) }));

const { GET, POST } = await import('./route');
const { NoOrgError, resolveOrgId } = await import('@/lib/orgs/context');
const { loadPaperAccess } = await import('@/lib/paper/access');

const json: PMNode = { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'p1' }, content: [{ type: 'text', text: 'Churn fell. Churn rose.' }] }] };

function post(body: unknown) {
  const request = new NextRequest(`https://q.example/api/papers/${PAPER_ID}/comments`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  return POST(request, { params: Promise.resolve({ id: PAPER_ID }) });
}

/** The text runs carrying a comment mark, with its thread id. */
function commentMarks(doc: Y.Doc): Array<{ text: string; threadId: unknown }> {
  const out: Array<{ text: string; threadId: unknown }> = [];
  const walk = (node: PMNode) => {
    const mark = node.marks?.find((m) => m.type === 'comment');
    if (node.type === 'text' && mark) out.push({ text: node.text ?? '', threadId: mark.attrs?.threadId });
    node.content?.forEach(walk);
  };
  walk(docToJSON(doc));
  return out;
}

beforeEach(() => {
  inserted.length = 0;
  transaction.mockClear();
  mutatePaper.mockReset();
});

describe('GET /api/papers/[id]/comments', () => {
  it('answers an account in no org as signed out: no comments on a public paper, 404 on any other', async () => {
    const get = () => GET(new NextRequest(`https://q.example/api/papers/${PAPER_ID}/comments`), { params: Promise.resolve({ id: PAPER_ID }) });
    vi.mocked(resolveOrgId).mockRejectedValueOnce(new NoOrgError()).mockRejectedValueOnce(new NoOrgError());
    vi.mocked(loadPaperAccess).mockResolvedValueOnce({ paper: { id: PAPER_ID, orgId: ORG_ID }, access: { canComment: false }, foreign: true } as never);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ comments: [] });
    expect(loadPaperAccess).toHaveBeenLastCalledWith(PAPER_ID, USER, null);
    vi.mocked(loadPaperAccess).mockResolvedValueOnce(null);
    expect((await get()).status).toBe(404);
  });
});

describe('POST /api/papers/[id]/comments', () => {
  it('selects the editor request using the saved comment id and authenticated author', async () => {
    const { loadOwnOrgPaper } = await import('@/lib/paper/access');
    const { threadRunMessage } = await import('@/lib/paper/thread-run');
    const { startPaperRun } = await import('@/lib/paper/run');
    vi.mocked(loadOwnOrgPaper).mockResolvedValueOnce({ paper: { id: PAPER_ID, orgId: ORG_ID }, access: { canComment: true, canEdit: true } } as never);
    vi.mocked(threadRunMessage).mockResolvedValueOnce({ message: 'structured request', displayText: 'readable thread' });
    vi.mocked(startPaperRun).mockResolvedValueOnce({ runId: 'run-1' });
    const res = await post({ content: '@query check it', is_request: true, user_id: 'someone-else' });
    expect(res.status).toBe(201);
    expect(threadRunMessage).toHaveBeenCalledWith(PAPER_ID, THREAD_ID, THREAD_ID, USER.id);
    expect(startPaperRun).toHaveBeenCalledWith(expect.objectContaining({ message: 'structured request', displayText: 'readable thread', user: expect.objectContaining({ id: USER.id }) }));
  });

  it('404s a reply to a parent_id that is not a UUID, before Postgres casts it', async () => {
    for (const parent_id of ['not-a-uuid', 'a'.repeat(36), '-'.repeat(36)]) {
      const res = await post({ content: 'Agreed', parent_id });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Thread not found' });
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it("anchors a viewer's new thread on the server, on the selected match, under the id Postgres gave it", async () => {
    const doc = docFromUpdate(jsonToUpdate(json));
    mutatePaper.mockImplementation(async (_input: unknown, mutate: (d: Y.Doc) => unknown) => ({ result: mutate(doc), seq: 7 }));
    // A client-chosen id is ignored.
    const res = await post({ id: '55555555-5555-4555-8555-555555555555', content: 'Source?', quoted_text: 'Churn', block_id: 'p1', occurrence: 1, context: { before: 'Churn fell. ', after: ' rose.' } });
    expect(res.status).toBe(201);
    expect((await res.json()).comment.id).toBe(THREAD_ID);
    expect(inserted[0]).not.toHaveProperty('id');
    expect(mutatePaper).toHaveBeenCalledWith(expect.objectContaining({ paperId: PAPER_ID, orgId: ORG_ID, userId: USER.id, clientId: `comment:${THREAD_ID}` }), expect.any(Function));
    expect(commentMarks(doc)).toEqual([{ text: 'Churn', threadId: THREAD_ID }]);
    // The second "Churn": after "Churn fell. ".
    expect(docToJSON(doc).content?.[0].content?.map((n) => n.text)).toEqual(['Churn fell. ', 'Churn', ' rose.']);
  });

  it.each([
    ['the paper is at its size cap', new PaperTooLargeError(false)],
    ['the write fails', new Error('connection reset')],
  ])('still posts the thread, unanchored, when %s', async (_name, err) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    mutatePaper.mockRejectedValue(err);
    const res = await post({ content: 'Source?', quoted_text: 'Churn', block_id: 'p1', context: { before: '', after: ' fell. Churn rose.' } });
    expect(res.status).toBe(201);
    expect((await res.json()).comment).toMatchObject({ id: THREAD_ID, quoted_text: 'Churn' });
    errors.mockRestore();
  });

  it('leaves a thread unanchored when the paper changed around the selection before the POST, rather than marking another copy', async () => {
    // The selection was the second "Churn"; meanwhile an editor deleted "Churn fell. ".
    const doc = docFromUpdate(jsonToUpdate({ type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'p1' }, content: [{ type: 'text', text: 'Churn rose. Churn held.' }] }] }));
    mutatePaper.mockImplementation(async (_input: unknown, mutate: (d: Y.Doc) => unknown) => ({ result: mutate(doc), seq: 7 }));
    const res = await post({ content: 'Source?', quoted_text: 'Churn', block_id: 'p1', occurrence: 1, context: { before: 'Churn fell. ', after: ' rose.' } });
    expect(res.status).toBe(201);
    expect(commentMarks(doc)).toEqual([]);
  });

  it("leaves a code block's text unmarked, so no editor deletes the block", async () => {
    const code: PMNode = { type: 'doc', content: [...json.content!, { type: 'codeBlock', attrs: { id: 'c1', language: 'sql' }, content: [{ type: 'text', text: 'SELECT churn FROM users' }] }] };
    const doc = docFromUpdate(jsonToUpdate(code));
    mutatePaper.mockImplementation(async (_input: unknown, mutate: (d: Y.Doc) => unknown) => ({ result: mutate(doc), seq: 7 }));
    // A viewer's hand-made anchor on the code.
    const res = await post({ content: 'Why?', quoted_text: 'churn', block_id: 'c1', occurrence: 0, context: { before: 'SELECT ', after: ' FROM users' } });
    expect(res.status).toBe(201);
    expect(commentMarks(doc)).toEqual([]);
    expect(docToJSON(doc).content?.map((b) => b.type)).toEqual(['paragraph', 'codeBlock', 'paragraph']);
  });

  it('leaves a thread without the text around its selection unanchored', async () => {
    const res = await post({ content: 'Source?', quoted_text: 'Churn', block_id: 'p1', occurrence: 1 });
    expect(res.status).toBe(201);
    expect(mutatePaper).not.toHaveBeenCalled();
  });

  it.each([
    ['too long', { before: 'x'.repeat(ANCHOR_CONTEXT_CHARS + 1), after: '' }],
    ['not text', { before: 1, after: '' }],
    ['missing a side', { before: '' }],
    ['not an object', 'Churn'],
  ])('400s a context that is %s, before posting anything', async (_name, context) => {
    const res = await post({ content: 'Source?', quoted_text: 'Churn', block_id: 'p1', context });
    expect(res.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
    expect(mutatePaper).not.toHaveBeenCalled();
  });

  it('leaves the document alone for a reply', async () => {
    transaction.mockImplementationOnce(async (fn) =>
      fn({
        select: () => ({ from: () => ({ where: () => ({ for: async () => [{ id: THREAD_ID, parentId: null, resolvedAt: null }] }) }) }),
        insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => [{ id: '66666666-6666-4666-8666-666666666666', resolvedAt: null, resolvedBy: null, createdAt: new Date(), updatedAt: new Date(), ...v }] }) }),
      }),
    );
    const res = await post({ content: 'Agreed', parent_id: THREAD_ID, quoted_text: 'Churn' });
    expect(res.status).toBe(201);
    expect(mutatePaper).not.toHaveBeenCalled();
  });
});
