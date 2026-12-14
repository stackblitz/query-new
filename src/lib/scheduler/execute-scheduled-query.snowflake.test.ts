import { beforeEach, describe, expect, it, vi } from 'vitest';
import type snowflake from 'snowflake-sdk';
import { notifications } from '@/lib/db/schema';
import { generateCsv } from '@/lib/slack/csv';
import { SAVED_SQL_MAX_ROWS } from '@/lib/warehouse/saved-sql';
import { CHECK_RESULT_TRUNCATED_NOTE, RESULT_TRUNCATED_NOTE } from './truncated-run';
import { sdkConnection, type WireAnswer, type WireColumn } from '@/lib/warehouse/__fixtures__/snowflake-sdk';

// A scheduled query's check and report on Snowflake, on SnowflakeClient.runQuery
// capped at SAVED_SQL_MAX_ROWS, against a stand-in for snowflake-sdk's
// Connection whose values come from the pinned SDK's own Column
// (__fixtures__/snowflake-sdk.ts). What the run stores (its 50-row snapshot and
// columns), what its threshold reads and what the Slack post gets (allRows, its
// CSV attachment) is pinned. The database, the claim and the query history
// are faked; execute-scheduled-query.test.ts covers those.

const ORG = '00000000-0000-0000-0000-0000000000bb';
/** db.select() results in call order: the check, its job, then its owner. */
let selects: unknown[][] = [];
/** Data passed to db.update().set(), in call order. */
let sets: Record<string, unknown>[] = [];
let notified: Record<string, unknown>[] = [];
const rows = (value: unknown[]) => ({ limit: async () => value, then: (ok: (v: unknown[]) => unknown) => ok(value) });
const where = () => rows(selects.shift() ?? []);
vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({ from: () => ({ where, innerJoin: () => ({ where }) }) }),
    execute: async () => ({ rowCount: 1, rows: [] }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        if (table === notifications) notified.push(values);
        return { returning: async () => [{ id: table === notifications ? 'n1' : 'run-1' }] };
      },
    }),
    update: () => ({ set: (data: Record<string, unknown>) => (sets.push(data), { where: async () => undefined }) }),
  },
}));
vi.mock('@/lib/db/connection-config', () => ({ resolveDbConnectionConfig: () => ({}) }));
vi.mock('./claim-check', () => ({
  claimCheck: async () => ({ jobId: 'sq-1', position: 0 }),
  countLiveChecks: async () => new Map([['sq-1', 1]]),
  ClaimRejected: class extends Error {},
}));
const warehouse = vi.hoisted(() => ({ connection: null as snowflake.Connection | null }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({
  connectWarehouse: async (_ctx: unknown, id: string | undefined, chosen: { id?: string; type?: string }) => {
    Object.assign(chosen, { id: id ?? 'warehouse', type: 'snowflake' });
    return warehouse.connection;
  },
}));
const logs = vi.hoisted(() => [] as { sql: string; log: unknown }[]);
vi.mock('@/lib/warehouse/query-log', () => ({
  withQueryLog: (log: unknown, sql: string, run: () => Promise<unknown>) => (logs.push({ sql, log }), run()),
}));
vi.mock('@/lib/warehouse/warehouse-limits', () => ({ checkWarehouseLimits: async () => null }));
vi.mock('@/lib/slack/credentials', () => ({ hasSlack: async () => true }));
vi.mock('@/lib/notifications/email', () => ({ emailNotifications: vi.fn(async () => {}) }));
vi.mock('pg', () => ({
  default: { Client: class { connect = async () => undefined; query = async () => undefined; end = async () => undefined; } },
}));

const { executeCheck } = await import('./execute-scheduled-query');
const { emailNotifications } = await import('@/lib/notifications/email');

const CHECK_SQL = 'SELECT a.id, b.id, amount, day, at, b FROM a JOIN b USING (k)';
const REPORT_SQL = 'SELECT deal, arr FROM waterfall';
const job = (over: Record<string, unknown> = {}) => ({
  id: 'sq-1',
  orgId: ORG,
  userId: 'u-1',
  name: 'Daily',
  sqlQuery: CHECK_SQL,
  connectionId: 'warehouse',
  cronExpression: '0 9 * * *',
  timezone: 'UTC',
  thresholdEnabled: true,
  thresholdMetric: 'first_value',
  thresholdColumn: 'ID',
  thresholdOperator: 'gt',
  thresholdValue: '0',
  reportSqlQuery: null,
  alertMessage: null,
  slackChannels: ['C1'],
  slackNotifyAlways: true,
  slackNotifyOnThreshold: true,
  ...over,
});
const checkOf = (j: Record<string, unknown>) => ({
  id: 'chk-1',
  scheduledQueryId: j.id,
  label: 'Check 1',
  position: 0,
  sqlQuery: j.sqlQuery,
  thresholdEnabled: j.thresholdEnabled,
  thresholdMetric: j.thresholdMetric,
  thresholdColumn: j.thresholdColumn,
  thresholdOperator: j.thresholdOperator,
  thresholdValue: j.thresholdValue,
  alertMessage: j.alertMessage,
  cronExpression: j.cronExpression,
  scheduleLabel: null,
  timezone: j.timezone,
  deletedAt: null,
});
const run = (over: Record<string, unknown> = {}) => {
  const j = job(over);
  selects = [[checkOf(j)], [j], [{ id: j.userId }]];
  return executeCheck('chk-1', ORG, true);
};

function connect(answer: (sql: string) => WireAnswer) {
  const fake = sdkConnection(answer);
  warehouse.connection = fake.connection;
  return fake;
}

/** As the run's resultSnapshot comes back from its jsonb column. */
const asStored = (value: unknown) => JSON.parse(JSON.stringify(value));
const slackCsv = (columns: string[], allRows: Record<string, unknown>[]) => generateCsv(columns, allRows).buffer.toString('utf-8').replace(/^\uFEFF/, '');

beforeEach(() => {
  sets = [];
  notified = [];
  logs.length = 0;
  vi.mocked(emailNotifications).mockClear();
});

describe('executeCheck on Snowflake: what a run stores, alerts on and posts on the adapter', () => {
  const COLUMNS: WireColumn[] = [
    { name: 'ID', type: 'fixed' },
    { name: 'ID', type: 'fixed' },
    { name: 'AMOUNT', type: 'fixed', scale: 2 },
    { name: 'DAY', type: 'date' },
    { name: 'AT', type: 'timestamp_ntz', scale: 9 },
    { name: 'B', type: 'binary' },
  ];
  // a.id above 2^53, b.id, NUMBER(38,2), DATE as days since the epoch, TIMESTAMP_NTZ, bytes.
  const WIRE = [['9007199254740993', '7', '12.30', '19723', '1704067200.000000000', 'ABCD']];

  it('stores both same-named columns, exact NUMBERs and base64 bytes', async () => {
    connect(() => ({ columns: COLUMNS, rows: WIRE }));

    // ID and ID_2 (the SDK's name-keyed row had overwritten a.id with b.id), NUMBER exact, bytes as base64, and
    // the dates as the session's text.
    const payload = await run();
    const AFTER = [{ ID: '9007199254740993', ID_2: 7, AMOUNT: 12.3, DAY: '2024-01-01', AT: '2024-01-01 00:00:00.000', B: 'q80=' }];
    expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 1, resultColumns: ['ID', 'ID_2', 'AMOUNT', 'DAY', 'AT', 'B'] });
    expect(asStored(sets.at(-1)!.resultSnapshot)).toEqual(AFTER);
    expect(asStored(payload!.allRows)).toEqual(AFTER);
  });

  it("reads a threshold column named twice from the first such column, which the SDK's row overwrote with the last", async () => {
    connect(() => ({ columns: COLUMNS, rows: WIRE }));

    const payload = await run();
    // a.id's exact text, read as a double as before for any NUMBER.
    expect(payload).toMatchObject({ thresholdTriggered: true, thresholdActualValue: 9007199254740992 });
    expect(sets.at(-1)).toMatchObject({ thresholdActualValue: '9007199254740992' });
    // And the alert names it.
    expect(notified).toEqual([expect.objectContaining({ type: 'threshold_alert', body: expect.stringContaining('9007199254740992') })]);
  });

  // generateCsv wrote the SDK's Date as its UTC instant; the dates are the session's text.
  it("attaches the session's dates to the Slack post's CSV, with the changes above", async () => {
    connect(() => ({ columns: COLUMNS, rows: WIRE }));

    const payload = await run();
    expect(slackCsv(payload!.run.resultColumns, payload!.allRows)).toBe('ID,ID_2,AMOUNT,DAY,AT,B\n9007199254740993,7,12.3,2024-01-01,2024-01-01 00:00:00.000,q80=\n');
  });

  it('caps the check and the report at SAVED_SQL_MAX_ROWS + 1 rows on Snowflake', async () => {
    const fake = connect((sql) =>
      sql.startsWith(REPORT_SQL)
        ? { columns: [{ name: 'DEAL', type: 'text' }], rows: [['Acme']] }
        : { columns: [{ name: 'N', type: 'fixed' }], rows: [['1']] },
    );
    await run({ thresholdMetric: 'row_count', thresholdColumn: null, reportSqlQuery: REPORT_SQL });

    // LIMIT cap + 1 after the query, and the fetch stops there.
    expect(fake.execute.mock.calls.map((c) => c[0].sqlText)).toEqual([`${CHECK_SQL}\nLIMIT ${SAVED_SQL_MAX_ROWS + 1}`, `${REPORT_SQL}\nLIMIT ${SAVED_SQL_MAX_ROWS + 1}`]);
    expect(fake.streamed).toEqual([{ start: 0, end: SAVED_SQL_MAX_ROWS }, { start: 0, end: SAVED_SQL_MAX_ROWS }]);
    // Both in the org's history, as written, on the schedule's connection.
    expect(logs).toEqual([
      { sql: CHECK_SQL, log: expect.objectContaining({ purpose: 'scheduled-query', scheduledQueryId: 'sq-1', connectionId: 'warehouse', skipLimitCheck: true }) },
      { sql: REPORT_SQL, log: expect.objectContaining({ purpose: 'scheduled-query', scheduledQueryId: 'sq-1', connectionId: 'warehouse', skipLimitCheck: true }) },
    ]);
    expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 1, resultColumns: ['DEAL'] });
  });

  // Snowflake refuses a SHOW's LIMIT past 10,000 (the dialect's appendLimitMax): a SHOW check goes as written, as
  // it did before, and the fetch still stops at the cap.
  it('sends a SHOW check as written, as before, and still stops the fetch at the cap', async () => {
    const SHOW = 'SHOW TABLES IN SCHEMA a.b';
    const fake = connect(() => ({ columns: [{ name: 'name', type: 'text' }], rows: [['T1'], ['T2']] }));
    await run({ sqlQuery: SHOW, thresholdMetric: 'row_count', thresholdColumn: null });

    expect(fake.execute.mock.calls.map((c) => c[0].sqlText)).toEqual([SHOW]);
    expect(fake.streamed).toEqual([{ start: 0, end: SAVED_SQL_MAX_ROWS }]);
    expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 2, thresholdActualValue: '2' });
  });

  describe('a result over SAVED_SQL_MAX_ROWS', () => {
    const many = { columns: [{ name: 'N', type: 'fixed' }], rows: Array.from({ length: SAVED_SQL_MAX_ROWS + 1 }, (_, i) => [String(i)]) };
    const MESSAGE = 'The query returned more than 100,000 rows. Aggregate or filter it.';

    // A run keeps a 50-row snapshot and posts a CSV of at most 10,000: with no threshold that reads every row, it
    // completes on the first SAVED_SQL_MAX_ROWS and says so. Before, it was read whole.
    it('completes a run with no threshold on the first rows, and says so on the run and to Slack', async () => {
      connect(() => many);

      const payload = await run({ thresholdEnabled: false });
      expect(sets).toEqual([expect.objectContaining({ status: 'completed', resultRowCount: SAVED_SQL_MAX_ROWS, error: RESULT_TRUNCATED_NOTE })]);
      expect(sets[0].resultSnapshot).toHaveLength(50);
      expect(notified).toEqual([]);
      expect(payload!.allRows).toHaveLength(SAVED_SQL_MAX_ROWS);
      expect(payload!.run).toMatchObject({ resultRowCount: SAVED_SQL_MAX_ROWS, resultTruncated: true, checkResultTruncated: false });
    });

    it('alerts on a first_value found among the first rows, the whole result\'s too, and says the result was cut', async () => {
      connect(() => many);
      const payload = await run({ thresholdMetric: 'first_value', thresholdColumn: 'N', thresholdOperator: 'gte', thresholdValue: '0' });
      expect(sets.at(-1)).toMatchObject({ status: 'completed', thresholdTriggered: true, thresholdActualValue: '0', error: RESULT_TRUNCATED_NOTE });
      expect(notified).toEqual([expect.objectContaining({ type: 'threshold_alert', body: `Alert: "Daily" threshold triggered. Actual value: 0 ${RESULT_TRUNCATED_NOTE}` })]);
      expect(payload!.run.resultTruncated).toBe(true);
    });

    // sum and avg over part of a result would alert on a wrong value, and so would a row_count threshold the kept
    // rows' count can't settle (at or above it): the run fails, as it did at the cap.
    it.each([
      ['row_count', null, String(SAVED_SQL_MAX_ROWS)],
      ['sum', 'N', '0'],
      ['avg', 'N', '0'],
    ])('fails a run whose %s threshold reads every row with a message saying so, storing, alerting on and posting none of it', async (thresholdMetric, thresholdColumn, thresholdValue) => {
      connect(() => many);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await run({ thresholdMetric, thresholdColumn, thresholdValue })).toBeNull();
      error.mockRestore();
      expect(sets).toEqual([expect.objectContaining({ status: 'failed', error: MESSAGE })]);
      expect(notified).toEqual([expect.objectContaining({ type: 'scheduled_run_failed', body: `Scheduled query "Daily" failed: ${MESSAGE}` })]);
    });

    // More than the cap already settles a row_count threshold below it (review on #878): `row_count gt 0` alerts, as it
    // did when Snowflake read the result whole, rather than fail every tick. Its value is more than the cap, not the
    // kept rows' count: the alert, and the email made of it, say so.
    it('alerts on a row_count threshold below the cap, which the cut result already passes, saying its value is more than the cap', async () => {
      connect(() => many);
      const payload = await run({ thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: '0' });
      expect(sets.at(-1)).toMatchObject({ status: 'completed', thresholdTriggered: true, thresholdActualValue: String(SAVED_SQL_MAX_ROWS), error: RESULT_TRUNCATED_NOTE });
      expect(notified).toEqual([
        expect.objectContaining({ type: 'threshold_alert', body: `Alert: "Daily" threshold triggered. Actual value: more than 100,000 ${RESULT_TRUNCATED_NOTE}` }),
      ]);
      expect(emailNotifications).toHaveBeenCalledWith(ORG, ['n1']);
      expect(payload!.run.resultTruncated).toBe(true);
    });

    it("says a report's row_count over a check cut at the cap is more than the cap, in the alert and if the report fails", async () => {
      connect((sql) => (sql.startsWith(REPORT_SQL) ? { columns: [{ name: 'DEAL', type: 'text' }], rows: [['Acme']] } : many));
      await run({ thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: '0', reportSqlQuery: REPORT_SQL });
      expect(notified).toEqual([
        expect.objectContaining({ type: 'threshold_alert', body: `Alert: "Daily" threshold triggered. Actual value: more than 100,000 ${CHECK_RESULT_TRUNCATED_NOTE}` }),
      ]);

      notified = [];
      sets = [];
      connect((sql) => (sql.startsWith(REPORT_SQL) ? { ...many, error: new Error('Report boom') } : many));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      await run({ thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: '0', reportSqlQuery: REPORT_SQL });
      error.mockRestore();
      expect(notified).toEqual([expect.objectContaining({ type: 'scheduled_run_failed', body: expect.stringContaining('threshold triggered (actual more than 100,000) but the report query failed') })]);
    });

    it("completes a row_count threshold below the cap that the cut result already fails, with no alert", async () => {
      connect(() => many);
      const payload = await run({ thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'lte', thresholdValue: '10' });
      expect(sets.at(-1)).toMatchObject({ status: 'completed', thresholdTriggered: false, error: RESULT_TRUNCATED_NOTE });
      expect(notified).toEqual([]);
      expect(payload!.run.resultTruncated).toBe(true);
    });

    it('fails a first_value threshold with no value among the first rows: the rows cut off may hold one', async () => {
      connect(() => ({ ...many, rows: many.rows.map(() => [null]) }));
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await run({ thresholdMetric: 'first_value', thresholdColumn: 'N' })).toBeNull();
      error.mockRestore();
      expect(sets).toEqual([expect.objectContaining({ status: 'failed', error: MESSAGE })]);
    });

    it('posts a report over it on its first rows, saying so on the run, in the alert and to Slack', async () => {
      connect((sql) => (sql.startsWith(REPORT_SQL) ? many : { columns: [{ name: 'N', type: 'fixed' }], rows: [['1']] }));
      const payload = await run({ thresholdMetric: 'row_count', thresholdColumn: null, reportSqlQuery: REPORT_SQL });
      expect(sets[0]).toMatchObject({ reportSql: REPORT_SQL, checkResultRowCount: 1 });
      expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: SAVED_SQL_MAX_ROWS, error: RESULT_TRUNCATED_NOTE });
      expect(notified).toEqual([expect.objectContaining({ type: 'threshold_alert', body: `Alert: "Daily" threshold triggered. Actual value: 1 ${RESULT_TRUNCATED_NOTE}` })]);
      expect(payload!.run).toMatchObject({ reportSql: REPORT_SQL, resultTruncated: true, checkResultTruncated: false });
      expect(payload!.allRows).toHaveLength(SAVED_SQL_MAX_ROWS);
    });

    it("runs a report on a check cut at the cap whose first_value it found, saying the check's result was cut", async () => {
      connect((sql) => (sql.startsWith(REPORT_SQL) ? { columns: [{ name: 'DEAL', type: 'text' }], rows: [['Acme']] } : many));
      const payload = await run({ thresholdMetric: 'first_value', thresholdColumn: 'N', thresholdOperator: 'gte', thresholdValue: '0', reportSqlQuery: REPORT_SQL });
      expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: 1, error: CHECK_RESULT_TRUNCATED_NOTE });
      expect(notified).toEqual([expect.objectContaining({ type: 'threshold_alert', body: expect.stringContaining(CHECK_RESULT_TRUNCATED_NOTE) })]);
      expect(payload!.run).toMatchObject({ resultTruncated: false, checkResultTruncated: true, checkResultRowCount: SAVED_SQL_MAX_ROWS });
    });

    it('runs a result of exactly the cap whole, with no note', async () => {
      connect(() => ({ ...many, rows: many.rows.slice(0, SAVED_SQL_MAX_ROWS) }));
      const payload = await run({ thresholdMetric: 'row_count', thresholdColumn: null });
      expect(sets.at(-1)).toMatchObject({ status: 'completed', resultRowCount: SAVED_SQL_MAX_ROWS, thresholdActualValue: String(SAVED_SQL_MAX_ROWS) });
      expect(sets.at(-1)).not.toHaveProperty('error');
      expect(notified).toEqual([expect.objectContaining({ type: 'threshold_alert', body: `Alert: "Daily" threshold triggered. Actual value: ${SAVED_SQL_MAX_ROWS}` })]);
      expect(payload!.allRows).toHaveLength(SAVED_SQL_MAX_ROWS);
      expect(payload!.run.resultTruncated).toBe(false);
    });
  });
});
