import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckAdmission } from './check-admission';
import { advisoryLockKey } from './advisory-lock';
import { notifications, scheduledQueryRuns, SINGLE_ORG_ID } from '@/lib/db/schema';
import { QUERY_DEADLINES_MS } from '@/lib/warehouse/deadlines';
import { slowQueries } from '@/lib/warehouse/__fixtures__/slow-query';
import { QUERY_FAILED_MESSAGE } from '@/lib/warehouse/query-failure';
import { ResultTooLargeError } from '@/lib/warehouse/errors';
import { LARGE_RESULT_MAX_BYTES } from '@/lib/warehouse/result-size';
import type { QueryResult, RunQueryOptions } from '@/lib/warehouse/types';
import { RESULT_TRUNCATED_NOTE } from './truncated-run';

// executeCheck against a fake database: the owner check comes before the
// claim, so a check whose job's owner can't act in its org records, queries
// and notifies nothing; a scheduled tick only moves on to the next one. The
// claim runs claimCheck in a transaction, committed before the warehouse is
// reached. Conditions are rendered by Drizzle's dialect; these check the
// statements issued, not Postgres.
//
// Report mode: a tripped check runs the report query. The run must keep the
// check query and threshold rule it ran with; a run without a
// report query keeps the rule.

type Query = Parameters<PgDialect['sqlToQuery']>[0];
const dialect = new PgDialect();
/** Results of db.select() in call order: the check, its job, the job's check count, then the owner. An Error is thrown; past the last, no rows. */
let selects: (unknown[] | Error)[] = [];
let selectWheres: string[] = [];
let executed: string[] = [];
let inserted: unknown[] = [];
let insertedValues: Record<string, unknown>[] = [];
/** Data passed to db.update().set(), in call order. */
let sets: Record<string, unknown>[] = [];
/** The notification insert writes nothing (drizzle/0096 skips it for a deleted owner). */
let notificationSkipped = false;

/** The claim's UPDATEs answer these rows; [] rejects the claim. */
let claimRows: Record<string, unknown>[] = [{ id: 'claimed' }];
/** The job the check belongs to, as the claim's first SELECT reads it. */
let claimJobId = 'sq1';
/** The claim's UPDATEs of the job and check rows, in order. */
const claims = () => executed.filter((q) => /^UPDATE app\.scheduled_quer(ies|y_checks)/.test(q));

const rows = <T>(value: T) => ({ limit: async () => value, groupBy: async () => value, then: (ok: (v: T) => unknown) => ok(value) });
const where = (cond: Query) => {
  selectWheres.push(dialect.sqlToQuery(cond).sql);
  const next = selects.shift() ?? [];
  if (next instanceof Error) throw next;
  return rows(next);
};

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where, innerJoin: () => ({ where }) }) }),
    execute: async (query: Query) => {
      executed.push(dialect.sqlToQuery(query).sql);
      return { rowCount: 1 };
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        execute: async (query: Query) => {
          const text = dialect.sqlToQuery(query).sql;
          executed.push(text);
          const rows: Record<string, unknown>[] = text.includes('SELECT c.scheduled_query_id') ? [{ scheduled_query_id: claimJobId }]
            : text.includes('FOR NO KEY UPDATE') ? [{ id: claimJobId }]
            : text.includes('SELECT position') ? [{ position: 0, cron_expression: '0 9 * * *', timezone: 'UTC' }]
            : claimRows;
          return { rows, rowCount: rows.length };
        },
      }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        inserted.push(table);
        insertedValues.push(values as Record<string, unknown>);
        return { returning: async () => (table === notifications && notificationSkipped ? [] : [{ id: table === notifications ? 'n1' : 'run-1', ...(values as object) }]) };
      },
    }),
    update: () => ({
      set: (data: Record<string, unknown>) => {
        sets.push(data);
        return { where: async () => undefined };
      },
    }),
  },
}));
vi.mock('@/lib/db/connection-config', () => ({ resolveDbConnectionConfig: () => ({}) }));
const warehouse = vi.hoisted(() => ({ reportError: null as Error | null }));
// As the real one: fills in the id it selected, the default's when none is asked for.
const connectWarehouse = vi.hoisted(() =>
  vi.fn(async (_ctx: unknown, id?: string, chosen?: { id?: string }) => {
    if (chosen) chosen.id = id ?? 'warehouse';
    return { id: 'conn' };
  }),
);
// SnowflakeClient.runQuery, called with the pooled connection first. The report-mode item's check reads
// "changes" and its report "waterfall"; anything else gets one row.
const runQuery = vi.hoisted(() =>
  vi.fn(async (_conn: unknown, sql: string, _options: RunQueryOptions): Promise<QueryResult> => {
    if (sql.includes('waterfall')) {
      if (warehouse.reportError) throw warehouse.reportError;
      return { rows: [{ deal: 'Acme', arr: 1200 }], columns: ['deal', 'arr'], truncated: false, usage: { durationMs: 1 } };
    }
    if (sql.includes('changes')) return { rows: [{ deal: 'Acme' }, { deal: 'Globex' }], columns: ['deal'], truncated: false, usage: { durationMs: 1 } };
    return { rows: [{ n: 1 }], columns: ['n'], truncated: false, usage: { durationMs: 1 } };
  }),
);
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ connectWarehouse }));
vi.mock('@/lib/warehouse/adapters/snowflake', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake')>()),
  pooledSnowflakeClient: (conn: unknown) => conn && { runQuery: (sql: string, options: RunQueryOptions) => runQuery(conn, sql, options) },
}));
// The query history entries of every query, either engine's, in order; the history itself is query-log.test.ts's.
const queryLogs = vi.hoisted(() => [] as { connectionId: string | null }[]);
vi.mock('@/lib/warehouse/query-log', () => ({
  withQueryLog: (log: { connectionId: string | null }, _sql: string, run: () => Promise<unknown>) => {
    queryLogs.push(log);
    return run();
  },
}));
// The item's org has its own Slack app, so a tripped check runs the report query.
const hasSlack = vi.hoisted(() => vi.fn(async (_orgId: string) => true));
vi.mock('@/lib/slack/credentials', () => ({ hasSlack }));
// Emailing a notice reads the DB too; src/lib/notifications/email.test.ts covers it.
vi.mock('@/lib/notifications/email', () => ({ emailNotifications: vi.fn(async () => {}) }));
// Every org here is over its daily LLM budget: a schedule must run regardless
// (only the Slack post's LLM summary waits, in send-run-result.ts).
vi.mock('@/lib/agent/org-run-limits', () => ({
  checkOrgRunLimits: async () => ({ refused: 'dailyLlmTokens', message: 'Budget used.' }),
}));
const checkWarehouseLimits = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<unknown> => null));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ checkWarehouseLimits }));
// The deployment org's sign-in policy, read multi-tenant by the owner check.
const getAuthSettings = vi.hoisted(() => vi.fn(async (_orgId: string) => ({ source: 'org-config', allowedEmailDomains: ['acme.com'], allowedEmails: [] as string[] })));
vi.mock('@/lib/auth/config', () => ({ getAuthSettings }));
const pgQuery = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('pg', () => ({
  default: { Client: class { connect = async () => undefined; query = pgQuery; end = async () => undefined; } },
}));

const { executeCheck } = await import('./execute-scheduled-query');
const { WarehouseLimitError } = await import('@/lib/warehouse/query-errors');
const { isReportSkipped } = await import('./report-mode');

const ORG = '00000000-0000-0000-0000-0000000000aa';
const schedule = (orgId: string) => ({
  id: 'sq1',
  orgId,
  userId: 'bob',
  name: 'Daily',
  sqlQuery: 'select 1',
  cronExpression: '0 9 * * *',
  timezone: 'UTC',
  thresholdEnabled: false,
  reportSqlQuery: null,
  alertMessage: null,
});

/** Check #1 of `job`, holding the job's own check columns, as the backfill leaves it. */
const checkOf = (job: Record<string, unknown>) => ({
  id: 'chk-1',
  scheduledQueryId: job.id,
  label: 'Check 1',
  position: 0,
  sqlQuery: job.sqlQuery,
  thresholdEnabled: job.thresholdEnabled,
  thresholdMetric: job.thresholdMetric,
  thresholdColumn: job.thresholdColumn,
  thresholdOperator: job.thresholdOperator,
  thresholdValue: job.thresholdValue,
  alertMessage: job.alertMessage,
  cronExpression: job.cronExpression,
  scheduleLabel: job.scheduleLabel,
  timezone: job.timezone,
  deletedAt: null,
});
/** The first selects executeCheck makes: the check, its job, the job's check count. */
const loaded = (job: Record<string, unknown>, checkCount = 1): unknown[][] => {
  claimJobId = job.id as string;
  return [[checkOf(job)], [job], [{ jobId: job.id, n: checkCount }]];
};

beforeEach(() => {
  claimRows = [{ id: 'claimed' }];
  selects = [];
  selectWheres = [];
  executed = [];
  inserted = [];
  insertedValues = [];
  sets = [];
  notificationSkipped = false;
  checkWarehouseLimits.mockReset().mockResolvedValue(null);
  connectWarehouse.mockClear();
  runQuery.mockClear();
  queryLogs.length = 0;
  pgQuery.mockClear();
});

describe('executeCheck owner check', () => {
  it.each([
    ['a disabled owner', '"app"."profiles"."disabled_at" is null'],
    ['a removed owner', '"app"."profiles"."removed_at" is null'],
    ['a suspended org', '"app"."organizations"."status" = '],
    ['an owner no longer a member of the org', 'exists (select 1 from "app"."org_memberships" where "app"."org_memberships"."org_id" = "app"."organizations"."id" and "app"."org_memberships"."profile_id" = "app"."profiles"."id")'],
  ])('skips %s with no run, warehouse query or notification, manual or scheduled', async (_name, condition) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selects = [...loaded(schedule(ORG)), []];
    expect(await executeCheck('chk-1', ORG, true)).toBeNull();
    expect(selectWheres.at(-1)).toContain(condition);
    expect(executed).toEqual([]);

    // A scheduled tick moves on to the next one (not left due, not disabled), and
    // only if it is still due in that schedule's org; it isn't marked as run.
    selects = [...loaded(schedule(ORG)), []];
    expect(await executeCheck('chk-1', ORG)).toBeNull();
    expect(selectWheres.at(-1)).toContain(condition);
    // Check #1 moves the job row on with it, as an older pod would.
    expect(claims()).toHaveLength(2);
    for (const q of claims()) {
      expect(q).toContain('SET next_run_at = $1, updated_at = NOW()');
      expect(q).not.toContain('last_run_at');
    }
    expect(claims()[0]).toContain('WHERE id = $2 AND org_id = $3 AND is_active AND next_run_at <= NOW()');
    expect(claims()[1]).toContain('c.next_run_at <= NOW()');

    expect(inserted).toEqual([]);
    expect(connectWarehouse).not.toHaveBeenCalled();
    expect(runQuery).not.toHaveBeenCalled();
    expect(pgQuery).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each([false, true])('fails closed on an owner lookup error, leaving the tick due (manual: %s)', async (manual) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    selects = [...loaded(schedule(ORG)), new Error('connection terminated')];
    expect(await executeCheck('chk-1', ORG, manual)).toBeNull();
    expect(executed).toEqual([]);
    expect(inserted).toEqual([]);
    expect(connectWarehouse).not.toHaveBeenCalled();
    expect(runQuery).not.toHaveBeenCalled();
    expect(pgQuery).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("leaves the tick due, logged as an error, while the deployment's sign-in policy can't be read", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getAuthSettings.mockRejectedValueOnce(new Error('Sign-in settings unavailable'));
    try {
      selects = [...loaded(schedule(SINGLE_ORG_ID)), []];
      expect(await executeCheck('chk-1', SINGLE_ORG_ID)).toBeNull();
      // No next_run_at update: the schedule is still due and the next tick retries it.
      expect(executed).toEqual([]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('owner check failed'), expect.objectContaining({ message: 'Sign-in settings unavailable' }));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('not a member'));
      expect(inserted).toEqual([]);
      expect(runQuery).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it("runs another org's schedule while the deployment's sign-in policy can't be read, and holds only the deployment org's", async () => {
    vi.stubEnv('MULTI_TENANT', 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getAuthSettings.mockClear().mockRejectedValueOnce(new Error('Sign-in settings unavailable'));
    try {
      selects = [...loaded(schedule(ORG)), [{ id: 'bob' }]];
      expect(await executeCheck('chk-1', ORG)).toMatchObject({ run: { id: 'run-1' } });
      expect(getAuthSettings).not.toHaveBeenCalled();
      // The owner check: the check, its job and the count come first, and the unset schedule's re-read after.
      expect(selectWheres[3]).toContain('exists (select 1 from "app"."org_memberships"');
      expect(selectWheres[3]).not.toContain('member_profile');
      expect(claims()[0]).toContain('last_run_at = NOW()');
      expect(runQuery).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining('owner check failed'), expect.anything());

      // The deployment org's schedule, on the same unreadable policy, stays due.
      executed = [];
      selects = [...loaded(schedule(SINGLE_ORG_ID)), [{ id: 'bob' }]];
      expect(await executeCheck('chk-1', SINGLE_ORG_ID)).toBeNull();
      expect(getAuthSettings).toHaveBeenCalledWith(SINGLE_ORG_ID);
      expect(executed).toEqual([]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('owner check failed'), expect.objectContaining({ message: 'Sign-in settings unavailable' }));
      expect(runQuery).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      error.mockRestore();
    }
  });

  it('runs again once its owner can, from the advanced tick', async () => {
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    selects = [...loaded(schedule(ORG)), []];
    await executeCheck('chk-1', ORG);
    selects = [...loaded(schedule(ORG)), [{ id: 'bob' }]];
    expect(await executeCheck('chk-1', ORG)).toMatchObject({ run: { id: 'run-1' } });
    expect(claims()[2]).toContain('last_run_at = NOW()');
    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it("treats every profile as a member of the deployment's own org", async () => {
    selects = [...loaded(schedule(SINGLE_ORG_ID)), []];
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    await executeCheck('chk-1', SINGLE_ORG_ID);
    const [owner] = selectWheres.slice(-1);
    expect(owner).toContain('("app"."organizations"."id" = $');
    expect(owner).toContain('"app"."profiles"."id" = $1');
  });

  it('runs as before for an owner who can act in the org', async () => {
    selects = [...loaded(schedule(ORG)), [{ id: 'bob' }]];
    const payload = await executeCheck('chk-1', ORG);
    expect(payload).toMatchObject({ sq: { id: 'sq1' }, run: { id: 'run-1', resultRowCount: 1 }, thresholdTriggered: false });
    expect(claims()[0]).toContain('next_run_at <= NOW()');
    expect(inserted).toEqual([scheduledQueryRuns]);
    expect(insertedValues[0]).toEqual({ scheduledQueryId: 'sq1', checkId: 'chk-1', status: 'running' });
    // Started through its check too: scheduled_query_runs has no org_id.
    expect(executed).toContain('UPDATE app.scheduled_query_runs SET started_at = NOW() WHERE id = $1 AND check_id = $2');
    expect(connectWarehouse).toHaveBeenCalledWith({ purpose: 'scheduled-query', orgId: ORG, requesterId: null, ownerId: 'bob' }, undefined, expect.anything());
    // Logged to the org's query history as the owner's; nobody clicked Run now.
    // The run checked the org's warehouse limits once, itself; its queries don't again.
    expect(checkWarehouseLimits).toHaveBeenCalledWith(ORG);
    // The whole result up to SAVED_SQL_MAX_ROWS, under the schedule's deadline.
    expect(runQuery).toHaveBeenCalledWith({ id: 'conn' }, 'select 1', { maxRows: 100_000, maxBytes: LARGE_RESULT_MAX_BYTES, timeoutMs: QUERY_DEADLINES_MS['scheduled-query'] });
    expect(queryLogs).toEqual([{ orgId: ORG, userId: 'bob', actingUserId: null, purpose: 'scheduled-query', scheduledQueryId: 'sq1', skipLimitCheck: true, connectionId: 'warehouse' }]);
  });
});

describe('executeCheck claim', () => {
  it('runs nothing when the slot was already claimed, by a check or an older pod', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    claimRows = [];
    selects = [...loaded(schedule(ORG)), [{ id: 'bob' }]];
    expect(await executeCheck('chk-1', ORG)).toBeNull();
    // The job row is claimed first; once it is taken the check isn't touched.
    expect(claims()).toHaveLength(1);
    expect(claims()[0]).toContain('UPDATE app.scheduled_queries');
    expect(inserted).toEqual([]);
    expect(runQuery).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('swallows a refused claim that lost its slot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    claimRows = [];
    selects = [...loaded(schedule(ORG)), []];
    expect(await executeCheck('chk-1', ORG)).toBeNull();
    expect(inserted).toEqual([]);
    warn.mockRestore();
  });

  it('marks a manual run without moving the slot or requiring it due', async () => {
    selects = [...loaded(schedule(ORG)), [{ id: 'bob' }]];
    expect(await executeCheck('chk-1', ORG, true)).toMatchObject({ run: { id: 'run-1' } });
    for (const q of claims()) {
      expect(q).toContain('SET last_run_at = NOW(), updated_at = NOW()');
      expect(q).not.toContain('next_run_at');
    }
  });

  it("runs the check's own config, named after it when the job has several", async () => {
    const job = schedule(ORG);
    selects = [[{ ...checkOf(job), label: 'Revenue', sqlQuery: 'select 2' }], [job], [{ jobId: job.id, n: 2 }], [{ id: 'bob' }]];
    const payload = await executeCheck('chk-1', ORG);
    expect(payload?.sq).toMatchObject({ id: 'sq1', checkId: 'chk-1', name: 'Daily · Revenue', sqlQuery: 'select 2' });
    expect(runQuery).toHaveBeenCalledWith({ id: 'conn' }, 'select 2', expect.anything());
  });

  it('runs nothing for a check whose job is in another org', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    selects = [[checkOf(schedule(ORG))], []];
    expect(await executeCheck('chk-1', ORG)).toBeNull();
    expect(executed).toEqual([]);
    expect(selectWheres[1]).toContain('"app"."scheduled_queries"."org_id" = $');
    error.mockRestore();
  });
});

// The deployment org: the only one whose schedules post to Slack.
const REPORT_ITEM = {
  id: 'sq-1',
  orgId: SINGLE_ORG_ID,
  userId: 'u-1',
  name: 'Enterprise changes',
  sqlQuery: 'SELECT deal FROM changes',
  cronExpression: '0 9 * * *',
  timezone: 'UTC',
  thresholdEnabled: true,
  thresholdMetric: 'row_count',
  thresholdColumn: null,
  thresholdOperator: 'gt',
  thresholdValue: '0.000000',
  reportSqlQuery: 'SELECT deal, arr FROM waterfall',
  alertMessage: null,
  slackChannels: ['C1'],
  slackNotifyAlways: false,
  slackNotifyOnThreshold: true,
};

const STORED_CHECK = {
  checkSql: 'SELECT deal FROM changes',
  thresholdMetric: 'row_count',
  thresholdColumn: null,
  thresholdOperator: 'gt',
  thresholdValue: '0.000000',
};

/** The schedule, then its owner, who can run it. */
const item = (row: Record<string, unknown>) => {
  selects = [...loaded(row), [{ id: row.userId }]];
};

/** Each test starts from REPORT_ITEM and a fixed clock. */
function withReportItem() {
  beforeEach(() => {
    item(REPORT_ITEM);
    warehouse.reportError = null;
    hasSlack.mockReset().mockResolvedValue(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-04T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });
}

describe('executeCheck in report mode', () => {
  withReportItem();

  it('stores the check query and rule on the run at the report checkpoint', async () => {
    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets[0]).toMatchObject({ reportSql: 'SELECT deal, arr FROM waterfall', ...STORED_CHECK, checkResultRowCount: 2 });
  });

  it('keeps the stored check on a run whose report query fails', async () => {
    warehouse.reportError = new Error('warehouse down');

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(payload).toBeNull();
    expect(sets).toHaveLength(2);
    expect(sets[0]).toMatchObject(STORED_CHECK);
    expect(sets[1]).toMatchObject({ status: 'failed', error: 'Report query failed: warehouse down' });
    expect(sets[1]).not.toHaveProperty('checkSql');
  });

  it('hands the stored check to the Slack post', async () => {
    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(payload?.run).toMatchObject({ ...STORED_CHECK, checkResultSnapshot: [{ deal: 'Acme' }, { deal: 'Globex' }] });
  });

  it("still runs the report and completes when the org's Slack setup can't be read for a moment", async () => {
    hasSlack.mockRejectedValue(new Error('decrypt failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets.some((s) => s.status === 'failed')).toBe(false);
    expect(sets.at(-1)).toMatchObject({ status: 'completed' });
    // The report rows, so the delivery posts the report once Slack answers, never the bare check rows.
    expect(sets[0]).toMatchObject({ reportSql: 'SELECT deal, arr FROM waterfall' });
    expect(payload?.run).toMatchObject({ reportSql: 'SELECT deal, arr FROM waterfall' });
    expect(error).toHaveBeenCalledWith('[scheduler] could not read the Slack setup of org', SINGLE_ORG_ID, expect.any(Error));
    error.mockRestore();
  });
});

// A scheduled query is cancelled on the warehouse at its deadline, so it can't hold the schedule's lock and the org's warehouse for good.
describe('executeCheck with a slow query', () => {
  withReportItem();

  const slowWhen = (match: string) => {
    const slow = slowQueries();
    const fast = runQuery.getMockImplementation()!;
    runQuery.mockImplementation(((conn: unknown, sql: string, options: RunQueryOptions) =>
      sql.includes(match) ? slow.run(options) : fast(conn, sql, options)) as never);
    return { slow, restore: () => runQuery.mockImplementation(fast) };
  };

  it.each([
    ['check', 'changes', 'Query timed out after 1800s'],
    ['report', 'waterfall', 'Report query failed: Query timed out after 1800s'],
  ])('cancels a slow %s query at its deadline and fails the run', async (_label, match, error) => {
    // withReportItem's clock fakes Date only.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { slow, restore } = slowWhen(match);
    try {
      const running = executeCheck('chk-1', SINGLE_ORG_ID, true);
      await vi.advanceTimersByTimeAsync(QUERY_DEADLINES_MS['scheduled-query'] - 1);
      expect(slow.state).toMatchObject({ inFlight: 1, cancelled: [] });
      await vi.advanceTimersByTimeAsync(1);
      await running.catch(() => null);
      expect(slow.state).toMatchObject({ inFlight: 0, cancelled: ['timeout'] });
      expect(sets.find((s) => s.status === 'failed')).toMatchObject({ error });
    } finally {
      restore();
      vi.mocked(console.error).mockRestore();
    }
  });
});

describe('executeCheck without a report query', () => {
  withReportItem();

  const STORED_RULE = { thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: '0.000000' };

  it('stores the rule it evaluated, but no check SQL, on the run', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null });

    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ ...STORED_RULE, thresholdTriggered: true });
    expect(sets[0]).not.toHaveProperty('checkSql');
  });

  it('hands the evaluated rule to the Slack post', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(payload?.run).toMatchObject({ ...STORED_RULE, checkSql: null });
  });

  it('stores no rule on a run whose item has no threshold', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null, thresholdEnabled: false });

    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets[0]).toMatchObject({ thresholdMetric: null, thresholdColumn: null, thresholdOperator: null, thresholdValue: null });
  });

  it('hands no rule to the Slack post for an item without a threshold', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null, thresholdEnabled: false });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(payload?.run).toMatchObject({ thresholdMetric: null, thresholdColumn: null, thresholdOperator: null, thresholdValue: null });
  });
});

describe("executeCheck over the org's warehouse limits", () => {
  withReportItem();
  const refusal = new WarehouseLimitError('warehouseQueriesPerHour', 'Your organization has run 1,000 warehouse queries in the last hour, its limit of 1,000 an hour. Try again in a few minutes.');

  it('skips a schedule without a threshold: a failed run naming the limit, no warehouse query, one notice a day', async () => {
    checkWarehouseLimits.mockResolvedValue(refusal);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The schedule, its owner, then no skip notice in the last 24 hours.
    selects = [...loaded({ ...REPORT_ITEM, thresholdEnabled: false }), [{ id: 'u-1' }], []];

    expect(await executeCheck('chk-1', SINGLE_ORG_ID)).toBeNull();
    expect(connectWarehouse).not.toHaveBeenCalled();
    expect(runQuery).not.toHaveBeenCalled();
    expect(sets).toEqual([expect.objectContaining({ status: 'failed', error: `Skipped: ${refusal.message}` })]);
    expect(selectWheres.at(-1)).toContain('"app"."notifications"."type" = ');
    expect(selectWheres.at(-1)).toContain('"app"."notifications"."org_id" = ');
    expect(selectWheres.at(-1)).toContain("NOW() - INTERVAL '24 hours'");
    expect(inserted).toEqual([scheduledQueryRuns, notifications]);
    expect(insertedValues[1]).toMatchObject({ type: 'scheduled_run_skipped', title: 'Run Skipped: Enterprise changes', scheduledQueryId: 'sq-1' });
    expect(String(insertedValues[1].body)).toContain(refusal.message);
    expect(pgQuery).toHaveBeenCalledTimes(1);

    // The next tick within the day: recorded again, not notified again.
    inserted = [];
    sets = [];
    selects = [...loaded({ ...REPORT_ITEM, thresholdEnabled: false }), [{ id: 'u-1' }], [{ id: 'n-earlier' }]];
    expect(await executeCheck('chk-1', SINGLE_ORG_ID)).toBeNull();
    expect(sets).toEqual([expect.objectContaining({ status: 'failed' })]);
    expect(inserted).toEqual([scheduledQueryRuns]);
    expect(pgQuery).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('admits threshold alerts separately from the warehouse-budget bypass', async () => {
    checkWarehouseLimits.mockResolvedValue(refusal);
    const admission = new CheckAdmission(() => ({
      connect: async () => ({
        // The check itself is free; its org's capacity slots are occupied.
        query: async (_sql: string, [key]: string[]) => ({ rows: [{ locked: key === advisoryLockKey('scheduler:check:chk-1') }] }),
        release: vi.fn(),
      }),
    }) as never);
    const outcome = await admission.run(SINGLE_ORG_ID, 'u-1', 'chk-1', () => executeCheck('chk-1', SINGLE_ORG_ID));
    expect(outcome).toEqual({ acquired: false });
    expect(runQuery).not.toHaveBeenCalled();
    expect(connectWarehouse).not.toHaveBeenCalled();

    // The same threshold-enabled check can bypass warehouse policy, not admission.
    const payload = await executeCheck('chk-1', SINGLE_ORG_ID);

    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(runQuery).toHaveBeenCalledWith({ id: 'conn' }, 'SELECT deal FROM changes', expect.anything());
    expect(queryLogs).toEqual([expect.objectContaining({ skipLimitCheck: true })]);
    // The skip is persisted on the run, so a late delivery (recovery) posts it too.
    expect(sets).toEqual([expect.objectContaining({ status: 'completed', thresholdTriggered: true, resultRowCount: 2, error: `Report query skipped: ${refusal.message}` })]);
    expect(isReportSkipped(sets[0] as { status: string; error: string })).toBe(true);
    expect(inserted).toEqual([scheduledQueryRuns, notifications]);
    expect(insertedValues[1]).toMatchObject({ type: 'threshold_alert' });
    expect(String(insertedValues[1].body)).toContain(`The report query was skipped: ${refusal.message}`);
    // Posted with the check's rows, marked as a skipped report so delivery doesn't drop it.
    expect(payload).toMatchObject({ thresholdTriggered: true, run: { reportSql: null, reportSkipped: true, resultRowCount: 2 } });
  });

  it('marks no report skipped on a run under the limits', async () => {
    const payload = await executeCheck('chk-1', SINGLE_ORG_ID);
    expect(payload).toMatchObject({ run: { reportSkipped: false } });
    expect(sets.some((s) => 'error' in s)).toBe(false);
  });
});

describe("executeCheck over the org's LLM budget", () => {
  withReportItem();

  it('runs, completes and fires the in-app alert, with no failed run or failure notification', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID);

    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ status: 'completed', thresholdTriggered: true });
    // The run, then its threshold alert; nothing else.
    expect(inserted).toEqual([scheduledQueryRuns, notifications]);
    expect(payload).toMatchObject({ thresholdTriggered: true, run: { id: 'run-1' } });
  });

  // The tick read the schedule before its owner's account deletion committed.
  it('completes the run when its alert is skipped for an owner deleted meanwhile, and notifies no one', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null });
    notificationSkipped = true;

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID);

    expect(sets).toEqual([expect.objectContaining({ status: 'completed', thresholdTriggered: true })]);
    expect(pgQuery).not.toHaveBeenCalled();
    expect(payload).toMatchObject({ thresholdTriggered: true, run: { id: 'run-1' } });
  });
});

// W.8: the check and the report run on the scheduled query's connection.
describe('executeCheck on its connection', () => {
  withReportItem();

  it('runs the check and the report on the connection it names, and records it on the run', async () => {
    item({ ...REPORT_ITEM, connectionId: 'finance' });
    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    const ctx = { purpose: 'scheduled-query', orgId: SINGLE_ORG_ID, requesterId: null, ownerId: 'u-1' };
    expect(connectWarehouse.mock.calls).toEqual([[ctx, 'finance', { id: 'finance' }], [ctx, 'finance', { id: 'finance' }]]);
    expect(runQuery.mock.calls.map(([, sql]) => sql)).toEqual(['SELECT deal FROM changes', 'SELECT deal, arr FROM waterfall']);
    // Both in history on that connection.
    expect(queryLogs).toEqual([expect.objectContaining({ connectionId: 'finance' }), expect.objectContaining({ connectionId: 'finance' })]);
    expect(insertedValues[0]).toEqual({ scheduledQueryId: 'sq-1', checkId: 'chk-1', status: 'running', connectionId: 'finance' });
    expect(sets.some((s) => 'connectionId' in s)).toBe(false);
  });

  // From review: a save that moves the default while the check runs pins nothing this run re-reads.
  it('runs the report of an unset schedule on the default the check ran on, not on one a save made while the check ran', async () => {
    item(REPORT_ITEM);
    connectWarehouse.mockImplementationOnce(async (_ctx, id, chosen) => {
      chosen!.id = id ?? 'warehouse';
      return { id: `conn-${chosen!.id}` };
    });
    connectWarehouse.mockImplementationOnce(async (_ctx, id, chosen) => {
      chosen!.id = id ?? 'sales';
      return { id: `conn-${chosen!.id}` };
    });
    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(connectWarehouse.mock.calls.map((c) => c[1])).toEqual([undefined, 'warehouse']);
    expect(runQuery.mock.calls.map((c, i) => [c[0], queryLogs[i].connectionId])).toEqual([
      [{ id: 'conn-warehouse' }, 'warehouse'],
      [{ id: 'conn-warehouse' }, 'warehouse'],
    ]);
    expect(sets.at(-1)).toMatchObject({ status: 'completed' });
  });

  it('records the connection an unset schedule ran on, keeping a pin written since', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null });
    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(insertedValues[0]).not.toHaveProperty('connectionId');
    expect(sets.at(-1)).toMatchObject({ status: 'completed' });
    expect(dialect.sqlToQuery(sets.at(-1)!.connectionId as Query)).toMatchObject({ sql: 'coalesce("app"."scheduled_query_runs"."connection_id", $1)', params: ['warehouse'] });
  });

  it("logs a report that fell back to the check's client on the check's connection", async () => {
    item(REPORT_ITEM);
    // The report's lookup resolves no login.
    connectWarehouse.mockImplementationOnce(async (_ctx, _id, chosen) => {
      chosen!.id = 'warehouse';
      return { id: 'conn' };
    });
    connectWarehouse.mockImplementationOnce(async (_ctx, _id, chosen) => {
      chosen!.id = 'sales';
      return null as never;
    });
    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(runQuery.mock.calls.map((c, i) => [c[0], queryLogs[i].connectionId])).toEqual([
      [{ id: 'conn' }, 'warehouse'],
      [{ id: 'conn' }, 'warehouse'],
    ]);
  });

  it("fails the run with the resolver's message when its connection was removed", async () => {
    item({ ...REPORT_ITEM, connectionId: 'finance' });
    connectWarehouse.mockRejectedValueOnce(new Error('Warehouse connection: no connection "finance"'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await executeCheck('chk-1', SINGLE_ORG_ID, true);
    error.mockRestore();

    expect(runQuery).not.toHaveBeenCalled();
    expect(sets.at(-1)).toMatchObject({ status: 'failed', error: expect.stringContaining('no connection "finance"') });
  });
});

// A scheduled query on a connection of another engine than Snowflake.
const otherEngine = vi.hoisted(() => ({
  runQuery: vi.fn(async (sql: string, _options: unknown): Promise<{ columns: string[]; rows: Record<string, unknown>[]; truncated: boolean; usage: { durationMs: number } }> => ({
    columns: sql.includes('waterfall') ? ['deal', 'arr'] : ['deal'],
    rows: sql.includes('waterfall') ? [{ deal: 'Acme', arr: 1200 }] : [{ deal: 'Acme' }, { deal: 'Globex' }],
    truncated: false,
    usage: { durationMs: 2 },
  })),
  close: vi.fn(async () => {}),
  connect: vi.fn(),
  isInputError: vi.fn((_error: unknown) => false),
}));
vi.mock('@/lib/warehouse/connections', () => ({
  getConnection: async (_orgId: string, id: string) => ({
    id,
    type: 'postgres',
    settings: {},
    secrets: {},
    adapter: { connect: otherEngine.connect, isInputError: otherEngine.isInputError },
  }),
}));

describe('executeCheck on another engine', () => {
  withReportItem();

  beforeEach(() => {
    otherEngine.runQuery.mockClear();
    otherEngine.close.mockClear();
    otherEngine.connect.mockReset().mockResolvedValue({ runQuery: otherEngine.runQuery, close: otherEngine.close });
    otherEngine.isInputError.mockReset().mockReturnValue(false);
    // As the real one for a Postgres connection: the selected connection, then no Snowflake login.
    connectWarehouse.mockImplementation(async (_ctx, id, chosen) => {
      Object.assign(chosen!, { id, type: 'postgres' });
      throw new Error(`Warehouse connection: connection "${id}" is PostgreSQL, not Snowflake`);
    });
  });

  afterEach(() => {
    connectWarehouse.mockImplementation(async (_ctx, id, chosen) => {
      if (chosen) chosen.id = id ?? 'warehouse';
      return { id: 'conn' };
    });
  });

  it("runs the check and the report on the connection's adapter, whole, under the schedule's deadline, and closes it", async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db' });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(runQuery).not.toHaveBeenCalled();
    expect(otherEngine.connect).toHaveBeenCalledTimes(1);
    expect(otherEngine.connect.mock.calls[0][2]).toEqual({ hostPolicy: { allowPrivate: expect.any(Boolean) } });
    expect(otherEngine.runQuery.mock.calls).toEqual([
      ['SELECT deal FROM changes', { maxRows: 100_000, maxBytes: LARGE_RESULT_MAX_BYTES, timeoutMs: QUERY_DEADLINES_MS['scheduled-query'] }],
      ['SELECT deal, arr FROM waterfall', { maxRows: 100_000, maxBytes: LARGE_RESULT_MAX_BYTES, timeoutMs: QUERY_DEADLINES_MS['scheduled-query'] }],
    ]);
    expect(queryLogs.map((l) => l.connectionId)).toEqual(['app_db', 'app_db']);
    expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 1, resultColumns: ['deal', 'arr'] });
    expect(payload).toMatchObject({ thresholdTriggered: true, run: { checkResultRowCount: 2, resultRowCount: 1 } });
    expect(otherEngine.close).toHaveBeenCalledTimes(1);
  });

  // A save that moves the default pins the unset schedule to the outgoing one; read again after resolving the default.
  it('runs on the Snowflake connection a save pinned the schedule to after it was read, not on the new default of another engine', async () => {
    selects.push([{ connectionId: 'warehouse' }]);
    connectWarehouse.mockImplementation(async (_ctx, id, chosen) => {
      if (id === undefined) {
        Object.assign(chosen!, { id: 'app_db', type: 'postgres' });
        throw new Error('Warehouse connection: connection "app_db" is PostgreSQL, not Snowflake');
      }
      Object.assign(chosen!, { id, type: 'snowflake' });
      return { id: 'conn' };
    });

    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(connectWarehouse.mock.calls.map((c) => c[1])).toEqual([undefined, 'warehouse', 'warehouse']);
    expect(selectWheres.at(-1)).toBe('("app"."scheduled_queries"."id" = $1 and "app"."scheduled_queries"."org_id" = $2)');
    expect(otherEngine.connect).not.toHaveBeenCalled();
    expect(dialect.sqlToQuery(sets[0].connectionId as Query).params).toEqual(['warehouse']);
    expect(runQuery.mock.calls.map((c, i) => [c[1], queryLogs[i].connectionId])).toEqual([
      ['SELECT deal FROM changes', 'warehouse'],
      ['SELECT deal, arr FROM waterfall', 'warehouse'],
    ]);
    expect(sets.at(-1)).toMatchObject({ status: 'completed' });
  });

  it('fails the run, rather than alerting on part of it, when the check returns more rows than the cap', async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db' });
    otherEngine.runQuery.mockResolvedValueOnce({ columns: ['deal'], rows: [], truncated: true, usage: { durationMs: 2 } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await executeCheck('chk-1', SINGLE_ORG_ID, true);
    error.mockRestore();

    expect(sets.at(-1)).toMatchObject({ status: 'failed', error: 'The query returned more than 100,000 rows. Aggregate or filter it.' });
    expect(otherEngine.close).toHaveBeenCalledTimes(1);
  });

  // As on Snowflake: the same cap, and the same rule past it.
  it('completes a run with no threshold on the first rows of a result over the cap, and says so', async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db', thresholdEnabled: false, reportSqlQuery: null });
    otherEngine.runQuery.mockResolvedValueOnce({ columns: ['deal'], rows: [{ deal: 'Acme' }], truncated: true, usage: { durationMs: 2 } });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 1, error: RESULT_TRUNCATED_NOTE });
    expect(payload?.run).toMatchObject({ resultTruncated: true, checkResultTruncated: false });
    expect(inserted).not.toContain(notifications);
    expect(otherEngine.close).toHaveBeenCalledTimes(1);
  });

  // A byte budget leaves no prefix to go on with: the adapter stops reading mid-result.
  it('fails a run with no threshold whose result is past the byte budget, with the advice to narrow it', async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db', thresholdEnabled: false, reportSqlQuery: null });
    otherEngine.isInputError.mockReturnValue(true);
    otherEngine.runQuery.mockRejectedValueOnce(new ResultTooLargeError(LARGE_RESULT_MAX_BYTES));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await executeCheck('chk-1', SINGLE_ORG_ID, true);
    error.mockRestore();

    expect(sets.at(-1)).toMatchObject({ status: 'failed', error: 'The result is too large to read (over 64 MiB). Narrow the query: select fewer columns or rows, or aggregate.' });
    expect(otherEngine.close).toHaveBeenCalledTimes(1);
  });

  it('posts a report over the cap on its first rows, and says so in the alert', async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db' });
    otherEngine.runQuery
      .mockResolvedValueOnce({ columns: ['deal'], rows: [{ deal: 'Acme' }], truncated: false, usage: { durationMs: 2 } })
      .mockResolvedValueOnce({ columns: ['deal', 'arr'], rows: [{ deal: 'Acme', arr: 1200 }], truncated: true, usage: { durationMs: 2 } });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 1, error: RESULT_TRUNCATED_NOTE });
    expect(insertedValues.filter((_, i) => inserted[i] === notifications)).toEqual([
      expect.objectContaining({ type: 'threshold_alert', body: `Alert: "Enterprise changes" threshold triggered. Actual value: 1 ${RESULT_TRUNCATED_NOTE}` }),
    ]);
    expect(payload?.run).toMatchObject({ resultTruncated: true, checkResultTruncated: false });
  });

  // As the artifact, download and workflow routes answer: the adapter's text can name the host, the database and the role.
  it("fails the run naming the connection, not the adapter's text, when it can't connect, and logs the code", async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db' });
    otherEngine.connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED ZZ_SECRET_HOST:5432', { cause: { code: 'ECONNREFUSED' } }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await executeCheck('chk-1', SINGLE_ORG_ID, true);
    const logged = JSON.stringify(error.mock.calls);
    error.mockRestore();

    expect(otherEngine.runQuery).not.toHaveBeenCalled();
    expect(sets.at(-1)).toMatchObject({ status: 'failed', error: 'The connection "app_db" is not available' });
    expect(logged).toContain('code ECONNREFUSED');
    expect(logged).not.toContain('ZZ_SECRET');
    expect(JSON.stringify(insertedValues.filter((_, i) => inserted[i] === notifications))).not.toContain('ZZ_SECRET');
  });

  it("stores and sends a failed query as queryFailure answers it, with the adapter's rule", async () => {
    item({ ...REPORT_ITEM, connectionId: 'app_db' });
    otherEngine.runQuery.mockRejectedValueOnce(new Error('password authentication failed for user "ZZ_SECRET_USER" at ZZ_SECRET_HOST:5432', { cause: { code: '28P01' } }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets.at(-1)).toMatchObject({ status: 'failed', error: QUERY_FAILED_MESSAGE });
    expect(JSON.stringify(insertedValues.filter((_, i) => inserted[i] === notifications))).not.toContain('ZZ_SECRET');
    expect(JSON.stringify(error.mock.calls)).not.toContain('ZZ_SECRET');
    expect(JSON.stringify(error.mock.calls)).toContain('code 28P01');

    // The SQL's own error, which the adapter classes so, is the owner's to read.
    otherEngine.isInputError.mockReturnValue(true);
    otherEngine.runQuery.mockRejectedValueOnce(new Error('column "dael" does not exist', { cause: { code: '42703' } }));
    item({ ...REPORT_ITEM, connectionId: 'app_db' });
    await executeCheck('chk-1', SINGLE_ORG_ID, true);
    error.mockRestore();
    expect(sets.at(-1)).toMatchObject({ status: 'failed', error: 'column "dael" does not exist' });
  });

  // BigQuery, MySQL and Databricks hand a DATE over as its text, whose parseFloat is the year.
  it.each(['first_value', 'sum', 'avg'])('computes no %s from a DATE column, so a threshold on it never trips on the year', async (metric) => {
    item({ ...REPORT_ITEM, reportSqlQuery: null, connectionId: 'app_db', thresholdMetric: metric, thresholdColumn: 'day', thresholdOperator: 'gt', thresholdValue: '2000' });
    otherEngine.runQuery.mockResolvedValueOnce({ columns: ['day'], rows: [{ day: '2024-01-01' }, { day: '2024-02-01' }], truncated: false, usage: { durationMs: 2 } });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets.at(-1)).toMatchObject({ status: 'completed', thresholdEvaluated: true, thresholdTriggered: false, thresholdActualValue: null });
    expect(payload).toMatchObject({ thresholdTriggered: false, thresholdActualValue: null });
    expect(insertedValues.filter((_, i) => inserted[i] === notifications)).toEqual([]);
  });

  it('still trips on a NUMBER column that arrives as its exact text', async () => {
    item({ ...REPORT_ITEM, reportSqlQuery: null, connectionId: 'app_db', thresholdMetric: 'sum', thresholdColumn: 'n', thresholdOperator: 'gt', thresholdValue: '2000' });
    otherEngine.runQuery.mockResolvedValueOnce({ columns: ['n'], rows: [{ n: '2024' }, { n: '-3.5' }], truncated: false, usage: { durationMs: 2 } });

    const payload = await executeCheck('chk-1', SINGLE_ORG_ID, true);

    expect(sets.at(-1)).toMatchObject({ status: 'completed', thresholdTriggered: true, thresholdActualValue: '2020.5' });
    expect(payload).toMatchObject({ thresholdTriggered: true, thresholdActualValue: 2020.5 });
  });
});
