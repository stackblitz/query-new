import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The server-side gate of every Settings → Admin page, and the pages themselves (with the admin pages outside the area). */

const { SINGLE_ORG_ID } = vi.hoisted(() => ({ SINGLE_ORG_ID: '00000000-0000-0000-0000-000000000001' }));
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: async ({ email }: { email: string }) => ({ id: 'p-1', email }) }));

// Whether a session has signed out (revoked_tokens) is the DB's.
vi.mock('@/lib/auth/revoked-tokens', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/revoked-tokens')>()),
  sessionSignedOut: vi.fn(async (_sid: string) => false),
}));
const access = vi.hoisted(() => new Map<string, { role: 'owner' | 'admin' | 'member'; disabled: boolean }>());
vi.mock('@/lib/admin', () => ({
  getOrgAccess: async (email: string, orgId: string) => (orgId === SINGLE_ORG_ID ? (access.get(email) ?? null) : null),
  isAdminRole: (role: string) => role === 'owner' || role === 'admin',
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
// An owner-only entry, so the minRole check has something to refuse.
vi.mock('./nav', async (importOriginal) => {
  const nav = await importOriginal<typeof import('./nav')>();
  const ADMIN_NAV = [...nav.ADMIN_NAV, { href: '/settings/admin/owner-only', label: 'Owner only', minRole: 'owner' as const }];
  return { ...nav, ADMIN_NAV, adminNavFor: (role: Parameters<typeof nav.hasAdminRole>[0]) => ADMIN_NAV.filter((i) => nav.hasAdminRole(role, i.minRole)) };
});

const { requireAdminPage } = await import('./access');
const { auth } = await import('@/auth');
const { sessionSignedOut } = await import('@/lib/auth/revoked-tokens');

function signIn(email: string | null, authSessionId = 'sid-1') {
  vi.mocked(auth as unknown as () => Promise<unknown>).mockResolvedValue(email ? { user: { email }, ...(authSessionId && { authSessionId }) } : null);
}

beforeEach(() => {
  vi.mocked(sessionSignedOut).mockReset().mockResolvedValue(false);
  access.clear();
  access.set('owner@acme.com', { role: 'owner', disabled: false });
  access.set('admin@acme.com', { role: 'admin', disabled: false });
  access.set('member@acme.com', { role: 'member', disabled: false });
  access.set('gone@acme.com', { role: 'admin', disabled: true });
});

describe('requireAdminPage', () => {
  it('sends the signed-out to /login', async () => {
    signIn(null);
    await expect(requireAdminPage()).rejects.toThrow('REDIRECT /login');
  });

  it("sends a copy of a signed-out admin's cookie to /login, and one whose sign-out can't be checked", async () => {
    signIn('owner@acme.com', 'sid-1');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(sessionSignedOut).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    await expect(requireAdminPage('/settings/admin/company')).rejects.toThrow('REDIRECT /login');
    expect(sessionSignedOut).toHaveBeenLastCalledWith('sid-1');
    log.mockRestore();

    vi.mocked(sessionSignedOut).mockResolvedValueOnce(true);
    await expect(requireAdminPage('/settings/admin/company')).rejects.toThrow('REDIRECT /login');

    expect(await requireAdminPage('/settings/admin/company')).toMatchObject({ email: 'owner@acme.com', role: 'owner' });
  });

  it.each(['member@acme.com', 'gone@acme.com', 'new@acme.com'])('sends %s back to /settings', async (email) => {
    signIn(email);
    await expect(requireAdminPage()).rejects.toThrow('REDIRECT /settings');
    await expect(requireAdminPage('/settings/admin/company')).rejects.toThrow('REDIRECT /settings');
  });

  it('lets admins and owners in, with their role', async () => {
    signIn('admin@acme.com');
    expect(await requireAdminPage('/settings/admin/company')).toEqual({ email: 'admin@acme.com', orgId: SINGLE_ORG_ID, role: 'admin' });
    signIn('owner@acme.com');
    expect(await requireAdminPage('/settings/admin/owner-only')).toEqual({ email: 'owner@acme.com', orgId: SINGLE_ORG_ID, role: 'owner' });
  });

  it("sends an admin below a page's minRole to the area's start", async () => {
    signIn('admin@acme.com');
    await expect(requireAdminPage('/settings/admin/owner-only')).rejects.toThrow('REDIRECT /settings/admin');
  });

  it('refuses a page missing from the nav registry', async () => {
    signIn('owner@acme.com');
    await expect(requireAdminPage('/settings/admin/nope')).rejects.toThrow('not in ADMIN_NAV');
  });
});

describe('admin pages', () => {
  const pages = {
    layout: () => import('./layout').then((m) => m.default({ children: null })),
    index: () => import('./page').then((m) => m.default()),
    company: () => import('./company/page').then((m) => m.default()),
    users: () => import('./users/page').then((m) => m.default()),
    secrets: () => import('./secrets/page').then((m) => m.default()),
    email: () => import('./email/page').then((m) => m.default()),
    connectors: () => import('./connectors/page').then((m) => m.default()),
    branding: () => import('./branding/page').then((m) => m.default()),
    llm: () => import('./llm/page').then((m) => m.default()),
    history: () => import('./history/page').then((m) => m.default()),
    onboarding: () => import('../onboarding/page').then((m) => m.default()),
    usage: () => import('@/app/usage/page').then((m) => m.default()),
    reliability: () => import('@/app/usage/reliability/page').then((m) => m.default({ searchParams: Promise.resolve({}) })),
  };
  // They query the usage tables once past the gate.
  const READS_DB = new Set(['usage', 'reliability']);

  // The first import of a page compiles its module graph, which takes seconds under a full parallel run.
  const COLD_IMPORT_MS = 20_000;

  it.each(Object.entries(pages))('%s is closed to members', async (_name, render) => {
    signIn('member@acme.com');
    await expect(render()).rejects.toThrow('REDIRECT /settings');
  }, COLD_IMPORT_MS);

  it.each(Object.entries(pages).filter(([name]) => name !== 'index' && !READS_DB.has(name)))('%s renders for admins', async (_name, render) => {
    signIn('admin@acme.com');
    await expect(render()).resolves.toBeTruthy();
  }, COLD_IMPORT_MS);

  it("the area's start opens the first page the viewer may open", async () => {
    signIn('admin@acme.com');
    await expect(pages.index()).rejects.toThrow('REDIRECT /settings/admin/company');
  });
});
