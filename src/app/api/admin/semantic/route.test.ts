import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { parse } from 'yaml';
import { PACK_ACTOR } from '@/lib/org-config/bootstrap';
import { OrgConfigError } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';
import type { OrgConfigVersionRow } from '@/lib/org-config/store';

/** The semantic layer editor's route: admin-only, one item's edit against the loaded version, validated like an import. The store is mocked. */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn(), saveOrgConfigIfLatest: vi.fn() }));

const { GET, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const ORG_YAML = 'org:\n  allowedEmailDomains: [acme.com]\n';
const SEMANTIC_YAML = '# Acme\ncubes:\n  - name: ANALYTICS.MARTS.SV_REVENUE # main\n    primary: true\nmetrics:\n  - name: GROSS_REVENUE\n    kind: flow\n    cube: ANALYTICS.MARTS.SV_REVENUE\n';
const CUBE = { name: 'ANALYTICS.MARTS.SV_REVENUE', description: 'Revenue', requiredFilters: [], inputTables: [] };
const TWO_CONNECTIONS = `connections:
  finance:
    type: snowflake
    label: Finance
    description: Revenue marts.
    default: true
    account: acme-xy12345
    username: SVC
    warehouse: WH
    database: DB
    schema: S
    auth: { mode: pat, secretRef: secret:SF }
  app_db:
    type: postgres
    label: App
    description: App tables.
    host: db.example.com
    database: app
    user: reader
    schemas: [public]
    auth: { mode: password, secretRef: secret:DB_APP_DB_PASSWORD }
`;

function row(overrides: Partial<OrgConfigVersionRow> = {}): OrgConfigVersionRow {
  return { id: 'id', version: 3, orgYaml: ORG_YAML, semanticYaml: SEMANTIC_YAML, knowledgeMd: '# Acme\n', evalsYaml: '', orgId: SINGLE_ORG_ID, schemaVersion: 1, createdAt: new Date('2026-11-02T00:00:00Z'), createdBy: 'admin@acme.com', note: null, ...overrides };
}

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const put = (body: unknown) => PUT(new Request('http://localhost/api/admin/semantic', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const edit = (e: unknown, expectedVersion = 3) => put({ expectedVersion, edit: e });

beforeEach(() => {
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row());
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockResolvedValue({ id: 'id4', version: 4, createdAt: new Date('2026-11-03T00:00:00Z'), createdBy: 'admin@acme.com', note: null });
  signIn('admin@acme.com');
});

describe('admin semantic route', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => edit({ list: 'cubes', index: 0, fields: CUBE })],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("GET lists the stored items and says whether the version is the pack's", async () => {
    const body = await (await GET()).json();
    expect(body).toMatchObject({ version: 3, packManaged: false, items: { cubes: [{ index: 0, title: 'ANALYTICS.MARTS.SV_REVENUE' }], metrics: [{ title: 'GROSS_REVENUE' }], routingRules: [] } });
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ createdBy: PACK_ACTOR }));
    expect((await (await GET()).json()).packManaged).toBe(true);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const empty = await (await GET()).json();
    expect(empty).toMatchObject({ version: null, packManaged: false, items: { cubes: [], metrics: [], routingRules: [], glossary: [], referenceQueries: [] } });
    expect(empty.sections.compositeGuidance).toEqual({ set: false, fields: { heading: '', body: '' }, yaml: '', line: null });
  });

  it('saves the edit as the next version, changing only semantic.yaml', async () => {
    const response = await edit({ list: 'cubes', index: 0, fields: CUBE });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.version).toBe(4);
    expect(body.items.cubes[0].description).toBe('Revenue');
    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(expected).toBe(3);
    expect(input).toMatchObject({ orgYaml: ORG_YAML, knowledgeMd: '# Acme\n', actor: 'admin@acme.com', note: 'Edited the semantic layer in Settings' });
    expect(input.semanticYaml).toBe(SEMANTIC_YAML.replace('    primary: true\n', '    primary: true\n    description: Revenue\n'));
  });

  it('returns 409 when the config changed since the page loaded, or does so under the save lock', async () => {
    const stale = await edit({ list: 'cubes', index: 0, fields: CUBE }, 2);
    expect(stale.status).toBe(409);
    expect((await stale.json()).version).toBe(3);
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    expect((await edit({ list: 'cubes', index: 0, fields: CUBE })).status).toBe(409);
  });

  it('returns 409 with nothing stored, and for a version a newer build saved', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await edit({ list: 'cubes', index: 0, fields: CUBE })).status).toBe(409);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    const newer = await edit({ list: 'cubes', index: 0, fields: CUBE });
    expect(newer.status).toBe(409);
    expect((await newer.json()).error).toBe('Org config version 3 was saved by a newer version of the app. Edit it there.');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses an edit the strict validation rejects, with the issue paths', async () => {
    const renamed = await edit({ list: 'cubes', index: 0, fields: { ...CUBE, name: 'ANALYTICS.MARTS.SV_SALES' } });
    expect(renamed.status).toBe(400);
    expect(await renamed.json()).toEqual({
      error: 'Invalid org config',
      issues: [expect.objectContaining({ file: 'semantic.yaml', path: 'metrics[0].cube', message: expect.stringMatching(/is not a declared cube/) })],
    });
    const unknownKey = await edit({ list: 'metrics', index: 0, yaml: 'name: GROSS_REVENUE\nkind: flow\nunit: usd\n' });
    expect(unknownKey.status).toBe(400);
    expect((await unknownKey.json()).issues).toEqual([expect.objectContaining({ path: 'metrics[0].unit' })]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("answers 400 with the issues when the save's own checks refuse the stored org.yaml", async () => {
    // A tenant's llm.baseUrl saved before the host policy: strict validation passes, the save refuses.
    const issue = { file: 'org.yaml' as const, path: 'llm.baseUrl', line: 3, message: 'llm.baseUrl resolves to a private address (10.0.0.5), which this org may not use' };
    vi.mocked(store.saveOrgConfigIfLatest).mockRejectedValue(new OrgConfigError([issue]));
    const response = await edit({ list: 'cubes', index: 0, fields: CUBE });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid org config', issues: [issue] });
  });

  it('refuses an edit it cannot make, a malformed body, and a save that changes nothing', async () => {
    const gone = await edit({ list: 'cubes', index: 5, delete: true });
    expect(gone.status).toBe(400);
    expect((await gone.json()).error).toBe('cubes[5] is not in the config any more; reload');
    expect((await put('{')).status).toBe(400);
    expect((await edit({ list: 'cubes', index: 0, fields: { ...CUBE, extra: 1 } })).status).toBe(400);
    expect((await edit({ list: 'tables', index: 0, delete: true })).status).toBe(400);
    const same = await edit({ list: 'cubes', index: 0, fields: { ...CUBE, description: '' } });
    expect(same.status).toBe(400);
    expect((await same.json()).error).toBe('Nothing to save: the item is unchanged.');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses with 400, not a server error, deleting a cube whose anchor a metric uses', async () => {
    const semanticYaml = '# Acme\ncubes:\n  - name: &rev ANALYTICS.MARTS.SV_REVENUE\n    primary: true\nmetrics:\n  - name: GROSS_REVENUE\n    kind: flow\n    cube: *rev\n';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ semanticYaml }));
    const response = await edit({ list: 'cubes', index: 0, delete: true });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/^This edit would leave \*rev without its anchor &rev/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('edits a section, returning the sections after it', async () => {
    const response = await edit({ section: 'metricExamples', fields: ['seats', 'revenue, net'] });
    expect(response.status).toBe(200);
    expect((await response.json()).sections.metricExamples).toMatchObject({ set: true, fields: ['seats', 'revenue, net'] });
    expect(parse(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].semanticYaml!).metricExamples).toEqual(['seats', 'revenue, net']);
    const same = await edit({ section: 'compositeGuidance', delete: true });
    expect(same.status).toBe(400);
    expect((await same.json()).error).toBe('Nothing to save: the section is unchanged.');
    // compositeGuidance needs a composite metric: the strict validation says so, by path.
    const guidance = await edit({ section: 'compositeGuidance', fields: { heading: 'Totals', body: 'Add them.' } });
    expect(guidance.status).toBe(400);
    expect((await guidance.json()).issues).toEqual([expect.objectContaining({ path: 'compositeGuidance', message: 'compositeGuidance needs a metric with a composite' })]);
    expect((await edit({ section: 'cubes', delete: true })).status).toBe(400);
  });

  it('lists and edits a config with a section that is wholly an alias', async () => {
    const semanticYaml = `${SEMANTIC_YAML}metricExamples: &ex [tokens]\nmetricsDocTopics: *ex\n`;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ semanticYaml }));
    const got = await GET();
    expect(got.status).toBe(200);
    expect((await got.json()).sections.metricsDocTopics).toMatchObject({ set: true, fields: ['tokens'] });
    const put = await edit({ list: 'cubes', index: 0, fields: CUBE });
    expect(put.status).toBe(200);
    expect((await put.json()).sections.metricsDocTopics.fields).toEqual(['tokens']);
  });

  it('refuses, before saving, an edit whose result the page could not list', async () => {
    const semantic = await import('@/lib/org-config/semantic-form');
    const spy = vi.spyOn(semantic, 'semanticSections').mockImplementationOnce(() => {
      throw new Error('Cannot replace node with scalar parent');
    });
    const response = await edit({ list: 'cubes', index: 0, fields: CUBE });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/it was not saved$/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("refuses an edit that takes semantic.yaml over the Config files page's bound", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ semanticYaml: `${SEMANTIC_YAML}# ${'x'.repeat(199_000)}\n` }));
    const response = await edit({ list: 'glossary', index: null, fields: { term: 'Big', definition: 'y'.repeat(2_000) } });
    expect(response.status).toBe(413);
    expect((await response.json()).error).toMatch(/^semantic\.yaml would be [\d,]+ characters; the limit is 200,000$/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('adds and deletes items', async () => {
    expect((await edit({ list: 'routingRules', index: null, fields: { when: 'revenue', prefer: 'ANALYTICS.MARTS.SV_REVENUE', avoid: [], note: '' } })).status).toBe(200);
    expect(parse(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].semanticYaml!).routingRules).toEqual([{ when: 'revenue', prefer: 'ANALYTICS.MARTS.SV_REVENUE' }]);
    expect((await edit({ list: 'metrics', index: 0, delete: true })).status).toBe(200);
    expect(parse(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[1][1].semanticYaml!).metrics).toEqual([]);
  });

  it("lists org.yaml's connections, and saves a routing rule's connection if it names one of them", async () => {
    expect((await (await GET()).json()).connections).toEqual([]);
    const semanticYaml = `${SEMANTIC_YAML}routingRules:\n  - when: signups\n    prefer: public.users\n`;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: TWO_CONNECTIONS, semanticYaml }));
    expect((await (await GET()).json()).connections).toEqual([
      { id: 'finance', label: 'Finance', type: 'snowflake' },
      { id: 'app_db', label: 'App', type: 'postgres' },
    ]);

    const rule = { when: 'signups', prefer: 'public.users', avoid: [], note: '' };
    const saved = await edit({ list: 'routingRules', index: 0, fields: { ...rule, connection: 'app_db' } });
    expect(saved.status).toBe(200);
    expect((await saved.json()).items.routingRules[0].fields.connection).toBe('app_db');
    expect(parse(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].semanticYaml!).routingRules).toEqual([{ when: 'signups', prefer: 'public.users', connection: 'app_db' }]);

    const unknown = await edit({ list: 'routingRules', index: 0, fields: { ...rule, connection: 'sales' } });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).issues).toEqual([expect.objectContaining({ path: 'routingRules[0].connection', message: '"sales" is not a connection in org.yaml' })]);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(1);
  });
});
