import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PASS_THRESHOLD as HARNESS_PASS_THRESHOLD, DEFAULT_TOLERANCE as HARNESS_TOLERANCE } from '../../../evals/config';
import {
  DEFAULT_KPI_TOLERANCE,
  DEFAULT_PASS_THRESHOLD,
  EVALS_MAX_CASES,
  kpiColumnPattern,
  parseEvalsYaml,
  parseRegexLiteral,
  sqlPattern,
} from './case-schema';
import { EVALS_YAML_EXAMPLE } from './example';
import { DIALECTS } from '../warehouse/dialects';
import type { SqlDialect } from '../warehouse/types';

const ok = (source: string) => {
  const result = parseEvalsYaml(source);
  if (!result.ok) throw new Error(`expected valid, got ${JSON.stringify(result.issues)}`);
  return result.value;
};
const issues = (source: string) => {
  const result = parseEvalsYaml(source);
  if (result.ok) throw new Error('expected issues');
  return result.issues;
};

/** One case with `body` (indented under it) after its id and question. */
const oneCase = (body: string) => `cases:\n  - id: c1\n    question: What is ARR?\n${body}`;

describe('parseEvalsYaml', () => {
  it('reads an empty file, or one with only comments, as no cases', () => {
    expect(ok('')).toEqual({ cases: [] });
    expect(ok('# nothing yet\n')).toEqual({ cases: [] });
    expect(ok('cases: []\n')).toEqual({ cases: [] });
  });

  it('reads a full case, filling the defaults', () => {
    const value = ok(`settings:
  judgeModel: claude-sonnet-5-5
  maxCasesPerRun: 10
cases:
  - id: arr-q3
    question: What was ARR at the end of Q3?
    history:
      - { role: user, content: We report in USD. }
      - { role: assistant, content: Noted. }
    expect:
      facts: [Q3]
      kpis:
        - { name: ARR, column: ARR_USD, value: 1200000 }
        - { name: Customers, column: /customers?/i, referenceSql: "select count(*) from crm.accounts", tolerance: 0 }
      tools:
        mustCall: [query_snowflake]
        mustNotCall: [web_search]
        sqlMustMatch: ["/FACT_ARR/i", "DATE_TRUNC"]
    rubric: Gives the figure and the date.
    weight: 2
    passThreshold: 0.9
`);
    expect(value.settings).toEqual({ judgeModel: 'claude-sonnet-5-5', maxCasesPerRun: 10 });
    expect(value.cases[0]).toMatchObject({
      id: 'arr-q3',
      history: [{ role: 'user', content: 'We report in USD.' }, { role: 'assistant', content: 'Noted.' }],
      expect: {
        kpis: [
          { name: 'ARR', column: 'ARR_USD', value: 1200000, tolerance: DEFAULT_KPI_TOLERANCE },
          { name: 'Customers', referenceSql: 'select count(*) from crm.accounts', tolerance: 0 },
        ],
      },
      weight: 2,
      passThreshold: 0.9,
    });
    expect(ok(oneCase('    rubric: r\n')).cases[0]).toMatchObject({ weight: 1, passThreshold: DEFAULT_PASS_THRESHOLD });
  });

  it('keeps the harness defaults', () => {
    expect(DEFAULT_KPI_TOLERANCE).toBe(HARNESS_TOLERANCE);
    expect(DEFAULT_PASS_THRESHOLD).toBe(HARNESS_PASS_THRESHOLD);
  });

  it('needs at least one check per case', () => {
    const message = 'Needs at least one check: expect.facts, expect.kpis, expect.tools or rubric';
    expect(issues(oneCase(''))).toEqual([{ path: 'cases[0]', line: 2, message }]);
    expect(issues(oneCase('    expect:\n      facts: []\n      tools: { mustCall: [] }\n'))).toEqual([{ path: 'cases[0]', line: 2, message }]);
    expect(ok(oneCase('    expect:\n      tools: { mustNotCall: [web_search] }\n')).cases).toHaveLength(1);
  });

  it('needs exactly one of value and referenceSql per KPI', () => {
    const kpi = (fields: string) => oneCase(`    expect:\n      kpis:\n        - { name: ARR, column: ARR${fields} }\n`);
    const message = 'Needs exactly one of value and referenceSql';
    expect(issues(kpi(''))).toEqual([{ path: 'cases[0].expect.kpis[0]', line: 6, message }]);
    expect(issues(kpi(', value: 1, referenceSql: select 1'))).toEqual([{ path: 'cases[0].expect.kpis[0]', line: 6, message }]);
  });

  it("reads a KPI's connection, only beside referenceSql and only as a connection id (W.8)", () => {
    const kpi = (body: string) => oneCase(`    expect:\n      kpis:\n        - { name: ARR, column: ARR, ${body} }\n`);
    expect(ok(kpi('referenceSql: "SELECT 1", connection: sales')).cases[0].expect?.kpis?.[0]).toMatchObject({ referenceSql: 'SELECT 1', connection: 'sales' });
    expect(ok(kpi('referenceSql: "SELECT 1"')).cases[0].expect?.kpis?.[0].connection).toBeUndefined();
    expect(issues(kpi('value: 1, connection: sales'))).toEqual([
      { path: 'cases[0].expect.kpis[0].connection', line: 6, message: 'Only with referenceSql: it names where that query runs' },
    ]);
    expect(issues(kpi('referenceSql: "SELECT 1", connection: Sales-DB'))).toEqual([
      { path: 'cases[0].expect.kpis[0].connection', line: 6, message: 'Must be a connection id, e.g. warehouse' },
    ]);
  });

  it('refuses a referenceSql that is not one read-only query', () => {
    const sql = (q: string) => issues(oneCase(`    expect:\n      kpis:\n        - name: ARR\n          column: ARR\n          referenceSql: "${q}"\n`));
    const refused = [{ path: 'cases[0].expect.kpis[0].referenceSql', line: 8, message: 'Must be a single read-only query (SELECT or WITH)' }];
    expect(sql('delete from t')).toEqual(refused);
    expect(sql('select 1; drop table t')).toEqual(refused);
  });

  it('checks referenceSql in the dialect of the connection it runs on, where the caller knows it', () => {
    // One SELECT where a backslash escapes a quote (Snowflake); in PostgreSQL the string ends at it, and a DELETE follows.
    const escaped = "SELECT 'x\\'; DELETE FROM t; --' AS n";
    const kpi = (connection?: string) =>
      oneCase(`    expect:\n      kpis:\n        - name: ARR\n          column: ARR\n          referenceSql: ${JSON.stringify(escaped)}\n${connection ? `          connection: ${connection}\n` : ''}`);
    const parse = (source: string, dialectOf?: (c: string) => SqlDialect | undefined) => parseEvalsYaml(source, dialectOf ? { dialectOf } : {});
    const known = (c: string) => (c === 'app_db' ? 'postgres' : c === 'finance' ? 'snowflake' : undefined);
    expect(parse(kpi('app_db'), known)).toEqual({
      ok: false,
      issues: [{ path: 'cases[0].expect.kpis[0].referenceSql', line: 8, message: 'Must be a single read-only query (SELECT or WITH) in PostgreSQL SQL, the dialect of connection "app_db"' }],
    });
    expect(parse(kpi('finance'), known).ok).toBe(true);
    // A connection org.yaml doesn't have: no particular dialect, as read back, since the save refuses the connection itself.
    expect(parse(kpi('gone'), known).ok).toBe(true);
    expect(parse(oneCase('    expect:\n      kpis:\n        - { name: N, column: N, referenceSql: "SELECT 1 AS n # DELETE", connection: gone }\n'), known).ok).toBe(true);
    expect(parse(oneCase('    expect:\n      kpis:\n        - { name: N, column: N, referenceSql: "delete from t", connection: gone }\n'), known)).toMatchObject({
      ok: false,
      issues: [{ path: 'cases[0].expect.kpis[0].referenceSql', message: 'Must be a single read-only query (SELECT or WITH)' }],
    });
    // A stored file read back: a KPI that names a connection isn't held to Snowflake's dialect (its adapter checks it before it runs).
    expect(parse(kpi('app_db')).ok).toBe(true);
    expect(parse(kpi()).ok).toBe(true);
    expect(issues(oneCase('    expect:\n      kpis:\n        - { name: ARR, column: ARR, referenceSql: "delete from t", connection: app_db }\n'))).toEqual([
      { path: 'cases[0].expect.kpis[0].referenceSql', line: 6, message: 'Must be a single read-only query (SELECT or WITH)' },
    ]);
  });

  it("checks a KPI without connection as Snowflake SQL at save, as read back, whatever the default's engine", () => {
    const unnamed = (sql: string) => oneCase(`    expect:\n      kpis:\n        - name: N\n          column: N\n          referenceSql: ${JSON.stringify(sql)}\n`);
    // One SELECT to BigQuery, where # starts a comment; not one query to Snowflake.
    const hashed = unnamed('SELECT 1 AS n # DELETE');
    expect(parseEvalsYaml(hashed, { dialectOf: () => 'bigquery' })).toEqual({
      ok: false,
      issues: [
        {
          path: 'cases[0].expect.kpis[0].referenceSql',
          line: 8,
          message: 'Must be a single read-only query (SELECT or WITH) in Snowflake SQL: a KPI without connection runs on the Snowflake default connection',
        },
      ],
    });
    expect(parseEvalsYaml(hashed).ok).toBe(false);
    // Snowflake SQL that another engine reads as two statements is saved, and reads back.
    const escaped = unnamed("SELECT 'x\\'; DELETE FROM t; --' AS n");
    expect(parseEvalsYaml(escaped, { dialectOf: () => 'postgres' }).ok).toBe(true);
    expect(parseEvalsYaml(escaped).ok).toBe(true);
  });

  it('never refuses a stored file read back that its save accepted: one that fails to parse stops every run', () => {
    const samples = ['SELECT 1 AS n # DELETE', "SELECT 'x\\'; DELETE FROM t; --' AS n", 'SELECT `a` AS n FROM t', 'SELECT "a" AS n FROM t', 'SELECT $x$ AS n', 'SELECT 1 AS n; SELECT 2', 'delete from t'];
    let saved = 0;
    for (const sql of samples) {
      for (const connection of [undefined, 'app_db', 'gone']) {
        const source = oneCase(`    expect:\n      kpis:\n        - name: N\n          column: N\n          referenceSql: ${JSON.stringify(sql)}\n${connection ? `          connection: ${connection}\n` : ''}`);
        for (const dialect of Object.keys(DIALECTS) as SqlDialect[]) {
          if (!parseEvalsYaml(source, { dialectOf: (c) => (c === 'gone' ? undefined : dialect) }).ok) continue;
          saved++;
          expect(parseEvalsYaml(source).ok, `${sql} on ${connection ?? 'the default'}, saved as ${dialect}`).toBe(true);
        }
      }
    }
    expect(saved).toBeGreaterThan(50);
  });

  it('refuses a read-only referenceSql that is not a SELECT or WITH', () => {
    const kpi = (q: string) => oneCase(`    expect:\n      kpis:\n        - name: ARR\n          column: ARR\n          referenceSql: "${q}"\n`);
    const refused = [{ path: 'cases[0].expect.kpis[0].referenceSql', line: 8, message: 'Must be a single read-only query (SELECT or WITH)' }];
    for (const q of ['SHOW TABLES', 'DESCRIBE TABLE crm.accounts', 'desc table crm.accounts', 'EXPLAIN SELECT 1']) {
      expect(issues(kpi(q))).toEqual(refused);
    }
    for (const q of ['SELECT 1', 'select 1', 'with a as (select 1 as x) select x from a', '  /* note */ select 1', '-- note\\nWITH a AS (SELECT 1 AS x) SELECT x FROM a']) {
      expect(ok(kpi(q)).cases).toHaveLength(1);
    }
  });

  it('checks a referenceSql the parser can\'t read without logging it: the editor validates on every edit', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      ok(oneCase('    expect:\n      kpis: [{ name: ARR, column: ARR, referenceSql: "select * from semantic_view(sv metrics arr)" }]\n'));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses regexes that do not compile, or stateful flags', () => {
    expect(issues(oneCase('    expect:\n      kpis: [{ name: ARR, column: "/(arr/i", value: 1 }]\n'))).toEqual([
      { path: 'cases[0].expect.kpis[0].column', line: 5, message: expect.stringMatching(/^Invalid regex: /) },
    ]);
    expect(issues(oneCase('    expect:\n      tools: { sqlMustMatch: ["/arr/g", "fact_(arr"] }\n'))).toEqual([
      { path: 'cases[0].expect.tools.sqlMustMatch[0]', line: 5, message: 'Unsupported regex flags "g": use i, m, s or u' },
      { path: 'cases[0].expect.tools.sqlMustMatch[1]', line: 5, message: expect.stringMatching(/^Invalid regex: /) },
    ]);
  });

  it('refuses duplicate ids, bad slugs and a tool both required and banned', () => {
    expect(issues('cases:\n  - { id: a, question: q, rubric: r }\n  - { id: a, question: q, rubric: r }\n')).toEqual([
      { path: 'cases[1].id', line: 3, message: 'Duplicate case id "a"' },
    ]);
    expect(issues('cases:\n  - { id: Has Spaces, question: q, rubric: r }\n')).toEqual([
      { path: 'cases[0].id', line: 2, message: 'Must be a slug: lowercase letters, digits, - and _, starting with a letter or digit' },
    ]);
    expect(issues(oneCase('    expect:\n      tools: { mustCall: [a, b], mustNotCall: [b] }\n'))).toEqual([
      { path: 'cases[0].expect.tools.mustCall[1]', line: 5, message: '"b" is in mustNotCall too' },
    ]);
  });

  it('reports unknown keys on their own line, and missing ones as Required', () => {
    // The typo'd key also leaves the case without a check.
    expect(issues('cases:\n  - id: a\n    question: q\n    rubrik: r\n')).toEqual([
      { path: 'cases[0].rubrik', line: 4, message: 'Unknown key "rubrik"' },
      { path: 'cases[0]', line: 2, message: 'Needs at least one check: expect.facts, expect.kpis, expect.tools or rubric' },
    ]);
    expect(issues('cases:\n  - id: a\n    rubric: r\n')).toEqual([{ path: 'cases[0].question', line: 2, message: 'Required' }]);
    expect(issues('case: []\n')).toEqual([{ path: 'case', line: 1, message: 'Unknown key "case"' }]);
  });

  it('caps sizes and ranges', () => {
    const tooMany = `cases:\n${Array.from({ length: EVALS_MAX_CASES + 1 }, (_, i) => `  - { id: c${i}, question: q, rubric: r }`).join('\n')}\n`;
    expect(issues(tooMany)).toEqual([{ path: 'cases', line: 2, message: `At most ${EVALS_MAX_CASES} entries` }]);
    expect(issues(oneCase(`    rubric: r\n    passThreshold: 1.5\n`))[0]).toMatchObject({ path: 'cases[0].passThreshold', line: 5 });
    expect(issues(`cases:\n  - { id: a, question: "${'x'.repeat(4001)}", rubric: r }\n`)).toEqual([
      { path: 'cases[0].question', line: 2, message: 'At most 4,000 characters' },
    ]);
    expect(issues('settings: { maxCasesPerRun: 26 }\n')[0]).toMatchObject({ path: 'settings.maxCasesPerRun', line: 1 });
    expect(issues('settings: { judgeModel: "not a model" }\n')).toEqual([
      { path: 'settings.judgeModel', line: 1, message: 'Must be a model id, e.g. claude-sonnet-5-5' },
    ]);
  });

  // A nightly schedule and the Slack channel its regressions go to.
  it('reads settings.schedule and settings.notifySlackChannel', () => {
    expect(ok('settings:\n  schedule: { nightly: true }\n').settings).toEqual({ schedule: { nightly: true, hourUtc: 4 } });
    expect(ok('settings:\n  schedule: { nightly: false, hourUtc: 0 }\n  notifySlackChannel: "#data-evals"\n').settings).toEqual({
      schedule: { nightly: false, hourUtc: 0 },
      notifySlackChannel: '#data-evals',
    });
    expect(ok('settings: { notifySlackChannel: C0123456789 }\n').settings).toEqual({ notifySlackChannel: 'C0123456789' });
    expect(issues('settings:\n  schedule: { nightly: true, hourUtc: 24 }\n')[0]).toMatchObject({ path: 'settings.schedule.hourUtc', line: 2 });
    expect(issues('settings:\n  schedule: { hourUtc: 3 }\n')[0]).toMatchObject({ path: 'settings.schedule.nightly', message: 'Required' });
    expect(issues('settings:\n  schedule: { nightly: true, cron: "0 4 * * *" }\n')[0]).toMatchObject({ path: 'settings.schedule.cron', message: 'Unknown key "cron"' });
    expect(issues('settings: { notifySlackChannel: "data evals" }\n')).toEqual([
      { path: 'settings.notifySlackChannel', line: 1, message: 'Must be a Slack channel ID (e.g. C0123456789) or #name' },
    ]);
  });

  it('reports YAML that does not parse, or is not a mapping, with its line', () => {
    expect(issues('cases:\n  - id: a\n   question: q\n')[0]).toMatchObject({ path: '', line: 3 });
    expect(issues('- a\n')).toEqual([{ path: '', line: 1, message: 'Top level must be a mapping' }]);
  });

  it('accepts the example the page offers, and the one in the docs', () => {
    expect(ok(EVALS_YAML_EXAMPLE).cases.map((c) => c.id)).toEqual(['revenue-last-month', 'active-customer-definition']);
    const docs = readFileSync(new URL('../../../docs/EVALS_YAML.md', import.meta.url), 'utf8');
    const example = /```yaml\n([\s\S]*?)```/.exec(docs)![1];
    expect(ok(example).cases.map((c) => c.id)).toEqual(['revenue-last-month', 'arr-follow-up']);
  });
});

describe('regex helpers', () => {
  it('reads "/pattern/flags" strings', () => {
    expect(parseRegexLiteral('/a\\/b/i')).toEqual({ source: 'a\\/b', flags: 'i' });
    expect(parseRegexLiteral('ARR_USD')).toBeNull();
  });

  it('matches a KPI column by exact name in any case, or by its regex', () => {
    expect(kpiColumnPattern('ARR_USD').test('arr_usd')).toBe(true);
    expect(kpiColumnPattern('ARR_USD').test('ARR_USD_2')).toBe(false);
    expect(kpiColumnPattern('A.B').test('AXB')).toBe(false);
    expect(kpiColumnPattern('/^arr/i').test('ARR_USD_2')).toBe(true);
  });

  it('turns sqlMustMatch entries into RegExps', () => {
    expect(sqlPattern('/fact_arr/i').test('FROM FACT_ARR')).toBe(true);
    expect(sqlPattern('FACT_ARR').test('from fact_arr')).toBe(false);
  });
});
