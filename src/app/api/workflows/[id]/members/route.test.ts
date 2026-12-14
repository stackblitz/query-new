import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * POST /api/workflows/[id]/members: who an invite reaches is resolveInvitee's
 * rule, shared with chat invites (tested in src/lib/orgs/invitee.test.ts),
 * the single-tenant domain rule included. The DB is mocked, and so
 * is the caller's role: who may invite is getWorkflowRole's rule, tested with
 * PATCH's in src/lib/workflow-app/visibility-routes.test.ts.
 */

const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const WORKFLOW_ID = '55555555-5555-4555-8555-555555555555';
const OWNER_ID = '66666666-6666-4666-8666-666666666666';
const TARGET_ID = '77777777-7777-4777-8777-777777777777';

const state = vi.hoisted(() => ({ orgId: '' }));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ id: 'm1' }] }) }) }),
  },
}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent: vi.fn(async () => {}), insertUserAuditEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: OWNER_ID, email: 'owner@acme.com' })) }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => state.orgId }));
const getWorkflowRole = vi.hoisted(() => vi.fn(async (_workflowId: string, _userId: string, _orgId: string): Promise<string | null> => 'owner'));
vi.mock('@/lib/agent/tools/workflow-app', () => ({ getWorkflowRole }));
const resolveInvitee = vi.hoisted(() => vi.fn(async (_email: string, _orgId: string): Promise<{ id: string } | { refused: string } | null> => null));
// The grant's transaction and profile lock are tested against Postgres (src/lib/orgs/invitee-grant.db.test.ts).
vi.mock('@/lib/orgs/invitee', () => ({
  resolveInvitee,
  withLiveInvitee: async (_id: string, grant: (tx: unknown) => Promise<unknown>) => grant((await import('@/lib/db')).db),
}));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => ({ allowedEmailDomains: ['acme.com'], allowedEmails: [] }) }));
const ensureProfile = vi.hoisted(() => vi.fn(async (_: { email: string }) => ({ id: TARGET_ID })));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile }));

const { POST } = await import('./route');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');

const post = (email: string) =>
  POST(new NextRequest(`http://localhost/api/workflows/${WORKFLOW_ID}/members`, { method: 'POST', body: JSON.stringify({ email }) }), {
    params: Promise.resolve({ id: WORKFLOW_ID }),
  });

beforeEach(() => {
  getWorkflowRole.mockClear();
  resolveInvitee.mockReset().mockResolvedValue({ id: TARGET_ID });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/workflows/[id]/members', () => {
  it("multi-tenant, adds whoever resolveInvitee resolves, whatever their domain", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    for (const orgId of [OTHER_ORG, SINGLE_ORG_ID]) {
      state.orgId = orgId;
      expect((await post(' Teammate@Gmail.com ')).status).toBe(201);
      expect(getWorkflowRole).toHaveBeenLastCalledWith(WORKFLOW_ID, OWNER_ID, orgId);
      expect(resolveInvitee).toHaveBeenLastCalledWith('teammate@gmail.com', orgId);
    }
  });

  it('multi-tenant, refuses an address resolveInvitee does not resolve', async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    state.orgId = OTHER_ORG;
    resolveInvitee.mockResolvedValue(null);
    const res = await post('teammate@gmail.com');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only members of this organization can be invited' });
  });

  it("single-tenant, the real resolveInvitee's domain rule: off-domain 400 with no profile, on-domain added", async () => {
    state.orgId = SINGLE_ORG_ID;
    const actual = await vi.importActual<typeof import('@/lib/orgs/invitee')>('@/lib/orgs/invitee');
    resolveInvitee.mockImplementation(actual.resolveInvitee);
    ensureProfile.mockClear();
    const res = await post('x@gmail.com');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only @acme.com email addresses are allowed' });
    expect(ensureProfile).not.toHaveBeenCalled();
    expect((await post('teammate@acme.com')).status).toBe(201);
    expect(ensureProfile).toHaveBeenCalledWith({ email: 'teammate@acme.com' });
  });

  it("refuses inviting yourself", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    state.orgId = OTHER_ORG;
    resolveInvitee.mockResolvedValue({ id: OWNER_ID });
    expect((await post('owner@acme.com')).status).toBe(400);
  });
});

// A grant made while acting as someone would outlive the impersonation: the admin could invite themselves.
describe('POST /api/workflows/[id]/members acting as another user', () => {
  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('refuses the invite for %j before any lookup', async (actingAs) => {
    state.orgId = SINGLE_ORG_ID;
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({ id: OWNER_ID, email: 'owner@acme.com', ...actingAs } as Awaited<ReturnType<typeof getAuthenticatedUser>>);
    const res = await post('teammate@acme.com');
    expect([res.status, await res.json()]).toEqual([403, { error: 'Apps cannot be shared while acting as another user' }]);
    expect(getWorkflowRole).not.toHaveBeenCalled();
    expect(resolveInvitee).not.toHaveBeenCalled();
  });
});
