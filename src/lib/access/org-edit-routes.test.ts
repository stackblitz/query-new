import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableName } from 'drizzle-orm';

/**
 * The routes that change or depend on org-wide edit sharing. The DB is mocked
 * as a chain whose every select resolves to the next queued row set; writes
 * are recorded (table + values) so a test can assert what was, or was not,
 * changed. Decision logic is covered in org-edit.test.ts; this pins that the
 * routes apply it, keep sharing owner-only, and never let an org editor
 * republish a dashboard.
 */

const selectResults: unknown[][] = [];
/** Admission steps and inserts, in call order, for the ordering checks. */
const order = vi.hoisted(() => [] as string[]);
const writes: { op: 'update' | 'insert'; table: unknown; values?: unknown }[] = [];
let currentUser = { id: 'owner', email: 'owner@example.com' };

function chain(result: () => unknown, record?: (values: unknown) => void): unknown {
  const proxy: unknown = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
          try {
            resolve(result());
          } catch (e) {
            reject(e);
          }
        };
      }
      return (...args: unknown[]) => {
        if (prop === 'set' || prop === 'values') record?.(args[0]);
        return proxy;
      };
    },
  });
  return proxy;
}

const mockDb = {
  select: () => chain(() => selectResults.shift() ?? []),
  update: (table: unknown) => {
    const w: (typeof writes)[number] = { op: 'update', table };
    writes.push(w);
    return chain(() => [{}], (values) => (w.values = values));
  },
  insert: (table: unknown) => {
    order.push(`insert:${getTableName(table as Parameters<typeof getTableName>[0])}`);
    const w: (typeof writes)[number] = { op: 'insert', table };
    writes.push(w);
    return chain(() => [{}], (values) => (w.values = values));
  },
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockDb),
};

vi.mock('@/lib/db', () => ({ db: mockDb }));
// A download that names no connection runs on the (Snowflake) default: route.other-engine.test.ts has the rest.
vi.mock('@/lib/org-config/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/org-config/store')>()),
  legacyUnsetSqlTargetNow: async () => undefined,
}));
const recordUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
const insertUserAuditEvent = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent, insertUserAuditEvent }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: vi.fn(async () => currentUser) }));
vi.mock('@/lib/orgs/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orgs/context')>();
  return {
    ...actual,
    resolveOrgId: vi.fn(async (user: Parameters<typeof actual.resolveOrgId>[0]) =>
      user.supportSessionId ? '00000000-0000-0000-0000-000000000001' : actual.resolveOrgId(user)),
  };
});
vi.mock('@/lib/db/ensure-profile', () => ({ ensureProfile: vi.fn(async () => ({ id: 'invitee' })) }));
// The grant's transaction and profile lock are tested against Postgres (src/lib/orgs/invitee-grant.db.test.ts).
vi.mock('@/lib/orgs/invitee', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/invitee')>()),
  withLiveInvitee: async (_id: string, grant: (tx: unknown) => Promise<unknown>) => grant(mockDb),
}));
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  getAllowedEmailDomains: vi.fn(async () => ['example.com', 'example.co.uk']),
  // resolveInvitee's single-tenant sign-in policy.
  getAuthSettings: vi.fn(async () => ({ allowedEmailDomains: ['example.com', 'example.co.uk'], allowedEmails: [] })),
}));
vi.mock('@/lib/labels/queries', () => ({ getDashboardLabels: vi.fn(async () => []) }));
// No org config saved: keeps getSessionsDefaultVisibility off the real pg-notify LISTEN client.
vi.mock('@/lib/org-config/current', () => ({ getOrgSection: vi.fn(async () => undefined) }));
vi.mock('@/lib/dashboards/certification', () => ({
  loadCertificationLapse: vi.fn(async () => null),
  loadCertificationStaleness: vi.fn(async () => null),
  revokeCertificationIfChangedSafe: vi.fn(async () => {}),
  recertifyRestoredVersion: vi.fn(async () => true),
}));
vi.mock('@/lib/dashboard/version-manager', () => ({
  restoreDashboardVersion: vi.fn(async () => ({ activeVersionId: 'v2', safetyVersionId: 'v-safe' })),
}));

vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  resolveWarehouse: vi.fn(async () => {
    order.push('resolveWarehouse');
    return {};
  }),
}));
vi.mock('@/lib/warehouse/adapters/snowflake/connection', () => ({
  executeQuery: vi.fn(async () => ({ columns: ['A'], rows: [{ A: 1 }] })),
  createConnection: vi.fn(),
  destroyConnection: vi.fn(async () => {}),
}));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun: vi.fn(async () => {}) }));
vi.mock('@/lib/agent/run-admission', () => ({
  checkOrgRunLimits: vi.fn(async () => {
    order.push('checkOrgRunLimits');
    return null;
  }),
  admitRun: vi.fn(async (sessionId: string) => {
    order.push(`admitRun:${sessionId}`);
    return 'pending';
  }),
  notifyQueueChanged: vi.fn(async () => {}),
}));
vi.mock('@/lib/agent/run-target-access', () => ({ checkRunTargetAccess: vi.fn(async () => null) }));
vi.mock('@/lib/agent/provider-config', () => ({ tryGetLlmProviderConfig: vi.fn(async () => null), llmSetupRefusal: vi.fn(async () => null) }));
// The download's query: SnowflakeClient.runQuery.
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>();
  return {
    ...actual,
    pooledSnowflakeClient: (conn: Parameters<typeof actual.pooledSnowflakeClient>[0]) => {
      const client = actual.pooledSnowflakeClient(conn);
      if (client) client.runQuery = vi.fn(async () => ({ columns: ['A'], rows: [{ A: 1 }], truncated: false, usage: { durationMs: 0 } }));
      return client;
    },
  };
});

const { sessions, dashboards, sessionMembers, SINGLE_ORG_ID } = await import('@/lib/db/schema');
const members = await import('@/app/api/sessions/[id]/members/route');
const dashboardRoute = await import('@/app/api/dashboards/[id]/route');
const restoreRoute = await import('@/app/api/dashboards/[id]/versions/[versionId]/restore/route');
const widgetRoute = await import('@/app/api/dashboards/[id]/widgets/[widgetId]/route');
const downloadRoute = await import('@/app/api/download/query/route');
const chatRoute = await import('@/app/api/chat/route');
const refreshRoute = await import('@/app/api/dashboards/[id]/refresh/route');
const { executeRun } = await import('@/lib/agent/run-manager');
const { resolveWarehouse } = await import('@/lib/warehouse/adapters/snowflake/resolve');
const { ensureProfile } = await import('@/lib/db/ensure-profile');
const { getAllowedEmailDomains } = await import('@/lib/auth/config');
const { recertifyRestoredVersion } = await import('@/lib/dashboards/certification');

const OWNER = { id: 'owner', email: 'owner@example.com' };
const OTHER = { id: 'other', email: 'other@example.com' };

function req(url: string, method: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const sessionParams = { params: Promise.resolve({ id: 's1' }) };
const dashboardParams = { params: Promise.resolve({ id: 'd1' }) };

const sessionRow = (orgCanEdit = false) => ({ userId: OWNER.id, viewAccess: 'private', editAccess: orgCanEdit ? 'org' : 'private' });
const dashboardRow = (orgCanEdit: boolean) => ({
  id: 'd1',
  orgId: SINGLE_ORG_ID,
  userId: OWNER.id,
  sessionId: 's-dash',
  title: 'T',
  viewAccess: 'private',
  editAccess: orgCanEdit ? 'org' : 'private',
  certifiedContentHash: null,
});

beforeEach(() => {
  selectResults.length = 0;
  writes.length = 0;
  recordUserAuditEvent.mockClear();
  insertUserAuditEvent.mockClear();
  order.length = 0;
  currentUser = OWNER;
  vi.mocked(ensureProfile).mockClear();
  vi.mocked(getAllowedEmailDomains).mockClear();
  vi.mocked(recertifyRestoredVersion).mockClear();
  vi.mocked(resolveWarehouse).mockClear();
});

describe('POST /api/sessions/[id]/members with { everyone: true }', () => {
  it('sets the session flag without creating a profile or member row', async () => {
    selectResults.push([sessionRow()], [/* no backing dashboard */]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { everyone: true }), sessionParams);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgCanEdit: true });
    expect(ensureProfile).not.toHaveBeenCalled();
    expect(getAllowedEmailDomains).not.toHaveBeenCalled();
    expect(writes).toEqual([{ op: 'update', table: sessions, values: { editAccess: 'org' } }]);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(OWNER, expect.objectContaining({ action: 'session.org_edit_change', target: 's1', metadata: { editAccess: 'org' } }));
  });

  it('refuses a non-owner', async () => {
    currentUser = OTHER;
    selectResults.push([sessionRow()], [/* no membership */]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { everyone: true }), sessionParams);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it('rejects a viewer role', async () => {
    selectResults.push([sessionRow()]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { everyone: true, role: 'viewer' }), sessionParams);
    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it.each([
    [{ everyone: true, email: 'user@example.com' }, 'Send either email or everyone, not both'],
    [{ everyone: 'true' }, 'Email is required'],
  ])('rejects %j', async (body, error) => {
    selectResults.push([sessionRow()]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', body), sessionParams);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(writes).toEqual([]);
    expect(ensureProfile).not.toHaveBeenCalled();
  });

  it("returns 409 on a dashboard's chat session so the two flags cannot drift", async () => {
    selectResults.push([sessionRow()], [{ id: 'd1' }]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { everyone: true }), sessionParams);
    expect(res.status).toBe(409);
    expect(writes).toEqual([]);
  });
});

describe('POST /api/sessions/[id]/members with a typed wildcard', () => {
  it("shares with everyone for one of the org's sign-in domains", async () => {
    selectResults.push([sessionRow()], [/* no backing dashboard */]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { email: ' *@Example.co.uk ' }), sessionParams);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orgCanEdit: true });
    expect(ensureProfile).not.toHaveBeenCalled();
    expect(writes).toEqual([{ op: 'update', table: sessions, values: { editAccess: 'org' } }]);
  });

  it('keeps *@example.org working on its own domain', async () => {
    vi.mocked(getAllowedEmailDomains).mockResolvedValueOnce(['example.org']);
    selectResults.push([sessionRow()], []);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { email: '*@example.org' }), sessionParams);
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ op: 'update', table: sessions, values: { editAccess: 'org' } }]);
  });

  it.each(['*@example.org', '*@gmail.com'])("rejects %j outside the org's domains before touching profiles", async (email) => {
    selectResults.push([sessionRow()]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { email }), sessionParams);
    expect(res.status).toBe(400);
    expect(ensureProfile).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('rejects every wildcard when the org has no domains', async () => {
    vi.mocked(getAllowedEmailDomains).mockResolvedValueOnce([]);
    selectResults.push([sessionRow()]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { email: '*@example.com' }), sessionParams);
    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
  });

  it("still invites a normal address as a member row, without the wildcard's domain read", async () => {
    selectResults.push([sessionRow()], [/* not yet a member */]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { email: 'user@example.com' }), sessionParams);
    expect(res.status).toBe(201);
    expect(writes[0]).toMatchObject({ op: 'insert', table: sessionMembers });
    expect(getAllowedEmailDomains).not.toHaveBeenCalled();
  });

  it('records the inviter when re-inviting an existing member (e.g. one who auto-joined a public session)', async () => {
    selectResults.push([sessionRow()], [{ id: 'm1', role: 'editor' }]);
    const res = await members.POST(req('/api/sessions/s1/members', 'POST', { email: 'user@example.com' }), sessionParams);
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ op: 'update', table: sessionMembers, values: { role: 'editor', invitedBy: OWNER.id } }]);
  });
});

describe('DELETE /api/sessions/[id]/members?everyone=1', () => {
  it('lets the owner revoke', async () => {
    selectResults.push([sessionRow(true)], []);
    const res = await members.DELETE(req('/api/sessions/s1/members?everyone=1', 'DELETE'), sessionParams);
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ op: 'update', table: sessions, values: { editAccess: 'private' } }]);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(OWNER, expect.objectContaining({ action: 'session.org_edit_change', metadata: { editAccess: 'private' } }));
  });

  it('refuses an org editor', async () => {
    currentUser = OTHER;
    selectResults.push([sessionRow(true)], []);
    const res = await members.DELETE(req('/api/sessions/s1/members?everyone=1', 'DELETE'), sessionParams);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/dashboards/[id] sharing', () => {
  it('mirrors org_can_edit onto the backing session', async () => {
    selectResults.push([dashboardRow(false)]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { org_can_edit: true }), dashboardParams);
    expect(res.status).toBe(200);
    expect(writes.map((w) => [w.table, w.values])).toEqual([
      [dashboards, expect.objectContaining({ editAccess: 'org' })],
      [sessions, { editAccess: 'org' }],
    ]);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(OWNER, expect.objectContaining({ action: 'dashboard.sharing_change', target: 'd1', metadata: { editAccess: 'org' } }));
  });

  it.each([
    ['private', true, 'public'],
    ['org', true, 'public'],
    ['public', false, 'private'],
    // An 'org' dashboard's is_public is already false: unsetting it changes nothing.
    ['org', false, 'org'],
  ] as const)('maps is_public on a %s dashboard: %s → %s', async (viewAccess, isPublic, next) => {
    selectResults.push([{ ...dashboardRow(false), viewAccess }]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { is_public: isPublic }), dashboardParams);
    expect(res.status).toBe(200);
    expect(writes.map((w) => [w.table, w.values])).toEqual([[dashboards, expect.objectContaining({ viewAccess: next })]]);
    expect(writes[0].values).not.toHaveProperty('editAccess');
  });

  it('ends the certification when is_public false makes a certified public dashboard private', async () => {
    selectResults.push([{ ...dashboardRow(false), viewAccess: 'public', certifiedContentHash: 'h' }]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { is_public: false }), dashboardParams);
    expect(res.status).toBe(200);
    expect(writes[0].values).toMatchObject({
      viewAccess: 'private',
      certifiedBy: null,
      certifiedAt: null,
      certifiedReviewId: null,
      certifiedContentHash: null,
    });
  });

  it('keeps the certification when is_public true', async () => {
    selectResults.push([{ ...dashboardRow(false), viewAccess: 'public', certifiedContentHash: 'h' }]);
    await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { is_public: true }), dashboardParams);
    expect(writes[0].values).not.toHaveProperty('certifiedContentHash');
  });

  it('turns org_can_edit off on the dashboard and its backing session', async () => {
    selectResults.push([dashboardRow(true)]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { org_can_edit: false }), dashboardParams);
    expect(res.status).toBe(200);
    expect(writes.map((w) => [w.table, w.values])).toEqual([
      [dashboards, expect.objectContaining({ editAccess: 'private' })],
      [sessions, { editAccess: 'private' }],
    ]);
    expect(writes[0].values).not.toHaveProperty('viewAccess');
  });

  it.each(['true', 1, null])('rejects a non-boolean is_public %j', async (isPublic) => {
    selectResults.push([dashboardRow(false)]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { is_public: isPublic }), dashboardParams);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'is_public must be a boolean' });
    expect(writes).toEqual([]);
  });

  it('lets an org editor edit content', async () => {
    currentUser = OTHER;
    selectResults.push([dashboardRow(true)]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { title: 'New' }), dashboardParams);
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ op: 'update', table: dashboards, values: expect.objectContaining({ title: 'New' }) }]);
  });

  it.each([{ is_public: true }, { org_can_edit: false }])('refuses an org editor changing sharing %j', async (body) => {
    currentUser = OTHER;
    selectResults.push([dashboardRow(true)]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', body), dashboardParams);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it('refuses a non-editor entirely', async () => {
    currentUser = OTHER;
    selectResults.push([dashboardRow(false)]);
    const res = await dashboardRoute.PATCH(req('/api/dashboards/d1', 'PATCH', { title: 'New' }), dashboardParams);
    expect(res.status).toBe(403);
  });
});

describe('POST /api/dashboards/[id]/versions/[versionId]/restore', () => {
  const params = { params: Promise.resolve({ id: 'd1', versionId: 'v1' }) };

  it('re-certifies (and so republishes) only for the owner', async () => {
    selectResults.push([dashboardRow(true)]);
    await restoreRoute.POST(req('/api/dashboards/d1/versions/v1/restore', 'POST'), params);
    expect(recertifyRestoredVersion).toHaveBeenCalledWith('d1', 'v1', SINGLE_ORG_ID);
  });

  it.each([
    { isImpersonating: true, supportSessionId: 'sess-1' },
    { isImpersonating: true },
    { supportSessionId: 'sess-1' },
  ])('lets an acting-as owner restore without republishing for %j', async (actingAs) => {
    currentUser = { ...OWNER, ...actingAs };
    selectResults.push([dashboardRow(false)]);
    const res = await restoreRoute.POST(req('/api/dashboards/d1/versions/v1/restore', 'POST'), params);
    expect(res.status).toBe(200);
    expect((await res.json()).recertified).toBe(false);
    expect(recertifyRestoredVersion).not.toHaveBeenCalled();
  });

  it('lets an org editor restore without re-certifying', async () => {
    currentUser = OTHER;
    selectResults.push([dashboardRow(true)]);
    const res = await restoreRoute.POST(req('/api/dashboards/d1/versions/v1/restore', 'POST'), params);
    expect(res.status).toBe(200);
    expect((await res.json()).recertified).toBe(false);
    expect(recertifyRestoredVersion).not.toHaveBeenCalled();
  });

  it('404s a missing dashboard and 403s a non-editor', async () => {
    selectResults.push([]);
    expect((await restoreRoute.POST(req('/api/dashboards/d1/versions/v1/restore', 'POST'), params)).status).toBe(404);
    currentUser = OTHER;
    selectResults.push([dashboardRow(false)]);
    expect((await restoreRoute.POST(req('/api/dashboards/d1/versions/v1/restore', 'POST'), params)).status).toBe(403);
  });
});

describe('PATCH /api/dashboards/[id]/widgets/[widgetId]', () => {
  it('403s a non-editor without writing', async () => {
    currentUser = OTHER;
    selectResults.push([dashboardRow(false)]);
    const params = { params: Promise.resolve({ id: 'd1', widgetId: 'w1' }) };
    const res = await widgetRoute.PATCH(req('/api/dashboards/d1/widgets/w1', 'PATCH', { title: 'X' }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });
});

describe('POST /api/download/query', () => {
  const download = () => downloadRoute.POST(req('/api/download/query', 'POST', { sql: 'SELECT 1', sessionId: 's1' }));

  it('lets an org editor download, asking for the warehouse as the requester on the owner\'s behalf', async () => {
    currentUser = OTHER;
    selectResults.push([sessionRow(true)], [/* no membership */]);
    expect((await download()).status).toBe(200);
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'download', orgId: SINGLE_ORG_ID, requesterId: OTHER.id, ownerId: OWNER.id }, undefined, {}, { deadline: expect.anything() });
  });

  it('403s a stranger on a private session', async () => {
    currentUser = OTHER;
    selectResults.push([sessionRow(false)], [/* no membership */]);
    expect((await download()).status).toBe(403);
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });
});

// The warehouse is asked for as the requester, on the owner's behalf; under
// runAs: service both resolve to the shared connection (resolve.test.ts).
describe('POST /api/chat on an org-editable session', () => {
  it("resolves the warehouse as the org editor, on the session owner's behalf", async () => {
    currentUser = OTHER;
    selectResults.push(
      [{ userId: OWNER.id, viewAccess: 'private', editAccess: 'org', title: 'T' }],
      [/* no membership */],
      [/* not a drilldown */],
    );
    const res = await chatRoute.POST(req('/api/chat', 'POST', { message: 'hi', sessionId: 's1' }));
    expect(res.status).toBe(202);
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'agent-run', orgId: SINGLE_ORG_ID, requesterId: OTHER.id, ownerId: OWNER.id }, undefined, {}, { quietOtherEngine: true });
    expect(vi.mocked(executeRun).mock.calls.at(-1)?.[0]).toMatchObject({ userId: OTHER.id, snowflakeConn: {} });
  });

  // The org's limits come before anything is connected or written; the session
  // slot is decided after the (slow) warehouse connect and the message save,
  // right before the run insert, so the queue can't move on in between.
  it('checks the org limits first, and decides the session slot right before the run insert', async () => {
    selectResults.push([{ userId: OWNER.id, viewAccess: 'private', editAccess: 'org', title: 'T' }], [], []);
    const res = await chatRoute.POST(req('/api/chat', 'POST', { message: 'hi', sessionId: 's1' }));
    expect(res.status).toBe(202);
    expect(order).toEqual(['checkOrgRunLimits', 'resolveWarehouse', 'insert:messages', 'admitRun:s1', 'insert:runs']);
  });
  // Review #501: a refusal for no LLM writes nothing, not even an untitled
  // session's title or a public session's auto-join.
  it('refuses an org with no LLM set up before naming the session or auto-joining it', async () => {
    const { llmSetupRefusal } = await import('@/lib/agent/provider-config');
    vi.mocked(llmSetupRefusal).mockResolvedValueOnce('No LLM is set up for this organization.');
    currentUser = OTHER;
    selectResults.push([{ userId: OTHER.id, viewAccess: 'org', editAccess: 'private', title: null }], [/* no membership */], [/* not a drilldown */]);
    const res = await chatRoute.POST(req('/api/chat', 'POST', { message: 'hi there', sessionId: 's1' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'No LLM is set up for this organization.' });
    expect(writes).toEqual([]);
    expect(order).toEqual(['checkOrgRunLimits']);
    expect(resolveWarehouse).not.toHaveBeenCalled();
  });
});

describe('POST /api/dashboards/[id]/refresh', () => {
  it("resolves the warehouse as the public viewer, on the dashboard owner's behalf", async () => {
    currentUser = OTHER;
    selectResults.push(
      [{ ...dashboardRow(false), viewAccess: 'public', filterDefinitions: null, filterValues: null }],
      [{ id: 'w1', dashboardId: 'd1', type: 'table', query: 'SELECT 1', queryParams: null, dataSource: null, config: {} }],
    );
    const res = await refreshRoute.POST(req('/api/dashboards/d1/refresh', 'POST', {}), dashboardParams);
    expect(res.status).toBe(200);
    expect(resolveWarehouse).toHaveBeenCalledWith({ purpose: 'dashboard-refresh', orgId: SINGLE_ORG_ID, requesterId: OTHER.id, ownerId: OWNER.id }, undefined, {});
  });
});
