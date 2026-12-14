import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * GET /api/runs and GET /api/runs/[runId] answer the run's own user with its
 * rows, except who impersonated them (runs.acting_user_id): that is
 * for the audit log, not for the person acted as.
 */

const USER = { id: 'u-member', email: 'member@acme.com' };
const ORG = '00000000-0000-4000-8000-00000000000c';
const ROW = { id: 'run-1', orgId: ORG, sessionId: 's-1', userId: USER.id, actingUserId: 'u-admin', status: 'completed', surface: 'chat' };

const rows = vi.hoisted(() => ({ current: [] as Record<string, unknown>[] }));
vi.mock('@/lib/db', () => ({ db: { select: () => ({ from: () => ({ where: async () => rows.current }) }) } }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => USER) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG) }));

const list = await import('./route');
const one = await import('./[runId]/route');

beforeEach(() => {
  rows.current = [{ ...ROW }];
});

describe('the runs API', () => {
  it("lists a session's runs without who impersonated their user", async () => {
    const res = await list.GET(new NextRequest('http://localhost/api/runs?sessionId=s-1'));
    const { actingUserId: _actingUserId, ...shown } = ROW;
    expect(await res.json()).toEqual([shown]);
  });

  it('answers one run without who impersonated its user', async () => {
    const res = await one.GET(new NextRequest('http://localhost/api/runs/run-1'), { params: Promise.resolve({ runId: 'run-1' }) });
    const body = await res.json();
    expect(body).not.toHaveProperty('actingUserId');
    expect(body).toMatchObject({ id: 'run-1', userId: USER.id, status: 'completed' });
  });
});
