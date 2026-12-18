import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgConfigError } from '@/lib/org-config/loader';
import { OrgYamlSchema, SemanticYamlSchema } from '@/lib/org-config/schema';

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
// The org the admin acts in: the deployment's own unless a test says otherwise.
const acting = vi.hoisted(() => ({ orgId: '00000000-0000-0000-0000-000000000001' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' }));
const isWarehouseConfigured = vi.fn();
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ isWarehouseConfigured: () => isWarehouseConfigured() }));
const sections: Record<string, unknown> = {};
vi.mock('@/lib/org-config/current', () => ({
  getOrgSection: async (_orgId: string, name: string) => {
    const section = sections[name];
    if (section instanceof Error) throw section;
    return section;
  },
}));
const getDeclaredPackConfig = vi.fn();
vi.mock('@/lib/org-config/pack', () => ({ getDeclaredPackConfig: () => getDeclaredPackConfig() }));
const hasAppliedDraft = vi.fn();
vi.mock('@/lib/onboarding/store', () => ({ hasAppliedDraft: () => hasAppliedDraft() }));
const hasRatedAnswer = vi.fn();
vi.mock('@/lib/setup/first-answer', () => ({ hasRatedAnswer: (...args: unknown[]) => hasRatedAnswer(...args) }));

const { GET } = await import('./route');
const { auth } = await import('@/auth');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const pack = (file: string) => parse(readFileSync(path.join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example', file), 'utf8'));
const org = (starterQuestions: string[]) => OrgYamlSchema.parse({ org: { starterQuestions, allowedEmailDomains: ['acme.com'] } }).org;
const CUBE = SemanticYamlSchema.parse({ cubes: [{ name: 'ANALYTICS.MARTS.SV_REVENUE' }] });
const integrations = (value: unknown) => OrgYamlSchema.parse({ integrations: value }).integrations;
const DBT = integrations({ dbt: { repo: 'acme/dbt', tokenRef: 'secret:DBT_TOKEN' } });
const LLM = OrgYamlSchema.parse({ llm: { provider: 'anthropic', defaultModel: 'claude-opus-5-5' } }).llm;

/** A saved config with a warehouse, a semantic layer, dbt and the given questions. */
function saved(starterQuestions: string[] = []) {
  Object.assign(sections, { org: org(starterQuestions), semantic: CUBE, integrations: DBT });
}

const get = async () => (await GET()).json();

beforeEach(() => {
  acting.orgId = '00000000-0000-0000-0000-000000000001';
  // A pack install, as before first-run setup existed; first-run cases clear it.
  vi.stubEnv('ORG_CONFIG_PACK', 'acme');
  for (const key of Object.keys(sections)) delete sections[key];
  isWarehouseConfigured.mockReset().mockResolvedValue(true);
  getDeclaredPackConfig.mockReset();
  hasAppliedDraft.mockReset().mockResolvedValue(false);
  hasRatedAnswer.mockReset().mockResolvedValue(false);
  signIn('member@acme.com');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('GET /api/landing', () => {
  it('needs a session', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
  });

  it('returns the configured starter questions to everyone', async () => {
    saved(['What was revenue last month?', 'How many orders this week?']);
    expect(await get()).toEqual({ starterQuestions: ['What was revenue last month?', 'How many orders this week?'], hints: [], setup: [] });
    signIn('admin@acme.com');
    expect((await get()).starterQuestions).toEqual(['What was revenue last month?', 'How many orders this week?']);
  });

  it('with nothing saved: no questions, and both hints for an admin only', async () => {
    vi.stubEnv('GITHUB_DBT_REPO', '');
    expect(await get()).toEqual({ starterQuestions: [], hints: [], setup: [] });
    signIn('admin@acme.com');
    expect(await get()).toEqual({ starterQuestions: [], hints: ['no-semantic-layer', 'no-dbt'], setup: [] });
  });

  it('shows an admin the hint for each step still open', async () => {
    signIn('admin@acme.com');
    saved();
    expect((await get()).hints).toEqual([]);
    sections.semantic = SemanticYamlSchema.parse({});
    expect((await get()).hints).toEqual(['no-semantic-layer']);
    sections.semantic = CUBE;
    sections.integrations = integrations({});
    expect((await get()).hints).toEqual(['no-dbt']);
    sections.integrations = integrations({ dbt: { ...DBT.dbt, enabled: false } });
    expect((await get()).hints).toEqual(['no-dbt']);
  });

  it('reads the semantic layer and dbt repo the agent uses when nothing is saved (declared pack, GITHUB_DBT_REPO)', async () => {
    signIn('admin@acme.com');
    getDeclaredPackConfig.mockReturnValue({ semantic: CUBE });
    vi.stubEnv('GITHUB_DBT_REPO', 'acme/dbt');
    expect((await get()).hints).toEqual([]);
  });

  it('leaves the hints to "Connect a database" while no warehouse is configured', async () => {
    signIn('admin@acme.com');
    vi.stubEnv('GITHUB_DBT_REPO', '');
    isWarehouseConfigured.mockResolvedValue(false);
    expect((await get()).hints).toEqual([]);
  });

  it('leaves the hints out, not the starter questions, when the warehouse check throws', async () => {
    signIn('admin@acme.com');
    saved(['What was revenue last month?']);
    sections.semantic = SemanticYamlSchema.parse({});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    isWarehouseConfigured.mockRejectedValue(new Error('connection refused'));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ starterQuestions: ['What was revenue last month?'], hints: [], setup: [] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
  });

  it('leaves out what it cannot read instead of failing', async () => {
    signIn('admin@acme.com');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(sections, {
      org: new OrgConfigError([]),
      semantic: new OrgConfigError([]),
      integrations: integrations({}),
    });
    expect(await get()).toEqual({ starterQuestions: [], hints: ['no-dbt'], setup: [] });
    sections.integrations = new Error('connection refused');
    sections.semantic = SemanticYamlSchema.parse({});
    expect(await get()).toEqual({ starterQuestions: [], hints: ['no-semantic-layer'], setup: [] });
  });

});

describe('GET /api/landing on an install without a pack', () => {
  // The guided setup's required steps, in its order: extras is optional.
  const steps = (done: Partial<Record<string, boolean>>) =>
    ['company', 'llm', 'warehouse', 'schemas', 'dbt', 'business', 'first-question'].map((id) => ({ id, done: done[id] ?? false }));
  const SURFACE = OrgYamlSchema.parse({ catalog: { answerSurface: { database: 'ACME', schemas: ['marts'] } } }).catalog;
  const FACTS = '# Acme\n\n## Business facts\n\n- What we do: Sells widgets.\n';

  beforeEach(() => {
    vi.stubEnv('ORG_CONFIG_PACK', '');
    vi.stubEnv('GITHUB_DBT_REPO', '');
    // No LLM from the deployment env: the LLM step waits for a saved llm section.
    vi.stubEnv('LLM_PROVIDER', 'anthropic');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    // No answer surface from the deployment env: the schemas step waits for one.
    vi.stubEnv('ANSWER_SURFACE_DATABASE', '');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', '');
    isWarehouseConfigured.mockResolvedValue(false);
  });

  it('shows an admin every setup step open on a new install, instead of the hints', async () => {
    signIn('admin@acme.com');
    expect(await get()).toEqual({ starterQuestions: [], hints: [], setup: steps({}) });
    isWarehouseConfigured.mockResolvedValue(true);
    expect(await get()).toEqual({ starterQuestions: [], hints: [], setup: steps({ warehouse: true }) });
  });

  it('keeps the home checklist and suggestions aligned with a local spreadsheet', async () => {
    signIn('admin@acme.com');
    vi.stubEnv('APP_URL', 'http://localhost:4317');
    sections.org = org([]);
    sections.connections = { orders: { type: 'spreadsheet', default: true, enabled: true } };
    isWarehouseConfigured.mockResolvedValue(true);
    const landing = await get();
    expect(landing.setup.map((s: { id: string }) => s.id)).toEqual(['llm', 'warehouse', 'business', 'first-question']);
    expect(landing.starterQuestions[0]).toContain('spreadsheet');
    Object.assign(sections, { llm: LLM, knowledge: FACTS });
    hasRatedAnswer.mockResolvedValue(true);
    expect(await get()).toMatchObject({ setup: [], hints: [] });
    sections.org = org(['Sales by day?']);
    expect((await get()).starterQuestions).toEqual(['Sales by day?']);
  });

  it('marks each step done once what it saves is there', async () => {
    vi.stubEnv('APP_URL', 'https://reports.example.com');
    signIn('admin@acme.com');
    sections.org = OrgYamlSchema.parse({ org: { allowedEmailDomains: ['acme.com'] } }).org;
    expect((await get()).setup).toEqual(steps({ company: true }));
    sections.catalog = SURFACE;
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true }));
    sections.llm = LLM;
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true, llm: true }));
    sections.integrations = DBT;
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true, llm: true, dbt: true }));
    sections.knowledge = '# Acme\n\nNotes without the facts.\n';
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true, llm: true, dbt: true }));
    sections.knowledge = FACTS;
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true, llm: true, dbt: true, business: true }));
    hasRatedAnswer.mockResolvedValue(true);
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true, llm: true, dbt: true, business: true, 'first-question': true }));
    expect(hasRatedAnswer).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001');
  });

  // "Do you use dbt?": No drafts the descriptions instead.
  it('marks the dbt step done once a draft is applied, even one that set no answer surface', async () => {
    signIn('admin@acme.com');
    hasAppliedDraft.mockResolvedValue(true);
    expect((await get()).setup).toEqual(steps({ dbt: true }));
  });

  it('marks the schemas step done when the ANSWER_SURFACE_* env gives the agent its answer surface', async () => {
    signIn('admin@acme.com');
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'ACME');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', 'marts, finance');
    expect((await get()).setup).toEqual(steps({ schemas: true }));
  });

  it('keeps the schemas step open when the ANSWER_SURFACE_* env names no schema', async () => {
    signIn('admin@acme.com');
    vi.stubEnv('ANSWER_SURFACE_DATABASE', 'ACME');
    vi.stubEnv('ANSWER_SURFACE_SCHEMAS', ' , ');
    expect((await get()).setup).toEqual(steps({}));
  });

  it('marks the LLM step done when the deployment env provides the LLM', async () => {
    signIn('admin@acme.com');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    expect((await get()).setup).toEqual(steps({ llm: true }));
  });

  it('hides the checklist once every required step is done, and the hints come back', async () => {
    signIn('admin@acme.com');
    saved();
    Object.assign(sections, { catalog: SURFACE, llm: LLM, knowledge: FACTS });
    hasRatedAnswer.mockResolvedValue(true);
    isWarehouseConfigured.mockResolvedValue(true);
    sections.semantic = SemanticYamlSchema.parse({});
    expect(await get()).toEqual({ starterQuestions: [], hints: ['no-semantic-layer'], setup: [] });
  });

  it('counts a step whose section cannot be read as done, but not a failed lookup', async () => {
    signIn('admin@acme.com');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(sections, { org: new OrgConfigError([]), catalog: new OrgConfigError([]), llm: new OrgConfigError([]), knowledge: new OrgConfigError([]) });
    hasRatedAnswer.mockRejectedValue(new Error('connection refused'));
    hasAppliedDraft.mockRejectedValue(new Error('connection refused'));
    expect((await get()).setup).toEqual(steps({ company: true, schemas: true, llm: true, business: true }));
  });

  // An email-first setup saves a version with the org section at its defaults.
  it('keeps Company & sign-in open while the saved org section allows no email domain', async () => {
    signIn('admin@acme.com');
    acting.orgId = '00000000-0000-0000-0000-0000000000b2';
    sections.org = OrgYamlSchema.parse({}).org;
    expect((await get()).setup).toEqual(steps({}));
  });

  it('shows members no checklist', async () => {
    expect((await get()).setup).toEqual([]);
  });

  // The deployment env's LLM is its own org's alone.
  it("keeps another org's LLM step open on the deployment's env key, and on a section without apiKeyRef", async () => {
    signIn('admin@acme.com');
    acting.orgId = '00000000-0000-0000-0000-0000000000b2';
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    expect((await get()).setup).toEqual(steps({}));
    sections.llm = LLM;
    expect((await get()).setup).toEqual(steps({}));
    sections.llm = { ...LLM, apiKeyRef: 'secret:ANTHROPIC' };
    expect((await get()).setup).toEqual(steps({ llm: true }));
  });
});

describe('GET /api/landing for a full pack', () => {
  it('a pack with a semantic layer and dbt: no starter questions, no hints and no setup checklist', async () => {
    vi.stubEnv('QN_PACKS_DIR', 'src/lib/org-config/__fixtures__/packs');
    vi.stubEnv('ORG_CONFIG_PACK', 'example');
    const yaml = OrgYamlSchema.parse(pack('org.yaml'));
    Object.assign(sections, { org: yaml.org, semantic: SemanticYamlSchema.parse(pack('semantic.yaml')), integrations: yaml.integrations });
    signIn('admin@acme.com');
    expect(await get()).toEqual({ starterQuestions: [], hints: [], setup: [] });
  });
});
