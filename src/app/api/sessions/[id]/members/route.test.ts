import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { queries } from '@/test-utils/query-recorder';

/**
 * POST /api/sessions/[id]/members by email follows resolveInvitee's
 * rule, the same as workflow invites. Multi-tenant, anyone can
 * create an org and a chat, so another org's chat reaches only its
 * existing members: no profile is created, and "no account" and "not a member"
 * get one answer after the same work. The deployment's org, and single-tenant,
 * invite an address the sign-in policy admits through ensureProfile. The DB is
 * the query recorder.
 */

const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const OWNER_ID = '66666666-6666-4666-8666-666666666666';
const TARGET_ID = '77777777-7777-4777-8777-777777777777';

vi.mock('@/lib/db', async () => ({ db: (await import('@/test-utils/query-recorder')).recordingDb }));
const recordUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
const insertUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent, insertUserAuditEvent }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => ({ id: OWNER_ID, email: 'owner@acme.com' })) }));
const org = vi.hoisted(() => ({ id: '' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => org.id }));
// The grant's transaction and profile lock are tested against Postgres (src/lib/orgs/invitee-grant.db.test.ts).
vi.mock('@/lib/orgs/invitee', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/invitee')>()),
  withLiveInvitee: async (_id: string, grant: (tx: unknown) => Promise<unknown>) => grant((await import('@/lib/db')).db),
}));
vi.mock('@/lib/sessions/access', () => ({
  getSessionAccess: vi.fn(async () => ({ canView: true, role: 'owner', editAccess: 'private' })),
}));
const getAuthSettings = vi.hoisted(() => vi.fn(async (_orgId: string) => ({ allowedEmailDomains: ['acme.com'], allowedEmails: [] })));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings, getAllowedEmailDomains: async () => ['acme.com'] }));
const ensureProfile = vi.hoisted(() => vi.fn(async (_: { email: string }) => ({ id: TARGET_ID })));
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile }));

const { POST, DELETE, PATCH } = await import('./route');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');

/**
 * The status, body, queries and writes of an invite of `to` (an email, or an
 * email with a role), with the email masked out of the params. `rows` are the
 * queries' results, in order.
 */
async function invite(to: string | { email: string; role: string }, ...rows: unknown[][]) {
  const body = typeof to === 'string' ? { email: to } : to;
  queries.reset();
  queries.queue(...rows);
  getAuthSettings.mockClear();
  const res = await POST(
    new NextRequest(`http://localhost/api/sessions/${SESSION_ID}/members`, { method: 'POST', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: SESSION_ID }) },
  );
  const ran = queries.recorded.map((q) => ({ shape: q.shape, params: q.params.map((p) => (p === body.email ? '<email>' : p)) }));
  return {
    answer: [res.status, await res.json()],
    queries: ran,
    writes: ran.map((q) => q.shape.split('.')[0]).filter((s) => !s.startsWith('select(')),
    policyReads: getAuthSettings.mock.calls.length,
  };
}

beforeEach(() => {
  queries.reset();
  recordUserAuditEvent.mockClear();
  insertUserAuditEvent.mockClear();
  ensureProfile.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/sessions/[id]/members by email, multi-tenant', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'true');
    org.id = OTHER_ORG;
  });

  it("another org: adds a member of the session's org, without creating a profile", async () => {
    // The membership lookup, no existing session member, the insert.
    const { answer, queries: ran, writes } = await invite({ email: 'Teammate@Gmail.com', role: 'editor' }, [{ id: TARGET_ID }], [], [{ id: 'm1' }]);
    expect(answer[0]).toBe(201);
    expect(ran.map((q) => q.shape.split('(')[0])).toEqual(['select', 'select', 'insert']);
    expect(writes).toEqual(['insert(session_members)']);
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it('another org: "no account" and "not a member" get one answer after the same single query, and write nothing', async () => {
    // Neither matches a membership of the session's org.
    const noAccount = await invite('nobody@gmail.com');
    const elsewhere = await invite('elsewhere@gmail.com');

    expect(noAccount.answer).toEqual([404, { error: 'No one in this organization has that email' }]);
    expect(noAccount.queries).toHaveLength(1);
    expect(noAccount.queries[0].shape).toContain('from(org_memberships).innerJoin(profiles');
    expect(elsewhere).toEqual(noAccount);
    expect(ensureProfile).not.toHaveBeenCalled();
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
  });

  it("another org: refuses a re-invite of someone with a member row who isn't in the org, leaving the row alone", async () => {
    // No membership of the session's org; the member row (e.g. from before
    // this rule) is never read.
    const { answer, queries: ran } = await invite({ email: 'outsider@example.com', role: 'editor' }, [], [{ id: 'm1', role: 'viewer' }]);
    expect(answer[0]).toBe(404);
    expect(ran).toHaveLength(1);
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
  });

  // This used to be members-only: the deployment's
  // org pre-creates a profile for an address its sign-in policy admits.
  it("the deployment's org: pre-creates a profile for an address its sign-in policy admits", async () => {
    org.id = SINGLE_ORG_ID;
    const { answer, writes } = await invite('New@Acme.com', [], [{ id: 'm1' }]);
    expect(answer[0]).toBe(201);
    expect(writes).toEqual(['insert(session_members)']);
    expect(ensureProfile).toHaveBeenCalledWith({ email: 'new@acme.com' });
  });

  it("the deployment's org: refuses any other address on the policy alone", async () => {
    org.id = SINGLE_ORG_ID;
    const refused = await invite({ email: 'outsider@example.com', role: 'editor' });
    expect(refused.answer).toEqual([404, { error: 'No one in this organization has that email' }]);
    expect(refused.queries).toEqual([]);
    expect(refused.policyReads).toBe(1);
    expect(ensureProfile).not.toHaveBeenCalled();
  });
});

describe("a paper's session", () => {
  beforeEach(() => {
    org.id = SINGLE_ORG_ID;
  });

  // The paper's own switch (PATCH /api/papers/[id]) grants paper edit and updates both rows.
  it('refuses sharing with everyone, writing nothing', async () => {
    // No dashboard has the session; a paper does.
    queries.queue([], [{ id: 'p1' }]);
    const res = await POST(
      new NextRequest(`http://localhost/api/sessions/${SESSION_ID}/members`, { method: 'POST', body: JSON.stringify({ everyone: true }) }),
      { params: Promise.resolve({ id: SESSION_ID }) },
    );
    expect([res.status, await res.json()]).toEqual([409, { error: 'This chat belongs to a paper — share it from the paper instead' }]);
    expect(queries.recorded.map((q) => q.shape.split('.')[0])).toEqual(['select({id})', 'select({id})']);
    expect(queries.recorded[1].shape).toContain('from(papers)');
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('refuses revoking it, writing nothing', async () => {
    queries.queue([], [{ id: 'p1' }]);
    const res = await DELETE(
      new NextRequest(`http://localhost/api/sessions/${SESSION_ID}/members?everyone=1`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: SESSION_ID }) },
    );
    expect(res.status).toBe(409);
    expect(queries.recorded.every((q) => q.shape.startsWith('select('))).toBe(true);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });
});

describe('POST /api/sessions/[id]/members by email, single-tenant', () => {
  beforeEach(() => {
    vi.stubEnv('MULTI_TENANT', 'false');
    org.id = SINGLE_ORG_ID;
  });

  // This used to take "any address": the sign-in policy
  // is checked first, as workflow invites do.
  it('invites an address its sign-in policy admits, created if needed', async () => {
    const { answer, writes } = await invite({ email: 'teammate@acme.com', role: 'editor' }, [], [{ id: 'm1' }]);
    expect(answer[0]).toBe(201);
    expect(writes).toEqual(['insert(session_members)']);
    expect(ensureProfile).toHaveBeenCalledWith({ email: 'teammate@acme.com' });
  });

  it('refuses an off-domain address with 400, creating no profile or member', async () => {
    const refused = await invite('anyone@gmail.com');
    expect(refused.answer).toEqual([400, { error: 'Only @acme.com email addresses are allowed' }]);
    expect(refused.queries).toEqual([]);
    expect(ensureProfile).not.toHaveBeenCalled();
  });
});

// A grant made while acting as someone would outlive the impersonation: the admin could invite themselves.
describe('acting as another user', () => {
  const asOwner = (actingAs: object) =>
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({ id: OWNER_ID, email: 'owner@acme.com', ...actingAs } as Awaited<ReturnType<typeof getAuthenticatedUser>>);
  const call = (handler: (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>, method: string, body?: unknown, query = '') =>
    handler(
      new NextRequest(`http://localhost/api/sessions/${SESSION_ID}/members${query}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }),
      { params: Promise.resolve({ id: SESSION_ID }) },
    );

  beforeEach(() => {
    org.id = SINGLE_ORG_ID;
  });

  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('POST refuses inviting anyone, or everyone, for %j before any query', async (actingAs) => {
    for (const body of [{ email: 'teammate@acme.com', role: 'editor' }, { email: 'teammate@acme.com', role: 'viewer' }, { everyone: true }]) {
      asOwner(actingAs);
      queries.reset();
      const res = await call(POST, 'POST', body);
      expect([res.status, await res.json()]).toEqual([403, { error: 'Members cannot be invited while acting as another user' }]);
      expect(queries.recorded).toEqual([]);
    }
    expect(ensureProfile).not.toHaveBeenCalled();
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('PATCH refuses making a member an editor for %j, writing nothing', async (actingAs) => {
    asOwner(actingAs);
    const res = await call(PATCH, 'PATCH', { userId: TARGET_ID, role: 'editor' });
    expect([res.status, await res.json()]).toEqual([403, { error: 'Members cannot be made editors while acting as another user' }]);
    expect(queries.recorded).toEqual([]);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('PATCH still lets an acting-as owner make a member a viewer', async () => {
    asOwner({ isImpersonating: true });
    queries.queue([{ role: 'editor', invitedBy: OWNER_ID }], [{ id: 'm1', role: 'viewer' }]);
    const res = await call(PATCH, 'PATCH', { userId: TARGET_ID, role: 'viewer' });
    expect(res.status).toBe(200);
    expect(queries.recorded.map((q) => q.shape.split('(')[0])).toEqual(['select', 'update']);
  });

  it('DELETE still lets an acting-as owner remove a member', async () => {
    asOwner({ isImpersonating: true });
    queries.queue([{ role: 'editor' }], [{ id: 'm1' }]);
    const res = await call(DELETE, 'DELETE', undefined, `?userId=${TARGET_ID}`);
    expect(res.status).toBe(200);
    expect(queries.recorded.map((q) => q.shape.split('(')[0])).toEqual(['select', 'delete']);
  });

  it('the real owner still makes a member an editor', async () => {
    queries.queue([{ role: 'viewer', invitedBy: OWNER_ID }], [{ id: 'm1', role: 'editor' }]);
    const res = await call(PATCH, 'PATCH', { userId: TARGET_ID, role: 'editor' });
    expect(res.status).toBe(200);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'session.member_role_change', metadata: { memberId: TARGET_ID, from: 'viewer', to: 'editor' } }));
  });
});
