import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { ORG_CONFIG_SCHEMA_VERSION } from '@/lib/org-config/schema';

/**
 * A new org (not the deployment's) setting up email-link-only sign-in from
 * nothing stored, over an in-memory store: Company & sign-in refuses email-link
 * without a sender, so the Email page saves the first version. The YAML edits,
 * strict validation and lockout guard run for real; the deployment sets no
 * sender of its own (which this org couldn't use anyway).
 */

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn(async () => ({ user: { email: 'admin@acme.com' }, authSessionId: 'sid-1' })) }));
// The org's creator, so its owner: sign-in changes are an owner's.
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email.startsWith('admin@'),
  getOrgAccess: async () => ({ role: 'owner', disabled: false, profileId: 'p-1' }),
}));
const NEW_ORG = '00000000-0000-0000-0000-0000000000c3';
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => NEW_ORG) }));
vi.mock('@/lib/audit', () => ({ recordAuditEventBestEffort: vi.fn(async () => {}) }));
vi.mock('@/lib/org-config/secrets', () => ({
  listOrgSecretNames: async () => [{ name: 'RESEND', updatedAt: new Date('2026-11-01T00:00:00Z') }],
  resolveSecretRef: async (ref: string) => {
    if (ref === 'secret:RESEND') return 're_test';
    throw Object.assign(new Error(`Org secret "${ref}" is not set`), { name: 'OrgSecretMissingError' });
  },
}));

interface Row {
  version: number;
  orgYaml: string;
  semanticYaml: string;
  knowledgeMd: string;
}
const versions = vi.hoisted(() => [] as Row[]);
vi.mock('@/lib/org-config/store', () => {
  const insert = async (input: { orgYaml?: string; semanticYaml?: string; knowledgeMd?: string }, expected: number | null) => {
    if ((versions.at(-1)?.version ?? null) !== expected) return null;
    const row = { version: (expected ?? 0) + 1, orgYaml: input.orgYaml ?? '', semanticYaml: input.semanticYaml ?? '', knowledgeMd: input.knowledgeMd ?? '' };
    versions.push(row);
    return { id: `v${row.version}`, version: row.version, createdAt: new Date(), createdBy: 'admin@acme.com', note: null };
  };
  return {
    getLatestOrgConfigVersion: async () => {
      const row = versions.at(-1);
      return row ? { id: `v${row.version}`, orgId: NEW_ORG, schemaVersion: ORG_CONFIG_SCHEMA_VERSION, createdAt: new Date(), createdBy: 'admin@acme.com', note: null, ...row } : null;
    },
    saveOrgConfigIfLatest: (_orgId: string, input: Row, expected: number) => insert(input, expected),
    seedOrgConfigIfEmpty: (_orgId: string, input: Row) => insert(input, null),
  };
});

const email = await import('./route');
const company = await import('../company/route');

const RESEND = { provider: 'resend', from: 'mail@acme.com', resend: { apiKeyRef: 'secret:RESEND' } };
const EMAIL_LINK_ONLY = { displayName: 'Acme', allowedEmailDomains: ['acme.com'], providers: [{ type: 'email-link' }] };

const put = (url: string, body: unknown) => new Request(`http://localhost${url}`, { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  versions.length = 0;
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('AUTH_URL', 'https://insights.acme.com');
  vi.stubEnv('EMAIL_PROVIDER', '');
  vi.stubEnv('EMAIL_FROM', '');
  vi.stubEnv('ORG_CONFIG_PACK', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a new org setting up email-link-only sign-in', () => {
  it('saves the sender as its first version on the Email page, then email-link-only sign-in on Company & sign-in', async () => {
    // Company & sign-in can't go first: no sender yet.
    const refused = await company.PUT(put('/api/admin/company', { expectedVersion: null, signIn: EMAIL_LINK_ONLY }));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/email-link sign-in disabled/);
    expect(versions).toEqual([]);

    const loaded = await (await email.GET()).json();
    expect(loaded).toMatchObject({ version: null, deploymentDefaults: false });
    const sender = await email.PUT(put('/api/admin/email', { expectedVersion: loaded.version, email: RESEND }));
    expect(sender.status).toBe(200);
    expect(await sender.json()).toEqual({ version: 1 });
    expect(parse(versions[0].orgYaml)).toEqual({ email: RESEND });

    const signIn = await (await company.GET()).json();
    expect(signIn.version).toBe(1);
    const saved = await company.PUT(put('/api/admin/company', { expectedVersion: signIn.version, signIn: EMAIL_LINK_ONLY }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ version: 2 });
    expect(parse(versions[1].orgYaml)).toMatchObject({
      org: { allowedEmailDomains: ['acme.com'] },
      auth: { providers: [{ type: 'email-link' }] },
      email: RESEND,
    });
  });

  it('refuses a first email save once a version is stored, as stale', async () => {
    expect((await email.PUT(put('/api/admin/email', { expectedVersion: null, email: RESEND }))).status).toBe(200);
    expect((await email.PUT(put('/api/admin/email', { expectedVersion: null, email: RESEND }))).status).toBe(409);
    expect(versions).toHaveLength(1);
  });
});
