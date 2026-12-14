import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** POST /api/sessions/[id]/paper: the conversation's owner turns it into a private paper. */

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const USER = { id: '33333333-3333-4333-8333-333333333333', email: 'owner@example.com' };

const h = vi.hoisted(() => ({ user: null as unknown, create: vi.fn(), list: vi.fn(), audit: vi.fn(async () => {}), load: vi.fn(), createPaper: vi.fn() }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => h.user) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org') }));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent: h.audit }));
vi.mock('@/lib/paper/from-session', () => ({ createPaperFromSession: h.create, listSessionTurns: h.list }));
// Under the real createPaperFromSession (the not-found test): its reads, none reached past the refusal.
vi.mock('@/lib/mcp-server/tools/session-artifacts', () => ({ loadSessionArtifacts: h.load }));
vi.mock('@/lib/paper/service', () => ({ createPaper: h.createPaper }));
vi.mock('@/lib/db', () => ({ db: {} }));

const { GET, POST } = await import('./route');
const { PaperTooLargeError } = await import('@/lib/paper/sync');

const post = (body?: unknown) =>
  POST(new NextRequest(`https://q.example/api/sessions/${SESSION_ID}/paper`, { method: 'POST', ...(body !== undefined && { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id: SESSION_ID }) });

const created = { ok: true, paper: { id: 'paper-1', title: 'Q3 revenue', viewAccess: 'private' }, blocks: 2, refreshable: 1, snapshotOnly: ['Mix'], dropped: 0, warnings: ['"Mix" is a snapshot: x'], draftRunId: 'run-1' };
const TURN = '22222222-2222-4222-8222-222222222222';
const get = () => GET(new NextRequest(`https://q.example/api/sessions/${SESSION_ID}/paper`), { params: Promise.resolve({ id: SESSION_ID }) });

beforeEach(() => {
  h.user = USER;
  h.create.mockReset();
  h.audit.mockClear();
  h.create.mockResolvedValue(created);
});

describe('POST /api/sessions/[id]/paper', () => {
  it('401s without a user and builds nothing', async () => {
    h.user = null;
    expect((await post()).status).toBe(401);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('404s an id that is not a UUID without touching the database', async () => {
    const res = await POST(new NextRequest('https://q.example/api/sessions/nope/paper', { method: 'POST' }), { params: Promise.resolve({ id: 'nope' }) });
    expect(res.status).toBe(404);
    expect(h.create).not.toHaveBeenCalled();
  });

  it("builds the caller's paper for query to draft, audits it, and returns its path, what went in and the draft's run", async () => {
    const res = await post({ title: 'Q3 revenue' });
    expect(res.status).toBe(201);
    // appUrl: the dashboard link a drill-down's paper opens with, on the host the request came in on.
    expect(h.create).toHaveBeenCalledWith({ sessionId: SESSION_ID, userId: USER.id, orgId: 'org', email: USER.email, title: 'Q3 revenue', appUrl: expect.stringMatching(/^https?:\/\//), draft: {} });
    expect(await res.json()).toEqual({ id: 'paper-1', title: 'Q3 revenue', url: '/paper/paper-1', blocks: 2, refreshable: 1, snapshotOnly: ['Mix'], warnings: ['"Mix" is a snapshot: x'], draftRunId: 'run-1' });
    expect(h.audit).toHaveBeenCalledWith(USER, { orgId: 'org', action: 'paper.create', target: 'paper-1', metadata: { via: 'chat', viewAccess: 'private', fromSessionId: SESSION_ID, sessionBlocks: 2 } });
  });

  it('passes the picked questions and the focus to stress', async () => {
    await post({ turns: [TURN], focus: 'churn, for execs' });
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ turns: [TURN], draft: { focus: 'churn, for execs' } }));
    await post({ focus: '   ' });
    expect(h.create.mock.calls[1][0]).toMatchObject({ draft: {} });
    expect(h.create.mock.calls[1][0]).not.toHaveProperty('turns');
  });

  it.each([
    ['turns that are not a list', { turns: TURN }],
    ['a turn that is not an id', { turns: ['nope'] }],
    ['a focus that is not text', { focus: 5 }],
    ['a focus over 500 characters', { focus: 'x'.repeat(501) }],
  ])('400s %s, building nothing', async (_, body) => {
    expect((await post(body)).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('answers draftRunId null when query is not drafting', async () => {
    h.create.mockResolvedValue({ ...created, draftRunId: undefined });
    expect((await (await post()).json()).draftRunId).toBeNull();
  });

  it('takes no body, and ignores a title that is not text', async () => {
    await post();
    await post({ title: 5 });
    expect(h.create.mock.calls.map((c) => c[0].title)).toEqual([undefined, undefined]);
  });

  it.each([
    ['not_found', 404],
    ['empty', 422],
    ['too_long', 413],
  ])('answers a %s refusal with %i and its words, auditing nothing', async (reason, status) => {
    h.create.mockResolvedValue({ ok: false, reason, error: 'why' });
    const res = await post();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: 'why' });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("404s a session that isn't the caller's through the real service's refusal, building nothing", async () => {
    const real = await vi.importActual<typeof import('@/lib/paper/from-session')>('@/lib/paper/from-session');
    h.create.mockImplementation(real.createPaperFromSession);
    // loadSessionArtifacts' miss, worded as the service asked: a non-owner's session reads as a missing one.
    h.load.mockImplementation(async (_id: string, _scope: unknown, refusals: { notFound: string }) => ({ error: refusals.notFound }));
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "That conversation doesn't exist or isn't yours to turn into a paper." });
    expect(h.load).toHaveBeenCalledWith(SESSION_ID, { userId: USER.id, orgId: 'org' }, expect.anything());
    expect(h.createPaper).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("413s with the paper's size message when it outgrows its limit", async () => {
    h.create.mockRejectedValue(new PaperTooLargeError());
    const res = await post();
    expect(res.status).toBe(413);
    expect((await res.json()).error).toMatch(/limit/);
  });
});

describe('GET /api/sessions/[id]/paper', () => {
  it("lists the caller's questions to pick from", async () => {
    h.list.mockResolvedValue({ ok: true, turns: [{ id: TURN, question: 'Revenue?', blocks: 1 }] });
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ turns: [{ id: TURN, question: 'Revenue?', blocks: 1 }] });
    expect(h.list).toHaveBeenCalledWith({ sessionId: SESSION_ID, userId: USER.id, orgId: 'org' });
  });

  it('401s without a user, and answers a refusal with its status and words', async () => {
    h.user = null;
    expect((await get()).status).toBe(401);
    h.user = USER;
    h.list.mockResolvedValue({ ok: false, reason: 'not_found', error: 'why' });
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'why' });
  });
});

