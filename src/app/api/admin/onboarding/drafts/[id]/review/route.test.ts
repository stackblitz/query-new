import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/** Loading and validating a draft review. The stores are mocked; the merge, schema and auth resolution run for real. */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' || email === 'boss@gmail.com' }));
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

const { GET, POST } = await import('./route');
const { auth } = await import('@/auth');
const drafts = await import('@/lib/onboarding/store');
const store = await import('@/lib/org-config/store');

const ID = '0b6f7c1e-3f5a-4c1e-9a7d-2b1c3d4e5f60';
const CATALOG = 'catalog:\n  answerSurface:\n    database: ANALYTICS\n    schemas: [MARTS]\n';
const DRAFT = {
  id: ID,
  orgId: SINGLE_ORG_ID,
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

const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const get = (id = ID) => GET(new Request(`http://localhost/api/admin/onboarding/drafts/${id}/review`), params(id));
const post = (body: unknown) =>
  POST(new Request(`http://localhost/api/admin/onboarding/drafts/${ID}/review`, { method: 'POST', body: JSON.stringify(body) }), params());

beforeEach(() => {
  vi.clearAllMocks();
  signIn('admin@acme.com');
  vi.mocked(drafts.getDraft).mockResolvedValue(DRAFT as never);
  vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row() as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/admin/onboarding/drafts/[id]/review', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    signIn('user@acme.com');
    expect((await get()).status).toBe(403);
    expect(drafts.getDraft).not.toHaveBeenCalled();
  });

  it('returns the sections against the current config, its company details and version', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ version: 4, packOwned: false, details: DETAILS });
    expect(body.sections.map((s: { id: string }) => s.id)).toEqual(['catalog', 'semantic.cubes', 'knowledge']);
    expect(body.sections[0]).toMatchObject({ draft: CATALOG, current: null, guesses: [] });
    expect(body.sections[1].guesses).toHaveLength(1);
  });

  it('shows a stored sign-in method without the credentials its issuer URL holds', async () => {
    const orgYaml = `${CURRENT_ORG}    - { type: oidc, issuer: "https://admin:hunter2@idp.acme.com", clientId: c, clientSecretRef: secret:OIDC }\n`;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml }) as never);
    const body = await (await get()).json();
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(body.details.providers[1]).toMatchObject({ type: 'oidc', issuer: 'https://idp.acme.com' });
  });

  it("starts the details from the admin's own domain when nothing is stored", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const body = await (await get()).json();
    expect(body).toMatchObject({ version: null, packOwned: false, details: { displayName: '', allowedEmailDomains: ['acme.com'], providers: [] } });
  });

  it('leaves a consumer domain out of the details when nothing is stored', async () => {
    signIn('boss@gmail.com');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const body = await (await get()).json();
    expect(body.details.allowedEmailDomains).toEqual([]);
  });

  it('flags a config that came from the pack', async () => {
    const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ createdBy: PACK_ACTOR }) as never);
    expect((await (await get()).json()).packOwned).toBe(true);
  });

  it('returns 404 for an unknown draft and 409 for one that is not ready', async () => {
    expect((await get('nope')).status).toBe(404);
    vi.mocked(drafts.getDraft).mockResolvedValue(null);
    expect((await get()).status).toBe(404);
    vi.mocked(drafts.getDraft).mockResolvedValue({ ...DRAFT, status: 'applied' } as never);
    const response = await get();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('This draft is applied; only a ready draft can be reviewed.');
  });
});

describe('POST /api/admin/onboarding/drafts/[id]/review', () => {
  it('is admin-only', async () => {
    signIn('user@acme.com');
    expect((await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(403);
  });

  it('validates a review without saving it', async () => {
    const response = await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, issues: [], changed: true });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(drafts.markDraftApplied).not.toHaveBeenCalled();
  });

  it('returns the issues, placed on their section', async () => {
    const decisions = { ...ACCEPT_ALL, catalog: { action: 'edit', text: 'catalog:\n  answerSurface:\n    database: ANALYTICS\n    schemas: []\n' } };
    const body = await (await post({ expectedVersion: 4, decisions, details: DETAILS })).json();
    expect(body).toEqual({ ok: false, issues: [expect.objectContaining({ section: 'catalog', path: 'catalog.answerSurface.schemas', line: 4 })] });
  });

  it('runs the self-lockout guard', async () => {
    const body = await (await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details: { ...DETAILS, allowedEmailDomains: ['acme.io'] } })).json();
    expect(body).toEqual({ ok: false, issues: [expect.objectContaining({ section: 'details', message: expect.stringMatching(/^Your email \(admin@acme\.com\) is not on/) })] });
  });

  it('refuses an env Entra provider with a multi-tenant issuer as the only sign-in, and allows email-link with a sender', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('EMAIL_PROVIDER', '');
    vi.stubEnv('AUTH_MICROSOFT_ENTRA_ID_ID', 'entra-id');
    vi.stubEnv('AUTH_MICROSOFT_ENTRA_ID_SECRET', 'entra-secret');
    vi.stubEnv('AUTH_MICROSOFT_ENTRA_ID_ISSUER', 'https://login.microsoftonline.com/common/v2.0');
    const entra = await (await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details: { ...DETAILS, providers: [] } })).json();
    expect(entra).toEqual({ ok: false, issues: [expect.objectContaining({ section: 'details', message: expect.stringContaining('multi-tenant') })] });

    const withEmail = CURRENT_ORG + 'email:\n  provider: resend\n  from: noreply@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: withEmail }) as never);
    vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
    const emailLink = await (await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details: { ...DETAILS, providers: [{ type: 'email-link' }] } })).json();
    expect(emailLink).toEqual({ ok: true, issues: [], changed: true });
  });

  it("doesn't let the deployment's env providers rescue another org's draft", async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_TRUSTED_HEADER', 'X-Email');
    const details = { ...DETAILS, providers: [] };
    const own = await (await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details })).json();
    expect(own).toMatchObject({ ok: true });

    vi.mocked(drafts.getDraft).mockResolvedValue({ ...DRAFT, orgId: '00000000-0000-0000-0000-0000000000b2' } as never);
    const other = await (await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details })).json();
    expect(other).toEqual({ ok: false, issues: [expect.objectContaining({ section: 'details', message: expect.stringMatching(/^No sign-in method would be available/) })] });
  });

  it('refuses a consumer email domain without allowConsumerDomain', async () => {
    const details = { ...DETAILS, allowedEmailDomains: ['acme.com', 'gmail.com'] };
    const body = await (await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details })).json();
    expect(body).toEqual({ ok: false, issues: [expect.objectContaining({ section: 'details', message: expect.stringMatching(/^gmail\.com is a consumer email domain/) })] });
  });

  it('accepts a consumer email domain with allowConsumerDomain: true', async () => {
    const details = { ...DETAILS, allowedEmailDomains: ['acme.com', 'gmail.com'] };
    const body = await (await post({ expectedVersion: 4, allowConsumerDomain: true, decisions: ACCEPT_ALL, details })).json();
    expect(body).toEqual({ ok: true, issues: [], changed: true });
  });

  it('rejects a malformed body', async () => {
    expect((await post({ expectedVersion: 4, decisions: { catalog: { action: 'keep' } }, details: DETAILS })).status).toBe(400);
    expect((await post({ decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(400);
  });
});

describe('reviewing a refresh draft', () => {
  beforeEach(() => {
    vi.mocked(drafts.getDraft).mockResolvedValue(REFRESH as never);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ semanticYaml: REFRESH_SEMANTIC }) as never);
  });

  it('GET returns the changes the config does not hold yet and the version drafted against', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ version: 5, semanticYaml: REFRESH_SEMANTIC + '  - name: ANALYTICS.MARTS.SV_RENTALS\n' }) as never);
    const body = await (await get()).json();
    expect(body).toEqual({ kind: 'refresh', version: 5, baseVersion: 4, changes: [METRIC_CHANGE] });
  });

  it('GET refuses when nothing is stored any more', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await get()).status).toBe(409);
  });

  it('POST validates the kept changes, placing an issue on the change that causes it', async () => {
    expect(await (await post({ expectedVersion: 4, accepted: [CUBE_CHANGE.id, METRIC_CHANGE.id] })).json()).toEqual({ ok: true, issues: [], changed: true });
    const body = await (await post({ expectedVersion: 4, accepted: [METRIC_CHANGE.id] })).json();
    expect(body).toEqual({ ok: false, issues: [expect.objectContaining({ section: METRIC_CHANGE.id, path: 'metrics[0].cube' })] });
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("POST refuses the other kind's body", async () => {
    expect((await post({ expectedVersion: 4, decisions: ACCEPT_ALL, details: DETAILS })).status).toBe(400);
    vi.mocked(drafts.getDraft).mockResolvedValue(DRAFT as never);
    expect((await post({ expectedVersion: 4, accepted: [] })).status).toBe(400);
  });
});
