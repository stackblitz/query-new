import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/** Email settings routes over a mocked store. The YAML edit and strict validation run for real. */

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
const acting = vi.hoisted(() => ({ orgId: '' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => acting.orgId) }));
const recordAuditEventBestEffort = vi.hoisted(() => vi.fn(async (_event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort }));
// The admin's role in the org: owner unless a test says otherwise. Sender changes are an owner's.
const access = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email.startsWith('admin@'),
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
vi.mock('@/lib/org-config/secrets', () => ({ listOrgSecretNames: vi.fn() }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: vi.fn(),
  saveOrgConfigIfLatest: vi.fn(),
  seedOrgConfigIfEmpty: vi.fn(),
}));

const { GET, PUT } = await import('./route');
const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');
const secrets = await import('@/lib/org-config/secrets');
const { EMAIL_SENDER_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const ACME_ORG_YAML = '# Acme\norg:\n  id: acme\n  allowedEmailDomains: [acme.com] # who signs in\n';
const RESEND = { provider: 'resend', from: 'mail@acme.com', resend: { apiKeyRef: 'secret:RESEND' } };
const SMTP = { provider: 'smtp', from: 'mail@acme.com', smtp: { host: 'smtp.acme.com', port: 465, secure: true, username: 'mailer', passwordRef: 'secret:SMTP_PW' } };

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

function put(body: unknown): Request {
  return new Request('http://localhost/api/admin/email', { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) });
}

const savedOrgYaml = () => vi.mocked(store.saveOrgConfigIfLatest).mock.calls[0][1].orgYaml ?? '';

beforeEach(() => {
  acting.orgId = SINGLE_ORG_ID;
  access.role = 'owner';
  recordAuditEventBestEffort.mockClear();
  vi.mocked(store.getLatestOrgConfigVersion).mockReset().mockResolvedValue(row(ACME_ORG_YAML));
  vi.mocked(secrets.listOrgSecretNames)
    .mockReset()
    .mockResolvedValue(['RESEND', 'SMTP_PW'].map((name) => ({ name, updatedAt: new Date('2026-11-01T00:00:00Z') })));
  vi.mocked(store.saveOrgConfigIfLatest).mockReset().mockImplementation(async (_orgId, _input, expected) => ({
    id: 'new',
    version: expected + 1,
    createdAt: new Date(),
    createdBy: 'admin@acme.com',
    note: null,
  }));
  signIn('admin@acme.com');
});

describe('email settings routes', () => {
  it.each([
    ['GET', () => GET()],
    ['PUT', () => PUT(put({ expectedVersion: 4, email: RESEND }))],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('member@acme.com');
    expect((await call()).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('GET returns the stored section, the version and whether the deployment sender applies', async () => {
    expect(await (await GET()).json()).toEqual({ version: 4, packOwned: false, email: null, error: null, deploymentDefaults: true });
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}email:\n  provider: resend\n  from: mail@acme.com\n  resend:\n    apiKeyRef: secret:RESEND\n`));
    expect((await (await GET()).json()).email).toEqual(RESEND);
    acting.orgId = OTHER_ORG;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect(await (await GET()).json()).toEqual({ version: null, packOwned: false, email: null, error: null, deploymentDefaults: false });
  });

  it('GET explains a stored section that does not validate', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}email:\n  provider: resend\n  from: not-an-address\n`));
    const body = await (await GET()).json();
    expect(body.email).toBeNull();
    expect(body.error).toMatch(/email/);
  });

  it('PUT saves only the email section, against the loaded version, with an audit event', async () => {
    acting.orgId = OTHER_ORG;
    const res = await PUT(put({ expectedVersion: 4, email: SMTP }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: 5 });
    const yaml = savedOrgYaml();
    // The rest of the file, comments included, is kept.
    expect(yaml).toContain('# Acme');
    expect(yaml).toContain('allowedEmailDomains: [acme.com] # who signs in');
    expect(parse(yaml).email).toEqual(SMTP);
    expect(store.saveOrgConfigIfLatest).toHaveBeenCalledWith(OTHER_ORG, expect.objectContaining({ actor: 'admin@acme.com', note: 'email settings' }), 4);
    expect(recordAuditEventBestEffort).toHaveBeenCalledWith({ orgId: OTHER_ORG, actorEmail: 'admin@acme.com', action: 'email_settings.update', target: null, metadata: { version: 5 } });
  });

  it('PUT refuses an admin who is not an owner a change to the sender with a 403, saving nothing', async () => {
    access.role = 'admin';
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}email:\n  provider: smtp\n  from: mail@acme.com\n  smtp:\n    host: smtp.acme.com\n    port: 465\n    secure: true\n    username: mailer\n    passwordRef: secret:SMTP_PW\n`));
    for (const email of [
      // A mail server of the admin's own would receive every sign-in link, the owner's included.
      { ...SMTP, smtp: { ...SMTP.smtp, host: 'smtp.attacker.example' } },
      { ...SMTP, from: 'mail@attacker.example' },
      RESEND,
    ]) {
      const res = await PUT(put({ expectedVersion: 4, email }));
      expect(res.status, JSON.stringify(email)).toBe(403);
      expect(await res.json()).toEqual({ error: EMAIL_SENDER_OWNER_ONLY });
    }
    // Nor may one set up the first sender.
    acting.orgId = OTHER_ORG;
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(null);
    expect((await PUT(put({ expectedVersion: null, email: RESEND }))).status).toBe(403);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('PUT lets an owner change the sender, and an admin who is not an owner save it as stored', async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValue(row(`${ACME_ORG_YAML}email:\n  provider: smtp\n  from: mail@acme.com\n  smtp:\n    host: smtp.acme.com\n    port: 465\n    secure: true\n    username: mailer\n    passwordRef: secret:SMTP_PW\n`));
    const moved = { ...SMTP, smtp: { ...SMTP.smtp, host: 'smtp2.acme.com' } };
    expect((await PUT(put({ expectedVersion: 4, email: moved }))).status).toBe(200);
    expect(parse(savedOrgYaml()).email).toEqual(moved);

    access.role = 'admin';
    vi.mocked(store.saveOrgConfigIfLatest).mockClear();
    expect((await PUT(put({ expectedVersion: 4, email: SMTP }))).status).toBe(200);
    expect(parse(savedOrgYaml()).email).toEqual(SMTP);
  });

  it('PUT refuses what the schema refuses, naming the setting, never echoing a credential', async () => {
    for (const email of [
      { ...RESEND, from: 'Mail <mail@acme.com>' },
      { provider: 'resend', from: 'mail@acme.com' },
      { ...RESEND, resend: { apiKeyRef: 'env:AUTH_RESEND_KEY' } },
      { ...RESEND, resend: { apiKeyRef: 're_live_secret_value' } },
      { ...SMTP, smtp: { host: 'smtp.acme.com', username: 'mailer' } },
      { ...SMTP, smtp: { ...SMTP.smtp, port: 99999 } },
    ]) {
      const res = await PUT(put({ expectedVersion: 4, email }));
      expect(res.status, JSON.stringify(email)).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Invalid email settings');
      expect(body.issues.length).toBeGreaterThan(0);
      expect(JSON.stringify(body)).not.toContain('re_live_secret_value');
    }
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it('PUT refuses a secret the org does not have', async () => {
    vi.mocked(secrets.listOrgSecretNames).mockResolvedValue([]);
    const res = await PUT(put({ expectedVersion: 4, email: RESEND }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([{ path: 'resend.apiKeyRef', message: expect.stringContaining('No org secret named "RESEND"') }]);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
  });

  it("PUT refuses when nothing is stored in the deployment's org, the version moved on, a save raced it, or the schema differs", async () => {
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValueOnce(null);
    const first = await PUT(put({ expectedVersion: null, email: RESEND }));
    expect(first.status).toBe(409);
    expect((await first.json()).error).toContain('Save Settings → Admin → Company & sign-in first');
    expect(store.seedOrgConfigIfEmpty).not.toHaveBeenCalled();
    expect((await PUT(put({ expectedVersion: null, email: RESEND }))).status).toBe(409); // a version is stored
    expect((await PUT(put({ expectedVersion: 3, email: RESEND }))).status).toBe(409);
    vi.mocked(store.saveOrgConfigIfLatest).mockResolvedValueOnce(null);
    expect((await PUT(put({ expectedVersion: 4, email: RESEND }))).status).toBe(409);
    vi.mocked(store.getLatestOrgConfigVersion).mockResolvedValueOnce(row(ACME_ORG_YAML, { schemaVersion: ORG_CONFIG_SCHEMA_VERSION + 1 }));
    expect((await PUT(put({ expectedVersion: 4, email: RESEND }))).status).toBe(409);
    expect(recordAuditEventBestEffort).not.toHaveBeenCalled();
  });

  it('PUT refuses a body that is not JSON or has no version', async () => {
    expect((await PUT(put('{'))).status).toBe(400);
    expect((await PUT(put({ email: RESEND }))).status).toBe(400);
  });
});
