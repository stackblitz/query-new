import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgYamlSchema } from '@/lib/org-config/schema';

/**
 * The guided setup's state: every step with what's done, extras
 * included, read from what each step saves; the org's starter questions and
 * the admin's latest answer for "Ask your first question". Admin-only.
 */

vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => '00000000-0000-0000-0000-000000000001') }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })) }));
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
const isWarehouseConfigured = vi.fn();
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ isWarehouseConfigured: () => isWarehouseConfigured() }));
const sections: Record<string, unknown> = {};
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: async (_orgId: string, name: string) => sections[name] }));
vi.mock('@/lib/onboarding/store', () => ({ hasAppliedDraft: async () => false }));
const answers = vi.hoisted(() => ({ latest: null as unknown, rated: false }));
vi.mock('@/lib/setup/first-answer', () => ({ latestAnswer: async () => answers.latest, hasRatedAnswer: async () => answers.rated }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');

function signIn(email: string) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue({ user: { email }, authSessionId: 'sid-1' });
}

const ids = ['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business', 'extras', 'first-question'];

beforeEach(() => {
  for (const key of Object.keys(sections)) delete sections[key];
  vi.stubEnv('ORG_CONFIG_PACK', '');
  vi.stubEnv('GITHUB_DBT_REPO', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('ANSWER_SURFACE_DATABASE', '');
  isWarehouseConfigured.mockReset().mockResolvedValue(false);
  answers.latest = null;
  answers.rated = false;
  signIn('admin@acme.com');
});

afterEach(() => vi.unstubAllEnvs());

describe('GET /api/admin/setup', () => {
  it('is for admins only', async () => {
    signIn('member@acme.com');
    expect((await GET()).status).toBe(403);
  });

  it('returns every step with what is done, the starter questions and the latest answer', async () => {
    vi.stubEnv('APP_URL', 'https://reports.example.com');
    sections.org = OrgYamlSchema.parse({ org: { allowedEmailDomains: ['acme.com'], starterQuestions: ['Orders by week?'] } }).org;
    isWarehouseConfigured.mockResolvedValue(true);
    answers.latest = { sessionId: 's-1', messageId: 'm-1', title: 'Orders' };
    const body = await (await GET()).json();
    expect(body.steps).toEqual(ids.map((id) => ({ id, done: id === 'company' || id === 'warehouse' })));
    expect(body).toMatchObject({ packManaged: false, starterQuestions: ['Orders by week?'], answer: { sessionId: 's-1', messageId: 'm-1', title: 'Orders' } });
  });

  it('hides only completed local sign-in and skips database-only steps for a spreadsheet', async () => {
    vi.stubEnv('APP_URL', 'http://127.0.0.1:4317');
    expect((await (await GET()).json()).steps[0]).toEqual({ id: 'company', done: false });
    sections.org = OrgYamlSchema.parse({ org: { allowedEmailDomains: ['desktop.localhost'] } }).org;
    sections.connections = { sales: { type: 'spreadsheet', default: true, enabled: true } };
    isWarehouseConfigured.mockResolvedValue(true);
    const body = await (await GET()).json();
    expect(body.steps.map((s: { id: string }) => s.id)).toEqual(['llm', 'warehouse', 'business', 'extras', 'first-question']);
    expect(body.starterQuestions[0]).toContain('spreadsheet');
  });

  it('reads a warehouse check that throws as not connected', async () => {
    isWarehouseConfigured.mockRejectedValue(new Error('connection refused'));
    const body = await (await GET()).json();
    expect(body.steps.find((s: { id: string }) => s.id === 'warehouse')).toEqual({ id: 'warehouse', done: false });
  });

  it('has nothing to walk on an install its pack sets up', async () => {
    vi.stubEnv('ORG_CONFIG_PACK', 'acme');
    expect(await (await GET()).json()).toMatchObject({ steps: [], packManaged: true });
  });
});
