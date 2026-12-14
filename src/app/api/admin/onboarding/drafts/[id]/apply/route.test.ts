import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * Applying a reviewed draft: admin-only, merged into the current config,
 * refused on a race, an invalid result or a self-lockout, and the draft
 * marked applied. The stores are mocked; the merge, schema and auth
 * resolution run for real.
 */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
// The admin's role in the org: owner unless a test says otherwise. Sign-in changes are an owner's.
const access = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email === 'admin@acme.com' || email === 'boss@gmail.com',
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
vi.mock('@/lib/onboarding/store', () => ({ getDraft: vi.fn(), markDraftApplied: vi.fn() }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
  seedOrgConfigIfEmpty: vi.fn(),
}));
vi.mock('@/lib/org-config/secrets', () => ({
  resolveSecretRef: vi.fn(async (ref: string) => {
    if (ref === 'secret:google') return 'google-client-secret';
    throw Object.assign(new Error(`org secret "${ref.slice(7)}" is not set`), { name: 'OrgSecretError' });
  }),
}));
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  invalidateAuthSettingsCache: vi.fn(),
}));

// Distinct from SINGLE_ORG_ID, so a route that hardcoded the default org fails.
const ORG_ID = '66666666-6666-4666-8666-666666666666';
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));

const { POST } = await import('./route');
const { resolveOrgId } = await import('@/lib/orgs/context');
const { auth } = await import('@/auth');
const drafts = await import('@/lib/onboarding/store');
const store = await import('@/lib/org-config/store');
const { invalidateAuthSettingsCache } = await import('@/lib/auth/config');
const { SIGN_IN_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

const ID = '0b6f7c1e-3f5a-4c1e-9a7d-2b1c3d4e5f60';
const CATALOG = 'catalog:\n  answerSurface:\n    database: ANALYTICS\n    schemas: [MARTS]\n';
const DRAFT = {
  id: ID,
  orgId: ORG_ID,
  status: 'ready',
  createdBy: 'admin@acme.com',
  files: { orgYaml: `# Drafted\n${CATALOG}`, semanticYaml: 'cubes:\n  - name: ANALYTICS.MARTS.SV_REVENUE\n', knowledgeMd: '# Acme\n' },
  annotations: { items: [{ file: 'semantic.yaml', path: ['cubes', 0, 'name'], source: 'semantic_view', confidence: 'guess' }], dropped: [], notes: [] },
};
const CURRENT_ORG = '# Acme config\norg:\n  displayName: Acme\n  allowedEmailDomains: [acme.com] # keep\nauth:\n  providers:\n    - type: google\n      clientId: acme-client\n      clientSecretRef: secret:google\n';

function row(overrides: Record<string, unknown> = {}) {
  return { id: 'v', version: 4, orgYaml: CURRENT_ORG, semanticYaml: '', knowledgeMd: '', schemaVersion: 1, createdAt: new Date('2026-11-02T12:00:00Z'), createdBy: 'admin@acme.com', note: null, ...overrides };
}

const ACCEPT_ALL = { catalog: { action: 'accept' }, 'semantic.cubes': { action: 'accept' }, knowledge: { action: 'accept' } };
const DETAILS = {
  displayName: 'Acme',
  allowedEmailDomains: ['acme.com'],
  providers: [{ type: 'google', clientId: 'acme-client', clientSecretRef: 'secret:google' }],
};

// A refresh draft against version 4: a new cube and a metric on it.
const REFRESH_SEMANTIC = 'cubes:\n  - name: ANALYTICS.MARTS.SV_REVENUE # ours\n';
const CUBE_CHANGE = { id: 'semantic.yaml:cubes+SV_RENTALS', file: 'semantic.yaml', group: 'cubes', action: 'add', path: ['cubes'], value: { name: 'ANALYTICS.MARTS.SV_RENTALS' }, label: 'New cube ANALYTICS.MARTS.SV_RENTALS', guesses: [] };
const METRIC_CHANGE = { id: 'semantic.yaml:metrics+RENTALS', file: 'semantic.yaml', group: 'metrics', action: 'add', path: ['metrics'], value: { name: 'RENTALS', cube: 'ANALYTICS.MARTS.SV_RENTALS' }, label: 'New metric RENTALS', guesses: [] };
const REFRESH = { ...DRAFT, kind: 'refresh', baseVersion: 4, annotations: { items: [], dropped: [], notes: [], changes: [CUBE_CHANGE, METRIC_CHANGE] } };

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const apply = (body: unknown, id = ID) =>
  POST(new Request(`http://localhost/api/admin/onboarding/drafts/${id}/apply`, { method: 'POST', body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });
const saved = (version: number) => ({ id: 'n', version, createdAt: new Date('2026-11-02T12:00:00Z'), createdBy: 'admin@acme.com', note: 'onboarding draft applied' });

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  recordAuditEventBestEffort.mockClear();
  vi.clearAllMocks();
  access.role = 'owner';
  signIn('admin@acme.com');
  vi.mocked(drafts.getDraft).mockResolvedValue(DRAFT as never);
  vi.mocked(drafts.markDraftApplied).mockResolvedValue(true);
  vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row() as never);
  vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(saved(5));
  vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue(saved(1));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/admin/onboarding/drafts/[id]/apply', () => {
  it('returns 401 signed out and 403 for non-admins, saving nothing', async () => {
    signIn(null);
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(401);
    signIn('user@acme.com');
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('saves the merge against the loaded version and marks the draft applied', async () => {
    const response = await apply({ expectedVersion: 4, decisions: { ...ACCEPT_ALL, knowledge: { action: 'reject' } }, details: DETAILS });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 5 });

    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(ORG_ID);
    expect(expected).toBe(4);
    expect(input).toMatchObject({ actor: 'admin@acme.com', note: 'onboarding draft applied', knowledgeMd: '' });
    // The current org.yaml as written, the drafted catalog appended.
    expect(input.orgYaml).toBe(CURRENT_ORG + CATALOG);
    expect(parse(input.semanticYaml!)).toEqual({ cubes: [{ name: 'ANALYTICS.MARTS.SV_REVENUE' }] });
    expect(drafts.getDraft).toHaveBeenCalledWith(ORG_ID, ID);
    expect(drafts.markDraftApplied).toHaveBeenCalledWith(ORG_ID, ID);
    expect(invalidateAuthSettingsCache).toHaveBeenCalled();
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID, action: 'org_config.draft_apply', target: ID, metadata: { kind: 'onboarding', version: 5 } }));
  });

  it('refuses an admin who is not an owner a draft that changes who may sign in with a 403, saving nothing', async () => {
    access.role = 'admin';
    const response = await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: { ...DETAILS, allowedEmailDomains: ['acme.com', 'other-tenant.com'] } });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: SIGN_IN_OWNER_ONLY });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
    // The same draft with the sign-in settings as stored is still an admin's to apply.
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(200);
  });

  it('writes version 1 from the company details when nothing is stored', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const response = await apply({ expectedVersion: null, decisions: ACCEPT_ALL, details: { ...DETAILS, providers: [] } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 1 });
    const [, input] = vi.mocked(store.seedOrgConfigIfEmpty).mock.calls[0];
    expect(parse(input.orgYaml!)).toMatchObject({ org: { displayName: 'Acme', allowedEmailDomains: ['acme.com'] } });
    expect(input.knowledgeMd).toBe('# Acme\n');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.getDraft).toHaveBeenCalledWith(ORG_ID, ID);
    expect(drafts.markDraftApplied).toHaveBeenCalledWith(ORG_ID, ID);
  });

  it('refuses to seed a consumer email domain without allowConsumerDomain, saving nothing', async () => {
    signIn('boss@gmail.com');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const response = await apply({ expectedVersion: null, decisions: ACCEPT_ALL, details: { ...DETAILS, allowedEmailDomains: ['gmail.com'] } });
    expect(response.status).toBe(400);
    expect((await response.json()).issues).toEqual([expect.objectContaining({ section: 'details', message: expect.stringMatching(/^gmail\.com is a consumer email domain/) })]);
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
  });

  it('seeds a consumer email domain with allowConsumerDomain: true', async () => {
    signIn('boss@gmail.com');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const response = await apply({ expectedVersion: null, allowConsumerDomain: true, decisions: ACCEPT_ALL, details: { ...DETAILS, allowedEmailDomains: ['gmail.com'] } });
    expect(response.status).toBe(200);
    const [, input] = vi.mocked(store.seedOrgConfigIfEmpty).mock.calls[0];
    expect(parse(input.orgYaml!).org.allowedEmailDomains).toEqual(['gmail.com']);
  });

  it("saves the drafted starter questions into org.starterQuestions when accepted, and keeps the current ones when rejected", async () => {
    const questions = '  starterQuestions:\n    - What was revenue last month?\n    - How many active customers do we have?\n';
    const draftOrg = CURRENT_ORG.replace('# keep\n', '# keep\n' + questions) + CATALOG;
    vi.mocked(drafts.getDraft).mockResolvedValue({ ...DRAFT, files: { ...DRAFT.files, orgYaml: draftOrg } } as never);
    const accepted = await apply({ expectedVersion: 4, decisions: { ...ACCEPT_ALL, 'org.starterQuestions': { action: 'accept' } }, details: DETAILS });
    expect(accepted.status).toBe(200);
    const [, input] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(input.orgYaml).toBe(draftOrg);

    const own = CURRENT_ORG.replace('# keep\n', '# keep\n  starterQuestions: [Own question?] # ours\n');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: own }) as never);
    const rejected = await apply({ expectedVersion: 4, decisions: { ...ACCEPT_ALL, 'org.starterQuestions': { action: 'reject' } }, details: DETAILS });
    expect(rejected.status).toBe(200);
    expect(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[1][1].orgYaml).toBe(own + CATALOG);
  });

  it('returns 409 when the config changed since the review was loaded, saving nothing', async () => {
    const response = await apply({ expectedVersion: 3, decisions: ACCEPT_ALL, details: DETAILS });
    expect(response.status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();

    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(409);
  });

  it('returns 409 when someone saves between the read and the write, leaving the draft ready', async () => {
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(409);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    vi.mocked(store.seedOrgConfigIfEmpty).mockResolvedValue(null);
    expect((await apply({ expectedVersion: null, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(409);
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();
  });

  it('applies only a ready draft', async () => {
    vi.mocked(drafts.getDraft).mockResolvedValue({ ...DRAFT, status: 'applied' } as never);
    const response = await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('This draft is applied; only a ready draft can be applied.');
    vi.mocked(drafts.getDraft).mockResolvedValue(null);
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(404);
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS }, 'nope')).status).toBe(404);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses an invalid result with its issues per section', async () => {
    const decisions = { ...ACCEPT_ALL, 'semantic.cubes': { action: 'edit', text: 'cubes: [\n' } };
    const response = await apply({ expectedVersion: 4, decisions, details: DETAILS });
    expect(response.status).toBe(400);
    expect((await response.json()).issues).toEqual([expect.objectContaining({ section: 'semantic.cubes', line: 2 })]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("refuses to drop the saving admin's domain", async () => {
    const response = await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: { ...DETAILS, allowedEmailDomains: ['acme.io'] } });
    expect(response.status).toBe(400);
    expect((await response.json()).issues).toEqual([
      expect.objectContaining({ section: 'details', message: expect.stringMatching(/^Your email \(admin@acme\.com\) is not on the allowed domains \(acme\.io\)/) }),
    ]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses to leave no sign-in method the admin can use', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const details = { ...DETAILS, providers: [{ type: 'google', clientId: 'acme-client', clientSecretRef: 'secret:missing' }] };
    const response = await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details });
    expect(response.status).toBe(400);
    const [issue] = (await response.json()).issues;
    expect(issue).toMatchObject({ section: 'details', message: expect.stringMatching(/^No sign-in method would be available after saving \(google sign-in disabled: org secret "missing" is not set\)/) });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    // The same config with a secret that resolves saves.
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(200);
  });

  it('refuses when the only sign-in left is an env Entra provider with a multi-tenant issuer, which sign-in does not offer', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_MICROSOFT_ENTRA_ID_ID', 'entra-id');
    vi.stubEnv('AUTH_MICROSOFT_ENTRA_ID_SECRET', 'entra-secret');
    vi.stubEnv('AUTH_MICROSOFT_ENTRA_ID_ISSUER', 'https://login.microsoftonline.com/common/v2.0');
    // Env sign-in providers only apply to the deployment's own org.
    vi.mocked(resolveOrgId).mockResolvedValueOnce(SINGLE_ORG_ID);
    vi.mocked(drafts.getDraft).mockResolvedValue({ ...DRAFT, orgId: SINGLE_ORG_ID } as never);
    const response = await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details: { ...DETAILS, providers: [] } });
    expect(response.status).toBe(400);
    const [issue] = (await response.json()).issues;
    expect(issue).toMatchObject({ section: 'details', message: expect.stringContaining('multi-tenant') });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("saves an email-link-only sign-in when the config's email section configures a sender, refusing it without one", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('EMAIL_PROVIDER', '');
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    const details = { ...DETAILS, providers: [{ type: 'email-link' }] };
    const refused = await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details });
    expect(refused.status).toBe(400);
    expect((await refused.json()).issues).toEqual([expect.objectContaining({ section: 'details', message: expect.stringMatching(/email-link sign-in disabled/) })]);

    const withEmail = CURRENT_ORG + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: withEmail }) as never);
    expect((await apply({ expectedVersion: 4, decisions: ACCEPT_ALL, details })).status).toBe(200);
  });

  it('refuses a review that changes nothing', async () => {
    const decisions = { catalog: { action: 'reject' }, 'semantic.cubes': { action: 'reject' }, knowledge: { action: 'reject' } };
    const response = await apply({ expectedVersion: 4, decisions, details: DETAILS });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/^Nothing to save/);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});

describe('applying a refresh draft', () => {
  beforeEach(() => {
    vi.mocked(drafts.getDraft).mockResolvedValue(REFRESH as never);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ semanticYaml: REFRESH_SEMANTIC }) as never);
  });

  it('writes only the kept changes into the current files and marks the draft applied', async () => {
    const response = await apply({ expectedVersion: 4, accepted: [CUBE_CHANGE.id, METRIC_CHANGE.id] });
    expect(response.status).toBe(200);
    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(ORG_ID);
    expect(expected).toBe(4);
    expect(input).toMatchObject({ actor: 'admin@acme.com', note: 'refresh draft applied', orgYaml: CURRENT_ORG, knowledgeMd: '' });
    expect(parse(input.semanticYaml!).cubes.map((c: { name: string }) => c.name)).toEqual(['ANALYTICS.MARTS.SV_REVENUE', 'ANALYTICS.MARTS.SV_RENTALS']);
    expect(drafts.getDraft).toHaveBeenCalledWith(ORG_ID, ID);
    expect(drafts.markDraftApplied).toHaveBeenCalledWith(ORG_ID, ID);
  });

  it('remembers the changes left out as dismissed in the same version, keeping org.yaml as written', async () => {
    expect((await apply({ expectedVersion: 4, accepted: [CUBE_CHANGE.id] })).status).toBe(200);
    const [, input] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(input.semanticYaml).toBe(REFRESH_SEMANTIC + '  - name: ANALYTICS.MARTS.SV_RENTALS\n');
    expect(input.orgYaml!.startsWith(CURRENT_ORG)).toBe(true);
    expect(parse(input.orgYaml!).onboarding).toEqual({ dismissedChanges: [{ id: METRIC_CHANGE.id, label: 'New metric RENTALS' }] });
  });

  it('saves a review that accepts nothing as the dismissal of every change', async () => {
    expect((await apply({ expectedVersion: 4, accepted: [] })).status).toBe(200);
    const [, input] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(input.semanticYaml).toBe(REFRESH_SEMANTIC);
    expect(parse(input.orgYaml!).onboarding.dismissedChanges.map((d: { id: string }) => d.id)).toEqual([CUBE_CHANGE.id, METRIC_CHANGE.id]);
    expect(drafts.getDraft).toHaveBeenCalledWith(ORG_ID, ID);
    expect(drafts.markDraftApplied).toHaveBeenCalledWith(ORG_ID, ID);
  });

  it('refuses a dismissal that does not validate, placing the issue on the config, saving nothing', async () => {
    const blank = { ...METRIC_CHANGE, label: ' ' };
    vi.mocked(drafts.getDraft).mockResolvedValue({ ...REFRESH, annotations: { ...REFRESH.annotations, changes: [CUBE_CHANGE, blank] } } as never);
    const response = await apply({ expectedVersion: 4, accepted: [CUBE_CHANGE.id] });
    expect(response.status).toBe(400);
    expect((await response.json()).issues).toEqual([expect.objectContaining({ section: 'config', file: 'org.yaml', path: 'onboarding.dismissedChanges[0].label' })]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses a stale version, saving nothing', async () => {
    expect((await apply({ expectedVersion: 3, accepted: [CUBE_CHANGE.id] })).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
  });

  it('refuses a result that does not validate, saving nothing', async () => {
    expect((await apply({ expectedVersion: 4, accepted: [METRIC_CHANGE.id] })).status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
  });

  it('refuses a review with nothing left to save, every change dismissed meanwhile', async () => {
    const dismissedAll = `${CURRENT_ORG}onboarding:\n  dismissedChanges:\n    - id: ${CUBE_CHANGE.id}\n      label: x\n    - id: ${METRIC_CHANGE.id}\n      label: y\n`;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: dismissedAll, semanticYaml: REFRESH_SEMANTIC }) as never);
    const empty = await apply({ expectedVersion: 4, accepted: [] });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe('Nothing to save: every change is rejected or already in the config.');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
  });
});
