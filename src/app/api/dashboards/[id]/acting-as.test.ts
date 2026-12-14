import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  user: null as { id: string; email: string; isImpersonating?: boolean; realEmail?: string; realUserId?: string; actingOrgId?: string; supportSessionId?: string } | null,
  orgId: 'org-b',
  dashboard: {} as Record<string, unknown>,
  writes: [] as Record<string, unknown>[],
}));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => h.user) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => h.orgId), noOrgAsNull: vi.fn() }));
vi.mock('@/lib/db/org-context', () => ({
  runCrossOrg: (_reason: string, fn: () => unknown) => fn(),
  runWithOrg: (_orgId: string, fn: () => unknown) => fn(),
}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent: vi.fn() }));
vi.mock('@/lib/labels/queries', () => ({ getDashboardLabels: vi.fn(async () => []) }));
vi.mock('@/lib/db', async () => {
  const { getTableName } = await import('drizzle-orm');
  const tx = {
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: () => ({ returning: async () => {
      h.writes.push(values);
      Object.assign(h.dashboard, values);
      return [h.dashboard];
    } }) }) }),
  };
  return { db: {
    select: () => ({ from: (table: Parameters<typeof getTableName>[0]) => ({ where: async () => getTableName(table) === 'dashboard_certification_reviews'
      ? [{ id: 'review-1', status: 'passed', contentHash: 'current-hash', createdAt: new Date(0) }]
      : [h.dashboard] }) }),
    transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  } };
});
vi.mock('@/lib/dashboards/certification', () => ({
  computeCertificationContentHash: vi.fn(async () => 'current-hash'),
  latestCertificationReviewId: vi.fn(async () => 'review-1'),
  certificationStanding: vi.fn(async () => ({})),
  certifyDashboard: vi.fn(async () => {
    h.writes.push({ viewAccess: 'public' });
    h.dashboard.viewAccess = 'public';
    return { certifiedAt: new Date(0) };
  }),
}));

const { GET, PATCH } = await import('./route');
const { POST } = await import('./certify/confirm/route');
const params = { params: Promise.resolve({ id: 'd1' }) };
const support = { id: 'target-1', email: 'member@acme.test', isImpersonating: true, realEmail: 'staff@platform.test', realUserId: 'staff-1', actingOrgId: 'org-b', supportSessionId: 'sess-1' };
const actors = [support, { ...support, supportSessionId: undefined }, { ...support, isImpersonating: false }];

function request(body: unknown, method = 'PATCH') {
  return new NextRequest('http://localhost/api/dashboards/d1', { method, body: JSON.stringify(body) });
}

beforeEach(() => {
  h.user = support;
  h.orgId = 'org-b';
  h.writes.length = 0;
  h.dashboard = {
    id: 'd1', userId: 'target-1', orgId: 'org-b', sessionId: 's1', title: 'Private',
    viewAccess: 'private', editAccess: 'private', filterDefinitions: [], filterValues: {},
  };
});

describe('acting-as dashboard publication', () => {
  it.each(actors)('refuses public sharing for %j without leaving a grant', async (actor) => {
    h.user = actor;
    const res = await PATCH(request({ is_public: true }), params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Dashboards cannot be made public while acting as another user' });
    expect(h.writes).toEqual([]);
    expect(h.dashboard.viewAccess).toBe('private');

    h.user = null;
    expect((await GET(request({}), params)).status).toBe(403);
    h.user = { id: 'staff-1', email: 'staff@platform.test' };
    h.orgId = 'org-a';
    expect((await GET(request({}), params)).status).toBe(404);
  });

  it.each(actors)('refuses org-wide editing for %j without leaving a grant', async (actor) => {
    h.user = actor;
    const res = await PATCH(request({ org_can_edit: true }), params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Dashboards cannot be shared while acting as another user' });
    expect(h.writes).toEqual([]);
    expect(h.dashboard.editAccess).toBe('private');
  });

  it.each(actors)('refuses certification for %j even with a passing current review', async (actor) => {
    h.user = actor;
    const res = await POST(request({ reviewId: 'review-1' }, 'POST'), params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Dashboards cannot be certified while acting as another user' });
    expect(h.writes).toEqual([]);
  });

  it('still lets the real owner publish', async () => {
    h.user = { id: 'target-1', email: 'member@acme.test' };
    expect((await PATCH(request({ is_public: true }), params)).status).toBe(200);
    expect(h.dashboard.viewAccess).toBe('public');
  });

  it('still lets the real owner certify a passing current latest review', async () => {
    h.user = { id: 'target-1', email: 'member@acme.test' };
    expect((await POST(request({ reviewId: 'review-1' }, 'POST'), params)).status).toBe(200);
    expect(h.dashboard.viewAccess).toBe('public');
  });

  it('still lets the real owner share editing with the org', async () => {
    h.user = { id: 'target-1', email: 'member@acme.test' };
    expect((await PATCH(request({ org_can_edit: true }), params)).status).toBe(200);
    expect(h.dashboard.editAccess).toBe('org');
  });

  it('still allows acting-as unsharing org-wide editing', async () => {
    h.dashboard.editAccess = 'org';
    expect((await PATCH(request({ org_can_edit: false }), params)).status).toBe(200);
    expect(h.dashboard.editAccess).toBe('private');
  });

  it('still allows acting-as unpublishing and ordinary metadata edits', async () => {
    h.dashboard.viewAccess = 'public';
    expect((await PATCH(request({ is_public: false, description: 'Updated' }), params)).status).toBe(200);
    expect(h.dashboard).toMatchObject({ viewAccess: 'private', description: 'Updated' });
  });
});
