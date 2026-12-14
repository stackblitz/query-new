import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { OrgConfigError } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** Dismissed refresh proposals over a mocked store; reading, editing and validating org.yaml run for real. */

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
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));

// Distinct from SINGLE_ORG_ID, so a route that hardcoded the default org fails.
const ORG_ID = '66666666-6666-4666-8666-666666666666';
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));

const { GET, POST } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const CUBE = 'semantic.yaml:cubes+ANALYTICS.MARTS.SV_RENTALS';
const METRIC = 'semantic.yaml:metrics+RENTALS';
const ORG = `# Acme config
org:
  allowedEmailDomains: [acme.com] # keep
onboarding:
  dismissedChanges:
    - id: ${CUBE}
      label: New cube ANALYTICS.MARTS.SV_RENTALS
    - id: ${METRIC}
      label: New metric RENTALS
`;

function row(overrides: Record<string, unknown> = {}) {
  return { id: 'v', version: 4, orgYaml: ORG, semanticYaml: '', knowledgeMd: '# Acme\n', schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdAt: new Date('2026-11-02T12:00:00Z'), createdBy: 'admin@acme.com', note: null, ...overrides };
}

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const bringBack = (body: unknown) =>
  POST(new Request('http://localhost/api/admin/onboarding/dismissed', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  signIn('admin@acme.com');
  vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row() as never);
  vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue({ id: 'n', version: 5, createdAt: new Date('2026-11-02T12:00:00Z'), createdBy: 'admin@acme.com', note: null });
});

describe('/api/admin/onboarding/dismissed', () => {
  it('returns 401 signed out, saving nothing', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    expect((await bringBack({ expectedVersion: 4, ids: [CUBE] })).status).toBe(401);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('returns 403 for non-admins, saving nothing', async () => {
    signIn('member@acme.com');
    expect((await GET()).status).toBe(403);
    expect((await bringBack({ expectedVersion: 4, ids: [CUBE] })).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET lists the dismissed proposals with the version they come from', async () => {
    expect(await (await GET()).json()).toEqual({
      version: 4,
      dismissed: [
        { id: CUBE, label: 'New cube ANALYTICS.MARTS.SV_RENTALS' },
        { id: METRIC, label: 'New metric RENTALS' },
      ],
    });
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith(ORG_ID);
  });

  it('GET lists none when nothing is stored', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toEqual({ version: null, dismissed: [] });
  });

  it('POST saves the next version without the ones brought back, keeping the rest of the files', async () => {
    const res = await bringBack({ expectedVersion: 4, ids: [CUBE] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5, dismissed: [{ id: METRIC, label: 'New metric RENTALS' }] });
    expect(store.getLatestOrgConfigVersion).toHaveBeenCalledWith(ORG_ID);
    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(ORG_ID);
    expect(expected).toBe(4);
    expect(input).toMatchObject({ actor: 'admin@acme.com', note: 'brought back dismissed refresh proposals', semanticYaml: '', knowledgeMd: '# Acme\n' });
    expect(input.orgYaml!.startsWith('# Acme config\norg:\n  allowedEmailDomains: [acme.com] # keep\n')).toBe(true);
    expect(parse(input.orgYaml!).onboarding.dismissedChanges.map((d: { id: string }) => d.id)).toEqual([METRIC]);
  });

  it('POST refuses an id that is not dismissed, saving nothing', async () => {
    const res = await bringBack({ expectedVersion: 4, ids: [CUBE, 'semantic.yaml:metrics+NOPE'] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Not dismissed: semantic.yaml:metrics+NOPE');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('POST brings every one back with all, however many are stored', async () => {
    const many = Array.from({ length: 5_001 }, (_, i) => `    - id: semantic.yaml:metrics+M${i}\n      label: New metric M${i}\n`).join('');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: `org:\n  allowedEmailDomains: [acme.com]\nonboarding:\n  dismissedChanges:\n${many}` }) as never);
    const res = await bringBack({ expectedVersion: 4, all: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5, dismissed: [] });
    expect(parse(vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].orgYaml!).onboarding).toBeUndefined();
  });

  it('POST with all refuses when nothing is dismissed, saving nothing', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ orgYaml: 'org:\n  allowedEmailDomains: [acme.com]\n' }) as never);
    const res = await bringBack({ expectedVersion: 4, all: true });
    expect(res.status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('POST returns 409 for a stale version, saving nothing', async () => {
    expect((await bringBack({ expectedVersion: 3, ids: [CUBE] })).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('POST returns 409 for a version saved between the read and the write', async () => {
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    expect((await bringBack({ expectedVersion: 4, ids: [CUBE] })).status).toBe(409);
  });

  it("POST answers 400 with the issues when the save's own checks refuse the stored org.yaml", async () => {
    const issue = { file: 'org.yaml' as const, path: 'llm.baseUrl', line: 3, message: 'llm.baseUrl resolves to a private address (10.0.0.5), which this org may not use' };
    vi.mocked(store.saveOrgConfigIfLatest).mockRejectedValue(new OrgConfigError([issue]));
    const response = await bringBack({ expectedVersion: 4, ids: [CUBE] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid org config', issues: [issue] });
  });

  it('POST refuses a version saved under a newer schema', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row({ schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }) as never);
    expect((await bringBack({ expectedVersion: 4, ids: [CUBE] })).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it.each([
    ['a body that is not JSON', 'not json'],
    ['an empty ids list', { expectedVersion: 4, ids: [] }],
    ['an unknown key', { expectedVersion: 4, ids: [CUBE], extra: true }],
    ['all: false', { expectedVersion: 4, all: false }],
  ])('POST rejects %s, saving nothing', async (_, body) => {
    expect((await bringBack(body)).status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});
