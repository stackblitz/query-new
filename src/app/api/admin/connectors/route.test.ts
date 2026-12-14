import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

// A neutral pack's integrations, after the built-in ones.
vi.mock('#org-pack/connector-config', () => import('@/lib/org-config/__fixtures__/example-pack-config'));
vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));


/** GET /api/admin/connectors over a mocked store; the YAML read and validation run for real. */

const { GET } = await import('./route');
const { PACK_ACTOR } = await import('@/lib/org-config/bootstrap');
const { CONNECTOR_SETUP_STEPS } = await import('@/lib/org-config/connector-setup-steps');
const { readFileSync } = await import('node:fs');
const { join } = await import('node:path');

const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

const ACME_ORG_YAML = '# Acme\norg:\n  id: acme\n  displayName: Acme\nintegrations:\n  linear:\n    apiKeyRef: secret:LINEAR # rotated yearly\n  sentry:\n    enabled: false\n';

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

function row(orgYaml: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'id',
    version: 4,
    orgYaml,
    semanticYaml: '',
    knowledgeMd: 'notes',
    evalsYaml: '',
    orgId: SINGLE_ORG_ID,
    schemaVersion: ORG_CONFIG_SCHEMA_VERSION,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    createdBy: 'admin@acme.com',
    note: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(ACME_ORG_YAML));
  signIn('admin@acme.com');
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/admin/connectors', () => {
  it('returns 401 signed out and 403 for non-admins', async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    signIn('member@acme.com');
    expect((await GET()).status).toBe(403);
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('lists every integration, with the stored ones as written, and the version to save against', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ version: 4, packOwned: false, error: null });
    expect(body.connectors.map((c: { name: string }) => c.name)).toEqual(['dbt', 'github', 'linear', 'sentry', 'front', 'mintlify', 'incidentIo', 'stripe', 'bolt', 'mcp', 'slack', 'exampleDb', 'exampleApi']);
    const linear = body.connectors.find((c: { name: string }) => c.name === 'linear');
    expect(linear).toMatchObject({
      configured: true,
      settings: { apiKeyRef: 'secret:LINEAR' },
      yaml: 'apiKeyRef: secret:LINEAR # rotated yearly\n',
      issues: [],
    });
    expect(linear.form.fields.find((f: { name: string }) => f.name === 'apiKeyRef')).toMatchObject({ kind: 'secret' });
    expect(body.connectors.find((c: { name: string }) => c.name === 'front')).toMatchObject({ configured: false, settings: null, yaml: '' });
    for (const c of body.connectors) expect(c.setupSteps, c.name).toEqual(CONNECTOR_SETUP_STEPS[c.name as keyof typeof CONNECTOR_SETUP_STEPS]);
  });

  it('shows a stored apiUrl without the credentials it holds', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('integrations:\n  incidentIo:\n    apiKeyRef: secret:INC\n    apiUrl: https://u:hunter2@incident.acme.com\n'));
    const body = await (await GET()).json();
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(body.connectors.find((c: { name: string }) => c.name === 'incidentIo')).toMatchObject({ settings: { apiUrl: 'https://incident.acme.com' } });
  });

  it('flags a stored integration that no longer validates', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('integrations:\n  sentry:\n    orgSlug: acme\n'));
    const body = await (await GET()).json();
    expect(body.connectors.find((c: { name: string }) => c.name === 'sentry').issues).toEqual([
      { path: 'tokenRef', message: 'Required when the integration is enabled' },
    ]);
  });

  it('with nothing stored, returns no version and nothing configured', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const body = await (await GET()).json();
    expect(body).toMatchObject({ version: null, error: null });
    expect(body.connectors.every((c: { configured: boolean }) => !c.configured)).toBe(true);
  });

  it('marks a pack-seeded version as pack-owned and reads its connectors', async () => {
    const orgYaml = readFileSync(join(process.cwd(), 'src/lib/org-config/__fixtures__/packs/example/org.yaml'), 'utf8');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(orgYaml, { createdBy: PACK_ACTOR }));
    const body = await (await GET()).json();
    expect(body.packOwned).toBe(true);
    const configured = body.connectors.filter((c: { configured: boolean }) => c.configured);
    expect(configured.length).toBeGreaterThan(0);
    for (const c of configured) expect(c.issues, c.name).toEqual([]);
  });

  it('refuses to edit a config of another schema version, or one that is not valid YAML', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(ACME_ORG_YAML, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    let body = await (await GET()).json();
    expect(body.error).toContain(`schema ${ORG_CONFIG_SCHEMA_VERSION + 1}`);
    expect(body.connectors.every((c: { configured: boolean }) => !c.configured)).toBe(true);

    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row('org: ['));
    body = await (await GET()).json();
    expect(body.error).toContain("isn't valid YAML");
  });
});
