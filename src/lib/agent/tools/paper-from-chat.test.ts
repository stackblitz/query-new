import { beforeEach, describe, expect, it, vi } from 'vitest';

/** save_chat_as_paper: the run's own session as a private paper. */

const SESSION = '11111111-1111-4111-8111-111111111111';

const h = vi.hoisted(() => ({ create: vi.fn(), audit: vi.fn(async () => {}) }));
vi.mock('@/lib/paper/from-session', () => ({ createPaperFromSession: h.create }));
vi.mock('@/lib/audit', () => ({ recordRunAuditEvent: h.audit }));
vi.mock('./paper', () => ({
  userEmail: async () => 'owner@example.com',
  linkTo: (ctx: { appUrl?: string }, id: string) => (ctx.appUrl ? `${ctx.appUrl}/paper/${id}` : `/paper/${id}`),
}));

const { executeSaveChatAsPaper } = await import('./paper-from-chat');
const { PaperTooLargeError } = await import('@/lib/paper/sync');

const ctx = { userId: 'u1', orgId: 'o1', sessionId: SESSION, runId: 'r1' };
const made = { ok: true, paper: { id: 'p1', title: 'Q3', viewAccess: 'private' }, blocks: 3, refreshable: 2, snapshotOnly: ['Mix'], dropped: 0, warnings: ['"Mix" is a snapshot'] };

beforeEach(() => {
  vi.clearAllMocks();
  h.create.mockResolvedValue(made);
});

describe('executeSaveChatAsPaper', () => {
  it("saves the run's own session, naming no other, and answers with the link and what went in", async () => {
    const r = await executeSaveChatAsPaper({ title: 'Q3', markdown: '# Hi', session_id: 'someone-elses' }, { ...ctx, appUrl: 'https://q.example' });
    expect(h.create).toHaveBeenCalledWith({ sessionId: SESSION, userId: 'u1', orgId: 'o1', email: 'owner@example.com', title: 'Q3', markdown: '# Hi', appUrl: 'https://q.example', draft: {} });
    expect(r).toEqual({ id: 'p1', title: 'Q3', url: 'https://q.example/paper/p1', view_access: 'private', blocks_added: 3, refreshable: 2, snapshot_only: ['Mix'], warnings: ['"Mix" is a snapshot'] });
  });

  it('leaves out the snapshot and warning lists when empty, and gives a path with no host', async () => {
    h.create.mockResolvedValue({ ...made, snapshotOnly: [], warnings: [] });
    expect(await executeSaveChatAsPaper({}, ctx)).toEqual({ id: 'p1', title: 'Q3', url: '/paper/p1', view_access: 'private', blocks_added: 3, refreshable: 2 });
  });

  it("has query draft the text, steered by the focus, and says it's writing", async () => {
    h.create.mockResolvedValue({ ...made, snapshotOnly: [], warnings: [], draftRunId: 'run-9' });
    const r = await executeSaveChatAsPaper({ focus: 'churn' }, ctx);
    expect(h.create.mock.calls[0][0]).toMatchObject({ draft: { focus: 'churn' } });
    expect(r).toMatchObject({ drafting: expect.stringContaining('query is writing') });
    await executeSaveChatAsPaper({ focus: '  ' }, ctx);
    expect(h.create.mock.calls[1][0].draft).toEqual({});
  });

  it('records the paper as made by the agent from this session', async () => {
    await executeSaveChatAsPaper({}, ctx);
    expect(h.audit).toHaveBeenCalledWith({ userId: 'u1', actingUserId: undefined }, { orgId: 'o1', action: 'paper.create', target: 'p1', metadata: { via: 'agent', viewAccess: 'private', fromSessionId: SESSION, sessionBlocks: 3 } });
  });

  // recordRunAuditEvent then names the admin as the actor, the user as actingAs (audit.test.ts).
  it('records the admin who started the run while impersonating, beside the run user', async () => {
    await executeSaveChatAsPaper({}, { ...ctx, actingUserId: 'admin-1' });
    expect(h.audit).toHaveBeenCalledWith({ userId: 'u1', actingUserId: 'admin-1' }, expect.objectContaining({ action: 'paper.create', target: 'p1' }));
    // The paper is still the run user's.
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', email: 'owner@example.com' }));
  });

  it('refuses without a user, and outside a plain chat (no session, or a paper\'s own chat), creating nothing', async () => {
    expect(await executeSaveChatAsPaper({}, { orgId: 'o1', sessionId: SESSION })).toEqual({ error: 'Paper tools need a signed-in user.' });
    expect(await executeSaveChatAsPaper({}, { userId: 'u1', orgId: 'o1' })).toMatchObject({ error: expect.stringContaining('plain chat') });
    expect(await executeSaveChatAsPaper({}, { ...ctx, paperId: 'p9' })).toMatchObject({ error: expect.stringContaining('plain chat') });
    expect(h.create).not.toHaveBeenCalled();
  });

  it("passes the service's refusal to the model as an error, auditing nothing", async () => {
    h.create.mockResolvedValue({ ok: false, reason: 'empty', error: 'Nothing to build a paper from.' });
    expect(await executeSaveChatAsPaper({}, ctx)).toEqual({ error: 'Nothing to build a paper from.' });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("answers a paper over its size limit in the paper's words, and lets other failures through", async () => {
    h.create.mockRejectedValueOnce(new PaperTooLargeError());
    expect(await executeSaveChatAsPaper({}, ctx)).toMatchObject({ error: expect.stringContaining('limit') });
    h.create.mockRejectedValueOnce(new Error('db down'));
    await expect(executeSaveChatAsPaper({}, ctx)).rejects.toThrow('db down');
  });

  it('refuses input that is not a title and text', async () => {
    await expect(executeSaveChatAsPaper({ title: 5 }, ctx)).rejects.toThrow();
    expect(h.create).not.toHaveBeenCalled();
  });
});
