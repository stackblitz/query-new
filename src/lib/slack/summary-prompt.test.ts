import { describe, expect, it } from 'vitest';
import { CHECK_SQL_MAX_CHARS, buildSummaryPrompt, buildTriggerContext, reportFallbackSummary } from './summary-prompt';

const base = {
  name: 'Daily revenue',
  sql: 'SELECT 1',
  rowCount: 2,
  columns: ['day', 'users'],
  rows: [
    { day: '2026-10-01', users: 5 },
    { day: '2026-10-02', users: null },
  ],
};

describe('buildSummaryPrompt', () => {
  it('pins the default prompt', () => {
    const out = buildSummaryPrompt({
      ...base,
      analysisInstructions: null,
      threshold: { metric: 'row_count', triggered: false, actual: null, operator: 'gt', value: '0' },
    });
    expect(out).toBe(`You are a data analyst writing a brief Slack notification. Write a 2-4 sentence analytical summary of these query results. Be specific about numbers. Do not use markdown headings or bullet points.

Query: Daily revenue
SQL: SELECT 1
Row count: 2
Columns: day, users
Data (2 rows; first line is the column names, then one JSON array per row):
["day","users"]
["2026-10-01",5]
["2026-10-02",null]`);
  });

  it('pins the custom-instructions prompt with a triggered threshold', () => {
    const out = buildSummaryPrompt({
      ...base,
      analysisInstructions: 'Highlight drops.',
      threshold: { metric: 'row_count', triggered: true, actual: 3, operator: 'gt', value: '0' },
    });
    expect(out).toMatchInlineSnapshot(`
      "You are a data analyst writing a Slack notification. Analyze the query results below and follow the user's instructions carefully. Format your response for Slack (use *bold*, bullet points with •, etc. as appropriate).

      User's analysis instructions:
      Highlight drops.

      Query: Daily revenue
      SQL: SELECT 1
      Row count: 2
      Columns: day, users
      Data (2 rows; first line is the column names, then one JSON array per row):
      ["day","users"]
      ["2026-10-01",5]
      ["2026-10-02",null]

      Threshold was TRIGGERED: actual value 3 gt 0"
    `);
  });

  const trigger = {
    itemName: 'Enterprise Changes → ARR Waterfall',
    metric: 'row_count',
    operator: 'gt',
    value: '0',
    actual: 3,
    columns: ['deal'],
    rows: [{ deal: 'Acme' }],
    rowCount: 3,
  };
  const th = { metric: 'row_count', triggered: true, actual: 3, operator: 'gt', value: '0' };

  // A result cut at the row cap has more rows than it kept; the model is told so, not given them as the total.
  it('tells the model a cut result has more than 100,000 rows, and its row_count value too', () => {
    const out = buildSummaryPrompt({ ...base, rowCount: 100_000, truncated: true, analysisInstructions: null, threshold: { ...th, actual: 100_000 } });
    expect(out).toContain('\nRow count: more than 100,000 (the result was cut at its first 100,000 rows: say it has more than 100,000 rows, never exactly 100,000)\n');
    expect(out).toContain('Threshold was TRIGGERED: actual value more than 100,000 gt 0');
    expect(out).not.toMatch(/Row count: 100000|actual value 100000/);
  });

  // With analysis instructions the model gets every kept row (allRows), more than fit: the data label gives the kept
  // count only for a whole result.
  it('labels the data given of a cut result as the first rows of more than 100,000, not of the 100000 it kept', () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => ({ day: '2026-10-01', users: i }));
    const cut = buildSummaryPrompt({ ...base, rowCount: 100_000, truncated: true, rows, analysisInstructions: 'Highlight drops.', threshold: th });
    expect(cut).toMatch(/\nData \(first \d+ of more than 100,000 rows; say the summary covers only these;/);
    expect(cut).not.toContain('100000');
    const whole = buildSummaryPrompt({ ...base, rowCount: 100_000, rows, analysisInstructions: 'Highlight drops.', threshold: th });
    expect(whole).toMatch(/\nData \(first \d+ of 100000 rows; say the summary covers only these;/);
  });

  it('gives a first_value over a cut result as it is: the kept rows hold the whole result\'s', () => {
    const out = buildSummaryPrompt({ ...base, rowCount: 100_000, truncated: true, analysisInstructions: null, threshold: { ...th, metric: 'first_value', actual: 7 } });
    expect(out).toContain('Threshold was TRIGGERED: actual value 7 gt 0');
  });

  it('report mode without instructions opens with the reason and replaces the threshold note', () => {
    const out = buildSummaryPrompt({ ...base, analysisInstructions: null, threshold: th, trigger });
    expect(
      out.startsWith(
        "This report was sent because a check query's threshold triggered; the trigger rows below show what tripped it. Open with one line on why this report was sent, based on the trigger rows. Don't quote the threshold metric or value.\n\nYou are a data analyst writing a brief Slack notification.",
      ),
    ).toBe(true);
    expect(out).toContain('SQL: SELECT 1');
    expect(out).toContain('Trigger (why this report was sent):');
    expect(out).not.toContain('Threshold was TRIGGERED');
  });

  it('no trigger keeps pinned output', () => {
    const a = { ...base, analysisInstructions: 'Highlight drops.', threshold: th };
    expect(buildSummaryPrompt({ ...a, trigger: null })).toBe(buildSummaryPrompt(a));
    expect(buildSummaryPrompt(a)).toContain('Threshold was TRIGGERED: actual value 3 gt 0');
    expect(buildSummaryPrompt(a)).not.toContain('Trigger (why');
  });

  it('trigger context format', () => {
    expect(buildTriggerContext({ ...trigger, rowCount: 1 })).toBe(`Trigger (why this report was sent):
Check: "Enterprise Changes → ARR Waterfall" — row_count = 3 > 0
Check rows (1 rows; first line is the column names, then one JSON array per row):
["deal"]
["Acme"]`);
  });

  it('trigger context names the check SQL when the run stored it', () => {
    expect(buildTriggerContext({ ...trigger, rowCount: 1, sql: 'SELECT deal FROM changes' })).toBe(`Trigger (why this report was sent):
Check: "Enterprise Changes → ARR Waterfall" — row_count = 3 > 0
Check SQL: SELECT deal FROM changes
Check rows (1 rows; first line is the column names, then one JSON array per row):
["deal"]
["Acme"]`);
  });

  it('trigger context without a stored check SQL keeps the pinned format', () => {
    expect(buildTriggerContext({ ...trigger, rowCount: 1, sql: null })).toBe(buildTriggerContext({ ...trigger, rowCount: 1 }));
  });

  it('trigger context with zero check rows', () => {
    const out = buildTriggerContext({ ...trigger, rows: [], rowCount: 0, actual: 0 });
    expect(out).toContain('Check: ');
    expect(out).toContain('Check rows (0 rows;');
  });

  it('trigger context says first N of M when snapshot is smaller than the check', () => {
    const out = buildTriggerContext({ ...trigger, rows: [{ deal: 'a' }, { deal: 'b' }], rowCount: 500 });
    expect(out).toContain('Check rows (first 2 of 500 rows;');
  });

  it("says a check cut at the row cap has more than 100,000 rows, and so does its row_count value", () => {
    const out = buildTriggerContext({ ...trigger, rows: [{ deal: 'a' }, { deal: 'b' }], rowCount: 100_000, actual: 100_000, truncated: true });
    expect(out).toContain('Check: "Enterprise Changes → ARR Waterfall" — row_count = more than 100,000 > 0\n');
    expect(out).toContain('Check rows (first 2 of more than 100,000 rows;');
  });

  it('bounds trigger context when one row exceeds budget', () => {
    const suffix = '\n[trigger rows truncated]';
    const out = buildTriggerContext({ ...trigger, rows: [{ deal: 'x'.repeat(50_000) }] }, 1_000);
    expect(out.length).toBeLessThanOrEqual(1_000 + suffix.length);
    expect(out.endsWith('[trigger rows truncated]')).toBe(true);
  });

  it('trigger context keeps whole rows at the budget boundary', () => {
    const rows = [{ deal: 'a'.repeat(600) }, { deal: 'b'.repeat(600) }];
    const out = buildTriggerContext({ ...trigger, rows, rowCount: 2 }, 1_000);
    expect(out).not.toContain('[trigger rows truncated]');
    expect(out).toContain('first 1 of 2 rows');
    const lines = out.split('\n');
    const after = lines.slice(lines.findIndex((l) => l.startsWith('Check rows')) + 1);
    expect(after.length).toBeGreaterThan(1);
    for (const l of after) expect(() => JSON.parse(l)).not.toThrow();
  });

  it('trigger context keeps the rows it would show without a check SQL when the SQL is long', () => {
    const rows = [{ deal: 'a'.repeat(600) }, { deal: 'b'.repeat(600) }];
    const sql = `SELECT deal FROM changes WHERE note = '${'s'.repeat(2_000)}'`;
    const withSql = buildTriggerContext({ ...trigger, rows, rowCount: 2, sql }, 1_000);
    const withoutSql = buildTriggerContext({ ...trigger, rows, rowCount: 2 }, 1_000);
    expect(withSql).toBe(withoutSql.replace(/\nCheck rows/, `\nCheck SQL: ${sql}\nCheck rows`));
  });

  it('trigger context cuts a check SQL over CHECK_SQL_MAX_CHARS and says so', () => {
    const sql = 's'.repeat(CHECK_SQL_MAX_CHARS + 1);
    const out = buildTriggerContext({ ...trigger, rowCount: 1, sql });
    expect(out).toContain(
      `\nCheck SQL: ${sql.slice(0, CHECK_SQL_MAX_CHARS)}\n-- [truncated: first ${CHECK_SQL_MAX_CHARS} of ${CHECK_SQL_MAX_CHARS + 1} characters]\nCheck rows (1 rows;`,
    );
  });

  it('trigger context keeps a check SQL of exactly CHECK_SQL_MAX_CHARS whole', () => {
    const sql = 's'.repeat(CHECK_SQL_MAX_CHARS);
    const out = buildTriggerContext({ ...trigger, rowCount: 1, sql });
    expect(out).toContain(`\nCheck SQL: ${sql}\nCheck rows (1 rows;`);
  });

  it('report mode with instructions defers the reason to them', () => {
    const out = buildSummaryPrompt({ ...base, analysisInstructions: 'Name the changed deals first.', threshold: th, trigger });
    expect(
      out.startsWith(
        "This report was sent because a check query's threshold triggered; the trigger rows below show what tripped it. Explain the trigger the way the analysis instructions ask. If they don't say, open with one line on why this report was sent, based on the trigger rows. Don't quote the threshold metric or value unless asked.\n\nYou are a data analyst writing a Slack notification. Analyze the query results below and follow the user's instructions carefully.",
      ),
    ).toBe(true);
    expect(out).toContain("User's analysis instructions:\nName the changed deals first.");
    expect(out).toContain('Trigger (why this report was sent):');
    expect(out).not.toContain('Threshold was TRIGGERED');
  });

  it('report fallback text', () => {
    const a = { itemName: 'X', reportRowCount: 36 };
    expect(reportFallbackSummary(a)).toBe('Sent because "X" triggered. Report: 36 rows.');
    expect(reportFallbackSummary({ ...a, reportRowCount: 1 }).endsWith('Report: 1 row.')).toBe(true);
    expect(reportFallbackSummary({ ...a, reportRowCount: 100_000, truncated: true })).toBe('Sent because "X" triggered. Report: more than 100,000 rows.');
  });
});
