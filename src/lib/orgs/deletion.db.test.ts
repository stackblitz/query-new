import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Org deletion against a real, migrated Postgres: two orgs with a row in every
 * table that has org_id (and children in tables that don't), one deleted and
 * purged. Every org_id table ends with none of its rows and the other org's
 * untouched, its data key and secrets are gone, and the people stay. A table
 * added with org_id fails here until seed() writes a row to it, so the purge's
 * coverage is checked, not assumed. Also the window: not purged before 30
 * days, restorable until then, not while a purge holds the org.
 * The unit suite has no database, so this runs only with
 * ORG_DELETION_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.ORG_DELETION_DB_TESTS === '1')('org deletion against Postgres', async () => {
  const { db, getLockPool, getPool } = await import('@/lib/db');
  const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { isOrgActive } = await import('./status');
  const { withAdvisoryLock } = await import('@/lib/scheduler/advisory-lock');
  const deletion = await import('./deletion');

  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const run = crypto.randomUUID().slice(0, 8);
  const orgs: string[] = [];
  const users: string[] = [];
  const DAY = 24 * 60 * 60 * 1000;
  // A purge pass sweeps every deleted org past its window, other suites' too, so
  // each pass here is limited to this suite's orgs (`only`) and runs on 2000's clock against orgs
  // deleted then; a single org's window is checked with purgeDeletedOrg instead.
  const LONG_AGO = new Date('2000-01-01T00:00:00Z');
  const q = async <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => (await admin.query<T>(text, params)).rows;

  /**
   * Versions are numbered globally: under saveOrgConfig's lock (SAVE_LOCK_KEY in
   * src/lib/org-config/store.ts), as other suites may number one at the same time.
   */
  async function nextConfigVersion(org: string): Promise<number> {
    await q('BEGIN');
    try {
      await q(`SELECT pg_advisory_xact_lock(hashtext('query-new:org-config-versions'))`);
      const [{ version }] = await q<{ version: number }>(
        `INSERT INTO app.org_config_versions (org_id, version) VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions)) RETURNING version`,
        [org],
      );
      await q('COMMIT');
      return version;
    } catch (err) {
      await q('ROLLBACK');
      throw err;
    }
  }

  /** An org with an owner and a row in every org_id table; returns its ids. */
  async function seed(tag: string) {
    const [{ id: org }] = await q<{ id: string }>(`INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id`, [`del-${tag}-${run}`, `Deletion ${tag}`]);
    const [{ id: user }] = await q<{ id: string }>(`INSERT INTO app.profiles (email, active_org_id) VALUES ($1, $2) RETURNING id`, [`del-${tag}-${run}@example.test`, org]);
    orgs.push(org);
    users.push(user);
    const p = [org, user, tag];
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'owner')`, [org, user]);
    await q(`INSERT INTO app.org_domains (org_id, domain) VALUES ($1, $2)`, [org, `${tag}-${run}.example.test`]);
    await q(`INSERT INTO app.org_invites (org_id, email, role) VALUES ($1, $2, 'member')`, [org, `invitee-${tag}-${run}@example.test`]);
    const [{ id: session }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, $3 || ' session') RETURNING id`, p);
    await q(`INSERT INTO app.messages (session_id, role, content) SELECT $1, 'user', 'm' || g FROM generate_series(1, 3) g`, [session]);
    const [{ id: runId }] = await q<{ id: string }>(`INSERT INTO app.runs (org_id, session_id, user_id) VALUES ($1, $2, $3) RETURNING id`, [org, session, user]);
    await q(`INSERT INTO app.claude_calls (org_id, run_id, user_id, source, model) VALUES ($1, $2, $3, 'agent', 'test')`, [org, runId, user]);
    // The run insert's trigger wrote its start; this one's run is already gone.
    await q(`INSERT INTO app.run_starts (run_id, org_id, started_at) VALUES (gen_random_uuid(), $1, now())`, [org]);
    await q(`INSERT INTO app.slack_event_claims (org_id, event_id) VALUES ($1, 'Ev' || $2)`, [org, tag]);
    await q(`INSERT INTO app.session_plans (org_id, session_id, purpose, steps, updated_by) VALUES ($1, $2, 'p', '[]', 'agent')`, [org, session]);
    const [{ id: evalRun }] = await q<{ id: string }>(
      `INSERT INTO app.eval_runs (org_id, started_by, status, config_version, case_ids, case_count) VALUES ($1, $2, 'completed', 1, '{c}', 1) RETURNING id`,
      [org, user],
    );
    await q(`INSERT INTO app.eval_case_results (org_id, eval_run_id, case_id, position, status, agent_run_id, session_id) VALUES ($1, $2, 'c', 0, 'passed', $3, $4)`, [
      org,
      evalRun,
      runId,
      session,
    ]);
    await q(`INSERT INTO app.eval_case_overrides (org_id, pack, case_id, base_hash, patch, created_by, updated_by) VALUES ($1, 'acme', 'c', 'h', '{"weight": 2}', $2, $2)`, [org, user]);
    await q(`INSERT INTO app.session_reads (org_id, session_id, user_id) VALUES ($1, $2, $3)`, [org, session, user]);
    await q(`INSERT INTO app.session_pins (org_id, session_id, user_id) VALUES ($1, $2, $3)`, [org, session, user]);
    await q(`INSERT INTO app.message_feedback (org_id, session_id, user_id, rating) VALUES ($1, $2, $3, 'up')`, [org, session, user]);
    await q(
      `INSERT INTO app.time_saved_estimates (org_id, session_id, user_id, activity_date, is_analytical, answer_quality, complexity_tier, judge_model, rubric_version)
       VALUES ($1, $2, $3, now(), true, 'good', 'standard', 'test', 'test')`,
      [org, session, user],
    );
    const [{ id: dashboard }] = await q<{ id: string }>(`INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'd') RETURNING id`, [org, user, session]);
    await q(`INSERT INTO app.dashboard_widgets (dashboard_id, type, config, position) VALUES ($1, 'kpi', '{}', '{}')`, [dashboard]);
    await q(`INSERT INTO app.dashboard_versions (dashboard_id, version_number, snapshot, author_kind) VALUES ($1, 1, '{}', 'agent')`, [dashboard]);
    await q(`INSERT INTO app.decks (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'deck')`, [org, user, session]);
    const [{ id: paper }] = await q<{ id: string }>(`INSERT INTO app.papers (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'paper') RETURNING id`, [org, user, session]);
    await q(`INSERT INTO app.paper_updates (paper_id, org_id, update, client_id, user_id) VALUES ($1, $2, '\\x0000', 'c', $3)`, [paper, org, user]);
    await q(`INSERT INTO app.paper_versions (paper_id, org_id, version_number, content, author_kind) VALUES ($1, $2, 1, '{}', 'baseline')`, [paper, org]);
    await q(`INSERT INTO app.paper_assets (paper_id, org_id, content, content_type, sha256, bytes) VALUES ($1, $2, '\\x89504e47', 'image/png', 'x', 4)`, [paper, org]);
    const [{ id: comment }] = await q<{ id: string }>(`INSERT INTO app.artifact_comments (paper_id, user_id, content) VALUES ($1, $2, 'c') RETURNING id`, [paper, user]);
    await q(`INSERT INTO app.comment_reply_slack_queue (org_id, user_id, thread_id, comment_id) VALUES ($1, $2, $3, $3)`, [org, user, comment]);
    const [{ id: monitor }] = await q<{ id: string }>(
      `INSERT INTO app.session_monitors (org_id, session_id, user_id, name, instructions, connection_ids, model, story_blocks, cron_expression, schedule_label, timezone, slot_times, ends_at)
       VALUES ($1, $2, $3, 'm', 'i', '{warehouse}', 'test', true, '0 9 * * *', 'daily', 'UTC', ARRAY[now()], now() + interval '1 day') RETURNING id`,
      [org, session, user],
    );
    await q(`INSERT INTO app.session_monitor_slots (org_id, monitor_id, slot_number, slot_at, status) VALUES ($1, $2, 1, now(), 'queued')`, [org, monitor]);
    await q(`INSERT INTO app.deck_themes (org_id, user_id, name, theme) VALUES ($1, $2, 'theme', '{}')`, [org, user]);
    const [{ id: workflow }] = await q<{ id: string }>(`INSERT INTO app.workflows (org_id, user_id, name, system_prompt) VALUES ($1, $2, 'app', 'p') RETURNING id`, [org, user]);
    await q(`INSERT INTO app.workflow_members (workflow_id, user_id, role) VALUES ($1, $2, 'owner')`, [workflow, user]);
    const [{ id: label }] = await q<{ id: string }>(`INSERT INTO app.labels (org_id, owner_user_id, name) VALUES ($1, $2, 'label') RETURNING id`, [org, user]);
    await q(`INSERT INTO app.session_labels (session_id, label_id) VALUES ($1, $2)`, [session, label]);
    const [{ id: schedule }] = await q<{ id: string }>(
      `INSERT INTO app.scheduled_queries (org_id, user_id, name, sql_query, cron_expression, schedule_label, threshold_metric, threshold_operator, threshold_value)
       VALUES ($1, $2, 's', 'SELECT 1', '0 * * * *', 'hourly', 'row_count', 'gt', 0) RETURNING id`,
      [org, user],
    );
    await q(
      `INSERT INTO app.scheduled_query_checks (scheduled_query_id, org_id, label, sql_query, threshold_metric, threshold_operator, threshold_value, cron_expression, schedule_label)
       VALUES ($1, $2, 'Check 1', 'SELECT 1', 'row_count', 'gt', 0, '0 * * * *', 'hourly')`,
      [schedule, org],
    );
    await q(`INSERT INTO app.notifications (org_id, user_id, type, title, body, scheduled_query_id) VALUES ($1, $2, 'threshold_alert', 't', 'b', $3)`, [org, user, schedule]);
    await q(`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/a.md', 'x')`, [org, user]);
    const [{ id: token }] = await q<{ id: string }>(`INSERT INTO app.api_tokens (org_id, user_id, prefix, token_hash, name) VALUES ($1, $2, 'p', $3, 't') RETURNING id`, [org, user, `hash-${tag}-${run}`]);
    await q(`INSERT INTO app.mcp_audit_log (org_id, user_id, token_id, tool_name, outcome) VALUES ($1, $2, $3, 'run_analysis', 'ok')`, [org, user, token]);
    await q(`INSERT INTO app.oauth_refresh_token_history (org_id, token_id, token_hash, rotated_at) VALUES ($1, $2, $3, now())`, [org, token, `refresh-${tag}-${run}`]);
    await q(
      `INSERT INTO app.oauth_authorization_codes (org_id, user_id, code_hash, client_hash, client_name, redirect_uri, code_challenge, expires_at, token_id)
        VALUES ($1, $2, $3, 'c', 'Claude', 'https://claude.ai/api/mcp/auth_callback', 'x', now(), $4)`,
      [org, user, `code-${tag}-${run}`, token],
    );
    await q(`INSERT INTO app.page_views (org_id, user_id, visited_path) VALUES ($1, $2, '/')`, [org, user]);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, 'x@example.test', 'user.add')`, [org]);
    await q(`INSERT INTO app.warehouse_query_log (org_id, purpose, sql_text, sql_digest, duration_ms) VALUES ($1, 'download', 'SELECT 1', 'd', 1)`, [org]);
    await q(`INSERT INTO app.warehouse_query_daily_usage (org_id, day, query_count, duration_ms) VALUES ($1, current_date, 1, 1)`, [org]);
    await q(`INSERT INTO app.custom_fonts (org_id, file_name, family, media_type, byte_size, data) VALUES ($1, 'f.woff2', 'F', 'font/woff2', 1, '\\x00')`, [org]);
    await q(`INSERT INTO app.brand_assets (org_id, kind, content, content_type, sha256) VALUES ($1, 'logo', '\\x00', 'image/png', 'h')`, [org]);
    const version = await nextConfigVersion(org);
    await q(`INSERT INTO app.org_config_drafts (org_id, created_by, status) VALUES ($1, 'x@example.test', 'failed')`, [org]);
    await q(
      `INSERT INTO app.org_config_proposals (org_id, file, base_version, proposed_content, summary, created_by_user_id, session_id) VALUES ($1, 'knowledge.md', $2, 'k', 's', $3, $4)`,
      [org, version, user, session],
    );
    await q(`INSERT INTO app.org_data_keys (id, org_id, wrapped_key, master_key_id) VALUES (gen_random_uuid(), $1, '\\x00', 'test')`, [org]);
    await q(`INSERT INTO app.platform_org_limits (org_id, limits) VALUES ($1, '{"maxConcurrentRuns": 2}')`, [org]);
    await q(`INSERT INTO app.connection_state (org_id, connection_id, last_test_at, last_test_ok) VALUES ($1, 'warehouse', now(), true)`, [org]);
    await q(
      `INSERT INTO app.widget_connection_unbinds (step, org_id, widget_id, dashboard_id, refused_connection_id, stored_in, previous_connection_id, unbound_connection_id)
       VALUES ('dat-1711', $1, gen_random_uuid(), $2, 'b_only', '{connection_id}', 'b_only', 'unbound:b_only')`,
      [org, dashboard],
    );
    for (const keyVersion of [1, 2]) {
      await q(`INSERT INTO app.org_secrets (name, org_id, ciphertext, iv, auth_tag, key_version) VALUES ($1, $2, '\\x00', '\\x00', '\\x00', $3)`, [
        `DEL_${tag.toUpperCase()}_${run}_V${keyVersion}`,
        org,
        keyVersion,
      ]);
    }
    return { org, user, session, dashboard };
  }

  const orgTables = async () =>
    (
      await q<{ table_name: string }>(
        `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.table_schema = 'app' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE' ORDER BY 1`,
      )
    ).map((r) => r.table_name);
  const countsFor = async (orgId: string) => {
    const counts: Record<string, number> = {};
    for (const table of await orgTables()) counts[table] = Number((await q<{ n: string }>(`SELECT count(*) AS n FROM app."${table}" WHERE org_id = $1`, [orgId]))[0].n);
    return counts;
  };
  const deleteOrgAt = (orgId: string, at: Date) => q(`UPDATE app.organizations SET status = 'deleted', deleted_at = $2 WHERE id = $1`, [orgId, at]);

  let a: Awaited<ReturnType<typeof seed>>;
  let b: Awaited<ReturnType<typeof seed>>;
  beforeAll(async () => {
    await admin.connect();
    a = await seed('a');
    b = await seed('b');
  }, 60_000);

  afterAll(async () => {
    if (orgs.length) {
      const live = (await q<{ id: string }>(`SELECT id FROM app.organizations WHERE id = ANY($1)`, [orgs])).map((r) => r.id);
      if (live.length) {
        await q(`UPDATE app.organizations SET status = 'deleted', deleted_at = now() - interval '400 days' WHERE id = ANY($1)`, [live]);
        for (const id of live) await deletion.purgeDeletedOrg(id, new Date());
      }
      await q(`DELETE FROM app.audit_events WHERE org_id = $1 AND target = ANY($2)`, [SINGLE_ORG_ID, orgs]);
      await q(`DELETE FROM app.profiles WHERE id = ANY($1)`, [users]);
    }
    await admin.end();
    await getPool().end();
    await getLockPool().end();
  });

  it('seeds a row in every table with org_id, so the purge is checked against all of them', async () => {
    const empty = Object.entries(await countsFor(a.org)).filter(([, n]) => n === 0).map(([table]) => table);
    expect(empty, 'add a row for these tables to seed()').toEqual([]);
    expect(await deletion.orgDataTables(db)).toEqual(expect.arrayContaining(await orgTables()));
    expect((await deletion.orgDataTables(db)).length).toBe((await orgTables()).length);
  });

  it("purges every org_id table of the deleted org past its window, and leaves another org's rows", async () => {
    const before = await countsFor(b.org);
    await deleteOrgAt(a.org, LONG_AGO);
    const results = await deletion.runOrgDeletionPurge(new Date(LONG_AGO.getTime() + 31 * DAY), orgs);
    expect(results.map((r) => r.orgId)).toContain(a.org);
    const mine = results.find((r) => r.orgId === a.org)!;
    expect(mine.dataKeysDestroyed).toBe(1);

    expect(Object.entries(await countsFor(a.org)).filter(([, n]) => n > 0)).toEqual([]);
    expect(await countsFor(b.org)).toEqual(before);
    // The children without org_id went with their parents.
    expect(await q(`SELECT 1 FROM app.messages WHERE session_id = $1`, [a.session])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.dashboard_widgets WHERE dashboard_id = $1`, [a.dashboard])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.messages WHERE session_id = $1`, [b.session])).toHaveLength(3);
    // The org row, and what cascades from it.
    expect(await q(`SELECT 1 FROM app.organizations WHERE id = $1`, [a.org])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.organizations WHERE id = $1`, [b.org])).toHaveLength(1);
    // The person stays, without the org.
    expect(await q(`SELECT active_org_id FROM app.profiles WHERE id = $1`, [a.user])).toEqual([{ active_org_id: null }]);
    // Recorded where it survives.
    const [event] = await q<{ actor_email: string; metadata: { slug: string; deleted: Record<string, number> } }>(
      `SELECT actor_email, metadata FROM app.audit_events WHERE org_id = $1 AND action = 'org.purge' AND target = $2`,
      [SINGLE_ORG_ID, a.org],
    );
    expect(event.actor_email).toBe(deletion.ORG_PURGE_ACTOR);
    expect(event.metadata.slug).toBe(`del-a-${run}`);
    expect(event.metadata.deleted.sessions).toBe(1);
  });

  it('deletes on request: owner only, typed slug, refused everywhere at once, restorable, and not purged before 30 days', async () => {
    const c = await seed('c');
    await expect(deletion.requestOrgDeletion({ orgId: c.org, actorEmail: `del-b-${run}@example.test`, confirmSlug: `del-c-${run}` })).rejects.toMatchObject({ status: 403 });
    await expect(deletion.requestOrgDeletion({ orgId: c.org, actorEmail: `del-c-${run}@example.test`, confirmSlug: 'wrong' })).rejects.toMatchObject({ status: 400 });
    expect(await isOrgActive(c.org)).toBe(true);

    const { deletedAt, purgeAfter } = await deletion.requestOrgDeletion({ orgId: c.org, actorEmail: `DEL-C-${run}@example.test`, confirmSlug: ` del-c-${run} ` });
    expect(purgeAfter.getTime() - deletedAt.getTime()).toBe(30 * DAY);
    expect(await isOrgActive(c.org)).toBe(false);
    await expect(deletion.requestOrgDeletion({ orgId: c.org, actorEmail: `del-c-${run}@example.test`, confirmSlug: `del-c-${run}` })).rejects.toMatchObject({ status: 409 });
    expect((await deletion.listDeletedOrgs()).map((o) => o.id)).toContain(c.org);

    // 29 days on: not yet.
    expect(await deletion.purgeDeletedOrg(c.org, new Date(deletedAt.getTime() + 29 * DAY))).toMatchObject({ skipped: true });
    expect((await countsFor(c.org)).sessions).toBe(1);

    await deletion.restoreOrg({ orgId: c.org, actorEmail: 'ops@example.test' });
    expect(await isOrgActive(c.org)).toBe(true);
    expect(await q(`SELECT status, deleted_at FROM app.organizations WHERE id = $1`, [c.org])).toEqual([{ status: 'active', deleted_at: null }]);
    const actions = (await q<{ action: string }>(`SELECT action FROM app.audit_events WHERE org_id = $1 ORDER BY created_at`, [c.org])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['org.delete', 'org.restore']));
    // Restored: a later purge leaves it.
    expect(await deletion.purgeDeletedOrg(c.org, new Date(deletedAt.getTime() + 31 * DAY))).toMatchObject({ skipped: true });
    await expect(deletion.restoreOrg({ orgId: c.org, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 404 });
  });

  it("can't be restored while a purge holds the org, and a purge skips an org restored since it was listed", async () => {
    const d = await seed('d');
    await deleteOrgAt(d.org, new Date(Date.now() - 29 * DAY));
    await withAdvisoryLock(getLockPool(), `org-purge:${d.org}`, async () => {
      await expect(deletion.restoreOrg({ orgId: d.org, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 409 });
    });
    await deletion.restoreOrg({ orgId: d.org, actorEmail: 'ops@example.test' });
    // Two days on, it would be due if it were still deleted.
    expect(await deletion.purgeDeletedOrg(d.org, new Date(Date.now() + 2 * DAY))).toMatchObject({ skipped: true });
    expect((await countsFor(d.org)).sessions).toBe(1);
  });

  it('refuses a restore past the window, once a purge may have started; a purge that stopped after the key is finished by the next pass', async () => {
    const { destroyOrgDataKey } = await import('@/lib/org-config/org-data-keys');
    const f = await seed('f');
    await deleteOrgAt(f.org, LONG_AGO);
    // A purge that failed right after its first step: the key is gone, the rows and the org are not.
    await destroyOrgDataKey(f.org);
    await expect(deletion.restoreOrg({ orgId: f.org, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 409 });
    expect(await q(`SELECT status FROM app.organizations WHERE id = $1`, [f.org])).toEqual([{ status: 'deleted' }]);
    expect((await deletion.runOrgDeletionPurge(new Date(LONG_AGO.getTime() + 31 * DAY), orgs)).map((r) => r.orgId)).toContain(f.org);
    expect(await q(`SELECT 1 FROM app.organizations WHERE id = $1`, [f.org])).toEqual([]);

    // The window is checked against the database's clock once the restore holds its locks.
    // In hours, not days: the window is 30 × 24h, and '30 days' spans a DST change in a non-UTC session.
    const g = await seed('g');
    await q(`UPDATE app.organizations SET status = 'deleted', deleted_at = clock_timestamp() - interval '720 hours' WHERE id = $1`, [g.org]);
    await expect(deletion.restoreOrg({ orgId: g.org, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 409 });
    await q(`UPDATE app.organizations SET deleted_at = clock_timestamp() - interval '720 hours' + interval '1 minute' WHERE id = $1`, [g.org]);
    await deletion.restoreOrg({ orgId: g.org, actorEmail: 'ops@example.test' });
    expect(await isOrgActive(g.org)).toBe(true);
  });

  it("checks the window against the database's clock, not a timestamp the caller took before waiting", async () => {
    const k = await seed('k');
    await q(`UPDATE app.organizations SET status = 'deleted', deleted_at = clock_timestamp() - interval '720 hours' - interval '1 second' WHERE id = $1`, [k.org]);
    // A restore whose own clock is an hour behind, as if it read it and then waited for a connection or a lock.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60 * 60 * 1000 });
    try {
      await expect(deletion.restoreOrg({ orgId: k.org, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 409 });
    } finally {
      vi.useRealTimers();
    }
    expect(await q(`SELECT status FROM app.organizations WHERE id = $1`, [k.org])).toEqual([{ status: 'deleted' }]);
  });

  it('skips the whole pass, with a log, while ORG_DELETION_PURGE=paused; runs as before once unset', async () => {
    const p = await seed('p');
    await deleteOrgAt(p.org, new Date(Date.now() - 31 * DAY));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('ORG_DELETION_PURGE', 'paused');
    try {
      expect(await deletion.runOrgDeletionPurge(new Date(), [p.org])).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('paused'));
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
    expect(await q(`SELECT status FROM app.organizations WHERE id = $1`, [p.org])).toEqual([{ status: 'deleted' }]);
    expect(await q(`SELECT 1 FROM app.org_data_keys WHERE org_id = $1`, [p.org])).toHaveLength(1);

    expect((await deletion.runOrgDeletionPurge(new Date(), [p.org])).map((r) => r.orgId)).toEqual([p.org]);
    expect(await q(`SELECT 1 FROM app.organizations WHERE id = $1`, [p.org])).toEqual([]);
  });

  it('purges only the listed orgs when given `only`, leaving another due org', async () => {
    const [m, n] = [await seed('m'), await seed('n')];
    await deleteOrgAt(m.org, LONG_AGO);
    await deleteOrgAt(n.org, LONG_AGO);
    const at = new Date(LONG_AGO.getTime() + 31 * DAY);
    expect((await deletion.runOrgDeletionPurge(at, [m.org])).map((r) => r.orgId)).toEqual([m.org]);
    expect(await q(`SELECT status FROM app.organizations WHERE id = $1`, [n.org])).toEqual([{ status: 'deleted' }]);
    expect((await countsFor(n.org)).sessions).toBe(1);
    expect(await deletion.runOrgDeletionPurge(at, [])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.organizations WHERE id = $1`, [n.org])).toHaveLength(1);
  });

  it("leaves no daily warehouse totals behind when the retention purge rolls up a deleted org's history mid-purge", async () => {
    const { warehouseQueryLog } = await import('@/lib/db/schema');
    const { deleteExpiredBatch } = await import('@/lib/scheduler/retention-purge');
    const r = await seed('r');
    await deleteOrgAt(r.org, new Date(Date.now() - 31 * DAY));
    // As if the org purge had already passed warehouse_query_daily_usage when a retention batch removed query history.
    await q(`DELETE FROM app.warehouse_query_daily_usage WHERE org_id = $1`, [r.org]);
    expect(await deleteExpiredBatch(warehouseQueryLog, r.org, new Date(Date.now() + DAY), 100)).toBe(1);
    expect(await q(`SELECT 1 FROM app.warehouse_query_daily_usage WHERE org_id = $1`, [r.org])).toHaveLength(1);

    expect(await deletion.purgeDeletedOrg(r.org, new Date())).not.toMatchObject({ skipped: true });
    expect(Object.entries(await countsFor(r.org)).filter(([, n]) => n > 0)).toEqual([]);
    // Once purged, a retention batch has nothing to roll up, so it writes no totals.
    expect(await deleteExpiredBatch(warehouseQueryLog, r.org, new Date(Date.now() + DAY), 100)).toBe(0);
    expect(await q(`SELECT 1 FROM app.warehouse_query_daily_usage WHERE org_id = $1`, [r.org])).toEqual([]);
  });

  it('refuses to restore an org with no active owner left', async () => {
    const h = await seed('h');
    await deletion.requestOrgDeletion({ orgId: h.org, actorEmail: `del-h-${run}@example.test`, confirmSlug: `del-h-${run}` });
    await q(`UPDATE app.profiles SET disabled_at = now() WHERE id = $1`, [h.user]);
    await expect(deletion.restoreOrg({ orgId: h.org, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('no active owner') });
    expect(await isOrgActive(h.org)).toBe(false);
  });

  it("refuses the deployment's own org", async () => {
    await expect(deletion.requestOrgDeletion({ orgId: SINGLE_ORG_ID, actorEmail: 'x@example.test', confirmSlug: 'x' })).rejects.toMatchObject({ status: 400 });
    await expect(deletion.purgeDeletedOrg(SINGLE_ORG_ID, new Date())).rejects.toThrow();
    // And the database refuses a deleted status without its time.
    await expect(q(`UPDATE app.organizations SET status = 'deleted' WHERE id = $1`, [b.org])).rejects.toThrow(/organizations_deleted_at_check/);
  });
});
