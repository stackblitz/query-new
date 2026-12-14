import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentOrg } from '@/lib/db/org-context';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

// The platform console's API: POST .../status and
// GET/PUT .../limits. The real platform-admin gate runs on a mocked session;
// the data layer is mocked (the RLS suite runs it on Postgres).

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ADMIN = 'ops@example.com';
const OWNER = 'owner@acme.com';

const auth = vi.hoisted(() => vi.fn(async (): Promise<{ user?: { email?: string }; authSessionId?: string } | null> => null));
// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth }));
// An org owner or admin everywhere: none of it makes them a platform admin.
vi.mock('@/lib/admin', () => ({
  isAdmin: vi.fn(async () => true),
  getOrgAccess: vi.fn(async () => ({ role: 'owner', disabled: false })),
  isAdminRole: () => true,
}));
const setOrgStatus = vi.hoisted(() => vi.fn(async (): Promise<string> => 'changed'));
const getPlatformOrg = vi.hoisted(() => vi.fn(async (id: string) => ({ id, name: 'Acme', status: 'active' })));
vi.mock('@/lib/platform/orgs', () => ({ setOrgStatus, getPlatformOrg }));
const setPlatformLimitOverrides = vi.hoisted(() => vi.fn(async (_orgId: string, limits: Record<string, number>) => ({ before: {}, after: limits })));
const readStoredOverrides = vi.hoisted(() => vi.fn(async () => ({ maxRunsPerHour: 10 })));
const readPlatformLimitOverrides = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('@/lib/platform/limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/limits')>()),
  setPlatformLimitOverrides,
  readStoredOverrides,
  readPlatformLimitOverrides,
}));
const readLimitsSection = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<Record<string, number>> => ({ maxConcurrentRuns: 2 })));
vi.mock('@/lib/agent/org-run-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/org-run-limits')>()),
  readLimitsSection,
}));

const status = await import('./status/route');
const limits = await import('./limits/route');
const { LIMIT_KEYS } = await import('@/lib/platform/limits');

const params = (id = ORG) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: unknown) =>
  new Request(`http://localhost/api/platform/orgs/${ORG}/x`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  auth.mockReset().mockResolvedValue({ user: { email: ADMIN }, authSessionId: 'sid-1' });
  setOrgStatus.mockClear().mockResolvedValue('changed');
  setPlatformLimitOverrides.mockClear();
  getPlatformOrg.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('authorization', () => {
  const calls = () => [
    status.POST(request('POST', { status: 'suspended' }), params()),
    limits.GET(request('GET'), params()),
    limits.PUT(request('PUT', { limits: { maxConcurrentRuns: 3 } }), params()),
  ];

  it('answers 404 signed out, without touching anything', async () => {
    auth.mockResolvedValue(null);
    for (const res of await Promise.all(calls())) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not found' });
    }
    expect(setOrgStatus).not.toHaveBeenCalled();
    expect(setPlatformLimitOverrides).not.toHaveBeenCalled();
    expect(getPlatformOrg).not.toHaveBeenCalled();
  });

  it("answers 404 to an org owner who isn't a platform admin", async () => {
    auth.mockResolvedValue({ user: { email: OWNER }, authSessionId: 'sid-1' });
    for (const res of await Promise.all(calls())) expect(res.status).toBe(404);
    expect(setOrgStatus).not.toHaveBeenCalled();
    expect(setPlatformLimitOverrides).not.toHaveBeenCalled();
  });

  it('answers 404 to everyone with no PLATFORM_ADMIN_EMAILS', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    for (const res of await Promise.all(calls())) expect(res.status).toBe(404);
  });

  it('admits the admin whatever the case or spacing in the env and the session', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', ' OPS@Example.com ,root@example.com');
    auth.mockResolvedValue({ user: { email: '  Ops@example.COM' }, authSessionId: 'sid-1' });
    for (const res of await Promise.all(calls())) expect(res.status).toBe(200);
    expect(setOrgStatus).toHaveBeenCalledWith(ORG, 'suspended', ADMIN, null);
  });
});

describe('POST /api/platform/orgs/[id]/status', () => {
  it('suspends with the reason, as the admin', async () => {
    const res = await status.POST(request('POST', { status: 'suspended', reason: '  abuse report 42 ' }), params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'suspended', changed: true });
    expect(setOrgStatus).toHaveBeenCalledWith(ORG, 'suspended', ADMIN, 'abuse report 42');
  });

  it('reactivates, and says when nothing changed', async () => {
    setOrgStatus.mockResolvedValue('unchanged');
    const res = await status.POST(request('POST', { status: 'active' }), params());
    expect(await res.json()).toEqual({ status: 'active', changed: false });
    expect(setOrgStatus).toHaveBeenCalledWith(ORG, 'active', ADMIN, null);
  });

  it("refuses the deployment's own org, saying why (its id isn't an RFC uuid)", async () => {
    setOrgStatus.mockResolvedValue('deployment');
    const res = await status.POST(request('POST', { status: 'suspended' }), params(SINGLE_ORG_ID));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "The deployment's own organization can't be suspended or reactivated here" });
    expect(setOrgStatus).toHaveBeenCalledWith(SINGLE_ORG_ID, 'suspended', ADMIN, null);
  });

  it('answers 404 for an unknown org', async () => {
    setOrgStatus.mockResolvedValue('not-found');
    expect((await status.POST(request('POST', { status: 'suspended' }), params())).status).toBe(404);
  });

  it('refuses a deleted org with a 409 that points at restore', async () => {
    setOrgStatus.mockResolvedValue('deleted');
    for (const target of ['active', 'suspended']) {
      const res = await status.POST(request('POST', { status: target }), params());
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(
        `This organization is deleted. Restore it first (POST /api/platform/orgs/${ORG}/restore, within 30 days of its deletion), then suspend or reactivate it.`,
      );
    }
  });

  it('validates the id and the body', async () => {
    expect((await status.POST(request('POST', { status: 'suspended' }), params('nope'))).status).toBe(400);
    for (const body of [{ status: 'deleted' }, { status: 'suspended', extra: 1 }, { status: 'suspended', reason: 'x'.repeat(501) }, 'not json', null]) {
      expect((await status.POST(request('POST', body), params())).status).toBe(400);
    }
    expect(setOrgStatus).not.toHaveBeenCalled();
  });
});

describe('/api/platform/orgs/[id]/limits', () => {
  it("GET shows the org's own setting, the overrides read fresh (not the checks' cache), and what applies", async () => {
    const res = await limits.GET(request('GET'), params());
    expect(res.status).toBe(200);
    expect(readStoredOverrides).toHaveBeenCalledWith(ORG);
    expect(readPlatformLimitOverrides).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      own: { maxConcurrentRuns: 2 },
      overrides: { maxRunsPerHour: 10 },
      effective: {
        maxConcurrentRuns: 2,
        maxRunsPerHour: 10,
        dailyLlmTokens: 50_000_000,
        monthlyLlmTokens: null,
        warehouseQueriesPerHour: 1_000,
        warehouseQuerySecondsPerDay: 14_400,
        warehouseQuerySecondsPerMonth: null,
      },
    });
  });

  it("reads the org's own limits in that org's scope (no request binds one)", async () => {
    const scopes: unknown[] = [];
    readLimitsSection.mockImplementationOnce(async () => {
      scopes.push(currentOrg());
      return {};
    });
    expect((await limits.GET(request('GET'), params())).status).toBe(200);
    expect(scopes).toEqual([{ orgId: ORG }]);
  });

  it("GET and PUT work for the deployment's own org, whose id isn't an RFC uuid", async () => {
    const get = await limits.GET(request('GET'), params(SINGLE_ORG_ID));
    expect(get.status).toBe(200);
    expect(getPlatformOrg).toHaveBeenCalledWith(SINGLE_ORG_ID);
    const put = await limits.PUT(request('PUT', { limits: { maxConcurrentRuns: 3 } }), params(SINGLE_ORG_ID));
    expect(put.status).toBe(200);
    expect(setPlatformLimitOverrides).toHaveBeenCalledWith(SINGLE_ORG_ID, { maxConcurrentRuns: 3 }, ADMIN);
  });

  it('applies an override for every key it accepts (a new org.yaml limit needs wiring into mergeLimits)', async () => {
    readLimitsSection.mockResolvedValueOnce({});
    readStoredOverrides.mockResolvedValueOnce(Object.fromEntries(LIMIT_KEYS.map((key) => [key, 1])) as never);
    const { effective } = await (await limits.GET(request('GET'), params())).json();
    expect(Object.fromEntries(LIMIT_KEYS.map((key) => [key, effective[key]]))).toEqual(Object.fromEntries(LIMIT_KEYS.map((key) => [key, 1])));
  });

  it('PUT replaces the overrides, as the admin', async () => {
    const res = await limits.PUT(request('PUT', { limits: { maxConcurrentRuns: 20, warehouseQueriesPerHour: 5000 } }), params());
    expect(res.status).toBe(200);
    expect(setPlatformLimitOverrides).toHaveBeenCalledWith(ORG, { maxConcurrentRuns: 20, warehouseQueriesPerHour: 5000 }, ADMIN);
  });

  it('PUT refuses anything but positive whole numbers for known keys', async () => {
    for (const body of [
      { limits: { maxConcurrentRuns: 0 } },
      { limits: { maxConcurrentRuns: 1.5 } },
      { limits: { maxConcurrentRuns: '5' } },
      { limits: { notALimit: 5 } },
      { limits: {}, extra: true },
      {},
    ]) {
      expect((await limits.PUT(request('PUT', body), params())).status).toBe(400);
    }
    expect(setPlatformLimitOverrides).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown org and 400 for a bad id', async () => {
    getPlatformOrg.mockResolvedValueOnce(null as never);
    expect((await limits.PUT(request('PUT', { limits: {} }), params())).status).toBe(404);
    expect((await limits.GET(request('GET'), params('nope'))).status).toBe(400);
  });
});
