import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';

/** The Config files editor's live check: validation with the stored other files, saving nothing. */

let orgId = SINGLE_ORG_ID;
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@example.com' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
  seedOrgConfigIfEmpty: vi.fn(),
}));

const { POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

function row(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return {
    id: 'id',
    version: 3,
    orgYaml: 'org:\n  allowedEmailDomains: [example.com]\n',
    semanticYaml: 'cubes:\n  - name: CUBE_X\n',
    knowledgeMd: '',
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@example.com',
    note: null,
    ...overrides,
  };
}

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function post(body: unknown) {
  return POST(new Request('http://localhost/api/admin/org-config/validate', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
}

function expectNothingSaved() {
  expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
}

beforeEach(() => {
  orgId = SINGLE_ORG_ID;
  signIn('admin@example.com');
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row());
  vi.mocked(store.saveOrgConfigIfLatest).mockReset();
  vi.mocked(store.seedOrgConfigIfEmpty).mockReset();
});

describe('POST /api/admin/org-config/validate', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await post({ file: 'org.yaml', content: '' })).status).toBe(401);
    signIn('user@example.com');
    expect((await post({ file: 'org.yaml', content: '' })).status).toBe(403);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('returns no issues for a valid file, and saves nothing', async () => {
    const res = await post({ file: 'semantic.yaml', content: 'cubes:\n  - name: CUBE_Y\n' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 3, issues: [] });
    expectNothingSaved();
  });

  it('returns each issue with its line', async () => {
    const res = await post({ file: 'semantic.yaml', content: 'cubes:\n  - name: CUBE_X\n  - name: CUBE_X\nmetricz: []\n' });
    expect(res.status).toBe(200);
    const { issues } = await res.json();
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: 'semantic.yaml', path: 'metricz', line: 4, message: expect.stringMatching(/Unknown key "metricz"; did you mean metrics\?/) }),
        expect.objectContaining({ file: 'semantic.yaml', line: expect.any(Number) }),
      ]),
    );
    expectNothingSaved();
  });

  it('reports a YAML syntax error at its line', async () => {
    const { issues } = await (await post({ file: 'org.yaml', content: 'org:\n  name: [unclosed\n' })).json();
    expect(issues[0]).toMatchObject({ file: 'org.yaml', path: '', line: expect.any(Number) });
  });

  it('checks evals.yaml, each issue at its line', async () => {
    const valid = 'cases:\n  - id: arr\n    question: What is our ARR?\n    expect:\n      facts: [ARR]\n';
    expect(await (await post({ file: 'evals.yaml', content: valid })).json()).toEqual({ version: 3, issues: [] });
    const { issues } = await (await post({ file: 'evals.yaml', content: `${valid}  - id: arr\n    question: Again?\n    expect:\n      tools: { sqlMustMatch: ['(unclosed'] }\n` })).json();
    expect(issues).toEqual([
      { file: 'evals.yaml', path: 'cases[1].expect.tools.sqlMustMatch[0]', line: 9, message: expect.stringMatching(/^Invalid regex: /) },
      { file: 'evals.yaml', path: 'cases[1].id', line: 6, message: 'Duplicate case id "arr"' },
    ]);
  });

  it("checks that evals.yaml's cases name a connection the stored org.yaml has", async () => {
    const onConnection = (id: string) => `cases:\n  - id: arr\n    question: What is our ARR?\n    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "SELECT 1 AS arr", connection: ${id} }\n`;
    // Nothing stored: the deployment's org runs on its env fallback, "warehouse".
    expect(await (await post({ file: 'evals.yaml', content: onConnection('warehouse') })).json()).toEqual({ version: 3, issues: [] });
    expect(await (await post({ file: 'evals.yaml', content: onConnection('finance') })).json()).toEqual({
      version: 3,
      issues: [
        {
          file: 'evals.yaml',
          path: 'cases[0].expect.kpis[0].connection',
          line: 6,
          message: 'Case "arr" runs its reference SQL on connection "finance", which org.yaml doesn\'t have. Name one it has ("warehouse"), or add "finance" in Settings → Databases first.',
        },
      ],
    });
    expectNothingSaved();
  });

  it('checks the edited file with the org\'s stored others', async () => {
    orgId = 'org-b';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgId: 'org-b', semanticYaml: 'cubes: 1\n' }));
    const { issues } = await (await post({ file: 'knowledge.md', content: 'Hello.\n' })).json();
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith('org-b');
    // The stored semantic.yaml is invalid: its issue is reported, labelled with its file.
    expect(issues).toEqual([expect.objectContaining({ file: 'semantic.yaml', path: 'cubes' })]);
  });

  it('refuses env secret refs for another org, as saving does', async () => {
    orgId = 'org-b';
    const { issues } = await (
      await post({ file: 'org.yaml', content: 'org:\n  allowedEmailDomains: [b.com]\nllm:\n  apiKeyRef: env:ANTHROPIC_API_KEY\n  models: [{ id: m }]\n  defaultModel: m\n' })
    ).json();
    expect(issues).toEqual([expect.objectContaining({ file: 'org.yaml', path: 'llm.apiKeyRef' })]);
  });

  it('returns 409 when nothing is saved yet, and 400 for a bad body', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await post({ file: 'org.yaml', content: '' })).status).toBe(409);
    for (const body of ['nope', { file: 'secrets.yaml', content: '' }, { file: 'org.yaml' }, { file: 'org.yaml', content: 'x'.repeat(200_001) }]) {
      expect((await post(body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expectNothingSaved();
  });
});
