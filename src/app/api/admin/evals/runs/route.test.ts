import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The eval run routes: admin-only, each admin in their own org,
 * another org's run a 404, and the runner's refusals passed through as
 * written. Cross-site POSTs are refused by the proxy (src/proxy.test.ts).
 */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: `p-${email}`, email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => currentOrg) }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/evals/runner', () => ({ startEvalRun: vi.fn() }));
vi.mock('@/lib/evals/run-store', () => ({ listEvalRuns: vi.fn(), getEvalRun: vi.fn(), cancelEvalRun: vi.fn(), evalCaseBaselines: vi.fn() }));
vi.mock('@/lib/sessions/access', () => ({ getSessionsDefaultVisibility: vi.fn(async () => 'private') }));
vi.mock('@/lib/agent/run-cancel', () => ({ cancelRun: vi.fn(async () => true) }));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort: vi.fn(async () => {}) }));

let currentOrg = 'org-a';
const { GET: list, POST: start } = await import('./route');
const { GET: getOne } = await import('./[id]/route');
const { POST: cancel } = await import('./[id]/cancel/route');
const { auth } = await import('@/auth');
const runner = await import('@/lib/evals/runner');
const store = await import('@/lib/evals/run-store');
const { cancelRun } = await import('@/lib/agent/run-cancel');
const { recordAuditEventBestEffort } = await import('@/lib/audit');
const { getSessionsDefaultVisibility } = await import('@/lib/sessions/access');

const RUN_ID = '00000000-0000-4000-8000-0000000000e1';
const RUN = { id: RUN_ID, configVersion: 7, caseCount: 2, judgeModel: null, caseIds: ['a', 'b'], status: 'queued' };

function signIn(email: string | null, orgId = 'org-a') {
  currentOrg = orgId;
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const post = (body?: unknown) =>
  start(new Request('http://localhost/api/admin/evals/runs', { method: 'POST', body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }));
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.mocked(runner.startEvalRun).mockReset();
  vi.mocked(runner.startEvalRun).mockResolvedValue({ ok: true, run: RUN as never });
  vi.mocked(store.listEvalRuns).mockReset().mockResolvedValue({ items: [], nextCursor: null });
  vi.mocked(store.getEvalRun).mockReset().mockResolvedValue(null);
  vi.mocked(store.cancelEvalRun).mockReset().mockResolvedValue(null);
  vi.mocked(store.evalCaseBaselines).mockReset().mockResolvedValue([]);
  vi.mocked(getSessionsDefaultVisibility).mockReset().mockResolvedValue('private');
  vi.mocked(cancelRun).mockClear();
  vi.mocked(recordAuditEventBestEffort).mockClear();
});

describe('authorization', () => {
  it('returns 401 signed out and 403 for members on every route, touching nothing', async () => {
    for (const [email, status] of [[null, 401], ['member@acme.com', 403]] as const) {
      signIn(email);
      expect((await post({})).status).toBe(status);
      expect((await list(new NextRequest('http://localhost/api/admin/evals/runs'))).status).toBe(status);
      expect((await getOne(new Request('http://localhost'), params(RUN_ID))).status).toBe(status);
      expect((await cancel(new Request('http://localhost', { method: 'POST' }), params(RUN_ID))).status).toBe(status);
    }
    expect(runner.startEvalRun).not.toHaveBeenCalled();
    expect(store.listEvalRuns).not.toHaveBeenCalled();
    expect(store.getEvalRun).not.toHaveBeenCalled();
    expect(store.cancelEvalRun).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/evals/runs', () => {
  it("starts a run in the admin's org as the admin, with or without a body, and audits it", async () => {
    signIn('admin@acme.com', 'org-b');
    const res = await post();
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ run: RUN });
    expect(runner.startEvalRun).toHaveBeenCalledWith({ orgId: 'org-b', startedBy: 'p-admin@acme.com', caseIds: undefined });
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith({
      orgId: 'org-b',
      actorEmail: 'admin@acme.com',
      action: 'eval_run.start',
      target: RUN_ID,
      metadata: { configVersion: 7, caseCount: 2, judgeModel: null },
    });

    await post({ caseIds: ['a'] });
    expect(vi.mocked(runner.startEvalRun).mock.calls[1][0]).toMatchObject({ caseIds: ['a'] });
  });

  it('says how many cases the cap cut', async () => {
    signIn('admin@acme.com');
    vi.mocked(runner.startEvalRun).mockResolvedValue({ ok: true, run: RUN as never, cappedFrom: 30 });
    expect(await (await post({})).json()).toEqual({ run: RUN, cappedFrom: 30 });
  });

  it('refuses a malformed body', async () => {
    signIn('admin@acme.com');
    expect((await post('{nope')).status).toBe(400);
    expect((await post({ caseIds: [] })).status).toBe(400);
    expect((await post({ caseIds: ['a'], extra: 1 })).status).toBe(400);
    expect(runner.startEvalRun).not.toHaveBeenCalled();
  });

  it("passes the runner's refusals through as written: a limit, an invalid file", async () => {
    signIn('admin@acme.com');
    vi.mocked(runner.startEvalRun).mockResolvedValue({ ok: false, status: 429, error: 'Your organization has used its 100 warehouse queries this hour.' });
    let res = await post({});
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Your organization has used its 100 warehouse queries this hour.' });

    const issues = [{ path: 'cases[0].id', line: 2, message: 'Must be a slug' }];
    vi.mocked(runner.startEvalRun).mockResolvedValue({ ok: false, status: 409, error: 'evals.yaml is invalid: cases[0].id, line 2: Must be a slug.', issues });
    res = await post({});
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'evals.yaml is invalid: cases[0].id, line 2: Must be a slug.', issues });
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/evals/runs', () => {
  it("lists the admin's org's runs, paged", async () => {
    signIn('admin@acme.com', 'org-b');
    vi.mocked(store.listEvalRuns).mockResolvedValue({ items: [RUN as never], nextCursor: 'next' });
    const res = await list(new NextRequest('http://localhost/api/admin/evals/runs?limit=10'));
    expect(await res.json()).toEqual({ items: [RUN], nextCursor: 'next' });
    expect(store.listEvalRuns).toHaveBeenCalledWith('org-b', expect.objectContaining({ limit: 10 }));
    expect((await list(new NextRequest('http://localhost/api/admin/evals/runs?cursor=garbage'))).status).toBe(400);
  });
});

describe('GET /api/admin/evals/runs/[id]', () => {
  it("returns the org's run with its results, and 404 for another org's or a bad id", async () => {
    signIn('admin@acme.com', 'org-a');
    vi.mocked(store.getEvalRun).mockImplementation(async (orgId) => (orgId === 'org-a' ? { run: RUN as never, results: [] } : null));
    const res = await getOne(new Request('http://localhost'), params(RUN_ID));
    expect(await res.json()).toEqual({ run: RUN, results: [], baselines: [], sessionsViewable: false });

    signIn('admin@other.com', 'org-b');
    expect((await getOne(new Request('http://localhost'), params(RUN_ID))).status).toBe(404);
    expect(vi.mocked(store.getEvalRun).mock.calls.at(-1)).toEqual(['org-b', RUN_ID]);
    expect((await getOne(new Request('http://localhost'), params('not-a-uuid'))).status).toBe(404);
  });

  it("gives each case's result to compare with, and whether the viewer may open its sessions", async () => {
    const PREV = '00000000-0000-4000-8000-0000000000e0';
    const baseline = { caseId: 'a', status: 'passed' as const, score: 1, evalRunId: PREV, runCreatedAt: new Date('2026-11-17T15:00:00Z'), configVersion: 6 };
    vi.mocked(store.evalCaseBaselines).mockResolvedValue([baseline]);
    vi.mocked(store.getEvalRun).mockResolvedValue({ run: { ...RUN, startedBy: 'p-admin@acme.com' } as never, results: [] });
    signIn('admin@acme.com');
    expect(await (await getOne(new Request('http://localhost'), params(RUN_ID))).json()).toMatchObject({
      baselines: [{ ...baseline, runCreatedAt: '2026-11-17T15:00:00.000Z' }],
      sessionsViewable: true,
    });
    expect(store.evalCaseBaselines).toHaveBeenCalledWith('org-a', RUN_ID);

    // Another admin: only when the org shows every chat to its members.
    signIn('admin@two.com');
    expect(await (await getOne(new Request('http://localhost'), params(RUN_ID))).json()).toMatchObject({ sessionsViewable: false });
    vi.mocked(getSessionsDefaultVisibility).mockResolvedValue('org');
    expect(await (await getOne(new Request('http://localhost'), params(RUN_ID))).json()).toMatchObject({ sessionsViewable: true });
    // An org section that doesn't read is closed, not a failed page.
    vi.mocked(getSessionsDefaultVisibility).mockRejectedValue(new Error('invalid org section'));
    const res = await getOne(new Request('http://localhost'), params(RUN_ID));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sessionsViewable: false });
  });
});

describe('POST /api/admin/evals/runs/[id]/cancel', () => {
  const doCancel = (id = RUN_ID) => cancel(new Request('http://localhost', { method: 'POST' }), params(id));

  it('cancels the run and its agent runs in flight, and audits it', async () => {
    signIn('admin@acme.com', 'org-a');
    vi.mocked(store.cancelEvalRun).mockResolvedValue({ cancelled: true, agentRunIds: ['r1', 'r2'] });
    const res = await doCancel();
    expect(res.status).toBe(200);
    expect(store.cancelEvalRun).toHaveBeenCalledWith('org-a', RUN_ID);
    expect(vi.mocked(cancelRun).mock.calls).toEqual([['r1', 'org-a'], ['r2', 'org-a']]);
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-a', action: 'eval_run.cancel', target: RUN_ID }));
  });

  it("is a 404 for another org's run and a 409 for a finished one", async () => {
    signIn('admin@other.com', 'org-b');
    expect((await doCancel()).status).toBe(404);
    vi.mocked(store.cancelEvalRun).mockResolvedValue({ cancelled: false, agentRunIds: [] });
    expect((await doCancel()).status).toBe(409);
    expect((await doCancel('nope')).status).toBe(404);
    expect(cancelRun).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });
});
