import { beforeEach, describe, expect, it, vi } from 'vitest';

/** "Save as eval": the draft of a case from an answer in chat, for admins only. */

const ORG = 'org-1';
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: `profile-of-${email}`, email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string, orgId: string) => email === 'admin@example.com' && orgId === ORG }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG) }));
vi.mock('@/lib/evals/chat-draft', () => ({ loadChatEvalDraft: vi.fn() }));
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: vi.fn() }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');
const { loadChatEvalDraft } = await import('@/lib/evals/chat-draft');
const { getOrgSection } = await import('@/lib/org-config/current');
const { OrgConfigError } = await import('@/lib/org-config/loader');

const MESSAGE = '6f1c9a52-3d7e-4b8a-9c0d-1e2f3a4b5c6d';

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const get = (query: string) => GET(new Request(`http://localhost/api/admin/evals/draft${query}`));

beforeEach(() => {
  signIn('admin@example.com');
  vi.mocked(loadChatEvalDraft).mockReset();
  vi.mocked(getOrgSection).mockReset().mockResolvedValue(undefined);
});

describe('GET /api/admin/evals/draft', () => {
  it('returns the draft, read in the admin’s org as the admin', async () => {
    const draft = { messageId: MESSAGE, question: 'Q?', steers: 0, history: [], kpis: [], sqlRan: true, resultsKept: true };
    vi.mocked(loadChatEvalDraft).mockResolvedValue({ kind: 'ok', draft });
    const res = await get(`?messageId=${MESSAGE}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...draft, connectionDialects: {} });
    expect(loadChatEvalDraft).toHaveBeenCalledWith(ORG, 'profile-of-admin@example.com', MESSAGE);
  });

  it("returns the dialect of each of the org's connections, for the dialog's check of reference SQL", async () => {
    vi.mocked(loadChatEvalDraft).mockResolvedValue({ kind: 'ok', draft: { messageId: MESSAGE, question: 'Q?', steers: 0, history: [], kpis: [], sqlRan: true, resultsKept: true } });
    const connection = (type: string, extra: Record<string, unknown> = {}) => ({ type, label: type, default: false, enabled: true, ...extra });
    vi.mocked(getOrgSection).mockImplementation((async (_org: string, name: string) =>
      name === 'connections' ? { app_db: connection('postgres'), shop: connection('mysql', { flavor: 'mariadb' }), finance: connection('snowflake') } : undefined) as never);
    const res = await get(`?messageId=${MESSAGE}`);
    expect((await res.json()).connectionDialects).toEqual({ app_db: 'postgres', shop: 'mariadb', finance: 'snowflake' });
    expect(getOrgSection).toHaveBeenCalledWith(ORG, 'connections');

    // A stored section this build refuses: no dialects, the save refuses org.yaml anyway.
    vi.mocked(getOrgSection).mockRejectedValue(new OrgConfigError([{ file: 'org.yaml', path: 'connections', message: 'bad' }]));
    expect((await (await get(`?messageId=${MESSAGE}`)).json()).connectionDialects).toEqual({});
  });

  it('refuses a member who is not an admin, and a signed-out request, before reading anything', async () => {
    signIn('member@example.com');
    expect((await get(`?messageId=${MESSAGE}`)).status).toBe(403);
    signIn(null);
    expect((await get(`?messageId=${MESSAGE}`)).status).toBe(401);
    expect(loadChatEvalDraft).not.toHaveBeenCalled();
  });

  it('needs a message id', async () => {
    expect((await get('')).status).toBe(400);
    expect((await get('?messageId=nope')).status).toBe(400);
    expect(loadChatEvalDraft).not.toHaveBeenCalled();
  });

  it('answers 404 for an answer it cannot read, or one with no run', async () => {
    vi.mocked(loadChatEvalDraft).mockResolvedValueOnce({ kind: 'not-found' }).mockResolvedValueOnce({ kind: 'no-run' });
    const missing = await get(`?messageId=${MESSAGE}`);
    expect([missing.status, (await missing.json()).error]).toEqual([404, 'Answer not found']);
    const noRun = await get(`?messageId=${MESSAGE}`);
    expect([noRun.status, (await noRun.json()).error]).toEqual([404, 'This answer has no run to build a case from']);
  });
});
