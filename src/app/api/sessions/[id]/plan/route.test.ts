import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SessionAccess } from '@/lib/sessions/access';
import type { SessionPlan } from '@/lib/plans/types';

/**
 * GET/PATCH /api/sessions/[id]/plan: anyone who may view the session reads the
 * plan, only its owner and editors change it, the user's org scopes it, and an
 * edit is steered into the editor's own running run. The store and steer are
 * mocked (their own tests cover them).
 */

let orgId = 'org-a';
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: 'u1', email: 'u1@example.com' })) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => orgId) }));
const getSessionAccess = vi.fn<() => Promise<SessionAccess | null>>();
vi.mock('@/lib/sessions/access', () => ({ getSessionAccess }));

const plan = (over: Partial<SessionPlan> = {}): SessionPlan => ({
  id: 'p1',
  sessionId: 's1',
  purpose: 'Why did ARR dip?',
  steps: [{ id: 's1', title: 'Find tables', status: 'pending' }],
  version: 2,
  updatedBy: 'agent',
  updatedAt: '2026-11-13T00:00:00.000Z',
  ...over,
});
const store = vi.hoisted(() => ({ getPlan: vi.fn(), editPlan: vi.fn() }));
vi.mock('@/lib/plans/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/plans/store')>()),
  ...store,
}));
const steerPlanRevision = vi.fn();
vi.mock('@/lib/plans/steer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/plans/steer')>()),
  steerPlanRevision,
}));
const notifyPlanChanged = vi.fn();
vi.mock('@/lib/plans/notify', () => ({ notifyPlanChanged }));
// The store module imports the DB; nothing here reaches it.
vi.mock('@/lib/db', () => ({ db: {}, getPool: () => ({}) }));

const { GET, PATCH } = await import('./route');
const { PlanConflictError } = await import('@/lib/plans/store');

const access = (over: Partial<SessionAccess>): SessionAccess => ({
  ownerId: 'owner',
  viewAccess: 'private',
  editAccess: 'private',
  title: 'T',
  role: null,
  canView: false,
  ...over,
});
const params = { params: Promise.resolve({ id: 's1' }) };
const get = () => GET(new NextRequest('http://localhost/api/sessions/s1/plan'), params);
const patch = (body: unknown) =>
  PATCH(
    new NextRequest('http://localhost/api/sessions/s1/plan', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params,
  );

beforeEach(() => {
  orgId = 'org-a';
  getSessionAccess.mockReset();
  store.getPlan.mockReset().mockResolvedValue(plan());
  store.editPlan.mockReset().mockResolvedValue({ before: plan(), after: plan({ version: 3, purpose: 'New' }) });
  steerPlanRevision.mockReset().mockResolvedValue(null);
  notifyPlanChanged.mockReset();
});

describe('GET /api/sessions/[id]/plan', () => {
  it('404s when the user may not view the session', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: false }));
    expect((await get()).status).toBe(404);
    expect(store.getPlan).not.toHaveBeenCalled();
  });

  it('404s for a session in another org: access is looked up in the user org', async () => {
    orgId = 'org-b';
    getSessionAccess.mockResolvedValue(null);
    expect((await get()).status).toBe(404);
    expect(getSessionAccess).toHaveBeenCalledWith('s1', 'u1', 'org-b');
  });

  it('gives a viewer the plan, read-only', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'viewer' }));
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ plan: plan(), canEdit: false });
    expect(store.getPlan).toHaveBeenCalledWith('s1', 'org-a');
  });

  it('tells an editor they may edit', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'editor' }));
    expect(await (await get()).json()).toMatchObject({ canEdit: true });
  });
});

describe('PATCH /api/sessions/[id]/plan', () => {
  it.each([
    ['a viewer', access({ canView: true, role: 'viewer' })],
    ['a non-member who may view', access({ canView: true, role: null })],
  ])('403s for %s', async (_name, a) => {
    getSessionAccess.mockResolvedValue(a);
    expect((await patch({ version: 2, purpose: 'New' })).status).toBe(403);
    expect(store.editPlan).not.toHaveBeenCalled();
  });

  it('404s for a session in another org', async () => {
    orgId = 'org-b';
    getSessionAccess.mockResolvedValue(null);
    expect((await patch({ version: 2, purpose: 'New' })).status).toBe(404);
    expect(store.editPlan).not.toHaveBeenCalled();
  });

  it('400s on invalid input', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'owner' }));
    expect((await patch({ version: 2 })).status).toBe(400);
    expect((await patch({ version: 2, steps: [] })).status).toBe(400);
    expect(store.editPlan).not.toHaveBeenCalled();
  });

  it('saves an editor change in their org, notifies watchers and steers it into their run', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'editor' }));
    steerPlanRevision.mockResolvedValue('steer-msg');
    const res = await patch({ version: 2, purpose: 'New' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ plan: { version: 3, purpose: 'New' }, steered: true });
    expect(store.editPlan).toHaveBeenCalledWith('s1', 'org-a', { version: 2, purpose: 'New' }, 'u1');
    expect(notifyPlanChanged).toHaveBeenCalledWith('s1');
    expect(steerPlanRevision).toHaveBeenCalledWith('s1', 'org-a', 'u1', null, expect.stringContaining('The user revised the plan: Purpose is now: New.'));
  });

  it('steers an impersonating admin edit as theirs, so only a run they started takes it', async () => {
    const { getAuthenticatedUser } = await import('@/lib/db/helpers');
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({ id: 'u1', email: 'u1@example.com', isImpersonating: true, realUserId: 'admin-1' } as never);
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'editor' }));
    await patch({ version: 2, purpose: 'New' });
    expect(steerPlanRevision).toHaveBeenCalledWith('s1', 'org-a', 'u1', 'admin-1', expect.any(String));
  });

  it('still saves when there is no run of theirs to steer', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'owner' }));
    expect(await (await patch({ version: 2, purpose: 'New' })).json()).toMatchObject({ steered: false });
  });

  it('409s with the current plan on a stale version', async () => {
    getSessionAccess.mockResolvedValue(access({ canView: true, role: 'owner' }));
    store.editPlan.mockRejectedValue(new PlanConflictError(plan({ version: 5 })));
    const res = await patch({ version: 2, purpose: 'New' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ plan: { version: 5 } });
    expect(steerPlanRevision).not.toHaveBeenCalled();
  });
});
