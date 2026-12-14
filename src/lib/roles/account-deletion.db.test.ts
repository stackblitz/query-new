import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Account deletion against a real, migrated Postgres: an org member deletes
 * their account; their org content moves to the org's owner, their own data
 * goes, what they wrote stays under a pseudonym, and their email is gone from
 * the audit log and the config rows. The only owner of an org is refused,
 * with nothing changed. A rewrite left unfinished is recorded and finished by
 * the sweep, which also takes the account's own requests that wrote after the
 * deletion. Runs only with ORG_DELETION_DB_TESTS=1 and DATABASE_URL.
 */
describe.runIf(process.env.ORG_DELETION_DB_TESTS === '1')('account deletion against Postgres', async () => {
  const { getPool, getLockPool } = await import('@/lib/db');
  const { SINGLE_ORG_ID } = await import('@/lib/db/schema');
  const { deleteOwnAccount, deletedUserPseudonym, rewriteAuditLog, runPendingAuditRewrites } = await import('./account-deletion');
  const { restoreOrg } = await import('@/lib/orgs/deletion');
  const { executeMemoryCommand } = await import('@/lib/agent/tools/memory');
  const { deleteOrgSecret } = await import('@/lib/org-config/secrets');

  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const run = crypto.randomUUID().slice(0, 8);
  const q = async <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => (await admin.query<T>(text, params)).rows;
  // One name per person across the file: a name another test used is an email with its own audit rows or live profile.
  const email = (who: string) => `acct-${who}-${run}@example.test`;
  const orgs: string[] = [];
  const users: string[] = [];

  async function profile(who: string, orgId: string, role: 'owner' | 'member') {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO app.profiles (email, active_org_id) VALUES ($1, $2) RETURNING id`, [email(who), orgId]);
    users.push(id);
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, $3)`, [orgId, id, role]);
    return id;
  }
  async function org(tag: string) {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO app.organizations (slug, name) VALUES ($1, $2) RETURNING id`, [`acct-${tag}-${run}`, `Account ${tag} ${run}`]);
    orgs.push(id);
    return id;
  }

  const now = async () => (await q<{ t: string }>(`SELECT clock_timestamp()::text AS t`))[0].t;
  const afterGrace = () => new Date(Date.now() + 2 * 60 * 60 * 1000);

  let o = '';
  let owner = '';
  let ann = '';
  let annSession = '';
  let ownerSession = '';
  let other = '';
  beforeAll(async () => {
    await admin.connect();
    o = await org('o');
    owner = await profile('owner', o, 'owner');
    ann = await profile('ann', o, 'member');
    [{ id: annSession }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'ann''s') RETURNING id`, [o, ann]);
    [{ id: ownerSession }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'owner''s') RETURNING id`, [o, owner]);
    await q(`INSERT INTO app.messages (session_id, role, content, created_by_user_id) VALUES ($1, 'user', 'hello', $2)`, [ownerSession, ann]);
    await q(`INSERT INTO app.session_members (session_id, user_id, role) VALUES ($1, $2, 'editor')`, [ownerSession, ann]);
    await q(`INSERT INTO app.session_pins (org_id, session_id, user_id) VALUES ($1, $2, $3)`, [o, ownerSession, ann]);
    await q(`INSERT INTO app.dashboards (org_id, user_id, session_id, title) VALUES ($1, $2, $3, 'd')`, [o, ann, annSession]);
    await q(
      `INSERT INTO app.session_monitors (org_id, session_id, user_id, name, instructions, connection_ids, model, story_blocks, cron_expression, schedule_label, timezone, slot_times, ends_at)
       VALUES ($1, $2, $3, 'm', 'i', '{}', 'test', true, '0 9 * * *', 'daily', 'UTC', ARRAY[now() + interval '1 day'], now() + interval '2 days')`,
      [o, annSession, ann],
    );
    await q(`INSERT INTO app.labels (org_id, owner_user_id, name) VALUES ($1, $2, $3)`, [o, ann, `label-${run}`]);
    await q(`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/me.md', 'private')`, [o, ann]);
    await q(`INSERT INTO app.notifications (org_id, user_id, type, title, body) VALUES ($1, $2, 't', 't', 'b')`, [o, ann]);
    await q(`INSERT INTO app.api_tokens (org_id, user_id, prefix, token_hash, name) VALUES ($1, $2, 'p', $3, 't')`, [o, ann, `acct-${run}`]);
    await q(`INSERT INTO app.page_views (org_id, user_id, visited_path) VALUES ($1, $2, '/')`, [o, ann]);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, $2, 'user.add', $3, $4)`, [
      o,
      email('ann'),
      email('bob'),
      JSON.stringify({ actingAs: email('ann') }),
    ]);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target) VALUES ($1, $2, 'user.add', $3)`, [o, email('owner'), email('ann')]);
    // Another tenant's history naming someone whose email ends with ann's, next to ann's own.
    other = await org('other');
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'x@example.test', 'user.remove', 'y@example.test', $2)`, [
      other,
      JSON.stringify({ reassignedTo: `jo${email('ann')}`, notified: [email('ann'), `jo${email('ann')}`] }),
    ]);
    // Versions are numbered globally: under saveOrgConfig's lock (SAVE_LOCK_KEY in src/lib/org-config/store.ts), as other suites may number one at the same time.
    await q('BEGIN');
    try {
      await q(`SELECT pg_advisory_xact_lock(hashtext('query-new:org-config-versions'))`);
      await q(`INSERT INTO app.org_config_versions (org_id, version, created_by) VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions), $2)`, [o, email('ann')]);
      await q('COMMIT');
    } catch (err) {
      await q('ROLLBACK');
      throw err;
    }
    await q(`INSERT INTO app.org_invites (org_id, email, role) VALUES ($1, $2, 'member')`, [o, email('ann')]);
  });

  afterAll(async () => {
    for (const table of ['messages']) await q(`DELETE FROM app."${table}" WHERE session_id IN (SELECT id FROM app.sessions WHERE org_id = ANY($1))`, [orgs]);
    for (const table of ['audit_events', 'org_config_versions', 'org_config_drafts', 'org_config_proposals', 'labels', 'dashboards', 'sessions', 'agent_memories', 'notifications', 'api_tokens', 'page_views', 'org_invites', 'org_memberships', 'org_secrets', 'brand_assets']) {
      await q(`DELETE FROM app."${table}" WHERE org_id = ANY($1)`, [orgs]);
    }
    await q(`DELETE FROM app.audit_events WHERE org_id = $1 AND actor_email = ANY($2)`, [SINGLE_ORG_ID, users.map(deletedUserPseudonym)]);
    await q(`DELETE FROM app.pending_audit_rewrites WHERE profile_id = ANY($1) OR email LIKE $2`, [users, `%-${run}@example.test`]);
    await q(`DELETE FROM app.profiles WHERE id = ANY($1)`, [users]);
    await q(`DELETE FROM app.organizations WHERE id = ANY($1)`, [orgs]);
    await admin.end();
    await getPool().end();
    await getLockPool().end();
  });

  it('refuses the only owner of an org, naming it, and changes nothing', async () => {
    const solo = await org('solo');
    const sam = await profile('sam', solo, 'owner');
    await q(`INSERT INTO app.agent_memories (org_id, user_id, path, content) VALUES ($1, $2, '/memories/sam.md', 'x')`, [solo, sam]);
    await expect(deleteOwnAccount({ profileId: sam, email: email('sam'), confirmEmail: email('sam') })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(`Account solo ${run}`),
    });
    expect(await q(`SELECT email FROM app.profiles WHERE id = $1`, [sam])).toEqual([{ email: email('sam') }]);
    expect(await q(`SELECT 1 FROM app.agent_memories WHERE user_id = $1`, [sam])).toHaveLength(1);
  });

  it('lets the only owner of an org they already deleted delete their account; the purge takes that org', async () => {
    const { requestOrgDeletion } = await import('@/lib/orgs/deletion');
    const gone = await org('gone');
    const gil = await profile('gil', gone, 'owner');
    await q(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'gil''s')`, [gone, gil]);
    await expect(deleteOwnAccount({ profileId: gil, email: email('gil'), confirmEmail: email('gil') })).rejects.toMatchObject({ status: 409 });
    await requestOrgDeletion({ orgId: gone, actorEmail: email('gil'), confirmSlug: `acct-gone-${run}` });
    const { reassigned } = await deleteOwnAccount({ profileId: gil, email: email('gil'), confirmEmail: email('gil') });
    expect(reassigned).toEqual([]);
    expect(await q(`SELECT user_id FROM app.sessions WHERE org_id = $1`, [gone])).toEqual([{ user_id: gil }]);
    expect(await q(`SELECT email FROM app.profiles WHERE id = $1`, [gil])).toEqual([{ email: null }]);
    // Nobody is left to run it, so it can't come back.
    await expect(restoreOrg({ orgId: gone, actorEmail: 'ops@example.test' })).rejects.toMatchObject({ status: 409 });
  });

  it('serializes a restore with the sole owner deleting their account: the org is never active without an owner', async () => {
    const { requestOrgDeletion } = await import('@/lib/orgs/deletion');
    const race = await org('race');
    const joe = await profile('joe', race, 'owner');
    await requestOrgDeletion({ orgId: race, actorEmail: email('joe'), confirmSlug: `acct-race-${run}` });
    await q(`INSERT INTO app.org_invites (org_id, email, role) VALUES ($1, $2, 'member')`, [other, email('joe')]);

    // A second connection holds joe's invite, so the deletion stops after its checks and its
    // membership delete, at deleting his invites, with its transaction open.
    const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    const waiting = async (sqlText: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await q(sqlText)).length > 0) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for: ${sqlText}`);
    };
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM app.org_invites WHERE email = $1 FOR UPDATE`, [email('joe')]);
      const deletion = deleteOwnAccount({ profileId: joe, email: email('joe'), confirmEmail: email('joe') });
      deletion.catch(() => {});
      await waiting(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'delete from %org_invites%'`);

      let restoreSettled = false;
      const restore = restoreOrg({ orgId: race, actorEmail: 'ops@example.test' }).finally(() => (restoreSettled = true));
      restore.catch(() => {});
      // The restore either finishes while the deletion is held, or waits on the role lock.
      for (let i = 0; i < 200 && !restoreSettled; i++) {
        const onRoleLock = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory' AND query ILIKE '%pg_advisory_xact_lock(hashtext(%'`;
        if ((await q(onRoleLock)).length > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await blocker.query('COMMIT');

      const [deleted, restored] = await Promise.allSettled([deletion, restore]);
      expect(deleted.status).toBe('fulfilled');
      expect(restored).toMatchObject({ status: 'rejected', reason: { status: 409, message: expect.stringContaining('no active owner') } });
      const state = await q<{ status: string; owners: number }>(
        `SELECT o.status, (SELECT count(*)::int FROM app.org_memberships m JOIN app.profiles p ON p.id = m.profile_id
                            WHERE m.org_id = o.id AND m.role = 'owner' AND p.disabled_at IS NULL) AS owners
           FROM app.organizations o WHERE o.id = $1`,
        [race],
      );
      expect(state).toEqual([{ status: 'deleted', owners: 0 }]);
    } finally {
      await blocker.end();
    }
  });

  it("moves their content in an org waiting for its purge to its other owner, so a restore brings it back owned", async () => {
    const { requestOrgDeletion } = await import('@/lib/orgs/deletion');
    const both = await org('both');
    const hal = await profile('hal', both, 'owner');
    const ivy = await profile('ivy', both, 'owner');
    const [{ id: halSession }] = await q<{ id: string }>(`INSERT INTO app.sessions (org_id, user_id, title) VALUES ($1, $2, 'hal''s') RETURNING id`, [both, hal]);
    await requestOrgDeletion({ orgId: both, actorEmail: email('ivy'), confirmSlug: `acct-both-${run}` });
    const { reassigned } = await deleteOwnAccount({ profileId: hal, email: email('hal'), confirmEmail: email('hal') });
    expect(reassigned).toEqual([{ orgId: both, to: email('ivy'), counts: expect.objectContaining({ sessions: 1 }) }]);
    await restoreOrg({ orgId: both, actorEmail: 'ops@example.test' });
    expect(await q(`SELECT user_id FROM app.sessions WHERE id = $1`, [halSession])).toEqual([{ user_id: ivy }]);
  });

  it('refuses a confirmation that is not their email', async () => {
    await expect(deleteOwnAccount({ profileId: ann, email: email('ann'), confirmEmail: email('owner') })).rejects.toMatchObject({ status: 400 });
  });

  it("moves their org content to an owner, deletes their own data, and keeps what they wrote under a pseudonym", async () => {
    const pseudonym = deletedUserPseudonym(ann);
    const result = await deleteOwnAccount({ profileId: ann, email: email('ann'), confirmEmail: ` ${email('ann').toUpperCase()} ` });
    expect(result.reassigned).toEqual([{ orgId: o, to: email('owner'), counts: expect.objectContaining({ sessions: 1, dashboards: 1, labels: 1 }) }]);

    // Content: the org's, now the owner's.
    expect(await q(`SELECT user_id FROM app.sessions WHERE id = $1`, [annSession])).toEqual([{ user_id: owner }]);
    expect(await q(`SELECT count(*)::int AS n FROM app.dashboards WHERE org_id = $1 AND user_id = $2`, [o, owner])).toEqual([{ n: 1 }]);
    // A monitor runs as its owner: it ends, and is not handed to the new owner.
    expect(await q(`SELECT user_id, status, status_reason, next_run_at FROM app.session_monitors WHERE session_id = $1`, [annSession])).toEqual([
      { user_id: ann, status: 'ended', status_reason: 'access_lost', next_run_at: null },
    ]);
    // Their own data: gone.
    for (const table of ['agent_memories', 'notifications', 'api_tokens', 'page_views', 'session_members', 'session_pins']) {
      expect(await q(`SELECT 1 FROM app."${table}" WHERE user_id = $1`, [ann]), table).toEqual([]);
    }
    expect(await q(`SELECT 1 FROM app.org_memberships WHERE profile_id = $1`, [ann])).toEqual([]);
    expect(await q(`SELECT 1 FROM app.org_invites WHERE email = $1`, [email('ann')])).toEqual([]);
    // What they wrote: kept, by the tombstone profile, which has no email.
    expect(await q(`SELECT created_by_user_id FROM app.messages WHERE session_id = $1`, [ownerSession])).toEqual([{ created_by_user_id: ann }]);
    const [tomb] = await q<{ email: string | null; deleted_at: Date | null; disabled_at: Date | null; removed_at: Date | null; role: string }>(
      `SELECT email, deleted_at, disabled_at, removed_at, role FROM app.profiles WHERE id = $1`,
      [ann],
    );
    expect(tomb).toMatchObject({ email: null, role: 'member', deleted_at: expect.any(Date), disabled_at: expect.any(Date), removed_at: expect.any(Date) });
    // Their email: nowhere it was stored as text.
    const mentions = await q(
      `SELECT 1 FROM app.audit_events WHERE actor_email = $1 OR target = $1 OR strpos(metadata::text, to_jsonb($1::text)::text) > 0
       UNION ALL SELECT 1 FROM app.org_config_versions WHERE created_by = $1`,
      [email('ann')],
    );
    expect(mentions).toEqual([]);
    // Nor in the record of the rewrite, kept for the sweep's run after the grace and deleted by it.
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [ann])).toHaveLength(1);
    await runPendingAuditRewrites(afterGrace(), [ann]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [ann])).toEqual([]);
    // Whole values only: someone else's email that ends with hers is left as it was.
    expect(await q(`SELECT metadata FROM app.audit_events WHERE org_id = $1 AND action = 'user.remove'`, [other])).toEqual([
      { metadata: { reassignedTo: `jo${email('ann')}`, notified: [pseudonym, `jo${email('ann')}`] } },
    ]);
    expect(await q(`SELECT actor_email, target, metadata FROM app.audit_events WHERE org_id = $1 AND action = 'user.add' ORDER BY actor_email`, [o])).toEqual([
      { actor_email: email('owner'), target: pseudonym, metadata: null },
      { actor_email: pseudonym, target: email('bob'), metadata: { actingAs: pseudonym } },
    ]);
    // Recorded, pseudonymously, in the org and the deployment's.
    for (const orgId of [o, SINGLE_ORG_ID]) {
      expect(await q(`SELECT 1 FROM app.audit_events WHERE org_id = $1 AND action = 'user.delete_account' AND actor_email = $2`, [orgId, pseudonym]), orgId).toHaveLength(1);
    }
    // A run still going can't write a memory for her.
    expect(await executeMemoryCommand(ann, o, { command: 'create', path: '/memories/late.md', file_text: 'x' })).toMatch(/account has been deleted/);
    expect(await q(`SELECT 1 FROM app.agent_memories WHERE user_id = $1`, [ann])).toEqual([]);
    // Gone: a second attempt finds no account.
    await expect(deleteOwnAccount({ profileId: ann, email: email('ann'), confirmEmail: email('ann') })).rejects.toMatchObject({ status: 404 });
  });

  it('rewrites the email as written before sign-in lowercased emails, in mixed case, in the audit log and the rows that name who saved them', async () => {
    const legacyOrg = await org('legacy');
    const lea = await profile('lea', legacyOrg, 'member');
    const legacy = `Acct-Lea-${run}@Example.Test`;
    expect(legacy.toLowerCase()).toBe(email('lea'));
    const pseudonym = deletedUserPseudonym(lea);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, $2, 'user.add', $2, $3)`, [
      legacyOrg,
      legacy,
      JSON.stringify({ member: legacy, notified: [legacy, `jo${legacy}`] }),
    ]);
    await q('BEGIN');
    try {
      await q(`SELECT pg_advisory_xact_lock(hashtext('query-new:org-config-versions'))`);
      await q(`INSERT INTO app.org_config_versions (org_id, version, created_by) VALUES ($1, (SELECT coalesce(max(version), 0) + 1 FROM app.org_config_versions), $2)`, [legacyOrg, legacy]);
      await q('COMMIT');
    } catch (err) {
      await q('ROLLBACK');
      throw err;
    }
    await q(`INSERT INTO app.org_secrets (name, org_id, ciphertext, iv, auth_tag, key_version, updated_by) VALUES ($1, $2, '\\x00', '\\x00', '\\x00', 1, $3)`, [
      `acct-legacy-${run}`,
      legacyOrg,
      legacy,
    ]);
    await q(`INSERT INTO app.brand_assets (org_id, kind, content, content_type, sha256, created_by) VALUES ($1, 'logo', '\\x00', 'image/png', 'x', $2)`, [legacyOrg, legacy]);
    await q(`INSERT INTO app.org_config_drafts (org_id, created_by) VALUES ($1, $2)`, [legacyOrg, legacy]);
    await q(
      `INSERT INTO app.org_config_proposals (org_id, file, base_version, proposed_content, summary, created_by_user_id, status, decided_by) VALUES ($1, 'knowledge.md', 1, 'x', 's', $2, 'accepted', $3)`,
      [legacyOrg, owner, legacy],
    );

    await deleteOwnAccount({ profileId: lea, email: email('lea'), confirmEmail: email('lea') });
    await runPendingAuditRewrites(afterGrace(), [lea]);
    expect(await q(`SELECT actor_email, target, metadata FROM app.audit_events WHERE org_id = $1 AND action = 'user.add'`, [legacyOrg])).toEqual([
      { actor_email: pseudonym, target: pseudonym, metadata: { member: pseudonym, notified: [pseudonym, `jo${legacy}`] } },
    ]);
    expect(
      await q(
        `SELECT created_by AS by FROM app.org_config_versions WHERE org_id = $1
         UNION ALL SELECT updated_by FROM app.org_secrets WHERE org_id = $1
         UNION ALL SELECT created_by FROM app.brand_assets WHERE org_id = $1
         UNION ALL SELECT created_by FROM app.org_config_drafts WHERE org_id = $1
         UNION ALL SELECT decided_by FROM app.org_config_proposals WHERE org_id = $1`,
        [legacyOrg],
      ),
    ).toEqual(Array.from({ length: 5 }, () => ({ by: pseudonym })));
  });

  it("records the rewrite in the deletion, visible while the rewrite runs after commit, and keeps it for the sweep's run after the grace", async () => {
    const kim = await profile('kim', o, 'member');
    const [{ id: row }] = await q<{ id: string }>(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'user.add') RETURNING id`, [o, email('kim')]);
    // A second connection holds kim's audit row, so the rewrite waits on it after the deletion commits.
    const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM app.audit_events WHERE id = $1 FOR UPDATE`, [row]);
      const [{ pid }] = (await blocker.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows;
      const deletion = deleteOwnAccount({ profileId: kim, email: email('kim'), confirmEmail: email('kim') });
      deletion.catch(() => {});
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        // Blocked by this blocker only: other suites run deletions, and their rewrites, on the same database.
        waiting = (await q(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%WITH batch%'`, [pid])).length > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 25));
      }
      expect(waiting).toBe(true);
      const [pending] = await q<{ email: string; attempts: number; grace: boolean }>(
        `SELECT email, attempts, next_attempt_at >= cutoff + interval '15 minutes' AS grace FROM app.pending_audit_rewrites WHERE profile_id = $1`,
        [kim],
      );
      expect(pending).toEqual({ email: email('kim'), attempts: 0, grace: true });
      // The profile's email is already gone: the record is the only way left to find the audit rows.
      expect(await q(`SELECT email FROM app.profiles WHERE id = $1`, [kim])).toEqual([{ email: null }]);
      await blocker.query('COMMIT');
      await deletion;
    } finally {
      await blocker.end();
    }
    expect(await q(`SELECT actor_email FROM app.audit_events WHERE id = $1`, [row])).toEqual([{ actor_email: deletedUserPseudonym(kim) }]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [kim])).toHaveLength(1);
    await runPendingAuditRewrites(afterGrace(), [kim]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [kim])).toEqual([]);
  });

  it('the sweep finishes a recorded rewrite once due, by its cutoff, and deletes the record', async () => {
    const swept = await org('swept');
    const profileId = crypto.randomUUID();
    const who = email('eve');
    const pseudonym = deletedUserPseudonym(profileId);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'user.add')`, [swept, who]);
    // As if the deletion's own attempt never ran (the process died after commit).
    await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at, attempts) VALUES ($1, $2, clock_timestamp(), now() + interval '1 hour', 2)`, [profileId, who]);
    // Written after the cutoff: the same email invited again, a new person.
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target) VALUES ($1, 'x@example.test', 'user.invite', $2)`, [swept, who]);

    await runPendingAuditRewrites(new Date(), [profileId]);
    expect(await q(`SELECT attempts FROM app.pending_audit_rewrites WHERE profile_id = $1`, [profileId])).toEqual([{ attempts: 2 }]);
    expect(await q(`SELECT count(*)::int AS n FROM app.audit_events WHERE org_id = $1 AND (actor_email = $2 OR target = $2)`, [swept, who])).toEqual([{ n: 2 }]);

    await runPendingAuditRewrites(afterGrace(), [profileId]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [profileId])).toEqual([]);
    expect(await q(`SELECT action, actor_email, target FROM app.audit_events WHERE org_id = $1 ORDER BY action`, [swept])).toEqual([
      { action: 'user.add', actor_email: pseudonym, target: null },
      { action: 'user.invite', actor_email: 'x@example.test', target: who },
    ]);
  });

  it('rewrites the audit log batch by batch over the whole log, idempotently', async () => {
    const batched = await org('batched');
    const who = email('cat');
    const pseudonym = 'deleted-user:batched';
    for (let i = 0; i < 7; i++) {
      await q(`INSERT INTO app.audit_events (org_id, actor_email, action, metadata) VALUES ($1, 'x@example.test', 'user.add', $2)`, [
        batched,
        JSON.stringify(i % 2 ? { by: who } : { by: `jo${who}` }),
      ]);
    }
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target) VALUES ($1, $2, 'user.add', $2)`, [batched, who]);
    // Batches of 2 cross every boundary of the log, whatever else it holds.
    const cutoff = await now();
    expect(await rewriteAuditLog(who, pseudonym, cutoff, { batchSize: 2 })).toBe(4);
    expect(await q(`SELECT metadata->>'by' AS by, count(*)::int AS n FROM app.audit_events WHERE org_id = $1 AND metadata IS NOT NULL GROUP BY 1 ORDER BY 1`, [batched])).toEqual([
      { by: pseudonym, n: 3 },
      { by: `jo${who}`, n: 4 },
    ]);
    expect(await q(`SELECT actor_email, target FROM app.audit_events WHERE org_id = $1 AND metadata IS NULL`, [batched])).toEqual([{ actor_email: pseudonym, target: pseudonym }]);
    expect(await rewriteAuditLog(who, pseudonym, cutoff, { batchSize: 2 })).toBe(0);
  });

  it("rewrites a sign-in's hashed actor too", async () => {
    const signIns = await org('sign-ins');
    const who = email('sid');
    const { authenticatedActor } = await import('@/lib/auth/audit');
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'sign_in.success')`, [signIns, authenticatedActor(who)]);
    expect(await rewriteAuditLog(who, 'deleted-user:sign-ins', await now())).toBe(1);
    expect(await q(`SELECT actor_email FROM app.audit_events WHERE org_id = $1`, [signIns])).toEqual([{ actor_email: 'deleted-user:sign-ins' }]);
  });

  it('leaves the email alone in audit rows written after the deletion, while the rewrite runs', async () => {
    const later = await org('later');
    const who = email('dan');
    const pseudonym = 'deleted-user:later';
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target) VALUES ($1, 'x@example.test', 'user.add', $2)`, [later, who]);
    const cutoff = await now();
    // The re-invite lands between the first two batches, with an id after every cursor, so the scan reaches it.
    const reinvite = `ffffffff-ffff-4fff-bfff-${crypto.randomUUID().slice(-12)}`;
    let injected = false;
    const rewritten = await rewriteAuditLog(who, pseudonym, cutoff, {
      batchSize: 1,
      afterBatch: async () => {
        if (injected) return;
        injected = true;
        await q(`INSERT INTO app.audit_events (id, org_id, actor_email, action, target) VALUES ($1, $2, 'y@example.test', 'user.add', $3)`, [reinvite, later, who]);
      },
    });
    expect(rewritten).toBe(1);
    expect(await q(`SELECT actor_email, target FROM app.audit_events WHERE org_id = $1 ORDER BY actor_email`, [later])).toEqual([
      { actor_email: 'x@example.test', target: pseudonym },
      { actor_email: 'y@example.test', target: who },
    ]);
  });

  it("keeps the email in an invite whose transaction began before the cutoff but wrote after it (waiting on the deletion's lock)", async () => {
    const waited = await org('waited');
    const who = email('ida');
    const inviter = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await inviter.connect();
    try {
      // Its transaction, and so its now(), begins before the deletion's cutoff ...
      await inviter.query('BEGIN');
      await inviter.query('SELECT 1');
      await new Promise((r) => setTimeout(r, 20));
      const cutoff = await now();
      // ... and it writes once the deletion has committed and released the role lock.
      await inviter.query(`INSERT INTO app.audit_events (org_id, actor_email, action, target) VALUES ($1, 'x@example.test', 'user.add', $2)`, [waited, who]);
      await inviter.query('COMMIT');
      expect(await rewriteAuditLog(who, 'deleted-user:ida', cutoff)).toBe(0);
    } finally {
      await inviter.end();
    }
    expect(await q(`SELECT target FROM app.audit_events WHERE org_id = $1`, [waited])).toEqual([{ target: who }]);
  });

  it("rewrites the account's own request that waited on the deletion's lock and wrote its audit row after the cutoff (no role lock)", async () => {
    const sid = await profile('sid', o, 'member');
    const secret = `acct-secret-${run}`;
    await q(`INSERT INTO app.org_secrets (name, org_id, ciphertext, iv, auth_tag, key_version, updated_by) VALUES ($1, $2, '\\x00', '\\x00', '\\x00', 1, $3)`, [secret, o, email('sid')]);
    const [{ id: asset }] = await q<{ id: string }>(
      `INSERT INTO app.brand_assets (org_id, kind, content, content_type, sha256, created_by) VALUES ($1, 'logo', '\\x00', 'image/png', 'x', $2) RETURNING id`,
      [o, email('sid')],
    );
    const waitingOn = async (pattern: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await q(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1`, [pattern])).length > 0) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };
    // Holds the deletion open after it took the secret's row (pseudonymising updated_by): brand assets come next.
    const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM app.brand_assets WHERE id = $1 FOR UPDATE`, [asset]);
      const deletion = deleteOwnAccount({ profileId: sid, email: email('sid'), confirmEmail: email('sid') });
      deletion.catch(() => {});
      expect(await waitingOn('%update "app"."brand_assets"%')).toBe(true);
      // Sid's own request, already past its auth check, deletes that secret: it waits on the deletion's row lock.
      const removal = deleteOrgSecret(o, secret, email('sid'));
      removal.catch(() => {});
      expect(await waitingOn('%delete from "app"."org_secrets"%')).toBe(true);
      await blocker.query('COMMIT');
      await deletion;
      expect(await removal).toBe(true);
    } finally {
      await blocker.end();
    }
    // Its row is after the cutoff, so the deletion's own run may have missed it; the record is kept for the sweep's.
    expect(
      await q(
        `SELECT a.created_at > p.cutoff AS late FROM app.audit_events a, app.pending_audit_rewrites p WHERE a.org_id = $1 AND a.action = 'org_secret.delete' AND a.target = $2 AND p.profile_id = $3`,
        [o, secret, sid],
      ),
    ).toEqual([{ late: true }]);
    await runPendingAuditRewrites(afterGrace(), [sid]);
    expect(await q(`SELECT actor_email FROM app.audit_events WHERE org_id = $1 AND action = 'org_secret.delete' AND target = $2`, [o, secret])).toEqual([
      { actor_email: deletedUserPseudonym(sid) },
    ]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [sid])).toEqual([]);
  });

  it('ends the grace when the same email signs up again: its requests from then on keep the email', async () => {
    const regrace = await org('regrace');
    const gone = crypto.randomUUID();
    const who = email('rae');
    await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [gone, who]);
    // The deleted account's request in flight, then the new account's own.
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'connector.update')`, [regrace, who]);
    await profile('rae', regrace, 'member');
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'dashboard.create')`, [regrace, who]);

    await runPendingAuditRewrites(afterGrace(), [gone]);
    expect(await q(`SELECT action, actor_email FROM app.audit_events WHERE org_id = $1 ORDER BY action`, [regrace])).toEqual([
      { action: 'connector.update', actor_email: deletedUserPseudonym(gone) },
      { action: 'dashboard.create', actor_email: who },
    ]);
  });

  it("rewrites someone else's share that looked the account up before the deletion and named it in metadata after the cutoff (no role lock)", async () => {
    const shared = await org('shared');
    const gone = crypto.randomUUID();
    const who = email('noa');
    await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [gone, who]);
    for (const action of ['session.member_add', 'session.member_role_change', 'deck.member_add', 'deck.member_remove', 'workflow.member_add']) {
      await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'x@example.test', $2, 'shared', $3)`, [shared, action, JSON.stringify({ member: who })]);
    }
    // Not a share of an existing account: an invite of the same email after the cutoff is a new person's.
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'x@example.test', 'user.invite', $2, $3)`, [shared, who, JSON.stringify({ email: who })]);
    // Once the email signs up again, a share of it is the new account's.
    await profile('noa', shared, 'member');
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'x@example.test', 'session.member_add', 'later', $2)`, [shared, JSON.stringify({ member: who })]);

    await runPendingAuditRewrites(afterGrace(), [gone]);
    expect(await q(`SELECT action, target, metadata FROM app.audit_events WHERE org_id = $1 ORDER BY action, target`, [shared])).toEqual([
      { action: 'deck.member_add', target: 'shared', metadata: { member: deletedUserPseudonym(gone) } },
      { action: 'deck.member_remove', target: 'shared', metadata: { member: deletedUserPseudonym(gone) } },
      { action: 'session.member_add', target: 'later', metadata: { member: who } },
      { action: 'session.member_add', target: 'shared', metadata: { member: deletedUserPseudonym(gone) } },
      { action: 'session.member_role_change', target: 'shared', metadata: { member: deletedUserPseudonym(gone) } },
      { action: 'user.invite', target: who, metadata: { email: who } },
      { action: 'workflow.member_add', target: 'shared', metadata: { member: deletedUserPseudonym(gone) } },
    ]);
  });

  // A new account of the same email within the grace: its rows keep the email, however it interleaves.

  it('the grace ends at a sign-up of the same email during the scan: rows the new account writes before a later batch keep the email', async () => {
    const scan = await org('scan');
    const gone = crypto.randomUUID();
    const who = email('una');
    const [{ cutoff }] = await q<{ cutoff: string }>(
      `INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), clock_timestamp()) RETURNING cutoff::text AS cutoff`,
      [gone, who],
    );
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'connector.update')`, [scan, who]);
    const until = (await q<{ t: string }>(`SELECT ($1::timestamptz + interval '15 minutes')::text AS t`, [cutoff]))[0].t;
    // The new account signs up after the first batch and writes a row the scan has yet to reach.
    const accept = `ffffffff-ffff-4fff-bfff-${crypto.randomUUID().slice(-12)}`;
    let injected = false;
    await rewriteAuditLog(who, deletedUserPseudonym(gone), cutoff, {
      grace: { profileId: gone, until },
      batchSize: 1,
      afterBatch: async () => {
        if (injected) return;
        injected = true;
        users.push((await q<{ id: string }>(`INSERT INTO app.profiles (email) VALUES ($1) RETURNING id`, [who]))[0].id);
        await q(`INSERT INTO app.audit_events (id, org_id, actor_email, action) VALUES ($1, $2, $3, 'user.add_accept')`, [accept, scan, who]);
      },
    });
    expect(await q(`SELECT action, actor_email FROM app.audit_events WHERE org_id = $1 ORDER BY action`, [scan])).toEqual([
      { action: 'connector.update', actor_email: deletedUserPseudonym(gone) },
      { action: 'user.add_accept', actor_email: who },
    ]);
  });

  it("the grace ends at an invite join that began before the cutoff: its profile's created_at is earlier, its rows still keep the email", async () => {
    const joined = await org('joined');
    const gone = crypto.randomUUID();
    const who = email('val');
    const joiner = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await joiner.connect();
    try {
      // Its transaction, and so the profile's created_at (now()), begins before the deletion's cutoff ...
      await joiner.query('BEGIN');
      await joiner.query('SELECT 1');
      await new Promise((r) => setTimeout(r, 20));
      await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [gone, who]);
      await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'connector.update')`, [joined, who]);
      // ... and it writes once the deletion has committed, as joinInvitedOrgs does after the role lock.
      const [{ id }] = (await joiner.query<{ id: string }>(`INSERT INTO app.profiles (email) VALUES ($1) RETURNING id`, [who])).rows;
      users.push(id);
      await joiner.query(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'user.add_accept')`, [joined, who]);
      await joiner.query('COMMIT');
    } finally {
      await joiner.end();
    }
    expect(await q(`SELECT p.created_at < r.cutoff AS early FROM app.profiles p, app.pending_audit_rewrites r WHERE p.email = $1 AND r.profile_id = $2`, [who, gone])).toEqual([
      { early: true },
    ]);
    await runPendingAuditRewrites(afterGrace(), [gone]);
    expect(await q(`SELECT action, actor_email FROM app.audit_events WHERE org_id = $1 ORDER BY action`, [joined])).toEqual([
      { action: 'connector.update', actor_email: deletedUserPseudonym(gone) },
      { action: 'user.add_accept', actor_email: who },
    ]);
  });

  it("the grace ends at the new account even once it is deleted in turn: the first's sweep leaves the second's late rows to the second", async () => {
    const again = await org('again');
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'owner')`, [again, owner]);
    const first = crypto.randomUUID();
    const who = email('wes');
    await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [first, who]);
    const second = await profile('wes', again, 'member');
    await deleteOwnAccount({ profileId: second, email: who, confirmEmail: who });
    // The second account's own request in flight, written after its deletion: its email is gone from profiles.
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'dashboard.create')`, [again, who]);

    // Only the first is due: its run must not take the second's row.
    await runPendingAuditRewrites(new Date(), [first, second]);
    const late = () => q(`SELECT actor_email FROM app.audit_events WHERE org_id = $1 AND action = 'dashboard.create'`, [again]);
    expect(await late()).toEqual([{ actor_email: who }]);
    await runPendingAuditRewrites(afterGrace(), [first, second]);
    expect(await late()).toEqual([{ actor_email: deletedUserPseudonym(second) }]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = ANY($1)`, [[first, second]])).toEqual([]);
  });

  it("a second deletion of the same email leaves the first's still-pending rows to the first's pseudonym", async () => {
    const twice = await org('twice');
    const who = email('max');
    // The first account: deleted, its rewrite failed and is backing off.
    const first = crypto.randomUUID();
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'session.create')`, [twice, who]);
    await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at, attempts) VALUES ($1, $2, clock_timestamp(), now() + interval '1 day', 3)`, [first, who]);
    // The same email signs up again, and deletes that account before the retry.
    const second = await profile('max', twice, 'member');
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'owner')`, [twice, owner]);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action) VALUES ($1, $2, 'dashboard.create')`, [twice, who]);
    await deleteOwnAccount({ profileId: second, email: who, confirmEmail: who });

    const actors = () => q(`SELECT action, actor_email FROM app.audit_events WHERE org_id = $1 AND action <> 'user.delete_account' ORDER BY action`, [twice]);
    expect(await actors()).toEqual([
      { action: 'dashboard.create', actor_email: deletedUserPseudonym(second) },
      { action: 'session.create', actor_email: who },
    ]);
    await runPendingAuditRewrites(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000), [first, second]);
    expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = ANY($1)`, [[first, second]])).toEqual([]);
    expect(await actors()).toEqual([
      { action: 'dashboard.create', actor_email: deletedUserPseudonym(second) },
      { action: 'session.create', actor_email: deletedUserPseudonym(first) },
    ]);
  });

  it("a second deletion of the same email leaves a share that looked the first up after its cutoff to the first's grace", async () => {
    const lookup = await org('lookup');
    await q(`INSERT INTO app.org_memberships (org_id, profile_id, role) VALUES ($1, $2, 'owner')`, [lookup, owner]);
    const who = email('ida');
    // The first account is deleted, its rewrite pending; someone else's share that looked it up writes after the cutoff.
    const first = crypto.randomUUID();
    await q(`INSERT INTO app.pending_audit_rewrites (profile_id, email, cutoff, next_attempt_at) VALUES ($1, $2, clock_timestamp(), clock_timestamp())`, [first, who]);
    await q(`INSERT INTO app.audit_events (org_id, actor_email, action, target, metadata) VALUES ($1, 'x@example.test', 'deck.member_add', 'shared', $2)`, [lookup, JSON.stringify({ member: who })]);
    // The email signs up again and that account is deleted; only its own rewrite runs.
    const second = await profile('ida', lookup, 'member');
    await deleteOwnAccount({ profileId: second, email: who, confirmEmail: who });

    const share = () => q(`SELECT metadata FROM app.audit_events WHERE org_id = $1 AND action = 'deck.member_add'`, [lookup]);
    expect(await share()).toEqual([{ metadata: { member: who } }]);
    await runPendingAuditRewrites(afterGrace(), [first, second]);
    expect(await share()).toEqual([{ metadata: { member: deletedUserPseudonym(first) } }]);
  });

  it("erases the email from every org's Bolt connection, through its compare-and-swap, and again after the grace", async () => {
    vi.stubEnv('ENCRYPTION_SECRET', 'acct-bolt-db-test-secret--------');
    vi.stubEnv('ORG_DATA_KEYS', 'on');
    const { boltSecretName, orgBoltStateStore } = await import('@/lib/agent/tools/bolt');
    const [conn, left, shredded] = [await org('bolt'), await org('bolt-left'), await org('bolt-shredded')];
    try {
      await profile('bolt-owner', conn, 'owner');
      await profile('bolt-left-owner', left, 'owner');
      const bea = await profile('bea', conn, 'member');
      const who = email('bea');
      const cb = 'https://query.new/api/admin/connectors/bolt/oauth/callback';
      const tokens = { access_token: 'a', token_type: 'Bearer', refresh_token: 'r' };
      const at = new Date().toISOString();
      const theirs = { state: 's-bea', redirectUri: cb, startedAt: at };
      const others = { state: 's-owner', redirectUri: cb, startedAt: at };
      await orgBoltStateStore(conn, who).update(() => ({ tokens, redirectUri: cb, clients: { [cb]: { client_id: 'c' } }, connectedBy: who, connectedAt: at, pending: { [who]: theirs, [email('bolt-owner')]: others } }));
      // An org she is no longer in still names her, in another case.
      await orgBoltStateStore(left, email('bolt-left-owner')).update(() => ({ connectedBy: who.toUpperCase(), connectedAt: at, pending: { [who]: theirs } }));
      // One whose purge has destroyed its data key: nobody can read it, and it doesn't hold the rewrite back.
      await orgBoltStateStore(shredded, email('bolt-shredded-owner')).update(() => ({ connectedBy: who, connectedAt: at }));
      await q(`DELETE FROM app.org_data_keys WHERE org_id = $1`, [shredded]);
      const stored = () => Promise.all([conn, left].map((orgId) => orgBoltStateStore(orgId, 'reader').load()));
      const pseudonym = deletedUserPseudonym(bea);

      await deleteOwnAccount({ profileId: bea, email: who, confirmEmail: who });
      expect(await stored()).toEqual([
        { tokens, redirectUri: cb, clients: { [cb]: { client_id: 'c' } }, connectedBy: pseudonym, connectedAt: at, pending: { [email('bolt-owner')]: others } },
        { connectedBy: pseudonym, connectedAt: at },
      ]);
      expect(JSON.stringify(await stored()).toLowerCase()).not.toContain(who);
      const rows = () => q(`SELECT org_id, updated_by FROM app.org_secrets WHERE name = ANY($1) ORDER BY org_id`, [[conn, left].map(boltSecretName)]);
      expect((await rows()).map((r) => r.updated_by)).toEqual([pseudonym, pseudonym]);

      // Her callback, in flight at the deletion, lands after it; then the email signs up again and starts its own.
      await orgBoltStateStore(conn, who).update((s) => ({ ...s, connectedBy: who, connectedAt: new Date(Date.now() - 1000).toISOString() }));
      await profile('bea', left, 'owner');
      const anew = { state: 's-new', redirectUri: cb, startedAt: new Date(Date.now() + 1000).toISOString() };
      await orgBoltStateStore(left, who).update((s) => ({ ...s, pending: { [who]: anew } }));

      await runPendingAuditRewrites(afterGrace(), [bea]);
      expect(await q(`SELECT 1 FROM app.pending_audit_rewrites WHERE profile_id = $1`, [bea])).toEqual([]);
      const [afterConn, afterLeft] = await stored();
      expect(afterConn.connectedBy).toBe(pseudonym);
      expect(afterLeft).toEqual({ connectedBy: pseudonym, connectedAt: at, pending: { [who]: anew } });
    } finally {
      // Other tests' deletions scan every org's Bolt connection, without this key.
      await q(`DELETE FROM app.org_secrets WHERE org_id = ANY($1)`, [[conn, left, shredded]]);
      vi.unstubAllEnvs();
    }
  });
});
