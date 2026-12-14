import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Against a real, migrated Postgres: a request of someone's own,
 * authenticated before they delete their account, that writes after the
 * deletion. Each write path that grants the caller access or makes them the
 * owner of something runs while the deletion holds their profile, and writes
 * once it has committed. Nothing may land on the deleted profile (kept as a
 * tombstone, so the foreign keys alone don't stop it): drizzle/0095's trigger
 * refuses the row. A write that holds the profile first makes the deletion
 * wait, and is then reassigned or deleted with the rest.
 * The same for the account's personal rows and its runs, which
 * drizzle/0096's triggers refuse or skip, and a run's claim.
 * Runs only with ORG_DELETION_DB_TESTS=1 and DATABASE_URL, on real Postgres:
 * each case is skipped on PGlite (see PGLITE_SKIP).
 */

const authUser = vi.hoisted(() => ({ current: null as { id: string; email: string } | null }));
const scope = vi.hoisted(() => ({ orgId: '' }));
const multiTenant = vi.hoisted(() => ({ current: false }));
vi.mock('@/lib/db/helpers', () => ({ getAuthenticatedUser: async () => authUser.current }));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: async () => scope.orgId }));
// The test emails' domain, as a sign-in domain of the org's (workflow apps check it).
vi.mock('@/lib/auth/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/config')>()),
  getAllowedEmailDomains: async () => ['example.test'],
}));
vi.mock('@/lib/orgs/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/platform')>()),
  isMultiTenant: () => multiTenant.current,
}));
// Stand-ins for the LLM and the warehouse: the runs these paths start never execute.
// Each spreads the real module: an export a route starts using and a
// bare factory lacks throws before the write, and "nothing held" then passes
// untested.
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
  admitRun: async () => 'running',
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
// The org config cache subscribes for invalidations; tests may not LISTEN.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));

/**
 * Every case races two connections on row locks, which PGlite can't
 * do (its socket server runs one connection's transaction at a time, so the
 * deletion never gets to wait on the write): each would time out instead.
 */
const PGLITE_SKIP = 'needs real Postgres: PGlite serialises connections, so the deletion race cannot wait on row locks';
async function servedByPglite(): Promise<boolean> {
  const probe = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await probe.connect();
  try {
    return /\(PGlite /.test((await probe.query<{ version: string }>('SELECT version()')).rows[0].version);
  } finally {
    await probe.end();
  }
}

const enabled = process.env.ORG_DELETION_DB_TESTS === '1';

describe.runIf(enabled)("a request's own write while its user deletes their account, against Postgres", async () => {
  // Vitest collects a skipped suite too: probe only when it runs.
  const onPglite = enabled && (await servedByPglite());
  const { getPool, getLockPool } = await import('@/lib/db');
  const { deleteOwnAccount, deletedUserPseudonym } = await import('@/lib/roles/account-deletion');
  const chatRoute = await import('@/app/api/chat/route');
  const sessionsRoute = await import('@/app/api/sessions/route');
  const workflowsRoute = await import('@/app/api/workflows/route');
  const workflowSessionsRoute = await import('@/app/api/workflows/[id]/sessions/route');
  const { executeCreateWorkflow } = await import('@/lib/agent/tools/workflow-builder');
  const decksRoute = await import('@/app/api/decks/route');
  const deckDuplicateRoute = await import('@/app/api/decks/[id]/duplicate/route');
  const dashboardsRoute = await import('@/app/api/dashboards/route');
  const dashboardDuplicateRoute = await import('@/app/api/dashboards/[id]/duplicate/route');
  const dashboardImportRoute = await import('@/app/api/dashboards/import/route');
  const widgetChatRoute = await import('@/app/api/dashboards/[id]/widgets/[widgetId]/chat/route');
  const doubleAgentRoute = await import('@/app/api/double-agent/chat/route');
  const labelsRoute = await import('@/app/api/labels/route');
  const { resolveLabelForAttach } = await import('@/lib/labels/attach');
  const { createScheduledQuery } = await import('@/lib/scheduler/create-scheduled-query');
  const { createToken } = await import('@/lib/mcp-server/tokens');
  const { runAnalysis } = await import('@/lib/mcp-server/tools/run-analysis');
  const { createOrg } = await import('@/lib/orgs/create');
  const { acceptOrgInvite } = await import('@/lib/roles/org-members');
  const pageViewsRoute = await import('@/app/api/page-views/route');
  const sessionViewedRoute = await import('@/app/api/sessions/[id]/viewed/route');
  const sessionPinRoute = await import('@/app/api/sessions/[id]/pin/route');
  const dashboardBookmarkRoute = await import('@/app/api/dashboards/[id]/bookmark/route');
  const workflowBookmarkRoute = await import('@/app/api/workflows/[id]/bookmark/route');
  const { executeMemoryCommand } = await import('@/lib/agent/tools/memory');
  const { executeCheckDataAvailability } = await import('@/lib/agent/tools/scoping');
  const { notifyCommentMentions } = await import('@/lib/comments/notify-mentions');
  const { executeRunZidane, DELETED_ACCOUNT_RUN_ERROR } = await import('@/lib/agent/zidane/run');
  const { runInOrgScope } = await import('@/lib/db/org-context');
  const { settlePendingSteers, DELETED_SENDER_STEER } = await import('@/lib/agent/run-steering');

  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  // Holds the deletion part-way, its lock on the profile taken (see whileDeleting).
  const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const run = crypto.randomUUID().slice(0, 8);
  const q = async <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => (await admin.query<T>(text, params)).rows;
  const email = (who: string) => `self-del-${who}-${run}@example.test`;
  const users: string[] = [];
  const orgs: string[] = [];
  let orgId = '';
  let owner = '';

  /** Where a profile is granted access or owns something: drizzle/0095's tables. */
  const GRANTS = [
    ['org_memberships', 'profile_id'],
    ['sessions', 'user_id'],
    ['session_members', 'user_id'],
    ['workflows', 'user_id'],
    ['workflow_members', 'user_id'],
    ['dashboards', 'user_id'],
    ['decks', 'user_id'],
    ['deck_shares', 'user_id'],
    ['scheduled_queries', 'user_id'],
    ['labels', 'owner_user_id'],
    ['api_tokens', 'user_id'],
    ['session_monitors', 'user_id'],
  ] as const;
  /** The tables with a row granting `id` access or owned by it. */
  async function heldBy(id: string): Promise<string[]> {
    const held: string[] = [];
    for (const [table, column] of GRANTS) {
      if ((await q(`SELECT 1 FROM app.${table} WHERE ${column} = $1 LIMIT 1`, [id])).length > 0) held.push(table);
    }
    return held;
  }
  /**
   * The account's own rows that its deletion deletes, and the runs it
   * starts: drizzle/0096's tables. Refused like a grant where the account's own
   * request writes them, skipped where a write is a side effect (a page view, a
   * read marker) or someone else's request (a notification).
   */
  const PERSONAL = ['agent_memories', 'session_pins', 'deck_themes', 'dashboard_bookmarks', 'workflow_bookmarks', 'data_team_request_drafts', 'runs', 'page_views', 'session_reads', 'notifications'] as const;
  async function personalRowsOf(id: string): Promise<string[]> {
    const held: string[] = [];
    for (const table of PERSONAL) {
      if ((await q(`SELECT 1 FROM app.${table} WHERE user_id = $1 LIMIT 1`, [id])).length > 0) held.push(table);
    }
    return held;
  }

  async function profile(who: string, role: 'owner' | 'member') {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO app.profiles (email, active_org_id) VALUES ($1, $2) RETURNING id`, [email(who), orgId]);
    users.push(id);
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, $3)`, [orgId, id, role]);
    return id;
  }
  /** A member signed in as `who`: the requests below are theirs. */
  async function signedIn(who: string) {
    const id = await profile(who, 'member');
    authUser.current = { id, email: email(who) };
    return id;
  }
  const session = async (userId: string, extra = '') =>
    (await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title${extra ? ', view_access' : ''}) VALUES ($1, $2, 's'${extra ? `, '${extra}'` : ''}) RETURNING id`, [orgId, userId]))[0].id;

  /**
   * The backends waiting on a lock `pid` holds. By backend, not by query: the
   * other suites' backends on this database wait on locks too.
   */
  const blockedBy = async (pid: number) => q<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid]);
  const backendPid = async (client: pg.Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  async function until(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
    for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 25))) {
      if (await check()) return true;
    }
    return false;
  }

  /**
   * Deletes `who`'s account around `write`: the deletion starts first and is
   * held after it has locked the profile and done its deletes, just before it
   * commits (on a sign-in link to their email, locked by `blocker`). `write`
   * then runs as a request authenticated before the deletion, reading the
   * account as it was; once it waits on the deletion's locks (or is done), the
   * deletion commits and the write goes on. Returns what the write returned, or
   * the error it threw.
   */
  async function whileDeleting(who: string, id: string, write: () => Promise<unknown>): Promise<unknown> {
    await q(`INSERT INTO app.auth_verification_tokens (identifier, token_hash, expires) VALUES ($1, $2, now() + interval '1 hour')`, [email(who), `hold-${run}`]);
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM app.auth_verification_tokens WHERE identifier = $1 FOR UPDATE`, [email(who)]);
    const deletion = deleteOwnAccount({ profileId: id, email: email(who), confirmEmail: email(who) });
    deletion.catch(() => {});
    try {
      const blockerPid = await backendPid(blocker);
      let deletionPid = 0;
      expect(await until(async () => ((deletionPid = (await blockedBy(blockerPid))[0]?.pid ?? 0)) > 0, 10_000)).toBe(true);
      let settled = false;
      const result = write().then((value) => value, (err: unknown) => err).finally(() => { settled = true; });
      await until(async () => settled || (await blockedBy(deletionPid)).length > 0, 10_000);
      await blocker.query('COMMIT');
      await deletion;
      return await result;
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await deletion.catch(() => {});
    }
  }
  /** Postgres's refusal from drizzle/0095: 23503, the profile deleted. */
  function refusedAsDeleted(result: unknown): boolean {
    for (let err = result; err instanceof Error; err = err.cause) {
      if ((err as { code?: unknown }).code === '23503' && /profile .* is deleted/.test(err.message)) return true;
    }
    return false;
  }

  const req = (method: string, url: string, body?: unknown) =>
    new NextRequest(url, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
  const params = <P,>(p: P) => ({ params: Promise.resolve(p) });

  beforeAll(async () => {
    if (onPglite) return;
    await admin.connect();
    await blocker.connect();
    [{ id: orgId }] = await q<{ id: string }>(`INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id`, [`self-del-${run}`, `Self del ${run}`]);
    orgs.push(orgId);
    scope.orgId = orgId;
    owner = await profile('owner', 'owner');
  });

  beforeEach((ctx) => {
    ctx.skip(onPglite, PGLITE_SKIP);
    multiTenant.current = false;
  });

  afterAll(async () => {
    if (onPglite) return;
    for (const table of ['decks', 'dashboards', 'workflows', 'scheduled_queries', 'labels', 'api_tokens', 'notifications', 'page_views', 'sessions', 'org_invites', 'audit_events', 'org_memberships']) {
      await q(`DELETE FROM app.${table} WHERE org_id = ANY($1)`, [orgs]);
    }
    await q(`DELETE FROM app.audit_events WHERE actor_email = ANY($1)`, [users.map(deletedUserPseudonym)]);
    await q(`DELETE FROM app.pending_audit_rewrites WHERE profile_id = ANY($1)`, [users]);
    await q(`DELETE FROM app.auth_verification_tokens WHERE token_hash = $1`, [`hold-${run}`]);
    await q(`DELETE FROM app.organizations WHERE id = ANY($1) OR created_by = ANY($2)`, [orgs, users]);
    await q(`DELETE FROM app.profiles WHERE id = ANY($1)`, [users]);
    await blocker.end();
    await admin.end();
    await getPool().end();
    await getLockPool().end();
  });

  it('sending in an org-viewable chat does not join it', async () => {
    const x = await signedIn('chat-join');
    const sessionId = await session(owner, 'org');
    const result = await whileDeleting('chat-join', x, () => chatRoute.POST(req('POST', 'http://localhost/api/chat', { message: 'hi', sessionId })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('sending a first message does not start a chat they own', async () => {
    const x = await signedIn('chat-new');
    const result = await whileDeleting('chat-new', x, () => chatRoute.POST(req('POST', 'http://localhost/api/chat', { message: 'hi' })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating a chat does not', async () => {
    const x = await signedIn('session-new');
    const result = await whileDeleting('session-new', x, () => sessionsRoute.POST(req('POST', 'http://localhost/api/sessions', { title: 't' })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('forking a chat does not', async () => {
    const x = await signedIn('session-fork');
    const sessionId = await session(owner, 'org');
    const result = await whileDeleting('session-fork', x, () => sessionsRoute.POST(req('POST', 'http://localhost/api/sessions', { forkFromSessionId: sessionId })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating a workflow does not', async () => {
    const x = await signedIn('workflow-new');
    const body = { name: 'w', system_prompt: 'p', allowed_tools: [], visibility: 'private' };
    const result = await whileDeleting('workflow-new', x, () => workflowsRoute.POST(req('POST', 'http://localhost/api/workflows', body)));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it("the agent's create_workflow does not", async () => {
    const x = await signedIn('workflow-agent');
    const result = await whileDeleting('workflow-agent', x, () => executeCreateWorkflow(x, orgId, { name: 'w', system_prompt: 'p', allowed_tools: [], is_public: false }));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it("opening a workflow's app does not start a chat they own", async () => {
    const x = await signedIn('workflow-session');
    const [{ id: workflowId }] = await q<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt, visibility) VALUES ($1, $2, 'w', 'p', 'org') RETURNING id`, [orgId, owner]);
    await q(`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflowId, owner]);
    const result = await whileDeleting('workflow-session', x, () =>
      workflowSessionsRoute.POST(req('POST', `http://localhost/api/workflows/${workflowId}/sessions`), params({ id: workflowId })),
    );
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('the agent builder does not start a chat they own', async () => {
    const x = await signedIn('builder');
    const result = await whileDeleting('builder', x, () => doubleAgentRoute.POST(req('POST', 'http://localhost/api/double-agent/chat', { message: 'build' })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating a deck does not', async () => {
    const x = await signedIn('deck-new');
    const result = await whileDeleting('deck-new', x, () => decksRoute.POST(req('POST', 'http://localhost/api/decks', { title: 'd' })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('duplicating a deck shared with them does not', async () => {
    const x = await signedIn('deck-dup');
    const [{ id: deckId }] = await q<{ id: string }>(`INSERT INTO app.decks (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'deck') RETURNING id`, [orgId, owner, await session(owner)]);
    await q(`INSERT INTO app.deck_shares (deck_id, user_id, role) VALUES ($1, $2, 'viewer')`, [deckId, x]);
    const result = await whileDeleting('deck-dup', x, () => deckDuplicateRoute.POST(req('POST', `http://localhost/api/decks/${deckId}/duplicate`), params({ id: deckId })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating a dashboard does not', async () => {
    const x = await signedIn('dash-new');
    const result = await whileDeleting('dash-new', x, () => dashboardsRoute.POST(req('POST', 'http://localhost/api/dashboards', { title: 'd' })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  /** An org-viewable dashboard of the owner's, with one table widget that has a query and rows. */
  async function orgDashboard() {
    const [{ id: dashboardId }] = await q<{ id: string }>(
      `INSERT INTO app.dashboards (org_id, user_id, session_id, title, view_access) VALUES ($1, $2, $3, 'dash', 'org') RETURNING id`,
      [orgId, owner, await session(owner)],
    );
    const [{ id: widgetId }] = await q<{ id: string }>(
      `INSERT INTO app.dashboard_widgets (dashboard_id, type, title, config, position, query) VALUES ($1, 'table', 'w', $2, $3, 'SELECT 1') RETURNING id`,
      [dashboardId, JSON.stringify({ columns: ['a'], rows: [{ a: 1 }] }), JSON.stringify({ x: 0, y: 0, w: 4, h: 3 })],
    );
    return { dashboardId, widgetId };
  }
  /** An org-visible app of the owner's. */
  async function orgWorkflow() {
    const [{ id: workflowId }] = await q<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt, visibility) VALUES ($1, $2, 'w', 'p', 'org') RETURNING id`, [orgId, owner]);
    await q(`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflowId, owner]);
    return workflowId;
  }

  it('duplicating an org-viewable dashboard does not', async () => {
    const x = await signedIn('dash-dup');
    const { dashboardId } = await orgDashboard();
    const result = await whileDeleting('dash-dup', x, () =>
      dashboardDuplicateRoute.POST(req('POST', `http://localhost/api/dashboards/${dashboardId}/duplicate`), params({ id: dashboardId })),
    );
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('importing a dashboard does not', async () => {
    const x = await signedIn('dash-import');
    const manifest = { formatVersion: 1, dashboard: { title: 'imported' }, widgets: [] };
    const result = await whileDeleting('dash-import', x, () => dashboardImportRoute.POST(req('POST', 'http://localhost/api/dashboards/import', manifest)));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it("discussing a dashboard widget does not start a chat they own", async () => {
    const x = await signedIn('widget-chat');
    const { dashboardId, widgetId } = await orgDashboard();
    const result = await whileDeleting('widget-chat', x, () =>
      widgetChatRoute.POST(req('POST', `http://localhost/api/dashboards/${dashboardId}/widgets/${widgetId}/chat`), params({ id: dashboardId, widgetId })),
    );
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating a label does not', async () => {
    const x = await signedIn('label-new');
    const result = await whileDeleting('label-new', x, () => labelsRoute.POST(req('POST', 'http://localhost/api/labels', { name: `l-${run}` })));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('attaching a new label by name does not create it as theirs', async () => {
    const x = await signedIn('label-attach');
    const result = await whileDeleting('label-attach', x, () => resolveLabelForAttach({ name: `la-${run}` }, { id: x, email: email('label-attach') }, orgId));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('scheduling a query does not', async () => {
    const x = await signedIn('schedule');
    const body = { name: 'n', sqlQuery: 'SELECT 1', cronExpression: '0 9 5 * *', scheduleLabel: 'monthly', timezone: 'UTC', thresholdMetric: 'row_count', thresholdOperator: 'gt', thresholdValue: 0 };
    const result = await whileDeleting('schedule', x, () => createScheduledQuery(body, { userId: x, orgId }));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating an API token does not', async () => {
    const x = await signedIn('token');
    const result = await whileDeleting('token', x, () => createToken(x, orgId, 't'));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it("an MCP analysis on their token does not start a chat they own", async () => {
    const x = await signedIn('mcp');
    const auth = { tokenId: crypto.randomUUID(), userId: x, orgId, email: email('mcp') };
    const result = await whileDeleting('mcp', x, () => runAnalysis({ query: 'how many?' }, auth, 'http://localhost'));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('creating an organization does not make them its owner', async () => {
    multiTenant.current = true;
    const x = await signedIn('org-new');
    const slug = `self-del-new-${run}`;
    const result = await whileDeleting('org-new', x, () => createOrg({ id: x, email: email('org-new') }, { name: 'New org', slug }));
    expect(await heldBy(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
    expect(await q(`SELECT 1 FROM app.organizations WHERE slug = $1`, [slug])).toEqual([]);
  });

  it('accepting an invite to another org does not join it', async () => {
    const x = await signedIn('invite');
    const [{ id: otherOrg }] = await q<{ id: string }>(`INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id`, [`self-del-other-${run}`, `Other ${run}`]);
    orgs.push(otherOrg);
    const [{ id: inviteId }] = await q<{ id: string }>(`INSERT INTO app.org_invites (org_id, email, role) VALUES ($1, $2, 'member') RETURNING id`, [otherOrg, email('invite')]);
    const result = await whileDeleting('invite', x, () => acceptOrgInvite(email('invite'), inviteId));
    // Already safe before the trigger: the deletion deletes the invite under the role lock the accept waits on.
    expect(result).toBeInstanceOf(Error);
    expect(await heldBy(x)).toEqual([]);
  });

  it('every table that grants or owns refuses a row for a deleted profile, and ownership moving to one', async () => {
    const x = await signedIn('tables');
    await deleteOwnAccount({ profileId: x, email: email('tables'), confirmEmail: email('tables') });
    const sessionId = await session(owner);
    const [{ id: workflowId }] = await q<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt) VALUES ($1, $2, 'w', 'p') RETURNING id`, [orgId, owner]);
    const [{ id: deckId }] = await q<{ id: string }>(`INSERT INTO app.decks (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'd') RETURNING id`, [orgId, owner, sessionId]);
    const inserts: Record<(typeof GRANTS)[number][0], [string, unknown[]]> = {
      org_memberships: [`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'member')`, [orgId, x]],
      sessions: [`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's')`, [orgId, x]],
      session_members: [`INSERT INTO app.session_members (session_id, user_id, role) VALUES ($1, $2, 'editor')`, [sessionId, x]],
      workflows: [`INSERT INTO app.workflows (org_id, user_id, name, system_prompt) VALUES ($1, $2, 'w', 'p')`, [orgId, x]],
      workflow_members: [`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflowId, x]],
      dashboards: [`INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'd')`, [orgId, x, sessionId]],
      decks: [`INSERT INTO app.decks (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'd')`, [orgId, x, sessionId]],
      deck_shares: [`INSERT INTO app.deck_shares (deck_id, user_id, role) VALUES ($1, $2, 'viewer')`, [deckId, x]],
      scheduled_queries: [
        `INSERT INTO app.scheduled_queries (org_id, user_id, name, sql_query, cron_expression, schedule_label, threshold_metric, threshold_operator, threshold_value)
         VALUES ($1, $2, 'n', 'SELECT 1', '0 9 * * *', 'daily', 'row_count', 'gt', 0)`,
        [orgId, x],
      ],
      labels: [`INSERT INTO app.labels (org_id, owner_user_id, name) VALUES ($1, $2, $3)`, [orgId, x, `t-${run}`]],
      api_tokens: [`INSERT INTO app.api_tokens (org_id, user_id, name, prefix, token_hash) VALUES ($1, $2, 't', 'p', $3)`, [orgId, x, `h-${run}`]],
      session_monitors: [
        `INSERT INTO app.session_monitors (org_id, session_id, user_id, name, instructions, connection_ids, model, story_blocks, cron_expression, schedule_label, timezone, slot_times, ends_at)
         VALUES ($1, $2, $3, 'm', 'i', '{}', 'test', true, '0 9 * * *', 'daily', 'UTC', ARRAY[now()], now() + interval '1 day')`,
        [orgId, sessionId, x],
      ],
    };
    for (const [table, [text, values]] of Object.entries(inserts)) {
      await expect(q(text, values), table).rejects.toMatchObject({ code: '23503', message: expect.stringMatching(/is deleted/) });
    }
    await expect(q(`UPDATE app.workflows SET user_id = $1 WHERE id = $2`, [x, workflowId])).rejects.toMatchObject({ code: '23503' });
    expect(await heldBy(x)).toEqual([]);
  });

  it('a deletion that starts while a create holds the profile waits for it, then hands the content over', async () => {
    const x = await signedIn('holds');
    const writer = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await writer.connect();
    try {
      await writer.query('BEGIN');
      const [{ id: workflowId }] = (await writer.query<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt) VALUES ($1, $2, 'w', 'p') RETURNING id`, [orgId, x])).rows;
      await writer.query(`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflowId, x]);
      const deletion = deleteOwnAccount({ profileId: x, email: email('holds'), confirmEmail: email('holds') });
      // The deletion waits on the profile's row lock until the create commits.
      const writerPid = await backendPid(writer);
      expect(await until(async () => (await blockedBy(writerPid)).length > 0, 10_000)).toBe(true);
      await writer.query('COMMIT');
      await deletion;
      expect(await heldBy(x)).toEqual([]);
      expect(await q(`SELECT user_id FROM app.workflows WHERE id = $1`, [workflowId])).toEqual([{ user_id: owner }]);
    } finally {
      await writer.end();
    }
  });

  // The account's own rows, which its deletion promises to delete, and its runs.

  it('a page view is not recorded, and the beacon still answers', async () => {
    const x = await signedIn('page-view');
    const result = await whileDeleting('page-view', x, () => pageViewsRoute.POST(req('POST', 'http://localhost/api/page-views', { path: '/history' })));
    expect(result).toMatchObject({ status: 204 });
    expect(await personalRowsOf(x)).toEqual([]);
  });

  it('opening a chat leaves no read marker, and the request still succeeds', async () => {
    const x = await signedIn('viewed');
    const sessionId = await session(owner, 'org');
    const result = await whileDeleting('viewed', x, () => sessionViewedRoute.POST(req('POST', `http://localhost/api/sessions/${sessionId}/viewed`), params({ id: sessionId })));
    expect(result).toMatchObject({ status: 200 });
    expect(await personalRowsOf(x)).toEqual([]);
  });

  it('pinning a chat is refused', async () => {
    const x = await signedIn('pin');
    const sessionId = await session(owner, 'org');
    const result = await whileDeleting('pin', x, () => sessionPinRoute.PUT(req('PUT', `http://localhost/api/sessions/${sessionId}/pin`), params({ id: sessionId })));
    expect(await personalRowsOf(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('bookmarking a dashboard is refused', async () => {
    const x = await signedIn('bookmark');
    const { dashboardId } = await orgDashboard();
    const result = await whileDeleting('bookmark', x, () => dashboardBookmarkRoute.POST(req('POST', `http://localhost/api/dashboards/${dashboardId}/bookmark`), params({ id: dashboardId })));
    expect(await personalRowsOf(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('bookmarking an app is refused', async () => {
    const x = await signedIn('app-bookmark');
    const workflowId = await orgWorkflow();
    const result = await whileDeleting('app-bookmark', x, () => workflowBookmarkRoute.POST(req('POST', `http://localhost/api/workflows/${workflowId}/bookmark`), params({ id: workflowId })));
    expect(await personalRowsOf(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it("the agent's memory saves nothing", async () => {
    const x = await signedIn('memory');
    const result = await whileDeleting('memory', x, () => executeMemoryCommand(x, orgId, { command: 'create', path: '/memories/notes.md', file_text: 'likes bars' }));
    expect(result).toMatch(/deleted/);
    expect(await personalRowsOf(x)).toEqual([]);
  });

  it("the agent's data-team request draft is refused", async () => {
    const x = await signedIn('draft');
    const sessionId = await session(owner);
    // The run asking, started by the owner: only the draft names x.
    const [{ id: runId }] = await q<{ id: string }>(`INSERT INTO app.runs (org_id, session_id, user_id, status, surface) VALUES ($1, $2, $3, 'completed', 'chat') RETURNING id`, [orgId, sessionId, owner]);
    const ctx = { userId: x, runId, runShow: async () => [], catalogScope: { source: 'org-config' as const, database: 'DB', schemas: ['MARTS'], defaultDatabase: 'DB', defaultSchema: 'MARTS', excludeSchemas: [], excludeSchemaPrefixes: [], dbtOnlyLayers: [] } };
    const result = await whileDeleting('draft', x, () => executeCheckDataAvailability({ question: 'ad spend by keyword', candidate_tables: ['ad_spend'] }, ctx));
    expect(await personalRowsOf(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('a mention notifies the others mentioned, not them, and the comment is not failed', async () => {
    const x = await signedIn('mentioned');
    const y = await profile('mentioned-too', 'member');
    const sessionId = await session(owner, 'org');
    const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO app.messages (session_id, role, content, created_by_user_id) VALUES ($1, 'assistant', 'MRR is up', $2) RETURNING id`, [sessionId, owner]);
    const content = `@${email('mentioned')} @${email('mentioned-too')} look`;
    const [{ id: commentId }] = await q<{ id: string }>(`INSERT INTO app.artifact_comments (message_id, user_id, content) VALUES ($1, $2, $3) RETURNING id`, [messageId, owner, content]);
    const result = await whileDeleting('mentioned', x, () =>
      notifyCommentMentions({ comment: { id: commentId, artifactId: null, messageId, content }, author: { id: owner, email: email('owner') }, orgId }),
    );
    expect(result).toBeUndefined();
    expect(await personalRowsOf(x)).toEqual([]);
    expect(await q(`SELECT user_id FROM app.notifications WHERE comment_id = $1`, [commentId])).toEqual([{ user_id: y }]);
  });

  it('sending in their own chat starts no run', async () => {
    const x = await signedIn('chat-run');
    const sessionId = await session(x);
    const result = await whileDeleting('chat-run', x, () => chatRoute.POST(req('POST', 'http://localhost/api/chat', { message: 'hi', sessionId })));
    expect(await personalRowsOf(x)).toEqual([]);
    expect(refusedAsDeleted(result)).toBe(true);
  });

  it('a run admitted before the deletion is refused at its claim', async () => {
    const x = await signedIn('run-claim');
    const sessionId = await session(x);
    const [{ id: runId }] = await q<{ id: string }>(`INSERT INTO app.runs (org_id, session_id, user_id, status, surface) VALUES ($1, $2, $3, 'pending', 'chat') RETURNING id`, [orgId, sessionId, x]);
    const result = await whileDeleting('run-claim', x, () =>
      runInOrgScope(() => executeRunZidane({ runId, sessionId, userId: x, message: 'hi', history: [], snowflakeConn: null })),
    );
    expect(result).toBeUndefined();
    expect(await q(`SELECT status, error, started_at FROM app.runs WHERE id = $1`, [runId])).toEqual([{ status: 'failed', error: DELETED_ACCOUNT_RUN_ERROR, started_at: null }]);
  });

  it("a run's unread steers are requeued for the others who sent them, and discarded for them", async () => {
    const x = await signedIn('steer');
    const y = await profile('steer-too', 'member');
    const sessionId = await session(owner, 'org');
    const [{ id: runId }] = await q<{ id: string }>(`INSERT INTO app.runs (org_id, session_id, user_id, status, surface) VALUES ($1, $2, $3, 'running', 'chat') RETURNING id`, [orgId, sessionId, owner]);
    const steer = async (from: string) =>
      (await q<{ id: string }>(
        `INSERT INTO app.messages (session_id, role, content, created_by_user_id, metadata) VALUES ($1, 'user', 'and by region?', $2, $3) RETURNING id`,
        [sessionId, from, JSON.stringify({ steer: { runId, status: 'pending' } })],
      ))[0].id;
    const fromX = await steer(x);
    const fromY = await steer(y);
    const result = await whileDeleting('steer', x, () => settlePendingSteers(runId, sessionId, 'requeue', orgId));
    expect(result).toBeUndefined();
    expect(await personalRowsOf(x)).toEqual([]);
    const status = async (id: string) => (await q<{ steer: unknown }>(`SELECT metadata->'steer' AS steer FROM app.messages WHERE id = $1`, [id]))[0].steer;
    expect(await status(fromX)).toMatchObject({ status: 'discarded', reason: DELETED_SENDER_STEER });
    expect(await status(fromY)).toMatchObject({ status: 'requeued' });
    expect(await q(`SELECT user_id, status FROM app.runs WHERE message_id = $1`, [fromY])).toEqual([{ user_id: y, status: 'queued' }]);
  });

  it("a run still going as them can still be updated: the runs trigger checks only a write of user_id", async () => {
    const x = await signedIn('run-updates');
    const sessionId = await session(x);
    const [{ id: runId }] = await q<{ id: string }>(`INSERT INTO app.runs (org_id, session_id, user_id, status, surface) VALUES ($1, $2, $3, 'running', 'chat') RETURNING id`, [orgId, sessionId, x]);
    await deleteOwnAccount({ profileId: x, email: email('run-updates'), confirmEmail: email('run-updates') });
    // The SET lists of every UPDATE of app.runs in src (heartbeat, usage, Slack DM flag, message delete, cancel, sweeps, failure, completion).
    for (const set of [
      `heartbeat_at = now()`,
      `input_tokens = input_tokens + 1, output_tokens = output_tokens + 1, cache_creation_tokens = cache_creation_tokens + 1, cache_read_tokens = cache_read_tokens + 1`,
      `notify_on_complete = false`,
      `message_id = NULL`,
      `status = 'running', started_at = now()`,
      `status = 'failed', error = 'e', completed_at = now()`,
      `status = 'cancelled', completed_at = now()`,
      `status = 'completed', completed_at = now()`,
    ]) {
      expect(await q(`UPDATE app.runs SET ${set} WHERE id = $1 RETURNING user_id`, [runId]), set).toEqual([{ user_id: x }]);
    }
  });

  it('every personal table refuses or skips a row for a deleted profile', async () => {
    const x = await signedIn('personal');
    await deleteOwnAccount({ profileId: x, email: email('personal'), confirmEmail: email('personal') });
    const sessionId = await session(owner);
    const { dashboardId } = await orgDashboard();
    const workflowId = await orgWorkflow();
    const [{ id: runId }] = await q<{ id: string }>(`INSERT INTO app.runs (org_id, session_id, user_id, status, surface) VALUES ($1, $2, $3, 'completed', 'chat') RETURNING id`, [orgId, sessionId, owner]);
    const refused: Record<string, [string, unknown[]]> = {
      agent_memories: [`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/a', 'a')`, [orgId, x]],
      session_pins: [`INSERT INTO app.session_pins (org_id, user_id, session_id) VALUES ($1, $2, $3)`, [orgId, x, sessionId]],
      deck_themes: [`INSERT INTO app.deck_themes (org_id, user_id, name, theme) VALUES ($1, $2, 't', '{}')`, [orgId, x]],
      dashboard_bookmarks: [`INSERT INTO app.dashboard_bookmarks (user_id, dashboard_id) VALUES ($1, $2)`, [x, dashboardId]],
      workflow_bookmarks: [`INSERT INTO app.workflow_bookmarks (user_id, workflow_id) VALUES ($1, $2)`, [x, workflowId]],
      data_team_request_drafts: [`INSERT INTO app.data_team_request_drafts (run_id, user_id, title, description, expires_at) VALUES ($1, $2, 't', 'd', now())`, [runId, x]],
      runs: [`INSERT INTO app.runs (org_id, session_id, user_id, status, surface) VALUES ($1, $2, $3, 'pending', 'chat')`, [orgId, sessionId, x]],
    };
    for (const [table, [text, values]] of Object.entries(refused)) {
      await expect(q(text, values), table).rejects.toMatchObject({ code: '23503', message: expect.stringMatching(/is deleted/) });
    }
    const skipped: Record<string, [string, unknown[]]> = {
      page_views: [`INSERT INTO app.page_views (org_id, user_id, visited_path) VALUES ($1, $2, '/') RETURNING 1`, [orgId, x]],
      session_reads: [`INSERT INTO app.session_reads (org_id, user_id, session_id) VALUES ($1, $2, $3) RETURNING 1`, [orgId, x, sessionId]],
      notifications: [`INSERT INTO app.notifications (org_id, user_id, type, title, body) VALUES ($1, $2, 'comment_mention', 't', 'b'), ($1, $3, 'comment_mention', 't', 'b') RETURNING user_id`, [orgId, x, owner]],
    };
    for (const [table, [text, values]] of Object.entries(skipped)) {
      expect(await q(text, values), table).toEqual(table === 'notifications' ? [{ user_id: owner }] : []);
    }
    await expect(q(`UPDATE app.runs SET user_id = $1 WHERE id = $2`, [x, runId])).rejects.toMatchObject({ code: '23503' });
    expect(await personalRowsOf(x)).toEqual([]);
  });
});
