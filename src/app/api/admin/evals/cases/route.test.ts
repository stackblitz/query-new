import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The Evals page's case list: admin-only, the latest evals.yaml's cases without their expectations. */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: `p-${email}`, email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => 'org-a') }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn() }));
vi.mock('@/lib/evals/runner', () => ({ resolveJudgeModel: vi.fn(async () => 'claude-judge') }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const { resolveJudgeModel } = await import('@/lib/evals/runner');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}
const stored = (evalsYaml: string | null) =>
  vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(evalsYaml === null ? null : ({ version: 4, evalsYaml } as never));

beforeEach(() => {
  vi.mocked(store.getLatestOrgConfigVersion).mockReset();
  vi.mocked(resolveJudgeModel).mockClear();
});

describe('GET /api/admin/evals/cases', () => {
  it('is 401 signed out and 403 for a member', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    signIn('member@acme.com');
    expect((await GET()).status).toBe(403);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('lists each case with the kinds of check it has, not what they expect', async () => {
    signIn('admin@acme.com');
    stored(`settings: { maxCasesPerRun: 10 }
cases:
  - id: revenue
    question: Revenue last month?
    expect:
      facts: ["secret fact"]
      kpis: [{ name: R, column: revenue, value: 5 }]
  - id: tools-only
    question: Which tables?
    expect: { tools: { mustCall: [query_snowflake] } }
    rubric: Names them.
`);
    const body = await (await GET()).json();
    expect(body).toEqual({
      version: 4,
      maxCasesPerRun: 10,
      judgeModel: 'claude-judge',
      cases: [
        { id: 'revenue', question: 'Revenue last month?', checks: { facts: 1, kpis: 1, tools: false, rubric: false } },
        { id: 'tools-only', question: 'Which tables?', checks: { facts: 0, kpis: 0, tools: true, rubric: true } },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('secret fact');
    expect(resolveJudgeModel).toHaveBeenCalledWith('org-a', { maxCasesPerRun: 10 });
  });

  it('returns no cases, with the default cap, for no config or an empty file', async () => {
    signIn('admin@acme.com');
    stored(null);
    expect(await (await GET()).json()).toEqual({ version: null, cases: [], maxCasesPerRun: 25, judgeModel: null });
    stored('');
    expect(await (await GET()).json()).toEqual({ version: 4, cases: [], maxCasesPerRun: 25, judgeModel: null });
    expect(resolveJudgeModel).not.toHaveBeenCalled();
  });

  it("returns an invalid file's issues with their lines", async () => {
    signIn('admin@acme.com');
    stored('cases:\n  - id: Bad Id\n    question: q\n    rubric: r\n');
    const body = await (await GET()).json();
    expect(body.cases).toEqual([]);
    expect(body.issues).toEqual([expect.objectContaining({ path: 'cases[0].id', line: 2 })]);
  });
});
