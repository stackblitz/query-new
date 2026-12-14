import { PgDialect } from 'drizzle-orm/pg-core';
import { DrizzleQueryError, getTableColumns, is, SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The sweep of pending audit log rewrites, against a stand-in
 * database: due records are rewritten and deleted; a failure backs off on its
 * own record and doesn't stop the rest. The real-database path is in
 * account-deletion.db.test.ts.
 */

const execute = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ db: { execute, transaction: vi.fn() } }));
vi.mock('@/lib/admin', () => ({ invalidateProfileAccessCache: vi.fn() }));
type BoltState = import('@/lib/agent/tools/bolt').BoltOAuthState;
// Each org's Bolt connection in memory, as orgBoltStateStore would read and write it; `failing` orgs' writes throw.
const bolt = vi.hoisted(() => ({ states: new Map<string, unknown>(), actors: [] as string[], failing: new Set<string>() }));
vi.mock('@/lib/agent/tools/bolt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agent/tools/bolt')>();
  return {
    ...actual,
    orgBoltStateStore: (orgId: string, actor: string) => ({
      key: orgId,
      load: async () => (bolt.states.get(orgId) ?? {}) as BoltState,
      update: async (change: (s: BoltState) => BoltState) => {
        if (bolt.failing.has(orgId)) throw new Error('canceling statement due to statement timeout');
        const next = change((bolt.states.get(orgId) ?? {}) as BoltState);
        bolt.states.set(orgId, next);
        bolt.actors.push(actor);
        return next;
      },
      clear: async () => void bolt.states.delete(orgId),
    }),
  };
});

const { AUDIT_REWRITE_GRACE_MS, AUDIT_REWRITE_SWEEP_LIMIT, auditRewriteBackoffMs, deleteOwnAccount, deletedUserPseudonym, runPendingAuditRewrites } = await import('./account-deletion');
const { auditEvents, profiles, shareLinks } = await import('@/lib/db/schema');
const { db } = await import('@/lib/db');
const { boltSecretName } = await import('@/lib/agent/tools/bolt');

const dialect = new PgDialect();
const MIN = 60 * 1000;
const now = new Date('2026-11-17T05:00:00.000Z');
const pending = (profileId: string, attempts = 0) => ({ profileId, email: `${profileId}@example.test`, cutoff: '2026-11-16 10:00:00.123456+00', attempts });

/**
 * The statements run, as text and params; `failFor` emails make the rewrite throw, `failBackoff` the
 * backoff update; `earlier` maps an email to an earlier pending deletion's cutoff, `earlierActor` to
 * when this account took the email from it; the rewrite scans `batches` batches.
 */
function stubDb(
  rows: ReturnType<typeof pending>[],
  opts: {
    failFor?: string[];
    failBackoff?: boolean;
    earlier?: Record<string, string>;
    earlierActor?: Record<string, string>;
    batches?: number;
    /** Orgs with a Bolt connection, and when a new account took the email (ms). */
    boltOrgs?: string[];
    supersededMs?: number;
  } = {},
) {
  const graceEnd = '2026-11-16 10:15:00.123456+00';
  const ran: { sql: string; params: unknown[] }[] = [];
  // As the driver fails: drizzle's wrapper, whose message lists the params, around Postgres's error.
  const fail = (q: { sql: string; params: unknown[] }) => new DrizzleQueryError(q.sql, q.params, Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
  execute.mockImplementation(async (query: SQL) => {
    const q = dialect.sqlToQuery(query);
    q.sql = q.sql.trim();
    ran.push(q);
    if (q.sql.startsWith('SELECT (SELECT max(cutoff)')) {
      const email = q.params[0] as string;
      return { rows: [{ since: opts.earlier?.[email] ?? null, actorSince: opts.earlierActor?.[email] ?? null, graceEnd, supersededMs: opts.supersededMs ?? null }] };
    }
    if (q.sql.includes('starts_with(s.name')) {
      // An org_secrets row that only looks like one is skipped by its name.
      return { rows: [...(opts.boltOrgs ?? []).map((org) => ({ org_id: org, name: boltSecretName(org) })), { org_id: 'o-x', name: boltSecretName('o-y') }] };
    }
    if (q.sql.includes('FROM "app"."pending_audit_rewrites"') && q.sql.startsWith('SELECT')) return { rows };
    if (q.sql.includes('WITH batch')) {
      if (opts.failFor?.some((email) => q.params.includes(email))) throw fail(q);
      const scanned = ran.filter((r) => r.sql.includes('WITH batch')).length;
      return { rows: [{ last: scanned < (opts.batches ?? 1) ? `id-${scanned}` : null, n: 0 }] };
    }
    if (q.sql.startsWith('UPDATE "app"."pending_audit_rewrites"') && opts.failBackoff) throw fail(q);
    return { rows: [] };
  });
  return ran;
}

beforeEach(() => {
  execute.mockReset();
  bolt.states.clear();
  bolt.actors.length = 0;
  bolt.failing.clear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('deleteOwnAccount share links', () => {
  it('revokes all creator links inside the deletion transaction, even with no owned content', async () => {
    const updates: { table: unknown; values: unknown; where: unknown }[] = [];
    const me = { id: 'p-1', email: 'p-1@example.test', role: 'member', removedAt: null, deletedAt: null };
    vi.mocked(db.transaction).mockImplementationOnce(async (fn) => {
      const tx = {
        execute: async (query: SQL) => ({ rows: dialect.sqlToQuery(query).sql.includes('RETURNING cutoff') ? [{ cutoff: '2026-11-16 10:00:00+00' }] : [] }),
        select: () => {
          let table: unknown;
          const query: unknown = new Proxy(() => {}, { get: (_t, key) => {
            if (key === 'from') return (t: unknown) => ((table = t), query);
            if (key === 'then') return (ok: (rows: unknown[]) => unknown) => ok(table === profiles ? [me] : []);
            return () => query;
          } });
          return query;
        },
        delete: () => ({ where: async () => {} }),
        update: (table: unknown) => ({ set: (values: unknown) => ({ where: async (cond: SQL) => {
          updates.push({ table, values, where: dialect.sqlToQuery(cond) });
        } }) }),
        insert: () => ({ values: async () => {} }),
      };
      // No content in any org, but a creator can still have links on reassigned sessions.
      return fn(tx as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0]);
    });
    stubDb([]);
    await deleteOwnAccount({ profileId: me.id, email: me.email, confirmEmail: me.email });
    expect(updates.filter((w) => w.table === shareLinks)).toMatchObject([{
      table: shareLinks, values: { isActive: false }, where: { sql: '"app"."share_links"."created_by" = $1', params: [me.id] },
    }]);
  });
});

describe('auditRewriteBackoffMs', () => {
  it('waits 15 minutes after the first failure, doubling, at most a day', () => {
    expect(AUDIT_REWRITE_GRACE_MS).toBe(15 * MIN);
    expect([1, 2, 3, 4].map(auditRewriteBackoffMs)).toEqual([15 * MIN, 30 * MIN, 60 * MIN, 120 * MIN]);
    expect(auditRewriteBackoffMs(8)).toBe(24 * 60 * MIN);
    expect(auditRewriteBackoffMs(50)).toBe(24 * 60 * MIN);
  });
});

describe('runPendingAuditRewrites', () => {
  it('takes the due records, oldest due first and a bounded number', async () => {
    const ran = stubDb([]);
    expect(await runPendingAuditRewrites(now)).toEqual({ finished: 0, failed: 0 });
    expect(ran).toHaveLength(1);
    expect(ran[0].sql).toMatch(/WHERE next_attempt_at <= \$1::timestamptz ORDER BY next_attempt_at LIMIT \$2/);
    expect(ran[0].params).toEqual([now.toISOString(), AUDIT_REWRITE_SWEEP_LIMIT]);
  });

  it('rewrites each one by its own email, pseudonym and cutoff, then deletes its record', async () => {
    const ran = stubDb([pending('p-1'), pending('p-2', 3)]);
    expect(await runPendingAuditRewrites(now)).toEqual({ finished: 2, failed: 0 });
    const rewrites = ran.filter((q) => q.sql.includes('WITH batch'));
    expect(rewrites).toHaveLength(2);
    for (const [i, id] of ['p-1', 'p-2'].entries()) {
      expect(rewrites[i].params).toEqual(expect.arrayContaining([`${id}@example.test`, deletedUserPseudonym(id), '2026-11-16 10:00:00.123456+00']));
    }
    const deletes = ran.filter((q) => q.sql.startsWith('DELETE FROM "app"."pending_audit_rewrites"'));
    expect(deletes.map((q) => q.params[0])).toEqual(['p-1', 'p-2']);
    expect(ran.some((q) => q.sql.startsWith('UPDATE "app"."pending_audit_rewrites"'))).toBe(false);
  });

  it('backs off a failed one by its attempts, keeps its record, and still finishes the rest', async () => {
    const ran = stubDb([pending('p-1', 2), pending('p-2')], { failFor: ['p-1@example.test'] });
    expect(await runPendingAuditRewrites(now)).toEqual({ finished: 1, failed: 1 });
    const updates = ran.filter((q) => q.sql.startsWith('UPDATE "app"."pending_audit_rewrites"'));
    expect(updates.map((q) => q.params)).toEqual([[3, new Date(now.getTime() + auditRewriteBackoffMs(3)).toISOString(), 'p-1']]);
    const deletes = ran.filter((q) => q.sql.startsWith('DELETE FROM "app"."pending_audit_rewrites"'));
    expect(deletes.map((q) => q.params[0])).toEqual(['p-2']);
  });

  it("logs a failure by the pseudonym and Postgres's reason, never the email the query's params hold", async () => {
    stubDb([pending('p-1')], { failFor: ['p-1@example.test'], failBackoff: true });
    await runPendingAuditRewrites(now);
    const calls = vi.mocked(console.error).mock.calls;
    expect(calls.map((c) => c[0])).toEqual([
      `[account-deletion] Audit log rewrite failed for ${deletedUserPseudonym('p-1')} (attempt 1), retrying from ${new Date(now.getTime() + 15 * MIN).toISOString()}: 57014: canceling statement due to statement timeout`,
      `[account-deletion] Could not record the failed audit log rewrite for ${deletedUserPseudonym('p-1')}: 57014: canceling statement due to statement timeout`,
    ]);
    expect(JSON.stringify(calls)).not.toContain('p-1@example.test');
  });

  it("leaves an earlier pending deletion's rows of the same email to it: only rows after its cutoff", async () => {
    const later = { ...pending('p-2'), email: 'same@example.test', cutoff: '2026-11-16 12:00:00+00' };
    const ran = stubDb([later], { earlier: { 'same@example.test': '2026-11-16 10:00:00.123456+00' } });
    await runPendingAuditRewrites(now);
    const lookup = ran.find((q) => q.sql.startsWith('SELECT (SELECT max(cutoff)'))!;
    expect(lookup.sql).toMatch(/WHERE email = \$1 AND cutoff < \$2::timestamptz\)::text AS since/);
    expect(lookup.params.slice(0, 2)).toEqual(['same@example.test', later.cutoff]);
    const rewrite = ran.find((q) => q.sql.includes('WITH batch'))!;
    expect(rewrite.sql).toMatch(/a\.created_at <= \$\d+::timestamptz AND a\.created_at > \$\d+::timestamptz/);
    expect(rewrite.params).toEqual(expect.arrayContaining([later.cutoff, '2026-11-16 10:00:00.123456+00']));
  });

  it('has no lower bound when no earlier deletion of the email is pending', async () => {
    const ran = stubDb([pending('p-1')]);
    await runPendingAuditRewrites(now);
    expect(ran.find((q) => q.sql.includes('WITH batch'))!.sql).not.toMatch(/a\.created_at <= \$\d+::timestamptz AND a\.created_at >/);
  });

  // A sign-in's actor, as src/lib/auth/audit.ts writes it.
  const hashedActor = (email: string) => `sha256:${createHash('sha256').update(email).digest('hex')}`;

  it("also rewrites rows after the cutoff up to the grace's end, by actor or a share's member only: requests in flight that looked the account up", async () => {
    const ran = stubDb([pending('p-1')]);
    await runPendingAuditRewrites(now);
    const lookup = ran.find((q) => q.sql.startsWith('SELECT (SELECT max(cutoff)'))!;
    // The grace: 15 minutes after the cutoff.
    expect(lookup.sql).toMatch(/\(\$\d+::timestamptz \+ \$\d+::interval\)::text AS "graceEnd"/);
    expect(lookup.params).toEqual(expect.arrayContaining(['p-1@example.test', '900000 milliseconds']));
    const rewrite = ran.find((q) => q.sql.includes('WITH batch'))!;
    const grace = rewrite.sql.match(
      /OR \(a\.created_at > \$(\d+)::timestamptz AND a\.created_at <= \$(\d+)::timestamptz\s+AND \(\(lower\(a\.actor_email\) = \$(\d+) OR a\.actor_email = \$(\d+)\) OR \(a\.action IN \(([$\d, ]+)\) AND lower\(a\.metadata->>'member'\) = \$(\d+)\)\)/,
    );
    expect(grace).not.toBeNull();
    const param = (n: string) => rewrite.params[+n.replace('$', '') - 1];
    expect([grace![1], grace![2], grace![3], grace![4], grace![6]].map(param)).toEqual([
      pending('p-1').cutoff, '2026-11-16 10:15:00.123456+00', 'p-1@example.test', hashedActor('p-1@example.test'), 'p-1@example.test',
    ]);
    expect(grace![5].split(', ').map(param)).toEqual(['session.member_add', 'session.member_role_change', 'deck.member_add', 'deck.member_remove', 'workflow.member_add']);
  });

  // The grace ends at its record's superseded_at, set by the profiles trigger (drizzle/0084) when a
  // new profile takes the email. Each case below let a new account's rows into the old pseudonym
  // while the bound was the first profile created after the cutoff, looked up once.
  const graceBound = (q: { sql: string; params: unknown[] }) => {
    const m = q.sql.match(
      /AND EXISTS \(SELECT 1 FROM "app"."pending_audit_rewrites" p WHERE p\.profile_id = \$(\d+)\s+AND \(p\.superseded_at IS NULL OR a\.created_at < p\.superseded_at\)\)\)/,
    );
    return m && q.params[+m[1] - 1];
  };

  it('a sign-up during the scan: every batch reads the bound again, from the record', async () => {
    const ran = stubDb([pending('p-1')], { batches: 3 });
    await runPendingAuditRewrites(now);
    const batches = ran.filter((q) => q.sql.includes('WITH batch'));
    expect(batches).toHaveLength(3);
    expect(batches.map(graceBound)).toEqual(['p-1', 'p-1', 'p-1']);
  });

  it("an invite join whose transaction began before the cutoff: the bound doesn't come from profiles.created_at", async () => {
    const ran = stubDb([pending('p-1')]);
    await runPendingAuditRewrites(now);
    expect(ran.some((q) => q.sql.includes('"app"."profiles"'))).toBe(false);
    // The trigger stamps when the profile is written, not when its transaction began.
    const migration = readFileSync(new URL('../../../drizzle/0084_pending_audit_rewrites.sql', import.meta.url), 'utf8');
    expect(migration).toMatch(/SET "superseded_at" = clock_timestamp\(\)\s+WHERE "email" = NEW\."email" AND "superseded_at" IS NULL/);
    expect(migration).toMatch(/AFTER INSERT OR UPDATE OF "email" ON "app"\."profiles"/);
  });

  it("the new account deleted again within the grace: each record's bound is its own, by profile id, not by the email", async () => {
    const [first, second] = [pending('p-1'), { ...pending('p-2'), email: 'p-1@example.test', cutoff: '2026-11-16 10:05:00+00' }];
    const ran = stubDb([first, second], { earlier: { 'p-1@example.test': first.cutoff } });
    await runPendingAuditRewrites(now);
    expect(ran.filter((q) => q.sql.includes('WITH batch')).map(graceBound)).toEqual(['p-1', 'p-2']);
  });

  it("leaves an earlier deletion's own requests in its grace to it: rows as actor only from when this account took the email", async () => {
    const later = { ...pending('p-2'), email: 'same@example.test', cutoff: '2026-11-16 12:00:00+00' };
    const ran = stubDb([later], { earlier: { 'same@example.test': '2026-11-16 10:00:00+00' }, earlierActor: { 'same@example.test': '2026-11-16 10:03:00+00' } });
    await runPendingAuditRewrites(now);
    const lookup = ran.find((q) => q.sql.startsWith('SELECT (SELECT max(cutoff)'))!;
    expect(lookup.sql).toMatch(/\(SELECT coalesce\(superseded_at, cutoff\) FROM "app"."pending_audit_rewrites" WHERE email = \$\d+ AND cutoff < \$\d+::timestamptz\s+ORDER BY cutoff DESC LIMIT 1\)::text AS "actorSince"/);
    const rewrite = ran.find((q) => q.sql.includes('WITH batch'))!;
    const actor = [...rewrite.sql.matchAll(/\(lower\(a\.actor_email\) = \$(\d+) OR a\.actor_email = \$(\d+)\) AND a\.created_at >= \$(\d+)::timestamptz/g)];
    // In the SET and in the WHERE alike.
    expect(actor).toHaveLength(2);
    for (const m of actor) {
      expect(m.slice(1).map((n) => rewrite.params[+n - 1])).toEqual(['same@example.test', hashedActor('same@example.test'), '2026-11-16 10:03:00+00']);
    }
  });

  it('keeps the record until the grace is over, so a run after it takes the rows written in it', async () => {
    const ran = stubDb([pending('p-1')]);
    await runPendingAuditRewrites(now);
    const del = ran.find((q) => q.sql.startsWith('DELETE FROM "app"."pending_audit_rewrites"'))!;
    expect(del.sql).toMatch(/WHERE profile_id = \$1 AND cutoff \+ \$2::interval <= \$3::timestamptz$/);
    expect(del.params).toEqual(['p-1', '900000 milliseconds', now.toISOString()]);
  });

  it("doesn't throw when the backoff can't be recorded either: the record stays due for the next sweep", async () => {
    stubDb([pending('p-1')], { failFor: ['p-1@example.test'], failBackoff: true });
    expect(await runPendingAuditRewrites(now)).toEqual({ finished: 0, failed: 1 });
    expect(vi.mocked(console.error)).toHaveBeenCalledTimes(2);
  });
});

describe("the Bolt connections' rewrite", () => {
  const email = 'p-1@example.test';
  const connection = (by: string, at = '2026-11-16T09:00:00.000Z') => ({
    tokens: { access_token: 'a', token_type: 'Bearer', refresh_token: 'r' },
    connectedBy: by,
    connectedAt: at,
    pending: { [by]: { state: 's', redirectUri: 'https://query.new/cb', startedAt: at }, 'bob@example.test': { state: 'b', redirectUri: 'https://query.new/cb', startedAt: at } },
  });

  it('erases the email from every org\'s Bolt connection, any case: who connected it becomes the pseudonym, their authorizations in progress go', async () => {
    bolt.states.set('o-1', connection('P-1@Example.test'));
    bolt.states.set('o-2', connection('bob@example.test'));
    const ran = stubDb([pending('p-1')], { boltOrgs: ['o-1', 'o-2'] });
    expect(await runPendingAuditRewrites(now)).toEqual({ finished: 1, failed: 0 });
    const listed = ran.find((q) => q.sql.includes('starts_with(s.name'))!;
    expect(listed.params).toEqual(['BOLT_MCP_OAUTH.', 2]);
    expect(bolt.states.get('o-1')).toEqual({ ...connection('P-1@Example.test'), connectedBy: deletedUserPseudonym('p-1'), pending: { 'bob@example.test': connection('x').pending['bob@example.test'] } });
    expect(JSON.stringify([...bolt.states.values()]).toLowerCase()).not.toContain(email);
    // o-2 doesn't name them: not written.
    expect(bolt.states.get('o-2')).toEqual(connection('bob@example.test'));
    expect(bolt.actors).toEqual([deletedUserPseudonym('p-1')]);
    // Before its record goes.
    const order = ran.map((q) => q.sql);
    expect(order.findIndex((s) => s.includes('starts_with(s.name'))).toBeLessThan(order.findIndex((s) => s.startsWith('DELETE FROM "app"."pending_audit_rewrites"')));
  });

  it('leaves what a new account of the email did once it took it', async () => {
    const tookIt = Date.parse('2026-11-16T10:30:00.000Z');
    bolt.states.set('o-1', connection(email, '2026-11-16T10:45:00.000Z'));
    bolt.states.set('o-2', connection(email, '2026-11-16T10:00:00.000Z'));
    stubDb([pending('p-1')], { boltOrgs: ['o-1', 'o-2'], supersededMs: tookIt });
    await runPendingAuditRewrites(now);
    expect(bolt.states.get('o-1')).toEqual(connection(email, '2026-11-16T10:45:00.000Z'));
    expect(bolt.states.get('o-2')).toMatchObject({ connectedBy: deletedUserPseudonym('p-1') });
  });

  it("one it can't rewrite fails the pass after the others, so its record stays and backs off, logged without the email", async () => {
    bolt.states.set('o-1', connection(email));
    bolt.states.set('o-2', connection(email));
    bolt.failing.add('o-1');
    const ran = stubDb([pending('p-1')], { boltOrgs: ['o-1', 'o-2'] });
    expect(await runPendingAuditRewrites(now)).toEqual({ finished: 0, failed: 1 });
    expect(bolt.states.get('o-2')).toMatchObject({ connectedBy: deletedUserPseudonym('p-1') });
    expect(ran.some((q) => q.sql.startsWith('DELETE FROM "app"."pending_audit_rewrites"'))).toBe(false);
    expect(ran.filter((q) => q.sql.startsWith('UPDATE "app"."pending_audit_rewrites"'))).toHaveLength(1);
    const logged = vi.mocked(console.error).mock.calls.map((c) => c[0]);
    expect(logged[0]).toBe(`[account-deletion] Could not erase ${deletedUserPseudonym('p-1')} from the Bolt connection of org o-1: canceling statement due to statement timeout`);
    expect(JSON.stringify(logged)).not.toContain(email);
  });
});

describe('audit_events.created_at', () => {
  it('is when the row is written, not when its transaction began: the rewrite bounds by it', () => {
    const { default: value } = getTableColumns(auditEvents).createdAt;
    expect(is(value, SQL) && dialect.sqlToQuery(value as SQL).sql).toBe('clock_timestamp()');
  });
});
