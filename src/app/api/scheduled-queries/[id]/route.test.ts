import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * PATCH /api/scheduled-queries/[id]: only the fields the edit form and the
 * pause toggle send can be written, each type-checked. The DB is mocked; the
 * clock is fixed so nextRunAt is exact.
 */

const USER_ID = '33333333-3333-4333-8333-333333333333';
const SQ_ID = '44444444-4444-4444-8444-444444444444';
const ORG_ID = '00000000-0000-0000-0000-0000000000aa';

const PAST = new Date('2026-09-01T08:00:00Z');
const CHECK_A = '11111111-1111-4111-8111-111111111111';
const CHECK_B = '22222222-2222-4222-8222-222222222222';
const FOREIGN = '99999999-9999-4999-8999-999999999999';

/** The stored job, in sync with check A: the job row mirrors check #1. */
const JOB = {
  id: SQ_ID,
  orgId: ORG_ID,
  userId: USER_ID,
  connectionId: null as string | null,
  name: 'Daily signups',
  description: null,
  isActive: true,
  sqlQuery: 'SELECT 1',
  thresholdEnabled: false,
  thresholdMetric: 'row_count',
  thresholdColumn: null,
  thresholdOperator: 'gt',
  thresholdValue: '0.000000',
  alertMessage: null,
  cronExpression: '0 8 * * 1',
  scheduleLabel: 'Mondays',
  timezone: 'UTC',
  notifyEmail: false,
  slackChannels: ['C000'] as string[],
  slackMentionUserIds: [] as string[],
  slackNotifyAlways: false,
  slackNotifyOnThreshold: false,
  slackThreadingEnabled: true,
  slackIncludeData: true,
  slackAttachCsv: false,
  analysisInstructions: null,
  reportSqlQuery: null as string | null,
  lastRunAt: PAST as Date | null,
  nextRunAt: new Date('2026-09-07T08:00:00Z') as Date | null,
};

const checkRow = (id: string, position: number, over: Record<string, unknown> = {}) => ({
  id,
  scheduledQueryId: SQ_ID,
  label: position === 0 ? 'A' : 'B',
  position,
  sqlQuery: JOB.sqlQuery,
  thresholdEnabled: JOB.thresholdEnabled,
  thresholdMetric: JOB.thresholdMetric,
  thresholdColumn: JOB.thresholdColumn,
  thresholdOperator: JOB.thresholdOperator,
  thresholdValue: JOB.thresholdValue,
  alertMessage: JOB.alertMessage,
  cronExpression: JOB.cronExpression,
  scheduleLabel: JOB.scheduleLabel,
  timezone: JOB.timezone,
  lastRunAt: JOB.lastRunAt,
  nextRunAt: JOB.nextRunAt,
  deletedAt: null,
  ...over,
});
type CheckRowFixture = ReturnType<typeof checkRow>;

/** A check as the edit form sends it back. */
const sent = (row: CheckRowFixture, over: Record<string, unknown> = {}) => ({
  id: row.id,
  label: row.label,
  sqlQuery: row.sqlQuery,
  thresholdEnabled: row.thresholdEnabled,
  thresholdMetric: row.thresholdMetric,
  thresholdColumn: row.thresholdColumn,
  thresholdOperator: row.thresholdOperator,
  thresholdValue: row.thresholdValue,
  alertMessage: row.alertMessage,
  cronExpression: row.cronExpression,
  scheduleLabel: row.scheduleLabel,
  timezone: row.timezone,
  ...over,
});

const dialect = new PgDialect();
const paramsOf = (cond: SQL) => dialect.sqlToQuery(cond).params;

/** Job-row updates, in order. */
const updates: Record<string, unknown>[] = [];
/** Check-row writes, in order: update values with the id their WHERE names, and inserted rows. */
const checkUpdates: { id: unknown; values: Record<string, unknown> }[] = [];
const checkInserts: Record<string, unknown>[] = [];
/** Row-lock modes the PATCH read asked for. */
const lockModes: unknown[] = [];
/** The stored rows PATCH reads; reset before each test. */
let job: typeof JOB = { ...JOB };
let checks: CheckRowFixture[] = [];

/** A query result that also takes the builder calls PATCH chains after where(). */
function rows(result: () => unknown[]) {
  const q = {
    then: (res: (v: unknown[]) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve().then(result).then(res, rej),
    for: (mode: unknown) => (lockModes.push(mode), q),
    orderBy: () => q,
    returning: () => q,
  };
  return q;
}

vi.mock('@/lib/db', () => {
  const db = {
    select: () => ({
      from: (table: Table) => ({
        where: (cond: SQL) =>
          rows(() => {
            if (getTableName(table) === 'scheduled_query_checks') return checks.filter((c) => !c.deletedAt);
            // The job only when the WHERE names its id, owner and org.
            const params = paramsOf(cond);
            return [job.id, job.userId, job.orgId].every((v) => params.includes(v)) ? [job] : [];
          }),
      }),
    }),
    insert: () => ({
      values: (values: Record<string, unknown>[]) => {
        checkInserts.push(...values);
        return rows(() => values);
      },
    }),
    update: (table: Table) => ({
      set: (data: Record<string, unknown>) => ({
        where: (cond: SQL) => {
          if (getTableName(table) === 'scheduled_queries') {
            updates.push(data);
            return rows(() => [{ ...job, ...data }]);
          }
          const id = paramsOf(cond)[0];
          checkUpdates.push({ id, values: data });
          return rows(() => [{ ...checks.find((c) => c.id === id), ...data }]);
        },
      }),
    }),
    delete: () => ({ where: () => ({ returning: async () => deletedRows }) }),
    transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});
let deletedRows: { name: string }[] = [];
const recordUserAuditEvent = vi.hoisted(() => vi.fn(async (_user: unknown, _event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent }));


vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: USER_ID, email: 'test@example.com' })),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));

// The dialect of the connection the item's SQL runs on.
const savedSqlDialect = vi.hoisted(() => vi.fn(async (_orgId: string, _id?: string | null): Promise<string> => 'snowflake'));
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()), savedSqlDialect }));

// The org's Slack as the channel gate sees it: the owner's Slack user, and the channels they are in.
const findSlackUserIdByEmail = vi.hoisted(() => vi.fn(async (_email: string): Promise<string | null> => 'U1'));
const listSlackUserChannels = vi.hoisted(() => vi.fn(async (_slackUserId: string) => [{ id: 'C123', name: 'alerts' }]));
const getSlackClient = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<object | null> => ({ findSlackUserIdByEmail, listSlackUserChannels })));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient }));

const { PATCH, DELETE } = await import('./route');

function patchRaw(body: string) {
  return PATCH(
    new NextRequest(`http://localhost/api/scheduled-queries/${SQ_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
    }),
    { params: Promise.resolve({ id: SQ_ID }) },
  );
}

function patch(body: unknown) {
  return patchRaw(JSON.stringify(body));
}

/** What the edit form sends (ScheduledQueryModal handleSubmit). */
const FORM_PAYLOAD = {
  name: 'Daily signups',
  description: null,
  sqlQuery: 'SELECT 1',
  cronExpression: '0 9 * * *',
  scheduleLabel: 'Daily at 9am',
  timezone: 'UTC',
  thresholdEnabled: true,
  thresholdMetric: 'sum',
  thresholdColumn: 'N',
  thresholdOperator: 'gte',
  thresholdValue: 10.5,
  alertMessage: null,
  notifyEmail: false,
  slackChannels: ['C123'],
  slackMentionUserIds: [],
  slackNotifyAlways: false,
  slackNotifyOnThreshold: true,
  slackThreadingEnabled: true,
  slackIncludeData: true,
  slackAttachCsv: false,
  analysisInstructions: null,
  reportSqlQuery: null,
};

beforeEach(() => {
  updates.length = 0;
  checkUpdates.length = 0;
  checkInserts.length = 0;
  lockModes.length = 0;
  job = { ...JOB };
  checks = [checkRow(CHECK_A, 0)];
  deletedRows = [];
  recordUserAuditEvent.mockClear();
  savedSqlDialect.mockClear();
  getSlackClient.mockClear();
  findSlackUserIdByEmail.mockReset().mockResolvedValue('U1');
  listSlackUserChannels.mockReset().mockResolvedValue([{ id: 'C123', name: 'alerts' }]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-04T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

const nothingWritten = () => {
  expect(updates).toHaveLength(0);
  expect(checkUpdates).toHaveLength(0);
  expect(checkInserts).toHaveLength(0);
};

describe('PATCH /api/scheduled-queries/[id]', () => {
  it('saves a custom cron with a trailing space', async () => {
    const res = await patch({ checks: [sent(checks[0], { cronExpression: '0 9 5 * * ' })] });

    expect(res.status).toBe(200);
    expect(checkUpdates[0].values.nextRunAt).toEqual(new Date('2026-09-05T09:00:00Z'));
    expect(updates[0].nextRunAt).toEqual(new Date('2026-09-05T09:00:00Z'));
  });

  it('audits the edited fields and the Slack destination change, not their content', async () => {
    await patch({ name: 'Renamed', slackChannels: ['C123'] });
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      action: 'scheduled_query.update',
      target: SQ_ID,
      metadata: { fields: ['name', 'slackChannels'], slackChannels: { from: ['C000'], to: ['C123'] } },
    });
    recordUserAuditEvent.mockClear();
    await patch({ checks: [sent(checks[0], { alertMessage: 'secret-ish text' })] });
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ metadata: { fields: ['checks'] } }));
    expect(JSON.stringify(recordUserAuditEvent.mock.calls)).not.toContain('secret-ish');
  });

  it('audits a delete, and nothing when no row was deleted', async () => {
    const params = { params: Promise.resolve({ id: SQ_ID }) };
    await DELETE(new NextRequest(`http://localhost/api/scheduled-queries/${SQ_ID}`, { method: 'DELETE' }), params);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
    deletedRows = [{ name: 'Daily signups' }];
    await DELETE(new NextRequest(`http://localhost/api/scheduled-queries/${SQ_ID}`, { method: 'DELETE' }), params);
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.anything(), { orgId: ORG_ID, action: 'scheduled_query.delete', target: SQ_ID, metadata: { name: 'Daily signups' } });
  });

  it('stores the cron trimmed', async () => {
    await patch({ checks: [sent(checks[0], { cronExpression: ' 0  9 5 * * ' })] });

    expect(checkUpdates[0].values.cronExpression).toBe('0 9 5 * *');
    expect(updates[0].cronExpression).toBe('0 9 5 * *');
  });

  it('returns a JSON 400 for an unknown time zone', async () => {
    const res = await patch({ checks: [sent(checks[0], { timezone: 'Not/AZone' })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown time zone: Not/AZone. Use a zone name such as Europe/London.' });
    nothingWritten();
  });

  it('returns a JSON 400 for a UTC offset as the time zone', async () => {
    const res = await patch({ checks: [sent(checks[0], { timezone: '+05:30' })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown time zone: +05:30. Use a zone name such as Europe/London.' });
    nothingWritten();
  });

  it('stores the canonical name of the time zone', async () => {
    const res = await patch({ checks: [sent(checks[0], { timezone: 'america/new_york ' })] });

    expect(res.status).toBe(200);
    expect(checkUpdates[0].values.timezone).toBe('America/New_York');
    expect(updates[0].timezone).toBe('America/New_York');
  });

  it('computes the next run in a zone given in lower case', async () => {
    await patch({ checks: [sent(checks[0], { timezone: 'america/new_york' })] });

    // Monday 7 September, 08:00 EDT.
    expect(checkUpdates[0].values.nextRunAt).toEqual(new Date('2026-09-07T12:00:00Z'));
  });

  it('returns a JSON 400 for a blank threshold value', async () => {
    const res = await patch({ checks: [sent(checks[0], { thresholdValue: null })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Threshold value must be a number' });
    nothingWritten();
  });

  it('returns a JSON 400 for a threshold value too large for the column', async () => {
    const res = await patch({ checks: [sent(checks[0], { thresholdValue: 1e15 })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Threshold value must be a number' });
    nothingWritten();
  });

  it('returns a JSON 400 for a cron whose day never occurs', async () => {
    const res = await patch({ checks: [sent(checks[0], { cronExpression: '0 0 31 2 *' })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid cron expression' });
    nothingWritten();
  });

  it.each([' 42 ', '1e3'])('stores decimal threshold string %j as sent', async (value) => {
    const res = await patch({ checks: [sent(checks[0], { thresholdValue: value })] });

    expect(res.status).toBe(200);
    expect(checkUpdates[0].values.thresholdValue).toBe(value);
  });

  it('returns a JSON 400 for a hex threshold string', async () => {
    const res = await patch({ checks: [sent(checks[0], { thresholdValue: '0x10' })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Threshold value must be a number' });
    nothingWritten();
  });

  it('returns a JSON 400 for a non-string cron', async () => {
    const res = await patch({ checks: [sent(checks[0], { cronExpression: 5 })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid cron expression' });
    nothingWritten();
  });

  it("returns 404 for another org's job, and writes nothing", async () => {
    job = { ...JOB, orgId: '00000000-0000-0000-0000-0000000000bb' };

    const res = await patch({ name: 'Renamed' });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    nothingWritten();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/scheduled-queries/[id] checks', () => {
  it("applies the plan's writes: updates kept checks, inserts new ones, soft-deletes omitted ones", async () => {
    checks = [checkRow(CHECK_A, 0), checkRow(CHECK_B, 1)];
    const newCheck = { ...sent(checks[0], { label: 'C', cronExpression: '0 9 * * *' }), id: undefined };

    const res = await patch({ checks: [sent(checks[0], { label: 'A2' }), newCheck] });

    expect(res.status).toBe(200);
    // Deletes first, so no two live checks are ever at position 0.
    expect(checkUpdates).toEqual([
      { id: CHECK_B, values: { deletedAt: expect.any(Date), updatedAt: expect.any(Date) } },
      { id: CHECK_A, values: expect.objectContaining({ label: 'A2', position: 0, updatedAt: expect.any(Date) }) },
    ]);
    // A's schedule didn't change, so it keeps its next run.
    expect(checkUpdates[1].values).not.toHaveProperty('nextRunAt');
    expect(checkInserts).toEqual([
      expect.objectContaining({ label: 'C', position: 1, scheduledQueryId: SQ_ID, nextRunAt: new Date('2026-09-04T09:00:00Z') }),
    ]);
    expect(checkInserts[0]).not.toHaveProperty('id');
    // The job mirrors check A.
    expect(updates[0]).toMatchObject({ cronExpression: '0 8 * * 1', nextRunAt: JOB.nextRunAt });
  });

  it('takes the job row lock before planning', async () => {
    await patch({ checks: [sent(checks[0])] });
    expect(lockModes).toContain('no key update');
  });

  it('refuses a check id that is not one of the job\'s live checks with 409, and writes nothing', async () => {
    const res = await patch({ checks: [sent(checks[0]), { ...sent(checks[0], { label: 'X' }), id: FOREIGN }] });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This job changed. Reload and try again.' });
    nothingWritten();
  });

  it('refuses the edit form from before checks: its flat check fields would overwrite check #1 only', async () => {
    const res = await patch(FORM_PAYLOAD);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This page is out of date. Reload and try again.' });
    nothingWritten();
  });

  it("copies an old pod's claim onto check #1 before planning, so it is not reverted", async () => {
    const later = new Date('2026-09-14T08:00:00Z');
    job = { ...JOB, nextRunAt: later, lastRunAt: new Date('2026-09-07T08:00:00Z') };

    const res = await patch({ checks: [sent(checks[0], { label: 'Renamed' })] });

    expect(res.status).toBe(200);
    expect(checkUpdates[0]).toEqual({ id: CHECK_A, values: { nextRunAt: later, lastRunAt: job.lastRunAt, updatedAt: expect.any(Date) } });
    expect(updates[0].nextRunAt).toEqual(later);
  });

  it('keeps that copy when the plan is refused', async () => {
    const later = new Date('2026-09-14T08:00:00Z');
    job = { ...JOB, nextRunAt: later };

    const res = await patch({ checks: [{ ...sent(checks[0]), id: FOREIGN }] });

    expect(res.status).toBe(409);
    expect(checkUpdates).toEqual([{ id: CHECK_A, values: { nextRunAt: later, updatedAt: expect.any(Date) } }]);
    expect(updates).toHaveLength(0);
  });
});

describe('PATCH /api/scheduled-queries/[id] editable fields', () => {
  it('recomputes the next run of each check when a paused item is resumed', async () => {
    job = { ...JOB, isActive: false, nextRunAt: PAST };
    checks = [checkRow(CHECK_A, 0, { nextRunAt: PAST }), checkRow(CHECK_B, 1, { nextRunAt: PAST, cronExpression: '0 9 * * *' })];

    const res = await patch({ isActive: true });

    expect(res.status).toBe(200);
    // The next run after now (Friday 4 September), not the run missed while paused.
    expect(checkUpdates).toEqual([
      { id: CHECK_A, values: { nextRunAt: new Date('2026-09-07T08:00:00Z'), updatedAt: expect.any(Date) } },
      { id: CHECK_B, values: { nextRunAt: new Date('2026-09-04T09:00:00Z'), updatedAt: expect.any(Date) } },
    ]);
    expect(updates[0]).toMatchObject({ isActive: true, nextRunAt: new Date('2026-09-07T08:00:00Z') });
  });

  it('resumes on the schedule sent with the resume', async () => {
    job = { ...JOB, isActive: false };

    await patch({ isActive: true, checks: [sent(checks[0], { cronExpression: '0 9 * * *' })] });

    expect(checkUpdates[0].values.nextRunAt).toEqual(new Date('2026-09-04T09:00:00Z'));
    expect(updates[0].nextRunAt).toEqual(new Date('2026-09-04T09:00:00Z'));
  });

  it('refuses to resume a check whose stored time zone the scheduler cannot use', async () => {
    job = { ...JOB, isActive: false, timezone: 'Mars/Olympus' };
    checks = [checkRow(CHECK_A, 0, { timezone: 'Mars/Olympus' })];

    const res = await patch({ isActive: true });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('Mars/Olympus');
    nothingWritten();
  });

  it('keeps the next run when an active item is marked active', async () => {
    await patch({ isActive: true });

    expect(checkUpdates).toHaveLength(0);
    expect(updates[0]).toMatchObject({ isActive: true, nextRunAt: JOB.nextRunAt });
  });

  it('saves the pause toggle without touching the checks', async () => {
    const res = await patch({ isActive: false });

    expect(res.status).toBe(200);
    expect(checkUpdates).toHaveLength(0);
    expect(updates[0]).toMatchObject({ isActive: false, updatedAt: expect.any(Date) });
  });

  it.each([
    ['userId', '55555555-5555-4555-8555-555555555555'],
    ['orgId', '77777777-7777-4777-8777-777777777777'],
    ['nextRunAt', '2020-01-01T00:00:00Z'],
    ['lastRunAt', '2020-01-01T00:00:00Z'],
    ['createdAt', '2020-01-01T00:00:00Z'],
    ['id', '66666666-6666-4666-8666-666666666666'],
    ['updatedAt', '2020-01-01T00:00:00Z'],
  ])('refuses a body that sets %s', async (key, value) => {
    const res = await patch({ name: 'Renamed', [key]: value });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Field cannot be edited: ${key}` });
    nothingWritten();
  });

  it('names every refused field', async () => {
    const res = await patch({ nextRunAt: '2020-01-01T00:00:00Z', lastRunAt: '2020-01-01T00:00:00Z' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Field cannot be edited: nextRunAt, lastRunAt' });
    nothingWritten();
  });

  it.each([
    [{ isActive: 'false' }, 'isActive must be true or false'],
    [{ name: '   ' }, 'Name is required'],
    [{ sqlQuery: 42 }, 'SQL query must be text'],
    [{ thresholdMetric: 'max' }, 'Unknown threshold metric'],
    [{ thresholdOperator: 'like' }, 'Unknown threshold operator'],
    [{ slackChannels: 'C123' }, 'slackChannels must be a list of IDs'],
    [{ alertMessage: 7 }, 'Alert message must be text or null'],
  ])('refuses %j with the error %j', async (body, error) => {
    const res = await patch(body);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    nothingWritten();
  });

  it('refuses a body that is not an object', async () => {
    const res = await patch([{ name: 'x' }]);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Body must be a JSON object' });
    nothingWritten();
  });

  it('refuses a body that is not JSON', async () => {
    const res = await patchRaw('{name:');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Body must be JSON' });
    nothingWritten();
  });
});

describe('PATCH /api/scheduled-queries/[id]: SQL the scheduler would refuse', () => {
  const POSTGRES_SQL = "SELECT payload->>'id' AS id FROM t";

  it.each([
    ['a write in a check', () => ({ checks: [sent(checks[0], { sqlQuery: 'DELETE FROM t' })] }), 'Only SELECT queries are allowed'],
    [
      'a write in a check after the first',
      () => ({ checks: [sent(checks[0]), { ...sent(checks[0], { label: 'B', sqlQuery: 'INSERT INTO t VALUES (1)' }), id: undefined }] }),
      'Only SELECT queries are allowed',
    ],
    [
      'a write as the report query',
      () => ({ checks: [sent(checks[0], { thresholdEnabled: true })], reportSqlQuery: 'DROP TABLE t' }),
      'Only SELECT queries are allowed in the report query',
    ],
  ])('refuses %s with a 400 and stores nothing', async (_case, body, error) => {
    const res = await patch(body());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    nothingWritten();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('refuses turning report mode back on over a stored report query the scheduler would refuse', async () => {
    job = { ...JOB, reportSqlQuery: 'DELETE FROM t' };

    const res = await patch({ checks: [sent(checks[0], { thresholdEnabled: true })] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only SELECT queries are allowed in the report query' });
    nothingWritten();
  });

  it("checks by the dialect of the item's connection: valid Postgres saves there, and is refused on Snowflake", async () => {
    job = { ...JOB, connectionId: 'app_db' };
    const body = () => ({ checks: [sent(checks[0], { sqlQuery: POSTGRES_SQL, thresholdEnabled: true })], reportSqlQuery: POSTGRES_SQL });
    savedSqlDialect.mockResolvedValueOnce('postgres');
    const saved = await patch(body());
    expect(saved.status).toBe(200);
    expect(savedSqlDialect).toHaveBeenLastCalledWith(ORG_ID, 'app_db');
    expect(updates[0]).toMatchObject({ sqlQuery: POSTGRES_SQL, reportSqlQuery: POSTGRES_SQL });

    const refused = await patch(body());
    expect(refused.status).toBe(400);
    expect(updates).toHaveLength(1);
  });

  it('checks on the default when the item records no connection', async () => {
    expect((await patch({ checks: [sent(checks[0], { sqlQuery: 'SELECT 2' })] })).status).toBe(200);
    expect(savedSqlDialect).toHaveBeenLastCalledWith(ORG_ID, null);
  });

  it('reads no dialect for an edit that stores no SQL', async () => {
    expect((await patch({ isActive: false })).status).toBe(200);
    expect((await patch({ name: 'Renamed' })).status).toBe(200);
    expect(savedSqlDialect).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/scheduled-queries/[id]: Slack channels the owner is in', () => {
  it('saves an added channel the owner is in, though they are no longer in one already there', async () => {
    const res = await patch({ slackChannels: ['C000', 'C123'] });

    expect(res.status).toBe(200);
    expect(updates[0].slackChannels).toEqual(['C000', 'C123']);
    expect(getSlackClient).toHaveBeenCalledWith(ORG_ID);
    expect(findSlackUserIdByEmail).toHaveBeenCalledWith('test@example.com');
  });

  it('refuses an added channel the owner is not in with 403 naming it, and writes nothing', async () => {
    const res = await patch({ name: 'Renamed', slackChannels: ['C000', 'CPRIVATE'] });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'You can only post to Slack channels you are in (not in: CPRIVATE)' });
    nothingWritten();
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it('keeps a channel already on the schedule without asking Slack, so an edit never stops its posts', async () => {
    const res = await patch({ name: 'Renamed', slackChannels: ['C000'] });

    expect(res.status).toBe(200);
    expect(updates[0]).toMatchObject({ name: 'Renamed', slackChannels: ['C000'] });
    expect(getSlackClient).not.toHaveBeenCalled();
  });

  it.each([
    ['sends no channels', { name: 'Renamed' }],
    ['clears the channels', { name: 'Renamed', slackChannels: [] }],
  ])('does not ask Slack for an edit that %s', async (_what, body) => {
    const res = await patch(body);

    expect(res.status).toBe(200);
    expect(getSlackClient).not.toHaveBeenCalled();
  });

  it("returns 404 for another org's job without asking Slack", async () => {
    job = { ...JOB, orgId: '00000000-0000-0000-0000-0000000000bb' };

    const res = await patch({ slackChannels: ['C123'] });

    expect(res.status).toBe(404);
    expect(getSlackClient).not.toHaveBeenCalled();
    nothingWritten();
  });

  it('answers 502 and writes nothing when Slack cannot be asked', async () => {
    findSlackUserIdByEmail.mockRejectedValue(new Error('Slack API error: ratelimited'));

    const res = await patch({ slackChannels: ['C123'] });

    expect(res.status).toBe(502);
    nothingWritten();
  });

  it('refuses with 409 a channel that was on the schedule when checked but not under the lock, and writes nothing', async () => {
    // Another edit drops C000 while Slack is asked about C123: C000 would come back unchecked.
    findSlackUserIdByEmail.mockImplementation(async () => {
      job = { ...job, slackChannels: [] };
      return 'U1';
    });

    const res = await patch({ slackChannels: ['C000', 'C123'] });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This job changed. Reload and try again.' });
    nothingWritten();
  });
});
