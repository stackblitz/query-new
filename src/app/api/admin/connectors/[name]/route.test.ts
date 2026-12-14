import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { OrgConfigError } from '@/lib/org-config/loader';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

// exampleDb's secret holds a Postgres URL.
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
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email.startsWith('admin@') }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
}));
const orgSecrets = vi.hoisted(() => new Map<string, string | Error>());
vi.mock('@/lib/org-config/secrets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/org-config/secrets')>();
  return {
    ...actual,
    resolveSecretRef: async (ref: string) => {
      const value = orgSecrets.get(ref);
      if (value === undefined) throw new actual.OrgSecretError(`Secret reference "${ref}": no org secret`);
      if (value instanceof Error) throw value;
      return value;
    },
  };
});


/** PUT /api/admin/connectors/[name] over a mocked store; the YAML edit and strict validation run for real. */

const { PUT } = await import('./route');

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

function put(body: unknown, name = 'linear'): [Request, { params: Promise<{ name: string }> }] {
  return [
    new Request(`http://localhost/api/admin/connectors/${name}`, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }),
    { params: Promise.resolve({ name }) },
  ];
}

function savedOrgYaml(): string {
  return vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].orgYaml!;
}

beforeEach(() => {
  recordAuditEventBestEffort.mockClear();
  orgSecrets.clear();
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(ACME_ORG_YAML));
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, _input, expected) => ({
    id: 'new',
    version: expected + 1,
    createdAt: new Date(),
    createdBy: 'admin@acme.com',
    note: null,
  }));
  signIn('admin@acme.com');
});

describe('PUT /api/admin/connectors/[name]', () => {
  it('returns 401 signed out and 403 for non-admins, saving nothing', async () => {
    signIn(null);
    expect((await PUT(...put({ expectedVersion: 4, settings: {} }))).status).toBe(401);
    signIn('member@acme.com');
    expect((await PUT(...put({ expectedVersion: 4, settings: {} }))).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('saves a form edit against the loaded version, changing only that integration', async () => {
    const res = await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: 'secret:LINEAR', allowedTeamKeys: ['ENG'] } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5 });
    const [orgId, input, expected] = vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0];
    expect(orgId).toBe(SINGLE_ORG_ID);
    expect(expected).toBe(4);
    expect(input).toMatchObject({ actor: 'admin@acme.com', note: 'connector settings: linear', semanticYaml: '', knowledgeMd: 'notes' });
    expect(savedOrgYaml()).toBe(ACME_ORG_YAML.replace('# rotated yearly\n', '# rotated yearly\n    allowedTeamKeys:\n      - ENG\n'));
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith(expect.objectContaining({ orgId: SINGLE_ORG_ID, actorEmail: 'admin@acme.com', action: 'connector.update', target: 'linear', metadata: { enabled: true, version: 5 } }));
  });

  it('enables and disables a connector', async () => {
    await PUT(...put({ expectedVersion: 4, settings: { enabled: true } }, 'sentry'));
    // Enabling without its required settings is refused.
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: 'secret:LINEAR', enabled: false } }));
    expect(savedOrgYaml()).toContain('  linear:\n    apiKeyRef: secret:LINEAR # rotated yearly\n    enabled: false\n');
  });

  it('adds a connector from a YAML edit, comments kept', async () => {
    const res = await PUT(...put({ expectedVersion: 4, yaml: '# Support inbox\ntokenRef: secret:FRONT\ninboxIds: [inb_1]\nminRequestSpacingMs: 1200\n' }, 'front'));
    expect(res.status).toBe(200);
    expect(savedOrgYaml()).toContain('  front:\n    # Support inbox\n    tokenRef: secret:FRONT\n    inboxIds: [inb_1]\n    minRequestSpacingMs: 1200\n');
  });

  it('rejects invalid settings with the issues, and never echoes an inline secret', async () => {
    const pasted = 'lin_api_pasted_value';
    const res = await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: pasted } }));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain(pasted);
    expect(JSON.parse(text).issues.map((i: { path: string }) => i.path)).toEqual(['apiKeyRef']);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('rejects a bad body, an unknown connector, and YAML that is not a mapping', async () => {
    expect((await PUT(...put('{'))).status).toBe(400);
    expect((await PUT(...put({ settings: {} }))).status).toBe(400);
    expect((await PUT(...put({ expectedVersion: 4, settings: {}, yaml: '' }))).status).toBe(400);
    expect((await PUT(...put({ expectedVersion: 4, settings: {} }, 'warehouse'))).status).toBe(404);
    expect((await PUT(...put({ expectedVersion: 4, settings: {} }, 'toString'))).status).toBe(404);
    expect((await PUT(...put({ expectedVersion: 4, yaml: '- a' }))).status).toBe(400);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses a stale save, before and at write time', async () => {
    let res = await PUT(...put({ expectedVersion: 3, settings: { apiKeyRef: 'secret:LINEAR' } }));
    expect(res.status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();

    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValue(null);
    res = await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: 'secret:LINEAR' } }));
    expect(res.status).toBe(409);
  });

  it('refuses to save when nothing is stored, or the config is of another schema version', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    const empty = await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: 'secret:LINEAR' } }));
    expect(empty.status).toBe(409);
    expect((await empty.json()).error).toBe('No org config is saved yet. Save Settings → Admin → Company & sign-in first, then edit connectors here.');
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(ACME_ORG_YAML, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    expect((await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: 'secret:LINEAR' } }))).status).toBe(409);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('refuses a save that leaves the rest of the config invalid', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(ACME_ORG_YAML.replace('  displayName: Acme\n', '  displayName: Acme\n  typo: 1\n')));
    const res = await PUT(...put({ expectedVersion: 4, settings: { apiKeyRef: 'secret:LINEAR' } }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid org config');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });
});

describe('PUT /api/admin/connectors/[name]: hosts held in secrets', () => {
  it("refuses a database connection string whose host is internal, naming the field, and saves nothing", async () => {
    orgSecrets.set('secret:CUR', 'postgres://ro:pw@169.254.169.254:5432/cur');
    const res = await PUT(...put({ expectedVersion: 4, settings: { enabled: true, connectionStringRef: 'secret:CUR' } }, 'exampleDb'));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain('pw');
    const { issues } = JSON.parse(text);
    expect(issues).toEqual([{ path: 'connectionStringRef', message: expect.stringMatching(/^The value of secret:CUR: "169\.254\.169\.254" is a loopback, link-local, cloud metadata/) }]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('checks the host pg dials, a host query parameter included', async () => {
    orgSecrets.set('secret:CUR', 'postgres://ro@cur.acme.com/cur?host=127.0.0.1');
    const res = await PUT(...put({ expectedVersion: 4, settings: { enabled: true, connectionStringRef: 'secret:CUR' } }, 'exampleDb'));
    expect(res.status).toBe(400);
    expect((await res.json()).issues[0].message).toMatch(/"127\.0\.0\.1" is a loopback/);
  });

  it('saves a public host, a secret not set yet (checked when used), and a disabled connector', async () => {
    orgSecrets.set('secret:CUR', 'postgres://ro@cur.acme.com/cur');
    expect((await PUT(...put({ expectedVersion: 4, settings: { enabled: true, connectionStringRef: 'secret:CUR' } }, 'exampleDb'))).status).toBe(200);
    expect((await PUT(...put({ expectedVersion: 4, settings: { enabled: true, connectionStringRef: 'secret:UNSET' } }, 'exampleDb'))).status).toBe(200);
    orgSecrets.set('secret:CUR', 'postgres://ro@localhost/cur');
    expect((await PUT(...put({ expectedVersion: 4, settings: { enabled: false, connectionStringRef: 'secret:CUR' } }, 'exampleDb'))).status).toBe(200);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledTimes(3);
  });

  it('fails the save, unchecked settings unsaved, when the secret store itself fails', async () => {
    orgSecrets.set('secret:CUR', new Error('connection terminated'));
    await expect(PUT(...put({ expectedVersion: 4, settings: { enabled: true, connectionStringRef: 'secret:CUR' } }, 'exampleDb'))).rejects.toThrow('connection terminated');
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("answers the save's own refusals (outbound hosts, env refs) with the issues, not a 500", async () => {
    vi.mocked(store.saveOrgConfigIfLatest).mockRejectedValue(
      new OrgConfigError([{ file: 'org.yaml', path: 'integrations.sentry.apiUrl', message: '"sentry.corp" is a private network address' }]),
    );
    const res = await PUT(...put({ expectedVersion: 4, settings: { enabled: true, tokenRef: 'secret:S', orgSlug: 'acme', apiUrl: 'https://sentry.corp/api/0' } }, 'sentry'));
    expect(res.status).toBe(400);
    expect((await res.json()).issues.map((i: { path: string }) => i.path)).toEqual(['integrations.sentry.apiUrl']);
  });
});
