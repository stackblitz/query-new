import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/** Starting and listing onboarding drafts: admin-only, needs a warehouse, one at a time. */

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/admin', () => ({ isAdmin: async (email: string) => email === 'admin@acme.com' }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async () => ({ id: 'p-1', email: 'admin@acme.com' })) }));
vi.mock('@/lib/auth/require-admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-admin')>();
  return { requireAdmin: vi.fn(actual.requireAdmin) };
});
vi.mock('@/lib/onboarding/run', () => ({ startOrgConfigDraft: vi.fn() }));
vi.mock('@/lib/onboarding/store', () => ({ listDrafts: vi.fn() }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ isWarehouseConfigured: vi.fn() }));
vi.mock('@/lib/org-config/store', () => ({ getLatestOrgConfigVersion: vi.fn() }));

const { GET, POST } = await import('./route');
const { auth } = await import('@/auth');
const { requireAdmin } = await import('@/lib/auth/require-admin');
const { startOrgConfigDraft } = await import('@/lib/onboarding/run');
const { listDrafts } = await import('@/lib/onboarding/store');
const { isWarehouseConfigured } = await import('@/lib/warehouse/adapters/snowflake/resolve');
const { getLatestOrgConfigVersion } = await import('@/lib/org-config/store');

const start = (body?: string) => POST(new Request('http://localhost/api/admin/onboarding/drafts', { method: 'POST', ...(body !== undefined && { body }) }));

function signIn(email: string | null) {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, authSessionId: 'sid-1' } : null);
}

beforeEach(() => {
  vi.clearAllMocks();
  signIn('admin@acme.com');
  vi.mocked(isWarehouseConfigured).mockResolvedValue(true);
  vi.mocked(startOrgConfigDraft).mockResolvedValue({ started: true, id: 'd-1' });
  vi.mocked(listDrafts).mockResolvedValue([]);
  vi.mocked(getLatestOrgConfigVersion).mockResolvedValue({ version: 4 } as never);
});

describe('admin onboarding drafts route', () => {
  it.each([
    ['GET', () => GET()],
    ['POST', () => start()],
  ])('%s returns 401 signed out and 403 for non-admins', async (_name, call) => {
    signIn(null);
    expect((await call()).status).toBe(401);
    signIn('user@acme.com');
    expect((await call()).status).toBe(403);
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
    expect(listDrafts).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', () => GET()],
    ['POST', () => start()],
  ])("%s returns the shared admin check's refusal", async (_name, call) => {
    vi.mocked(requireAdmin).mockResolvedValueOnce(NextResponse.json({ error: 'Forbidden' }, { status: 403 }));
    expect((await call()).status).toBe(403);
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
    expect(listDrafts).not.toHaveBeenCalled();
  });

  it('POST starts a draft as the signed-in admin and returns its id', async () => {
    const response = await start();
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ id: 'd-1' });
    expect(startOrgConfigDraft).toHaveBeenCalledWith({ email: 'admin@acme.com', profileId: 'p-1', orgId: SINGLE_ORG_ID }, 'onboarding');
  });

  it('POST starts a refresh draft when asked', async () => {
    const response = await start(JSON.stringify({ kind: 'refresh' }));
    expect(response.status).toBe(202);
    expect(startOrgConfigDraft).toHaveBeenCalledWith({ email: 'admin@acme.com', profileId: 'p-1', orgId: SINGLE_ORG_ID }, 'refresh');
  });

  it('POST refuses a refresh when nothing is saved yet', async () => {
    vi.mocked(getLatestOrgConfigVersion).mockResolvedValue(null);
    const response = await start(JSON.stringify({ kind: 'refresh' }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('Nothing is saved yet to refresh. Draft the first org config instead.');
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
  });

  it.each([
    ['not JSON', '{', 'Body must be JSON'],
    ['an unknown kind', JSON.stringify({ kind: 'full' }), 'Invalid request body'],
    ['an unknown key', JSON.stringify({ kind: 'refresh', force: true }), 'Invalid request body'],
  ])('POST refuses a body that is %s', async (_name, body, error) => {
    const response = await start(body);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(error);
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
  });

  it('POST refuses while a draft is running, naming it', async () => {
    vi.mocked(startOrgConfigDraft).mockResolvedValue({ started: false, runningId: 'd-0' });
    const response = await start();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'A draft is already running.', id: 'd-0' });
  });

  it('POST refuses without a warehouse', async () => {
    vi.mocked(isWarehouseConfigured).mockResolvedValue(false);
    const response = await start();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/No warehouse is configured. Set one up in Settings → Databases first/);
    expect(startOrgConfigDraft).not.toHaveBeenCalled();
  });

  it('GET lists the latest drafts', async () => {
    const drafts = [{ id: 'd-1', status: 'ready', createdBy: 'admin@acme.com' }];
    vi.mocked(listDrafts).mockResolvedValue(drafts as never);
    expect(await (await GET()).json()).toEqual({ drafts });
  });
});
