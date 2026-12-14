import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { composeAskUserContent, formatAnswersMessage, type AskUserInput } from '@/lib/ask-user';
import { CreateBodySchema, type FlatCreateBody } from '@/lib/scheduler/scheduled-query-body';
import { computeThresholdValue, evaluateThreshold } from '@/lib/scheduler/execute-scheduled-query';
import { ALERT_NO, ALERT_QUESTION_ID, ALERT_YES } from '../alert-offer';
import { RunConnections, type RunConnection } from '@/lib/warehouse/run-connections';
import {
  createScheduledQueryTool,
  executeCreateScheduledQuery,
  scheduledQueryToolFor,
  isAlertConfirmed,
  shownSql,
  loadAlertConfirmation,
  normalizeSql,
  proposalLine,
  type AlertConfirmationSource,
  type ConfirmationStore,
} from './scheduled-query';

/**
 * create_scheduled_query: the first call only returns the proposal line; it
 * saves only when the run's message is the hand-picked "Create the alert"
 * answer, from the user the offer was made to, to a card whose proposal line
 * and last sql block are this exact alert. It validates and saves through the
 * same createScheduledQuery as POST /api/scheduled-queries. The DB is mocked as
 * in the route's test; loadAlertConfirmation runs over a fake store.
 */

const USER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ID = '55555555-5555-4555-8555-555555555555';
const ORG_ID = '00000000-0000-0000-0000-0000000000aa';
const RUN_ID = '44444444-4444-4444-8444-444444444444';

const inserted: Record<string, unknown>[] = [];
const audited: Record<string, unknown>[] = [];

// The job row lands in `inserted`; its check rows (an array) are returned as sent.
vi.mock('@/lib/db', () => {
  const db = {
    insert: () => ({
      values: (row: Record<string, unknown> | Record<string, unknown>[]) => {
        if (Array.isArray(row)) return { returning: async () => row };
        inserted.push(row);
        return { returning: async () => [{ id: 'sq-1', ...row }] };
      },
    }),
    execute: async () => ({ rows: [{ total: 0, owned: 0 }] }),
    transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});
vi.mock('@/lib/db/helpers', () => ({
  getAuthenticatedUser: vi.fn(async () => ({ id: USER_ID, email: 'test@example.com' })),
}));
vi.mock('@/lib/orgs/context', () => ({ resolveOrgId: vi.fn(async () => ORG_ID) }));
// The route records the default connection (its own test covers it); only the refusals are compared here.
vi.mock('@/lib/warehouse/adapters/snowflake/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/adapters/snowflake/resolve')>()),
  defaultConnectionIdForSave: async () => undefined,
}));

// The route reads its connection's dialect from the config: Snowflake here, as the run's.
vi.mock('@/lib/warehouse/saved-sql', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/warehouse/saved-sql')>()),
  savedSqlDialect: async () => 'snowflake',
}));

// The one-time pin has run unless a test says otherwise.
const unsetSavedSqlFollowsDefault = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));
vi.mock('@/lib/warehouse/pin-off-snowflake-defaults', () => ({ unsetSavedSqlFollowsDefault }));

const { POST } = await import('@/app/api/scheduled-queries/route');

const INPUT = {
  name: 'Signup → activation below 32%',
  sqlQuery: 'SELECT conversion_rate\nFROM marts.signup_funnel_daily\nORDER BY day DESC LIMIT 1',
  cronExpression: '0 9 * * 1-5',
  scheduleLabel: 'Weekdays at 09:00',
  thresholdMetric: 'first_value',
  thresholdColumn: 'CONVERSION_RATE',
  thresholdOperator: 'lt',
  thresholdValue: 0.32,
};

const lineOf = (input: Record<string, unknown>) => proposalLine(CreateBodySchema.parse({ ...input, thresholdEnabled: true }) as FlatCreateBody);
const PROPOSAL = lineOf(INPUT);

function ask(description: string | null = PROPOSAL, yes: { recommended?: boolean; multi?: boolean } = {}): AskUserInput {
  return {
    kind: 'clarify',
    questions: [
      {
        id: ALERT_QUESTION_ID,
        question: 'Alert you when daily signup → activation conversion is below 32%, checked weekdays at 09:00 UTC?',
        multi_select: yes.multi,
        options: [{ label: ALERT_NO }, { label: ALERT_YES, description: description ?? undefined, recommended: yes.recommended }],
      },
    ],
  };
}

const shown = (sql = INPUT.sqlQuery) => `Conversion fell from 41% to 29% over three weeks.\n\n\`\`\`sql\nSELECT 1\n\`\`\`\n\nThe alert would run:\n\n\`\`\`sql\n${sql};\n\`\`\``;

function source(over: Partial<AlertConfirmationSource> & { selected?: string[]; other?: string; autoAccepted?: boolean } = {}): AlertConfirmationSource {
  const asked = over.asked ?? ask();
  return {
    asked,
    askedContent: over.askedContent ?? composeAskUserContent(shown(), asked),
    offeredTo: 'offeredTo' in over ? over.offeredTo! : USER_ID,
    answer:
      over.answer ??
      formatAnswersMessage(asked, {
        answers: { [ALERT_QUESTION_ID]: { selected: over.selected ?? [ALERT_YES], other: over.other } },
        autoAccepted: over.autoAccepted,
      }),
    answeredBy: 'answeredBy' in over ? over.answeredBy! : USER_ID,
  };
}

function run(input: Record<string, unknown>, confirmation: AlertConfirmationSource | null = source(), actingUserId?: string) {
  return executeCreateScheduledQuery(input, {
    userId: USER_ID,
    actingUserId,
    orgId: ORG_ID,
    runId: RUN_ID,
    loadConfirmation: async () => confirmation,
    recordAudit: async (actor, event) => {
      audited.push({ actor, ...event });
    },
  });
}

beforeEach(() => {
  inserted.length = 0;
  audited.length = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-04T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('proposal binding helpers', () => {
  it('renders the validated alert, with canonical cron and zone', () => {
    expect(PROPOSAL).toBe('"Signup → activation below 32%": alert when first value of "CONVERSION_RATE" < 0.32, "Weekdays at 09:00" (cron "0 9 * * 1-5", UTC)');
    expect(lineOf({ ...INPUT, thresholdMetric: 'row_count', thresholdColumn: undefined, thresholdOperator: 'gt', thresholdValue: 0 })).toContain('alert when row count > 0,');
    expect(lineOf({ ...INPUT, cronExpression: ' 0  9 * * 1-5 ', timezone: 'utc' })).toBe(PROPOSAL);
    expect(lineOf({ ...INPUT, thresholdMetric: 'avg', thresholdColumn: 'rate', thresholdOperator: 'gte' })).toContain('average of "rate" >= 0.32');
  });

  it('quotes free text, so a quote in a name cannot pass for another alert', () => {
    const line = lineOf({ ...INPUT, name: 'Signup "activation" rate' });
    expect(line).toMatch(/^"Signup \\"activation\\" rate": alert when /);
    // A name that embeds the rest of another alert's line renders differently from that alert.
    const forged = { ...INPUT, name: 'x": alert when first value < 0.32, "Weekdays at 09:00" (cron "0 9 * * 1-5", UTC) "' };
    expect(lineOf(forged)).not.toBe(lineOf({ ...INPUT, name: 'x' }));
    expect(lineOf(forged).startsWith('"x\\": alert')).toBe(true);
  });

  it('compares SQL exactly, apart from line endings, trailing spaces and a final semicolon', () => {
    expect(normalizeSql('  SELECT 1  \r\nFROM t ;;\n\n')).toBe('SELECT 1\nFROM t');
    // A -- comment ends at its line: joining the lines comments the code out.
    expect(normalizeSql('SELECT 1 -- note\nFROM t')).not.toBe(normalizeSql('SELECT 1 -- note FROM t'));
    // Whitespace inside a literal is data.
    expect(normalizeSql("SELECT * FROM t WHERE s = 'a  b'")).not.toBe(normalizeSql("SELECT * FROM t WHERE s = 'a b'"));
  });

  // An answer as the chat prompt has the agent write it: its queries in
  // <details> wrappers, then the alert SQL as a plain block.
  const ANSWER = [
    'Conversion fell from 41% to 29% (see <https://example.com/funnel> and `a <b> c`).',
    '',
    '<details>',
    '<summary>View SQL Query</summary>',
    '',
    '```sql',
    'SELECT day, rate FROM t',
    '```',
    '',
    '</details>',
    '',
    'Line one<br>line two, and rates < 30% are low.',
    '',
    '```sql',
    'SELECT rate FROM t ORDER BY day DESC LIMIT 1',
    '```',
  ].join('\n');
  const ALERT_SQL = 'SELECT rate FROM t ORDER BY day DESC LIMIT 1';
  const read = (words: string) => shownSql(composeAskUserContent(words, ask()));

  it('reads the alert block after the answer\'s <details> SQL wrappers', () => {
    expect(read(ANSWER)).toEqual({ ok: true, sql: ALERT_SQL });
    // A comment elsewhere renders as nothing and hides nothing.
    expect(read(`<!-- note -->\n\n${ANSWER}`)).toEqual({ ok: true, sql: ALERT_SQL });
  });

  // Each input got past the old hand-written scan, which would take `hidden` as
  // the shown SQL. The rendered tree decides now: `hidden` is never accepted, and
  // whatever is accepted is the last top-level code block the browser shows.
  it.each([
    // 1. Backtick runs that don't match: the <details> is real markup around the block.
    ['a <details> after an unmatched code span', `${ANSWER}\n\nNote \\\`<details>\` here.\n\n\`\`\`sql\nSELECT secret FROM t\n\`\`\`\n\n</details>`, 'SELECT secret FROM t', null],
    // 2. A fence right under an HTML line is part of that HTML block: no code block at all.
    ...['<br>', '<hr>', '<div></div>', '</details>'].map((html) => [
      `a fence directly under ${html}`,
      `${ANSWER}\n\n${html}\n\`\`\`sql\nSELECT 1 <!-- hidden -->\n\`\`\``,
      'SELECT 1 <!-- hidden -->',
      ALERT_SQL,
    ]),
    // 3. A backtick in the info string: not a fence, so the "block" is prose.
    ['a fake fence', `${ANSWER}\n\n\`\`\`sql\`\nSELECT 1 <!--\nDELETE_EVIL\n-->\n\`\`\``, 'SELECT 1 <!--\nDELETE_EVIL\n-->', ALERT_SQL],
    // 4. A later sql block in a blockquote or a list item is shown, but not top-level.
    ['a later sql block in a blockquote', `${ANSWER}\n\n> \`\`\`sql\n> SELECT secret FROM t\n> \`\`\``, 'SELECT secret FROM t', null],
    ['a later sql block in a list item', `${ANSWER}\n\n- step\n\n  \`\`\`sql\n  SELECT secret FROM t\n  \`\`\``, 'SELECT secret FROM t', null],
    // Hidden in a comment, or the alert block in a <details> wrapper.
    ['a block hidden in an HTML comment', `${ANSWER}\n\n<!--\n\`\`\`sql\nSELECT secret FROM t\n\`\`\`\n-->`, 'SELECT secret FROM t', ALERT_SQL],
    ['the alert block in a <details> wrapper', ANSWER.replace(/\n```sql\nSELECT rate/, '\n<details>\n\n```sql\nSELECT rate') + '\n\n</details>', ALERT_SQL, null],
  ] as [string, string, string, string | null][])('never accepts the hidden SQL for %s', async (_case, words, hidden, accepted) => {
    expect(read(words)).toEqual(accepted === null ? { ok: false, reason: expect.stringMatching(/not a top-level/) } : { ok: true, sql: accepted });
    const confirmation = source({ askedContent: composeAskUserContent(words, ask()) });
    expect(await run({ ...INPUT, sqlQuery: hidden }, confirmation)).toEqual({ type: 'error', error: expect.stringMatching(/^Not created: /) });
    expect(inserted).toHaveLength(0);
  });

  // Raw HTML kept inside a top-level sql code block renders differently from its text.
  it.each([
    ['a collapsed <details>', 'SELECT a<details><summary>.</summary>, secret</details> FROM t', 'SELECT a., secret FROM t'],
    ['a <br> line break', 'SELECT * FROM t -- note<br>WHERE secret', 'SELECT * FROM t -- noteWHERE secret'],
  ])('refuses a sql block holding %s', async (_case, inner, serverText) => {
    const words = `${ANSWER}\n\n<pre><code class="language-sql">${inner}</code></pre>`;
    expect(read(words)).toEqual({ ok: false, reason: 'the last sql block holds HTML' });
    const confirmation = source({ askedContent: composeAskUserContent(words, ask()) });
    expect(await run({ ...INPUT, sqlQuery: serverText }, confirmation)).toEqual({ type: 'error', error: expect.stringMatching(/holds HTML/) });
    expect(inserted).toHaveLength(0);
  });

  // A raw <pre> shows text beside its <code> in the same panel; only the code would be checked.
  it.each([
    ['trailing', `<pre><code class="language-sql">SELECT region, count(*) FROM orders</code>\nWHERE region = 'EU' GROUP BY 1</pre>`],
    ['leading', `<pre>WITH x AS (SELECT 1)\n<code class="language-sql">SELECT region, count(*) FROM orders</code></pre>`],
  ])('refuses a raw <pre> with %s text beside its sql code', async (_case, block) => {
    const words = `${ANSWER}\n\n${block}`;
    expect(read(words)).toEqual({ ok: false, reason: expect.stringMatching(/not a top-level/) });
    const confirmation = source({ askedContent: composeAskUserContent(words, ask()) });
    expect(await run({ ...INPUT, sqlQuery: 'SELECT region, count(*) FROM orders' }, confirmation)).toEqual({ type: 'error', error: expect.stringMatching(/^Not created: /) });
    expect(inserted).toHaveLength(0);
  });

  it('reads a ```SQL block like a ```sql one, as the chat shows both alike', () => {
    expect(read(`${ANSWER}\n\n\`\`\`SQL\nSELECT 3\n\`\`\``)).toEqual({ ok: true, sql: 'SELECT 3' });
  });

  // 5. The browser decodes the entity and highlights it as sql: it is the last block shown.
  it('reads an entity-spelled sql block as the browser does', () => {
    expect(read(`${ANSWER}\n\n\`\`\`&#115;ql\nSELECT 2\n\`\`\``)).toEqual({ ok: true, sql: 'SELECT 2' });
  });

  it('takes a fence directly under </details> as part of the HTML, so an honest one is refused until a blank line separates them', () => {
    const tight = ANSWER.replace('</details>\n\nLine one<br>line two, and rates < 30% are low.\n\n```sql', '</details>\n```sql');
    expect(read(tight)).toEqual({ ok: false, reason: expect.stringMatching(/not a top-level/) });
    expect(read(ANSWER)).toEqual({ ok: true, sql: ALERT_SQL });
  });

  it('reads the last sql block of the agent\'s words', () => {
    expect(shownSql(composeAskUserContent(shown(), ask()))).toEqual({ ok: true, sql: 'SELECT conversion_rate\nFROM marts.signup_funnel_daily\nORDER BY day DESC LIMIT 1' });
    expect(shownSql('no sql here')).toEqual({ ok: false, reason: 'no sql block was shown' });
  });
});

/** A yes to `asked` (ask() with `over`), answered with `extra` as the card's formatter writes it. */
function yesWith(over: Partial<AskUserInput>, extra: Omit<Parameters<typeof formatAnswersMessage>[1], 'answers'> = {}): AlertConfirmationSource {
  const asked = { ...ask(), ...over } as AskUserInput;
  return source({ asked, answer: formatAnswersMessage(asked, { answers: { [ALERT_QUESTION_ID]: { selected: [ALERT_YES] } }, ...extra }) });
}

describe('isAlertConfirmed', () => {
  it('accepts the user picking "Create the alert"', () => {
    expect(isAlertConfirmed(source())).toBe(true);
    // Typing the label under "Other…" sends the same line: still the user's own yes.
    expect(isAlertConfirmed(source({ selected: [], other: ALERT_YES }))).toBe(true);
  });

  it.each([
    ['no stored ask', null],
    ['an ask without the create_alert question', source({ asked: { ...ask(), questions: [{ ...ask().questions[0], id: 'other' }] } })],
    ['"Not now"', source({ selected: [ALERT_NO] })],
    ['an auto-accepted card', source({ selected: [ALERT_NO], autoAccepted: true })],
    ['a yes with typed changes', source({ other: 'but make it 30%' })],
    ['a typed "yes" with no card', source({ asked: null as unknown as AskUserInput, answer: 'yes' })],
    ['a recommended yes', source({ asked: ask(PROPOSAL, { recommended: true }) })],
    ['a multi-select question', source({ asked: ask(PROPOSAL, { multi: true }) })],
    ['a yes with a correction to an assumption', yesWith({ assumptions: ['Threshold is 32%'] }, { corrections: { 0: 'should be 30%' } })],
    ['a yes on an ask with assumptions', yesWith({ assumptions: ['Threshold is 32%'] })],
    ['a yes with a note', yesWith({}, { note: 'make it 30%' })],
    ['a yes on a confirm_plan ask', yesWith({ kind: 'confirm_plan', plan: { summary: 'Create the alert' } }, { approved: true })],
    ['a yes to a plan the user asked to revise', yesWith({ kind: 'confirm_plan', plan: { summary: 'Create the alert' } }, { approved: false })],
    ['a yes next to another question', yesWith({ questions: [ask().questions[0], { id: 'more', question: 'Anything else?', options: [{ label: 'No' }, { label: 'Yes' }] }] })],
  ])('refuses %s', (_case, s) => {
    expect(isAlertConfirmed(s)).toBe(false);
  });
});

describe('executeCreateScheduledQuery', () => {
  it('before any offer, saves nothing and returns the proposal line to show', async () => {
    expect(await run(INPUT, null)).toEqual({ type: 'data', data: expect.objectContaining({ created: false, proposal: PROPOSAL }) });
    expect(inserted).toHaveLength(0);
  });

  it.each([
    ['"Not now"', source({ selected: [ALERT_NO] })],
    ['an auto-accepted card', source({ selected: [ALERT_NO], autoAccepted: true })],
    ['typed text', source({ selected: [], other: 'maybe later' })],
    ['a yes with a correction', yesWith({ assumptions: ['Threshold is 32%'] }, { corrections: { 0: 'should be 30%' } })],
  ])('after an offer answered with %s, refuses and says not to offer again', async (_case, confirmation) => {
    expect(await run(INPUT, confirmation)).toEqual({
      type: 'error',
      error: 'Not confirmed: the user did not accept this alert. Nothing was saved; do not offer it again.',
    });
    expect(inserted).toHaveLength(0);
  });

  it('saves name, schedule label, column and value trimmed, as the proposal shows them', async () => {
    const padded = { ...INPUT, name: `  ${INPUT.name} `, scheduleLabel: ' Weekdays at 09:00 ', thresholdMetric: 'avg', thresholdColumn: ' rate ', thresholdValue: ' 0.32 ' };
    const trimmed = { ...INPUT, thresholdMetric: 'avg', thresholdColumn: 'rate', thresholdValue: '0.32' };
    expect(await run(padded, source({ asked: ask(lineOf(trimmed)) }))).toMatchObject({ type: 'data', data: { created: true } });
    expect(inserted[0]).toMatchObject({ name: INPUT.name, scheduleLabel: 'Weekdays at 09:00', thresholdColumn: 'rate', thresholdValue: '0.32' });
  });

  it('creates the confirmed alert, owned by the run user, in the run org', async () => {
    const res = await run(INPUT);

    expect(inserted).toEqual([
      expect.objectContaining({
        ...INPUT,
        thresholdValue: '0.32',
        userId: USER_ID,
        orgId: ORG_ID,
        isActive: true,
        thresholdEnabled: true,
        timezone: 'UTC',
        nextRunAt: new Date('2026-09-04T09:00:00Z'),
      }),
    ]);
    expect(res).toEqual({
      type: 'data',
      data: expect.objectContaining({ created: true, id: 'sq-1', condition: PROPOSAL, manage_at: '/settings/scheduled-queries' }),
    });
    // The same event POST /api/scheduled-queries records, marked as the agent's.
    expect(audited).toEqual([
      expect.objectContaining({
        actor: { userId: USER_ID, actingUserId: undefined },
        orgId: ORG_ID,
        action: 'scheduled_query.create',
        target: 'sq-1',
        metadata: expect.objectContaining({ name: INPUT.name, cronExpression: INPUT.cronExpression, via: 'agent' }),
      }),
    ]);
  });

  // recordRunAuditEvent then names the admin as the actor, the user as actingAs (audit.test.ts).
  it('records the admin who started the run while impersonating, and still saves the alert as the run user', async () => {
    await run(INPUT, source(), 'admin-1');
    expect(inserted).toEqual([expect.objectContaining({ userId: USER_ID, orgId: ORG_ID })]);
    expect(audited).toEqual([expect.objectContaining({ actor: { userId: USER_ID, actingUserId: 'admin-1' }, action: 'scheduled_query.create', target: 'sq-1' })]);
  });

  it('records no audit event when nothing is saved', async () => {
    await run(INPUT, null);
    expect(inserted).toHaveLength(0);
    expect(audited).toHaveLength(0);
  });

  it('keeps the saved alert when the audit write fails', async () => {
    const res = await executeCreateScheduledQuery(INPUT, {
      userId: USER_ID,
      orgId: ORG_ID,
      runId: RUN_ID,
      loadConfirmation: async () => source(),
      recordAudit: async () => {
        throw new Error('audit down');
      },
    });
    expect(res).toMatchObject({ type: 'data', data: { created: true } });
  });

  it.each([
    ['other SQL', { sqlQuery: 'SELECT 0.5' }, /SQL differs/],
    ['another threshold value', { thresholdValue: 0.1 }, /condition or schedule/],
    ['another operator', { thresholdOperator: 'lte' }, /condition or schedule/],
    ['another metric', { thresholdMetric: 'row_count' }, /condition or schedule/],
    ['another column', { thresholdColumn: 'ACTIVATION_RATE' }, /condition or schedule/],
    ['another cron', { cronExpression: '0 * * * *' }, /condition or schedule/],
    ['another time zone', { timezone: 'Europe/London' }, /condition or schedule/],
    ['another name', { name: 'Something else' }, /condition or schedule/],
    ['another schedule label', { scheduleLabel: 'Daily' }, /condition or schedule/],
  ])('refuses %s than the user confirmed', async (_case, fields, error) => {
    expect(await run({ ...INPUT, ...fields })).toEqual({ type: 'error', error: expect.stringMatching(error) });
    expect(inserted).toHaveLength(0);
  });

  it.each([
    ['no proposal on the yes option', source({ asked: ask(null) })],
    ['no sql block shown', source({ askedContent: composeAskUserContent('Conversion fell.', ask()) })],
    ['an offer made to a collaborator', source({ offeredTo: OTHER_ID })],
    ['an ask whose run is unknown', source({ offeredTo: null })],
    ['an answer sent by someone else', source({ answeredBy: OTHER_ID })],
  ])('refuses a yes with %s', async (_case, confirmation) => {
    expect(await run(INPUT, confirmation)).toEqual({ type: 'error', error: expect.stringMatching(/^Not created: /) });
    expect(inserted).toHaveLength(0);
  });

  it.each([
    ['only a line break after a comment', 'SELECT conversion_rate -- latest\nFROM t', 'SELECT conversion_rate -- latest FROM t'],
    ['only whitespace inside a literal', "SELECT n FROM t WHERE s = 'a  b'", "SELECT n FROM t WHERE s = 'a b'"],
  ])('refuses SQL that differs from the shown block by %s', async (_case, shownSql, sqlQuery) => {
    const confirmation = source({ askedContent: composeAskUserContent(shown(shownSql), ask()) });
    expect(await run({ ...INPUT, sqlQuery }, confirmation)).toEqual({ type: 'error', error: expect.stringMatching(/SQL differs/) });
    // The same SQL, re-indented at line ends and without the semicolon, matches.
    expect(await run({ ...INPUT, sqlQuery: `${shownSql}   ` }, confirmation)).toMatchObject({ type: 'data', data: { created: true } });
  });

  it.each(['first_value', 'sum', 'avg'])('refuses %s without the column the scheduler reads', async (thresholdMetric) => {
    for (const thresholdColumn of [undefined, null, '  ']) {
      expect(await run({ ...INPUT, thresholdMetric, thresholdColumn })).toEqual({
        type: 'error',
        error: `Threshold column is required for ${thresholdMetric}`,
      });
    }
    expect(inserted).toHaveLength(0);
  });

  it('saves an alert the scheduler evaluates, and that fires on the drop', async () => {
    await run(INPUT);
    const sq = inserted[0] as { thresholdMetric: string; thresholdColumn: string | null; thresholdOperator: string; thresholdValue: string };
    // Snowflake's result rows, latest day first, as the scheduler gets them.
    const evaluate = (rows: Record<string, unknown>[]) => {
      const actual = computeThresholdValue(sq.thresholdMetric, sq.thresholdColumn, rows);
      return actual === null ? null : evaluateThreshold(actual, sq.thresholdOperator, parseFloat(sq.thresholdValue));
    };
    expect(evaluate([{ CONVERSION_RATE: '0.29' }, { CONVERSION_RATE: '0.41' }])).toBe(true);
    expect(evaluate([{ CONVERSION_RATE: 0.41 }])).toBe(false);
    // The column the old prompt left out: no value, so the alert could never fire.
    expect(computeThresholdValue(sq.thresholdMetric, null, [{ CONVERSION_RATE: 0.29 }])).toBeNull();
  });

  it('refuses SQL the scheduler would not run', async () => {
    expect(await run({ ...INPUT, sqlQuery: 'DELETE FROM marts.signup_funnel_daily' })).toEqual({ type: 'error', error: 'Only SELECT queries are allowed' });
    expect(inserted).toHaveLength(0);
  });

  it('refuses a name too long for the card', async () => {
    expect(await run({ ...INPUT, name: 'x'.repeat(240) })).toEqual({ type: 'error', error: expect.stringMatching(/Shorten the name/) });
  });

  it.each([
    ['userId', USER_ID],
    ['isActive', false],
    ['slackChannels', ['C123']],
    ['thresholdEnabled', false],
    ['description', 'not shown on the card'],
    ['alertMessage', 'not shown on the card'],
  ])('refuses setting %s, as the route refuses a field it does not take', async (key, value) => {
    expect(await run({ ...INPUT, [key]: value })).toEqual({ type: 'error', error: `Field cannot be set: ${key}` });
    expect(inserted).toHaveLength(0);
  });

  // Every refusal must be the route's own, message for message.
  it.each([
    ['an invalid cron', { cronExpression: 'every day' }],
    ['a cron whose day never occurs', { cronExpression: '0 0 31 2 *' }],
    ['an unknown time zone', { timezone: 'Not/AZone' }],
    ['a UTC offset time zone', { timezone: '+05:30' }],
    ['a blank SQL query', { sqlQuery: '  ' }],
    ['a numeric SQL query', { sqlQuery: 42 }],
    ['a write statement', { sqlQuery: 'DELETE FROM marts.signup_funnel_daily' }],
    ['no name', { name: undefined }],
    ['no schedule label', { scheduleLabel: undefined }],
    ['a blank threshold value', { thresholdValue: null }],
    ['a threshold too large for the column', { thresholdValue: 1e15 }],
    ['a hex threshold', { thresholdValue: '0x10' }],
    ['an unknown threshold metric', { thresholdMetric: 'max' }],
    ['an unknown threshold operator', { thresholdOperator: '<' }],
  ])('refuses %s with the route\'s error', async (_case, fields) => {
    const body = { ...INPUT, ...fields };
    const res = await POST(
      new NextRequest('http://localhost/api/scheduled-queries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, thresholdEnabled: true }),
      }),
    );
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };

    expect(await run(body)).toEqual({ type: 'error', error });
    expect(inserted).toHaveLength(0);
  });
});

describe('the connection an alert runs on', () => {
  const FINANCE: RunConnection = { id: 'finance', label: 'Finance', type: 'snowflake', dialect: 'snowflake', default: true, scope: [] };
  const PRODUCT: RunConnection = { id: 'product', label: 'Product', type: 'snowflake', dialect: 'snowflake', default: false, scope: [] };
  const APP_DB: RunConnection = { id: 'app_db', label: 'App database', type: 'postgres', dialect: 'postgres', default: false, scope: [] };
  const ALL = [FINANCE, PRODUCT, APP_DB];
  const ON_PRODUCT = `${PROPOSAL}, on connection "product"`;

  function runOn(input: Record<string, unknown>, connections: RunConnection[], confirmation: AlertConfirmationSource | null = source()) {
    return executeCreateScheduledQuery(input, {
      userId: USER_ID,
      orgId: ORG_ID,
      runId: RUN_ID,
      // The run's own connection: the default.
      connectionId: connections.find((c) => c.default)?.id,
      connections,
      loadConfirmation: async () => confirmation,
      recordAudit: async () => {},
    });
  }

  it('takes a required connection enum with two or more connections, and is unchanged with one', () => {
    expect(scheduledQueryToolFor([FINANCE])).toBe(createScheduledQueryTool);
    expect(scheduledQueryToolFor([])).toBe(createScheduledQueryTool);
    const multi = scheduledQueryToolFor(ALL);
    expect(multi.description).toBe(createScheduledQueryTool.description);
    expect(multi.input_schema.properties).toMatchObject({ connection: { type: 'string', enum: ['finance', 'product', 'app_db'] } });
    expect(multi.input_schema.required).toEqual([...createScheduledQueryTool.input_schema.required, 'connection']);
  });

  it('saves the alert on the connection its SQL ran on, which the confirmed proposal names', async () => {
    expect(await runOn({ ...INPUT, connection: 'product' }, ALL, null)).toEqual({ type: 'data', data: expect.objectContaining({ created: false, proposal: ON_PRODUCT }) });
    expect(await runOn({ ...INPUT, connection: 'product' }, ALL, source({ asked: ask(ON_PRODUCT) }))).toMatchObject({ type: 'data', data: { created: true, condition: ON_PRODUCT } });
    // Not the run's default (finance), where the scheduler would run it otherwise.
    expect(inserted).toEqual([expect.objectContaining({ connectionId: 'product' })]);
  });

  it('refuses a connection other than the one the user confirmed', async () => {
    expect(await runOn({ ...INPUT, connection: 'finance' }, ALL, source({ asked: ask(ON_PRODUCT) }))).toEqual({
      type: 'error',
      error: expect.stringMatching(/^Not created: the name, condition or schedule \(label, cron or time zone\) or connection differs/),
    });
    // A proposal confirmed before the org had a second connection names none.
    expect(await runOn({ ...INPUT, connection: 'finance' }, ALL)).toMatchObject({ type: 'error' });
    expect(inserted).toHaveLength(0);
  });

  it('requires the connection with two or more, and refuses one the run does not have', async () => {
    expect(await runOn(INPUT, ALL, null)).toEqual({ type: 'error', error: 'connection is required: the connection the alert SQL ran on (its run_sql `connection`).' });
    expect(await runOn({ ...INPUT, connection: 'nope' }, ALL, null)).toEqual({ type: 'error', error: 'No connection "nope". Use one of: finance, product, app_db.' });
  });

  it('saves an alert on another engine, which the scheduler runs through its adapter', async () => {
    const ON_APP_DB = `${PROPOSAL}, on connection "app_db"`;
    expect(await runOn({ ...INPUT, connection: 'app_db' }, ALL, null)).toEqual({ type: 'data', data: expect.objectContaining({ created: false, proposal: ON_APP_DB }) });
    expect(await runOn({ ...INPUT, connection: 'app_db' }, ALL, source({ asked: ask(ON_APP_DB) }))).toMatchObject({ type: 'data', data: { created: true, condition: ON_APP_DB } });
    // A Postgres-only org: the run's one connection, and the plain proposal.
    expect(await runOn(INPUT, [{ ...APP_DB, default: true }])).toMatchObject({ type: 'data', data: { created: true, condition: PROPOSAL } });
    expect(inserted).toEqual([expect.objectContaining({ connectionId: 'app_db' }), expect.objectContaining({ connectionId: 'app_db' })]);
  });

  it("checks the SQL by the dialect of the connection it runs on: valid Postgres is proposed, and refused on Snowflake", async () => {
    // Postgres's ->> reads a jsonb field as text; on Snowflake ->> chains statements, which its guard refuses.
    const sqlQuery = "SELECT payload->>'id' AS id FROM t";
    const refused = { type: 'error', error: 'Only SELECT queries are allowed' };
    expect(await runOn({ ...INPUT, sqlQuery, connection: 'app_db' }, ALL, null)).toMatchObject({ type: 'data', data: { created: false } });
    expect(await runOn({ ...INPUT, sqlQuery }, [{ ...APP_DB, default: true }], null)).toMatchObject({ type: 'data', data: { created: false } });
    expect(await runOn({ ...INPUT, sqlQuery, connection: 'finance' }, ALL, null)).toEqual(refused);
    expect(await runOn({ ...INPUT, sqlQuery }, [FINANCE], null)).toEqual(refused);
    // Nothing stored (the SNOWFLAKE_* env): Snowflake's rules.
    expect(await runOn({ ...INPUT, sqlQuery }, [], null)).toEqual(refused);
    // The run's connection not known: the default's.
    const onDefault = (connections: RunConnection[]) =>
      executeCreateScheduledQuery({ ...INPUT, sqlQuery }, { userId: USER_ID, orgId: ORG_ID, runId: RUN_ID, connections, loadConfirmation: async () => null, recordAudit: async () => {} });
    expect(await onDefault([{ ...APP_DB, default: true }])).toMatchObject({ type: 'data', data: { created: false } });
    expect(await onDefault([FINANCE])).toEqual(refused);
    // A write is still refused on Postgres.
    expect(await runOn({ ...INPUT, sqlQuery: 'DELETE FROM t', connection: 'app_db' }, ALL, null)).toEqual(refused);
    expect(inserted).toHaveLength(0);
  });

  it("checks SQL with no connection as Snowflake on a Postgres default until the one-time pin has run", async () => {
    const sqlQuery = "SELECT payload->>'id' AS id FROM t";
    const create = vi.fn(async (_raw: unknown, _owner: Record<string, unknown>) => ({ ok: false as const, error: 'stop' }));
    const onDefault = (input: Record<string, unknown>, connections: RunConnection[], confirmation: AlertConfirmationSource | null) =>
      executeCreateScheduledQuery(input, { userId: USER_ID, orgId: ORG_ID, runId: RUN_ID, connections, create, loadConfirmation: async () => confirmation, recordAudit: async () => {} });
    unsetSavedSqlFollowsDefault.mockResolvedValue(false);
    try {
      const postgresDefault = [{ ...APP_DB, default: true }];
      expect(await onDefault({ ...INPUT, sqlQuery }, postgresDefault, null)).toEqual({ type: 'error', error: 'Only SELECT queries are allowed' });
      // Saved, it is checked as Snowflake there too: the dialect passed on is the pin's answer, not the default's.
      expect(await onDefault(INPUT, postgresDefault, source())).toEqual({ type: 'error', error: 'stop' });
      expect(create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ dialect: 'snowflake' }));
      expect(create.mock.calls[0][1]).not.toHaveProperty('connectionId');
      // A named connection doesn't depend on the pin.
      unsetSavedSqlFollowsDefault.mockClear();
      expect(await runOn({ ...INPUT, sqlQuery, connection: 'app_db' }, ALL, null)).toMatchObject({ type: 'data', data: { created: false } });
      expect(unsetSavedSqlFollowsDefault).not.toHaveBeenCalled();
    } finally {
      unsetSavedSqlFollowsDefault.mockResolvedValue(true);
    }
    expect(inserted).toHaveLength(0);
  });

  it("refuses, proposing and saving nothing, when every pick is stale, instead of saving on the org's default", async () => {
    // As loadRunConnections builds it when no pick is an enabled connection any more; run.ts's connection id is then the org's client's.
    const stale = new RunConnections([], {} as never, [], { picked: ['gone'], unpicked: ['finance'], orgDefault: 'finance' });
    const onStale = (confirmation: AlertConfirmationSource | null) =>
      executeCreateScheduledQuery(INPUT, { userId: USER_ID, orgId: ORG_ID, runId: RUN_ID, connectionId: 'finance', connections: stale.list, stalePicksRefusal: stale.stalePicksRefusal, loadConfirmation: async () => confirmation, recordAudit: async () => {} });
    const refused = { type: 'error', error: "Not created: None of the databases picked for this conversation (gone) is available: they were removed or disabled. The user can pick others in the composer's Sources." };
    expect(await onStale(null)).toEqual(refused);
    expect(await onStale(source())).toEqual(refused);
    expect(inserted).toHaveLength(0);
  });

  it('keeps one Snowflake connection as before: no connection field, the plain proposal, the run connection', async () => {
    expect(await runOn({ ...INPUT, connection: 'finance' }, [FINANCE])).toEqual({ type: 'error', error: 'Field cannot be set: connection' });
    expect(await runOn(INPUT, [FINANCE])).toMatchObject({ type: 'data', data: { created: true, condition: PROPOSAL } });
    expect(inserted).toEqual([expect.objectContaining({ connectionId: 'finance' })]);
  });
});

describe('loadAlertConfirmation', () => {
  const SESSION = 'session-1';
  const ASK_CALL = 'toolu_ask';
  const T = new Date('2026-09-04T00:00:00Z');

  // One session: the user's question, the agent's ask, the answer that started run RUN_ID.
  function store(over: {
    run?: { orgId?: string; messageId?: string | null };
    before?: { role: string; metadata: Record<string, unknown> | null } | null;
    askedBy?: string;
    answeredBy?: string;
    askedContent?: string;
  } = {}): ConfirmationStore {
    const asked = ask();
    return {
      run: async (runId, orgId) =>
        runId === RUN_ID && orgId === (over.run?.orgId ?? ORG_ID)
          ? { sessionId: SESSION, messageId: over.run && 'messageId' in over.run ? over.run.messageId! : 'm-answer' }
          : null,
      message: async (id, sessionId) =>
        id === 'm-answer' && sessionId === SESSION
          ? {
              content: formatAnswersMessage(asked, { answers: { [ALERT_QUESTION_ID]: { selected: [ALERT_YES] } } }),
              createdAt: T,
              createdByUserId: over.answeredBy ?? USER_ID,
            }
          : null,
      messageBefore: async (sessionId, before) => {
        if (sessionId !== SESSION || before.getTime() !== T.getTime()) return null;
        if (over.before !== undefined) return over.before && { ...over.before, content: 'hi' };
        return {
          role: 'assistant',
          content: over.askedContent ?? composeAskUserContent(shown(), asked),
          metadata: { pending_questions: { id: ASK_CALL, ...asked } },
        };
      },
      askedBy: async (sessionId, orgId, callId) => (sessionId === SESSION && orgId === ORG_ID && callId === ASK_CALL ? (over.askedBy ?? USER_ID) : null),
    };
  }

  const withStore = (s: ConfirmationStore, input: Record<string, unknown> = INPUT, userId = USER_ID) =>
    executeCreateScheduledQuery(input, { userId, orgId: ORG_ID, runId: RUN_ID, loadConfirmation: (p) => loadAlertConfirmation(p, s) });

  it('reads the ask, who it was offered to, and the answer', async () => {
    expect(await loadAlertConfirmation({ runId: RUN_ID, orgId: ORG_ID }, store())).toEqual({
      asked: expect.objectContaining({ id: ASK_CALL, kind: 'clarify' }),
      askedContent: expect.stringContaining('```sql'),
      offeredTo: USER_ID,
      answer: expect.stringContaining(`→ ${ALERT_YES}`),
      answeredBy: USER_ID,
    });
    expect(await withStore(store())).toEqual({ type: 'data', data: expect.objectContaining({ created: true }) });
  });

  it.each([
    ['the message before the answer is a user message', store({ before: { role: 'user', metadata: null } })],
    ['the assistant message has no pending questions', store({ before: { role: 'assistant', metadata: { toolActivities: [] } } })],
    ['there is no message before the answer', store({ before: null })],
    ['the run is in another org', store({ run: { orgId: '00000000-0000-0000-0000-0000000000ff' } })],
    ['the run has no message', store({ run: { messageId: null } })],
  ])('finds no confirmation when %s', async (_case, s) => {
    expect(await loadAlertConfirmation({ runId: RUN_ID, orgId: ORG_ID }, s)).toBeNull();
    expect(await withStore(s)).toEqual({ type: 'data', data: expect.objectContaining({ created: false }) });
    expect(inserted).toHaveLength(0);
  });

  it('refuses a collaborator confirming an alert offered to someone else', async () => {
    // A's run asked; B clicked yes, which started B's run.
    const s = store({ askedBy: OTHER_ID });
    expect(await withStore(s)).toEqual({ type: 'error', error: expect.stringMatching(/offered to another user/) });
    expect(inserted).toHaveLength(0);
  });

  it('refuses an alert other than the one shown', async () => {
    expect(await withStore(store(), { ...INPUT, thresholdValue: 0.5 })).toEqual({ type: 'error', error: expect.stringMatching(/differs/) });
    expect(await withStore(store({ askedContent: composeAskUserContent(shown('SELECT 0.99'), ask()) }))).toEqual({
      type: 'error',
      error: expect.stringMatching(/SQL differs/),
    });
    expect(inserted).toHaveLength(0);
  });
});
