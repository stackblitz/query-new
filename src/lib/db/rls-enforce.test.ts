import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Row-level security, enforced. Opt-in: runs only with
// RLS_TEST_DATABASE_URL set to a migrated, throwaway database and a superuser
// to reach it; see docs/DEBUGGING.md ("Row-level security"). Skipped otherwise,
// so the default `npx vitest run` never touches a database.
//
// The suite does what turning RLS on for real would: it enables and forces RLS
// on every table with an org_isolation policy (drizzle/0075_rls_policies.sql),
// connects the app as a role that neither owns the tables nor bypasses RLS, and
// sets DB_RLS=enforce. Then it seeds two orgs and calls the app's own data
// access as org A. It disables RLS again, drops the role and removes its rows
// when done.

const ADMIN_URL = process.env.RLS_TEST_DATABASE_URL;
const APP_ROLE = 'query_app_rls';

// Stand-ins for what a test can't do for real (a signed-in session, a cookie
// jar, an LLM judge, a cron timer). The rest of each path is the app's own. The
// wrappers record the org scope a call ran in (currentOrg), for paths whose
// tables have no policy to fail on.
const mocks = vi.hoisted(() => ({
  viewer: null as null | { id: string; email: string; actingOrgId: string },
  admin: null as null | { email: string; profileId: string; orgId: string; authSessionId?: string },
  cookies: new Map<string, string>(),
  branding: null as null | Record<string, unknown>,
  /** Sign-in domains to allow instead of the configured ones (the seeds' example.com). */
  allowedDomains: null as null | string[],
  scopes: { branding: [] as unknown[], pack: [] as unknown[], setupDone: [] as unknown[], judge: [] as unknown[] },
}));
vi.mock('@/lib/db/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/helpers')>()),
  getAuthenticatedUser: async () => mocks.viewer,
}));
vi.mock('@/lib/auth/config', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/config')>();
  return {
    ...real,
    getAuthSettings: async (...args: Parameters<typeof real.getAuthSettings>) => {
      const settings = await real.getAuthSettings(...args);
      return mocks.allowedDomains ? { ...settings, allowedEmailDomains: mocks.allowedDomains, allowedEmails: [] } : settings;
    },
  };
});
vi.mock('@/lib/auth/require-admin', () => ({ requireAdmin: async () => mocks.admin }));
// next-auth can't load outside Next (its 'next/server' import); no path here signs in through it.
vi.mock('@/auth', () => ({ auth: async () => null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mocks.cookies.has(name) ? { name, value: mocks.cookies.get(name) } : undefined),
    set: (name: string, value: string) => void mocks.cookies.set(name, value),
  }),
}));
vi.mock('node-cron', () => ({ default: { schedule: () => {} } }));
// The org config cache subscribes for invalidations; unit tests may not LISTEN.
vi.mock('@/lib/db/pg-notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/pg-notify')>()),
  subscribeToOrgConfigChanges: () => () => {},
  subscribeToProfileAccessChanges: () => () => {},
}));
vi.mock('@/lib/org-config/get-branding', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/org-config/get-branding')>();
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    getBranding: async (orgId: string) => {
      mocks.scopes.branding.push(currentOrg());
      return { ...(await real.getBranding(orgId)), ...mocks.branding };
    },
  };
});
vi.mock('@/lib/org-config/bootstrap', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/org-config/bootstrap')>();
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    ...real,
    bootstrapOrgConfigPack: (spec?: string) => {
      mocks.scopes.pack.push(currentOrg());
      return real.bootstrapOrgConfigPack(spec);
    },
  };
});
vi.mock('@/lib/auth/setup', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/setup')>();
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    ...real,
    // Recorded once done: the last step of the startup chain.
    announceSetupLink: async () => {
      const scope = currentOrg();
      await real.announceSetupLink().finally(() => mocks.scopes.setupDone.push(scope));
    },
  };
});
vi.mock('@/lib/agent/time-saved-judge', async () => {
  const { currentOrg } = await import('@/lib/db/org-context');
  return {
    judgeSession: async (sessionId: string) => {
      mocks.scopes.judge.push({ sessionId, scope: currentOrg() });
      return {
        isAnalytical: true,
        answerQuality: 'good',
        complexityTier: 'standard',
        hoursSaved: 1,
        signals: {},
        rationale: 'rls test',
        judgeModel: 'rls-test',
        rubricVersion: 'rls-test',
      };
    },
  };
});

type Db = typeof import('@/lib/db');
type Schema = typeof import('@/lib/db/schema');
type OrgContext = typeof import('@/lib/db/org-context');

const A = { org: randomUUID(), user: randomUUID(), session: randomUUID(), label: randomUUID(), dashboard: randomUUID(), run: randomUUID() };
const B = { org: randomUUID(), user: randomUUID(), session: randomUUID(), label: randomUUID(), dashboard: randomUUID(), run: randomUUID() };
const ORGS = [A.org, B.org];
const SINGLE_ORG_ID = '00000000-0000-0000-0000-000000000001';
// A marker for the rows this suite writes outside A and B (the deployment org's, a new org's).
const RUN = randomUUID().slice(0, 8);
const email = (who: string) => `rls-${who}-${RUN}@example.com`;
const extraProfiles: string[] = [];
const createdOrgs: string[] = [];
const publicDashboard = randomUUID();

describe.skipIf(!ADMIN_URL)('row-level security, enforced', () => {
  let admin: pg.Client;
  let rlsTables: string[];
  let orgIsolated: string[];
  let dbm: Db;
  let s: Schema;
  let ctx: OrgContext;
  let drizzle: typeof import('drizzle-orm');
  /** Why RLS can't apply to the app's connection, when it can't: every test fails with it. */
  let rlsBypassed: string | undefined;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();

    // cross_org_only: the deployment-level tables only cross-org work may touch (drizzle/0084).
    const { rows } = await admin.query<{ tablename: string; policyname: string }>(
      `SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'app' AND policyname IN ('org_isolation', 'cross_org_only') ORDER BY 1`,
    );
    rlsTables = rows.map((r) => r.tablename);
    orgIsolated = rows.filter((r) => r.policyname === 'org_isolation').map((r) => r.tablename);
    if (rlsTables.length === 0) throw new Error('No org_isolation policies: migrate this database first (node scripts/migrate.mjs)');

    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE}' NOSUPERUSER NOBYPASSRLS;
      END IF;
    END $$`);
    await admin.query(`GRANT USAGE ON SCHEMA app TO ${APP_ROLE}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO ${APP_ROLE}`);
    await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO ${APP_ROLE}`);
    for (const table of rlsTables) {
      await admin.query(`ALTER TABLE app."${table}" ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY`);
    }

    // Seeded as the superuser, which RLS never applies to.
    for (const o of [A, B]) {
      const tag = o === A ? 'a' : 'b';
      await admin.query(`INSERT INTO app.organizations (id, name, slug) VALUES ($1, $2, $3)`, [o.org, `RLS ${tag}`, `rls-${tag}-${o.org.slice(0, 8)}`]);
      await admin.query(`INSERT INTO app.profiles (id, email, active_org_id) VALUES ($1, $2, $3)`, [o.user, `rls-${tag}-${o.user.slice(0, 8)}@example.com`, o.org]);
      await admin.query(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'member')`, [o.org, o.user]);
      await admin.query(`INSERT INTO app.sessions (id, org_id, user_id, title) VALUES ($1, $2, $3, $4)`, [o.session, o.org, o.user, `session ${tag}`]);
      await admin.query(`INSERT INTO app.labels (id, org_id, owner_user_id, name) VALUES ($1, $2, $3, $4)`, [o.label, o.org, o.user, `label ${tag}`]);
      await admin.query(`INSERT INTO app.session_labels (session_id, label_id) VALUES ($1, $2)`, [o.session, o.label]);
      await admin.query(`INSERT INTO app.dashboards (id, org_id, user_id, session_id, title) VALUES ($1, $2, $3, $4, $5)`, [o.dashboard, o.org, o.user, o.session, `dashboard ${tag}`]);
      await admin.query(`INSERT INTO app.notifications (org_id, user_id, type, title, body) VALUES ($1, $2, 'test', $3, 'body')`, [o.org, o.user, `notification ${tag}`]);
      await admin.query(`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/notes.md', $3)`, [o.org, o.user, `memory ${tag}`]);
      await admin.query(
        `INSERT INTO app.runs (id, org_id, session_id, user_id, status, started_at) VALUES ($1, $2, $3, $4, 'running', now() - interval '2 hours')`,
        [o.run, o.org, o.session, o.user],
      );
    }

    const appUrl = new URL(ADMIN_URL!);
    appUrl.username = APP_ROLE;
    appUrl.password = APP_ROLE;
    process.env.DATABASE_URL = appUrl.toString();
    process.env.DB_RLS = 'enforce';
    delete process.env.DATABASE_SSL;
    globalThis._pgPool = undefined;

    dbm = await import('@/lib/db');
    s = await import('@/lib/db/schema');
    ctx = await import('@/lib/db/org-context');
    drizzle = await import('drizzle-orm');

    // A superuser or BYPASSRLS role skips every policy, and a test that only
    // checks what a query finds then passes with RLS doing nothing (a -t run
    // that leaves out the role test below, say). PGlite, for one, ignores the
    // URL's user and always connects as its superuser.
    const { rows: [role] } = await dbm.getPool().query<{ who: string; login: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT current_user AS who, session_user AS login, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    const exempt = [role.rolsuper && 'a superuser', role.rolbypassrls && 'BYPASSRLS'].filter(Boolean);
    if (exempt.length > 0) {
      const as = role.who === role.login ? `"${role.who}"` : `"${role.who}" (logged in as "${role.login}")`;
      const fix =
        role.login === APP_ROLE
          ? `The role ${APP_ROLE} already existed with that attribute: drop it and rerun.`
          : `The server connected it as "${role.login}" instead of the URL's "${APP_ROLE}" (PGlite always connects as its superuser): ` +
            'point RLS_TEST_DATABASE_URL at a server that connects as the user its URL names.';
      rlsBypassed =
        `RLS does not apply to the app's connection: it runs as ${as}, which is ${exempt.join(' and ')}, ` +
        `so every policy is bypassed and no test here can show RLS working. ${fix}`;
    }
  }, 30_000);

  beforeEach(() => {
    if (rlsBypassed) throw new Error(rlsBypassed);
  });

  afterAll(async () => {
    if (!admin) return;
    // RLS off first, so a failure ending the pool can't leave it enabled.
    for (const table of rlsTables ?? []) {
      await admin.query(`ALTER TABLE app."${table}" NO FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY`);
    }
    await dbm?.getPool().end().catch(() => {});
    globalThis._pgPool = undefined;
    await globalThis._pgLockPool?.end().catch(() => {});
    globalThis._pgLockPool = undefined;
    const sessionIds = [A.session, B.session];
    const orgs = [...ORGS, ...createdOrgs];
    await admin.query(`DELETE FROM app.run_events WHERE run_id IN (SELECT id FROM app.runs WHERE org_id = ANY($1))`, [ORGS]);
    await admin.query(`DELETE FROM app.session_labels WHERE session_id = ANY($1)`, [sessionIds]);
    await admin.query(`DELETE FROM app.dashboard_labels WHERE dashboard_id = $1`, [publicDashboard]);
    for (const table of [
      'notifications', 'agent_memories', 'time_saved_estimates', 'claude_calls', 'eval_runs', 'dashboards', 'labels', 'runs', 'sessions',
      'audit_events', 'mcp_audit_log', 'warehouse_query_log', 'org_invites', 'org_memberships', 'org_config_versions', 'api_tokens',
      'platform_org_limits', 'org_secrets', 'org_data_keys', 'eval_case_overrides', 'connection_state',
    ]) {
      await admin.query(`DELETE FROM app."${table}" WHERE org_id = ANY($1)`, [orgs]);
    }
    // The deployment org's rows this suite wrote, by their marker.
    await admin.query(`DELETE FROM app.audit_events WHERE org_id = $1 AND (actor_email LIKE $2 OR target LIKE $2)`, [SINGLE_ORG_ID, `%-${RUN}@example.com`]);
    await admin.query(`DELETE FROM app.mcp_audit_log WHERE user_agent = $1`, [`rls-test-${RUN}`]);
    await admin.query(`DELETE FROM app.org_invites WHERE email LIKE $1`, [`%-${RUN}@example.com`]);
    await admin.query(`DELETE FROM app.org_config_versions WHERE org_id = $1 AND created_by = 'bootstrap:pack'`, [SINGLE_ORG_ID]);
    await admin.query(`DELETE FROM app.auth_verification_tokens WHERE identifier = 'setup:install'`);
    await admin.query(`DELETE FROM app.org_memberships WHERE profile_id IN (SELECT id FROM app.profiles WHERE email LIKE $1)`, [`%-${RUN}@example.com`]);
    await admin.query(`DELETE FROM app.profiles WHERE id = ANY($1) OR email LIKE $2`, [[A.user, B.user, ...extraProfiles], `%-${RUN}@example.com`]);
    await admin.query(`DELETE FROM app.organizations WHERE id = ANY($1)`, [orgs]);
    await admin.query(`DROP OWNED BY ${APP_ROLE}`);
    await admin.query(`DROP ROLE ${APP_ROLE}`);
    await admin.end();
  });

  /** Of `ids`, the ones a query sees: seeded rows only, so other data in the database can't skew a count. */
  const seen = (rows: { id: string }[], ids: string[]) => rows.map((r) => r.id).filter((id) => ids.includes(id)).sort();
  const asA = <T>(fn: () => T | PromiseLike<T>) => ctx.runWithOrg(A.org, fn);
  const superuserCount = async (sql: string, params: unknown[]) => Number((await admin.query(sql, params)).rows[0].count);

  it('connects as a role RLS applies to', async () => {
    const { rows } = await dbm.getPool().query(`SELECT current_user AS who, (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS exempt`);
    expect(rows[0]).toEqual({ who: APP_ROLE, exempt: false });
  });

  // The tables with org_id the migration leaves without a policy, on purpose
  // (its header, "Not covered"): they hold org administration rather than org
  // content and are read before a request's org is known (resolving it, the org
  // switcher, invite and domain matching at sign-in).
  const NOT_COVERED = ['org_memberships', 'org_domains', 'org_invites', 'org_config_versions', 'org_secrets'];

  it('has an org_isolation policy on every app table with org_id, except the documented ones', async () => {
    const { rows } = await admin.query<{ table_name: string }>(
      `SELECT c.table_name FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'app' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE'`,
    );
    const orgTables = rows.map((r) => r.table_name).sort();
    // A new org_id table fails here until it gets a policy or an entry in NOT_COVERED.
    expect(orgTables.filter((t) => !NOT_COVERED.includes(t))).toEqual([...orgIsolated].sort());
    // And an entry that no longer names an org_id table without a policy is stale.
    expect(NOT_COVERED.filter((t) => !orgTables.includes(t) || orgIsolated.includes(t))).toEqual([]);
  });

  it('has an org_isolation policy on the monitor tables', () => {
    expect(orgIsolated).toEqual(expect.arrayContaining(['session_monitors', 'session_monitor_slots']));
  });

  it('a query missing its org filter returns only the scoped org\'s rows', async () => {
    const { db } = dbm;
    const { inArray } = drizzle;
    await asA(async () => {
      expect(seen(await db.select({ id: s.sessions.id }).from(s.sessions), [A.session, B.session])).toEqual([A.session]);
      expect(seen(await db.select({ id: s.labels.id }).from(s.labels), [A.label, B.label])).toEqual([A.label]);
      expect(seen(await db.select({ id: s.dashboards.id }).from(s.dashboards), [A.dashboard, B.dashboard])).toEqual([A.dashboard]);
      expect(seen(await db.select({ id: s.runs.id }).from(s.runs).where(inArray(s.runs.id, [A.run, B.run])), [A.run, B.run])).toEqual([A.run]);
      const notes = await db.select({ title: s.notifications.title }).from(s.notifications).where(inArray(s.notifications.userId, [A.user, B.user]));
      expect(notes.map((n) => n.title)).toEqual(['notification a']);
      const memories = await db.select({ content: s.agentMemories.content }).from(s.agentMemories).where(inArray(s.agentMemories.userId, [A.user, B.user]));
      expect(memories.map((m) => m.content)).toEqual(['memory a']);
    });
  });

  it('the app\'s own reads find their org\'s rows', async () => {
    const { findLabelById, findLabelByName } = await import('@/lib/labels/queries');
    const { getSessionAccess } = await import('@/lib/sessions/access');
    const { executeMemoryCommand } = await import('@/lib/agent/tools/memory');
    await asA(async () => {
      expect((await findLabelById(A.label, A.org))?.name).toBe('label a');
      expect((await findLabelByName('label a', A.org))?.id).toBe(A.label);
      expect((await getSessionAccess(A.session, A.user, A.org))?.title).toBe('session a');
      expect(await executeMemoryCommand(A.user, A.org, { command: 'view', path: '/memories/notes.md' })).toContain('memory a');
    });
  });

  it('an org filter naming another org finds nothing', async () => {
    const { findLabelById, findLabelByName } = await import('@/lib/labels/queries');
    const { getSessionAccess } = await import('@/lib/sessions/access');
    const { executeMemoryCommand } = await import('@/lib/agent/tools/memory');
    await asA(async () => {
      expect(await findLabelById(B.label, B.org)).toBeNull();
      expect(await findLabelByName('label b', B.org)).toBeNull();
      expect(await getSessionAccess(B.session, B.user, B.org)).toBeNull();
      expect(await executeMemoryCommand(B.user, B.org, { command: 'view', path: '/memories/notes.md' })).not.toContain('memory b');
    });
    // The rows are there: the same calls across orgs find them.
    await ctx.runCrossOrg('test', async () => {
      expect((await findLabelById(B.label, B.org))?.name).toBe('label b');
      expect((await getSessionAccess(B.session, B.user, B.org))?.title).toBe('session b');
      expect(await executeMemoryCommand(B.user, B.org, { command: 'view', path: '/memories/notes.md' })).toContain('memory b');
    });
  });

  it('a join through a table without org_id stops at the other org\'s rows', async () => {
    const { getLabelsForSessions } = await import('@/lib/labels/queries');
    const byId = await asA(() => getLabelsForSessions([A.session, B.session]));
    expect([...byId.keys()]).toEqual([A.session]);
  });

  it('writes into another org are refused or touch nothing', async () => {
    const { db } = dbm;
    const { eq } = drizzle;
    await asA(async () => {
      await expect(
        db.insert(s.notifications).values({ orgId: B.org, userId: B.user, type: 'test', title: 'planted', body: 'x' }),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
      const updated = await db.update(s.dashboards).set({ title: 'hijacked' }).where(eq(s.dashboards.id, B.dashboard)).returning({ id: s.dashboards.id });
      expect(updated).toEqual([]);
      const deleted = await db.delete(s.labels).where(eq(s.labels.id, B.label)).returning({ id: s.labels.id });
      expect(deleted).toEqual([]);
      // Moving its own row into the other org fails the policy's WITH CHECK.
      await expect(db.update(s.dashboards).set({ orgId: B.org }).where(eq(s.dashboards.id, A.dashboard))).rejects.toMatchObject({ cause: { code: '42501' } });
    });
    const { executeMemoryCommand } = await import('@/lib/agent/tools/memory');
    const created = await asA(() => executeMemoryCommand(B.user, B.org, { command: 'create', path: '/memories/planted.md', file_text: 'x' }));
    expect(created).toMatch(/error/i);

    expect(await superuserCount(`SELECT count(*) FROM app.notifications WHERE title = 'planted'`, [])).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.dashboards WHERE id = $1 AND title = 'dashboard b'`, [B.dashboard])).toBe(1);
    expect(await superuserCount(`SELECT count(*) FROM app.dashboards WHERE id = $1 AND org_id = $2`, [A.dashboard, A.org])).toBe(1);
    expect(await superuserCount(`SELECT count(*) FROM app.labels WHERE id = $1`, [B.label])).toBe(1);
    expect(await superuserCount(`SELECT count(*) FROM app.agent_memories WHERE path = '/memories/planted.md'`, [])).toBe(0);
  });

  it('a transaction carries the org, and a runCrossOrg inside it spans orgs for its statement only', async () => {
    const { db } = dbm;
    const ids = [A.session, B.session];
    const [before, across, after] = await asA(() =>
      db.transaction(async (tx) => {
        const mine = await tx.select({ id: s.sessions.id }).from(s.sessions);
        const all = await ctx.runCrossOrg('test', () => tx.select({ id: s.sessions.id }).from(s.sessions));
        const mineAgain = await tx.select({ id: s.sessions.id }).from(s.sessions);
        return [mine, all, mineAgain];
      }),
    );
    expect(seen(before, ids)).toEqual([A.session]);
    expect(seen(across, ids)).toEqual([A.session, B.session].sort());
    expect(seen(after, ids)).toEqual([A.session]);
  });

  it('a connection dropped mid-query rejects that query instead of crashing the process', async () => {
    const pending = asA(() => dbm.getPool().query('SELECT pg_sleep(5)'));
    let pid: number | undefined;
    for (let i = 0; i < 50 && !pid; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const { rows } = await admin.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE usename = $1 AND query = 'SELECT pg_sleep(5)' AND state = 'active'`, [APP_ROLE]);
      pid = rows[0]?.pid;
    }
    expect(pid).toBeDefined();
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await expect(pending).rejects.toThrow();
    // The pool discarded the dead client: the next query works.
    expect((await asA(() => dbm.getPool().query('SELECT 1 AS ok'))).rows).toEqual([{ ok: 1 }]);
  });

  it("a statement under a stream recheck's deadline still runs in its org scope, and is cancelled at the deadline", async () => {
    const { withStatementDeadline } = await import('./statement-deadline');
    const rows = await asA(() => withStatementDeadline(5_000, () => dbm.db.select({ id: s.sessions.id }).from(s.sessions)));
    expect(seen(rows, [A.session, B.session])).toEqual([A.session]);
    const err = await asA(() => withStatementDeadline(300, () => dbm.getPool().query('SELECT pg_sleep(30)'))).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('57014');
    // Rolled back and pooled: no org, and the pool's own statement_timeout, on what runs next.
    const { rows: after } = await dbm.getPool().query(`SELECT current_setting('app.org_id', true) AS org, current_setting('statement_timeout') AS timeout`);
    expect(after).toEqual([{ org: expect.toSatisfy((v: unknown) => !v), timeout: '1min' }]);
  });

  it('runCrossOrg sees every org', async () => {
    const rows = await ctx.runCrossOrg('test', () => dbm.db.select({ id: s.sessions.id }).from(s.sessions));
    expect(seen(rows, [A.session, B.session])).toEqual([A.session, B.session].sort());
  });

  it('with no org scope at all, nothing is visible (fails closed)', async () => {
    expect(await dbm.db.select({ id: s.sessions.id }).from(s.sessions)).toEqual([]);
    const { rows } = await dbm.getPool().query('SELECT id FROM app.labels');
    expect(rows).toEqual([]);
  });

  it('a request is scoped by resolveOrgId for the rest of it', async () => {
    const { resolveOrgId } = await import('@/lib/orgs/context');
    // A fresh async context, as a request has.
    const rows = await new Promise<{ id: string }[]>((resolve, reject) =>
      setImmediate(async () => {
        try {
          await resolveOrgId({ id: A.user, actingOrgId: A.org });
          resolve(await dbm.db.select({ id: s.sessions.id }).from(s.sessions));
        } catch (err) {
          reject(err);
        }
      }),
    );
    expect(seen(rows, [A.session, B.session])).toEqual([A.session]);
  });

  it('concurrent statements on one client each run in the scope they were called in', async () => {
    const { db } = dbm;
    const ids = [A.session, B.session];
    const [across, mine] = await asA(() =>
      db.transaction((tx) =>
        Promise.all([
          ctx.runCrossOrg('test', () => tx.select({ id: s.sessions.id }).from(s.sessions)),
          tx.select({ id: s.sessions.id }).from(s.sessions),
        ]),
      ),
    );
    expect(seen(across, ids)).toEqual(ids.slice().sort());
    expect(seen(mine, ids)).toEqual([A.session]);

    // A raw client, statements outside a transaction.
    const client = await dbm.getPool().connect();
    try {
      const [rawAcross, rawMine, rawNone] = await asA(() =>
        Promise.all([
          ctx.runCrossOrg('test', () => client.query('SELECT id FROM app.sessions')),
          client.query('SELECT id FROM app.sessions'),
          ctx.runInOrgScope(() => client.query('SELECT id FROM app.sessions')),
        ]),
      );
      expect(seen(rawAcross.rows, ids)).toEqual(ids.slice().sort());
      expect(seen(rawMine.rows, ids)).toEqual([A.session]);
      expect(rawNone.rows).toEqual([]);
    } finally {
      client.release();
    }
  });

  it('a checkout waiting on a full pool gets no scope from whoever released the client', async () => {
    const { RlsPool } = await import('./rls');
    const pool = new RlsPool({ connectionString: process.env.DATABASE_URL, max: 1 });
    try {
      const held = await ctx.runCrossOrg('test', () => pool.connect());
      const waiting = pool.query('SELECT id FROM app.sessions');
      const waitingCallback = new Promise<pg.QueryResult>((resolve, reject) =>
        pool.connect((err, client, done) => {
          if (err || !client) return reject(err);
          client.query('SELECT id FROM app.sessions').then((r) => (done(), resolve(r)), (e) => (done(e), reject(e)));
        }),
      );
      await ctx.runCrossOrg('test', async () => held.release());
      expect((await waiting).rows).toEqual([]);
      expect((await waitingCallback).rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it('a ROLLBACK TO SAVEPOINT can\'t leave a statement under the setting it undid', async () => {
    const ids = [A.session, B.session];
    const client = await dbm.getPool().connect();
    try {
      await ctx.runCrossOrg('test', async () => {
        await client.query('BEGIN');
        await client.query('SAVEPOINT sp');
      });
      // Scoped to A inside the savepoint; rolling back to it restores the bypass set at BEGIN.
      const after = await asA(async () => {
        await client.query('SELECT 1');
        await client.query('ROLLBACK TO SAVEPOINT sp');
        return client.query('SELECT id FROM app.sessions');
      });
      await client.query('COMMIT');
      expect(seen(after.rows, ids)).toEqual([A.session]);
    } finally {
      client.release();
    }
  });

  it('in a Next.js request, resolveOrgId called by a helper after an await scopes the request', async () => {
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const { resolveOrgId } = await import('@/lib/orgs/context');
    // Stands in for Next's per-request work store, registered under the key Next uses.
    const key = Symbol.for('@next/work-async-storage@rls-test');
    const nextStorage = new AsyncLocalStorage<object>();
    (globalThis as unknown as Record<symbol, unknown>)[key] = nextStorage;
    try {
      const requireUser = async (user: { id: string; actingOrgId: string }) => {
        await new Promise((r) => setTimeout(r, 1)); // e.g. await auth()
        return resolveOrgId(user);
      };
      const handler = async (o: typeof A) => {
        await requireUser({ id: o.user, actingOrgId: o.org });
        return dbm.db.select({ id: s.sessions.id }).from(s.sessions);
      };
      const [a, b] = await Promise.all([nextStorage.run({}, () => handler(A)), nextStorage.run({}, () => handler(B))]);
      expect(seen(a, [A.session, B.session])).toEqual([A.session]);
      expect(seen(b, [A.session, B.session])).toEqual([B.session]);
    } finally {
      delete (globalThis as unknown as Record<symbol, unknown>)[key];
    }
  });

  it('the stale-run reaper frees only its scope\'s runs, and every org\'s across orgs', async () => {
    const { cleanupStaleRuns } = await import('@/lib/agent/run-cleanup');
    const status = async (id: string) => (await admin.query(`SELECT status FROM app.runs WHERE id = $1`, [id])).rows[0].status;
    // Both orgs listed, so only the scope keeps B's run (`only` keeps other suites' runs out).
    await asA(() => cleanupStaleRuns(new Date(), ORGS));
    expect([await status(A.run), await status(B.run)]).toEqual(['failed', 'running']);
    await ctx.runCrossOrg('test: the reaper sweeps every org', () => cleanupStaleRuns(new Date(), ORGS));
    expect(await status(B.run)).toBe('failed');
  });

  it('the retention purge deletes in each org\'s own scope, and can\'t reach another org from one', async () => {
    const { deleteExpiredBatch, runRetentionPurge } = await import('@/lib/scheduler/retention-purge');
    for (const o of [A, B]) {
      await admin.query(
        `INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, created_at)
         VALUES ($1, 'download', 'SELECT 1', 'd', 1, now() - interval '500 days'), ($1, 'download', 'SELECT 2', 'd', 1, now())`,
        [o.org],
      );
      await admin.query(
        `INSERT INTO app.audit_events (org_id, actor_email, action, created_at)
         VALUES ($1, 'x@example.com', 'user.add', now() - interval '500 days'), ($1, 'x@example.com', 'user.add', now())`,
        [o.org],
      );
    }
    // An eval run past retention, and its case's session with a message, run and run event.
    const evalSessions: string[] = [];
    for (const o of [A, B]) {
      const [{ id: session }] = (
        await admin.query(`INSERT INTO app.sessions (org_id, user_id, title, created_at) VALUES ($1, $2, '[eval] c', now() - interval '500 days') RETURNING id`, [o.org, o.user])
      ).rows;
      const [{ id: message }] = (await admin.query(`INSERT INTO app.messages (session_id, role, content) VALUES ($1, 'user', 'q') RETURNING id`, [session])).rows;
      const [{ id: run }] = (
        await admin.query(
          `INSERT INTO app.runs (org_id, session_id, user_id, message_id, status, surface, created_at) VALUES ($1, $2, $3, $4, 'completed', 'eval', now() - interval '500 days') RETURNING id`,
          [o.org, session, o.user, message],
        )
      ).rows;
      await admin.query(`INSERT INTO app.run_events (run_id, seq, type, data) VALUES ($1, 0, 'text', '{}')`, [run]);
      const [{ id: evalRun }] = (
        await admin.query(
          `INSERT INTO app.eval_runs (org_id, started_by, status, config_version, case_ids, case_count, created_at) VALUES ($1, $2, 'completed', 1, '{c}', 1, now() - interval '500 days') RETURNING id`,
          [o.org, o.user],
        )
      ).rows;
      await admin.query(`INSERT INTO app.eval_case_results (org_id, eval_run_id, case_id, position, status, agent_run_id, session_id) VALUES ($1, $2, 'c', 0, 'passed', $3, $4)`, [
        o.org,
        evalRun,
        run,
        session,
      ]);
      evalSessions.push(session);
    }
    // Past the default retention (90 / 400 days) or not.
    const count = (table: string, orgId: string, expired: boolean) =>
      superuserCount(`SELECT count(*) FROM app."${table}" WHERE org_id = $1 AND created_at ${expired ? '<' : '>='} now() - interval '400 days'`, [orgId]);

    // Scoped to A, a batch whose own filter names B deletes nothing.
    expect(await asA(() => deleteExpiredBatch(s.warehouseQueryLog, B.org, new Date(), 100))).toBe(0);
    expect(await count('warehouse_query_log', B.org, true)).toBe(1);

    // From no scope at all, as the scheduler tick calls it: it scopes itself.
    // Just this suite's orgs: a pass over every org would purge other suites' expired rows.
    await unscoped(() => runRetentionPurge(new Date(), ORGS));
    for (const o of [A, B]) {
      for (const table of ['warehouse_query_log', 'audit_events']) {
        expect(await count(table, o.org, true)).toBe(0);
        expect(await count(table, o.org, false)).toBeGreaterThanOrEqual(1);
      }
      expect(await count('eval_runs', o.org, true)).toBe(0);
    }
    expect(await superuserCount(`SELECT count(*) FROM app.sessions WHERE id = ANY($1)`, [evalSessions])).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.messages WHERE session_id = ANY($1)`, [evalSessions])).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.runs WHERE session_id = ANY($1)`, [evalSessions])).toBe(0);
    // The suite's own sessions, which aren't eval sessions, stay.
    expect(await superuserCount(`SELECT count(*) FROM app.sessions WHERE id = ANY($1)`, [[A.session, B.session]])).toBe(2);
    // Each org's record, written in its own scope.
    expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = ANY($1) AND action = 'retention.purge'`, [ORGS])).toBe(2);
  });

  // Org purge and account deletion reach across the tables of a whole org, or of every org.

  /** A new org with an owner and a member, each with a session; cleaned up with the suite's orgs. */
  async function orgWithPeople(tag: string) {
    const org = randomUUID();
    const [owner, member] = [randomUUID(), randomUUID()];
    createdOrgs.push(org);
    extraProfiles.push(owner, member);
    await admin.query(`INSERT INTO app.organizations (id, name, slug) VALUES ($1, $2, $3)`, [org, `RLS ${tag}`, `rls-${tag}-${org.slice(0, 8)}`]);
    for (const [id, who, role] of [[owner, 'owner', 'owner'], [member, 'member', 'member']]) {
      await admin.query(`INSERT INTO app.profiles (id, email) VALUES ($1, $2)`, [id, email(`${tag}-${who}`)]);
      await admin.query(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, $3)`, [org, id, role]);
    }
    const session = async (userId: string) =>
      (await admin.query<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 's') RETURNING id`, [org, userId])).rows[0].id;
    return { org, owner, member, ownerSession: await session(owner), memberSession: await session(member) };
  }

  it('the org purge, from no scope, deletes the deleted org\'s rows in its own scope and no other org\'s', async () => {
    const { runOrgDeletionPurge } = await import('@/lib/orgs/deletion');
    const gone = await orgWithPeople('purged');
    await admin.query(`INSERT INTO app.labels (org_id, owner_user_id, name) VALUES ($1, $2, 'l')`, [gone.org, gone.owner]);
    await admin.query(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, 'x@example.com', 'user.add')`, [gone.org]);
    await admin.query(`UPDATE app.organizations SET status = 'deleted', deleted_at = now() - interval '31 days' WHERE id = $1`, [gone.org]);

    const results = await unscoped(() => runOrgDeletionPurge(new Date(), [gone.org]));
    expect(results.find((r) => r.orgId === gone.org)?.deleted).toMatchObject({ sessions: 2, labels: 1, audit_events: 1, org_memberships: 2 });
    for (const table of ['sessions', 'labels', 'audit_events']) {
      expect(await superuserCount(`SELECT count(*) FROM app."${table}" WHERE org_id = $1`, [gone.org]), table).toBe(0);
    }
    expect(await superuserCount(`SELECT count(*) FROM app.organizations WHERE id = $1`, [gone.org])).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.sessions WHERE id = ANY($1)`, [[A.session, B.session]])).toBe(2);
    expect(await auditCount(SINGLE_ORG_ID, 'org.purge', gone.org)).toBe(1);
    await admin.query(`DELETE FROM app.audit_events WHERE org_id = $1 AND target = $2`, [SINGLE_ORG_ID, gone.org]);
  });

  it("restore, from no scope, finds the deleted org's owner in its own scope", async () => {
    const { restoreOrg } = await import('@/lib/orgs/deletion');
    const back = await orgWithPeople('restored');
    await admin.query(`UPDATE app.organizations SET status = 'deleted', deleted_at = now() - interval '1 day' WHERE id = $1`, [back.org]);
    await unscoped(() => restoreOrg({ orgId: back.org, actorEmail: 'ops@example.com' }));
    expect((await admin.query(`SELECT status FROM app.organizations WHERE id = $1`, [back.org])).rows).toEqual([{ status: 'active' }]);
    await admin.query(`DELETE FROM app.audit_events WHERE org_id = $1 AND target = $2`, [SINGLE_ORG_ID, back.org]);
  });

  it('account deletion, from no scope, moves content and deletes personal rows in every org they are in', async () => {
    const { AUDIT_REWRITE_GRACE_MS, deleteOwnAccount, deletedUserPseudonym, runPendingAuditRewrites } = await import('@/lib/roles/account-deletion');
    const o = await orgWithPeople('erased');
    await admin.query(`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/m.md', 'x')`, [o.org, o.member]);
    await admin.query(`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/m.md', 'x')`, [A.org, o.member]);
    await admin.query(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'user.add')`, [A.org, email('erased-member')]);

    await unscoped(() => deleteOwnAccount({ profileId: o.member, email: email('erased-member'), confirmEmail: email('erased-member') }));
    expect((await admin.query(`SELECT user_id FROM app.sessions WHERE id = $1`, [o.memberSession])).rows).toEqual([{ user_id: o.owner }]);
    expect(await superuserCount(`SELECT count(*) FROM app.agent_memories WHERE user_id = $1`, [o.member])).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND actor_email = $2`, [A.org, email('erased-member')])).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND action = 'user.add' AND actor_email = $2`, [A.org, deletedUserPseudonym(o.member)])).toBe(1);
    expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND action = 'user.delete_account'`, [o.org])).toBe(1);
    // Its rewrite recorded, cross-org, under enforcement, and kept until the sweep's run after the grace clears it.
    expect(await superuserCount(`SELECT count(*) FROM app.pending_audit_rewrites WHERE profile_id = $1`, [o.member])).toBe(1);
    // Just this profile's record: past the grace, the sweep would finish other suites' pending ones too.
    await unscoped(() => runPendingAuditRewrites(new Date(Date.now() + AUDIT_REWRITE_GRACE_MS + 60_000), [o.member]));
    expect(await superuserCount(`SELECT count(*) FROM app.pending_audit_rewrites WHERE profile_id = $1`, [o.member])).toBe(0);
    await admin.query(`DELETE FROM app.audit_events WHERE actor_email = $1`, [deletedUserPseudonym(o.member)]);
  });

  it('pending audit rewrites: no org scope sees or writes one; the sweep, cross-org, finishes it', async () => {
    const { AUDIT_REWRITE_GRACE_MS, deletedUserPseudonym, runPendingAuditRewrites } = await import('@/lib/roles/account-deletion');
    const profileId = randomUUID();
    const who = email('pending-rewrite');
    await admin.query(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'user.add')`, [A.org, who]);
    await admin.query(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, now(), now())`, [profileId, who]);
    try {
      const { db } = dbm;
      await asA(async () => {
        expect(await db.select().from(s.pendingAuditRewrites)).toEqual([]);
        await expect(db.insert(s.pendingAuditRewrites).values({ profileId: randomUUID(), email: who, cutoff: new Date(), nextAttemptAt: new Date() })).rejects.toThrow();
      });
      // Past the grace: the record is cleared only once cutoff + grace <= now.
      await unscoped(() => runPendingAuditRewrites(new Date(Date.now() + AUDIT_REWRITE_GRACE_MS + 60_000), [profileId]));
      expect(await superuserCount(`SELECT count(*) FROM app.pending_audit_rewrites WHERE profile_id = $1`, [profileId])).toBe(0);
      expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND actor_email = $2`, [A.org, who])).toBe(0);
    } finally {
      await admin.query(`DELETE FROM app.pending_audit_rewrites WHERE profile_id = $1 OR email = $2`, [profileId, who]);
      await admin.query(`DELETE FROM app.audit_events WHERE actor_email = $1`, [deletedUserPseudonym(profileId)]);
    }
  });

  it("the sweep, cross-org, rewrites a mixed-case legacy row in one org and another's late share naming the account in metadata", async () => {
    const { AUDIT_REWRITE_GRACE_MS, deletedUserPseudonym, runPendingAuditRewrites } = await import('@/lib/roles/account-deletion');
    const profileId = randomUUID();
    const who = email('legacy-rewrite');
    const pseudonym = deletedUserPseudonym(profileId);
    await admin.query(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'user.add')`, [A.org, who.toUpperCase()]);
    await admin.query(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), now())`, [profileId, who]);
    // After the cutoff: B's share, which looked the account up before the deletion.
    await admin.query(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'x@example.test', 'session.member_add', $2, $3)`, [
      B.org,
      B.session,
      JSON.stringify({ member: who }),
    ]);
    try {
      await unscoped(() => runPendingAuditRewrites(new Date(Date.now() + AUDIT_REWRITE_GRACE_MS + 60_000), [profileId]));
      expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND action = 'user.add' AND actor_email = $2`, [A.org, pseudonym])).toBe(1);
      expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND action = 'session.member_add' AND metadata->>'member' = $2`, [B.org, pseudonym])).toBe(1);
      expect(await superuserCount(`SELECT count(*) FROM app.pending_audit_rewrites WHERE profile_id = $1`, [profileId])).toBe(0);
    } finally {
      await admin.query(`DELETE FROM app.pending_audit_rewrites WHERE profile_id = $1 OR email = $2`, [profileId, who]);
      await admin.query(`DELETE FROM app.audit_events WHERE actor_email = $1 OR metadata->>'member' = $1 OR lower(actor_email) = $2 OR metadata->>'member' = $2`, [pseudonym, who]);
    }
  });

  it('the org export finds its own org\'s rows, read as the response streams outside any scope, and no other org\'s', async () => {
    const { orgExportRecords, orgExportStream } = await import('@/lib/orgs/export');
    const text = await unscoped(() => new Response(orgExportStream({ orgId: A.org, records: orgExportRecords(A.org, new Date()), onClose: () => {} })).text());
    const records: { type: string; data: Record<string, unknown> }[] = text.trimEnd().split('\n').map((line) => JSON.parse(line));
    const ids = (type: string, key = 'id') => records.filter((r) => r.type === type).map((r) => r.data[key]);
    expect(ids('session')).toContain(A.session);
    expect(ids('dashboard')).toContain(A.dashboard);
    expect(ids('member', 'userId')).toEqual([A.user]);
    expect([...ids('session'), ...ids('dashboard')]).not.toContain(B.session);
    expect(ids('dashboard')).not.toContain(B.dashboard);
    expect(records.at(-1)).toMatchObject({ type: 'end', data: { truncated: false } });
  });

  it("the org export with files reads only its org's bytes: under RLS, and across orgs by each read's own org filter", async () => {
    const { ORG_EXPORT_FILE_LIMITS, orgExportRecords, orgExportStream } = await import('@/lib/orgs/export');
    type Files = Record<'paper' | 'paperAsset' | 'deck' | 'deckAsset' | 'version1' | 'version2' | 'replaced' | 'theme' | 'font' | 'brand', string>;
    // Each org's bytes name it, so one org's can't pass for another's.
    const bytesOf = (tag: string) => ({
      paperImage: `PAPERIMG-${tag}-${RUN}`,
      logo: `LOGO-${tag}-${RUN}`,
      image: `IMAGE-${tag}-${RUN}`,
      oldImage: `OLDIMAGE-${tag}-${RUN}`,
      oldLogo: `OLDLOGO-${tag}-${RUN}`,
      themeLogo: `THEMELOGO-${tag}-${RUN}`,
      font: `FONT-${tag}-${RUN}`,
      brand: `BRAND-${tag}-${RUN}`,
    });
    const files = new Map<string, Files>();
    // As export.db.test.ts seeds them: a paper image, a deck's logo and image, its current version (repeating
    // both) and an older one (an image since replaced, another logo), a saved theme's logo, a font, a brand asset.
    for (const o of [A, B]) {
      const tag = o === A ? 'a' : 'b';
      const bytes = bytesOf(tag);
      const f: Files = { paper: randomUUID(), paperAsset: randomUUID(), deck: randomUUID(), deckAsset: randomUUID(), version1: randomUUID(), version2: randomUUID(), replaced: randomUUID(), theme: randomUUID(), font: randomUUID(), brand: randomUUID() };
      files.set(o.org, f);
      const theme = (base64: string) => ({ fontStack: 'sans', logo: { mediaType: 'image/png', base64 } });
      const asset = (id: string, data: string) => ({ id, media_type: 'image/png', data, caption: null, alt_text: null, source_note: null });
      await admin.query(`INSERT INTO app.papers (id, org_id, user_id, session_id, title) VALUES ($1, $2, $3, $4, 'files paper')`, [f.paper, o.org, o.user, o.session]);
      await admin.query(`INSERT INTO app.paper_assets (id, paper_id, org_id, content, content_type, sha256, bytes) VALUES ($1, $2, $3, $4, 'image/png', 'x', 1)`, [f.paperAsset, f.paper, o.org, Buffer.from(bytes.paperImage)]);
      await admin.query(`INSERT INTO app.decks (id, org_id, user_id, session_id, title, theme) VALUES ($1, $2, $3, $4, 'files deck', $5)`, [f.deck, o.org, o.user, o.session, theme(bytes.logo)]);
      await admin.query(`INSERT INTO app.deck_assets (id, deck_id, media_type, data) VALUES ($1, $2, 'image/png', $3)`, [f.deckAsset, f.deck, bytes.image]);
      const snapshot = (assets: unknown[], logo: string) => ({ schema_version: 1, deck: { title: 'snap', theme: theme(logo) }, slides: [], assets });
      await admin.query(`INSERT INTO app.deck_versions (id, deck_id, version_number, snapshot, author_kind) VALUES ($1, $2, 1, $3, 'agent'), ($4, $2, 2, $5, 'agent')`, [
        f.version1,
        f.deck,
        snapshot([asset(f.deckAsset, bytes.image)], bytes.logo),
        f.version2,
        snapshot([asset(f.replaced, bytes.oldImage)], bytes.oldLogo),
      ]);
      await admin.query(`INSERT INTO app.deck_themes (id, org_id, user_id, name, theme) VALUES ($1, $2, $3, $4, $5)`, [f.theme, o.org, o.user, `files theme ${RUN}`, theme(bytes.themeLogo)]);
      await admin.query(`INSERT INTO app.custom_fonts (id, org_id, family, file_name, media_type, byte_size, data) VALUES ($1, $2, 'Files', 'f.woff2', 'font/woff2', 1, $3)`, [f.font, o.org, Buffer.from(bytes.font)]);
      await admin.query(`INSERT INTO app.brand_assets (id, org_id, kind, content, content_type, sha256) VALUES ($1, $2, 'logo', $3, 'image/png', 'x')`, [f.brand, o.org, Buffer.from(bytes.brand)]);
    }
    const a = files.get(A.org)!;
    const b = files.get(B.org)!;
    const aBytes = bytesOf('a');
    // B's bytes as any of them could show up: as stored, or as the base64 of a bytea.
    const bNeedles = Object.values(bytesOf('b')).flatMap((v) => [v, Buffer.from(v).toString('base64')]);
    type Rec = { type: string; data: Record<string, unknown>; file?: unknown };
    const pick = (records: Rec[], type: string, id: string) => records.find((r) => r.type === type && r.data.id === id)!.data;
    const decoded = (v: unknown) => Buffer.from(v as string, 'base64').toString();
    try {
      // Under RLS, in the org's scope as the route streams it: every file of the org's, read.
      const text = await unscoped(() =>
        new Response(orgExportStream({ orgId: A.org, files: true, records: orgExportRecords(A.org, new Date(), { files: ORG_EXPORT_FILE_LIMITS }), onClose: () => {} })).text(),
      );
      const records: Rec[] = text.trimEnd().split('\n').map((line) => JSON.parse(line));
      expect(decoded(pick(records, 'paper_asset', a.paperAsset).content)).toBe(aBytes.paperImage);
      expect(pick(records, 'deck', a.deck).theme).toMatchObject({ logo: { base64: aBytes.logo } });
      expect(pick(records, 'deck_asset', a.deckAsset).data).toBe(aBytes.image);
      expect(pick(records, 'deck_version', a.version2).snapshot).toMatchObject({ deck: { theme: { logo: { base64: aBytes.oldLogo } } }, assets: [{ id: a.replaced, data: aBytes.oldImage }] });
      expect(pick(records, 'deck_theme', a.theme).theme).toMatchObject({ logo: { base64: aBytes.themeLogo } });
      expect(decoded(pick(records, 'custom_font', a.font).data)).toBe(aBytes.font);
      expect(decoded(pick(records, 'brand_asset', a.brand).content)).toBe(aBytes.brand);
      expect(records.at(-1)).toMatchObject({ type: 'end', data: { truncated: false, files: { included: 8, skipped: {} } } });
      for (const needle of [...bNeedles, ...Object.values(b)]) expect(text).not.toContain(needle);

      // RLS alone would hide B's rows from a read that lost its org filter, so this pass reads across orgs, where
      // only the filters keep them out. A file read is keyed by the id its listing found: pointed at B's copy of
      // each file instead (a row that moved to another org between the two, say), every read finds it missing.
      // Only file reads select octet_length (fileColumns in export.ts); listings run as they are.
      const toB = new Map(Object.keys(a).map((k) => [a[k as keyof Files], b[k as keyof Files]]));
      const pool = dbm.getPool();
      const query = pool.query.bind(pool) as (config: unknown, values?: unknown[]) => unknown;
      let redirected = 0;
      const spy = vi.spyOn(pool, 'query').mockImplementation(((config: unknown, values?: unknown[]) => {
        const sqlText = typeof config === 'string' ? config : (config as { text?: string } | null)?.text;
        if (!sqlText?.includes('octet_length') || !values) return query(config, values);
        redirected++;
        return query(config, values.map((v) => (typeof v === 'string' && toB.has(v) ? toB.get(v) : v)));
      }) as never);
      const across: Rec[] = [];
      try {
        await ctx.runCrossOrg('test: only the export\'s own org filters', async () => {
          for await (const record of orgExportRecords(A.org, new Date(), { files: ORG_EXPORT_FILE_LIMITS })) across.push(record as Rec);
        });
      } finally {
        spy.mockRestore();
      }
      const outcomes = across.flatMap((r) => (r.file === undefined ? [] : [r.file].flat()));
      // The paper image, the deck's logo and image, each version's image and logo, the theme's logo, the font, the brand asset.
      expect(outcomes).toHaveLength(10);
      expect(redirected).toBe(10);
      expect(outcomes).toEqual(outcomes.map(() => ({ skipped: 'missing' })));
      const acrossText = JSON.stringify(across.map((r) => r.data));
      for (const needle of [...bNeedles, ...Object.values(aBytes)]) expect(acrossText).not.toContain(needle);
    } finally {
      for (const o of [A, B]) {
        const f = files.get(o.org);
        if (!f) continue;
        await admin.query(`DELETE FROM app.decks WHERE id = $1`, [f.deck]);
        await admin.query(`DELETE FROM app.papers WHERE id = $1`, [f.paper]);
        await admin.query(`DELETE FROM app.deck_themes WHERE id = $1`, [f.theme]);
        await admin.query(`DELETE FROM app.custom_fonts WHERE id = $1`, [f.font]);
        await admin.query(`DELETE FROM app.brand_assets WHERE id = $1`, [f.brand]);
      }
    }
  });

  // The paths that ran unscoped, or in the wrong org, under enforcement.

  /** Run fn in a fresh async context, as a request or a sign-in callback has: no scope of the test's own. */
  const unscoped = <T>(fn: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => setImmediate(() => fn().then(resolve, reject)));
  const auditCount = (orgId: string, action: string, target: string) =>
    superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND action = $2 AND target = $3`, [orgId, action, target]);

  it('a client released inside a transaction is not pooled with its org still set', async () => {
    const { RlsPool } = await import('./rls');
    const pool = new RlsPool({ connectionString: process.env.DATABASE_URL, max: 1 });
    try {
      const client = await pool.connect();
      await asA(async () => {
        await client.query('BEGIN');
        await client.query('SELECT 1');
      });
      client.release(); // no COMMIT or ROLLBACK
      const next = await pool.connect();
      try {
        const { rows } = await next.query('SELECT id FROM app.sessions');
        expect(rows).toEqual([]);
        expect((await next.query(`SELECT current_setting('app.org_id', true) AS org`)).rows[0].org || null).toBeNull();
      } finally {
        next.release();
      }
    } finally {
      await pool.end();
    }
  });

  it('a client whose COMMIT rejects is destroyed on release, not pooled with its transaction open', async () => {
    const { RlsPool } = await import('./rls');
    const pool = new RlsPool({ connectionString: process.env.DATABASE_URL, max: 1 });
    // As pg's query_timeout: the COMMIT rejects client-side while the connection
    // stays usable and the server's transaction, with its org, stays open.
    // Spied before the first checkout, which binds the client's own query.
    const realQuery = pg.Client.prototype.query;
    let failCommit = false;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const [config] = args;
      const text = typeof config === 'string' ? config : (config as { text?: unknown } | null)?.text;
      if (failCommit && text === 'COMMIT') return Promise.reject(new Error('Query read timeout'));
      return (realQuery as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      const client = await pool.connect();
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await asA(async () => {
        await client.query('BEGIN');
        await client.query('SELECT 1');
      });
      failCommit = true;
      await expect(client.query('COMMIT')).rejects.toThrow('Query read timeout');
      failCommit = false;
      client.release();
      const next = await pool.connect();
      try {
        expect((await next.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).not.toBe(pid);
        expect((await next.query(`SELECT current_setting('app.org_id', true) AS org`)).rows[0].org || null).toBeNull();
      } finally {
        next.release();
      }
    } finally {
      spy.mockRestore();
      await pool.end();
    }
  });

  it('a checked-out client whose own wrapped transaction fails to end is destroyed on release', async () => {
    const { RlsPool } = await import('./rls');
    const pool = new RlsPool({ connectionString: process.env.DATABASE_URL, max: 1 });
    // A scoped statement outside a transaction runs in one of scopeClient's own:
    // BEGIN, the statement, COMMIT. Here its COMMIT and the ROLLBACK after it both
    // reject client-side, leaving that transaction open on a usable connection.
    const realQuery = pg.Client.prototype.query;
    let failEnd = false;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const [config] = args;
      const text = typeof config === 'string' ? config : (config as { text?: unknown } | null)?.text;
      if (failEnd && (text === 'COMMIT' || text === 'ROLLBACK')) return Promise.reject(new Error('Query read timeout'));
      return (realQuery as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    try {
      const client = await pool.connect();
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      failEnd = true;
      await expect(asA(() => client.query('SELECT 1'))).rejects.toThrow('Query read timeout');
      failEnd = false;
      client.release();
      const next = await pool.connect();
      try {
        expect((await next.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).not.toBe(pid);
        expect((await next.query(`SELECT current_setting('app.org_id', true) AS org`)).rows[0].org || null).toBeNull();
      } finally {
        next.release();
      }
    } finally {
      spy.mockRestore();
      await pool.end();
    }
  });

  it('a pre-added member signing in joins the deployment org and every other org that added them, audited in each', async () => {
    const { acceptPendingMember } = await import('@/lib/roles/members');
    const who = email('preadded');
    await admin.query(`UPDATE app.profiles SET role = 'admin' WHERE id = $1`, [A.user]);
    await admin.query(`UPDATE app.org_memberships SET role = 'admin' WHERE org_id = $1 AND profile_id = $2`, [B.org, B.user]);
    await admin.query(`INSERT INTO app.org_invites (org_id, email, role, invited_by) VALUES ($1, $3, 'member', $4), ($2, $3, 'member', $5)`, [SINGLE_ORG_ID, B.org, who, A.user, B.user]);
    const errors = vi.spyOn(console, 'error');
    try {
      expect(await unscoped(() => acceptPendingMember(who))).toBe('member');
      expect(errors).not.toHaveBeenCalledWith('[roles] Joining other orgs at sign-in failed:', expect.anything());
    } finally {
      errors.mockRestore();
    }
    expect(await auditCount(SINGLE_ORG_ID, 'user.add_accept', who)).toBe(1);
    expect(await auditCount(B.org, 'user.add_accept', who)).toBe(1);
    expect(await superuserCount(`SELECT count(*) FROM app.org_memberships m JOIN app.profiles p ON p.id = m.profile_id WHERE p.email = $1 AND m.org_id = $2`, [who, B.org])).toBe(1);
    expect(await superuserCount(`SELECT count(*) FROM app.org_invites WHERE email = $1 AND status = 'accepted'`, [who])).toBe(2);
    await admin.query(`UPDATE app.profiles SET role = 'member' WHERE id = $1`, [A.user]);
    await admin.query(`UPDATE app.org_memberships SET role = 'member' WHERE org_id = $1 AND profile_id = $2`, [B.org, B.user]);
  });

  it('in the app, acting in one org: declining or accepting another org\'s add is audited there; an admin revokes and resends in their own', async () => {
    const { declineOrgInvite, acceptOrgInvite } = await import('@/lib/roles/org-members');
    const { revokePendingMember, resendPendingMember } = await import('@/lib/roles/members');
    // A member of A, added to B: once to decline, then again to accept (one pending add per email).
    const invitee = `rls-a-${A.user.slice(0, 8)}@example.com`;
    await admin.query(`UPDATE app.org_memberships SET role = 'admin' WHERE org_id = $1 AND profile_id = $2`, [B.org, B.user]);
    const addToB = async () =>
      (await admin.query<{ id: string }>(`INSERT INTO app.org_invites (org_id, email, role, invited_by) VALUES ($1, $2, 'member', $3) RETURNING id`, [B.org, invitee, B.user])).rows[0].id;
    // As the request is: acting in A.
    const toDecline = await addToB();
    await unscoped(() => asA(() => declineOrgInvite(invitee, toDecline)));
    expect(await auditCount(B.org, 'user.add_decline', invitee)).toBe(1);
    const toAccept = await addToB();
    mocks.allowedDomains = ['example.com'];
    try {
      expect((await unscoped(() => asA(() => acceptOrgInvite(invitee, toAccept)))).orgId).toBe(B.org);
    } finally {
      mocks.allowedDomains = null;
    }
    expect(await auditCount(B.org, 'user.add_accept', invitee)).toBe(1);

    // An admin of B, acting in B (requireAdmin resolves it), revoking and resending B's adds.
    const bAdmin = `rls-b-${B.user.slice(0, 8)}@example.com`;
    await admin.query(`UPDATE app.org_memberships SET role = 'admin' WHERE org_id = $1 AND profile_id = $2`, [B.org, B.user]);
    const added = email('added');
    const { rows: [toResend, toRevoke] } = await admin.query<{ id: string }>(
      `INSERT INTO app.org_invites (org_id, email, role, invited_by) VALUES ($1, $2, 'member', $4), ($1, $3, 'member', $4) RETURNING id`,
      [B.org, added, email('revoked'), B.user],
    );
    try {
      await unscoped(() => ctx.runWithOrg(B.org, () => resendPendingMember(bAdmin, toResend.id, B.org)));
      await unscoped(() => ctx.runWithOrg(B.org, () => revokePendingMember(bAdmin, toRevoke.id, B.org)));
    } finally {
      await admin.query(`UPDATE app.org_memberships SET role = 'member' WHERE org_id = $1 AND profile_id = $2`, [B.org, B.user]);
    }
    expect(await auditCount(B.org, 'user.add_resend', added)).toBe(1);
    expect(await auditCount(B.org, 'user.add_revoke', email('revoked'))).toBe(1);
  });

  it('creating an org audits it in the new org', async () => {
    const { createOrg } = await import('@/lib/orgs/create');
    const creator = { id: randomUUID(), email: email('creator') };
    extraProfiles.push(creator.id);
    await admin.query(`INSERT INTO app.profiles (id, email, active_org_id) VALUES ($1, $2, $3)`, [creator.id, creator.email, A.org]);
    const slug = `rls-new-${RUN}`;
    const before = process.env.MULTI_TENANT;
    process.env.MULTI_TENANT = 'true';
    try {
      // As the request is: acting in A, creating another org.
      const org = await unscoped(() => ctx.runWithOrg(A.org, () => createOrg(creator, { name: 'RLS new', slug })));
      createdOrgs.push(org.id);
      expect(await auditCount(org.id, 'org.create', slug)).toBe(1);
    } finally {
      if (before === undefined) delete process.env.MULTI_TENANT;
      else process.env.MULTI_TENANT = before;
    }
  });

  // The 401 names the product generically, so no org's branding is read before auth.
  it('MCP: no branding is read before auth, and an auth failure is audited in the deployment org', async () => {
    const { POST } = await import('@/app/mcp/route');
    mocks.scopes.branding.length = 0;
    const res = await unscoped(() =>
      POST(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer query_${randomUUID().replace(/-/g, '')}`, 'user-agent': `rls-test-${RUN}`, 'content-type': 'application/json' },
        body: '{}',
      })),
    );
    expect(res.status).toBe(401);
    expect(mocks.scopes.branding).toEqual([]);
    // Fire-and-forget on the 401 path.
    await vi.waitFor(
      async () => expect(await superuserCount(`SELECT count(*) FROM app.mcp_audit_log WHERE user_agent = $1 AND org_id = $2 AND outcome = 'auth_failed'`, [`rls-test-${RUN}`, SINGLE_ORG_ID])).toBe(1),
      { timeout: 3000 },
    );
  });

  // Once the token resolves, the server is named from the token's org's branding, read in that org.
  it("MCP: an authenticated call reads its token's org's branding in that org", async () => {
    const { POST } = await import('@/app/mcp/route');
    const { createToken } = await import('@/lib/mcp-server/tokens');
    const { token: raw } = await ctx.runWithOrg(B.org, () => createToken(B.user, B.org, `rls-${RUN}`));
    mocks.scopes.branding.length = 0;
    const res = await unscoped(() =>
      POST(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${raw}`, 'user-agent': `rls-test-${RUN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rls', version: '1' } } }),
      })),
    );
    expect(res.status).toBe(200);
    expect(mocks.scopes.branding).toEqual([{ orgId: B.org }]);
  });

  // Settings → Admin → Email saves org.yaml's email section in the
  // admin's org, its audit row (an RLS table) included; the LLM settings and
  // the no-LLM check read that org's config in the request's scope.
  it('Email and LLM settings: an org A admin saves the sender in A, audited in A, and A has no LLM until it sets one', async () => {
    const { ORG_CONFIG_SCHEMA_VERSION } = await import('@/lib/org-config/schema');
    const { invalidateOrgConfigCache } = await import('@/lib/org-config/current');
    const { llmSetupRefusal } = await import('@/lib/agent/provider-config');
    const emailRoute = await import('@/app/api/admin/email/route');
    const llmRoute = await import('@/app/api/admin/llm/route');
    const adminEmail = email('email-admin');
    await admin.query(
      `INSERT INTO app.org_config_versions (org_id, version, org_yaml, schema_version, created_by)
       SELECT $1, COALESCE(MAX(version), 0) + 1, $2, $3, $4 FROM app.org_config_versions`,
      [A.org, 'org:\n  allowedEmailDomains: [example.com]\n', ORG_CONFIG_SCHEMA_VERSION, adminEmail],
    );
    invalidateOrgConfigCache();
    mocks.admin = { email: adminEmail, profileId: A.user, orgId: A.org };
    try {
      const loaded = await unscoped(() => asA(async () => (await emailRoute.GET()).json()));
      expect(loaded).toMatchObject({ email: null, deploymentDefaults: false });
      const sender = { provider: 'smtp', from: `rls-${RUN}@example.com`, smtp: { host: 'smtp.example.com' } };
      const res = await unscoped(() => asA(() => emailRoute.PUT(new Request('http://localhost/api/admin/email', {
        method: 'PUT',
        body: JSON.stringify({ expectedVersion: loaded.version, email: sender }),
      }))));
      expect(res.status).toBe(200);
      const { version } = await res.json();
      expect(await superuserCount(`SELECT count(*) FROM app.org_config_versions WHERE org_id = $1 AND version = $2 AND org_yaml LIKE $3`, [A.org, version, `%rls-${RUN}@example.com%`])).toBe(1);
      expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id = $1 AND action = 'email_settings.update' AND actor_email = $2`, [A.org, adminEmail])).toBe(1);
      expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE org_id <> $1 AND action = 'email_settings.update' AND actor_email = $2`, [A.org, adminEmail])).toBe(0);

      expect(await unscoped(() => asA(async () => (await llmRoute.GET()).json()))).toMatchObject({ version, llm: null, deploymentDefaults: false });
      expect(await unscoped(() => asA(() => llmSetupRefusal(A.org)))).toMatch(/Settings → Admin → LLM/);
    } finally {
      mocks.admin = null;
      invalidateOrgConfigCache();
    }
  });

  it('brand-icon without ?org= serves the deployment org\'s uploaded favicon, signed out', async () => {
    const { GET } = await import('@/app/brand-icon/route');
    const { BRAND_ICON_PATH } = await import('@/lib/org-config/branding');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO app.brand_assets (org_id, kind, content, content_type, sha256, created_by) VALUES ($1, 'favicon', $2, 'image/png', $3, $4) RETURNING id`,
      [SINGLE_ORG_ID, png, `rls-${RUN}`, email('brand')],
    );
    mocks.branding = { faviconUrl: BRAND_ICON_PATH };
    mocks.viewer = null;
    try {
      const res = await unscoped(() => GET(new Request(`http://localhost${BRAND_ICON_PATH}`)));
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('image/png');
    } finally {
      mocks.branding = null;
      await admin.query(`DELETE FROM app.brand_assets WHERE id = $1`, [rows[0].id]);
    }
  });

  it('a public dashboard shows its labels to a signed-out viewer and to one from another org', async () => {
    const { GET } = await import('@/app/api/dashboards/[id]/route');
    const { NextRequest } = await import('next/server');
    await admin.query(`INSERT INTO app.dashboards (id, org_id, user_id, session_id, title, view_access) VALUES ($1, $2, $3, $4, 'public a', 'public')`, [publicDashboard, A.org, A.user, A.session]);
    await admin.query(`INSERT INTO app.dashboard_labels (dashboard_id, label_id) VALUES ($1, $2)`, [publicDashboard, A.label]);
    const view = () => unscoped(async () => {
      const res = await GET(new NextRequest(`http://localhost/api/dashboards/${publicDashboard}`), { params: Promise.resolve({ id: publicDashboard }) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { labels: { name: string }[] }).labels.map((l) => l.name);
    });
    try {
      mocks.viewer = null;
      expect(await view()).toEqual(['label a']);
      mocks.viewer = { id: B.user, email: `rls-b-${B.user.slice(0, 8)}@example.com`, actingOrgId: B.org };
      expect(await view()).toEqual(['label a']);
    } finally {
      mocks.viewer = null;
    }
  });

  it("a paper is written and read in its org's scope, and a public one reads in it for a viewer from another org", async () => {
    const { createPaper, listPapers } = await import('@/lib/paper/service');
    const { applyPaperEdits } = await import('@/lib/paper/edit');
    const { readPaperJSON } = await import('@/lib/paper/sync');
    const { paperToMarkdown } = await import('@/lib/paper/markdown');
    const { createPaperComment } = await import('@/lib/paper/comments');
    const paperRoute = await import('@/app/api/papers/[id]/route');
    const exportRoute = await import('@/app/api/papers/[id]/export/route');
    const { NextRequest } = await import('next/server');
    const { db } = dbm;
    const { eq } = drizzle;
    const viewerA = { id: A.user, email: `rls-a-${A.user.slice(0, 8)}@example.com`, actingOrgId: A.org };
    const viewerB = { id: B.user, email: `rls-b-${B.user.slice(0, 8)}@example.com`, actingOrgId: B.org };

    const paper = await asA(() => createPaper({ userId: A.user, orgId: A.org, title: 'paper a', markdown: 'Revenue grew 10%.' }));
    try {
      await asA(async () => {
        const [result] = await applyPaperEdits(
          { paperId: paper.id, orgId: A.org, mode: 'suggest', author: 'zidane', userId: A.user, clientId: 'rls' },
          [{ op: 'replace', find: '10%', replace: '12%' }],
        );
        expect(result.ok).toBe(true);
        expect(paperToMarkdown((await readPaperJSON(paper.id, A.org))!, { annotations: true })).toContain('{-10%-}{+12%+}');
        expect((await createPaperComment({ paperId: paper.id, orgId: A.org, author: { id: A.user, email: viewerA.email }, content: 'ok?' })).ok).toBe(true);
        expect((await listPapers(A.user, A.org)).map((p) => p.id)).toContain(paper.id);
      });
      // Org B's scope sees none of it.
      await ctx.runWithOrg(B.org, async () => {
        expect(await db.select({ id: s.papers.id }).from(s.papers).where(eq(s.papers.id, paper.id))).toEqual([]);
        expect(await db.select({ seq: s.paperUpdates.seq }).from(s.paperUpdates).where(eq(s.paperUpdates.paperId, paper.id))).toEqual([]);
      });

      const get = (viewer: typeof viewerA | null, route: 'meta' | 'export') => unscoped(async () => {
        mocks.viewer = viewer;
        const params = { params: Promise.resolve({ id: paper.id }) };
        return route === 'meta'
          ? paperRoute.GET(new NextRequest(`http://localhost/api/papers/${paper.id}`), params)
          : exportRoute.GET(new NextRequest(`http://localhost/api/papers/${paper.id}/export?format=md&download=0`), params);
      });
      expect((await get(viewerA, 'meta')).status).toBe(200);
      expect((await get(viewerB, 'meta')).status).toBe(404);
      expect((await get(null, 'export')).status).toBe(404);

      await admin.query(`UPDATE app.papers SET view_access = 'public' WHERE id = $1`, [paper.id]);
      for (const viewer of [viewerB, null]) {
        const res = await get(viewer, 'export');
        expect(res.status).toBe(200);
        // The text as it stands: suggestions left out.
        expect(await res.text()).toContain('Revenue grew 10%.');
      }
    } finally {
      mocks.viewer = null;
    }
  });

  /** An admin of org A, as the impersonation start checks the caller's own role there; cleaned up with the suite's profiles. */
  async function adminInA(adminEmail: string) {
    const id = randomUUID();
    extraProfiles.push(id);
    await admin.query(`INSERT INTO app.profiles (id, email) VALUES ($1, $2)`, [id, adminEmail]);
    await admin.query(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'admin')`, [A.org, id]);
    return id;
  }

  it('impersonation: the stop row of a session started in another org is written in that org', async () => {
    const route = await import('@/app/api/admin/impersonate/route');
    const { signImpersonationToken } = await import('@/lib/impersonation-token');
    const secret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET ??= 'rls-test-secret';
    const adminEmail = email('admin');
    const targetA = `rls-a-${A.user.slice(0, 8)}@example.com`;
    const targetB = `rls-b-${B.user.slice(0, 8)}@example.com`;
    mocks.admin = { email: adminEmail, profileId: await adminInA(adminEmail), orgId: A.org, authSessionId: 'sid-1' };
    // Single-tenant, a start needs a target the sign-in policy admits; nothing stored here admits example.com.
    mocks.allowedDomains = ['example.com'];
    const startedInB = () => signImpersonationToken({ target: targetB, actor: adminEmail, orgId: B.org, sid: 'sid-1' });
    try {
      // Switching targets: closes B's session and starts one in A, in one go.
      mocks.cookies.set('admin-impersonate', startedInB());
      const switched = await unscoped(() => asA(() => route.POST(new Request('http://localhost/api/admin/impersonate', { method: 'POST', body: JSON.stringify({ email: targetA }) }))));
      expect(switched.status).toBe(200);
      expect(await auditCount(B.org, 'impersonation.stop', targetB)).toBe(1);
      expect(await auditCount(A.org, 'impersonation.start', targetA)).toBe(1);

      // Exiting a session started in B while acting in A.
      mocks.cookies.set('admin-impersonate', startedInB());
      const errors = vi.spyOn(console, 'error');
      try {
        expect((await unscoped(() => asA(() => route.DELETE()))).status).toBe(200);
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
      expect(await auditCount(B.org, 'impersonation.stop', targetB)).toBe(2);
    } finally {
      mocks.admin = null;
      mocks.allowedDomains = null;
      mocks.cookies.clear();
      if (secret === undefined) delete process.env.AUTH_SECRET;
    }
  });

  it("impersonation stop: a stream finds its start's stop row in the org it started in, from any caller's scope", async () => {
    const route = await import('@/app/api/admin/impersonate/route');
    const { verifyImpersonationToken } = await import('@/lib/impersonation-token');
    const { impersonationStopped } = await import('@/lib/impersonation-stop');
    const secret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET ??= 'rls-test-secret';
    const adminEmail = email('stop-admin');
    const targetA = `rls-a-${A.user.slice(0, 8)}@example.com`;
    try {
      mocks.admin = { email: adminEmail, profileId: await adminInA(adminEmail), orgId: A.org, authSessionId: 'sid-1' };
      // As above: the sign-in policy must admit the target.
      mocks.allowedDomains = ['example.com'];
      const started = await unscoped(() => asA(() => route.POST(new Request('http://localhost/api/admin/impersonate', { method: 'POST', body: JSON.stringify({ email: targetA }) }))));
      expect(started.status).toBe(200);
      const token = verifyImpersonationToken(mocks.cookies.get('admin-impersonate'), adminEmail)!;
      expect(token.orgId).toBe(A.org);
      expect(await unscoped(() => impersonationStopped(token))).toBe(false);

      // Exit while the admin acts in B: the stop row lands in A, where the start was.
      mocks.admin = { ...mocks.admin, orgId: B.org };
      expect((await unscoped(() => ctx.runWithOrg(B.org, () => route.DELETE()))).status).toBe(200);
      expect(await unscoped(() => impersonationStopped(token))).toBe(true);
      expect(await unscoped(() => ctx.runWithOrg(B.org, () => impersonationStopped(token)))).toBe(true);
    } finally {
      mocks.admin = null;
      mocks.allowedDomains = null;
      mocks.cookies.clear();
      if (secret === undefined) delete process.env.AUTH_SECRET;
    }
  });

  it("impersonation stop sweep: org B's fallback record gets its stop row in B, from no scope as the tick runs it and from another org's", async () => {
    const { recordImpersonationStop, impersonationStopRecorded } = await import('@/lib/auth/revoked-tokens');
    const { writeMissingImpersonationStops } = await import('@/lib/impersonation-stop-sweep');
    const { impersonationStopped } = await import('@/lib/impersonation-stop');
    const adminEmail = email('sweep-admin');
    const targetB = `rls-b-${B.user.slice(0, 8)}@example.com`;
    const exp = Math.floor(Date.now() / 1000) + 600;
    // Two Exits of sessions started in B that could record their stop only in
    // revoked_tokens: a start row in B, no stop row anywhere.
    const [fromNoScope, fromA] = [randomUUID(), randomUUID()];
    for (const startId of [fromNoScope, fromA]) {
      await admin.query(
        `INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, $2, 'impersonation.start', $3, $4)`,
        [B.org, adminEmail, targetB, { startId }],
      );
      await unscoped(() => recordImpersonationStop(startId, exp));
    }
    const stopRows = async (startId: string) =>
      (await admin.query(`SELECT org_id, actor_email, target FROM app.audit_events WHERE action = 'impersonation.stop' AND metadata->>'startId' = $1`, [startId])).rows;
    const errors = vi.spyOn(console, 'error');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // The start lookup spans orgs (the start row is what names the org); the row is written in B.
      // `only` keeps other suites' records out.
      expect(await unscoped(() => writeMissingImpersonationStops(new Date(), [fromNoScope]))).toEqual({ written: 1, failed: 0 });
      expect(await unscoped(() => asA(() => writeMissingImpersonationStops(new Date(), [fromA])))).toEqual({ written: 1, failed: 0 });
      expect(errors).not.toHaveBeenCalled();
      for (const startId of [fromNoScope, fromA]) {
        expect(await stopRows(startId)).toEqual([{ org_id: B.org, actor_email: adminEmail, target: targetB }]);
        // The record is cleared, and the stop now stands through B's row.
        expect(await unscoped(() => impersonationStopRecorded(startId))).toBe(false);
        expect(await unscoped(() => impersonationStopped({ target: targetB, actor: adminEmail, orgId: B.org, startId, sid: 'sid-1', exp }))).toBe(true);
      }
    } finally {
      errors.mockRestore();
      log.mockRestore();
      await admin.query(`DELETE FROM app.revoked_tokens WHERE kind = 'impersonation_stop' AND token_id = ANY($1)`, [[fromNoScope, fromA]]);
    }
  });

  it('impersonation stop: the lookup reads its row by startId through an index, not the org\'s every stop row', async () => {
    const { impersonationStopped, stopRowQuery } = await import('@/lib/impersonation-stop');
    const { sql } = drizzle;
    // An org that ran many impersonations; seeded as the superuser.
    await admin.query(
      `INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata)
       SELECT $1, $2, 'impersonation.stop', 'member@example.com', jsonb_build_object('startId', gen_random_uuid()::text) FROM generate_series(1, 500)`,
      [A.org, email('stop-plan')],
    );
    const { rows } = await admin.query<{ start_id: string }>(
      `SELECT metadata->>'startId' AS start_id FROM app.audit_events WHERE org_id = $1 AND actor_email = $2 LIMIT 1`,
      [A.org, email('stop-plan')],
    );
    await admin.query('ANALYZE app.audit_events');
    const token = { target: 'member@example.com', actor: email('stop-plan'), orgId: A.org, startId: rows[0].start_id, sid: 'sid-1', exp: Math.floor(Date.now() / 1000) + 600 };
    expect(await unscoped(() => impersonationStopped(token))).toBe(true);
    expect(await unscoped(() => impersonationStopped({ ...token, startId: randomUUID() }))).toBe(false);

    // As the app role, scoped to A, so the org_isolation policy is in the plan.
    // Sequential scans priced out, as impersonation-stop.db.test.ts does: the
    // cheapest usable index is then chosen. ->> isn't leakproof, so an index on
    // metadata->>'startId' can't run ahead of the policy; org_action would.
    const explain = (prepared: boolean) => unscoped(() => asA(() => dbm.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      let res;
      if (prepared) {
        // A generic plan, whose parameters are unknown at planning.
        const { sql: text, params } = stopRowQuery(token).toSQL();
        const name = `dat_1851_${RUN}`;
        await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
        await tx.execute(sql.raw(`PREPARE ${name} AS ${text}`));
        res = await tx.execute(sql.raw(`EXPLAIN EXECUTE ${name}(${params.map((v) => `'${String(v).replaceAll("'", "''")}'`).join(', ')})`));
        await tx.execute(sql.raw(`DEALLOCATE ${name}`));
      } else {
        res = await tx.execute(sql`EXPLAIN ${stopRowQuery(token)}`);
      }
      return (res.rows as { 'QUERY PLAN': string }[]).map((r) => r['QUERY PLAN']).join('\n');
    })));
    for (const prepared of [false, true]) {
      const plan = await explain(prepared);
      expect(plan).toMatch(/(Index (Only )?Scan using|Bitmap Index Scan on) idx_audit_events_stop_start_id_col\b/);
      expect(plan).toMatch(/Index Cond: \(stop_start_id = /);
    }
  });

  it('query history and audit writes land in their org, and one naming another org is refused and only logged', async () => {
    const { withQueryLog } = await import('@/lib/warehouse/query-log');
    const { recordAuditEventBestEffort } = await import('@/lib/audit');
    const logged = (orgId: string, sqlText: string) =>
      superuserCount(`SELECT count(*) FROM app.warehouse_query_log WHERE org_id = $1 AND sql_text = $2`, [orgId, sqlText]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // One write at a time: a write that finds the pool busy is skipped.
      await asA(() => withQueryLog({ orgId: A.org, userId: A.user, purpose: 'agent-run', connectionId: null }, `select 'rls a ${RUN}'`, async () => [1], (r) => r.length, () => 'no code'));
      await vi.waitFor(async () => expect(await logged(A.org, `select 'rls a ${RUN}'`)).toBe(1), { timeout: 3000 });
      await asA(() => withQueryLog({ orgId: B.org, userId: B.user, purpose: 'agent-run', connectionId: null }, `select 'rls b ${RUN}'`, async () => [1], (r) => r.length, () => 'no code'));
      await asA(async () => {
        await recordAuditEventBestEffort({ orgId: A.org, actorEmail: email('auditor'), action: 'rls.test', target: `a-${RUN}` });
        await recordAuditEventBestEffort({ orgId: B.org, actorEmail: email('auditor'), action: 'rls.test', target: `b-${RUN}` });
      });
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.stringMatching(/^\[query-log\] failed to record query sql \w+ \(agent-run\): 42501$/)), { timeout: 3000 });
      expect(errors).toHaveBeenCalledWith('[audit] failed to record rls.test: 42501');
    } finally {
      errors.mockRestore();
    }
    expect(await logged(B.org, `select 'rls b ${RUN}'`)).toBe(0);
    expect(await auditCount(A.org, 'rls.test', `a-${RUN}`)).toBe(1);
    expect(await auditCount(B.org, 'rls.test', `b-${RUN}`)).toBe(0);
  });

  it("the warehouse limits' usage count reads its org's history in that org's scope, also from a caller with none", async () => {
    const { getOrgWarehouseUsage } = await import('@/lib/warehouse/warehouse-limits');
    // Only the rows this test adds: the query history test above logged into A too.
    await admin.query(`DELETE FROM app.warehouse_query_log WHERE org_id = ANY($1)`, [ORGS]);
    for (const [o, n] of [[A, 3], [B, 5]] as const) {
      await admin.query(
        `INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms) SELECT $1, 'agent-run', 'select 1', 'rls', 2000 FROM generate_series(1, $2)`,
        [o.org, n],
      );
    }
    // Without its own runWithOrg, a caller outside any scope would count nothing (fails closed) and never refuse.
    // The month to date too: the rows above are today's.
    expect(await getOrgWarehouseUsage(A.org)).toEqual({ queriesLastHour: 3, querySecondsLast24h: 6, querySecondsThisMonth: 6 });
    expect(await asA(() => getOrgWarehouseUsage(A.org))).toEqual({ queriesLastHour: 3, querySecondsLast24h: 6, querySecondsThisMonth: 6 });
    expect(await ctx.runWithOrg(B.org, () => getOrgWarehouseUsage(B.org))).toEqual({ queriesLastHour: 5, querySecondsLast24h: 10, querySecondsThisMonth: 10 });
  });

  it("the run limits' month-before-today token read is taken in the org's scope, so an unscoped first caller can't cache 0 for the day", async () => {
    const { clearClosedDaysCache, getOrgRunUsage } = await import('@/lib/agent/org-run-limits');
    // A past month, so the rows are all on its days before `now`, whatever today is.
    const now = Date.UTC(2026, 2, 15, 12);
    for (const [o, tokens] of [[A, 1_000], [B, 5_000]] as const) {
      await admin.query(
        `INSERT INTO app.claude_calls (org_id, source, model, input_tokens, created_at) VALUES ($1, 'rls', 'rls-test', $2, '2026-03-10T12:00:00Z')`,
        [o.org, tokens],
      );
    }
    clearClosedDaysCache();
    expect((await unscoped(() => getOrgRunUsage(A.org, dbm.db, { month: true, now }))).llmTokensThisMonth).toBe(1_000);
    // The same cached read, now for a scoped caller.
    expect((await asA(() => getOrgRunUsage(A.org, dbm.db, { month: true, now }))).llmTokensThisMonth).toBe(1_000);
    expect((await ctx.runWithOrg(B.org, () => getOrgRunUsage(B.org, dbm.db, { month: true, now }))).llmTokensThisMonth).toBe(5_000);
  });

  it("run starts are written by the run insert's trigger in its org's scope, and read and pruned only there", async () => {
    const { db } = dbm;
    const { eq } = drizzle;
    const { getOrgRunUsage } = await import('@/lib/agent/org-run-limits');
    const { deleteOldRunStarts } = await import('@/lib/scheduler/retention-purge');
    const before = (await asA(() => getOrgRunUsage(A.org, db))).runsLastHour;
    // Inserted as the app role in A's scope: the trigger's insert passes the same policy.
    const [{ id: run }] = await asA(() =>
      db.insert(s.runs).values({ orgId: A.org, sessionId: A.session, userId: A.user, surface: 'chat', status: 'completed' }).returning({ id: s.runs.id }),
    );
    await admin.query(`DELETE FROM app.runs WHERE id = $1`, [run]);
    expect(await superuserCount(`SELECT count(*) FROM app.run_starts WHERE run_id = $1 AND org_id = $2`, [run, A.org])).toBe(1);
    expect((await asA(() => getOrgRunUsage(A.org, db))).runsLastHour).toBe(before + 1);

    const visible = async () => (await db.select({ orgId: s.runStarts.orgId }).from(s.runStarts)).map((r) => r.orgId).filter((o) => (ORGS as string[]).includes(o));
    expect([...new Set(await asA(visible))]).toEqual([A.org]);
    expect(await visible()).toEqual([]);
    await expect(asA(() => db.insert(s.runStarts).values({ runId: randomUUID(), orgId: B.org, startedAt: new Date() }))).rejects.toMatchObject({ cause: { code: '42501' } });
    // A day on, A's scope prunes its own starts and none of B's.
    const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const bStarts = await superuserCount(`SELECT count(*) FROM app.run_starts WHERE org_id = $1`, [B.org]);
    expect(bStarts).toBeGreaterThan(0);
    expect(await asA(() => deleteOldRunStarts(B.org, later))).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.run_starts WHERE org_id = $1`, [B.org])).toBe(bStarts);
    expect(await asA(() => deleteOldRunStarts(A.org, later))).toBeGreaterThan(0);
    expect(await asA(() => db.select({ runId: s.runStarts.runId }).from(s.runStarts).where(eq(s.runStarts.orgId, A.org)))).toEqual([]);
  });

  it("the retention purge's daily query totals are written and read in each org's own scope", async () => {
    const { db } = dbm;
    const { clearClosedDaysCache } = await import('@/lib/agent/org-run-limits');
    const { getOrgWarehouseUsage } = await import('@/lib/warehouse/warehouse-limits');
    const { deleteExpiredBatch, deleteOldDailyUsage } = await import('@/lib/scheduler/retention-purge');
    // A month ahead of the clock, so no other test's rows are in it.
    const now = Date.UTC(2031, 2, 20, 12);
    // Only the rows this test adds, so each org's batch moves exactly one.
    await admin.query(`DELETE FROM app.warehouse_query_log WHERE org_id = ANY($1)`, [ORGS]);
    for (const [o, ms] of [[A, 3_000], [B, 7_000]] as const) {
      await admin.query(
        `INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms, created_at) VALUES ($1, 'agent-run', 'select 1', 'rls', $2, '2031-03-02T12:00:00Z')`,
        [o.org, ms],
      );
    }
    // Scoped to A, a batch naming B deletes and adds nothing; A's own batch moves its row.
    expect(await asA(() => deleteExpiredBatch(s.warehouseQueryLog, B.org, new Date(now), 100))).toBe(0);
    expect(await asA(() => deleteExpiredBatch(s.warehouseQueryLog, A.org, new Date(now), 100))).toBe(1);
    await ctx.runWithOrg(B.org, () => deleteExpiredBatch(s.warehouseQueryLog, B.org, new Date(now), 100));
    expect(await superuserCount(`SELECT count(*) FROM app.warehouse_query_daily_usage WHERE org_id = ANY($1) AND day = '2031-03-02'`, [ORGS])).toBe(2);

    const visible = async () => (await db.select({ orgId: s.warehouseQueryDailyUsage.orgId }).from(s.warehouseQueryDailyUsage)).map((r) => r.orgId).filter((o) => (ORGS as string[]).includes(o));
    expect(await asA(visible)).toEqual([A.org]);
    expect(await visible()).toEqual([]);
    clearClosedDaysCache();
    expect((await unscoped(() => getOrgWarehouseUsage(A.org, now))).querySecondsThisMonth).toBe(3);
    expect((await ctx.runWithOrg(B.org, () => getOrgWarehouseUsage(B.org, now))).querySecondsThisMonth).toBe(7);
    // Planting or pruning another org's totals from A's scope is refused or touches nothing.
    await expect(
      asA(() => db.insert(s.warehouseQueryDailyUsage).values({ orgId: B.org, day: '2031-03-03', queryCount: 1, durationMs: 1 })),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    expect(await asA(() => deleteOldDailyUsage(B.org, new Date(Date.UTC(2031, 6, 1))))).toBe(0);
    expect(await superuserCount(`SELECT count(*) FROM app.warehouse_query_daily_usage WHERE org_id = $1`, [B.org])).toBe(1);
  });

  it("org data keys: each org's secrets use its own key, read and written in its scope from any caller's, and no other org's key is visible", async () => {
    const { db } = dbm;
    const { setOrgSecret, resolveSecretRef } = await import('@/lib/org-config/secrets');
    const { destroyOrgDataKey } = await import('@/lib/org-config/org-data-keys');
    vi.stubEnv('ENCRYPTION_SECRET', 'rls-test-secret-----------------');
    vi.stubEnv('ORG_DATA_KEYS', 'on');
    const [na, nb] = [`RLS_A_${RUN}`, `RLS_B_${RUN}`];
    try {
      // Saved in each org's own scope (its audit row needs it); read from no
      // scope and from the other org's: the key's queries run in the org named.
      await asA(() => setOrgSecret(A.org, na, 'value-a', email('keys')));
      await ctx.runWithOrg(B.org, () => setOrgSecret(B.org, nb, 'value-b', email('keys')));
      expect(await resolveSecretRef(`secret:${na}`, A.org)).toBe('value-a');
      expect(await asA(() => resolveSecretRef(`secret:${nb}`, B.org))).toBe('value-b');
      expect(await superuserCount(`SELECT count(*) FROM app.org_data_keys WHERE org_id = ANY($1)`, [ORGS])).toBe(2);

      const visible = async () => (await db.select({ orgId: s.orgDataKeys.orgId }).from(s.orgDataKeys)).map((k) => k.orgId).filter((o) => (ORGS as string[]).includes(o));
      expect(await asA(visible)).toEqual([A.org]);
      expect(await visible()).toEqual([]);
      // Planting a key for B from A's scope is refused.
      await expect(
        asA(() => db.insert(s.orgDataKeys).values({ id: randomUUID(), orgId: B.org, wrappedKey: Buffer.alloc(60), masterKeyId: 'local:planted' })),
      ).rejects.toMatchObject({ cause: { code: '42501' } });

      expect(await asA(() => destroyOrgDataKey(B.org))).toEqual({ dataKeysDestroyed: 1, v1SecretsDeleted: 0 });
      await expect(resolveSecretRef(`secret:${nb}`, B.org)).rejects.toThrow(/destroyed/);
      expect(await resolveSecretRef(`secret:${na}`, A.org)).toBe('value-a');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("eval case overrides: saved and listed in their org's scope; the harness's read scopes itself; none reaches another org", async () => {
    const { db } = dbm;
    const store = await import('@/lib/evals/override-store');
    const save = (o: typeof A, caseId: string) =>
      store.upsertEvalOverride({ orgId: o.org, pack: 'rls', caseId, patch: { passThreshold: 0.5 }, disabled: false, baseHash: 'h', actorId: o.user });
    await asA(() => save(A, 'case-a'));
    await ctx.runWithOrg(B.org, () => save(B, 'case-b'));
    expect((await asA(() => store.listEvalOverrides(A.org, 'rls'))).map((o) => o.caseId)).toEqual(['case-a']);
    // A's scope naming B finds nothing and changes nothing.
    expect(await asA(() => store.listEvalOverrides(B.org, 'rls'))).toEqual([]);
    expect(await asA(() => store.discardEvalOverride(B.org, 'rls', 'case-b'))).toBeNull();
    await expect(asA(() => save(B, 'planted'))).rejects.toMatchObject({ cause: { code: '42501' } });
    // The harness has no request scope: its read runs in the org it names.
    expect((await store.getEvalOverridesForRun(B.org, 'rls')).map((o) => o.caseId)).toEqual(['case-b']);
    const visible = async () => (await db.select({ orgId: s.evalCaseOverrides.orgId }).from(s.evalCaseOverrides)).map((r) => r.orgId).filter((o) => (ORGS as string[]).includes(o));
    expect(await visible()).toEqual([]);
    expect(await superuserCount(`SELECT count(*) FROM app.eval_case_overrides WHERE org_id = ANY($1)`, [ORGS])).toBe(2);
  });

  it("platform console: status changes and limit overrides land in the target org, audited there, from any caller's scope", async () => {
    const { db } = dbm;
    const { eq } = drizzle;
    const { setOrgStatus, listPlatformOrgs } = await import('@/lib/platform/orgs');
    const { setPlatformLimitOverrides, readPlatformLimitOverrides, clearPlatformLimitsCache } = await import('@/lib/platform/limits');
    const { resolveOrgRunLimits } = await import('@/lib/agent/org-run-limits');
    const { resolveOrgWarehouseLimits } = await import('@/lib/warehouse/warehouse-limits');
    const platformAdmin = email('platform');
    const status = async (orgId: string) => (await admin.query(`SELECT status FROM app.organizations WHERE id = $1`, [orgId])).rows[0]?.status;
    clearPlatformLimitsCache();

    // The admin's request may be scoped to their own org (A): B's rows are still written in B.
    expect(await asA(() => setOrgStatus(B.org, 'suspended', platformAdmin, 'rls test'))).toBe('changed');
    expect(await asA(() => setOrgStatus(B.org, 'suspended', platformAdmin, null))).toBe('unchanged');
    expect(await status(B.org)).toBe('suspended');
    expect(await auditCount(B.org, 'org.suspend', B.org)).toBe(1);
    expect(await auditCount(A.org, 'org.suspend', B.org)).toBe(0);
    expect(await setOrgStatus(B.org, 'active', platformAdmin, null)).toBe('changed');
    expect(await status(B.org)).toBe('active');
    expect(await auditCount(B.org, 'org.reactivate', B.org)).toBe(1);
    expect(await setOrgStatus(SINGLE_ORG_ID, 'suspended', platformAdmin, null)).toBe('deployment');
    expect(await status(SINGLE_ORG_ID)).toBe('active');
    expect(await setOrgStatus(randomUUID(), 'suspended', platformAdmin, null)).toBe('not-found');

    // A deleted org is neither suspended nor reactivated: no CHECK violation, no
    // audit row, still deleted with its deleted_at. Only restoreOrg brings it back.
    const deletedAt = new Date(Date.now() - 86_400_000);
    await admin.query(`UPDATE app.organizations SET status = 'deleted', deleted_at = $2 WHERE id = $1`, [B.org, deletedAt]);
    try {
      expect(await asA(() => setOrgStatus(B.org, 'active', platformAdmin, null))).toBe('deleted');
      expect(await setOrgStatus(B.org, 'suspended', platformAdmin, null)).toBe('deleted');
      expect((await admin.query(`SELECT status, deleted_at FROM app.organizations WHERE id = $1`, [B.org])).rows[0]).toEqual({ status: 'deleted', deleted_at: deletedAt });
      expect(await auditCount(B.org, 'org.suspend', B.org)).toBe(1);
      expect(await auditCount(B.org, 'org.reactivate', B.org)).toBe(1);
      const listed = (await listPlatformOrgs(1000)).orgs.find((o) => o.id === B.org);
      expect(listed).toMatchObject({ status: 'deleted', deletedAt: deletedAt.toISOString(), purgeAfter: new Date(deletedAt.getTime() + 30 * 86_400_000).toISOString() });
    } finally {
      await admin.query(`UPDATE app.organizations SET status = 'active', deleted_at = NULL WHERE id = $1`, [B.org]);
    }

    // An override can't be planted for B from A's scope, nor seen there.
    await expect(asA(() => db.insert(s.platformOrgLimits).values({ orgId: B.org, limits: { maxConcurrentRuns: 1 } }))).rejects.toMatchObject({ cause: { code: '42501' } });
    expect(await asA(() => setPlatformLimitOverrides(B.org, { maxConcurrentRuns: 2, warehouseQueriesPerHour: 5000 }, platformAdmin))).toEqual({
      before: {},
      after: { maxConcurrentRuns: 2, warehouseQueriesPerHour: 5000 },
    });
    expect(await auditCount(B.org, 'org.platform_limits', B.org)).toBe(1);
    expect(await asA(() => db.select().from(s.platformOrgLimits).where(eq(s.platformOrgLimits.orgId, B.org)))).toEqual([]);
    // Read in B's own scope from any caller's, and applied by both limit checks.
    expect(await asA(() => readPlatformLimitOverrides(B.org))).toEqual({ maxConcurrentRuns: 2, warehouseQueriesPerHour: 5000 });
    clearPlatformLimitsCache();
    expect((await asA(() => resolveOrgRunLimits(B.org))).maxConcurrentRuns).toBe(2);
    expect((await resolveOrgWarehouseLimits(B.org)).warehouseQueriesPerHour).toBe(5000);
    expect(await readPlatformLimitOverrides(A.org)).toEqual({});

    // Two first saves at once for an org with no row yet: the second waits for
    // the first, so its audit row's `before` is the first's `after`, not {}. A
    // SHARE lock held meanwhile lets both read but stalls their inserts, so
    // without the per-org lock both would read before either writes.
    const holder = new pg.Client({ connectionString: ADMIN_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE app.platform_org_limits IN SHARE MODE');
      const saves = Promise.all([
        setPlatformLimitOverrides(A.org, { maxRunsPerHour: 11 }, platformAdmin),
        setPlatformLimitOverrides(A.org, { maxRunsPerHour: 22 }, platformAdmin),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await holder.query('COMMIT');
      await saves;
    } finally {
      await holder.end();
    }
    const { rows: saves } = await admin.query<{ metadata: { before: object; after: object } }>(
      `SELECT metadata FROM app.audit_events WHERE org_id = $1 AND action = 'org.platform_limits'`,
      [A.org],
    );
    const befores = saves.map((r) => JSON.stringify(r.metadata.before));
    const afters = saves.map((r) => JSON.stringify(r.metadata.after));
    expect(befores.filter((b) => b === '{}')).toHaveLength(1);
    expect(afters).toContain(befores.find((b) => b !== '{}'));
    await admin.query(`DELETE FROM app.platform_org_limits WHERE org_id = $1`, [A.org]);
    clearPlatformLimitsCache();

    // The console's list spans orgs on purpose, from any scope.
    const { orgs } = await asA(() => listPlatformOrgs(1000));
    // Counted against the superuser's view: earlier tests add members and runs.
    const members = (orgId: string) => superuserCount(`SELECT count(*) FROM app.org_memberships WHERE org_id = $1`, [orgId]);
    const runCount = (orgId: string) => superuserCount(`SELECT count(*) FROM app.runs WHERE org_id = $1 AND created_at >= now() - interval '30 days'`, [orgId]);
    const b = orgs.find((o) => o.id === B.org);
    expect(b).toMatchObject({ status: 'active', members: await members(B.org), overrides: { maxConcurrentRuns: 2, warehouseQueriesPerHour: 5000 }, deployment: false });
    expect(b?.usage.last30d.runs).toBe(await runCount(B.org));
    expect(b?.usage.last30d.runs).toBeGreaterThan(0);
    expect(orgs.find((o) => o.id === A.org)).toMatchObject({ members: await members(A.org), overrides: {} });
  });

  it("platform support sessions: started, audited, checked and ended in the target org from any caller's scope, its owners notified, and bound to it", async () => {
    const support = await import('@/lib/platform/support');
    const platformAdmin = email('support');
    const targetB = `rls-b-${B.user.slice(0, 8)}@example.com`;
    const ownerB = randomUUID();
    await admin.query(`INSERT INTO app.profiles (id, email) VALUES ($1, $2)`, [ownerB, email('owner-b')]);
    await admin.query(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'owner')`, [B.org, ownerB]);
    extraProfiles.push(ownerB);
    // Its own A-only member: an earlier test adds A's seeded user to B.
    const onlyInA = randomUUID();
    await admin.query(`INSERT INTO app.profiles (id, email) VALUES ($1, $2)`, [onlyInA, email('only-a')]);
    await admin.query(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'member')`, [A.org, onlyInA]);
    extraProfiles.push(onlyInA);
    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    const token = { sessionId, target: targetB, actor: platformAdmin, orgId: B.org, sid: 'sid-1', exp: Math.floor(expiresAt.getTime() / 1000) };
    const startB = (over: Partial<Parameters<typeof support.startSupportSession>[0]> = {}) =>
      asA(() => support.startSupportSession({ sessionId, orgId: B.org, adminEmail: platformAdmin, targetEmail: targetB, reason: 'rls test', expiresAt, replacing: null, ...over }));

    // Nothing is written for a session that doesn't start.
    expect(await startB({ targetEmail: email('only-a') })).toBe('not-member');
    expect(await startB({ orgId: SINGLE_ORG_ID })).toBe('deployment');
    expect(await startB({ orgId: randomUUID() })).toBe('not-found');
    await admin.query(`UPDATE app.organizations SET status = 'suspended' WHERE id = $1`, [B.org]);
    try {
      expect(await startB()).toBe('inactive');
    } finally {
      await admin.query(`UPDATE app.organizations SET status = 'active' WHERE id = $1`, [B.org]);
    }
    expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE action LIKE 'support.%' AND actor_email = $1`, [platformAdmin])).toBe(0);

    // Started from A's scope: the row and the owner's notification are B's.
    expect(await startB()).toBe('started');
    expect(await auditCount(B.org, 'support.start', targetB)).toBe(1);
    expect(await auditCount(A.org, 'support.start', targetB)).toBe(0);
    const { rows: notes } = await admin.query(`SELECT org_id, type, link FROM app.notifications WHERE user_id = $1`, [ownerB]);
    expect(notes).toEqual([{ org_id: B.org, type: 'support_access', link: '/settings/admin/audit?action=support.start' }]);
    // B's owners read it in B's own audit log, filtered to support starts.
    const { listAuditEvents } = await import('@/lib/audit');
    const page = await ctx.runWithOrg(B.org, () => listAuditEvents(B.org, { action: 'support.start' }, { limit: 10 }));
    expect(page.items).toEqual([expect.objectContaining({ actorEmail: platformAdmin, target: targetB, metadata: expect.objectContaining({ sessionId, reason: 'rls test' }) })]);
    expect((await asA(() => listAuditEvents(A.org, { action: 'support.start' }, { limit: 10 }))).items).toEqual([]);

    // On from any scope; not in another org with the same session, nor for another admin or target, nor once expired.
    expect(await asA(() => support.supportSessionActive(token))).toBe(true);
    expect(await support.supportSessionActive(token)).toBe(true);
    expect(await ctx.runWithOrg(B.org, () => support.supportSessionActive({ ...token, orgId: A.org }))).toBe(false);
    expect(await support.supportSessionActive({ ...token, actor: email('other') })).toBe(false);
    expect(await support.supportSessionActive({ ...token, target: email('other') })).toBe(false);
    expect(await support.supportSessionActive(token, new Date(expiresAt.getTime() + 1))).toBe(false);
    // What resolveOrgId re-asks on every call, so an open stream stops too: live
    // from any scope, not past the token's exp.
    const { supportSessionLive } = await import('@/lib/platform/support-session');
    expect(await asA(() => supportSessionLive(token))).toBe(true);
    expect(await supportSessionLive(token, token.exp * 1000)).toBe(false);

    // A mutation under it is recorded in B; then it ends, server-side.
    await asA(() => support.recordSupportRequest(token, 'POST', '/api/sessions'));
    expect(await auditCount(B.org, 'support.request', targetB)).toBe(1);
    await asA(() => support.endSupportSession(token, platformAdmin));
    expect(await auditCount(B.org, 'support.end', targetB)).toBe(1);
    expect(await support.supportSessionActive(token)).toBe(false);
    expect(await asA(() => supportSessionLive(token))).toBe(false);

    // A new one replacing a live one ends it in its own org, in the same transaction.
    const second = { ...token, sessionId: randomUUID() };
    expect(await startB({ sessionId: second.sessionId })).toBe('started');
    expect(await support.supportSessionActive(second)).toBe(true);
    expect(await startB({ sessionId: randomUUID(), replacing: second })).toBe('started');
    expect(await support.supportSessionActive(second)).toBe(false);
    expect(await auditCount(B.org, 'support.end', targetB)).toBe(2);

    // A suspended org ends every session in it.
    const third = { ...token, sessionId: randomUUID() };
    expect(await startB({ sessionId: third.sessionId })).toBe('started');
    // Live only while its target is still a member of B.
    expect(await supportSessionLive(third)).toBe(true);
    const targetMembership = await admin.query(
      `DELETE FROM app.org_memberships m USING app.profiles p WHERE m.profile_id = p.id AND p.email = $1 AND m.org_id = $2 RETURNING m.profile_id, m.role`,
      [targetB, B.org],
    );
    try {
      expect(await supportSessionLive(third)).toBe(false);
    } finally {
      for (const { profile_id, role } of targetMembership.rows) {
        await admin.query(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, $3)`, [B.org, profile_id, role]);
      }
    }
    await admin.query(`UPDATE app.organizations SET status = 'suspended' WHERE id = $1`, [B.org]);
    try {
      expect(await support.supportSessionActive(third)).toBe(false);
      // Stopped, not ended: its requests are refused, saying why.
      expect(await asA(() => support.supportSessionStatus(third))).toEqual({ active: false, stopped: { why: 'org-suspended' } });
    } finally {
      await admin.query(`UPDATE app.organizations SET status = 'active' WHERE id = $1`, [B.org]);
    }

    // The console's member list, owners first, read in B from A's scope.
    const listed = await asA(() => support.listSupportMembers(B.org));
    expect(listed?.[0]).toEqual({ email: email('owner-b'), role: 'owner', disabled: false });
    expect(listed).toContainEqual({ email: targetB, role: 'member', disabled: false });
    expect(await support.listSupportMembers(randomUUID())).toBeNull();
    // B has no owner in the other tests.
    await admin.query(`DELETE FROM app.org_memberships WHERE profile_id = $1`, [ownerB]);
  });

  it("platform support sessions: an org's owner lists and ends its live ones, and no other org's owner can", async () => {
    const support = await import('@/lib/platform/support');
    const platformAdmin = email('support-1482');
    const targetB = `rls-b-${B.user.slice(0, 8)}@example.com`;
    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    const token = { sessionId, target: targetB, actor: platformAdmin, orgId: B.org, sid: 'sid-1', exp: Math.floor(expiresAt.getTime() / 1000) };
    expect(await support.startSupportSession({ sessionId, orgId: B.org, adminEmail: platformAdmin, targetEmail: targetB, reason: 'rls 1482', expiresAt, replacing: null })).toBe('started');

    // Listed in B, in B's scope; nothing in A.
    const listed = await ctx.runWithOrg(B.org, () => support.listLiveSupportSessions(B.org));
    expect(listed).toContainEqual(expect.objectContaining({ sessionId, adminEmail: platformAdmin, target: targetB, reason: 'rls 1482', expiresAt: expiresAt.toISOString() }));
    expect((await asA(() => support.listLiveSupportSessions(A.org))).map((s) => s.sessionId)).not.toContain(sessionId);

    // A's owner, acting in A, can't end B's session: no row anywhere, still on.
    const endsBefore = await superuserCount(`SELECT count(*) FROM app.audit_events WHERE action = 'support.end' AND metadata->>'sessionId' = $1`, [sessionId]);
    expect(endsBefore).toBe(0);
    expect(await asA(() => support.endSupportSessionAsOrg({ orgId: A.org, sessionId, ownerEmail: email('owner-a'), reason: null }))).toBe('not-found');
    expect(await superuserCount(`SELECT count(*) FROM app.audit_events WHERE action = 'support.end' AND metadata->>'sessionId' = $1`, [sessionId])).toBe(0);
    expect(await support.supportSessionActive(token)).toBe(true);
    const { supportSessionLive } = await import('@/lib/platform/support-session');
    expect(await asA(() => supportSessionLive(token))).toBe(true);

    // B's owner ends it: one end row in B, the owner as actor, and the session refused, saying who ended it.
    const ownerB = email('owner-b-1482');
    expect(await ctx.runWithOrg(B.org, () => support.endSupportSessionAsOrg({ orgId: B.org, sessionId, ownerEmail: ownerB, reason: 'not expected' }))).toBe('ended');
    const { rows: ends } = await admin.query(`SELECT org_id, actor_email, target, metadata FROM app.audit_events WHERE action = 'support.end' AND metadata->>'sessionId' = $1`, [sessionId]);
    expect(ends).toEqual([
      { org_id: B.org, actor_email: ownerB, target: targetB, metadata: { sessionId, how: 'ended-by-org', reason: 'not expected', supportAdmin: platformAdmin } },
    ]);
    expect(await asA(() => support.supportSessionStatus(token))).toEqual({ active: false, stopped: { why: 'ended-by-org', by: ownerB, reason: 'not expected' } });
    // What resolveOrgId re-asks for an open stream: it now refuses the session.
    expect(await asA(() => supportSessionLive(token))).toBe(false);
    expect((await ctx.runWithOrg(B.org, () => support.listLiveSupportSessions(B.org))).map((s) => s.sessionId)).not.toContain(sessionId);
    // Ending it again finds nothing live.
    expect(await ctx.runWithOrg(B.org, () => support.endSupportSessionAsOrg({ orgId: B.org, sessionId, ownerEmail: ownerB, reason: null }))).toBe('not-found');
  });

  it('the scheduler tick finds work across orgs but scores each session in its own org', async () => {
    const { schedulerTick } = await import('@/lib/scheduler/scheduler');
    const { ORG_CONFIG_SCHEMA_VERSION } = await import('@/lib/org-config/schema');
    const { invalidateOrgConfigCache } = await import('@/lib/org-config/current');
    for (const o of [A, B]) {
      // The job selects only orgs with an LLM set up; the judge itself is mocked.
      await admin.query(
        `INSERT INTO app.org_config_versions (org_id, version, org_yaml, schema_version, created_by)
         SELECT $1, COALESCE(MAX(version), 0) + 1, $2, $3, $4 FROM app.org_config_versions`,
        [o.org, 'org:\n  allowedEmailDomains: [example.com]\nllm:\n  defaultModel: claude-opus-5-5\n  apiKeyRef: secret:ANTHROPIC\n', ORG_CONFIG_SCHEMA_VERSION, email('llm-admin')],
      );
    }
    invalidateOrgConfigCache();
    for (const o of [A, B]) {
      const session = o === A ? randomUUID() : randomUUID();
      await admin.query(`INSERT INTO app.sessions (id, org_id, user_id, title) VALUES ($1, $2, $3, 'settled')`, [session, o.org, o.user]);
      await admin.query(`INSERT INTO app.messages (session_id, role, content, created_at) VALUES ($1, 'user', 'q', now() - interval '2 days')`, [session]);
      await admin.query(`INSERT INTO app.runs (org_id, session_id, user_id, status, started_at) VALUES ($1, $2, $3, 'completed', now() - interval '2 days')`, [o.org, session, o.user]);
      Object.assign(o, { settled: session });
    }
    const settled = (o: typeof A) => (o as typeof A & { settled: string }).settled;
    mocks.scopes.judge.length = 0;
    const now = new Date();
    now.setUTCHours(4);
    // The hourly sweeps have their own cases (or none here): claim their hour so the tick doesn't run them in the background over the shared DB.
    const hour = now.toISOString().slice(0, 13);
    Object.assign(globalThis, {
      __retentionPurgeRanUtcHour: hour,
      __impersonationStopSweepRanUtcHour: hour,
      __orgDeletionPurgeRanUtcHour: hour,
      __auditRewriteSweepRanUtcHour: hour,
      __evalSchedulesRanUtcHour: hour,
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await unscoped(() => schedulerTick(now));
      await vi.waitFor(
        async () => expect(await superuserCount(`SELECT count(*) FROM app.time_saved_estimates WHERE session_id = ANY($1)`, [[settled(A), settled(B)]])).toBe(2),
        { timeout: 5000 },
      );
    } finally {
      log.mockRestore();
    }
    const scopeOf = (id: string) => (mocks.scopes.judge as { sessionId: string; scope: unknown }[]).find((j) => j.sessionId === id)?.scope;
    expect(scopeOf(settled(A))).toEqual({ orgId: A.org });
    expect(scopeOf(settled(B))).toEqual({ orgId: B.org });
  });

  it("connection state is written in the org it records, from any caller's scope, and seen only there", async () => {
    const { db } = dbm;
    const { eq } = drizzle;
    const { recordConnectionTest } = await import('@/lib/warehouse/connection-state');
    await expect(asA(() => db.insert(s.connectionState).values({ orgId: B.org, connectionId: 'planted' }))).rejects.toMatchObject({ cause: { code: '42501' } });
    // The writer never throws, so the row's presence is what shows it was written.
    await asA(() => recordConnectionTest(B.org, 'finance', 'fp', { ok: true, latencyMs: 3 }, async () => []));
    expect(await superuserCount(`SELECT count(*) FROM app.connection_state WHERE org_id = $1 AND connection_id = 'finance' AND last_test_ok`, [B.org])).toBe(1);
    expect(await asA(() => db.select().from(s.connectionState).where(eq(s.connectionState.orgId, B.org)))).toEqual([]);
  });

  it('startup work runs in the deployment org: the pack seeds its config, then roles and the setup link follow', async () => {
    const { register } = await import('@/instrumentation');
    const env = { NEXT_RUNTIME: process.env.NEXT_RUNTIME, ORG_CONFIG_PACK: process.env.ORG_CONFIG_PACK };
    process.env.NEXT_RUNTIME = 'nodejs';
    process.env.ORG_CONFIG_PACK = 'acme';
    mocks.scopes.pack.length = 0;
    mocks.scopes.setupDone.length = 0;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error');
    try {
      await unscoped(() => register());
      await vi.waitFor(() => expect(mocks.scopes.setupDone).toHaveLength(1), { timeout: 5000 });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      log.mockRestore();
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(mocks.scopes.pack).toEqual([{ orgId: SINGLE_ORG_ID }]);
    expect(mocks.scopes.setupDone).toEqual([{ orgId: SINGLE_ORG_ID }]);
    expect(await superuserCount(`SELECT count(*) FROM app.org_config_versions WHERE org_id = $1 AND created_by = 'bootstrap:pack'`, [SINGLE_ORG_ID])).toBe(1);
  }, 15_000);
});
