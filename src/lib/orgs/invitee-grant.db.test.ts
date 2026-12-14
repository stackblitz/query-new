import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres: a share made while its member
 * deletes their account. Each share route looks the member up, then writes the
 * grant; the member's deletion commits in between. The grant must not land on
 * the deleted profile (kept as a tombstone, so the FK alone doesn't stop it),
 * and the owner gets the same answer as for someone not in the org. While a
 * grant holds the member's profile, the deletion waits and then deletes it.
 * The grant's audit row is written under that lock too, so a deletion right
 * after the grant still rewrites the member's email out of it.
 * Runs only with ORG_DELETION_DB_TESTS=1 and DATABASE_URL.
 */

const authUser = vi.hoisted(() => ({ current: null as { id: string; email: string } | null }));
const scope = vi.hoisted(() => ({ orgId: '' }));
// Runs once, right after a route has looked up the member: where the deletion lands.
const afterLookup = vi.hoisted(() => ({ current: null as null | (() => Promise<void>) }));
// Runs once, right before a route writes a share's audit row: where a deletion right after the grant lands.
const beforeAudit = vi.hoisted(() => ({ current: null as null | (() => Promise<void>) }));
vi.mock('@/lib/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit')>();
  const hooked = <A extends unknown[]>(write: (...args: A) => Promise<void>) => async (...args: A) => {
    const hook = beforeAudit.current;
    beforeAudit.current = null;
    if (hook) await hook();
    return write(...args);
  };
  return { ...actual, recordUserAuditEvent: hooked(actual.recordUserAuditEvent), insertUserAuditEvent: hooked(actual.insertUserAuditEvent) };
});
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => authUser.current }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// The test emails' domain, as a sign-in domain of the org's: the workflow route checks it (getWorkflowRole).
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  getAllowedEmailDomains: async () => ['example.test'],
}));
vi.mock('@/lib/orgs/invitee', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orgs/invitee')>();
  const then = async <T,>(found: T) => {
    const hook = afterLookup.current;
    afterLookup.current = null;
    if (hook) await hook();
    return found;
  };
  return {
    ...actual,
    findOrgMemberByEmail: async (...args: Parameters<typeof actual.findOrgMemberByEmail>) => then(await actual.findOrgMemberByEmail(...args)),
    resolveInvitee: async (...args: Parameters<typeof actual.resolveInvitee>) => then(await actual.resolveInvitee(...args)),
  };
});

describe.runIf(process.env.ORG_DELETION_DB_TESTS === '1')('a share made while its member deletes their account, against Postgres', async () => {
  const { getPool, getLockPool } = await import('@/lib/db');
  const { sql } = await import('drizzle-orm');
  const { deleteOwnAccount, deletedUserPseudonym } = await import('@/lib/roles/account-deletion');
  const { withLiveInvitee } = await import('@/lib/orgs/invitee');
  const sessionMembersRoute = await import('@/app/api/sessions/[id]/members/route');
  const deckSharesRoute = await import('@/app/api/decks/[id]/shares/route');
  const workflowMembersRoute = await import('@/app/api/workflows/[id]/members/route');

  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const run = crypto.randomUUID().slice(0, 8);
  const q = async <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => (await admin.query<T>(text, params)).rows;
  const email = (who: string) => `share-del-${who}-${run}@example.test`;
  const users: string[] = [];
  let orgId = '';
  let owner = '';

  async function profile(who: string, role: 'owner' | 'member') {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO app.profiles (email, active_org_id) VALUES ($1, $2) RETURNING id`, [email(who), orgId]);
    users.push(id);
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, $3)`, [orgId, id, role]);
    return id;
  }
  const deleteAccount = (who: string, id: string) => () => deleteOwnAccount({ profileId: id, email: email(who), confirmEmail: email(who) }).then(() => undefined);
  const deletionWaits = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%from "app"."profiles"%for update%'`;
  /**
   * Deletes the account right before the route writes the share's audit row,
   * the write going ahead once the deletion has finished or waits on a lock.
   * Returns the deletion, for after the route answers.
   */
  function deleteBeforeAudit(who: string, id: string): () => Promise<void> {
    let deletion: Promise<void> = Promise.resolve();
    beforeAudit.current = async () => {
      let done = false;
      deletion = deleteAccount(who, id)().finally(() => { done = true; });
      for (let i = 0; i < 200 && !done; i++) {
        if ((await q(deletionWaits)).length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    return () => deletion;
  }
  /** `action`'s audit rows in the org: each names the deleted member only by pseudonym. */
  async function auditMembers(action: string) {
    return (await q<{ member: string }>(`SELECT metadata->>'member' AS member FROM app.audit_events WHERE org_id = $1 AND action = $2`, [orgId, action])).map((r) => r.member);
  }
  const post = (url: string, body: unknown) => new NextRequest(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  beforeAll(async () => {
    await admin.connect();
    [{ id: orgId }] = await q<{ id: string }>(`INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id`, [`share-del-${run}`, `Share del ${run}`]);
    scope.orgId = orgId;
    owner = await profile('owner', 'owner');
    authUser.current = { id: owner, email: email('owner') };
  });

  beforeEach(() => {
    afterLookup.current = null;
    beforeAudit.current = null;
  });

  afterAll(async () => {
    await q(`DELETE FROM app.decks WHERE org_id = $1`, [orgId]);
    await q(`DELETE FROM app.workflows WHERE org_id = $1`, [orgId]);
    await q(`DELETE FROM app.sessions WHERE org_id = $1`, [orgId]);
    await q(`DELETE FROM app.audit_events WHERE org_id = $1`, [orgId]);
    await q(`DELETE FROM app.audit_events WHERE actor_email = ANY($1)`, [users.map(deletedUserPseudonym)]);
    await q(`DELETE FROM app.pending_audit_rewrites WHERE profile_id = ANY($1)`, [users]);
    await q(`DELETE FROM app.org_memberships WHERE org_id = $1`, [orgId]);
    await q(`DELETE FROM app.profiles WHERE id = ANY($1)`, [users]);
    await q(`DELETE FROM app.organizations WHERE id = $1`, [orgId]);
    await admin.end();
    await getPool().end();
    await getLockPool().end();
  });

  it('a chat share whose member deletes their account after the lookup grants nothing', async () => {
    const amy = await profile('amy', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, owner]);
    afterLookup.current = deleteAccount('amy', amy);
    const res = await sessionMembersRoute.POST(post(`http://localhost/api/sessions/${sessionId}/members`, { email: email('amy'), role: 'editor' }), params(sessionId));
    expect(res.status).toBe(404);
    expect(await q(`SELECT 1 FROM app.session_members WHERE user_id = $1`, [amy])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.audit_events WHERE org_id = $1 AND action = 'session.member_add'`, [orgId])).toEqual([]);
  });

  it('a chat role change for a member who deleted their account after the lookup grants nothing', async () => {
    const ada = await profile('ada', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, owner]);
    await q(`INSERT INTO app.session_members (session_id, user_id, role) VALUES ($1, $2, 'viewer')`, [sessionId, ada]);
    afterLookup.current = deleteAccount('ada', ada);
    const res = await sessionMembersRoute.POST(post(`http://localhost/api/sessions/${sessionId}/members`, { email: email('ada'), role: 'editor' }), params(sessionId));
    expect(res.status).toBe(404);
    expect(await q(`SELECT 1 FROM app.session_members WHERE user_id = $1`, [ada])).toEqual([]);
  });

  it('a deck share whose member deletes their account after the lookup grants nothing', async () => {
    const bea = await profile('bea', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'd') RETURNING id`, [orgId, owner]);
    const [{ id: deckId }] = await q<{ id: string }>(`INSERT INTO app.decks (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'deck') RETURNING id`, [orgId, owner, sessionId]);
    afterLookup.current = deleteAccount('bea', bea);
    const res = await deckSharesRoute.POST(post(`http://localhost/api/decks/${deckId}/shares`, { email: email('bea'), role: 'viewer' }), params(deckId));
    expect(res.status).toBe(404);
    expect(await q(`SELECT 1 FROM app.deck_shares WHERE user_id = $1`, [bea])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.audit_events WHERE org_id = $1 AND action = 'deck.member_add'`, [orgId])).toEqual([]);
  });

  it('a workflow share whose member deletes their account after the lookup grants nothing', async () => {
    const cal = await profile('cal', 'member');
    const [{ id: workflowId }] = await q<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt) VALUES ($1, $2, 'w', 'p') RETURNING id`, [orgId, owner]);
    await q(`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflowId, owner]);
    afterLookup.current = deleteAccount('cal', cal);
    const res = await workflowMembersRoute.POST(post(`http://localhost/api/workflows/${workflowId}/members`, { email: email('cal') }), params(workflowId));
    expect(res.status).toBe(400);
    expect(await q(`SELECT 1 FROM app.workflow_members WHERE user_id = $1`, [cal])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.audit_events WHERE org_id = $1 AND action = 'workflow.member_add'`, [orgId])).toEqual([]);
  });

  it("a chat share's audit row, when its member deletes their account right after the grant, names them only by pseudonym", async () => {
    const eve = await profile('eve', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, owner]);
    const deletion = deleteBeforeAudit('eve', eve);
    const res = await sessionMembersRoute.POST(post(`http://localhost/api/sessions/${sessionId}/members`, { email: email('eve'), role: 'editor' }), params(sessionId));
    expect(res.status).toBe(201);
    await deletion();
    expect(await q(`SELECT 1 FROM app.session_members WHERE user_id = $1`, [eve])).toEqual([]);
    expect(await auditMembers('session.member_add')).toEqual([deletedUserPseudonym(eve)]);
  });

  it("a chat role change's audit row, when its member deletes their account right after the grant, names them only by pseudonym", async () => {
    const fay = await profile('fay', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, owner]);
    await q(`INSERT INTO app.session_members (session_id, user_id, role) VALUES ($1, $2, 'viewer')`, [sessionId, fay]);
    const deletion = deleteBeforeAudit('fay', fay);
    const res = await sessionMembersRoute.POST(post(`http://localhost/api/sessions/${sessionId}/members`, { email: email('fay'), role: 'editor' }), params(sessionId));
    expect(res.status).toBe(200);
    await deletion();
    expect(await auditMembers('session.member_role_change')).toEqual([deletedUserPseudonym(fay)]);
  });

  it("a deck share's audit row, when its member deletes their account right after the grant, names them only by pseudonym", async () => {
    const gus = await profile('gus', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'd') RETURNING id`, [orgId, owner]);
    const [{ id: deckId }] = await q<{ id: string }>(`INSERT INTO app.decks (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'deck') RETURNING id`, [orgId, owner, sessionId]);
    const deletion = deleteBeforeAudit('gus', gus);
    const res = await deckSharesRoute.POST(post(`http://localhost/api/decks/${deckId}/shares`, { email: email('gus'), role: 'viewer' }), params(deckId));
    expect(res.status).toBe(200);
    await deletion();
    expect(await q(`SELECT 1 FROM app.deck_shares WHERE user_id = $1`, [gus])).toEqual([]);
    expect(await auditMembers('deck.member_add')).toEqual([deletedUserPseudonym(gus)]);
  });

  it("a workflow share's audit row, when its member deletes their account right after the grant, names them only by pseudonym", async () => {
    const hal = await profile('hal', 'member');
    const [{ id: workflowId }] = await q<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt) VALUES ($1, $2, 'w', 'p') RETURNING id`, [orgId, owner]);
    await q(`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflowId, owner]);
    const deletion = deleteBeforeAudit('hal', hal);
    const res = await workflowMembersRoute.POST(post(`http://localhost/api/workflows/${workflowId}/members`, { email: email('hal') }), params(workflowId));
    expect(res.status).toBe(201);
    await deletion();
    expect(await q(`SELECT 1 FROM app.workflow_members WHERE user_id = $1`, [hal])).toEqual([]);
    expect(await auditMembers('workflow.member_add')).toEqual([deletedUserPseudonym(hal)]);
  });

  it('a deletion that starts while a grant holds the profile waits for it, then deletes the grant', async () => {
    const dee = await profile('dee', 'member');
    const [{ id: sessionId }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [orgId, owner]);
    let deletion: Promise<void> | undefined;
    const granted = await withLiveInvitee(dee, async (tx) => {
      await tx.execute(sql`INSERT INTO app.session_members (session_id, user_id, role) VALUES (${sessionId}, ${dee}, 'editor')`);
      deletion = deleteAccount('dee', dee)();
      // The deletion waits on the profile's row lock until this commits.
      await expect.poll(
        async () => (await q(deletionWaits)).length,
        { timeout: 10_000 },
      ).toBeGreaterThan(0);
      return true;
    });
    expect(granted).toBe(true);
    await deletion;
    expect(await q(`SELECT 1 FROM app.session_members WHERE user_id = $1`, [dee])).toEqual([]);
    expect((await q<{ deleted: boolean }>(`SELECT deleted_at IS NOT NULL AS deleted FROM app.profiles WHERE id = $1`, [dee]))[0].deleted).toBe(true);
  });
});
