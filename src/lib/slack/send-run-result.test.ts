import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SINGLE_ORG_ID } from '@/lib/db/schema';

/**
 * The recovery path (sendPendingSlackNotifications) posts a run after the
 * fact, possibly after the item was edited: the summary prompt and the
 * Threshold Alert line must use the check and rule stored on the run. The DB,
 * LLM and Slack are stubbed.
 */

const pending = vi.hoisted(() => ({ rows: [] as unknown[] }));
const prompts = vi.hoisted(() => [] as string[]);
const posted = vi.hoisted(() => [] as { blocks?: object[]; orgId?: string }[]);
// Raw statements run (the claim and its reset), counted to see what a tick claims.
const executed = vi.hoisted(() => ({ count: 0, statements: [] as string[], queries: [] as SQL[] }));
// The schedule owner's profile, their notices of the last 24 hours, and the notices inserted.
// recentNotices may answer per the lookup's `where` condition.
const owner = vi.hoisted(() => ({ rows: [{ email: 'owner@acme.com' }] as unknown[], recentNotices: [] as unknown[] | ((where: unknown) => unknown[]) }));
// The bound values of a drizzle condition, e.g. the notice type a lookup matches on.
const paramsOf = (cond: unknown): unknown[] =>
  ((cond as { queryChunks?: unknown[] })?.queryChunks ?? []).flatMap((c) =>
    c && typeof c === 'object' && 'queryChunks' in c ? paramsOf(c) : c?.constructor?.name === 'Param' ? [(c as { value: unknown }).value] : []);
const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock('@/lib/db', () => {
  const chain = (rows: (where?: unknown) => unknown[], where?: unknown): object =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then'
        ? (resolve: (v: unknown) => void) => resolve(rows(where))
        : (...args: unknown[]) => chain(rows, prop === 'where' ? args[0] : where)),
    });
  return {
    db: {
      // The owner lookup selects an email, the notice lookup an id; the sweep everything else.
      select: (fields?: Record<string, unknown>) =>
        chain((where) => (fields && 'email' in fields ? owner.rows
          : fields && 'id' in fields ? (typeof owner.recentNotices === 'function' ? owner.recentNotices(where) : owner.recentNotices)
          : pending.rows)),
      update: () => chain(() => []),
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          inserted.push(v);
          return chain(() => [{ id: 'notif-1' }]);
        },
      }),
      execute: async (statement: { queryChunks?: { value?: string[] }[] }) => {
        executed.count++;
        executed.statements.push((statement.queryChunks ?? []).flatMap((c) => c.value ?? []).join('?'));
        executed.queries.push(statement as unknown as SQL);
        return { rowCount: 1 };
      },
    },
  };
});
const emailNotifications = vi.hoisted(() => vi.fn(async (_orgId: string, _ids: string[]) => {}));
vi.mock('@/lib/notifications/email', () => ({ emailNotifications }));
const llmConfig = vi.hoisted(() => {
  class LlmNotConfiguredError extends Error {}
  return { LlmNotConfiguredError, get: vi.fn(async (_orgId: string): Promise<unknown> => ({ fastModel: 'fast', judgeModel: 'judge' })) };
});
vi.mock('@/lib/agent/provider-config', () => ({
  LlmNotConfiguredError: llmConfig.LlmNotConfiguredError,
  getLlmProviderConfig: (orgId: string) => llmConfig.get(orgId),
  buildAnthropicClient: async () => ({
    messages: {
      create: async ({ messages }: { messages: { content: string }[] }) => {
        prompts.push(messages[0].content);
        return { model: 'fast', usage: {}, content: [{ type: 'text', text: 'Summary.' }] };
      },
    },
  }),
  resolveModelId: (m: string) => m,
  thinkingOffFor: () => ({}),
}));
vi.mock('@/lib/db/usage-recorder', () => ({ recordClaudeCall: async () => {} }));
// Under budget unless a test says otherwise (src/lib/agent/org-run-limits.ts).
const checkOrgRunLimits = vi.hoisted(() => vi.fn(async (_orgId: string, _which?: string[]): Promise<unknown> => null));
vi.mock('@/lib/agent/org-run-limits', () => ({ checkOrgRunLimits }));
const OTHER_ORG = '00000000-0000-0000-0000-0000000000b2';
const NO_SLACK_ORG = '00000000-0000-0000-0000-0000000000c3';
// The owner's Slack account and the channels it is in, as the org's bot sees them.
const membership = vi.hoisted(() => ({
  findUser: vi.fn(async (_email: string): Promise<string | null> => 'U-OWNER'),
  listChannels: vi.fn(async (_slackUserId: string): Promise<{ id: string; name: string }[]> => [{ id: 'C1', name: 'deals' }]),
}));
// Each org's own Slack app, its posts recorded under its id; an org without one has none.
const getSlackClient = vi.hoisted(() =>
  vi.fn(async (orgId: string) => {
    if (orgId === '00000000-0000-0000-0000-0000000000c3') return null;
    return {
      postMessage: async (msg: { blocks?: object[] }) => {
        posted.push({ ...msg, orgId });
        return { ts: '1700000000.000100' };
      },
      uploadFile: async () => {},
      findSlackUserIdByEmail: membership.findUser,
      listSlackUserChannels: membership.listChannels,
    };
  }),
);
const hasSlack = vi.hoisted(() => vi.fn());
vi.mock('./credentials', () => ({ getSlackClient, hasSlack }));
// Every org is active unless a test says otherwise (src/lib/orgs/status.ts).
const isOrgActive = vi.hoisted(() => vi.fn(async (_orgId: string) => true));
vi.mock('@/lib/orgs/status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/status')>()),
  isOrgActive,
}));

const checks = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, count: 0 }));
vi.mock('@/lib/scheduler/claim-check', () => ({
  countLiveChecks: async (jobs: { id: string }[]) => new Map(jobs.map(({ id }) => [id, checks.count])),
  loadCheckForRun: async (_job: unknown, checkId: string | null) => (checkId ? checks.row : null),
}));

const { clearOwnerChannelsCache, LLM_BUDGET_NOTE, LLM_MONTHLY_BUDGET_NOTE, LLM_NOT_CONFIGURED_NOTE, REPORT_SKIPPED_NOTE, SLACK_CHANNEL_SKIPPED_NOTIFICATION_TYPE, SLACK_CHANNEL_UNCHECKED_NOTIFICATION_TYPE, sendPendingSlackNotifications, sendRunToSlack } = await import('./send-run-result');
const { createSlackClient } = await import('./client');
const { REPORT_SKIPPED_PREFIX } = await import('@/lib/scheduler/report-mode');
const { SlackApiError } = await import('./client');
const { CHECK_RESULT_TRUNCATED_NOTE, RESULT_TRUNCATED_NOTE } = await import('@/lib/scheduler/truncated-run');

const ITEM = {
  id: 'sq-1',
  orgId: SINGLE_ORG_ID,
  userId: 'u-1',
  name: 'Enterprise changes',
  sqlQuery: 'SELECT deal FROM changes_v2',
  slackChannels: ['C1'],
  slackMentionUserIds: [],
  slackNotifyAlways: false,
  slackNotifyOnThreshold: true,
  slackIncludeData: true,
  slackAttachCsv: false,
  slackThreadingEnabled: true,
  timezone: 'UTC',
  analysisInstructions: null,
  thresholdEnabled: true,
  reportSqlQuery: 'SELECT deal, arr FROM waterfall',
  // Edited after the run below.
  thresholdMetric: 'row_count',
  thresholdColumn: null,
  thresholdOperator: 'gte',
  thresholdValue: '100.000000',
};

const REPORT_RUN = {
  id: 'run-1',
  status: 'completed',
  resultSnapshot: [{ deal: 'Acme', arr: 1200 }],
  resultColumns: ['deal', 'arr'],
  resultRowCount: 1,
  reportSql: 'SELECT deal, arr FROM waterfall',
  checkSql: 'SELECT deal FROM changes',
  checkResultSnapshot: [{ deal: 'Acme' }, { deal: 'Globex' }],
  checkResultColumns: ['deal'],
  checkResultRowCount: 2,
  thresholdMetric: 'row_count',
  thresholdColumn: null,
  thresholdOperator: 'gt',
  thresholdValue: '0.000000',
  thresholdTriggered: true,
  thresholdActualValue: '2.000000',
  slackThreadTs: null,
};

beforeEach(() => {
  // The deployment's token: no org's post may go through it.
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-deployment');
  getSlackClient.mockClear();
  hasSlack.mockReset().mockImplementation(async (orgId: string) => (await getSlackClient(orgId)) !== null);
  prompts.length = 0;
  posted.length = 0;
  pending.rows = [];
  executed.count = 0;
  executed.statements = [];
  executed.queries = [];
  owner.rows = [{ email: 'owner@acme.com' }];
  owner.recentNotices = [];
  inserted.length = 0;
  emailNotifications.mockClear();
  membership.findUser.mockReset().mockResolvedValue('U-OWNER');
  membership.listChannels.mockReset().mockResolvedValue([{ id: 'C1', name: 'deals' }]);
  clearOwnerChannelsCache();
  checks.row = null;
  checks.count = 0;
  checkOrgRunLimits.mockReset().mockResolvedValue(null);
  isOrgActive.mockReset().mockResolvedValue(true);
  llmConfig.get.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('sendPendingSlackNotifications', () => {
  it("summarises a late report post with the run's rule, not the edited item's", async () => {
    pending.rows = [{ run: REPORT_RUN, sq: ITEM }];

    await sendPendingSlackNotifications();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Check: "Enterprise changes" — row_count = 2 > 0.000000\n');
    expect(prompts[0]).not.toContain('100.000000');
  });

  it("summarises a late report post with the run's check SQL, not the edited item's", async () => {
    pending.rows = [{ run: REPORT_RUN, sq: ITEM }];

    await sendPendingSlackNotifications();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('\nCheck SQL: SELECT deal FROM changes\n');
    expect(prompts[0]).not.toContain('changes_v2');
  });

  it("uses the item's rule for a report run stored before the rule was", async () => {
    pending.rows = [
      {
        run: { ...REPORT_RUN, checkSql: null, thresholdMetric: null, thresholdColumn: null, thresholdOperator: null, thresholdValue: null },
        sq: ITEM,
      },
    ];

    await sendPendingSlackNotifications();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Check: "Enterprise changes" — row_count = 2 >= 100.000000\nCheck rows');
  });

  it('a check-2 run posts with the check\'s name and SQL', async () => {
    checks.count = 2;
    checks.row = { id: 'chk-2', label: 'Churn', sqlQuery: 'SELECT deal FROM churn_v1', thresholdEnabled: true, thresholdMetric: 'row_count', thresholdColumn: null, thresholdOperator: 'gt', thresholdValue: '0.000000', alertMessage: null, cronExpression: '0 9 * * *', scheduleLabel: null, timezone: 'UTC' };
    pending.rows = [{ run: { ...REPORT_RUN, reportSql: null, checkSql: null, checkId: 'chk-2' }, sq: { ...ITEM, reportSqlQuery: null } }];

    await sendPendingSlackNotifications();

    expect(posted).toHaveLength(1);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain('Enterprise changes · Churn');
    expect(prompts[0]).toContain('SELECT deal FROM churn_v1');
    expect(prompts[0]).not.toContain('changes_v2');
  });

  it("sends another org's pending run when one org's Slack setup can't be read", async () => {
    const BROKEN_ORG = '00000000-0000-0000-0000-0000000000d4';
    pending.rows = [
      { run: REPORT_RUN, sq: { ...ITEM, orgId: BROKEN_ORG } },
      { run: { ...REPORT_RUN, id: 'run-2' }, sq: { ...ITEM, orgId: OTHER_ORG } },
    ];
    const defaultHasSlack = hasSlack.getMockImplementation()!;
    hasSlack.mockImplementation(async (orgId: string) => (orgId === BROKEN_ORG ? Promise.reject(new Error('decrypt failed')) : defaultHasSlack(orgId)));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await sendPendingSlackNotifications();

    expect(posted.map((p) => p.orgId)).toEqual([OTHER_ORG]);
    expect(error).toHaveBeenCalledWith('[slack] could not read the Slack setup of org', BROKEN_ORG, expect.any(Error));
    expect(error).not.toHaveBeenCalledWith('[slack] sendPendingSlackNotifications error:', expect.anything());
    error.mockRestore();
  });

  it("reads each org's Slack setup once a tick, however many of its runs are pending", async () => {
    const BROKEN_ORG = '00000000-0000-0000-0000-0000000000d4';
    pending.rows = ['run-1', 'run-2', 'run-3'].map((id) => ({ run: { ...REPORT_RUN, id }, sq: { ...ITEM, orgId: BROKEN_ORG } }));
    hasSlack.mockRejectedValue(new Error('decrypt failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await sendPendingSlackNotifications();

    expect(hasSlack).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.filter(([m]) => m === '[slack] could not read the Slack setup of org')).toHaveLength(1);
    expect(posted).toEqual([]);
    error.mockRestore();
  });

  it("never claims a run it won't post, so no failed reset can strand it as 'pending'", async () => {
    const BROKEN_ORG = '00000000-0000-0000-0000-0000000000d4';
    pending.rows = [
      { run: REPORT_RUN, sq: { ...ITEM, orgId: BROKEN_ORG } },
      { run: { ...REPORT_RUN, id: 'run-2' }, sq: { ...ITEM, orgId: NO_SLACK_ORG } },
    ];
    const defaultHasSlack = hasSlack.getMockImplementation()!;
    hasSlack.mockImplementation(async (orgId: string) => (orgId === BROKEN_ORG ? Promise.reject(new Error('decrypt failed')) : defaultHasSlack(orgId)));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await sendPendingSlackNotifications();

    expect(executed.count).toBe(0);
    expect(posted).toEqual([]);
    error.mockRestore();
  });

  const PLAIN_ITEM = { ...ITEM, reportSqlQuery: null };
  const PLAIN_RUN = {
    ...REPORT_RUN,
    resultSnapshot: REPORT_RUN.checkResultSnapshot,
    resultColumns: ['deal'],
    resultRowCount: 2,
    reportSql: null,
    checkSql: null,
    checkResultSnapshot: null,
    checkResultColumns: null,
    checkResultRowCount: null,
  };
  const alertLine = () => JSON.stringify(posted[0].blocks).match(/Threshold Alert\*: [^"]*/)?.[0];

  it("posts a late plain threshold alert with the run's rule, not the edited item's", async () => {
    pending.rows = [{ run: PLAIN_RUN, sq: PLAIN_ITEM }];

    await sendPendingSlackNotifications();

    expect(posted).toHaveLength(1);
    expect(alertLine()).toBe('Threshold Alert*: row_count = 2 > 0.000000');
  });

  it("posts a late plain threshold alert with the item's rule for a run stored before the rule was", async () => {
    pending.rows = [
      { run: { ...PLAIN_RUN, thresholdMetric: null, thresholdColumn: null, thresholdOperator: null, thresholdValue: null }, sq: PLAIN_ITEM },
    ];

    await sendPendingSlackNotifications();

    expect(posted).toHaveLength(1);
    expect(alertLine()).toBe('Threshold Alert*: row_count = 2 >= 100.000000');
  });

  // A report item's run whose report query was skipped over the org's warehouse
  // limits, as execute-scheduled-query stores it: completed, the check's rows, no
  // report SQL, the skip in its error.
  const SKIPPED_RUN = { ...PLAIN_RUN, error: `${REPORT_SKIPPED_PREFIX}Your organization has run 1,000 warehouse queries in the last hour.` };

  it("posts a late alert whose report was skipped over a warehouse limit, with the check's rows and a note", async () => {
    pending.rows = [{ run: SKIPPED_RUN, sq: ITEM }];

    await sendPendingSlackNotifications();

    expect(posted).toHaveLength(1);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain(REPORT_SKIPPED_NOTE);
    expect(blocks).toContain('Globex');
    expect(alertLine()).toBe('Threshold Alert*: row_count = 2 > 0.000000');
  });

  // A run cut at SAVED_SQL_MAX_ROWS keeps the note in its error (execute-scheduled-query), after a skipped report's.
  it("posts a late run cut at the row cap with the note it stored, after a skipped report's", async () => {
    pending.rows = [{ run: { ...SKIPPED_RUN, error: `${SKIPPED_RUN.error} ${RESULT_TRUNCATED_NOTE}` }, sq: ITEM }];

    await sendPendingSlackNotifications();

    expect(posted).toHaveLength(1);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain(REPORT_SKIPPED_NOTE);
    expect(blocks).toContain(`_${RESULT_TRUNCATED_NOTE}_`);
    expect(blocks).not.toContain(CHECK_RESULT_TRUNCATED_NOTE);
  });

  it("posts a late report run whose check and report were both cut at the row cap with both notes, the check's first", async () => {
    pending.rows = [{ run: { ...REPORT_RUN, error: `${CHECK_RESULT_TRUNCATED_NOTE} ${RESULT_TRUNCATED_NOTE}` }, sq: ITEM }];

    await sendPendingSlackNotifications();

    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks.indexOf(CHECK_RESULT_TRUNCATED_NOTE)).toBeGreaterThan(-1);
    expect(blocks.indexOf(`_${RESULT_TRUNCATED_NOTE}_`)).toBeGreaterThan(blocks.indexOf(CHECK_RESULT_TRUNCATED_NOTE));
  });

  // A late post reads the cut from the stored notes (storedTruncation): the check's and the report's counts
  // are more than the cap, not the rows the run kept.
  it('tells the summary a late report run cut at the row cap has more than 100,000 rows, in its check and its report', async () => {
    pending.rows = [{
      run: { ...REPORT_RUN, resultRowCount: 100_000, checkResultRowCount: 100_000, thresholdActualValue: '100000.000000', error: `${CHECK_RESULT_TRUNCATED_NOTE} ${RESULT_TRUNCATED_NOTE}` },
      sq: ITEM,
    }];

    await sendPendingSlackNotifications();

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('\nRow count: more than 100,000 (the result was cut at its first 100,000 rows:');
    expect(prompts[0]).toContain('Check: "Enterprise changes" — row_count = more than 100,000 > 0.000000\n');
    expect(prompts[0]).toContain('Check rows (first 2 of more than 100,000 rows;');
    expect(prompts[0]).not.toContain('100000');
  });

  it("still drops a report item's run that has neither report rows nor a skipped report", async () => {
    pending.rows = [{ run: { ...PLAIN_RUN, error: null }, sq: ITEM }];
    await sendPendingSlackNotifications();
    expect(executed.count).toBe(0);
    expect(posted).toEqual([]);
  });
});

describe('sendRunToSlack', () => {
  const run = { ...REPORT_RUN, reportSql: null, checkSql: null, checkResultSnapshot: null, checkResultColumns: null, checkResultRowCount: null };
  const params = { thresholdTriggered: true, thresholdActualValue: 2 };

  it("posts through the schedule's org's own Slack app", async () => {
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);
    expect(getSlackClient).toHaveBeenCalledWith(OTHER_ORG);
    expect(posted.map((p) => p.orgId)).toEqual([OTHER_ORG]);
  });

  it("never posts an org's schedule without its own Slack, whatever the deployment has", async () => {
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: NO_SLACK_ORG }, run, params);
    expect(getSlackClient).toHaveBeenCalledWith(NO_SLACK_ORG);
    expect(posted).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it('claims, summarises and posts nothing for an org suspended while its query ran', async () => {
    isOrgActive.mockImplementation(async (orgId) => orgId !== OTHER_ORG);

    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);

    expect(executed.count).toBe(0);
    expect(llmConfig.get).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
    expect(posted).toEqual([]);
    expect(isOrgActive).toHaveBeenCalledWith(OTHER_ORG);
  });

  it("never posts a report item's check rows as a plain alert (its report query didn't run)", async () => {
    await sendRunToSlack({ ...ITEM, orgId: OTHER_ORG }, run, params);
    expect(posted).toEqual([]);
    expect(prompts).toEqual([]);
  });

  it("posts a report item's alert whose report was skipped over a warehouse limit, with the check's rows and a note", async () => {
    const checkRows = { resultSnapshot: [{ deal: 'Acme' }, { deal: 'Globex' }], resultColumns: ['deal'], resultRowCount: 2 };
    await sendRunToSlack({ ...ITEM, orgId: OTHER_ORG }, { ...run, ...checkRows, reportSkipped: true }, params);

    expect(posted.map((p) => p.orgId)).toEqual([OTHER_ORG]);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain(REPORT_SKIPPED_NOTE);
    expect(blocks).toContain('Globex');
    expect(blocks).toContain('Threshold Alert');
  });

  it("posts a report item's run that has its report rows", async () => {
    await sendRunToSlack({ ...ITEM, orgId: OTHER_ORG }, REPORT_RUN, params);
    expect(posted.map((p) => p.orgId)).toEqual([OTHER_ORG]);
  });

  // Over the org's daily LLM budget the alert still goes out; only the LLM
  // summary is left out, for the fallback and a note saying why.
  it('posts the alert with the fallback summary and a note, calling no LLM, once the org is over its LLM budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    checkOrgRunLimits.mockResolvedValue({ refused: 'dailyLlmTokens', message: 'Budget used.' });

    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);

    expect(checkOrgRunLimits).toHaveBeenCalledWith(OTHER_ORG, ['dailyLlmTokens', 'monthlyLlmTokens']);
    expect(prompts).toEqual([]);
    expect(posted).toHaveLength(1);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain('Query \\"Enterprise changes\\" completed with 1 row.');
    expect(blocks).toContain(LLM_BUDGET_NOTE);
    expect(blocks).toContain('Threshold Alert');
    expect(warn).toHaveBeenCalledWith(`[slack] AI summary skipped for run run-1: org ${OTHER_ORG} reached its dailyLlmTokens limit`);
    warn.mockRestore();
  });

  it('says the monthly budget is what is used up, when it is', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    checkOrgRunLimits.mockResolvedValue({ refused: 'monthlyLlmTokens', message: 'Monthly budget used.' });

    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);

    expect(prompts).toEqual([]);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain(LLM_MONTHLY_BUDGET_NOTE);
    expect(blocks).not.toContain(LLM_BUDGET_NOTE);
    expect(warn).toHaveBeenCalledWith(`[slack] AI summary skipped for run run-1: org ${OTHER_ORG} reached its monthlyLlmTokens limit`);
    warn.mockRestore();
  });

  // An org with no LLM set up still gets its alert, with the fallback summary.
  it('posts the alert with the fallback summary and a note pointing at Settings when the org has no LLM set up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    llmConfig.get.mockRejectedValueOnce(new llmConfig.LlmNotConfiguredError('No LLM is set up for this organization.'));

    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);

    expect(prompts).toEqual([]);
    expect(posted).toHaveLength(1);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain('Query \\"Enterprise changes\\" completed with 1 row.');
    expect(blocks).toContain(LLM_NOT_CONFIGURED_NOTE);
    expect(LLM_NOT_CONFIGURED_NOTE).toContain('Settings → Admin → LLM');
    expect(warn).toHaveBeenCalledWith(`[slack] AI summary skipped for run run-1: org ${OTHER_ORG} has no LLM set up`);
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it("summarises the deployment org's run with its LLM as before, with no note", async () => {
    llmConfig.get.mockClear();
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: SINGLE_ORG_ID }, run, params);
    expect(llmConfig.get).toHaveBeenCalledWith(SINGLE_ORG_ID);
    expect(prompts).toHaveLength(1);
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain('Summary.');
    expect(blocks).not.toContain(LLM_NOT_CONFIGURED_NOTE);
    expect(blocks).not.toContain(LLM_BUDGET_NOTE);
  });

  it('summarises with the LLM, with no note, under the budget', async () => {
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);
    expect(prompts).toHaveLength(1);
    expect(JSON.stringify(posted[0].blocks)).not.toContain(LLM_BUDGET_NOTE);
  });

  it('says a result cut at the row cap was cut, under the summary and on the CSV, which names no row count as the whole', async () => {
    const allRows = Array.from({ length: 10_001 }, (_, i) => ({ deal: `d${i}`, arr: i }));
    await sendRunToSlack(
      { ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG, slackAttachCsv: true },
      { ...run, resultRowCount: 100_000, resultTruncated: true, checkResultTruncated: false },
      { ...params, allRows },
    );

    expect(posted).toHaveLength(2);
    expect(JSON.stringify(posted[0].blocks)).toContain(`_${RESULT_TRUNCATED_NOTE}_`);
    expect(posted[1]).toMatchObject({ text: 'CSV truncated to 10,000 rows (full result: more than 100,000 rows).' });
  });

  // What the AI summary is told, its fallback and the alert line all say more than the cap.
  it('tells the summary a cut result has more than 100,000 rows, and says so in the alert line', async () => {
    const cut = { ...run, resultRowCount: 100_000, resultTruncated: true, checkResultTruncated: false };
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, cut, { thresholdTriggered: true, thresholdActualValue: 100_000 });

    expect(prompts[0]).toContain('\nRow count: more than 100,000 (the result was cut at its first 100,000 rows: say it has more than 100,000 rows, never exactly 100,000)\n');
    expect(prompts[0]).toContain('Threshold was TRIGGERED: actual value more than 100,000 gt 0.000000');
    expect(prompts[0]).not.toContain('100000');
    const blocks = JSON.stringify(posted[0].blocks);
    expect(blocks).toContain('Threshold Alert*: row_count = more than 100,000 > 0.000000');
    expect(blocks).not.toContain('100000');
  });

  it('says a cut result has more than 100,000 rows in the fallback summaries, plain and report', async () => {
    checkOrgRunLimits.mockResolvedValue({ refused: 'dailyLlmTokens', message: 'Budget used.' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cut = { resultRowCount: 100_000, resultTruncated: true, checkResultTruncated: false };
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, { ...run, ...cut }, { thresholdTriggered: true, thresholdActualValue: 100_000 });
    await sendRunToSlack({ ...ITEM, orgId: OTHER_ORG }, { ...REPORT_RUN, ...cut }, params);
    warn.mockRestore();

    expect(JSON.stringify(posted[0].blocks)).toContain('Query \\"Enterprise changes\\" completed with more than 100,000 rows.');
    expect(JSON.stringify(posted[1].blocks)).toContain('Sent because \\"Enterprise changes\\" triggered. Report: more than 100,000 rows.');
  });

  it('posts a whole result with no note, and its CSV note with its row count, as before', async () => {
    const allRows = Array.from({ length: 10_001 }, (_, i) => ({ deal: `d${i}`, arr: i }));
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG, slackAttachCsv: true }, { ...run, resultRowCount: 10_001 }, { ...params, allRows });

    expect(JSON.stringify(posted[0].blocks)).not.toContain(RESULT_TRUNCATED_NOTE);
    expect(posted[1]).toMatchObject({ text: 'CSV truncated to 10,000 rows (full result: 10001 rows).' });
  });

  it('summarises anyway when the budget lookup fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    checkOrgRunLimits.mockRejectedValue(new Error('connection terminated'));
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);
    expect(prompts).toHaveLength(1);
    expect(posted).toHaveLength(1);
    error.mockRestore();
  });
});

// A schedule saved before the save-time check, or whose
// owner left a channel since, posts only to the channels its owner is in.
describe("the owner's channels, rechecked at each post", () => {
  const run = { ...REPORT_RUN, reportSql: null, checkSql: null, checkResultSnapshot: null, checkResultColumns: null, checkResultRowCount: null };
  const params = { thresholdTriggered: true, thresholdActualValue: 2 };
  const PLAIN = { ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG };
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('posts to the channels the owner is in, skips the others, and tells the owner', async () => {
    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(['C1']);
    expect(membership.findUser).toHaveBeenCalledWith('owner@acme.com');
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ orgId: OTHER_ORG, userId: 'u-1', type: SLACK_CHANNEL_SKIPPED_NOTIFICATION_TYPE, scheduledQueryId: 'sq-1', scheduledQueryRunId: 'run-1', title: 'Slack Post Skipped: Enterprise changes' });
    expect(inserted[0].body).toContain('did not post to Slack channel C-PRIVATE: you are not in it');
    expect(emailNotifications).toHaveBeenCalledWith(OTHER_ORG, ['notif-1']);
    expect(executed.statements.some((s) => s.includes("pg_notify('user_notifications'"))).toBe(true);
  });

  it('stops a schedule whose owner is in none of its channels: no summary, no post, the run marked skipped', async () => {
    membership.listChannels.mockResolvedValue([{ id: 'C-OTHER', name: 'random' }]);

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C2'] }, run, params);

    expect(posted).toEqual([]);
    expect(prompts).toEqual([]);
    expect(llmConfig.get).not.toHaveBeenCalled();
    expect(executed.statements.some((s) => s.includes("slack_thread_ts = 'skipped'"))).toBe(true);
    expect(inserted[0].body).toContain('did not post to Slack channels C1, C2: you are not in them');
  });

  it('skips every channel of an owner with no Slack account', async () => {
    membership.findUser.mockResolvedValue(null);

    await sendRunToSlack(PLAIN, run, params);

    expect(posted).toEqual([]);
    expect(membership.listChannels).not.toHaveBeenCalled();
    expect(inserted[0].body).toContain('no Slack account uses your email');
  });

  it.each([
    ['a rate limit', new SlackApiError('ratelimited', 429)],
    ['a 5xx', new SlackApiError('internal_error', 503)],
    ['a timeout', new DOMException('The operation timed out', 'TimeoutError')],
    ['a network error', new TypeError('fetch failed')],
  ])('posts to every channel, with a warning and no notice, when Slack cannot be asked for now (%s)', async (_what, err) => {
    membership.listChannels.mockRejectedValue(err);

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(['C1', 'C-PRIVATE']);
    expect(inserted).toEqual([]);
    expect(warn).toHaveBeenCalledWith("[slack] could not recheck the owner's channels for run run-1, posting to all of them:", err);
  });

  it.each([
    ['the owner lookup', 'missing_scope', () => membership.findUser.mockRejectedValue(new SlackApiError('missing_scope', 200))],
    ['the channel listing', 'invalid_auth', () => membership.listChannels.mockRejectedValue(new SlackApiError('invalid_auth', 200))],
    ['the channel listing', 'token_revoked', () => membership.listChannels.mockRejectedValue(new SlackApiError('token_revoked', 200))],
  ])('skips every channel and tells the owner when Slack refuses %s (%s), which would fail every run', async (_what, code, refuse) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    refuse();

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(posted).toEqual([]);
    expect(prompts).toEqual([]);
    expect(executed.statements.some((s) => s.includes("slack_thread_ts = 'skipped'"))).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ type: SLACK_CHANNEL_UNCHECKED_NOTIFICATION_TYPE, scheduledQueryId: 'sq-1' });
    expect(inserted[0].body).toContain(`did not post to Slack channels C1, C-PRIVATE: Slack refused to check that you are in them (${code})`);
    expect(emailNotifications).toHaveBeenCalledWith(OTHER_ORG, ['notif-1']);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('posting to all of them'), expect.anything());
    expect(error).toHaveBeenCalledWith("[slack] run run-1: Slack refused the owner's channel check for scheduled query sq-1, skipping every channel:", expect.any(SlackApiError));
    error.mockRestore();
  });

  it("looks the owner up and lists their channels once a run, however many channels", async () => {
    membership.listChannels.mockResolvedValue(['C1', 'C2', 'C3'].map((id) => ({ id, name: id })));

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C2', 'C3'] }, run, params);

    expect(membership.findUser).toHaveBeenCalledTimes(1);
    expect(membership.listChannels).toHaveBeenCalledTimes(1);
    expect(posted).toHaveLength(3);
    expect(inserted).toEqual([]);
  });

  it('tells the owner at most once a day per schedule, and still skips', async () => {
    owner.recentNotices = [{ id: 'notif-0' }];

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(['C1']);
    expect(inserted).toEqual([]);
    expect(emailNotifications).not.toHaveBeenCalled();
  });

  it("counts the day's limit per reason: a notice that Slack refused the check isn't held back by one that the owner isn't in a channel, nor the reverse", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Within the day, a notice of each reason was already sent once the run below sends it.
    const sent = new Set<unknown>();
    owner.recentNotices = (where) => (paramsOf(where).some((p) => sent.has(p)) ? [{ id: 'notif-0' }] : []);
    const skip = async () => {
      // Each run on a later minute, past the shared check.
      clearOwnerChannelsCache();
      await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);
      sent.add(inserted.at(-1)?.type);
    };

    await skip();
    membership.listChannels.mockRejectedValue(new SlackApiError('missing_scope', 200));
    await skip();
    await skip();
    membership.listChannels.mockResolvedValue([{ id: 'C1', name: 'deals' }]);
    await skip();

    expect(inserted.map((n) => n.body)).toEqual([
      expect.stringContaining('you are not in it'),
      expect.stringContaining('Slack refused to check that you are in them (missing_scope)'),
    ]);
    error.mockRestore();
  });

  it('posts anyway when telling the owner fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    emailNotifications.mockRejectedValueOnce(new Error('smtp down'));

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(['C1']);
    expect(error).toHaveBeenCalledWith('[slack] could not tell the owner of scheduled query sq-1 about skipped channels:', expect.any(Error));
    error.mockRestore();
  });

  // The schedules of one owner firing on the same minute share one check.
  it('looks the owner up and lists their channels once for ten schedules firing together', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        sendRunToSlack({ ...PLAIN, id: `sq-${i}`, slackChannels: ['C1', 'C-PRIVATE'] }, { ...run, id: `run-${i}` }, params),
      ),
    );

    expect(membership.findUser).toHaveBeenCalledTimes(1);
    expect(membership.listChannels).toHaveBeenCalledTimes(1);
    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(Array(10).fill('C1'));
  });

  it('asks again for the same owner in another org, and a minute after the first check', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      await sendRunToSlack(PLAIN, run, params);
      await sendRunToSlack({ ...PLAIN, orgId: SINGLE_ORG_ID }, run, params);
      expect(membership.findUser).toHaveBeenCalledTimes(2);

      now.mockReturnValue(1_700_000_000_000 + 59_999);
      await sendRunToSlack(PLAIN, run, params);
      expect(membership.findUser).toHaveBeenCalledTimes(2);

      now.mockReturnValue(1_700_000_000_000 + 60_000);
      await sendRunToSlack(PLAIN, run, params);
      expect(membership.findUser).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });

  // The minute runs from the first check, made after the run's warehouse query, not from the tick.
  it("lets a run of the next tick reuse a check made late in the previous one, until a minute after it", async () => {
    const tick = 1_700_000_040_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(tick + 50_000);
    try {
      await sendRunToSlack(PLAIN, run, params);

      now.mockReturnValue(tick + 60_000 + 5_000);
      await sendRunToSlack(PLAIN, run, params);
      expect(membership.findUser).toHaveBeenCalledTimes(1);

      now.mockReturnValue(tick + 50_000 + 60_000);
      await sendRunToSlack(PLAIN, run, params);
      expect(membership.findUser).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ['post to every channel on a transient error', new SlackApiError('ratelimited', 429), ['C-PRIVATE', 'C-PRIVATE', 'C-PRIVATE', 'C1', 'C1', 'C1']],
    ['skip every channel on a refusal', new SlackApiError('missing_scope', 200), []],
  ])('runs waiting on one failed check share its failure: they %s', async (_what, err, channels) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    membership.listChannels.mockRejectedValueOnce(err);

    await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        sendRunToSlack({ ...PLAIN, id: `sq-${i}`, slackChannels: ['C1', 'C-PRIVATE'] }, { ...run, id: `run-${i}` }, params),
      ),
    );

    expect(membership.listChannels).toHaveBeenCalledTimes(1);
    expect(posted.map((p) => (p as { channel?: string }).channel).sort()).toEqual(channels);
    error.mockRestore();
  });

  it('does not keep a failed check: the next run asks Slack again', async () => {
    membership.listChannels.mockRejectedValueOnce(new Error('Slack API error: ratelimited'));

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);
    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(membership.listChannels).toHaveBeenCalledTimes(2);
    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(['C1', 'C-PRIVATE', 'C1']);
  });

  it('does not keep a refused check either: it skips that run, and the next one asks Slack again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    membership.listChannels.mockRejectedValueOnce(new SlackApiError('missing_scope', 200));

    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);
    expect(posted).toEqual([]);
    await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

    expect(membership.listChannels).toHaveBeenCalledTimes(2);
    expect(posted.map((p) => (p as { channel?: string }).channel)).toEqual(['C1']);
    error.mockRestore();
  });

  describe("with the org's real Slack client, Slack rate limiting the check", () => {
    // Slack's Web API over a stubbed fetch: users.lookupByEmail answers 429 (Retry-After: 1s) `limits` times.
    function stubSlack(limits: number) {
      const paths: string[] = [];
      const channels: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === '/api/users.lookupByEmail' && limits-- > 0) {
          return new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), { status: 429, headers: { 'Retry-After': '1' } });
        }
        if (path === '/api/users.lookupByEmail') return Response.json({ ok: true, user: { id: 'U-OWNER' } });
        if (path === '/api/users.conversations') return Response.json({ ok: true, channels: [{ id: 'C1', name: 'deals' }] });
        channels.push((JSON.parse(String(init?.body)) as { channel: string }).channel);
        return Response.json({ ok: true, ts: '1700000000.000100' });
      }));
      getSlackClient.mockResolvedValueOnce(createSlackClient('xoxb-org') as never);
      return { paths, channels };
    }
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('retries a 429 once and posts with the check applied', async () => {
      const slack = stubSlack(1);

      await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

      expect(slack.paths).toEqual(['/api/users.lookupByEmail', '/api/users.lookupByEmail', '/api/users.conversations', '/api/chat.postMessage']);
      expect(slack.channels).toEqual(['C1']);
      expect(inserted[0].body).toContain('did not post to Slack channel C-PRIVATE');
    });

    it('still posts to every channel, with a warning, when the rate limit lasts', async () => {
      const slack = stubSlack(2);

      await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

      expect(slack.paths.filter((p) => p === '/api/users.lookupByEmail')).toHaveLength(2);
      expect(slack.channels).toEqual(['C1', 'C-PRIVATE']);
      expect(inserted).toEqual([]);
      expect(warn).toHaveBeenCalledWith("[slack] could not recheck the owner's channels for run run-1, posting to all of them:", expect.objectContaining({ name: 'SlackApiError', code: 'ratelimited', status: 429 }));
    });

    it('does not retry a refusal: it skips every channel and tells the owner', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const paths: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        paths.push(new URL(url).pathname);
        return Response.json({ ok: false, error: 'missing_scope' });
      }));
      getSlackClient.mockResolvedValueOnce(createSlackClient('xoxb-org') as never);

      await sendRunToSlack({ ...PLAIN, slackChannels: ['C1', 'C-PRIVATE'] }, run, params);

      expect(paths).toEqual(['/api/users.lookupByEmail']);
      expect(inserted[0].body).toContain('Slack refused to check that you are in them (missing_scope)');
      error.mockRestore();
    });
  });

  it('rechecks a run the recovery sweep posts, too', async () => {
    pending.rows = [{ run: REPORT_RUN, sq: { ...ITEM, slackChannels: ['C-PRIVATE'] } }];

    await sendPendingSlackNotifications();

    expect(posted).toEqual([]);
    expect(inserted).toHaveLength(1);
  });
});

// scheduled_query_runs has no org_id, so each raw claim and reset
// names the run's scheduled query too, not the run's id alone.
describe("a run's Slack claim", () => {
  const dialect = new PgDialect();
  const statements = () => executed.queries.map((q) => dialect.sqlToQuery(q));
  const run = { ...REPORT_RUN, reportSql: null, checkSql: null, checkResultSnapshot: null, checkResultColumns: null, checkResultRowCount: null };
  const params = { thresholdTriggered: true, thresholdActualValue: 2 };

  it('claims a recovered run, then claims it to send, through its scheduled query', async () => {
    pending.rows = [{ run: REPORT_RUN, sq: ITEM }];
    await sendPendingSlackNotifications();

    expect(posted).toHaveLength(1);
    const [recovery, send] = statements();
    expect(recovery.sql).toBe("UPDATE app.scheduled_query_runs SET slack_thread_ts = 'pending' WHERE id = $1 AND scheduled_query_id = $2 AND slack_thread_ts IS NULL RETURNING id");
    expect(recovery.params).toEqual(['run-1', 'sq-1']);
    expect(send.sql).toContain('WHERE id = $1 AND scheduled_query_id = $2 AND');
    expect(send.params).toEqual(['run-1', 'sq-1']);
  });

  it('resets a failed send through its scheduled query', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    getSlackClient.mockResolvedValueOnce({
      postMessage: async () => {
        throw new Error('channel_not_found');
      },
      uploadFile: async () => {},
      findSlackUserIdByEmail: membership.findUser,
      listSlackUserChannels: membership.listChannels,
    });
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG }, run, params);
    error.mockRestore();

    const [claim, reset] = statements();
    expect(claim.sql).toBe("UPDATE app.scheduled_query_runs SET slack_thread_ts = 'sending' WHERE id = $1 AND scheduled_query_id = $2 AND (slack_thread_ts IS NULL OR slack_thread_ts = 'pending') RETURNING id");
    expect(claim.params).toEqual(['run-1', 'sq-1']);
    expect(reset.sql).toBe("UPDATE app.scheduled_query_runs SET slack_thread_ts = NULL WHERE id = $1 AND scheduled_query_id = $2 AND slack_thread_ts = 'sending'");
    expect(reset.params).toEqual(['run-1', 'sq-1']);
  });

  it("marks a run skipped through its scheduled query when the owner is in none of its channels", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    membership.listChannels.mockResolvedValue([{ id: 'C-OTHER', name: 'random' }]);
    await sendRunToSlack({ ...ITEM, reportSqlQuery: null, orgId: OTHER_ORG, slackChannels: ['C1'] }, run, params);
    warn.mockRestore();

    const skipped = statements().find((q) => q.sql.includes("'skipped'"));
    expect(skipped?.sql).toBe("UPDATE app.scheduled_query_runs SET slack_thread_ts = 'skipped' WHERE id = $1 AND scheduled_query_id = $2 AND slack_thread_ts = 'sending'");
    expect(skipped?.params).toEqual(['run-1', 'sq-1']);
  });
});
