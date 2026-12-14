import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres (drizzle/0122): a run an admin
 * starts while impersonating a member records the admin on the run
 * (runs.acting_user_id), queued or not, and the audit events the run's tools
 * record name the admin as the actor, the member as actingAs. A run nobody
 * impersonated records no one. Deleting the admin's profile row clears the
 * column (ON DELETE SET NULL) and keeps the run.
 * With drizzle/0124: a steer the admin sent while impersonating records
 * them (messages.acting_user_id), and the run it becomes when it is requeued
 * after its run ended records them too.
 * Runs only with RUN_ACTING_USER_DB_TESTS=1 and DATABASE_URL.
 */

type AuthUser = { id: string; email: string; isImpersonating?: boolean; realEmail?: string; realUserId?: string };
const authUser = vi.hoisted(() => ({ current: null as AuthUser | null }));
const scope = vi.hoisted(() => ({ orgId: '' }));
const admission = vi.hoisted(() => ({ status: 'pending' as 'pending' | 'queued' }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => authUser.current }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// Stand-ins for the LLM and the warehouse: the runs these requests start never execute.
vi.mock('@/lib/agent/model-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/model-access')>()),
  resolveRequestedModel: async () => undefined,
}));
vi.mock('@/lib/agent/provider-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/provider-config')>()),
  tryGetLlmProviderConfig: async () => null,
  llmSetupRefusal: async () => null,
}));
vi.mock('@/lib/agent/run-target-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/run-target-access')>()),
  checkRunTargetAccess: async () => null,
}));
vi.mock('@/lib/agent/run-admission', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/run-admission')>()),
  checkOrgRunLimits: async () => null,
  admitRun: async () => admission.status,
  notifyQueueChanged: async () => {},
}));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake/resolve')>()),
  resolveWarehouse: async () => null,
}));
vi.mock('@/lib/agent/run-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent/run-manager')>()),
  executeRun: async () => {},
}));
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));

describe.runIf(process.env.RUN_ACTING_USER_DB_TESTS === '1')('who started a run, against Postgres', async () => {
  const { getPool, getLockPool } = await import('@/lib/db');
  const chatRoute = await import('@/app/api/chat/route');
  const doubleAgentRoute = await import('@/app/api/double-agent/chat/route');
  const steerRoute = await import('@/app/api/runs/[runId]/steer/route');
  const { settlePendingSteers } = await import('@/lib/agent/run-steering');
  const { startPaperRun } = await import('@/lib/paper/run');
  const { recordRunAuditEvent } = await import('@/lib/audit');

  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const run = crypto.randomUUID().slice(0, 8);
  const q = async <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => (await admin.query<T>(text, params)).rows;
  const email = (who: string) => `acting-${who}-${run}@example.test`;
  const users: string[] = [];
  let orgId = '';
  let member = '';
  let orgAdmin = '';

  async function profile(who: string) {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO app.profiles (email, active_org_id) VALUES ($1, $2) RETURNING id`, [email(who), orgId]);
    users.push(id);
    return id;
  }
  const chat = () =>
    chatRoute.POST(new NextRequest('http://localhost/api/chat', { method: 'POST', body: JSON.stringify({ message: 'hi' }), headers: { 'content-type': 'application/json' } }));
  const runRow = async (runId: string) =>
    (await q<{ user_id: string; acting_user_id: string | null; status: string }>(`SELECT user_id, acting_user_id, status FROM app.runs WHERE id = $1`, [runId]))[0];
  const asAdminImpersonatingMember = () => {
    authUser.current = { id: member, email: email('member'), isImpersonating: true, realEmail: email('admin'), realUserId: orgAdmin };
  };

  beforeAll(async () => {
    await admin.connect();
    [{ id: orgId }] = await q<{ id: string }>(`INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id`, [`acting-${run}`, `Acting ${run}`]);
    scope.orgId = orgId;
    member = await profile('member');
    orgAdmin = await profile('admin');
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin')`, [orgId, member, orgAdmin]);
  });

  beforeEach(() => {
    admission.status = 'pending';
    authUser.current = null;
  });

  afterAll(async () => {
    for (const table of ['runs', 'messages', 'sessions', 'audit_events', 'org_memberships']) {
      if (table === 'messages') await q(`DELETE FROM app.messages WHERE session_id IN (SELECT id FROM app.sessions WHERE org_id = $1)`, [orgId]);
      else await q(`DELETE FROM app.${table} WHERE org_id = $1`, [orgId]);
    }
    await q(`DELETE FROM app.profiles WHERE id = ANY($1)`, [users]);
    await q(`DELETE FROM app.organizations WHERE id = $1`, [orgId]);
    await admin.end();
    await getPool().end();
    await getLockPool().end();
  });

  it('records the impersonating admin on a run, which still acts as the member', async () => {
    asAdminImpersonatingMember();
    const res = await chat();
    expect(res.status).toBe(202);
    const { runId } = await res.json();
    expect(await runRow(runId)).toEqual({ user_id: member, acting_user_id: orgAdmin, status: 'pending' });
  });

  it('records them on a queued run too, for when it starts', async () => {
    asAdminImpersonatingMember();
    admission.status = 'queued';
    const { runId } = await (await chat()).json();
    expect(await runRow(runId)).toEqual({ user_id: member, acting_user_id: orgAdmin, status: 'queued' });
  });

  it("records them on the agent builder's run too", async () => {
    asAdminImpersonatingMember();
    const res = await doubleAgentRoute.POST(
      new NextRequest('http://localhost/api/double-agent/chat', { method: 'POST', body: JSON.stringify({ message: 'build' }), headers: { 'content-type': 'application/json' } }),
    );
    expect(res.status).toBe(202);
    const { runId } = await res.json();
    expect(await runRow(runId)).toEqual({ user_id: member, acting_user_id: orgAdmin, status: 'pending' });
  });

  it("records them on a paper thread's @query run (the comments route passes realUserId)", async () => {
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'p') RETURNING id`, [orgId, member]);
    const paper = { id: crypto.randomUUID(), sessionId, userId: member };
    const started = await startPaperRun({ paper: paper as never, user: { id: member, email: email('member'), realUserId: orgAdmin }, orgId, message: 'hi' });
    expect(started).toEqual({ runId: expect.any(String) });
    expect(await runRow((started as { runId: string }).runId)).toEqual({ user_id: member, acting_user_id: orgAdmin, status: 'pending' });
  });

  it('records no one on a run nobody impersonated', async () => {
    authUser.current = { id: member, email: email('member') };
    const { runId } = await (await chat()).json();
    expect(await runRow(runId)).toEqual({ user_id: member, acting_user_id: null, status: 'pending' });
  });

  it("names the admin as the actor of the run's audit events, the member as actingAs", async () => {
    const target = crypto.randomUUID();
    await recordRunAuditEvent({ userId: member, actingUserId: orgAdmin }, { orgId, action: 'paper.create', target, metadata: { via: 'agent' } });
    await recordRunAuditEvent({ userId: member, actingUserId: null }, { orgId, action: 'paper.create', target, metadata: { via: 'agent' } });
    const rows = await q(`SELECT actor_email, metadata FROM app.audit_events WHERE org_id = $1 AND target = $2 ORDER BY created_at, actor_email`, [orgId, target]);
    expect(rows).toEqual(
      expect.arrayContaining([
        { actor_email: email('admin'), metadata: { via: 'agent', actingAs: email('member') } },
        { actor_email: email('member'), metadata: { via: 'agent' } },
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it("clears acting_user_id, keeping the run, when the admin's profile row is deleted", async () => {
    const gone = await profile('gone-admin');
    authUser.current = { id: member, email: email('member'), isImpersonating: true, realEmail: email('gone-admin'), realUserId: gone };
    const { runId } = await (await chat()).json();
    expect((await runRow(runId)).acting_user_id).toBe(gone);
    await q(`DELETE FROM app.profiles WHERE id = $1`, [gone]);
    expect(await runRow(runId)).toEqual({ user_id: member, acting_user_id: null, status: 'pending' });
  });

  it('gives a steer the admin sent while impersonating, requeued after its run ended, to the queued run', async () => {
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, member]);
    const [{ id: runId }] = await q<{ id: string }>(
      `INSERT INTO app.runs (org_id, session_id, user_id, acting_user_id, status, surface) VALUES ($1, $2, $3, $4, 'running', 'chat') RETURNING id`,
      [orgId, sessionId, member, orgAdmin],
    );
    asAdminImpersonatingMember();
    const res = await steerRoute.POST(
      new NextRequest(`http://localhost/api/runs/${runId}/steer`, { method: 'POST', body: JSON.stringify({ message: 'only EMEA' }), headers: { 'content-type': 'application/json' } }),
      { params: Promise.resolve({ runId }) },
    );
    expect(await res.json()).toMatchObject({ status: 'sent' });
    expect(await q(`SELECT created_by_user_id, acting_user_id FROM app.messages WHERE session_id = $1`, [sessionId])).toEqual([
      { created_by_user_id: member, acting_user_id: orgAdmin },
    ]);

    // The run ended before reading it.
    await q(`UPDATE app.runs SET status = 'completed' WHERE id = $1`, [runId]);
    await settlePendingSteers(runId, sessionId, 'requeue', orgId);
    expect(await q(`SELECT user_id, acting_user_id, status FROM app.runs WHERE session_id = $1 AND id <> $2`, [sessionId, runId])).toEqual([
      { user_id: member, acting_user_id: orgAdmin, status: 'queued' },
    ]);
  });

  it("clears a steer's acting_user_id, keeping the message, when the admin's profile row is deleted", async () => {
    const gone = await profile('gone-steer-admin');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, member]);
    const [{ id: messageId }] = await q<{ id: string }>(
      `INSERT INTO app.messages (session_id, role, content, created_by_user_id, acting_user_id) VALUES ($1, 'user', 'x', $2, $3) RETURNING id`,
      [sessionId, member, gone],
    );
    await q(`DELETE FROM app.profiles WHERE id = $1`, [gone]);
    expect(await q(`SELECT acting_user_id FROM app.messages WHERE id = $1`, [messageId])).toEqual([{ acting_user_id: null }]);
  });

  it('finds steers by acting_user_id through the partial index', async () => {
    await q('BEGIN');
    try {
      await q('SET LOCAL enable_seqscan = off');
      const plan = await q<{ 'QUERY PLAN': string }>(`EXPLAIN UPDATE app.messages SET acting_user_id = NULL WHERE $1::uuid = acting_user_id`, [crypto.randomUUID()]);
      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_messages_acting_user');
    } finally {
      await q('ROLLBACK');
    }
  });

  it('finds runs by acting_user_id through the partial index', async () => {
    await q('BEGIN');
    try {
      await q('SET LOCAL enable_seqscan = off');
      const plan = await q<{ 'QUERY PLAN': string }>(`EXPLAIN UPDATE app.runs SET acting_user_id = NULL WHERE $1::uuid = acting_user_id`, [crypto.randomUUID()]);
      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_runs_acting_user');
    } finally {
      await q('ROLLBACK');
    }
  });
});
