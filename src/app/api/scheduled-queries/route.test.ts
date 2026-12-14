import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * POST /api/scheduled-queries: a body the scheduler cannot use (bad JSON, an
 * unknown key, a wrong type, an unknown zone) is a 400 with a JSON error, never
 * an empty 500; the cron and zone are stored in canonical form and omitted
 * fields get their defaults. The DB is mocked; the clock is fixed so
 * nextRunAt is exact.
 */

const USER_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '00000000-0000-0000-0000-0000000000aa';

const inserted: Record<string, unknown>[] = [];
const quotaUsage = { total: 0, owned: 0 };
const quotaSql: string[] = [];
/** The check rows of each create, as inserted. */
const checkInserts: Record<string, unknown>[][] = [];

vi.mock('@/lib/db', () => {
  const db = {
    insert: () => ({
      values: (row: Record<string, unknown> | Record<string, unknown>[]) => {
        if (Array.isArray(row)) {
          checkInserts.push(row);
          return { returning: async () => row.map((r, i) => ({ id: `check-${i}`, ...r })) };
        }
        inserted.push(row);
        return { returning: async () => [{ id: 'sq-1', ...row }] };
      },
    }),
    execute: async (q: import('drizzle-orm').SQL) => {
      const { PgDialect } = await import('drizzle-orm/pg-core');
      quotaSql.push(new PgDialect().sqlToQuery(q).sql);
      return { rows: [quotaUsage] };
    },
    transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});

vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: USER_ID, email: 'test@example.com' })),
}));
const resolveOrgId = vi.fn(async (_user: { id: string }) => ORG_ID);
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId }));

const recordUserAuditEvent = vi.hoisted(() => vi.fn(async (_user: unknown, _event: unknown) => {}));
vi.mock('@/lib/audit', () => ({ recordUserAuditEvent }));

// The org's default connection when the item is saved; undefined: one that can't be used.
const defaultConnection = vi.hoisted(() => ({ id: 'finance' as string | undefined }));
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', () => ({ defaultConnectionIdForSave: vi.fn(async () => defaultConnection.id) }));

// The dialect of the connection the item's SQL runs on.
const savedSqlDialect = vi.hoisted(() => vi.fn(async (_orgId: string, _id?: string | null): Promise<string> => 'snowflake'));
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()), savedSqlDialect }));

// The org's Slack as the channel gate sees it: the owner's Slack user, and the channels they are in.
const findSlackUserIdByEmail = vi.hoisted(() => vi.fn(async (_email: string): Promise<string | null> => 'U1'));
const listSlackUserChannels = vi.hoisted(() => vi.fn(async (_slackUserId: string) => [{ id: 'C123', name: 'alerts' }]));
const getSlackClient = vi.hoisted(() => vi.fn(async (_orgId: string): Promise<object | null> => ({ findSlackUserIdByEmail, listSlackUserChannels })));
vi.mock('@/lib/slack/credentials', () => ({ getSlackClient }));

const { POST } = await import('./route');

const BASE = {
  name: 'Monthly revenue',
  sqlQuery: 'SELECT 1',
  cronExpression: '0 9 5 * *',
  scheduleLabel: '0 9 5 * *',
  timezone: 'UTC',
  thresholdMetric: 'row_count',
  thresholdOperator: 'gt',
  thresholdValue: 0,
};

function postRaw(body: string) {
  return new NextRequest('http://localhost/api/scheduled-queries', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

function post(body: unknown) {
  return postRaw(JSON.stringify(body));
}

beforeEach(() => {
  inserted.length = 0;
  quotaUsage.total = 0;
  quotaUsage.owned = 0;
  quotaSql.length = 0;
  checkInserts.length = 0;
  defaultConnection.id = 'finance';
  resolveOrgId.mockClear();
  savedSqlDialect.mockClear();
  recordUserAuditEvent.mockClear();
  getSlackClient.mockClear();
  findSlackUserIdByEmail.mockReset().mockResolvedValue('U1');
  listSlackUserChannels.mockReset().mockResolvedValue([{ id: 'C123', name: 'alerts' }]);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-04T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('POST /api/scheduled-queries', () => {
  it.each([{ total: 500, owned: 0 }, { total: 100, owned: 100 }])('refuses exhausted schedule quotas: %j', async (usage) => {
    Object.assign(quotaUsage, usage);
    const res = await POST(post(BASE));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('Schedule limit reached');
    expect(inserted).toHaveLength(0);
    expect(quotaSql[0]).toContain('pg_advisory_xact_lock');
    expect(quotaSql[1]).toContain('WHERE org_id = $');
  });

  it('saves a custom cron with a trailing space', async () => {
    const res = await POST(post({ ...BASE, cronExpression: '0 9 5 * * ' }));

    expect(res.status).toBe(201);
    expect(inserted[0].nextRunAt).toEqual(new Date('2026-09-05T09:00:00Z'));
  });

  it('audits the new schedule and its Slack destination, not its SQL', async () => {
    await POST(post({ ...BASE, slackChannels: ['C123'] }));
    expect(recordUserAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ id: USER_ID }), {
      orgId: ORG_ID,
      action: 'scheduled_query.create',
      target: 'sq-1',
      metadata: { name: 'Monthly revenue', cronExpression: '0 9 5 * *', slackChannels: ['C123'] },
    });
    expect(JSON.stringify(recordUserAuditEvent.mock.calls)).not.toContain('SELECT 1');
  });

  it('stores the cron trimmed', async () => {
    await POST(post({ ...BASE, cronExpression: ' 0  9 5 * * ' }));

    expect(inserted[0].cronExpression).toBe('0 9 5 * *');
  });

  it('returns a JSON 400 for an unknown time zone', async () => {
    const res = await POST(post({ ...BASE, timezone: 'Not/AZone' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown time zone: Not/AZone. Use a zone name such as Europe/London.' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a UTC offset as the time zone', async () => {
    const res = await POST(post({ ...BASE, timezone: '+05:30' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown time zone: +05:30. Use a zone name such as Europe/London.' });
    expect(inserted).toHaveLength(0);
  });

  it('stores the canonical name of the time zone', async () => {
    await POST(post({ ...BASE, timezone: ' europe/london ' }));

    expect(inserted[0].timezone).toBe('Europe/London');
  });

  it('computes the next run in a zone given in lower case', async () => {
    await POST(post({ ...BASE, cronExpression: '0 9 * * *', timezone: 'america/new_york' }));

    // 09:00 in New York (EDT, UTC-4).
    expect(inserted[0].nextRunAt).toEqual(new Date('2026-09-04T13:00:00Z'));
  });

  it('stores a numeric threshold value as its decimal string', async () => {
    const res = await POST(post({ ...BASE, thresholdValue: 10.5 }));

    expect(res.status).toBe(201);
    expect(inserted[0].thresholdValue).toBe('10.5');
  });

  it('fills in the defaults for omitted optional fields', async () => {
    await POST(post(BASE));

    expect(inserted[0]).toEqual({
      ...BASE,
      thresholdValue: '0',
      orgId: ORG_ID,
      userId: USER_ID,
      isActive: true,
      description: null,
      thresholdEnabled: false,
      thresholdColumn: null,
      alertMessage: null,
      notifyEmail: false,
      slackChannels: [],
      slackMentionUserIds: [],
      slackNotifyAlways: false,
      slackNotifyOnThreshold: false,
      slackThreadingEnabled: true,
      slackIncludeData: true,
      slackAttachCsv: false,
      analysisInstructions: null,
      reportSqlQuery: null,
      connectionId: 'finance',
      nextRunAt: new Date('2026-09-05T09:00:00Z'),
      lastRunAt: null,
    });
  });

  it('saves a flat body as one check, Check 1, that the job mirrors', async () => {
    const res = await POST(post(BASE));

    expect(res.status).toBe(201);
    expect(checkInserts).toEqual([[{
      label: 'Check 1',
      position: 0,
      scheduledQueryId: 'sq-1',
      orgId: ORG_ID,
      sqlQuery: 'SELECT 1',
      thresholdEnabled: false,
      thresholdMetric: 'row_count',
      thresholdColumn: null,
      thresholdOperator: 'gt',
      thresholdValue: '0',
      alertMessage: null,
      cronExpression: '0 9 5 * *',
      scheduleLabel: '0 9 5 * *',
      timezone: 'UTC',
      nextRunAt: new Date('2026-09-05T09:00:00Z'),
    }]]);
    expect((await res.json()).checks).toHaveLength(1);
  });

  it('creates a job and its checks from a body with checks; the job mirrors check #1', async () => {
    const check = {
      label: 'Paid',
      sqlQuery: 'SELECT 2',
      thresholdMetric: 'row_count',
      thresholdOperator: 'gt',
      thresholdValue: 5,
      cronExpression: '0 9 * * *',
      scheduleLabel: 'Daily',
    };
    const res = await POST(post({ name: 'Senders', checks: [check, { ...check, label: 'Free', sqlQuery: 'SELECT 3', cronExpression: '0 10 * * *' }] }));

    expect(res.status).toBe(201);
    expect(checkInserts[0]).toEqual([
      expect.objectContaining({ label: 'Paid', position: 0, sqlQuery: 'SELECT 2', thresholdValue: '5', nextRunAt: new Date('2026-09-04T09:00:00Z'), scheduledQueryId: 'sq-1' }),
      expect.objectContaining({ label: 'Free', position: 1, sqlQuery: 'SELECT 3', nextRunAt: new Date('2026-09-04T10:00:00Z'), scheduledQueryId: 'sq-1' }),
    ]);
    expect(checkInserts[0][0]).not.toHaveProperty('id');
    expect(inserted[0]).toMatchObject({
      name: 'Senders',
      sqlQuery: 'SELECT 2',
      cronExpression: '0 9 * * *',
      scheduleLabel: 'Daily',
      timezone: 'UTC',
      thresholdValue: '5',
      nextRunAt: new Date('2026-09-04T09:00:00Z'),
      lastRunAt: null,
      isActive: true,
    });
    expect((await res.json()).checks.map((c: { label: string }) => c.label)).toEqual(['Paid', 'Free']);
  });

  it('refuses a body with no checks, or a check with an id, and saves nothing', async () => {
    const noChecks = await POST(post({ name: 'Senders', checks: [] }));
    expect(noChecks.status).toBe(400);
    expect(await noChecks.json()).toEqual({ error: 'A job needs at least one check' });

    const withId = await POST(post({ name: 'S', checks: [{ id: '11111111-1111-4111-8111-111111111111', label: 'A', sqlQuery: 'SELECT 1', thresholdMetric: 'row_count', thresholdOperator: 'gt', thresholdValue: 0, cronExpression: '0 9 * * *', scheduleLabel: 'Daily' }] }));
    expect(withId.status).toBe(400);
    expect(inserted).toHaveLength(0);
    expect(checkInserts).toHaveLength(0);
  });

  it('refuses a report query on a check without a threshold, and trims a blank one to none', async () => {
    const refused = await POST(post({ ...BASE, reportSqlQuery: 'SELECT 9' }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'A job with a report query needs a threshold on every check (check: Check 1)' });

    const blank = await POST(post({ ...BASE, reportSqlQuery: '   ' }));
    expect(blank.status).toBe(201);
    expect(inserted[0].reportSqlQuery).toBeNull();
  });

  it("records the default connection's id, so its SQL keeps running there when the default moves", async () => {
    await POST(post(BASE));
    expect(inserted[0].connectionId).toBe('finance');
  });

  it("records no connection when the default can't be used: it runs on the default, as before", async () => {
    defaultConnection.id = undefined;
    const res = await POST(post(BASE));
    expect(res.status).toBe(201);
    expect(inserted[0]).not.toHaveProperty('connectionId');
  });

  it('refuses a body that names a connection: the default is recorded, never a posted one', async () => {
    const res = await POST(post({ ...BASE, connectionId: 'other' }));
    expect(res.status).toBe(400);
    expect(inserted).toHaveLength(0);
  });

  it('resolves the org of the authenticated user', async () => {
    await POST(post(BASE));

    expect(resolveOrgId).toHaveBeenCalledWith({ id: USER_ID, email: 'test@example.com' });
  });

  it.each([
    ['no name', { name: undefined }, 'Name is required'],
    ['no threshold metric', { thresholdMetric: undefined }, 'Threshold metric is required'],
    ['a numeric SQL query', { sqlQuery: 42 }, 'SQL query must be text'],
    ['a numeric threshold column', { thresholdColumn: 5 }, 'Threshold column must be text or null'],
    ['a string notifyEmail', { notifyEmail: 'yes' }, 'notifyEmail must be true or false'],
    ['a string slackChannels', { slackChannels: 'C123' }, 'slackChannels must be a list of IDs'],
    ['a numeric slackIncludeData', { slackIncludeData: 1 }, 'slackIncludeData must be true or false'],
  ])('refuses a body with %s', async (_case, fields, error) => {
    const res = await POST(post({ ...BASE, ...fields }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(inserted).toHaveLength(0);
  });

  it.each([
    ['isActive', false],
    ['userId', '55555555-5555-4555-8555-555555555555'],
    ['nextRunAt', '2020-01-01T00:00:00Z'],
  ])('refuses a body that sets %s', async (key, value) => {
    const res = await POST(post({ ...BASE, [key]: value }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Field cannot be set: ${key}` });
    expect(inserted).toHaveLength(0);
  });

  it('refuses a body that is not an object', async () => {
    const res = await POST(post([BASE]));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Body must be a JSON object' });
    expect(inserted).toHaveLength(0);
  });

  it('refuses a body that is not JSON', async () => {
    const res = await POST(postRaw('{name:'));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Body must be JSON' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a blank threshold value', async () => {
    // parseFloat('') is NaN, which JSON.stringify sends as null.
    const res = await POST(post({ ...BASE, thresholdValue: null }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Threshold value must be a number' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a threshold value too large for the column', async () => {
    const res = await POST(post({ ...BASE, thresholdValue: 1e15 }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Threshold value must be a number' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a non-string cron', async () => {
    const res = await POST(post({ ...BASE, cronExpression: 5 }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid cron expression' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a cron whose day never occurs', async () => {
    const res = await POST(post({ ...BASE, cronExpression: '0 0 31 2 *' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid cron expression' });
    expect(inserted).toHaveLength(0);
  });

  it.each([' 42 ', '1e3'])('stores decimal threshold string %j as sent', async (value) => {
    const res = await POST(post({ ...BASE, thresholdValue: value }));

    expect(res.status).toBe(201);
    expect(inserted[0].thresholdValue).toBe(value);
  });

  it('returns a JSON 400 for a hex threshold string', async () => {
    const res = await POST(post({ ...BASE, thresholdValue: '0x10' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Threshold value must be a number' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a threshold metric the scheduler does not evaluate', async () => {
    const res = await POST(post({ ...BASE, thresholdMetric: 'max' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown threshold metric' });
    expect(inserted).toHaveLength(0);
  });

  it('returns a JSON 400 for a threshold operator the scheduler does not evaluate', async () => {
    const res = await POST(post({ ...BASE, thresholdOperator: '>' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown threshold operator' });
    expect(inserted).toHaveLength(0);
  });
});

describe('POST /api/scheduled-queries: SQL the scheduler would refuse', () => {
  // Postgres's ->> reads a jsonb field as text; on Snowflake ->> chains statements, which its guard refuses.
  const POSTGRES_SQL = "SELECT payload->>'id' AS id FROM t";
  const REPORT = { thresholdEnabled: true, reportSqlQuery: 'SELECT * FROM t' };

  it.each([
    ['a write', { sqlQuery: 'DELETE FROM t' }, 'Only SELECT queries are allowed'],
    ['two statements', { sqlQuery: 'SELECT 1; DROP TABLE t' }, 'Only SELECT queries are allowed'],
    ['a write as the report query', { ...REPORT, reportSqlQuery: 'UPDATE t SET x = 1' }, 'Only SELECT queries are allowed in the report query'],
  ])('refuses %s with a 400 and saves nothing', async (_case, fields, error) => {
    const res = await POST(post({ ...BASE, ...fields }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(inserted).toHaveLength(0);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  });

  it("checks by the dialect of the connection it is saved on: valid Postgres saves there, and is refused on Snowflake", async () => {
    savedSqlDialect.mockResolvedValueOnce('postgres');
    const saved = await POST(post({ ...BASE, sqlQuery: POSTGRES_SQL, ...REPORT, reportSqlQuery: POSTGRES_SQL }));
    expect(saved.status).toBe(201);
    expect(savedSqlDialect).toHaveBeenLastCalledWith(ORG_ID, 'finance');
    expect(inserted[0]).toMatchObject({ sqlQuery: POSTGRES_SQL, reportSqlQuery: POSTGRES_SQL });

    const refused = await POST(post({ ...BASE, sqlQuery: POSTGRES_SQL }));
    expect(refused.status).toBe(400);
    expect(inserted).toHaveLength(1);
  });

  it('checks on the default when no connection is recorded', async () => {
    defaultConnection.id = undefined;
    expect((await POST(post(BASE))).status).toBe(201);
    expect(savedSqlDialect).toHaveBeenLastCalledWith(ORG_ID, undefined);
  });

  // Before checks this saved with the report query dropped; now the report rule refuses it, whatever its SQL.
  it('refuses a report query with no threshold by the report rule, not by its SQL', async () => {
    const res = await POST(post({ ...BASE, reportSqlQuery: 'DELETE FROM t' }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'A job with a report query needs a threshold on every check (check: Check 1)' });
    expect(inserted).toHaveLength(0);
  });
});

describe('POST /api/scheduled-queries: Slack channels the owner is in', () => {
  const nothingSaved = () => {
    expect(inserted).toHaveLength(0);
    expect(checkInserts).toHaveLength(0);
    expect(recordUserAuditEvent).not.toHaveBeenCalled();
  };

  it("saves channels the owner is in, asking the owner's org's Slack by the owner's email", async () => {
    const res = await POST(post({ ...BASE, slackChannels: ['C123'] }));

    expect(res.status).toBe(201);
    expect(inserted[0].slackChannels).toEqual(['C123']);
    expect(getSlackClient).toHaveBeenCalledWith(ORG_ID);
    expect(findSlackUserIdByEmail).toHaveBeenCalledWith('test@example.com');
    expect(listSlackUserChannels).toHaveBeenCalledWith('U1');
  });

  it('refuses a channel the owner is not in with 403 naming it, and saves nothing', async () => {
    const res = await POST(post({ ...BASE, slackChannels: ['C123', 'CPRIVATE'] }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'You can only post to Slack channels you are in (not in: CPRIVATE)' });
    nothingSaved();
  });

  it("refuses a user id, which chat.postMessage would take as a DM from the bot", async () => {
    const res = await POST(post({ ...BASE, slackChannels: ['U0OTHER'] }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'You can only post to Slack channels you are in (not in: U0OTHER)' });
    nothingSaved();
  });

  it("refuses an owner whose email has no Slack account with 403 naming the email, and saves nothing", async () => {
    findSlackUserIdByEmail.mockResolvedValue(null);

    const res = await POST(post({ ...BASE, slackChannels: ['C123'] }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "No Slack account uses test@example.com, so you can't post to Slack" });
    expect(listSlackUserChannels).not.toHaveBeenCalled();
    nothingSaved();
  });

  it.each([
    ['the sender lookup', () => findSlackUserIdByEmail.mockRejectedValue(new Error('Slack API error: ratelimited'))],
    ['the channel list', () => listSlackUserChannels.mockRejectedValue(new Error('Slack API error: missing_scope'))],
  ])('answers 502 and saves nothing when Slack fails %s', async (_what, fail) => {
    fail();

    const res = await POST(post({ ...BASE, slackChannels: ['C123'] }));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Could not check the Slack channels' });
    nothingSaved();
  });

  it('answers 503 for channels in an org without Slack, and saves nothing', async () => {
    getSlackClient.mockResolvedValueOnce(null);

    const res = await POST(post({ ...BASE, slackChannels: ['C123'] }));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Slack not configured' });
    nothingSaved();
  });

  it('does not ask Slack for a schedule with no channels', async () => {
    const res = await POST(post(BASE));

    expect(res.status).toBe(201);
    expect(getSlackClient).not.toHaveBeenCalled();
  });

  it("refuses a body that doesn't parse with its own 400, without asking Slack", async () => {
    const res = await POST(post({ ...BASE, timezone: 'Mars/Olympus', slackChannels: ['CPRIVATE'] }));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Unknown time zone/);
    expect(getSlackClient).not.toHaveBeenCalled();
  });
});
