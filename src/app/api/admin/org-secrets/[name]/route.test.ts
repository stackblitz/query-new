import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Org secrets routes: admin-only, and the value never appears in any response.
 * secrets.ts runs for real (with its encryption) over a mocked db.
 */

const SECRET = 'very-secret-plaintext';
const stored: Record<string, unknown>[] = [];
const getOrgConfig = vi.fn();

vi.mock('@/lib/db/ensure-profile', () => ({
  ensureProfile: vi.fn(async ({ email }: { email: string }) => ({ id: 'p-1', email })),
}));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
// The admin's role in the org: owner unless a test says otherwise. The email sender's secrets are an owner's.
const access = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('@/lib/admin', () => ({
  isAdmin: async (email: string) => email === 'admin@example.com',
  getOrgAccess: async () => ({ role: access.role, disabled: false, profileId: 'p-1' }),
}));
vi.mock('@/lib/org-config/current', () => ({ getOrgConfig: () => getOrgConfig() }));
// The latest stored org.yaml, whose email section names the sender's secrets.
const latestOrgYaml = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('@/lib/org-config/store', () => ({
  getLatestOrgConfigVersion: async () => (latestOrgYaml.value === null ? null : { version: 3, orgYaml: latestOrgYaml.value }),
}));
vi.mock('@/lib/auth/config', () => ({ invalidateAuthSettingsCache: vi.fn() }));
vi.mock('@/lib/slack/credentials', () => ({ invalidateSlackCredentialsCache: vi.fn() }));
const audits: Record<string, unknown>[] = [];
vi.mock('@/lib/db', () => {
  const saved = (values: Record<string, unknown>) => [{ name: values.name, updatedAt: new Date('2026-10-23T00:00:00Z') }];
  const insert = () => ({
    values: (values: Record<string, unknown>) => {
      if ('action' in values) {
        audits.push(values);
        return Promise.resolve();
      }
      return {
        onConflictDoUpdate: () => ({
          returning: async () => {
            stored.push(values);
            return saved(values);
          },
        }),
        onConflictDoNothing: () => ({
          returning: async () => {
            if (stored.some((s) => s.name === values.name)) return [];
            stored.push(values);
            return saved(values);
          },
        }),
      };
    },
  });
  const del = () => ({ where: () => ({ returning: async () => stored.splice(0, 1) }) });
  // setOrgSecret's own-name check after a refused create: one org here, so the existing row is its own.
  const select = () => ({ from: () => ({ where: async () => stored.slice(0, 1).map((s) => ({ name: s.name })) }) });
  const tx = { insert, delete: del, select };
  return {
  db: {
    insert,
    delete: del,
    transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    select: () => ({
      from: () => ({ where: () => ({ orderBy: async () => stored.map((s) => ({ name: s.name, updatedAt: new Date() })) }) }),
    }),
  },
  };
});

const { PUT, DELETE } = await import('./route');
const { GET } = await import('../route');
const { auth } = await import('@/auth');
const { OrgSecretError, setInternalOrgSecret } = await import('@/lib/org-config/secrets');
const { invalidateAuthSettingsCache } = await import('@/lib/auth/config');
const { invalidateSlackCredentialsCache } = await import('@/lib/slack/credentials');
const { EMAIL_SENDER_OWNER_ONLY } = await import('@/lib/org-config/org-yaml-checks');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

const params = (name: string) => ({ params: Promise.resolve({ name }) });
const put = (body: unknown) =>
  new Request('http://localhost/api/admin/org-secrets/X', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  stored.length = 0;
  audits.length = 0;
  vi.mocked(invalidateAuthSettingsCache).mockClear();
  vi.mocked(invalidateSlackCredentialsCache).mockClear();
  signIn('admin@example.com');
  access.role = 'owner';
  latestOrgYaml.value = null;
  getOrgConfig.mockResolvedValue({ org: {} });
  vi.stubEnv('ENCRYPTION_SECRET', 'test-encryption-secret----------');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('admin org-secrets routes', () => {
  it.each([
    ['PUT', () => PUT(put({ value: SECRET }), params('X'))],
    ['DELETE', () => DELETE(new Request('http://localhost'), params('X'))],
    ['GET', () => GET()],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@example.com');
    expect((await call()).status).toBe(403);
    expect(stored).toHaveLength(0);
  });

  it('PUT stores ciphertext and never echoes the value', async () => {
    const res = await PUT(put({ value: SECRET }), params('SF_TOKEN'));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toEqual({ name: 'SF_TOKEN', updatedAt: '2026-10-23T00:00:00.000Z' });
    expect(stored[0]).toMatchObject({ name: 'SF_TOKEN', updatedBy: 'admin@example.com' });
    expect(JSON.stringify(stored)).not.toContain(SECRET);
  });

  it('GET lists names only', async () => {
    await PUT(put({ value: SECRET }), params('SF_TOKEN'));
    const res = await GET();
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text).secrets).toEqual([{ name: 'SF_TOKEN', updatedAt: expect.any(String) }]);
  });

  it('GET reports whether the store is available, i.e. ENCRYPTION_SECRET is set', async () => {
    expect((await (await GET()).json()).available).toBe(true);
    vi.stubEnv('ENCRYPTION_SECRET', '');
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).available).toBe(false);
  });

  it('GET says how to fix a key that is set but too short', async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'short');
    const res = await GET();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain('at least 32 characters');
  });

  it('GET reports which names the org config references, or null if it is unreadable', async () => {
    getOrgConfig.mockResolvedValue({ warehouse: { secretRef: 'secret:SF_TOKEN' }, llm: { apiKeyRef: 'env:LLM_KEY' } });
    expect((await (await GET()).json()).referencedNames).toEqual(['SF_TOKEN']);

    getOrgConfig.mockRejectedValue(new Error('stored config no longer validates'));
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).referencedNames).toBeNull();
  });

  it('PUT rejects bad names and bodies without leaking the value', async () => {
    const bad = await PUT(put({ value: SECRET }), params(`pasted ${SECRET}`));
    expect(bad.status).toBe(400);
    // Neither the value nor a secret pasted as the name.
    expect(await bad.text()).not.toContain(SECRET);
    expect((await PUT(put({ val: SECRET }), params('X'))).status).toBe(400);
    expect(stored).toHaveLength(0);
    expect(invalidateAuthSettingsCache).not.toHaveBeenCalled();
    expect(invalidateSlackCredentialsCache).not.toHaveBeenCalled();
  });

  it('PUT fails clearly when no encryption key is configured', async () => {
    vi.stubEnv('ENCRYPTION_SECRET', '');
    const res = await PUT(put({ value: SECRET }), params('X'));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('need ENCRYPTION_SECRET');
    expect(text).not.toContain(SECRET);
  });

  it('DELETE removes a secret and 404s on a missing one', async () => {
    await PUT(put({ value: SECRET }), params('X'));
    expect((await DELETE(new Request('http://localhost'), params('X'))).status).toBe(200);
    expect((await DELETE(new Request('http://localhost'), params('X'))).status).toBe(404);
  });

  it('PUT with create refuses an existing name (409) instead of overwriting', async () => {
    await PUT(put({ value: 'first' }), params('SF_TOKEN'));
    const res = await PUT(put({ value: SECRET, create: true }), params('SF_TOKEN'));
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain(SECRET);
    expect(stored).toHaveLength(1);
    expect((await PUT(put({ value: SECRET, create: true }), params('NEW_ONE'))).status).toBe(200);
  });

  it('PUT refuses a key pasted as the name', async () => {
    const res = await PUT(put({ value: SECRET }), params('sk-proj-abc123'));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('sk-proj-abc123');
    expect(stored).toHaveLength(0);
  });

  // Bolt's OAuth connection (agent/tools/bolt.ts): no admin may set, overwrite, delete or list it.
  it('refuses a reserved name on PUT and DELETE, even forced, and GET leaves it out', async () => {
    const BOLT = 'BOLT_MCP_OAUTH.org-1';
    await setInternalOrgSecret('org-1', BOLT, '{"tokens":{}}', 'bolt-connector');
    expect(stored.map((s) => s.name)).toEqual([BOLT]);

    const put400 = await PUT(put({ value: SECRET }), params(BOLT));
    expect(put400.status).toBe(400);
    expect((await put400.json()).error).toMatch(/reserved/);
    expect((await PUT(put({ value: SECRET }), params('bolt_mcp_oauth.org-2'))).status).toBe(400);
    expect((await DELETE(new Request(`http://localhost/api/admin/org-secrets/${BOLT}?force=1`), params(BOLT))).status).toBe(400);
    expect(stored.map((s) => s.name)).toEqual([BOLT]);

    await PUT(put({ value: SECRET }), params('SF_TOKEN'));
    expect((await (await GET()).json()).secrets.map((s: { name: string }) => s.name)).toEqual(['SF_TOKEN']);
  });

  it('writes only reserved names through the internal path', async () => {
    await expect(setInternalOrgSecret('org-1', 'SF_TOKEN', 'v', 'bolt-connector')).rejects.toThrow(OrgSecretError);
    expect(stored).toHaveLength(0);
  });

  it('DELETE needs force for a secret the config uses, or when the config cannot be checked', async () => {
    await PUT(put({ value: SECRET }), params('SF_TOKEN'));
    getOrgConfig.mockResolvedValue({ warehouse: { secretRef: 'secret:SF_TOKEN' } });
    const refused = await DELETE(new Request('http://localhost/api/admin/org-secrets/SF_TOKEN'), params('SF_TOKEN'));
    expect(refused.status).toBe(409);
    expect((await refused.json()).inUse).toBe(true);

    getOrgConfig.mockRejectedValue(new Error('stored config no longer validates'));
    expect((await DELETE(new Request('http://localhost/api/admin/org-secrets/SF_TOKEN'), params('SF_TOKEN'))).status).toBe(409);
    expect(stored).toHaveLength(1);

    expect((await DELETE(new Request('http://localhost/api/admin/org-secrets/SF_TOKEN?force=1'), params('SF_TOKEN'))).status).toBe(200);
    expect(stored).toHaveLength(0);
  });

  it("refuses an admin who is not an owner setting or deleting a secret the email sender uses with a 403", async () => {
    latestOrgYaml.value = 'email:\n  provider: resend\n  from: mail@example.com\n  resend:\n    apiKeyRef: secret:RESEND\n';
    await PUT(put({ value: 'owner-key' }), params('RESEND'));
    access.role = 'admin';
    // The admin's own Resend account would log every sign-in link it sends, the owner's included.
    for (const res of [
      await PUT(put({ value: SECRET }), params('RESEND')),
      await DELETE(new Request('http://localhost/api/admin/org-secrets/RESEND?force=1'), params('RESEND')),
    ]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: EMAIL_SENDER_OWNER_ONLY });
    }
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    // Any other secret is still an admin's.
    expect((await PUT(put({ value: SECRET }), params('SF_TOKEN'))).status).toBe(200);
  });

  it('lets an owner set and delete a secret the email sender uses', async () => {
    latestOrgYaml.value = 'email:\n  provider: smtp\n  from: mail@example.com\n  smtp:\n    host: smtp.example.com\n    username: mailer\n    passwordRef: secret:SMTP_PW\n';
    expect((await PUT(put({ value: SECRET }), params('SMTP_PW'))).status).toBe(200);
    expect((await DELETE(new Request('http://localhost/api/admin/org-secrets/SMTP_PW?force=1'), params('SMTP_PW'))).status).toBe(200);
  });

  it('audits saves and deletes by the signed-in admin, names only', async () => {
    await PUT(put({ value: SECRET }), params('SF_TOKEN'));
    await DELETE(new Request('http://localhost'), params('SF_TOKEN'));
    expect(audits.map((a) => [a.actorEmail, a.action, a.target])).toEqual([
      ['admin@example.com', 'org_secret.set', 'SF_TOKEN'],
      ['admin@example.com', 'org_secret.delete', 'SF_TOKEN'],
    ]);
    expect(JSON.stringify(audits)).not.toContain(SECRET);
  });

  it('PUT and DELETE apply to sign-in and Slack at once', async () => {
    await PUT(put({ value: SECRET }), params('GOOGLE_SECRET'));
    expect(invalidateAuthSettingsCache).toHaveBeenCalledTimes(1);
    expect(invalidateSlackCredentialsCache).toHaveBeenCalledTimes(1);
    await DELETE(new Request('http://localhost'), params('GOOGLE_SECRET'));
    expect(invalidateAuthSettingsCache).toHaveBeenCalledTimes(2);
    expect(invalidateSlackCredentialsCache).toHaveBeenCalledTimes(2);
    await DELETE(new Request('http://localhost'), params('GOOGLE_SECRET'));
    expect(invalidateAuthSettingsCache).toHaveBeenCalledTimes(2);
    expect(invalidateSlackCredentialsCache).toHaveBeenCalledTimes(2);
  });
});
