import { getTableName, TransactionRollbackError, type SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A Slack thread is answered only among the receiving org's schedules.
 * A thread is one message, (channel, ts), posted by one org's bot,
 * and slack_thread_sessions holds it once (its unique key). But a Slack
 * Connect channel is shared, so the same reply reaches every org's app in it;
 * and scheduled_query_runs keeps only the ts, which can repeat across
 * channels. The DB is faked: each query's where-clause is rendered, and a row
 * comes back only when the filters it renders admit it (an org filter only
 * when the query has one), so dropping an org filter lets another org's row
 * through and fails these tests. Inserts honour the unique key and the
 * transaction.
 */

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const ORG_COL = '"scheduled_queries"."org_id"';

const dialect = new PgDialect();
/** Committed inserts. */
const inserted: { table: string; values: Record<string, unknown> }[] = [];
const wheres: { table: string; sql: string; params: unknown[] }[] = [];

type Row = Record<string, unknown>;
/** slack_thread_sessions: org A's bot started thread (C1, 1.0), already answered. */
let mappings: Row[] = [];
/** Mapped by a concurrent first reply between this reply's lookup and its insert. */
let racingMapping: Row | null = null;

/** Per table: its rows, and whether a rendered filter admits one. */
const tables: Record<string, { rows: () => Row[]; admits: (row: Row, sql: string, params: unknown[]) => boolean }> = {
  slack_thread_sessions: {
    rows: () => mappings,
    admits: (r, sql, p) => p.includes(r.channel) && p.includes(r.ts) && (!sql.includes(ORG_COL) || p.includes(r.org)),
  },
  scheduled_query_runs: {
    // Org A posted (C1, 1.0); both orgs posted at ts 3.0, A in C3 and B in C4.
    rows: () => [
      { id: 'run-a', scheduledQueryId: 'sq-a', ts: '1.0', org: ORG_A },
      { id: 'run-a3', scheduledQueryId: 'sq-a', ts: '3.0', org: ORG_A },
      { id: 'run-b', scheduledQueryId: 'sq-b', ts: '3.0', org: ORG_B },
    ],
    admits: (r, sql, p) => p.includes(r.ts) && (!sql.includes(ORG_COL) || p.includes(r.org)),
  },
  scheduled_queries: {
    rows: () => [
      { id: 'sq-a', orgId: ORG_A, userId: 'owner-a', name: 'A daily', sqlQuery: 'select 1' },
      { id: 'sq-b', orgId: ORG_B, userId: 'owner-b', name: 'B daily', sqlQuery: 'select 1' },
    ],
    admits: (r, sql, p) => p.includes(r.id) && (!sql.includes('"org_id"') || p.includes(r.orgId)),
  },
  sessions: {
    rows: () => [
      { id: 'sess-a', orgId: ORG_A, userId: 'owner-a' },
      { id: 'sess-race', orgId: ORG_B, userId: 'owner-b' },
    ],
    admits: (r, sql, p) => p.includes(r.id) && (!sql.includes('"org_id"') || p.includes(r.orgId)),
  },
  messages: { rows: () => [], admits: () => true },
};

vi.mock('@/lib/db', () => {
  const select = () => ({
    from: (table: PgTable) => {
      const name = getTableName(table);
      const q: Record<string, unknown> = {};
      let rows: Row[] = [];
      q.innerJoin = () => q;
      q.where = (cond: SQL) => {
        const { sql, params } = dialect.sqlToQuery(cond);
        wheres.push({ table: name, sql, params });
        rows = tables[name].rows().filter((r) => tables[name].admits(r, sql, params));
        if (name === 'slack_thread_sessions' && racingMapping) {
          mappings = [...mappings, racingMapping];
          racingMapping = null;
        }
        return q;
      };
      q.orderBy = () => q;
      q.limit = () => q;
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
      return q;
    },
  });
  /** An insert into `into`; slack_thread_sessions keeps its unique (channel, ts). */
  const inserter = (into: typeof inserted) => (table: PgTable) => ({
    values: (values: Record<string, unknown>) => {
      const name = getTableName(table);
      const taken = name === 'slack_thread_sessions' && mappings.some((m) => m.channel === values.slackChannel && m.ts === values.slackThreadTs);
      const add = () => {
        into.push({ table: name, values });
        if (name === 'slack_thread_sessions') {
          const org = tables.scheduled_queries.rows().find((s) => s.id === values.scheduledQueryId)?.orgId;
          mappings = [...mappings, { sessionId: values.sessionId, channel: values.slackChannel, ts: values.slackThreadTs, org }];
        }
        return [{ id: `${name}-${into.length}` }];
      };
      const insert = async () => {
        if (taken) throw new Error('duplicate key value violates unique constraint "slack_thread_sessions_channel_ts_key"');
        return add();
      };
      // Runs once, on whichever of await / .returning() / .onConflictDoNothing() the code uses.
      return {
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => insert().then(() => resolve(undefined), reject),
        returning: insert,
        onConflictDoNothing: () => ({ returning: async () => (taken ? [] : add()) }),
      };
    },
  });
  const transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    const staged: typeof inserted = [];
    const before = mappings;
    const tx = {
      insert: inserter(staged),
      rollback: () => {
        throw new TransactionRollbackError();
      },
    };
    try {
      const result = await fn(tx);
      inserted.push(...staged);
      return result;
    } catch (err) {
      mappings = before;
      throw err;
    }
  };
  return { db: { select, insert: inserter(inserted), transaction } };
});
const executeRun = vi.hoisted(() => vi.fn(async (_args: { sessionId: string }) => undefined));
const postMessage = vi.hoisted(() => vi.fn());
const suspendedOrgs = vi.hoisted(() => new Set<string>());
vi.mock('./credentials', () => ({ getSlackClient: async () => ({ getTeamId: async () => 'T_ORG', getSlackUserEmail: async () => ({ email: 'b@acme.com', teamId: 'T_ORG', isStranger: false }), postMessage }) }));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings: async () => ({ allowedEmailDomains: ['acme.com'], allowedEmails: [] }) }));
vi.mock('@/lib/admin', () => ({ isDisabled: async () => false }));
vi.mock('@/lib/orgs/invitee', () => ({ findOrgMemberByEmail: async (email: string) => ({ id: `profile:${email}` }) }));
vi.mock('@/lib/orgs/status', () => ({ isOrgActive: async (orgId: string) => !suspendedOrgs.has(orgId) }));
vi.mock('./thread-context', () => ({ buildThreadContextMessage: () => 'context' }));
vi.mock('@/lib/agent/run-manager', () => ({ executeRun }));
vi.mock('@/lib/agent/org-run-limits', () => ({ checkOrgRunLimits: async () => null }));
vi.mock('@/lib/agent/run-admission', () => ({ admitRun: async () => 'pending', notifyQueueChanged: async () => {} }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ resolveWarehouse: vi.fn(async () => null) }));
vi.mock('@/lib/agent/run-surface', () => ({ resolveRunSurface: () => 'slack' }));
// These runs carry no check, so the job's own columns apply.
vi.mock('@/lib/scheduler/claim-check', () => ({ countLiveChecks: async () => new Map(), loadCheckForRun: async () => null }));

const { handleReply, ORG_SUSPENDED_REPLY } = await import('./handle-reply');

const reply = { type: 'message', user: 'U_B', text: 'why?', channel: 'C1', thread_ts: '1.0', ts: '2.0' };
const insertsInto = (table: string) => inserted.filter((i) => i.table === table).map((i) => i.values);

beforeEach(() => {
  inserted.length = 0;
  wheres.length = 0;
  mappings = [{ sessionId: 'sess-a', channel: 'C1', ts: '1.0', org: ORG_A }];
  racingMapping = null;
  executeRun.mockClear();
  postMessage.mockClear();
  suspendedOrgs.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('handleReply thread lookups', () => {
  it("continues the receiving org's mapped thread in that org", async () => {
    await handleReply(reply, ORG_A, 'T_ORG');
    expect(executeRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-a' }));
    expect(insertsInto('runs')).toEqual([expect.objectContaining({ orgId: ORG_A, sessionId: 'sess-a' })]);
  });

  it("ignores a reply in a shared (Slack Connect) channel's thread another org's bot started", async () => {
    await handleReply(reply, ORG_B, 'T_ORG');
    const lookup = wheres.find((w) => w.table === 'slack_thread_sessions')!;
    expect(lookup.sql).toContain(ORG_COL);
    expect(lookup.params).toContain(ORG_B);
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("finds a first reply's schedule run among the receiving org's only, though another org's run has its ts", async () => {
    await handleReply({ ...reply, channel: 'C4', thread_ts: '3.0' }, ORG_B, 'T_ORG');
    expect(insertsInto('sessions')).toEqual([expect.objectContaining({ orgId: ORG_B, title: 'Slack: B daily' })]);
    expect(insertsInto('slack_thread_sessions')).toEqual([expect.objectContaining({ scheduledQueryId: 'sq-b', slackChannel: 'C4', slackThreadTs: '3.0' })]);
    expect(insertsInto('runs')).toEqual([expect.objectContaining({ orgId: ORG_B })]);
  });

  it('answers in the session a concurrent first reply mapped, keeping no orphan session or messages', async () => {
    racingMapping = { sessionId: 'sess-race', channel: 'C4', ts: '3.0', org: ORG_B };
    await handleReply({ ...reply, channel: 'C4', thread_ts: '3.0' }, ORG_B, 'T_ORG');
    expect(insertsInto('sessions')).toEqual([]);
    expect(insertsInto('slack_thread_sessions')).toEqual([]);
    expect(insertsInto('messages')).toEqual([expect.objectContaining({ sessionId: 'sess-race', content: 'why?' })]);
    expect(executeRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'sess-race' }));
  });

  it('gives up after one retry when the thread stays mapped outside the org, with no run', async () => {
    // Org A already holds (C4, 3.0): org B's lookup never sees it, and its insert always conflicts.
    mappings = [...mappings, { sessionId: 'sess-a', channel: 'C4', ts: '3.0', org: ORG_A }];
    const warn = vi.mocked(console.warn);

    await handleReply({ ...reply, channel: 'C4', thread_ts: '3.0' }, ORG_B, 'T_ORG');

    expect(wheres.filter((w) => w.table === 'slack_thread_sessions')).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith("[slack] Thread already mapped outside this org's schedules; ignored");
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("refuses a suspended non-deployment org's thread through its own Slack app, running nothing", async () => {
    suspendedOrgs.add(ORG_B);
    await handleReply({ ...reply, channel: 'C4', thread_ts: '3.0' }, ORG_B, 'T_ORG');
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ channel: 'C4', text: ORG_SUSPENDED_REPLY, thread_ts: '3.0' });
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it('answers nothing for an org with no run in that thread', async () => {
    await handleReply(reply, '00000000-0000-4000-8000-00000000000c', 'T_ORG');
    expect(executeRun).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });
});
