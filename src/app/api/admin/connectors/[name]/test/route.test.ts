import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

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
const VALUES: Record<string, string> = { 'secret:LINEAR': 'lin_api_resolved_value' };
const resolveSecretRef = vi.hoisted(() => vi.fn());
vi.mock('@/lib/org-config/secrets', () => {
  class OrgSecretError extends Error {}
  return {
    OrgSecretError,
    resolveSecretRef: resolveSecretRef.mockImplementation(async (ref: string) => {
      if (ref in VALUES) return VALUES[ref];
      if (ref === 'secret:BROKEN') throw new Error('decrypt failed for value lin_api_resolved_value');
      throw new OrgSecretError(`Secret reference "${ref}": no org secret named "${ref.slice(7)}"`);
    }),
  };
});
const registry = vi.hoisted(() => ({ CONNECTORS: [] as unknown[] }));
vi.mock('@/lib/agent/connectors/registry', () => registry);


/**
 * POST /api/admin/connectors/[name]/test with stubbed health() and secrets:
 * the submitted settings are checked, unsaved, and no secret value comes back.
 */

const { auth } = await import('@/auth');
const store = await import('@/lib/org-config/store');

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

let adminCounter = 0;
/** A fresh admin per test, so the per-admin rate limit doesn't carry over. */
function freshAdmin(): string {
  const email = `admin@acme${++adminCounter}.com`;
  signIn(email);
  return email;
}

function post(body: unknown, name = 'linear'): [Request, { params: Promise<{ name: string }> }] {
  return [
    new Request(`http://localhost/api/admin/connectors/${name}/test`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
    { params: Promise.resolve({ name }) },
  ];
}

const health = vi.fn();

const { POST } = await import('./route');

beforeEach(() => {
  health.mockReset().mockImplementation(async (stored: { integrations: Record<string, { enabled: boolean } | undefined> }) => {
    const section = stored.integrations.linear;
    return section ? { status: section.enabled ? 'ok' : 'disabled', source: 'org-config' } : { status: 'unconfigured', source: 'org-config' };
  });
  registry.CONNECTORS.splice(0, registry.CONNECTORS.length, { type: 'linear', health });
  resolveSecretRef.mockClear();
  freshAdmin();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('POST /api/admin/connectors/[name]/test', () => {
  it('returns 401 signed out and 403 for non-admins, resolving nothing', async () => {
    signIn(null);
    expect((await POST(...post({ settings: { apiKeyRef: 'secret:LINEAR' } }))).status).toBe(401);
    signIn('member@acme.com');
    expect((await POST(...post({ settings: { apiKeyRef: 'secret:LINEAR' } }))).status).toBe(403);
    expect(resolveSecretRef).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
  });

  it('checks the submitted settings, resolving secrets server-side without returning them, and saves nothing', async () => {
    const res = await POST(...post({ settings: { apiKeyRef: 'secret:LINEAR' } }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('lin_api_resolved_value');
    expect(JSON.parse(text)).toEqual({
      ok: true,
      issues: [],
      connectors: [{ type: 'linear', status: 'ok' }],
      secrets: [{ field: 'apiKeyRef', ref: 'secret:LINEAR', problem: null }],
    });
    expect(resolveSecretRef).toHaveBeenCalledWith('secret:LINEAR', SINGLE_ORG_ID);
    expect(health).toHaveBeenCalledWith({ integrations: { linear: { enabled: true, apiKeyRef: 'secret:LINEAR', allowedTeamKeys: [], enableDataRequests: false } } }, true);
    expect(store.saveOrgConfigIfLatest).not.toHaveBeenCalled();
    expect(store.getLatestOrgConfigVersion).not.toHaveBeenCalled();
  });

  it('accepts a YAML edit', async () => {
    const body = await (await POST(...post({ yaml: 'apiKeyRef: secret:LINEAR\nenabled: false\n' }))).json();
    expect(body).toMatchObject({ ok: true, connectors: [{ type: 'linear', status: 'disabled' }] });
  });

  it('reports a missing secret by reference, and hides the message of any other failure', async () => {
    let body = await (await POST(...post({ settings: { apiKeyRef: 'secret:MISSING' } }))).json();
    expect(body).toMatchObject({ ok: false, secrets: [{ field: 'apiKeyRef', ref: 'secret:MISSING', problem: expect.stringContaining('no org secret named') }] });

    const res = await POST(...post({ settings: { apiKeyRef: 'secret:BROKEN' } }));
    const text = await res.text();
    expect(text).not.toContain('lin_api_resolved_value');
    body = JSON.parse(text);
    expect(body.secrets).toEqual([{ field: 'apiKeyRef', ref: 'secret:BROKEN', problem: 'Could not read this secret' }]);
  });

  it('reports invalid settings without echoing an inline secret', async () => {
    const pasted = 'lin_api_pasted_value';
    const res = await POST(...post({ settings: { apiKeyRef: pasted } }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(pasted);
    expect(JSON.parse(text)).toMatchObject({ ok: false, connectors: [], secrets: [] });
    expect(resolveSecretRef).not.toHaveBeenCalled();
  });

  it('rejects a bad body and an unknown connector', async () => {
    expect((await POST(...post('{'))).status).toBe(400);
    expect((await POST(...post({ settings: {}, extra: 1 }))).status).toBe(400);
    expect((await POST(...post({ yaml: '- a' }))).status).toBe(400);
    expect((await POST(...post({ settings: {} }, 'warehouse'))).status).toBe(404);
  });

  it('rate-limits each admin, not every admin', async () => {
    for (let i = 0; i < 10; i++) expect((await POST(...post({ settings: { enabled: false } }))).status).toBe(200);
    const limited = await POST(...post({ settings: { enabled: false } }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    freshAdmin();
    expect((await POST(...post({ settings: { enabled: false } }))).status).toBe(200);
  });

  it('gives up after 10 seconds', async () => {
    vi.useFakeTimers();
    health.mockImplementation(() => new Promise(() => {}));
    const pending = POST(...post({ settings: { apiKeyRef: 'secret:LINEAR' } }));
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await pending;
    expect(res.status).toBe(504);
    expect((await res.json()).error).toContain('10s');
  });
});
