import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { SINGLE_ORG_ID } from '@/lib/db/schema';
import { queries } from '@/test-utils/query-recorder';

/**
 * POST/DELETE /api/decks/[id]/shares: profiles.email is stored normalised by
 * ensureProfile, so the target lookup must normalise the request email too.
 * The DB's selects go through the query recorder, so a test can compare the
 * queries two answers ran.
 */

const DECK_ID = '55555555-5555-4555-8555-555555555555';
const OWNER_ID = '66666666-6666-4666-8666-666666666666';
const TARGET_ID = '77777777-7777-4777-8777-777777777777';
const ORG_ID = '88888888-8888-4888-8888-888888888888';

// The upsert's returned rows: none when ON CONFLICT's setWhere (role changed) is false.
const upsert = vi.hoisted(() => ({ rows: [] as unknown[], config: null as null | { setWhere?: SQL } }));

vi.mock('@/lib/db', async () => ({
  db: {
    select: (await import('@/test-utils/query-recorder')).recordingDb.select,
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: (config: { setWhere?: SQL }) => ((upsert.config = config), { returning: async () => upsert.rows }),
      }),
    }),
    delete: () => ({ where: () => ({ returning: async () => [{ userId: TARGET_ID }] }) }),
  },
}));

const recordUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
const insertUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent, insertUserAuditEvent }));

vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: OWNER_ID, email: 'owner@example.com' })),
}));

const org = vi.hoisted(() => ({ id: '' }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => org.id }));
// The grant's transaction and profile lock are tested against Postgres (src/lib/orgs/invitee-grant.db.test.ts).
vi.mock('@/lib/orgs/invitee', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/invitee')>()),
  withLiveInvitee: async (_id: string, grant: (tx: unknown) => Promise<unknown>) => grant((await import('@/lib/db')).db),
}));
const getAuthSettings = vi.hoisted(() => vi.fn(async (_orgId: string) => ({ allowedEmailDomains: ['example.com'], allowedEmails: [] })));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings }));

vi.mock('@/lib/deck/access', () => ({
  resolveDeckAccess: vi.fn(async () => 'owner'),
  canManage: () => true,
}));

const { POST, DELETE } = await import('./route');
const { getAuthenticatedUser } = await import('@/lib/db/helpers');

function req(method: string, body: unknown) {
  return new NextRequest(`http://localhost/api/decks/${DECK_ID}/shares`, {
    method,
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ id: DECK_ID }) };

beforeEach(() => {
  queries.reset();
  recordUserAuditEvent.mockClear();
  insertUserAuditEvent.mockClear();
  getAuthSettings.mockClear();
  upsert.rows = [{ userId: TARGET_ID }];
  upsert.config = null;
  org.id = ORG_ID;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * The status, body and queries of a POST for `email`, with `email` masked out
 * of the params. `rows` are the queries' results, in order.
 */
async function postWork(email: string, ...rows: unknown[][]) {
  queries.reset();
  queries.queue(...rows);
  getAuthSettings.mockClear();
  const res = await POST(req('POST', { email, role: 'viewer' }), params);
  return {
    answer: [res.status, await res.json()],
    queries: queries.recorded.map((q) => ({ shape: q.shape, params: q.params.map((p) => (p === email ? '<email>' : p)) })),
    policyReads: getAuthSettings.mock.calls.length,
  };
}

describe('/api/decks/[id]/shares', () => {
  it('POST looks up a mixed-case email normalised', async () => {
    queries.queue([{ id: TARGET_ID }]);
    const res = await POST(req('POST', { email: ' Alice@Example.com ', role: 'viewer' }), params);
    expect(res.status).toBe(200);
    expect(queries.recorded[0].params).toEqual([ORG_ID, 'alice@example.com']);
    expect(insertUserAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: OWNER_ID }),
      expect.objectContaining({ action: 'deck.member_add', target: DECK_ID, metadata: { member: 'alice@example.com', role: 'viewer' } }),
    );
  });

  it('POST records nothing for a same-role re-add: the upsert only updates a changed role', async () => {
    upsert.rows = [];
    queries.queue([{ id: TARGET_ID }]);
    const res = await POST(req('POST', { email: 'alice@example.com', role: 'viewer' }), params);
    expect(res.status).toBe(200);
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
    const where = new PgDialect().sqlToQuery(upsert.config!.setWhere!);
    expect(where.sql).toBe('"app"."deck_shares"."role" <> $1');
    expect(where.params).toEqual(['viewer']);
  });

  it("POST answers the same, after the same single query, for an address with no account and one outside the deck's org", async () => {
    // Neither matches a membership of the deck's org: both are the one
    // membership-by-email query, with no rows.
    const noAccount = await postWork('nobody@example.org');
    const elsewhere = await postWork('elsewhere@example.org');
    expect(noAccount.answer).toEqual([404, { error: 'No one in this organization has that email' }]);
    expect(noAccount.queries).toHaveLength(1);
    expect(noAccount.queries[0].shape).toContain('from(org_memberships).innerJoin(profiles');
    expect(elsewhere).toEqual(noAccount);
    expect(upsert.config).toBeNull();
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
  });

  it("POST in the deployment's org, multi-tenant: no account and an account the sign-in policy doesn't admit do the same work", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    org.id = SINGLE_ORG_ID;
    const noAccount = await postWork('nobody@gmail.com');
    // stranger@gmail.com has an account; the policy doesn't admit it.
    const notAdmitted = await postWork('stranger@gmail.com', [{ id: TARGET_ID }]);
    expect(noAccount.answer).toEqual([404, { error: 'No one in this organization has that email' }]);
    expect(noAccount.policyReads).toBe(1);
    expect(noAccount.queries).toHaveLength(1);
    expect(notAdmitted).toEqual(noAccount);
    expect(upsert.config).toBeNull();
  });

  it("DELETE only looks among the deck's own shares, so it can't probe for accounts", async () => {
    const res = await DELETE(req('DELETE', { email: 'elsewhere@example.org' }), params);
    expect(res.status).toBe(404);
    expect(queries.recorded[0].shape).toContain('"app"."deck_shares"."deck_id" = $1');
    expect(queries.recorded[0].params).toEqual([DECK_ID, 'elsewhere@example.org']);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('DELETE looks up a mixed-case email normalised', async () => {
    queries.queue([{ id: TARGET_ID }]);
    const res = await DELETE(req('DELETE', { email: 'Alice@Example.com' }), params);
    expect(res.status).toBe(200);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'deck.member_remove', target: DECK_ID }));
    expect(queries.recorded[0].params).toEqual([DECK_ID, 'alice@example.com']);
  });
});

// A share made while acting as someone would outlive the impersonation.
describe('/api/decks/[id]/shares acting as another user', () => {
  const asOwner = (actingAs: object) =>
    vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({ id: OWNER_ID, email: 'owner@example.com', ...actingAs } as Awaited<ReturnType<typeof getAuthenticatedUser>>);

  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('POST refuses sharing for %j before any lookup', async (actingAs) => {
    asOwner(actingAs);
    const res = await POST(req('POST', { email: 'alice@example.com', role: 'editor' }), params);
    expect([res.status, await res.json()]).toEqual([403, { error: 'Decks cannot be shared while acting as another user' }]);
    expect(queries.recorded).toEqual([]);
    expect(upsert.config).toBeNull();
    expect(insertUserAuditEvent).not.toHaveBeenCalled();
  });

  it('DELETE still lets an acting-as owner remove a share', async () => {
    asOwner({ isImpersonating: true });
    queries.queue([{ id: TARGET_ID }]);
    const res = await DELETE(req('DELETE', { email: 'alice@example.com' }), params);
    expect(res.status).toBe(200);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'deck.member_remove' }));
  });
});
